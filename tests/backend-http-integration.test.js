const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { createApp } = require('../server');
const { createPublicRequester } = require('../lib/public-network');

let dependenciesAvailable = true;
try { require.resolve('express'); require.resolve('better-sqlite3'); }
catch { dependenciesAvailable = false; }
const integration = (name, fn) => test(name, { skip: dependenciesAvailable ? false : 'Requires existing Express and better-sqlite3 (no automatic install)', timeout: 10000 }, fn);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const song = { id: 'track+==', source: 'joox', name: '晴天', artist: ['周杰倫'], album: '葉惠美', pic_id: 'cover' };

async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('HTTP transfer did not settle and clean up within 2 seconds');
}

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'solara-http-'));
  const audio = Buffer.alloc(1024 * 1024 + 17, 7);
  Buffer.from([255, 251, 144, 0]).copy(audio);
  let slowStarted;
  const slow = new Promise(resolve => { slowStarted = resolve; });
  let slowClosed;
  const disconnected = new Promise(resolve => { slowClosed = resolve; });
  const upstream = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.example');
    if (url.pathname === '/api') {
      const type = url.searchParams.get('types');
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify(type === 'lyric' ? { lyric: '[00:00]Test lyric' } : { url: `https://fixture.example/${type === 'pic' ? 'cover' : 'audio'}` }));
    }
    if (url.pathname === '/cover') {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' });
      return res.end(Buffer.from([255, 216, 255, 224, 1, 2, 3]));
    }
    if (url.pathname === '/html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<html>not audio</html>');
    }
    if (url.pathname === '/oversized') {
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': 9 * 1024 * 1024 });
      return res.end(audio);
    }
    res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': audio.length });
    if (url.pathname === '/slow') {
      res.write(audio.subarray(0, 4096));
      slowStarted();
      res.once('close', slowClosed);
      return;
    }
    res.end(audio);
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  // Retain URL/DNS/size/format validation. Only the socket destination is a
  // loopback fixture; no test depends on public DNS, credentials, or a CDN.
  const request = createPublicRequester({
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    connect: (url, _record, { headers, signal }) => new Promise((resolve, reject) => {
      http.get({ hostname: '127.0.0.1', port: upstream.address().port, path: url.pathname + url.search, headers, signal }, resolve).on('error', reject);
    }),
  });
  const env = { DB_PATH: path.join(root, 'data/solara.db'), NAS_DOWNLOAD_DIR: path.join(root, 'nas'), API_BASE_URL: 'https://fixture.example/api', MAX_DOWNLOAD_BYTES: String(8 * 1024 * 1024) };
  const { app, db, runtime } = createApp({ root, env, request });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    upstream.closeAllConnections();
    await Promise.all([new Promise(resolve => server.close(resolve)), new Promise(resolve => upstream.close(resolve))]);
    db.close();
    await fs.rm(root, { force: true, recursive: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (route, body, options = {}) => fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(4000), ...options });
  return { root, base, env, request, runtime, audio, post, slow, disconnected };
}

integration('HTTP browser attachments finish with correct SHA, metadata, Unicode names and isolated concurrent files', async t => {
  const { post, runtime, audio } = await setup(t);
  const results = await Promise.all([1, 2, 3].map(async index => {
    const response = await post('/api/download', { url: 'https://fixture.example/audio', filename: `${song.name}-${index}.mp3`, song });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-disposition'), /attachment;.*filename\*=UTF-8''/);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.toString('ascii', 0, 3), 'ID3');
    assert.deepEqual(bytes.subarray(-audio.length), audio);
    assert.equal(Number(response.headers.get('content-length')), bytes.length);
    assert.equal(response.headers.get('x-content-sha256'), hash(bytes));
    return response.headers.get('content-disposition');
  }));
  assert.equal(new Set(results).size, 3);
  await until(async () => (await fs.readdir(runtime.tempDirectory)).length === 0);
  assert.deepEqual(await fs.readdir(runtime.directory), []);
});

