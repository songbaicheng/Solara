const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createBackendRuntime } = require('../lib/backend-runtime');

async function setup(t, overrides = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solara-runtime-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const calls = [];
  const request = async value => {
    calls.push(value);
    const url = new URL(value);
    if (url.pathname === '/api') {
      return Object.assign(Readable.from([JSON.stringify({ url: 'https://cdn.example.com/track' })]), { statusCode: 200, headers: {} });
    }
    return Object.assign(Readable.from([Buffer.from([255, 251, 144, 0, 0, 0, 0, 0])]), { statusCode: 200,
      headers: { 'content-type': 'audio/mpeg', 'content-length': '8' } });
  };
  const runtime = createBackendRuntime({ root, dbPath: path.join(root, 'data/solara.db'), env: {
    API_BASE_URL: 'https://api.example.com/api', NAS_DOWNLOAD_DIR: path.join(root, 'music'),
  }, request, ...overrides });
  return { runtime, calls, root };
}

test('new jobs resolve track URLs on server and preserve quality without trusting client URLs', async t => {
  const { runtime, calls } = await setup(t);
  const [job] = runtime.queue.enqueue([{ id: 'track+==', name: 'Song', artist: ['Artist'], source: 'joox', url: 'http://127.0.0.1/' }], '999');
  let state;
  for (let index = 0; index < 200; index++) {
    state = runtime.queue.list().find(item => item.id === job.id);
    if (['completed', 'failed'].includes(state.status)) break;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(state.status, 'completed');
  assert.equal(state.filename, 'Song - Artist.mp3');
  const parameters = new URL(calls[0]).searchParams;
  assert.equal(parameters.get('id'), 'track+==');
  assert.equal(parameters.get('br'), '999');
  assert.ok(calls.every(url => !url.includes('127.0.0.1')));
  assert.ok((await fs.stat(path.join(runtime.directory, state.filename))).size > 8);
});

test('legacy browser downloads isolate temporary files and reject missing fields', async t => {
  const { runtime } = await setup(t);
  await assert.rejects(runtime.runLegacy({ filename: 'a' }, { browser: true }), { status: 400 });
  const result = await runtime.runLegacy({ url: 'https://cdn.example.com/track', filename: '../../outside.mp3' }, { browser: true });
  assert.ok(result.path.startsWith(runtime.tempDirectory + path.sep));
  assert.equal(result.filename, 'outside.mp3');
  assert.equal(result.bytes, 8);
  await result.cleanup();
  await assert.rejects(fs.stat(result.path), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(runtime.directory), []);
});

test('restart marks active jobs failed and cleans only their reserved staging files', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solara-recovery-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const data = path.join(root, 'data');
  const directory = path.join(root, 'music');
  await fs.mkdir(data);
  await fs.mkdir(directory);
  const id = 'b7cfdd37-83de-4ede-8b98-74fd312636fa';
  await fs.writeFile(path.join(data, 'downloads.json'), JSON.stringify({ version: 1, jobs: [{
    id, song: { id: 'abc', source: 'joox', name: 'Song', artist: [] }, quality: '320', status: 'downloading', progress: 45,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  }] }));
  for (const filename of [`.solara-${id}.part`, `.solara-${id}.part.tags.part`, 'keep.mp3']) await fs.writeFile(path.join(directory, filename), 'data');
  const runtime = createBackendRuntime({ root, dbPath: path.join(data, 'solara.db'), env: { NAS_DOWNLOAD_DIR: directory } });
  assert.equal(runtime.queue.list()[0].status, 'failed');
  assert.match(runtime.queue.list()[0].error, /restart/);
  assert.deepEqual(await fs.readdir(directory), ['keep.mp3']);
});

test('runtime rejects invalid size configuration and bounds parallel legacy transfers', async t => {
  assert.throws(() => createBackendRuntime({ env: { MAX_DOWNLOAD_BYTES: '-1' } }), /MAX_DOWNLOAD_BYTES/);
  let running = 0;
  let peak = 0;
  const waiters = [];
  const { runtime } = await setup(t, { download: async ({ signal }) => {
    running++;
    peak = Math.max(peak, running);
    await new Promise(resolve => waiters.push(resolve));
    signal?.throwIfAborted();
    running--;
    return { filename: 'a.mp3', warnings: [] };
  } });
  const transfers = [1, 2, 3].map(() => runtime.runLegacy({ url: 'https://cdn.example.com/', filename: 'a.mp3' }, { browser: false }));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(running, 2);
  waiters.shift()();
  await new Promise(resolve => setTimeout(resolve, 10));
  waiters.shift()();
  waiters.shift()();
  await Promise.all(transfers);
  assert.equal(peak, 2);
});
