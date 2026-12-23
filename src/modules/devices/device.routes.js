import { Router } from 'express';

export function createDeviceRouter({
  controller,
  authenticateDevice,
  enrollmentRateLimiter,
  deviceRateLimiter
}) {
  const router = Router();

  router.post('/enroll', enrollmentRateLimiter, controller.enroll);

  router.post('/me/commands/poll', authenticateDevice, deviceRateLimiter, controller.pollCommands);
  router.post(
    '/me/commands/:commandId/ack',
    authenticateDevice,
    deviceRateLimiter,
    controller.acknowledgeCommand
  );
  router.post(
    '/me/commands/:commandId/result',
    authenticateDevice,
    deviceRateLimiter,
    controller.completeCommand
  );
  router.post('/me/events', authenticateDevice, deviceRateLimiter, controller.ingestEvent);

  return router;
}
