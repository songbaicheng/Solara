const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { HttpError, createPublicRequester, parsePublicUrl } = require('./public-network');
const { createMusicService, normalizeSong } = require('./music-service');
const { createMetadataWriter } = require('./audio-metadata');
const { createDownloader } = require('./download-pipeline');
const { createDownloadQueue } = require('./download-queue');

function headersFor(value) {
  const url = parsePublicUrl(value);
  const host = url.hostname.toLowerCase();
  const referer = /(?:^|\.)kuwo\.cn$/.test(host) ? 'https://www.kuwo.cn/'
    : /(?:^|\.)(?:joox\.com|qq\.com|qqmusic\.com)$/.test(host) ? 'https://www.joox.com/'
    : /(?:^|\.)(?:kugou\.com|kuxiu\.com)$/.test(host) ? 'https://www.kugou.com/'
    : 'https://music.163.com/';
  return { 'user-agent': 'Mozilla/5.0 (compatible; Solara/1.0)', referer, 'accept-encoding': 'identity' };
}

function transferGate() {
  let running = 0;
  const waiters = [];
  function pump() {
    while (running < 2 && waiters.length) {
      const { start, signal, abort } = waiters.shift();
      signal?.removeEventListener('abort', abort);
      running++;
      start(() => { running--; pump(); });
    }
  }
  return async function limited(operation, signal) {
    signal?.throwIfAborted();
    if (waiters.length >= 100) throw new HttpError(429, 'Download capacity reached');
    const release = await new Promise((resolve, reject) => {
      const entry = { start: resolve, signal, abort: () => {
        waiters.splice(waiters.indexOf(entry), 1);
        reject(signal.reason);
      } };
      waiters.push(entry);
      signal?.addEventListener('abort', entry.abort, { once: true });
      pump();
    });
    try { signal?.throwIfAborted(); return await operation(); }
    finally { release(); }
  };
}

function createBackendRuntime({ root = path.resolve(__dirname, '..'), dbPath = path.join(root, 'solara.db'), env = process.env,
  request = createPublicRequester(), download: suppliedDownload, logger = console } = {}) {
  const rawLimit = env.MAX_DOWNLOAD_BYTES ?? String(128 * 1024 * 1024);
  const maxBytes = Number(rawLimit);
  if (!/^\d+$/.test(rawLimit) || !Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > 2 * 1024 * 1024 * 1024) {
    throw new Error('MAX_DOWNLOAD_BYTES must be between 1024 and 2147483648');
  }
  const directory = path.resolve(env.NAS_DOWNLOAD_DIR || path.join(root, 'downloads'));
  const dataDirectory = path.dirname(path.resolve(dbPath)) === root ? path.join(root, 'data') : path.dirname(path.resolve(dbPath));
  const historyFile = path.join(dataDirectory, 'downloads.json');
  const tempDirectory = path.join(dataDirectory, 'download-tmp');
  fs.mkdirSync(directory, { recursive: true });
  fs.mkdirSync(tempDirectory, { recursive: true, mode: 0o700 });
  const music = createMusicService({ request, baseUrl: env.API_BASE_URL, sources: env.MUSIC_SOURCES, chksz: { apiKey: env['CHKSZ_APIKEY'], baseUrl: env.CHKSZ_BASE_URL } });
  const tag = createMetadataWriter({ music, request, headersFor });
  const download = suppliedDownload ?? createDownloader({ request, tag, maxBytes, onTagError: error => logger.error('Metadata write failed:', error) });
  const limited = transferGate();
  const queue = createDownloadQueue({ file: historyFile, onError: error => logger.error('Download queue:', error),
    onRecover: id => {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return;
      for (const suffix of ['.part', '.part.tags.part']) fs.rmSync(path.join(directory, `.solara-${id}${suffix}`), { force: true });
    },
    run: (song, quality, onProgress, id) => limited(async () => {
      const url = await music.resolveAudio(song, quality);
      const artist = Array.isArray(song.artist) ? song.artist.join(', ') : song.artist;
      return download({ directory, song, url, headers: headersFor(url), filename: `${song.name} - ${artist || 'Unknown Artist'}.audio`, onProgress, jobId: id });
    }),
  });

  async function runLegacy(body, { signal, browser } = {}) {
    const { url, filename, picUrl } = body ?? {};
    if (typeof url !== 'string' || typeof filename !== 'string' || !filename.trim() || filename.length > 2048) {
      throw new HttpError(400, 'Missing or invalid URL or filename');
    }
    parsePublicUrl(url);
    const song = body.song ? normalizeSong(body.song) : undefined;
    if (body.song && !song) throw new HttpError(400, 'Invalid song');
    if (picUrl !== undefined && (typeof picUrl !== 'string' || picUrl.length > 8192)) throw new HttpError(400, 'Invalid picture URL');
    return limited(async () => {
      const destination = browser ? await fsp.mkdtemp(path.join(tempDirectory, 'browser-')) : directory;
      const cleanup = () => fsp.rm(destination, { recursive: true, force: true });
      try {
        const result = await download({ url, headers: headersFor(url), directory: destination, filename, song, picUrl, signal });
        signal?.throwIfAborted();
        return { ...result, path: path.join(destination, result.filename), ...(browser && { cleanup }) };
      } catch (error) {
        if (browser) await cleanup();
        throw error;
      }
    }, signal);
  }

  return { music, queue, directory, tempDirectory, request, headersFor, maxBytes, runLegacy,
    version: env.SOLARA_VERSION || '1.0.0', revision: env.SOLARA_REVISION || 'development' };
}

module.exports = { createBackendRuntime };
