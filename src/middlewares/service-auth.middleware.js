import { ServiceError } from '../shared/errors/service-error.js';
import { securityLogger } from '../shared/utils/security-logger.js';

function extractServiceCredentials(req) {
  const authorization = req.get('authorization');

  if (authorization) {
    if (!authorization.startsWith('Basic ')) {
      return null;
    }

    const encoded = authorization.slice('Basic '.length).trim();
    if (!encoded) {
      return null;
    }

    let decoded;
    try {
      decoded = Buffer.from(encoded, 'base64').toString('utf8');
    } catch {
      return null;
    }

    const separatorIndex = decoded.indexOf(':');
    if (separatorIndex <= 0) {
      return null;
    }

    const clientId = decoded.slice(0, separatorIndex).trim();
    const clientSecret = decoded.slice(separatorIndex + 1).trim();

    if (!clientId || !clientSecret) {
      return null;
    }

    return { clientId, clientSecret };
  }

  const clientId = req.get('x-client-id')?.trim();
  const clientSecret = req.get('x-client-secret')?.trim();

  if (!clientId || !clientSecret) {
    return null;
  }

  return { clientId, clientSecret };
}

export function createServiceAuthMiddlewares({ serviceAuthService, logger = securityLogger } = {}) {
  if (!serviceAuthService) {
    throw new TypeError('serviceAuthService deve ser fornecido.');
  }

  async function authenticateService(req, res, next) {
    try {
      const credentials = extractServiceCredentials(req);
      if (!credentials) {
        logger.warn('service_auth_missing', { requestId: req.requestId });
        throw new ServiceError(
          'SERVICE_AUTH_REQUIRED',
          'Autenticação de cliente de serviço obrigatória.',
          401
        );
      }

      req.serviceAuth = await serviceAuthService.authenticate({
        clientId: credentials.clientId,
        clientSecret: credentials.clientSecret,
        requestId: req.requestId
      });

      next();
    } catch (error) {
      next(error);
    }
  }

  function requireStoreScope(...requiredScopes) {
    return async (req, res, next) => {
      try {
        req.serviceAuthorization = await serviceAuthService.authorizeStoreAccess({
          serviceClientId: req.serviceAuth.serviceClient.id,
          serviceCredentialId: req.serviceAuth.credential.id,
          storeId: req.params.storeId,
          requiredScopes,
          requestId: req.requestId
        });
        next();
      } catch (error) {
        next(error);
      }
    };
  }

  function requireDeviceScope(...requiredScopes) {
    return async (req, res, next) => {
      try {
        req.serviceAuthorization = await serviceAuthService.authorizeDeviceAccess({
          serviceClientId: req.serviceAuth.serviceClient.id,
          serviceCredentialId: req.serviceAuth.credential.id,
          deviceId: req.params.deviceId,
          expectedStoreId: req.params.storeId,
          requiredScopes,
          requestId: req.requestId
        });
        next();
      } catch (error) {
        next(error);
      }
    };
  }

  return Object.freeze({
    authenticateService,
    requireStoreScope,
    requireDeviceScope
  });
}
