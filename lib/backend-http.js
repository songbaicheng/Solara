const path = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { HttpError, readBody } = require('./public-network');
const { acceptsAudio } = require('./download-pipeline');

const staticAssets = new Map([
  ['/', 'index.html'], ['/index.html', 'index.html'],
  // Explicit public manifest: ES module/CSS imports need nested paths, but
  // neither arbitrary files under js/css nor the application root are public.
  ...[
    'css/tokens/theme.css', 'css/layout/base.css', 'css/layout/stage.css',
    'css/components/search.css', 'css/components/player-stage.css', 'css/components/controls.css', 'css/components/modals.css',
    'css/mobile/base.css', 'css/mobile/search.css', 'css/mobile/sheet.css', 'css/mobile/stage.css', 'css/mobile/controls.css', 'css/mobile/modals.css',
    'js/app.js', 'js/constants.js', 'js/dom.js', 'js/i18n.js', 'js/state.js',
    'js/core/storage.js', 'js/core/audio.js', 'js/core/media-session.js', 'js/core/quality.js',
    'js/features/favorites.js', 'js/features/search.js', 'js/features/settings.js', 'js/features/playlist.js', 'js/features/lyrics.js',
    'js/visual/aurora.js', 'js/visual/palette.js', 'js/visual/spotlight.js',
    'js/mobile/core.js', 'js/mobile/search.js', 'js/mobile/sheet.js', 'js/mobile/gestures.js', 'js/mobile/stage.js', 'js/mobile/toolbar.js',
    'manifest.json', 'js/features/downloads.js', 'css/components/downloads.css',
  ].map(file => [`/${file}`, file]),
  ...['css/style.css', 'css/desktop.css', 'css/mobile.css', 'css/nas-workbench.css', 'js/index.js', 'js/mobile.js', 'js/nas-workbench.js',
    'favicon.svg', 'favicon.png', 'Preview.gif'].map(file => [`/${file}`, file]),
]);

function mutationGuard(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.headers.origin;
  const fetchSite = req.headers['sec-fetch-site'];
  let sameOrigin = origin === undefined;
  if (origin !== undefined) {
    try {
      const parsed = new URL(origin);
      // Browsers set Fetch Metadata before a reverse proxy can rewrite the host or scheme.
      sameOrigin = parsed.origin === origin && ['http:', 'https:'].includes(parsed.protocol)
        && (fetchSite === 'same-origin' || origin === new URL(`${req.protocol}://${req.get('host')}`).origin);
    } catch { sameOrigin = false; }
  }
  if (!sameOrigin || fetchSite === 'cross-site') return res.status(403).json({ error: 'Cross-origin mutations are not allowed' });
  next();
}

function requestSignal(req, res) {
  const controller = new AbortController();
  const abort = () => controller.abort(new HttpError(499, 'Client disconnected'));
  const close = () => { if (!res.writableEnded) abort(); };
  req.once('aborted', abort);
  res.once('close', close);
  if (req.aborted) abort();
  return { signal: controller.signal, dispose: () => {
    req.off('aborted', abort);
    res.off('close', close);
  } };
}

function safeRoute(handler) {
  return async (req, res, next) => {
    const { signal, dispose } = requestSignal(req, res);
    try { await handler(req, res, signal); }
    catch (error) { next(error); }
    finally { dispose(); }
  };
}

