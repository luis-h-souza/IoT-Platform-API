import express from 'express';
import { env as defaultEnv } from './config/env.js';
import { createDeviceAuthMiddleware } from './middlewares/device-auth.middleware.js';
import { errorHandler, notFoundHandler } from './middlewares/error-handler.js';
import { createRateLimiter, resolveRateLimitStore } from './middlewares/rate-limit.js';
import { requestIdMiddleware } from './middlewares/request-id.js';
import { createServiceAuthMiddlewares } from './middlewares/service-auth.middleware.js';
import { createDeviceCommandService } from './modules/commands/command.service.js';
import { createDeviceAuthService } from './modules/devices/device-auth.service.js';
import { createDeviceController } from './modules/devices/device.controller.js';
import { createDeviceEnrollmentService } from './modules/devices/device-enrollment.service.js';
import { createDeviceLifecycleService } from './modules/devices/device-lifecycle.service.js';
import { createDeviceRouter } from './modules/devices/device.routes.js';
import { createDeviceService } from './modules/devices/device.service.js';
import { createDeviceEventService } from './modules/events/event.service.js';
import { createSgmController } from './modules/integrations/sgm/sgm.controller.js';
import { createSgmRouter } from './modules/integrations/sgm/sgm.routes.js';
import { createSectorService } from './modules/sectors/sector.service.js';
import { createSecurityAuditService } from './modules/security/audit.service.js';
import { createServiceAuthService } from './modules/security/service-auth.service.js';
import { createStoreService } from './modules/stores/store.service.js';

const DEFAULT_RATE_LIMITS = Object.freeze({
  enrollment: Object.freeze({ windowMs: 15 * 60_000, max: 30 }),
  device: Object.freeze({ windowMs: 60_000, max: 120 }),
  sgm: Object.freeze({ windowMs: 60_000, max: 300 })
});

function buildV1Router(prisma, { rateLimitStore, rateLimits = {} } = {}) {
  const limitBy = createRateLimiter({ store: rateLimitStore });

  const storeService = createStoreService(prisma);
  const sectorService = createSectorService(prisma);
  const deviceService = createDeviceService(prisma);
  const commandService = createDeviceCommandService(prisma);
  const eventService = createDeviceEventService(prisma);

  const auditService = createSecurityAuditService(prisma);
  const serviceAuthService = createServiceAuthService(prisma, { auditService });
  const deviceAuthService = createDeviceAuthService(prisma);
  const deviceEnrollmentService = createDeviceEnrollmentService(prisma, {
    serviceAuthService,
    auditService
  });
  const deviceLifecycleService = createDeviceLifecycleService(prisma, {
    serviceAuthService,
    auditService
  });

  const { authenticateService, requireStoreScope, requireDeviceScope } =
    createServiceAuthMiddlewares({ serviceAuthService });
  const authenticateDevice = createDeviceAuthMiddleware({ deviceAuthService });

  const enrollmentPolicy = { ...DEFAULT_RATE_LIMITS.enrollment, ...rateLimits.enrollment };
  const devicePolicy = { ...DEFAULT_RATE_LIMITS.device, ...rateLimits.device };
  const sgmPolicy = { ...DEFAULT_RATE_LIMITS.sgm, ...rateLimits.sgm };

  const enrollmentRateLimiter = limitBy({
    category: 'enrollment',
    windowMs: enrollmentPolicy.windowMs,
    max: enrollmentPolicy.max,
    keyGenerator: (req) => req.ip || 'unknown'
  });

  const deviceRateLimiter = limitBy({
    category: 'device',
    windowMs: devicePolicy.windowMs,
    max: devicePolicy.max,
    keyGenerator: (req) => req.deviceAuth?.credential?.id
  });

  const sgmRateLimiter = limitBy({
    category: 'sgm',
    windowMs: sgmPolicy.windowMs,
    max: sgmPolicy.max,
    keyGenerator: (req) => req.serviceAuth?.credential?.id
  });

  const deviceController = createDeviceController({
    deviceEnrollmentService,
    commandService,
    eventService
  });
  const sgmController = createSgmController({
    serviceAuthService,
    storeService,
    sectorService,
    deviceService,
    deviceEnrollmentService,
    deviceLifecycleService,
    commandService,
    eventService
  });

  const v1Router = express.Router();
  v1Router.use(
    '/device',
    createDeviceRouter({
      controller: deviceController,
      authenticateDevice,
      enrollmentRateLimiter,
      deviceRateLimiter
    })
  );
  v1Router.use(
    '/sgm',
    createSgmRouter({
      controller: sgmController,
      authenticateService,
      requireStoreScope,
      requireDeviceScope,
      sgmRateLimiter
    })
  );

  return v1Router;
}

export function createApp({ prisma, rateLimitStore, rateLimits, env = defaultEnv } = {}) {
  const resolvedRateLimitStore = resolveRateLimitStore({ env, rateLimitStore });
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  app.use(requestIdMiddleware);
  app.use(express.json({ limit: '64kb' }));

  // Health check
  app.get('/health', (req, res) => {
    return res.status(200).json({
      status: 'ok',
      service: 'iot-platform-api',
      timestamp: new Date().toISOString(),
      uptime: process.uptime()
    });
  });

  if (prisma) {
    app.use('/v1', buildV1Router(prisma, { rateLimitStore: resolvedRateLimitStore, rateLimits }));
  } else {
    let cachedRouterPromise = null;
    app.use('/v1', async (req, res, next) => {
      try {
        if (!cachedRouterPromise) {
          cachedRouterPromise = import('./db/prisma.js').then(({ prisma: defaultPrisma }) =>
            buildV1Router(defaultPrisma, { rateLimitStore: resolvedRateLimitStore, rateLimits })
          );
        }
        const v1Router = await cachedRouterPromise;
        return v1Router(req, res, next);
      } catch (error) {
        cachedRouterPromise = null;
        return next(error);
      }
    });
  }

  // Fallback 404 após as rotas e tratamento de erros por último.
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

const app = createApp();

export default app;
