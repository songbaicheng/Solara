const { createHash, randomUUID } = require('node:crypto');
const { constants, createReadStream, createWriteStream } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { HttpError } = require('./public-network');

const audioTypes = new Set(['application/octet-stream', 'binary/octet-stream', 'application/ogg', 'application/x-flac']);

function acceptsAudio(type) {
  const mime = String(type ?? '').split(';')[0].trim().toLowerCase();
  return mime.startsWith('audio/') || audioTypes.has(mime);
}

function id3Offset(header) {
  if (header.length < 10 || header.toString('ascii', 0, 3) !== 'ID3') return 0;
  if (![2, 3, 4].includes(header[3]) || header.subarray(6, 10).some(byte => byte >= 128)) return -1;
  const size = header.subarray(6, 10).reduce((value, byte) => (value << 7) | byte, 0);
  return 10 + size + (header[3] === 4 && (header[5] & 16) ? 10 : 0);
}

async function detectAudio(file, size) {
  const handle = await fs.open(file, 'r');
  try {
    const read = async (offset, length) => {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      return buffer.subarray(0, bytesRead);
    };
    let header = await read(0, 512);
    const offset = id3Offset(header);
    if (offset < 0 || offset >= size) return null;
    if (offset) header = await read(offset, 512);
    if (header.length < 8) return null;
    const four = header.toString('ascii', 0, 4);
    if (four === 'fLaC' && header.length >= 42 && (header[4] & 127) === 0 && header.readUIntBE(5, 3) === 34 && size - offset > 42) return 'flac';
    if (four === 'RIFF' && header.toString('ascii', 8, 12) === 'WAVE' && header.length >= 44) return 'wav';
    if (four === 'MAC ' && header.length > 32) return 'ape';
    if (four === 'OggS' && header[4] === 0 && header.length > 27 + header[26]) {
      const packet = header.subarray(27 + header[26]);
      if (packet.subarray(0, 8).equals(Buffer.from('OpusHead'))) return 'opus';
      if (packet[0] === 1 && packet.toString('ascii', 1, 7) === 'vorbis') return 'ogg';
    }
    if (header.toString('ascii', 4, 8) === 'ftyp' && header.readUInt32BE(0) >= 16) {
      for (let position = 8; position + 4 <= Math.min(header.length, header.readUInt32BE(0)); position += position === 8 ? 8 : 4) {
        if (header.toString('ascii', position, position + 4) === 'M4A ') return 'm4a';
      }
    }
    if (header[0] === 255 && (header[1] & 246) === 240 && ((header[2] >> 2) & 15) < 13) {
      const length = ((header[3] & 3) << 11) | (header[4] << 3) | (header[5] >> 5);
      if (length > 7 && length <= size - offset) return 'aac';
    }
    if (header[0] === 255 && (header[1] & 224) === 224 && (header[1] & 24) !== 8 && (header[1] & 6) === 2
      && (header[2] >> 4) > 0 && (header[2] >> 4) < 15 && (header[2] & 12) !== 12) return 'mp3';
    return null;
  } finally {
    await handle.close();
  }
}

function safeStem(filename) {
  let name = filename.split(/[/\\]/u).at(-1).replace(/\.[a-z0-9]{1,5}$/iu, '');
  name = name.normalize('NFC').replace(/[<>:"|?*%\p{Cc}\p{Cf}]/gu, '-').replace(/^[.\s]+|[.\s]+$/gu, '');
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(name)) name = `_${name}`;
  return Array.from(name).slice(0, 55).join('') || 'audio';
}

async function checksum(file, signal, expectedSize) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || (expectedSize !== undefined && info.size !== expectedSize)) return null;
    const hash = createHash('sha256');
    const stream = createReadStream(file, { fd: handle.fd, autoClose: false, signal });
    let bytes = 0;
    for await (const chunk of stream) {
      bytes += chunk.length;
      if (bytes > info.size) return null;
      hash.update(chunk);
    }
    return bytes === info.size ? { bytes, sha256: hash.digest('hex') } : null;
  } finally {
    await handle.close();
  }
}