function installBackend(app, { music, queue, directory, version, revision, request, headersFor, maxBytes, buildPalette, runLegacy }) {
  app.get('/api/health', (_req, res) => res.json({ status: 'ok', version, revision, uptime: Math.floor(process.uptime()) }));
  app.get('/api/sources', (_req, res) => res.json({ sources: music.sources }));
  app.get('/api/downloads', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ jobs: queue.list(), directory });
  });
  app.post('/api/downloads', safeRoute(async (req, res) => {
    res.status(202).json({ jobs: queue.enqueue(req.body?.songs, req.body?.quality) });
  }));
  app.post('/api/downloads/:id/retry', safeRoute(async (req, res) => res.json({ job: queue.retry(req.params.id) })));

  app.get('/proxy', safeRoute(async (req, res, signal) => {
    res.set('Cache-Control', 'no-store');
    if (req.query.target !== undefined) {
      if (typeof req.query.target !== 'string') throw new HttpError(400, 'Invalid audio proxy target');
      const headers = headersFor(req.query.target);
      if (req.headers.range) {
        if (!/^bytes=\d*-\d*$/.test(req.headers.range)) throw new HttpError(400, 'Invalid audio byte range');
        headers.range = req.headers.range;
      }
      const body = await request(req.query.target, { signal, timeout: 90_000, headers });
      if (![200, 206].includes(body.statusCode) || !acceptsAudio(body.headers['content-type'])) {
        body.destroy();
        throw new HttpError(502, 'Invalid audio proxy response');
      }
      if (Number(body.headers['content-length']) > maxBytes) {
        body.destroy();
        throw new HttpError(502, 'Audio proxy response is too large');
      }
      res.status(body.statusCode);
      for (const name of ['content-type', 'content-range', 'accept-ranges']) {
        if (body.headers[name]) res.set(name, body.headers[name]);
      }
      let bytes = 0;
      const meter = new Transform({ transform(chunk, _, callback) {
        bytes += chunk.length;
        callback(bytes > maxBytes ? new HttpError(502, 'Audio proxy response is too large') : null, chunk);
      } });
      await pipeline(body, meter, res, { signal });
      return;
    }
    if (req.query.types === 'search') {
      const { songs, failedSources } = await music.search(req.query, signal);
      if (failedSources.length) {
        res.set('X-Solara-Partial', 'true');
        res.set('X-Solara-Failed-Sources', failedSources.join(','));
      }
      return res.json(songs);
    }
    res.json(await music.proxy(req.query, signal));
  }));

  app.get('/palette', safeRoute(async (req, res, signal) => {
    const url = req.query.image ?? req.query.url;
    if (typeof url !== 'string' || !url) throw new HttpError(400, 'Missing image URL');
    const body = await request(url, { signal, timeout: 8000, headers: headersFor(url) });
    const contentType = String(body.headers['content-type'] ?? '').toLowerCase();
    if (body.statusCode !== 200 || !contentType.startsWith('image/')) {
      body.destroy();
      throw new HttpError(502, 'Invalid image server response');
    }
    const buffer = await readBody(body, 5 * 1024 * 1024);
    const palette = await buildPalette(buffer, contentType);
    palette.source = url;
    res.set('Cache-Control', 'public, max-age=3600');
    res.json(palette);
  }));

  app.post('/api/nas-download', safeRoute(async (req, res, signal) => {
    const result = await runLegacy(req.body, { signal, browser: false });
    res.json({ success: true, ...result });
  }));
  app.post('/api/download', safeRoute(async (req, res, signal) => {
    const result = await runLegacy(req.body, { signal, browser: true });
    if (result.warnings.length) res.set('X-Solara-Warnings', result.warnings.join('; '));
    res.set('X-Content-SHA256', result.sha256);
    try {
      await new Promise((resolve, reject) => {
        res.download(result.path, result.filename, error => error ? reject(error) : resolve());
      });
    } finally {
      await result.cleanup();
    }
  }));
}

function installStatic(app, root) {
  app.use((req, res, next) => {
    if (!['GET', 'HEAD'].includes(req.method) || !staticAssets.has(req.path)) return next();
    res.sendFile(path.join(root, staticAssets.get(req.path)), { dotfiles: 'deny' }, error => { if (error) next(error); });
  });
}

function errorHandler(error, _req, res, next) {
  if (res.headersSent) return next(error);
  const status = error instanceof HttpError ? error.status : error.type === 'entity.too.large' ? 413 : error.type === 'entity.parse.failed' ? 400 : 500;
  if (status === 500) console.error('Backend error:', error);
  const message = error instanceof HttpError ? error.message : status === 400 ? 'Invalid JSON body' : status === 413 ? 'Request body too large' : 'Internal server error';
  res.status(status).json({ error: message });
}

module.exports = { installBackend, mutationGuard, staticAssets, installStatic, errorHandler };
