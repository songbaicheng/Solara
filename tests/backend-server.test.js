const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');

test('server boot wires backend and existing SQLite storage without installing optional libraries', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solara-server-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const routes = new Map();
  const uses = [];
  const app = { disable() {}, set() {}, use: (...args) => uses.push(args),
    get: (route, fn) => routes.set(`GET ${route}`, fn),
    post: (route, fn) => routes.set(`POST ${route}`, fn),
    delete: (route, fn) => routes.set(`DELETE ${route}`, fn) };
  const express = Object.assign(() => app, { json: () => (_req, _res, next) => next() });
  const stores = new Map();
  class Database {
    exec(sql) { assert.match(sql, /CREATE TABLE IF NOT EXISTS playback_store/); }
    prepare(sql) {
      const table = /(?:FROM|INTO) (\w+)/.exec(sql)?.[1];
      return {
        run(key, value) { if (sql.startsWith('DELETE')) stores.delete(`${table}:${key}`); else stores.set(`${table}:${key}`, value); },
        get(key) { const value = stores.get(`${table}:${key}`); return value === undefined ? undefined : { value }; },
      };
    }
    transaction(fn) { return fn; }
  }
  const { app: built } = createApp({ express, Database, root, env: { DB_PATH: path.join(root, 'data/solara.db') }, request: () => assert.fail('No network during boot') });
  assert.equal(built, app);
  assert.ok(uses.length >= 4);
  const response = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; }, json(data) { this.data = data; } });
  let res = response();
  routes.get('POST /api/storage')({ body: { data: { favoriteSongs: [{ id: 1 }], playbackTime: 15 } } }, res);
  assert.equal(res.data.success, true);
  assert.equal(stores.get('favorites_store:favoriteSongs'), '[{"id":1}]');
  assert.equal(stores.get('playback_store:playbackTime'), '15');
  res = response();
  routes.get('GET /api/storage')({ query: { keys: 'favoriteSongs,playbackTime' } }, res);
  assert.deepEqual(res.data.data, { favoriteSongs: '[{"id":1}]', playbackTime: '15' });
  res = response();
  routes.get('DELETE /api/storage')({ query: {}, body: { keys: ['favoriteSongs'] } }, res);
  assert.equal(stores.has('favorites_store:favoriteSongs'), false);
  assert.equal(stores.has('playback_store:playbackTime'), true);
  res = response();
  routes.get('GET /api/health')({}, res);
  assert.equal(res.data.status, 'ok');
  for (const route of ['GET /api/sources', 'GET /proxy', 'GET /palette', 'GET /api/downloads', 'POST /api/downloads', 'POST /api/downloads/:id/retry', 'POST /api/nas-download', 'POST /api/download']) {
    assert.ok(routes.has(route), route);
  }
});
