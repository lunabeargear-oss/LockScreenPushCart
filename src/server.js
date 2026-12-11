'use strict';

const path = require('path');
const express = require('express');
const { LockPassDB } = require('./db');
const { createApplePasskitRouter } = require('./routes/applePasskit');
const { createInstallRouter } = require('./routes/install');
const { createWebhooksRouter } = require('./routes/webhooks');
const { createApiRouter } = require('./routes/api');
const { startSquarespacePoller } = require('./services/squarespace');

async function createApp() {
  const db = new LockPassDB();
  await db.init();

  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: true }));

  app.get('/health', (req, res) => {
    res.json({ ok: true, db_mode: db.mode, timestamp: new Date().toISOString() });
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
