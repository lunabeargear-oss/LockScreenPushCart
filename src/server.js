'use strict';

const path = require('path');
const express = require('express');
const { LockPassDB } = require('./db');
const { createApplePasskitRouter } = require('./routes/applePasskit');
const { createInstallRouter } = require('./routes/install');
const { createWebhooksRouter } = require('./routes/webhooks');
const { createApiRouter } = require('./routes/api');
const { startSquarespacePoller } = require('./services/squarespace');
const { startCartScheduler } = require('./services/cartPusher');

const STARTED_AT = Date.now();

async function createApp() {
  const db = new LockPassDB();
  await db.init();

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });
  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: true }));

  app.get('/health', (req, res) => {
    res.json({
      ok: true,
      db_mode: db.mode,
      uptime_seconds: Math.round((Date.now() - STARTED_AT) / 1000),
      timestamp: new Date().toISOString()
    });
  });

  app.use('/apple', createApplePasskitRouter(db));
  app.use('/', createInstallRouter(db));
  app.use('/api/v1/webhooks', createWebhooksRouter(db));
  app.use('/api/v1', createApiRouter(db));
  app.use(express.static(path.join(__dirname, '..', 'public')));

  return { app, db };
}

if (require.main === module) {
  const PORT = Number(process.env.PORT || 3000);
  createApp()
    .then(({ app, db }) => {
      startSquarespacePoller(db);
      startCartScheduler(db);
      if (process.env.NODE_ENV === 'production' && !process.env.ADMIN_API_KEY) {
        console.warn('ADMIN_API_KEY is not set: the admin dashboard and API are LOCKED until you set it.');
      }
      app.listen(PORT, () => {
        console.log(`LockPass running on http://localhost:${PORT} (DB mode: ${db.mode})`);
      });
    })
    .catch((err) => {
      console.error('Failed to start LockPass:', err);
      process.exit(1);
    });
}

module.exports = { createApp };