async function finalize(file, directory, stem, format, digest, signal) {
  for (let number = 1; number <= 100; number++) {
    signal?.throwIfAborted();
    const filename = `${stem}${number === 1 ? '' : ` (${number})`}.${format}`;
    const destination = path.join(directory, filename);
    try {
      await fs.link(file, destination);
      return filename;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const existing = await checksum(destination, signal, digest.bytes);
        if (existing?.sha256 === digest.sha256) return filename;
      } catch (readError) {
        if (!['ENOENT', 'ELOOP', 'EACCES', 'EPERM'].includes(readError.code)) throw readError;
      }
    }
  }
  throw new HttpError(409, 'Too many files share this name');
}

function createDownloader({ request, maxBytes = 128 * 1024 * 1024, tag, onTagError = () => {} }) {
  return async function download({ directory, filename, url, headers, song, picUrl, signal, jobId, onProgress = () => {} }) {
    if (typeof filename !== 'string' || !filename.trim() || filename.length > 2048) throw new HttpError(400, 'Invalid filename');
    const stageId = typeof jobId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobId) ? jobId : randomUUID();
    const stage = path.join(directory, `.solara-${stageId}.part`);
    const tagged = `${stage}.tags.part`;
    const warnings = [];
    let body;
    try {
      body = await request(url, { signal, timeout: 90_000, headers });
      if (body.statusCode !== 200) throw new HttpError(502, 'Audio server refused the download');
      if (!acceptsAudio(body.headers['content-type'])) throw new HttpError(502, 'Audio server returned an unsupported content type');
      const length = body.headers['content-length'];
      const expected = length === undefined ? null : Number(length);
      if (length !== undefined && (!/^\d+$/.test(String(length)) || !Number.isSafeInteger(expected) || expected <= 0 || expected > maxBytes)) {
        throw new HttpError(502, 'Invalid audio content length or download too large');
      }
      let received = 0;
      const meter = new Transform({ transform(chunk, _, callback) {
        received += chunk.length;
        if (received > maxBytes || (expected !== null && received > expected)) {
          return callback(new HttpError(502, 'Audio download exceeded its length limit'));
        }
        if (expected) onProgress(Math.floor(90 * received / expected));
        callback(null, chunk);
      } });
      try {
        await pipeline(body, meter, createWriteStream(stage, { flags: 'wx', mode: 0o644 }), { signal });
      } catch (error) {
        if (body.requestSignal?.aborted) throw body.requestSignal.reason;
        signal?.throwIfAborted();
        if (error instanceof HttpError || ['EACCES', 'ENOSPC', 'EDQUOT', 'EROFS'].includes(error.code)) throw error;
        throw new HttpError(502, 'Audio stream was interrupted');
      }
      if (expected !== null && expected !== received) throw new HttpError(502, 'Audio content length did not match');
      const format = await detectAudio(stage, received);
      if (!format) throw new HttpError(502, 'Download did not contain supported audio');
      onProgress(92);
      let file = stage;
      if (song && tag) {
        try {
          const result = await tag({ inputPath: stage, outputPath: tagged, format, song, picUrl, signal });
          warnings.push(...result.warnings);
          if (result.written) file = tagged;
        } catch (error) {
          signal?.throwIfAborted();
          onTagError(error);
          warnings.push('Metadata could not be written');
        }
      }
      const digest = await checksum(file, signal);
      if (!digest?.bytes) throw new Error('Staged audio file is missing or empty');
      const finalName = await finalize(file, directory, safeStem(filename), format, digest, signal);
      return { filename: finalName, ...digest, warnings };
    } finally {
      body?.destroy();
      await Promise.all([stage, tagged].map(file => fs.rm(file, { force: true })));
    }
  };
}

module.exports = { acceptsAudio, createDownloader, id3Offset };
