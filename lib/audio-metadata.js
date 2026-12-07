const { createReadStream, createWriteStream } = require('node:fs');
const fs = require('node:fs/promises');
const { pipeline } = require('node:stream/promises');
const { id3Offset } = require('./download-pipeline');
const { readBody } = require('./public-network');

const coverLimit = 5 * 1024 * 1024;
const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function coverMime(buffer) {
  if (buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) return 'image/jpeg';
  if (buffer.subarray(0, 8).equals(pngMagic)) return 'image/png';
  return null;
}

function word(value, littleEndian = false) {
  const buffer = Buffer.alloc(4);
  if (littleEndian) buffer.writeUInt32LE(value);
  else buffer.writeUInt32BE(value);
  return buffer;
}

function taggedText(value) {
  return Buffer.from(`\ufeff${value.replaceAll('\0', '')}`, 'utf16le');
}

function id3Frame(name, ...fields) {
  const data = Buffer.concat(fields);
  return Buffer.concat([Buffer.from(name), word(data.length), Buffer.alloc(2), data]);
}

function id3Tags(fields, lyric, image) {
  const encoded = Buffer.from([1]);
  const frames = [
    id3Frame('TIT2', encoded, taggedText(fields.title)),
    id3Frame('TPE1', encoded, taggedText(fields.artist)),
    id3Frame('TALB', encoded, taggedText(fields.album)),
  ];
  if (lyric) frames.push(id3Frame('USLT', encoded, Buffer.from('und'), Buffer.from([255, 254, 0, 0]), taggedText(lyric)));
  if (image) frames.push(id3Frame('APIC', Buffer.from([0]), Buffer.from(`${image.mime}\0`), Buffer.from([3, 0]), image.buffer));
  const size = frames.reduce((sum, frame) => sum + frame.length, 0);
  const syncSafe = Buffer.from([21, 14, 7, 0].map(bits => (size >> bits) & 127));
  return Buffer.concat([Buffer.from([73, 68, 51, 3, 0, 0]), syncSafe, ...frames]);
}

function vorbisComments(fields, lyric) {
  const vendor = Buffer.from('Solara');
  const values = [`TITLE=${fields.title}`, `ARTIST=${fields.artist}`, `ALBUM=${fields.album}`];
  if (lyric) values.push(`LYRICS=${lyric}`, `DESCRIPTION=${lyric}`);
  const items = values.map(value => Buffer.from(value.replaceAll('\0', '')));
  return Buffer.concat([word(vendor.length, true), vendor, word(items.length, true), ...items.flatMap(item => [word(item.length, true), item])]);
}

function flacPicture(image) {
  const mime = Buffer.from(image.mime);
  return Buffer.concat([word(3), word(mime.length), mime, Buffer.alloc(20), word(image.buffer.length), image.buffer]);
}

function flacBlockHeader(type, length, last) {
  const header = Buffer.alloc(4);
  header[0] = type | (last ? 128 : 0);
  header.writeUIntBE(length, 1, 3);
  return header;
}

async function planFlac(handle, offset, size, image) {
  const blocks = [];
  let position = offset + 4;
  for (let count = 0; count < 256; count++) {
    const header = Buffer.alloc(4);
    const { bytesRead } = await handle.read(header, 0, 4, position);
    if (bytesRead !== 4) throw new Error('Incomplete FLAC metadata');
    const type = header[0] & 127;
    const length = header.readUIntBE(1, 3);
    position += 4;
    if ((count === 0 && (type !== 0 || length !== 34)) || type === 127 || position + length >= size) {
      throw new Error('Invalid FLAC metadata');
    }
    if (type !== 4 && (type !== 6 || !image)) blocks.push({ type, length, position });
    position += length;
    if (header[0] & 128) return { blocks, audioOffset: position };
  }
  throw new Error('Too many FLAC metadata blocks');
}

async function writeTags({ inputPath, outputPath, format, signal }, fields, lyric, image) {
  const handle = await fs.open(inputPath, 'r');
  let offset;
  let flac;
  try {
    const input = Buffer.alloc(10);
    await handle.read(input, 0, 10, 0);
    offset = id3Offset(input);
    if (offset < 0) throw new Error('Invalid ID3 header');
    if (format === 'flac') flac = await planFlac(handle, offset, (await handle.stat()).size, image);
  } finally {
    await handle.close();
  }
  async function* output() {
    if (format === 'mp3') {
      yield id3Tags(fields, lyric, image);
      yield* createReadStream(inputPath, { start: offset, signal });
      return;
    }
    yield Buffer.from('fLaC');
    for (const { type, length, position } of flac.blocks) {
      yield flacBlockHeader(type, length, false);
      if (length) yield* createReadStream(inputPath, { start: position, end: position + length - 1, signal });
    }
    const comments = vorbisComments(fields, lyric);
    yield flacBlockHeader(4, comments.length, !image);
    yield comments;
    if (image) {
      const picture = flacPicture(image);
      yield flacBlockHeader(6, picture.length, true);
      yield picture;
    }
    yield* createReadStream(inputPath, { start: flac.audioOffset, signal });
  }
  await pipeline(output(), createWriteStream(outputPath, { flags: 'wx', mode: 0o644 }), { signal });
}

function createMetadataWriter({ music, request, headersFor = () => ({}) }) {
  async function fetchCover(url, signal) {
    const body = await request(url, { signal, headers: headersFor(url), timeout: 8000 });
    if (body.statusCode !== 200 || !/^(image\/|application\/octet-stream\b)/i.test(body.headers['content-type'] ?? '')) {
      body.destroy();
      throw new Error('Invalid cover response');
    }
    const buffer = await readBody(body, coverLimit);
    const mime = coverMime(buffer);
    if (!mime) throw new Error('Unsupported cover image');
    return { mime, buffer };
  }

  async function cover(song, picUrl, signal) {
    if (picUrl && !picUrl.startsWith('/')) {
      try { return await fetchCover(picUrl, signal); }
      catch { signal?.throwIfAborted(); }
    }
    let id = song.pic_id;
    if (!id && picUrl?.startsWith('/proxy?')) {
      const params = new URLSearchParams(picUrl.slice('/proxy?'.length));
      if (params.get('types') === 'pic') id = params.get('id');
    }
    if (typeof id === 'string' && /^https?:\/\//i.test(id)) return fetchCover(id, signal);
    if (!id && id !== 0) return null;
    const data = await music.proxy({ types: 'pic', source: song.source, id, size: 300 }, signal);
    return fetchCover(data.url, signal);
  }

  return async function tag(task) {
    const { format, song, picUrl, signal } = task;
    if (format !== 'mp3' && format !== 'flac') return { written: false, warnings: [`Tagging is unavailable for ${format.toUpperCase()}`] };
    const [picture, lyrics] = await Promise.allSettled([
      cover(song, picUrl, signal),
      music.proxy({ types: 'lyric', source: song.source, id: song.lyric_id ?? song.id }, signal),
    ]);
    signal?.throwIfAborted();
    const warnings = [];
    const image = picture.value ?? null;
    const lyric = typeof lyrics.value?.lyric === 'string' ? lyrics.value.lyric.slice(0, 128 * 1024) : '';
    if (!image && (picUrl || song.pic_id || song.pic_id === 0)) warnings.push('Cover unavailable');
    if (!lyric.trim()) warnings.push('Lyrics unavailable');
    const fields = { title: song.name, artist: Array.isArray(song.artist) ? song.artist.join(', ') : song.artist, album: song.album ?? '' };
    await writeTags(task, fields, lyric, image);
    return { written: true, warnings };
  };
}

module.exports = { createMetadataWriter };