integration('HTTP caller disconnect aborts upstream and removes browser staging files without damaging the next request', async t => {
  const { post, runtime, slow, disconnected } = await setup(t);
  const controller = new AbortController();
  const pending = post('/api/download', { url: 'https://fixture.example/slow', filename: 'cancel.mp3' }, { signal: controller.signal });
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  await slow;
  controller.abort();
  await rejected;
  await disconnected;
  await until(async () => (await fs.readdir(runtime.tempDirectory)).length === 0);
  const response = await post('/api/download', { url: 'https://fixture.example/audio', filename: 'after.mp3' });
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  await until(async () => (await fs.readdir(runtime.tempDirectory)).length === 0);
});

integration('HTTP legacy APIs reject SSRF, oversized and non-audio responses and clean temporary files', async t => {
  const { post, runtime } = await setup(t);
  for (const [url, status] of [['http://127.0.0.1/secret', 400], ['https://fixture.example/html', 502], ['https://fixture.example/oversized', 502]]) {
    const response = await post('/api/download', { url, filename: 'bad.mp3' });
    assert.equal(response.status, status);
    assert.equal(typeof (await response.json()).error, 'string');
  }
  assert.deepEqual(await fs.readdir(runtime.tempDirectory), []);
});

integration('HTTP serves explicitly listed nested frontend assets without exposing backend files or arbitrary scripts', async t => {
  const { root, base } = await setup(t);
  const fixtures = {
    'css/tokens/theme.css': ':root { --test: 1; }',
    'css/components/controls.css': '.test { display: block; }',
    'js/core/audio.js': 'export const test = 1;',
    'js/mobile/toolbar.js': 'export const toolbar = 1;',
    'manifest.json': '{"name":"Solara"}',
    'server.js': 'PRIVATE BACKEND',
    'js/private.js': 'NOT IN MANIFEST',
    'css/private.css': 'NOT IN MANIFEST',
  };
  for (const [name, content] of Object.entries(fixtures)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), content);
  }
  for (const name of Object.keys(fixtures).slice(0, 5)) {
    const response = await fetch(`${base}/${name}`);
    assert.equal(response.status, 200, name);
    assert.match(response.headers.get('content-type'), name.endsWith('.css') ? /text\/css/ : name.endsWith('.js') ? /javascript/ : /json/);
    assert.equal(await response.text(), fixtures[name]);
  }
  for (const name of ['server.js', 'js/private.js', 'css/private.css', 'data/solara.db', 'data/downloads.json', 'lib/backend-http.js', '.env']) {
    assert.equal((await fetch(`${base}/${name}`)).status, 404, name);
  }
});

integration('HTTP NAS legacy, durable queue and real SQLite storage survive a second application instance', async t => {
  const { post, runtime, root, env, request } = await setup(t);
  let response = await post('/api/nas-download', { url: 'https://fixture.example/audio', filename: 'NAS.mp3', song });
  assert.equal(response.status, 200);
  const saved = await response.json();
  assert.equal(hash(await fs.readFile(path.join(runtime.directory, saved.filename))), saved.sha256);
  response = await post('/api/storage', { data: { favoriteSongs: [song], playbackTime: 42 } });
  assert.equal(response.status, 200);
  response = await post('/api/downloads', { songs: [song], quality: '320' });
  assert.equal(response.status, 202);
  const id = (await response.json()).jobs[0].id;
  await until(() => runtime.queue.list().find(job => job.id === id)?.status === 'completed');
  const second = createApp({ root, env, request });
  t.after(() => second.db.close());
  assert.equal(second.runtime.queue.list().find(job => job.id === id).status, 'completed');
  const row = second.db.prepare('SELECT value FROM favorites_store WHERE key = ?').get('favoriteSongs');
  assert.deepEqual(JSON.parse(row.value), [song]);
  assert.equal(second.db.prepare('SELECT value FROM playback_store WHERE key = ?').get('playbackTime').value, '42');
});
