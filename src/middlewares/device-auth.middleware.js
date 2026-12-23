import { ServiceError } from '../shared/errors/service-error.js';
import { securityLogger } from '../shared/utils/security-logger.js';

function extractBearerSecret(req) {
  const authorization = req.get('authorization');
  if (!authorization || !authorization.startsWith('Bearer ')) {
    return null;
  }

  const secret = authorization.slice('Bearer '.length).trim();
  return secret || null;
}

export function createDeviceAuthMiddleware({ deviceAuthService, logger = securityLogger } = {}) {
  if (!deviceAuthService) {
    throw new TypeError('deviceAuthService deve ser fornecido.');
  }

  return async function authenticateDevice(req, res, next) {
    try {
      const deviceSecret = extractBearerSecret(req);
      if (!deviceSecret) {
        logger.warn('device_auth_missing', { requestId: req.requestId });
        throw new ServiceError(
          'DEVICE_AUTH_REQUIRED',
          'Credencial de dispositivo obrigatória.',
          401
        );
      }

      req.deviceAuth = await deviceAuthService.authenticate({
        deviceSecret,
        requestId: req.requestId
      });

      next();
    } catch (error) {
      next(error);
    }
  };
}
