import { Router, RequestHandler, Response } from 'express';
import { Types } from 'mongoose';
import authMiddleware, { AuthRequest } from '../middleware/auth.middleware';
import User from '../models/User.model';
import { validate } from '../validation/validate';
import {
  zChangePasswordPayload,
  zDeleteAccountPayload,
  zUpdateProfilePayload,
} from '../validation/schemas';
import { deleteAssetByUrl } from '../services/assetService';
import {
  ACCOUNT_DELETED_MESSAGE,
  PASSWORD_CHANGED_MESSAGE,
  changePassword,
  deleteAccount,
} from '../services/accountService';
import { ServiceError } from '../services/serviceErrors';
import { createLogger } from '../logger';

const router = Router();
const log = createLogger({ scope: 'user-routes' });

function sendServiceError(res: Response, error: unknown, fallback: string) {
  if (error instanceof ServiceError) {
    res.status(error.status).json({ message: error.message, details: error.details });
    return;
  }
  res.status(500).json({ message: fallback });
}
function sanitizeUser(user: any) {
  return {
    _id: user._id,
    username: user.username,
    email: user.email,
    displayName: user.displayName ?? null,
    avatarUrl: user.avatarUrl ?? null,
    bio: user.bio ?? null,
    preferredSystemId: user.preferredSystemId ?? null,
    measurementColor: user.measurementColor ?? null,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

router.use(authMiddleware);

router.get('/me', (async (req: AuthRequest, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ message: 'Usuário não autenticado.' });
      return;
    }
    const user = await User.findById(userId);
    if (!user) {
      res.status(404).json({ message: 'Usuário não encontrado.' });
      return;
    }
    res.json(sanitizeUser(user));
  } catch (error) {
    console.error('[user-profile] erro ao obter perfil', error);
    res.status(500).json({ message: 'Erro interno ao buscar perfil.' });
  }
}) as RequestHandler);

router.put('/me', (async (req: AuthRequest, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ message: 'Usuário não autenticado.' });
      return;
    }

    const user = await User.findById(userId);
    if (!user) {
      res.status(404).json({ message: 'Usuário não encontrado.' });
      return;
    }

    const payload = validate(zUpdateProfilePayload, req.body ?? {});
    const previousAvatarUrl = user.avatarUrl;

    if (payload.displayName !== undefined) {
      user.displayName = payload.displayName ? payload.displayName : undefined;
    }

    if (payload.avatarUrl !== undefined) {
      user.avatarUrl = payload.avatarUrl ? payload.avatarUrl : undefined;
    }

    if (payload.bio !== undefined) {
      user.bio = payload.bio ? payload.bio : undefined;
    }

    if (payload.preferredSystemId !== undefined) {
      if (!payload.preferredSystemId) {
        user.preferredSystemId = null;
      } else if (Types.ObjectId.isValid(payload.preferredSystemId)) {
        user.preferredSystemId = new Types.ObjectId(payload.preferredSystemId);
      } else {
        res.status(400).json({ message: 'preferredSystemId inválido.' });
        return;
      }
    }

    if (payload.measurementColor !== undefined) {
      if (!payload.measurementColor) {
        user.measurementColor = undefined;
      } else {
        user.measurementColor = payload.measurementColor;
      }
    }

    await user.save();
    if (
      payload.avatarUrl !== undefined &&
      previousAvatarUrl &&
      previousAvatarUrl !== user.avatarUrl
    ) {
      await deleteAssetByUrl(previousAvatarUrl);
    }
    res.json(sanitizeUser(user));
  } catch (error) {
    console.error('[user-profile] erro ao atualizar perfil', error);
    res.status(500).json({ message: 'Erro interno ao atualizar perfil.' });
  }
}) as RequestHandler);

router.put('/me/password', (async (req: AuthRequest, res) => {
  const requestLog = log.child({ route: 'change-password' });
  try {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ message: 'Usuário não autenticado.' });
      return;
    }

    const user = await User.findById(userId);
    if (!user) {
      res.status(404).json({ message: 'Usuário não encontrado.' });
      return;
    }

    const { currentPassword, newPassword } = validate(zChangePasswordPayload, req.body ?? {});
    await changePassword(user, currentPassword, newPassword);

    requestLog.info({ userId: user._id }, 'Senha alterada');
    res.status(200).json({ message: PASSWORD_CHANGED_MESSAGE });
  } catch (error) {
    if (error instanceof ServiceError) {
      requestLog.warn({ err: error, details: error.details }, 'Falha ao alterar senha');
    } else {
      requestLog.error({ err: error }, 'Erro ao alterar senha');
    }
    sendServiceError(res, error, 'Erro interno ao alterar senha.');
  }
}) as RequestHandler);

router.delete('/me', (async (req: AuthRequest, res) => {
  const requestLog = log.child({ route: 'delete-account' });
  try {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ message: 'Usuário não autenticado.' });
      return;
    }

    const user = await User.findById(userId);
    if (!user) {
      res.status(404).json({ message: 'Usuário não encontrado.' });
      return;
    }

    const { password, confirmUsername } = validate(zDeleteAccountPayload, req.body ?? {});
    await deleteAccount(user, password, confirmUsername);

    requestLog.info({ userId }, 'Conta excluída');
    res.status(200).json({ message: ACCOUNT_DELETED_MESSAGE });
  } catch (error) {
    if (error instanceof ServiceError) {
      requestLog.warn({ err: error, details: error.details }, 'Falha ao excluir conta');
    } else {
      requestLog.error({ err: error }, 'Erro ao excluir conta');
    }
    sendServiceError(res, error, 'Erro interno ao excluir conta.');
  }
}) as RequestHandler);

export default router;
