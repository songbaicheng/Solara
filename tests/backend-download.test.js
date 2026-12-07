const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Readable } = require('node:stream');
const { createDownloader } = require('../lib/download-pipeline');

const flac = Buffer.concat([Buffer.from('fLaC'), Buffer.from([128, 0, 0, 34]), Buffer.alloc(34), Buffer.from([255, 248, 0, 0])]);

function upstream(buffer = flac, headers = {}) {
  return Object.assign(Readable.from([buffer.subarray(0, 3), buffer.subarray(3)]), {
    statusCode: 200,
    headers: { 'content-type': 'audio/flac', 'content-length': String(buffer.length), ...headers },
  });
}

async function temp(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'solara-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

const input = { url: 'https://cdn.example.com/file', filename: '../a.mp3' };

test('checks actual format, hashes final tagged contents and never clobbers an existing file', async t => {
  const directory = await temp(t);
  const existing = path.join(directory, 'a.flac');
  await fs.writeFile(existing, 'keep me');
  const tagged = Buffer.concat([flac, Buffer.from('result')]);
  const warnings = ['Lyrics unavailable'];
  const download = createDownloader({ request: async () => upstream(), maxBytes: 1024,
    tag: async ({ inputPath, outputPath, format }) => {
      assert.equal(format, 'flac');
      assert.equal(path.basename(inputPath), '.solara-b7cfdd37-83de-4ede-8b98-74fd312636fa.part');
      assert.deepEqual(await fs.readFile(inputPath), flac);
      await fs.writeFile(outputPath, tagged, { flag: 'wx' });
      return { written: true, warnings };
    },
  });
  const parameters = { ...input, directory, song: { name: 'a' }, jobId: 'b7cfdd37-83de-4ede-8b98-74fd312636fa' };
  const first = await download(parameters);
  assert.equal(first.filename, 'a (2).flac');
  assert.equal(first.bytes, tagged.length);
  assert.equal(first.sha256, createHash('sha256').update(tagged).digest('hex'));
  assert.deepEqual(first.warnings, warnings);
  assert.deepEqual(await download(parameters), first);
  assert.equal(await fs.readFile(existing, 'utf8'), 'keep me');
  assert.deepEqual((await fs.readdir(directory)).sort(), ['a (2).flac', 'a.flac']);
});

test('rejects invalid MIME, bogus magic, mismatched lengths and byte limits before metadata', async t => {
  const directory = await temp(t);
  for (const response of [
    upstream(flac, { 'content-type': 'text/html' }),
    upstream(Buffer.from('{"error":"missing"}')),
    upstream(flac, { 'content-length': String(flac.length + 1) }),
    upstream(flac, { 'content-length': '5000' }),
  ]) {
    const download = createDownloader({ request: async () => response, maxBytes: 100, tag: () => assert.fail('must validate before tagging') });
    await assert.rejects(download({ ...input, directory, song: { name: 'a' } }), { status: 502 });
  }
  const large = upstream(Buffer.concat([flac, Buffer.alloc(100)]));
  delete large.headers['content-length'];
  const download = createDownloader({ request: async () => large, maxBytes: 100 });
  await assert.rejects(download({ ...input, directory }), { status: 502 });
  assert.deepEqual(await fs.readdir(directory), []);
});

test('cleans staged files on network errors or disconnect and preserves audio on tag failure', async t => {
  const directory = await temp(t);
  const controller = new AbortController();
  const broken = async function* () { yield flac; throw new Error('socket ended'); };
  const stalled = async function* () { yield flac; controller.abort(new Error('disconnected')); };
  for (const [chunks, signal] of [[broken, undefined], [stalled, controller.signal]]) {
    const download = createDownloader({ request: async () => Object.assign(Readable.from(chunks()), {
      statusCode: 200, headers: { 'content-type': 'audio/flac' },
    }), maxBytes: 1024 });
    await assert.rejects(download({ ...input, directory, signal }));
  }
  assert.deepEqual(await fs.readdir(directory), []);
  const download = createDownloader({ request: async () => upstream(), maxBytes: 1024, tag: async ({ outputPath }) => {
    await fs.writeFile(outputPath, 'corrupt');
    throw new Error('writer failure');
  } });
  const result = await download({ ...input, directory, song: { name: 'a' } });
  assert.deepEqual(result.warnings, ['Metadata could not be written']);
  assert.deepEqual(await fs.readFile(path.join(directory, result.filename)), flac);
  assert.deepEqual(await fs.readdir(directory), ['a.flac']);
});
