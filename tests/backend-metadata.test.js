const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createMetadataWriter } = require('../lib/audio-metadata');

const song = { id: 'id+', source: 'joox', name: '歌曲', artist: ['藝人', 'Artist'], album: 'Album', pic_id: 'pic+==' };
const jpeg = Buffer.from([255, 216, 255, 217]);

async function fixture(t, audio) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solara-meta-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const inputPath = path.join(dir, 'in.part');
  const outputPath = path.join(dir, 'out.part');
  await fs.writeFile(inputPath, audio);
  return { inputPath, outputPath };
}

const music = { proxy: async params => {
  assert.equal(params.source, 'joox');
  if (params.types === 'lyric') return { lyric: '[00:00]歌詞' };
  assert.equal(params.id, 'pic+==');
  return { url: 'https://cdn.example.com/cover' };
} };
const request = async value => {
  assert.equal(value, 'https://cdn.example.com/cover');
  return Object.assign(Readable.from([jpeg]), { statusCode: 200, headers: { 'content-type': 'image/jpeg' } });
};

test('writes ID3v2.3 basic tags, lyrics and cover and replaces an existing ID3 tag', async t => {
  const audio = Buffer.from([255, 251, 144, 0, 0, 0, 0, 0]);
  const old = Buffer.concat([Buffer.from([73, 68, 51, 3, 0, 0, 0, 0, 0, 3]), Buffer.from('old'), audio]);
  const paths = await fixture(t, old);
  const tag = createMetadataWriter({ music, request });
  assert.deepEqual(await tag({ ...paths, format: 'mp3', song }), { written: true, warnings: [] });
  const output = await fs.readFile(paths.outputPath);
  assert.equal(output.toString('ascii', 0, 3), 'ID3');
  const frames = [];
  for (let offset = 10; offset < output.length - audio.length;) {
    frames.push(output.toString('ascii', offset, offset + 4));
    offset += 10 + output.readUInt32BE(offset + 4);
  }
  assert.deepEqual(frames, ['TIT2', 'TPE1', 'TALB', 'USLT', 'APIC']);
  assert.ok(output.includes(Buffer.from('歌曲', 'utf16le')));
  assert.deepEqual(output.subarray(-audio.length), audio);
});

test('writes FLAC comments and picture while preserving stream info and frame data', async t => {
  const streamInfo = Buffer.alloc(34, 37);
  const frame = Buffer.from([255, 248, 0, 0]);
  const paths = await fixture(t, Buffer.concat([Buffer.from('fLaC'), Buffer.from([128, 0, 0, 34]), streamInfo, frame]));
  const tag = createMetadataWriter({ music, request });
  assert.deepEqual(await tag({ ...paths, format: 'flac', song }), { written: true, warnings: [] });
  const output = await fs.readFile(paths.outputPath);
  assert.deepEqual(output.subarray(8, 42), streamInfo);
  assert.equal(output[42], 4);
  assert.equal(output[46 + output.readUIntBE(43, 3)], 128 | 6);
  assert.ok(output.includes(Buffer.from('LYRICS=[00:00]歌詞')));
  assert.ok(output.includes(jpeg));
  assert.deepEqual(output.subarray(-frame.length), frame);
});

test('returns explicit asset warnings and still writes basic tags', async t => {
  const paths = await fixture(t, Buffer.from([255, 251, 144, 0, 0, 0, 0, 0]));
  const tag = createMetadataWriter({ music: { proxy: async () => ({}) }, request });
  assert.deepEqual(await tag({ ...paths, format: 'mp3', song }), {
    written: true, warnings: ['Cover unavailable', 'Lyrics unavailable'],
  });
});
