export function createDeviceController({
  deviceEnrollmentService,
  commandService,
  eventService
}) {
  return Object.freeze({
    async enroll(req, res) {
      const result = await deviceEnrollmentService.consumeEnrollment({
        ...(req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}),
        requestId: req.requestId
      });

      return res.status(result.idempotent ? 200 : 201).json(result);
    },

    async pollCommands(req, res) {
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const commands = await commandService.claimForPolling(req.deviceAuth.device.id, {
        limit: body.limit
      });

      return res.status(200).json({ commands });
    },

    async acknowledgeCommand(req, res) {
      const command = await commandService.acknowledge({
        commandId: req.params.commandId,
        deviceId: req.deviceAuth.device.id
      });

      return res.status(200).json({ command });
    },

    async completeCommand(req, res) {
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const command = await commandService.complete({
        ...body,
        commandId: req.params.commandId,
        deviceId: req.deviceAuth.device.id
      });

      return res.status(200).json({ command });
    },

    async ingestEvent(req, res) {
      const result = await eventService.ingest(req.deviceAuth.device.id, req.body);

      return res.status(result.duplicate ? 200 : 201).json(result);
    }
  });
}
