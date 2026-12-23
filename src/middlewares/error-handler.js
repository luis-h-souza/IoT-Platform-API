import { ServiceError } from '../shared/errors/service-error.js';
import { securityLogger } from '../shared/utils/security-logger.js';

export function notFoundHandler(req, res) {
  return res.status(404).json({
    error: {
      code: 'NOT_FOUND',
      message: 'Rota não encontrada'
    }
  });
}

export function errorHandler(error, req, res, next) {
  if (res.headersSent) {
    return next(error);
  }

  if (error?.type === 'entity.parse.failed') {
    return res.status(400).json({
      error: {
        code: 'INVALID_JSON',
        message: 'JSON malformado'
      }
    });
  }

  if (error?.type === 'entity.too.large') {
    return res.status(413).json({
      error: {
        code: 'PAYLOAD_TOO_LARGE',
        message: 'Corpo da requisição excede o limite permitido.'
      }
    });
  }

  if (error instanceof ServiceError) {
    return res.status(error.statusCode).json({
      error: {
        code: error.code,
        message: error.message
      }
    });
  }

  if (error?.name === 'ZodError' && Array.isArray(error.issues)) {
    return res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Dados de entrada inválidos.',
        details: error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message
        }))
      }
    });
  }

  securityLogger.error('unhandled_http_error', {
    requestId: req?.requestId,
    method: req?.method,
    path: req?.originalUrl,
    errorName: error?.name ?? 'Error',
    errorCode: typeof error?.code === 'string' ? error.code : undefined
  });

  return res.status(500).json({
    error: {
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Erro interno do servidor'
    }
  });
}
