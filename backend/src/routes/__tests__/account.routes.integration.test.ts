import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { Types } from 'mongoose';
import { createServer } from '../../server';
import User from '../../models/User.model';
import Table from '../../models/Table.model';
import Scene from '../../models/Scene.model';
import Token from '../../models/Token.model';
import Character from '../../models/Character.model';
import ChatMessage from '../../models/ChatMessage.model';
import Roll from '../../models/Roll.model';
import SessionAction from '../../models/SessionAction.model';
import Asset from '../../models/Asset.model';
import SceneOverlay from '../../models/SceneOverlay.model';
import { randomId } from '../../utils/id';
import {
  clearMongoMemory,
  connectMongoMemory,
  disconnectMongoMemory,
} from '../../test-utils/mongoMemory';

jest.setTimeout(40000);

process.env.LOGIN_RATE_LIMIT_POINTS = '1000';
process.env.CREATE_RATE_LIMIT_POINTS = '1000';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'account-routes-secret';

type RealtimeServer = ReturnType<typeof createServer>;

let realtime: RealtimeServer;
let uploadDir: string;

const PASSWORD = 'senha-atual-123';
const NEW_PASSWORD = 'senha-nova-456';

async function createUser(username: string, password = PASSWORD) {
  const passwordHash = await bcrypt.hash(password, 4);
  return User.create({
    username,
    email: `${username}-${randomId(6)}@test.dev`,
    passwordHash,
  });
}

function signToken(user: { _id: Types.ObjectId | string; username: string }) {
  return jwt.sign(
    { user: { id: user._id.toString(), username: user.username } },
    process.env.JWT_SECRET as string,
    { expiresIn: '1h' }
  );
}

async function createTable(dmId: Types.ObjectId, playerIds: Types.ObjectId[] = []) {
  return Table.create({
    name: `Mesa ${randomId(4)}`,
    dm: dmId,
    players: [dmId, ...playerIds],
    inviteCode: randomId(8),
    scenes: [],
  });
}

async function createScene(tableId: Types.ObjectId) {
  return Scene.create({ tableId, name: `Cena ${randomId(4)}` });
}

beforeAll(async () => {
  await connectMongoMemory();
  realtime = createServer();
});

beforeEach(async () => {
  uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tof-account-routes-'));
  process.env.STORAGE_DRIVER = 'local';
  process.env.LOCAL_UPLOAD_DIR = uploadDir;
});

afterEach(async () => {
  await clearMongoMemory();
  await fs.rm(uploadDir, { recursive: true, force: true });
  delete process.env.LOCAL_UPLOAD_DIR;
  delete process.env.STORAGE_DRIVER;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    realtime.io.close(() => resolve());
  });
  await new Promise<void>((resolve) => {
    realtime.server.close(() => resolve());
  });
  await disconnectMongoMemory();
});

describe('PUT /api/users/me/password', () => {
  it('rejeita a senha atual incorreta sem alterar o hash', async () => {
    const user = await createUser('ana');
    const token = signToken(user);
    const before = user.passwordHash;

    const response = await request(realtime.app)
      .put('/api/users/me/password')
      .set('Authorization', `Bearer ${token}`)
      .send({ currentPassword: 'errada-123', newPassword: NEW_PASSWORD });

    expect(response.status).toBe(400);
    expect(response.body.message).toBe('Senha atual incorreta.');

    const stored = await User.findById(user._id);
    expect(stored?.passwordHash).toBe(before);
  });

  it('rejeita nova senha com menos de 8 caracteres', async () => {
    const user = await createUser('bruno');
    const token = signToken(user);

    const response = await request(realtime.app)
      .put('/api/users/me/password')
      .set('Authorization', `Bearer ${token}`)
      .send({ currentPassword: PASSWORD, newPassword: 'curta' });

    expect(response.status).toBe(400);
    expect(response.body.message).toContain('pelo menos 8 caracteres');
  });

  it('rejeita nova senha igual à atual', async () => {
    const user = await createUser('carla');
    const token = signToken(user);

    const response = await request(realtime.app)
      .put('/api/users/me/password')
      .set('Authorization', `Bearer ${token}`)
      .send({ currentPassword: PASSWORD, newPassword: PASSWORD });

    expect(response.status).toBe(400);
    expect(response.body.message).toBe('A nova senha não pode ser igual à atual.');
  });

  it('troca a senha e permite login com a nova', async () => {
    const user = await createUser('duda');
    const token = signToken(user);

    const response = await request(realtime.app)
      .put('/api/users/me/password')
      .set('Authorization', `Bearer ${token}`)
      .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD });

    expect(response.status).toBe(200);
    expect(response.body.message).toBe('Senha alterada.');

    const stored = await User.findById(user._id);
    expect(await bcrypt.compare(NEW_PASSWORD, stored!.passwordHash)).toBe(true);

    const login = await request(realtime.app)
      .post('/api/auth/login')
      .send({ identifier: 'duda', password: NEW_PASSWORD });
    expect(login.status).toBe(200);
    expect(typeof login.body.token).toBe('string');
  });
});

