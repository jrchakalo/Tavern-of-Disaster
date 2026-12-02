import bcrypt from 'bcryptjs';
import User from '../models/User.model';
import type { IUser } from '../models/User.model';
import Table from '../models/Table.model';
import Token from '../models/Token.model';
import Character from '../models/Character.model';
import ChatMessage from '../models/ChatMessage.model';
import Roll from '../models/Roll.model';
import SessionAction from '../models/SessionAction.model';
import Asset from '../models/Asset.model';
import SceneTemplate from '../models/SceneTemplate.model';
import TokenTemplate from '../models/TokenTemplate.model';
import { ServiceError } from './serviceErrors';
import { deleteTableAndDependents } from './tableService';
import { deleteAssetByUrl } from './assetService';
import { createLogger } from '../logger';

const log = createLogger({ scope: 'account-service' });
const BCRYPT_ROUNDS = 10;

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_CHANGED_MESSAGE = 'Senha alterada.';
export const ACCOUNT_DELETED_MESSAGE = 'Conta excluída.';

/**
 * Troca de senha autenticada. O backend não revoga JWTs antigos (sem lista de
 * tokens); por isso o frontend encerra a sessão logo após o sucesso.
 */
export async function changePassword(
  user: IUser,
  currentPassword: string,
  newPassword: string
): Promise<void> {
  const currentMatches = await bcrypt.compare(currentPassword, user.passwordHash);
  if (!currentMatches) {
    throw new ServiceError('Senha atual incorreta.', 400);
  }

  const sameAsCurrent =
    newPassword === currentPassword ||
    (await bcrypt.compare(newPassword, user.passwordHash));
  if (sameAsCurrent) {
    throw new ServiceError('A nova senha não pode ser igual à atual.', 400);
  }

  user.passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
  await user.save();

  // Nunca logar senhas/hashes: apenas o identificador da conta.
  log.info({ userId: user._id }, 'Senha de usuário alterada');
}

async function deleteAssetFiles(assets: Array<{ publicUrl: string }>) {
  for (const asset of assets) {
    // Best-effort: se a URL ainda estiver referenciada, o arquivo é mantido.
    await deleteAssetByUrl(asset.publicUrl);
  }
}

/**
 * Remove a conta em cascata, preservando conteúdo de mesas onde o usuário é
 * apenas jogador (os tokens dele passam para o Mestre da mesa).
 */
export async function deleteAccount(
  user: IUser,
  password: string,
  confirmUsername: string
): Promise<void> {
  const passwordMatches = await bcrypt.compare(password, user.passwordHash);
  if (!passwordMatches) {
    throw new ServiceError('Senha incorreta.', 400);
  }
  if (confirmUsername !== user.username) {
    throw new ServiceError('O nome de usuário não confere.', 400);
  }

  const userId = user._id;
  const userIdString = userId.toString();

  const dmTables = await Table.find({ dm: userId }).select('_id');
  const dmTableIds = dmTables.map((table) => table._id);
  const playerTables = await Table.find({
    players: userId,
    dm: { $ne: userId },
  });

  // Templates e fichas do usuário saem antes dos assets (liberam referências).
  await SceneTemplate.deleteMany({ ownerId: userId });
  await TokenTemplate.deleteMany({ ownerId: userId });
  await Character.deleteMany({ ownerId: userId });

  // Mesas em que o usuário é Mestre: conteúdo dependente inteiro.
  for (const table of dmTables) {
    await deleteTableAndDependents(table._id.toString());
  }

  // Mesas em que é jogador: só remove a participação e transfere os tokens.
  for (const table of playerTables) {
    table.players = table.players.filter((playerId) => playerId.toString() !== userIdString);
    await table.save();
    await Token.updateMany(
      { tableId: table._id, ownerId: userId },
      { $set: { ownerId: table.dm } }
    );
  }

  if (dmTableIds.length > 0) {
    await Promise.all([
      ChatMessage.deleteMany({ tableId: { $in: dmTableIds } }),
      Roll.deleteMany({ tableId: { $in: dmTableIds } }),
      SessionAction.deleteMany({ tableId: { $in: dmTableIds } }),
    ]);

    const tableAssets = await Asset.find({ tableId: { $in: dmTableIds } });
    await deleteAssetFiles(tableAssets);
    await Asset.deleteMany({ tableId: { $in: dmTableIds } });
  }

  // Conteúdo autoral do usuário em outras mesas (ex.: chat/rolagens onde era
  // jogador). Fichas já saíram acima.
  await Promise.all([
    ChatMessage.deleteMany({ userId }),
    Roll.deleteMany({ userId }),
    SessionAction.deleteMany({ authorId: userId }),
  ]);

  // O avatar do usuário ainda referencia o asset; limpa antes de apagar o
  // arquivo. O documento do usuário só é removido no fim.
  if (user.avatarUrl) {
    user.avatarUrl = undefined;
    await user.save();
  }

  const ownedAssets = await Asset.find({ ownerId: userId });
  await deleteAssetFiles(ownedAssets);
  await Asset.deleteMany({ ownerId: userId });

  await User.findByIdAndDelete(userId);

  // Nunca logar credenciais; apenas o volume removido.
  log.info(
    {
      userId,
      tablesDeleted: dmTableIds.length,
      playerTablesLeft: playerTables.length,
    },
    'Conta de usuário excluída'
  );
}
