import { ServiceError } from '../../../shared/errors/service-error.js';
import { SGM_SCOPES } from '../../security/scopes.js';

function parseOptionalQueryInt(value) {
  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) {
    return Number.NaN;
  }

  return Number(value.trim());
}

function getAuditUserId(req, fallback) {
  const headerUserId = req.get('x-audit-user-id')?.trim();
  return headerUserId || fallback;
}

export function createSgmController({
  serviceAuthService,
  storeService,
  sectorService,
  deviceService,
  deviceEnrollmentService,
  deviceLifecycleService,
  commandService,
  eventService
}) {
  return Object.freeze({
    async listStores(req, res) {
      const stores = await serviceAuthService.listAuthorizedStores({
        serviceClientId: req.serviceAuth.serviceClient.id,
        serviceCredentialId: req.serviceAuth.credential.id,
        requiredScopes: [SGM_SCOPES.STORES_READ],
        requestId: req.requestId
      });

      return res.status(200).json({ stores });
    },

    async getStore(req, res) {
      const store = await storeService.findById(req.params.storeId);
      return res.status(200).json({ store });
    },

    async listSectors(req, res) {
      const sectors = await sectorService.listByStore(req.params.storeId);
      return res.status(200).json({ sectors });
    },

    async createSector(req, res) {
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      if (body.storeId !== undefined && body.storeId !== req.params.storeId) {
        throw new ServiceError(
          'STORE_ID_MISMATCH',
          'O storeId do corpo deve coincidir com o identificador da rota.',
          400
        );
      }

      const sector = await sectorService.create({
        ...body,
        storeId: req.params.storeId
      });

      return res.status(201).json({ sector });
    },

    async listDevicesBySector(req, res) {
      await sectorService.findByIdInStore(req.params.sectorId, req.params.storeId);
      const devices = await deviceService.listBySector(req.params.sectorId);
      return res.status(200).json({ devices });
    },

    async createDevice(req, res) {
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      await sectorService.findByIdInStore(body.sectorId, req.params.storeId);
      const device = await deviceService.create(body);
      return res.status(201).json({ device });
    },

    async getDevice(req, res) {
      const device = await deviceService.findById(req.params.deviceId);
      return res.status(200).json({ device });
    },

    async issueEnrollment(req, res) {
      const enrollment = await deviceEnrollmentService.issueEnrollment({
        deviceId: req.params.deviceId,
        serviceClientId: req.serviceAuth.serviceClient.id,
        serviceCredentialId: req.serviceAuth.credential.id,
        requestId: req.requestId
      });

      return res.status(201).json({ enrollment });
    },

    async activateDevice(req, res) {
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const result = await deviceLifecycleService.activate({
        deviceId: req.params.deviceId,
        serviceClientId: req.serviceAuth.serviceClient.id,
        serviceCredentialId: req.serviceAuth.credential.id,
        reasonCode: body.reasonCode,
        requestId: req.requestId
      });

      return res.status(200).json(result);
    },

    async disableDevice(req, res) {
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const result = await deviceLifecycleService.disable({
        deviceId: req.params.deviceId,
        serviceClientId: req.serviceAuth.serviceClient.id,
        serviceCredentialId: req.serviceAuth.credential.id,
        reasonCode: body.reasonCode,
        requestId: req.requestId
      });

      return res.status(200).json(result);
    },

    async revokeDeviceCredential(req, res) {
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const result = await deviceLifecycleService.revokeCredential({
        deviceId: req.params.deviceId,
        credentialId: req.params.credentialId,
        serviceClientId: req.serviceAuth.serviceClient.id,
        serviceCredentialId: req.serviceAuth.credential.id,
        reasonCode: body.reasonCode,
        requestId: req.requestId
      });

      return res.status(200).json(result);
    },

    async createCommand(req, res) {
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      if (body.deviceId !== undefined && body.deviceId !== req.params.deviceId) {
        throw new ServiceError(
          'DEVICE_ID_MISMATCH',
          'O deviceId do corpo deve coincidir com o identificador da rota.',
          400
        );
      }

      const command = await commandService.create({
        ...body,
        deviceId: req.params.deviceId,
        requestedBy: body.requestedBy ?? getAuditUserId(req, req.serviceAuth.serviceClient.clientId)
      });

      return res.status(201).json({ command });
    },

    async getCommand(req, res) {
      const command = await commandService.findById(req.params.commandId, req.params.deviceId);
      return res.status(200).json({ command });
    },

    async listDeviceEvents(req, res) {
      const limit = parseOptionalQueryInt(req.query.limit);
      const events = await eventService.listByDevice(req.params.deviceId, { limit });
      return res.status(200).json({ events });
    }
  });
}