describe('DELETE /api/users/me', () => {
  it('rejeita senha errada ou username divergente e não apaga nada', async () => {
    const user = await createUser('eva');
    const table = await createTable(user._id);
    const token = signToken(user);

    const wrongPassword = await request(realtime.app)
      .delete('/api/users/me')
      .set('Authorization', `Bearer ${token}`)
      .send({ password: 'errada-123', confirmUsername: user.username });
    expect(wrongPassword.status).toBe(400);
    expect(wrongPassword.body.message).toBe('Senha incorreta.');

    const wrongUsername = await request(realtime.app)
      .delete('/api/users/me')
      .set('Authorization', `Bearer ${token}`)
      .send({ password: PASSWORD, confirmUsername: 'outra-pessoa' });
    expect(wrongUsername.status).toBe(400);
    expect(wrongUsername.body.message).toBe('O nome de usuário não confere.');

    expect(await User.findById(user._id)).not.toBeNull();
    expect(await Table.findById(table._id)).not.toBeNull();
  });

  it('exclui mesas do Mestre e todo o conteúdo dependente', async () => {
    const dm = await createUser('mestre');
    const table = await createTable(dm._id);
    const scene = await createScene(table._id);
    await Token.create({
      squareId: '1,1',
      color: '#fff',
      ownerId: dm._id,
      name: 'Token',
      tableId: table._id,
      sceneId: scene._id,
      size: 'Pequeno/Médio',
    });
    await SceneOverlay.create({ tableId: table._id, sceneId: scene._id });
    await Character.create({ ownerId: dm._id, tableId: table._id, name: 'Ficha' });
    await ChatMessage.create({
      tableId: table._id,
      userId: dm._id,
      username: dm.username,
      text: 'ola',
    });
    await Roll.create({
      tableId: table._id,
      userId: dm._id,
      expression: '1d20',
      total: 10,
      rolls: [{ die: 20, value: 10, kept: 'kept' }],
    });
    await SessionAction.create({
      tableId: table._id,
      type: 'system',
      content: 'Ação',
      authorId: dm._id,
    });
    const asset = await Asset.create({
      tableId: table._id,
      ownerId: dm._id,
      kind: 'map',
      objectPath: `maps/${randomId(6)}.png`,
      publicUrl: `/uploads/maps/${randomId(6)}.png`,
      bytes: 10,
      mimeType: 'image/png',
      width: 10,
      height: 10,
    });

    const token = signToken(dm);
    const response = await request(realtime.app)
      .delete('/api/users/me')
      .set('Authorization', `Bearer ${token}`)
      .send({ password: PASSWORD, confirmUsername: dm.username });

    expect(response.status).toBe(200);
    expect(response.body.message).toBe('Conta excluída.');

    expect(await User.findById(dm._id)).toBeNull();
    expect(await Table.findById(table._id)).toBeNull();
    expect(await Scene.countDocuments({ tableId: table._id })).toBe(0);
    expect(await Token.countDocuments({ tableId: table._id })).toBe(0);
    expect(await SceneOverlay.countDocuments({ tableId: table._id })).toBe(0);
    expect(await Character.countDocuments({ tableId: table._id })).toBe(0);
    expect(await ChatMessage.countDocuments({ tableId: table._id })).toBe(0);
    expect(await Roll.countDocuments({ tableId: table._id })).toBe(0);
    expect(await SessionAction.countDocuments({ tableId: table._id })).toBe(0);
    expect(await Asset.findById(asset._id)).toBeNull();
  });

  it('sai das mesas como jogador, transfere tokens e apaga ficha/assets', async () => {
    const dm = await createUser('mestre2');
    const player = await createUser('jogadora');
    const table = await createTable(dm._id, [player._id]);
    const scene = await createScene(table._id);
    const token = await Token.create({
      squareId: '2,2',
      color: '#fff',
      ownerId: player._id,
      name: 'Token da jogadora',
      tableId: table._id,
      sceneId: scene._id,
      size: 'Pequeno/Médio',
    });
    await Character.create({ ownerId: player._id, tableId: table._id, name: 'Ficha' });
    const avatarAsset = await Asset.create({
      ownerId: player._id,
      kind: 'avatar',
      objectPath: `avatars/${randomId(6)}.png`,
      publicUrl: `/uploads/avatars/${randomId(6)}.png`,
      bytes: 10,
      mimeType: 'image/png',
      width: 10,
      height: 10,
    });
    player.avatarUrl = avatarAsset.publicUrl;
    await player.save();
    await ChatMessage.create({
      tableId: table._id,
      userId: player._id,
      username: player.username,
      text: 'oi',
    });

    const authToken = signToken(player);
    const response = await request(realtime.app)
      .delete('/api/users/me')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ password: PASSWORD, confirmUsername: player.username });

    expect(response.status).toBe(200);

    expect(await User.findById(player._id)).toBeNull();

    const storedTable = await Table.findById(table._id);
    expect(storedTable).not.toBeNull();
    expect(storedTable!.players.map((id) => id.toString())).not.toContain(
      player._id.toString()
    );
    expect(storedTable!.players.map((id) => id.toString())).toContain(dm._id.toString());

    const storedToken = await Token.findById(token._id);
    expect(storedToken).not.toBeNull();
    expect(storedToken!.ownerId.toString()).toBe(dm._id.toString());

    expect(await Character.countDocuments({ ownerId: player._id })).toBe(0);
    expect(await Asset.countDocuments({ ownerId: player._id })).toBe(0);
    expect(await ChatMessage.countDocuments({ userId: player._id })).toBe(0);
  });

  it('a conta excluída não autentica mais', async () => {
    const user = await createUser('falecida');
    const token = signToken(user);

    const response = await request(realtime.app)
      .delete('/api/users/me')
      .set('Authorization', `Bearer ${token}`)
      .send({ password: PASSWORD, confirmUsername: user.username });
    expect(response.status).toBe(200);

    const login = await request(realtime.app)
      .post('/api/auth/login')
      .send({ identifier: 'falecida', password: PASSWORD });

    expect(login.status).toBe(400);
    expect(login.body.message).toBe('Credenciais inválidas.');
  });
});
