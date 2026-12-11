'use strict';

const express = require('express');
const { generatePkpassBuffer } = require('../services/appleWallet');
const { syncPassToKlaviyo, trackKlaviyoEvent } = require('../services/klaviyo');

function extractApplePassToken(req) {
  const auth = req.headers.authorization || '';
  const match = auth.match(/^ApplePass\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

/**
 * Official 5-endpoint Apple PassKit Web Service specification (`/apple/v1/...`).
 * Mounted at `/apple` so `webServiceURL` in `pass.json` is `https://your-domain.com/apple`.
 */
function createApplePasskitRouter(db) {
  const router = express.Router();

  // 1. Register a device to receive push notifications for a pass
  router.post('/v1/devices/:deviceLibraryId/registrations/:passTypeId/:serialNumber', async (req, res) => {
    try {
      const { deviceLibraryId, passTypeId, serialNumber } = req.params;
      const token = extractApplePassToken(req);
      const pushToken = req.body && req.body.pushToken;

      const pass = await db.getPassBySerial(serialNumber);
      if (!pass || !token || token !== pass.auth_token) {
        return res.status(401).end();
      }
      if (!pushToken) {
        return res.status(400).json({ error: 'Missing pushToken' });
      }

      const existingRegs = await db.listAppleRegistrationsForPass(pass.id);
      const alreadyRegistered = existingRegs.some(
        (r) => r.device_library_id === deviceLibraryId && r.pass_type_id === passTypeId
      );

      await db.upsertAppleRegistration({
        pass_id: pass.id,
        serial_number: serialNumber,
        pass_type_id: passTypeId,
        device_library_id: deviceLibraryId,
        push_token: pushToken
      });

      const updatedPass = await db.updatePass(pass.id, {
        wallet_os: 'ios',
        installed_at: pass.installed_at || new Date().toISOString()
      });

      const store = await db.getStoreById(pass.store_id);
      if (store) {
        const publicBaseUrl = `${req.protocol}://${req.get('host')}`;
        syncPassToKlaviyo(store, updatedPass, publicBaseUrl).catch(() => {});
        if (!alreadyRegistered) {
          trackKlaviyoEvent(store, updatedPass.customer_email, 'Wallet Pass Installed', {
            wallet_os: 'ios',
            serial_number: serialNumber
          }).catch(() => {});
        }
      }

      return res.status(alreadyRegistered ? 200 : 201).end();
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  // 2. Get serial numbers for passes associated with a device (optionally filtered by passesUpdatedSince)
  router.get('/v1/devices/:deviceLibraryId/registrations/:passTypeId', async (req, res) => {
    try {
      const { deviceLibraryId, passTypeId } = req.params;
      const { passesUpdatedSince } = req.query;

      const rows = await db.listUpdatedSerialsForDevice(deviceLibraryId, passTypeId, passesUpdatedSince);
      if (!rows.length) {
        return res.status(204).end();
      }

      const maxUpdated = Math.max(...rows.map((r) => r.updatedAt));
      return res.status(200).json({
        lastUpdated: String(maxUpdated),
        serialNumbers: rows.map((r) => r.serialNumber)
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  // 3. Get the latest version of a signed .pkpass
  router.get('/v1/passes/:passTypeId/:serialNumber', async (req, res) => {
    try {
      const { serialNumber } = req.params;
      const token = extractApplePassToken(req);

      const pass = await db.getPassBySerial(serialNumber);
      if (!pass || !token || token !== pass.auth_token) {
        return res.status(401).end();
      }

      const lastModDate = new Date(pass.updated_at);
      const ifModSince = req.headers['if-modified-since'];
      if (ifModSince && Math.floor(lastModDate.getTime() / 1000) <= Math.floor(new Date(ifModSince).getTime() / 1000)) {
        return res.status(304).end();
      }

      const store = await db.getStoreById(pass.store_id);
      if (!store) return res.status(404).end();

      const publicBaseUrl = process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;
      const { buffer } = await generatePkpassBuffer(store, pass, publicBaseUrl);

      res.setHeader('Content-Type', 'application/vnd.apple.pkpass');
      res.setHeader('Content-Disposition', `attachment; filename="${pass.serial_number}.pkpass"`);
      res.setHeader('Last-Modified', lastModDate.toUTCString());
      return res.status(200).send(buffer);
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  // 4. Unregister a device when the customer removes the pass from Apple Wallet
  router.delete('/v1/devices/:deviceLibraryId/registrations/:passTypeId/:serialNumber', async (req, res) => {
    try {
      const { deviceLibraryId, passTypeId, serialNumber } = req.params;
      const token = extractApplePassToken(req);

      const pass = await db.getPassBySerial(serialNumber);
      if (!pass || !token || token !== pass.auth_token) {
        return res.status(401).end();
      }

      await db.deleteAppleRegistration({
        device_library_id: deviceLibraryId,
        pass_type_id: passTypeId,
        serial_number: serialNumber
      });

      return res.status(200).end();
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  // 5. Receive PassKit diagnostic logs from iOS devices
  router.post('/v1/log', (req, res) => {
    const logs = (req.body && req.body.logs) || [];
    if (logs.length > 0) {
      console.warn('[Apple PassKit Device Log]', JSON.stringify(logs));
    }
    return res.status(200).end();
  });

  return router;
}

module.exports = { createApplePasskitRouter };
