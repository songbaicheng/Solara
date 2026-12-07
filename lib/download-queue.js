const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { HttpError } = require('./public-network');
const { getQuality, normalizeSong } = require('./music-service');

const active = job => job.status === 'queued' || job.status === 'downloading';
const keyOf = (song, quality) => JSON.stringify([song.source, String(song.url_id ?? song.id), quality]);
const now = () => new Date().toISOString();

function publicJob({ song, quality, warnings, ...job }) {
  return { ...job, ...(warnings && { warnings: [...warnings] }), name: song.name,
    artist: Array.isArray(song.artist) ? song.artist.join(', ') : song.artist, source: song.source };
}

function writeHistory(file, jobs) {
  const temp = `${file}.${randomUUID()}.tmp`;
  let fd;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify({ version: 1, jobs }));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, file);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmSync(temp, { force: true });
  }
}

function loadHistory(file, maxHistory) {
  try {
    if (fs.statSync(file).size > 8 * 1024 * 1024) throw new Error('Download history is too large');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved.version !== 1 || !Array.isArray(saved.jobs)) throw new Error('Invalid download history');
    return saved.jobs.slice(-maxHistory).map(job => {
      const song = normalizeSong(job.song);
      if (!song || typeof job.id !== 'string' || !['queued', 'downloading', 'completed', 'failed'].includes(job.status)) {
        throw new Error('Invalid download history entry');
      }
      return { ...job, song, quality: getQuality(job.quality) };
    });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function createDownloadQueue({ file, run, maxJobs = 100, maxHistory = 200, onError = () => {}, onRecover = () => {} }) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let jobs = loadHistory(file, maxHistory);
  let running = 0;
  let needsFlush = false;
  let flushTimer;
  const recovered = jobs.filter(active);
  for (const job of recovered) {
    Object.assign(job, { status: 'failed', error: 'Download interrupted by server restart', updatedAt: now() });
    onRecover(job.id);
  }
  if (recovered.length) writeHistory(file, jobs);

  function flush() {
    try {
      writeHistory(file, jobs);
      needsFlush = false;
    } catch (error) {
      if (!needsFlush) onError(error);
      needsFlush = true;
      if (!flushTimer) {
        flushTimer = setTimeout(() => {
          flushTimer = undefined;
          if (needsFlush) flush();
        }, 5000);
        flushTimer.unref();
      }
    }
  }

  function commit(next) {
    writeHistory(file, next);
    jobs = next;
    needsFlush = false;
  }

  async function execute(job) {
    try {
      const result = await run(job.song, job.quality, progress => {
        if (progress > job.progress) Object.assign(job, { progress: Math.min(99, progress), updatedAt: now() });
      }, job.id);
      Object.assign(job, result, { status: 'completed', progress: 100 });
    } catch (error) {
      if (!(error instanceof HttpError)) onError(error);
      Object.assign(job, { status: 'failed', error: error instanceof HttpError ? error.message : 'Download failed' });
    } finally {
      job.updatedAt = now();
      running--;
      flush();
      pump();
    }
  }

  function pump() {
    while (running < 2) {
      const job = jobs.find(item => item.status === 'queued');
      if (!job) return;
      Object.assign(job, { status: 'downloading', updatedAt: now() });
      running++;
      flush();
      void execute(job);
    }
  }

  function enqueue(tracks, requestedQuality) {
    const quality = getQuality(requestedQuality);
    if (!Array.isArray(tracks) || !tracks.length || tracks.length > maxJobs * 2) throw new HttpError(400, 'Invalid song batch');
    const selected = new Map();
    const pending = jobs.filter(active);
    const existing = new Map(pending.map(job => [keyOf(job.song, job.quality), job]));
    const added = [];
    for (const track of tracks) {
      const song = normalizeSong(track);
      if (!song) throw new HttpError(400, 'Invalid song');
      const key = keyOf(song, quality);
      if (selected.has(key)) continue;
      let job = existing.get(key);
      if (!job) {
        const date = now();
        job = { id: randomUUID(), song, quality, status: 'queued', progress: 0, createdAt: date, updatedAt: date };
        added.push(job);
      }
      selected.set(key, job);
    }
    if (pending.length + added.length > Math.min(maxJobs, maxHistory)) throw new HttpError(429, 'Download queue is full');
    if (added.length) {
      const terminal = jobs.filter(job => !active(job));
      const excess = Math.max(0, jobs.length + added.length - maxHistory);
      const evicted = new Set(terminal.slice(0, excess));
      commit([...jobs.filter(job => !evicted.has(job)), ...added]);
      queueMicrotask(pump);
    }
    return [...selected.values()].map(publicJob);
  }

  function retry(id) {
    const job = jobs.find(item => item.id === id);
    if (!job) throw new HttpError(404, 'Download job not found');
    if (job.status !== 'failed') throw new HttpError(409, 'Only failed jobs can be retried');
    const pending = jobs.filter(active);
    if (pending.length >= maxJobs) throw new HttpError(429, 'Download queue is full');
    if (pending.some(item => keyOf(item.song, item.quality) === keyOf(job.song, job.quality))) {
      throw new HttpError(409, 'This track and quality are already queued');
    }
    const replacement = { id: job.id, song: job.song, quality: job.quality, status: 'queued', progress: 0, createdAt: job.createdAt, updatedAt: now() };
    commit([...jobs.filter(item => item !== job), replacement]);
    queueMicrotask(pump);
    return publicJob(replacement);
  }

  return { enqueue, retry, list: () => jobs.toReversed().map(publicJob) };
}

module.exports = { createDownloadQueue };
