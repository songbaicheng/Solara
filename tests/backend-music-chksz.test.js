const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { createMusicService } = require('../lib/music-service');
const { HttpError } = require('../lib/public-network');

const KEY = 'test-key';

function chksz(data, code = 200, statusCode = 200) {
  return Object.assign(Readable.from([JSON.stringify({ code, msg: code === 200 ? 'success' : 'error', data })]), { statusCode, headers: {} });
}

function chksz163Search(list) {
  return chksz({ songs: list, total: list.length });
}

function chksz163Song() {
  return chksz({ id: 186096, url: 'https://m7.music.126.net/audio.mp3?sig=abc', br: 128000, level: 'standard', size: 3878705, md5: 'md5', name: '冷暖自知', artist: '张楚', album: '孤独的人是可耻的', picUrl: 'https://p4.music.126.net/pic.jpg' });
}

test('chksz sources are advertised with labels and fail fast without an api key', () => {
  assert.throws(() => createMusicService({ sources: 'netease,chksz163', request: async () => chksz163Song() }), /CHKSZ_APIKEY/);
  const music = createMusicService({ sources: 'netease,chksz163,chkszqq,chkszkg', chksz: { apiKey: KEY }, request: async () => chksz163Song() });
  assert.deepEqual(music.sources.map(({ value, label }) => [value, label]), [
    ['all', '全部'], ['netease', '网易云'], ['chksz163', '网易云·ChKSz'], ['chkszqq', 'QQ音乐·ChKSz'], ['chkszkg', '酷狗·ChKSz'],
  ]);
});

test('chksz netease search is routed to the 163 search endpoint and normalized with direct cover art', async () => {
  const requests = [];
  const music = createMusicService({ sources: 'chksz163', chksz: { apiKey: KEY }, request: async value => {
    requests.push(new URL(value));
    return chksz163Search([{ id: 186096, name: '冷暖自知', artists: '张楚', album: '孤独的人是可耻的', picUrl: 'https://p4.music.126.net/pic.jpg', duration: 240000 }]);
  } });
  const { songs, failedSources } = await music.search({ source: 'chksz163', name: '冷暖自知', count: 5 });
  assert.deepEqual(failedSources, []);
  assert.equal(songs.length, 1);
  assert.deepEqual(songs[0], { id: 186096, name: '冷暖自知', artist: '张楚', album: '孤独的人是可耻的', source: 'chksz163', pic: 'https://p4.music.126.net/pic.jpg', duration: 240 });
  const url = requests[0];
  assert.equal(url.pathname, '/api/163_search');
  assert.equal(url.searchParams.get('keyword'), '冷暖自知');
  assert.equal(url.searchParams.get('limit'), '5');
  assert.equal(url.searchParams.get('apikey'), KEY);
  // Cached: a second identical search does not hit the provider again.
  await music.search({ source: 'chksz163', name: '冷暖自知', count: 5 });
  assert.equal(requests.length, 1);
});

test('chksz quality 320 falls back from unavailable hi to standard and 999 prefers lossless', async () => {
  const seen = [];
  const music = createMusicService({ sources: 'chksz163', chksz: { apiKey: KEY }, request: async value => {
    const level = new URL(value).searchParams.get('level');
    seen.push(level);
    if (level === 'hi') return chksz({ code: 404, msg: 'Music URL not found' }, 404, 404);
    return chksz({ url: `https://m7.music.126.net/${level}.mp3`, level, br: level === 'lossless' ? 900000 : 128000 });
  } });
  const song = { id: '186096', source: 'chksz163', name: 'x' };
  assert.equal(await music.resolveAudio(song, '320'), 'https://m7.music.126.net/standard.mp3');
  assert.equal(await music.resolveAudio(song, '999'), 'https://m7.music.126.net/lossless.mp3');
  assert.deepEqual(seen, ['hi', 'standard', 'lossless']);
  assert.deepEqual(await music.proxy({ types: 'url', source: 'chksz163', id: '186096', br: '999' }), { url: 'https://m7.music.126.net/lossless.mp3' });
});

test('chksz lyrics return the lyric shape netease has and an empty lyric for qq and kugou', async () => {
  const routes = [];
  const music = createMusicService({ sources: 'chksz163,chkszqq,chkszkg', chksz: { apiKey: KEY }, request: async value => {
    const url = new URL(value);
    routes.push(`${url.pathname}?id=${url.searchParams.get('id') || url.searchParams.get('mid')}`);
    if (url.pathname === '/api/163_lyric') return chksz({ lrc: '[00:01] hi' });
    return chksz({ url: 'https://example.com/a' });
  } });
  assert.deepEqual(await music.proxy({ types: 'lyric', source: 'chksz163', id: '186096' }), { lyric: '[00:01] hi' });
  assert.deepEqual(await music.proxy({ types: 'lyric', source: 'chkszqq', id: 'mid-1' }), { lyric: '' });
  assert.deepEqual(await music.proxy({ types: 'lyric', source: 'chkszkg', id: 'mid-1' }), { lyric: '' });
  assert.deepEqual(routes, ['/api/163_lyric?id=186096']);
  await assert.rejects(music.proxy({ types: 'playlist', source: 'chksz163', id: '186096' }), { status: 400 });
});

test('chksz errors surface as provider failures without retrying permanent errors', async () => {
  const seen = [];
  const music = createMusicService({ sources: 'chksz163', chksz: { apiKey: KEY }, request: async value => {
    const url = new URL(value);
    seen.push(url.pathname);
    if (url.pathname === '/api/163_music') return chksz(null, 429, 429);
    return chksz163Search([]);
  } });
  await assert.rejects(music.proxy({ types: 'url', source: 'chksz163', id: '186096', br: '320' }), { status: 429 });
  assert.deepEqual(seen, ['/api/163_music']);
  let flakyCalls = 0;
  const flaky = createMusicService({ sources: 'chksz163', chksz: { apiKey: KEY }, request: async () => {
    flakyCalls++;
    return chksz({ url: 'https://m7.music.126.net/ok.mp3' }, 503, 503);
  } });
  await assert.rejects(flaky.resolveAudio({ id: '186096', source: 'chksz163', name: 'x' }, '320'), { status: 502, message: /ChKSz/ });
  assert.equal(flakyCalls, 4);
});

test('chksz sources fail only their lane while other sources keep answering', async () => {
  const music = createMusicService({ sources: 'netease,chksz163', chksz: { apiKey: KEY }, request: async value => {
    const url = new URL(value);
    if (url.hostname === 'api.chksz.com') return chksz(null, 401, 401);
    return Object.assign(Readable.from([JSON.stringify([{ id: 9, name: '晴天', artist: '周杰伦', source: 'netease' }])]), { statusCode: 200, headers: {} });
  } });
  const result = await music.search({ source: 'all', name: '晴天' });
  assert.deepEqual(result.failedSources, ['chksz163']);
  assert.equal(result.songs.length, 1);
  assert.equal(result.songs[0].source, 'netease');
});
