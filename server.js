const path = require('node:path');
const fs = require('node:fs');
const { createBackendRuntime } = require('./lib/backend-runtime');
const { installBackend, mutationGuard, installStatic, errorHandler } = require('./lib/backend-http');
const { buildPalette } = require('./lib/palette');

function createApp({ env = process.env, root = __dirname, express = require('express'), Database = require('better-sqlite3'), request } = {}) {
  const app = express();
  app.disable('x-powered-by');
  if (env.TRUST_PROXY === '1') app.set('trust proxy', 1);
  const dbPath = env.DB_PATH || path.join(root, 'solara.db');
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS playback_store (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS favorites_store (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
  const runtime = createBackendRuntime({ root, dbPath, env, request });

  app.use(mutationGuard);
  app.use(express.json({ limit: '1mb' }));

  // Keep the existing SQLite storage schema, wire format and parameterized values.
  const favoriteKeys = new Set(['favoriteSongs', 'currentFavoriteIndex', 'favoritePlayMode', 'favoritePlaybackTime']);
  app.get('/api/storage', (req, res) => {
    const { status, keys: keysParam } = req.query;
    if (status) return res.json({ remoteAvailable: true });
    if (keysParam !== undefined && typeof keysParam !== 'string') return res.status(400).json({ error: 'Invalid keys' });
    const keys = (keysParam || '').split(',').map(key => key.trim()).filter(Boolean);
    const data = {};
    try {
      for (const key of keys) {
        const table = favoriteKeys.has(key) ? 'favorites_store' : 'playback_store';
        const row = db.prepare(`SELECT value FROM ${table} WHERE key = ?`).get(key);
        Object.defineProperty(data, key, { value: row ? row.value : null, enumerable: true });
      }
      res.json({ remoteAvailable: true, data });
    } catch (error) {
      console.error('Storage get error:', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  app.post('/api/storage', (req, res) => {
    const { data } = req.body || {};
    if (!data || typeof data !== 'object' || Array.isArray(data)) return res.status(400).json({ error: 'Missing or invalid data' });
    try {
      const upsertPlayback = db.prepare('INSERT OR REPLACE INTO playback_store (key, value) VALUES (?, ?)');
      const upsertFavorites = db.prepare('INSERT OR REPLACE INTO favorites_store (key, value) VALUES (?, ?)');
      const transaction = db.transaction(items => {
        for (const [key, value] of Object.entries(items)) {
          const statement = favoriteKeys.has(key) ? upsertFavorites : upsertPlayback;
          statement.run(key, typeof value === 'string' ? value : JSON.stringify(value));
        }
      });
      transaction(data);
      res.json({ success: true });
    } catch (error) {
      console.error('Storage post error:', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  app.delete('/api/storage', (req, res) => {
    const queryKeys = req.query.keys;
    const bodyKeys = req.body?.keys;
    if ((queryKeys !== undefined && typeof queryKeys !== 'string') || (bodyKeys !== undefined && (!Array.isArray(bodyKeys) || bodyKeys.some(key => typeof key !== 'string')))) {
      return res.status(400).json({ error: 'Invalid keys' });
    }
    const keys = queryKeys ? queryKeys.split(',').map(key => key.trim()).filter(Boolean) : bodyKeys || [];
    if (keys.length === 0) return res.json({ success: true });
    try {
      const deletePlayback = db.prepare('DELETE FROM playback_store WHERE key = ?');
      const deleteFavorites = db.prepare('DELETE FROM favorites_store WHERE key = ?');
      const transaction = db.transaction(items => {
        for (const key of items) (favoriteKeys.has(key) ? deleteFavorites : deletePlayback).run(key);
      });
      transaction(keys);
      res.json({ success: true });
    } catch (error) {
      console.error('Storage delete error:', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  installBackend(app, { ...runtime, buildPalette });
  installStatic(app, root);
  app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
  app.use(errorHandler);
  return { app, db, runtime };
}

if (require.main === module) {
  require('dotenv').config();
  const { app } = createApp();
  const port = process.env.PORT || 3000;
  const host = process.env.HOST || '0.0.0.0';
  app.listen(port, host, () => {
    console.log(`Solara server listening on ${host}:${port}`);
    console.log(`Using SQLite database at: ${path.resolve(process.env.DB_PATH || 'solara.db')}`);
  });
}

module.exports = { createApp };
