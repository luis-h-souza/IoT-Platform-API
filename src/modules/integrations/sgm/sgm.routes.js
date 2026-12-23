import { Router } from 'express';
import { SGM_SCOPES } from '../../security/scopes.js';

export function createSgmRouter({
  controller,
  authenticateService,
  requireStoreScope,
  requireDeviceScope,
  sgmRateLimiter
}) {
  const router = Router();

  router.use(authenticateService, sgmRateLimiter);

  router.get('/stores', controller.listStores);
  router.get('/stores/:storeId', requireStoreScope(SGM_SCOPES.STORES_READ), controller.getStore);
  router.get(
    '/stores/:storeId/sectors',
    requireStoreScope(SGM_SCOPES.SECTORS_READ),
    controller.listSectors
  );
  router.post(
    '/stores/:storeId/sectors',
    requireStoreScope(SGM_SCOPES.SECTORS_CREATE),
    controller.createSector
  );
  router.get(
    '/stores/:storeId/sectors/:sectorId/devices',
    requireStoreScope(SGM_SCOPES.DEVICES_READ),
    controller.listDevicesBySector
  );
  router.post(
    '/stores/:storeId/devices',
    requireStoreScope(SGM_SCOPES.DEVICES_CREATE),
    controller.createDevice
  );

  router.get('/devices/:deviceId', requireDeviceScope(SGM_SCOPES.DEVICES_READ), controller.getDevice);
  router.post('/devices/:deviceId/enrollments', controller.issueEnrollment);
  router.post('/devices/:deviceId/activate', controller.activateDevice);
  router.post('/devices/:deviceId/disable', controller.disableDevice);
  router.post(
    '/devices/:deviceId/credentials/:credentialId/revoke',
    controller.revokeDeviceCredential
  );

  router.post(
    '/devices/:deviceId/commands',
    requireDeviceScope(SGM_SCOPES.COMMANDS_CREATE),
    controller.createCommand
  );
  router.get(
    '/devices/:deviceId/commands/:commandId',
    requireDeviceScope(SGM_SCOPES.COMMANDS_READ),
    controller.getCommand
  );
  router.get(
    '/devices/:deviceId/events',
    requireDeviceScope(SGM_SCOPES.EVENTS_READ),
    controller.listDeviceEvents
  );

  return router;
}
