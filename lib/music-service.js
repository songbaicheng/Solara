const { randomUUID } = require('node:crypto');
const { HttpError, parsePublicUrl, readBody } = require('./public-network');

const DEFAULT_API = 'https://music-api.gdstudio.xyz/api.php';
const DEFAULT_SOURCES = 'netease,joox';
const labels = new Map(Object.entries({ netease: '网易云', joox: 'JOOX', kuwo: '酷我', tencent: 'QQ音乐', kugou: '酷狗', bilibili: '哔哩哔哩' }));
const sourcePattern = /^[a-z0-9_-]{1,24}$/;
const qualities = new Set(['128', '192', '320', '740', '999']);
const searchTtl = 60_000;

function getQuality(value = '320') {
  if (!['string', 'number'].includes(typeof value) || !qualities.has(String(value))) {
    throw new HttpError(400, 'Unsupported download quality');
  }
  return String(value);
}

function validId(value) {
  return (typeof value === 'string' && value.trim() && value.length <= 1024)
    || (typeof value === 'number' && Number.isSafeInteger(value));
}

function normalizeSong(song, source = song?.source ?? 'netease') {
  if (!song || !validId(song.id) || typeof source !== 'string' || !sourcePattern.test(source) || source === 'all') return null;
  const text = value => typeof value === 'string' ? value.trim().slice(0, 300) : '';
  const name = text(song.name);
  if (!name) return null;
  const artist = Array.isArray(song.artist) ? song.artist.slice(0, 20).map(text).filter(Boolean) : text(song.artist);
  const track = { id: song.id, name, artist, album: text(song.album), source };
  for (const key of ['url_id', 'pic_id', 'lyric_id']) {
    if (validId(song[key])) track[key] = song[key];
  }
  if (typeof song.duration === 'number' && Number.isFinite(song.duration) && song.duration > 0) track.duration = song.duration;
  return track;
}

function normalizeText(value) {
  return value.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\s]+/gu, ' ').trim();
}

function artistsOf(song) {
  const artists = Array.isArray(song.artist) ? song.artist : [song.artist];
  return [...new Set(artists.flatMap(value => value.split(/[/,，、;]/u).map(normalizeText)).filter(Boolean))].sort();
}

