const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { installBackend, mutationGuard, staticAssets } = require('../lib/backend-http');

function harness(overrides = {}) {
  const handlers = new Map();
  const app = { get: (route, fn) => handlers.set(`GET ${route}`, fn), post: (route, fn) => handlers.set(`POST ${route}`, fn) };
  const dependency = {
    directory: '/music', version: 'test-version', revision: 'test-revision',
    music: { sources: [{ value: 'all', label: '全部' }], search: async () => ({ songs: [{ id: 1 }], failedSources: ['joox'] }), proxy: async () => ({ lyric: 'abc' }) },
    queue: { list: () => [{ id: 'job', status: 'completed' }], enqueue: songs => songs, retry: id => ({ id, status: 'queued' }) },
    ...overrides,
  };
  installBackend(app, dependency);
  return async function call(method, route, fields = {}) {
    const req = Object.assign(new EventEmitter(), { query: {}, body: {}, headers: {}, params: {}, protocol: 'http', get: key => key === 'host' ? 'nas.example.com' : undefined }, fields);
    const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: {}, writableEnded: false,
      status(code) { this.statusCode = code; return this; }, set(name, value) { this.headers[name.toLowerCase()] = value; return this; },
      json(data) { this.data = data; this.writableEnded = true; return this; },
    }, fields.response ?? {});
    let failure;
    await handlers.get(`${method} ${route}`)(req, res, error => { failure = error; });
    if (failure) throw failure;
    return res;
  };
}

test('health, sources, search array with partial headers and queue contracts', async () => {
  const call = harness();
  const health = (await call('GET', '/api/health')).data;
  assert.equal(health.status, 'ok');
  assert.equal(health.version, 'test-version');
  assert.equal(health.revision, 'test-revision');
  assert.deepEqual((await call('GET', '/api/sources')).data.sources, [{ value: 'all', label: '全部' }]);
  const search = await call('GET', '/proxy', { query: { types: 'search' } });
  assert.deepEqual(search.data, [{ id: 1 }]);
  assert.equal(search.headers['x-solara-partial'], 'true');
  assert.equal(search.headers['x-solara-failed-sources'], 'joox');
  assert.deepEqual((await call('GET', '/proxy', { query: { types: 'lyric', id: 'x' } })).data, { lyric: 'abc' });
  assert.deepEqual((await call('GET', '/api/downloads')).data, { jobs: [{ id: 'job', status: 'completed' }], directory: '/music' });
  const enqueued = await call('POST', '/api/downloads', { body: { songs: [{ id: 'x' }], quality: '999' } });
  assert.equal(enqueued.statusCode, 202);
  assert.deepEqual(enqueued.data, { jobs: [{ id: 'x' }] });
  assert.deepEqual((await call('POST', '/api/downloads/:id/retry', { params: { id: 'x' } })).data, { job: { id: 'x', status: 'queued' } });
});

test('browser legacy transfers clean temporary files even when response setup fails', async () => {
  let cleaned = 0;
  const call = harness({ runLegacy: async (_body, { browser }) => {
    assert.equal(browser, true);
    return { path: '/private/temp/song.mp3', filename: 'song.mp3', warnings: ['Cover unavailable'], sha256: 'a'.repeat(64), cleanup: async () => { cleaned++; } };
  } });
  await assert.rejects(call('POST', '/api/download', { response: { download() { throw new Error('response unavailable'); } } }), /response unavailable/);
  assert.equal(cleaned, 1);
  const res = await call('POST', '/api/download', { response: { download(file, filename, callback) {
    assert.equal(file, '/private/temp/song.mp3');
    assert.equal(filename, 'song.mp3');
    callback();
  } } });
  assert.equal(res.headers['x-solara-warnings'], 'Cover unavailable');
  assert.equal(cleaned, 2);
});

test('rejects cross-origin mutations and exposes only specific public assets', () => {
  const res = { status(code) { this.statusCode = code; return this; }, json(data) { this.data = data; } };
  const request = headers => ({ method: 'POST', protocol: 'http', headers, get: () => 'nas.example.com:3000' });
  mutationGuard(request({ origin: 'https://evil.example' }), res, () => assert.fail());
  assert.equal(res.statusCode, 403);
  mutationGuard(request({ origin: 'null' }), res, () => assert.fail());
  assert.equal(res.statusCode, 403);
  let permitted = 0;
  mutationGuard(request({ origin: 'http://nas.example.com:3000' }), res, () => permitted++);
  mutationGuard(request({}), res, () => permitted++);
  assert.equal(permitted, 2);
  mutationGuard(request({ origin: 'https://music.example.net', 'sec-fetch-site': 'same-origin' }), res, () => permitted++);
  assert.equal(permitted, 3);
  for (const [origin, site] of [
    ['https://other.example.net', 'same-site'],
    ['http://nas.example.com:3000', 'cross-site'],
    ['null', 'same-origin'],
  ]) {
    mutationGuard(request({ origin, 'sec-fetch-site': site }), res, () => assert.fail());
    assert.equal(res.statusCode, 403);
  }
  for (const pathname of ['/server.js', '/solara.db', '/.env', '/package.json', '/lib/palette.js', '/downloads/a.mp3']) {
    assert.equal(staticAssets.has(pathname), false);
  }
  for (const pathname of ['/', '/index.html', '/js/index.js', '/js/nas-workbench.js', '/css/style.css', '/css/nas-workbench.css', '/Preview.gif']) {
    assert.equal(staticAssets.has(pathname), true);
  }
});