function sortAndDedupe(songs, query) {
  const needle = normalizeText(query);
  const entries = songs.map(song => {
    const title = normalizeText(song.name);
    const artists = artistsOf(song);
    const artist = artists.join(' ');
    let score = 0;
    if (title === needle) score = 5;
    if (artist && [`${title} ${artist}`, `${artist} ${title}`].includes(needle)) score = 6;
    if (!score && artists.includes(needle)) score = 4;
    if (!score && needle.startsWith(`${title} `)) score = 3;
    if (!score && (title.includes(needle) || artist.includes(needle))) score = 2;
    return { song, score, key: JSON.stringify(artists.length ? [title, artists] : [title, song.source, song.id]) };
  });
  entries.sort((a, b) => b.score - a.score);
  const seen = new Set();
  return entries.filter(({ key }) => {
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map(({ song }) => song);
}

function boundedInt(value, fallback, maximum) {
  if (value === undefined) return fallback;
  if (!['string', 'number'].includes(typeof value) || !/^\d+$/.test(String(value)) || Number(value) < 1 || Number(value) > maximum) {
    throw new HttpError(400, 'Invalid search count or page');
  }
  return Number(value);
}

function createMusicService({ baseUrl = DEFAULT_API, sources = DEFAULT_SOURCES, request }) {
  const base = parsePublicUrl(baseUrl);
  const enabled = [...new Set(sources.split(',').map(value => value.trim().toLowerCase()).filter(Boolean))];
  if (!enabled.length || enabled.length > 8 || enabled.some(value => value === 'all' || !sourcePattern.test(value))) {
    throw new Error('Invalid MUSIC_SOURCES');
  }
  const cache = new Map();

  async function upstream(params, signal, validate = value => value) {
    const url = new URL(base);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    if (!url.searchParams.has('s')) url.searchParams.set('s', randomUUID().replaceAll('-', ''));
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const body = await request(url.href, { signal, timeout: 8000, headers: {
          'user-agent': 'Mozilla/5.0 (compatible; Solara/1.0)',
          referer: 'https://music.gdstudio.xyz/',
          accept: 'application/json',
        } });
        if (body.statusCode !== 200) {
          body.destroy();
          const status = body.statusCode === 504 ? 504 : 502;
          if (body.statusCode < 500 && body.statusCode !== 429) throw Object.assign(new HttpError(status, 'Music provider rejected the request'), { permanent: true });
          throw new HttpError(status, 'Music provider request failed');
        }
        const buffer = await readBody(body, 2 * 1024 * 1024);
        let data;
        try { data = JSON.parse(buffer.toString('utf8')); }
        catch { throw new HttpError(502, 'Invalid music provider response'); }
        if (!data || typeof data !== 'object' || data.error) throw new HttpError(502, 'Invalid music provider response');
        return validate(data);
      } catch (error) {
        signal?.throwIfAborted();
        if (attempt === 1 || error.permanent || error.status === 400) {
          throw new HttpError(error.status === 504 ? 504 : 502, error.status === 504 ? 'Music provider timed out' : 'Music provider request failed');
        }
      }
    }
  }

  async function search(params, signal) {
    const { name, source = enabled[0] } = params;
    if (typeof name !== 'string' || !normalizeText(name) || name.length > 200 || (source !== 'all' && !enabled.includes(source))) {
      throw new HttpError(400, 'Invalid search query or source');
    }
    const count = boundedInt(params.count, 20, 100);
    const pages = boundedInt(params.pages, 1, 1000);
    const targets = source === 'all' ? enabled : [source];
    const settled = await Promise.allSettled(targets.map(async provider => {
      const key = JSON.stringify([provider, name.trim(), count, pages]);
      const cached = cache.get(key);
      if (cached && cached.expires > Date.now()) return cached.songs;
      cache.delete(key);
      const songs = await upstream({ types: 'search', source: provider, name: name.trim(), count, pages }, signal, data => {
        if (!Array.isArray(data)) throw new HttpError(502, 'Invalid search provider response');
        const tracks = data.slice(0, count).map(song => normalizeSong(song, provider)).filter(Boolean);
        if (data.length && !tracks.length) throw new HttpError(502, 'Invalid search provider tracks');
        return tracks;
      });
      if (songs.length) {
        if (cache.size >= 40) cache.delete(cache.keys().next().value);
        cache.set(key, { songs, expires: Date.now() + searchTtl });
      }
      return songs;
    }));
    signal?.throwIfAborted();
    const failedSources = targets.filter((_, index) => settled[index].status === 'rejected');
    if (failedSources.length === targets.length) {
      const timeout = settled.every(result => result.reason.status === 504);
      throw new HttpError(timeout ? 504 : 502, timeout ? 'Music search timed out' : 'Music search failed');
    }
    const songs = settled.flatMap(result => result.status === 'fulfilled' ? result.value : []);
    return { songs: sortAndDedupe(songs, name), failedSources };
  }

  async function proxy({ types, id, source = 'netease', ...options }, signal) {
    if (!['url', 'lyric', 'pic', 'playlist'].includes(types) || !validId(id) || typeof source !== 'string' || !sourcePattern.test(source) || source === 'all') {
      throw new HttpError(400, 'Invalid music request');
    }
    const params = { types, id, source };
    for (const key of ['br', 'size', 'limit', 'offset', 's']) {
      const value = options[key];
      if (value === undefined) continue;
      if (!validId(value)) throw new HttpError(400, 'Invalid music parameter');
      params[key] = value;
    }
    return upstream(params, signal);
  }

  async function resolveAudio(song, quality, signal) {
    const data = await proxy({ types: 'url', source: song.source, id: song.url_id ?? song.id, br: getQuality(quality) }, signal);
    if (!data.url) throw new HttpError(502, 'Music provider has no audio URL for this track');
    try { return parsePublicUrl(data.url).href; }
    catch { throw new HttpError(502, 'Music provider returned an invalid audio URL'); }
  }

  return { sources: [{ value: 'all', label: '全部' }, ...enabled.map(value => ({ value, label: labels.get(value) ?? value }))], search, proxy, resolveAudio };
}

module.exports = { createMusicService, getQuality, normalizeSong };
