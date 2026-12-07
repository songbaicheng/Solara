const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { createMusicService } = require('../lib/music-service');
const { HttpError } = require('../lib/public-network');

function json(data, statusCode = 200) {
  return Object.assign(Readable.from([JSON.stringify(data)]), { statusCode, headers: {} });
}

function song(id, name, artist, source = 'untrusted') {
  return { id, name, artist, source, url_id: `${id}+==`, pic_id: id, lyric_id: id };
}

const query = { types: 'search', source: 'all', name: 'Song Artist', count: '20', pages: '1' };

test('searches sources in parallel, ranks exact title and artist, dedupes and retains source identifiers', async () => {
  const requests = [];
  let finishNetease;
  const netease = new Promise(resolve => { finishNetease = resolve; });
  const music = createMusicService({ request: async value => {
    const params = new URL(value).searchParams;
    requests.push(params.get('source'));
    if (params.get('source') === 'netease') return netease;
    finishNetease(json([song(1, 'Song (Original)', ['Other']), song(2, 'Song', ['Artist'])]));
    return json([song('a+==', 'Song', 'Artist'), song('b+==', 'Song', 'Another')]);
  } });
  assert.deepEqual(music.sources, [
    { value: 'all', label: '全部' }, { value: 'netease', label: '网易云' }, { value: 'joox', label: 'JOOX' },
  ]);
  const result = await music.search(query);
  assert.deepEqual(result.songs.map(({ source, id, url_id }) => [source, id, url_id]), [
    ['netease', 2, '2+=='], ['joox', 'b+==', 'b+==+=='], ['netease', 1, '1+=='],
  ]);
  assert.deepEqual(result.failedSources, []);
  await music.search({ ...query, s: 'different' });
  assert.deepEqual(requests, ['netease', 'joox']);
});

test('single-source searches rank exact titles ahead of marketing variants', async () => {
  const music = createMusicService({ request: async () => json([
    song('variant', '晴天 (Original)', ['周杰伦']),
    song('exact', '晴天', ['周杰伦']),
    song('cover', '晴天', ['Other']),
  ]) });
  const result = await music.search({ types: 'search', source: 'netease', name: '晴天 周杰伦' });
  assert.deepEqual(result.songs.map(track => track.id), ['exact', 'cover', 'variant']);
});

test('only caches successful nonempty searches and reports partial and total failure', async () => {
  let calls = 0;
  const music = createMusicService({ request: async value => {
    calls++;
    if (new URL(value).searchParams.get('source') === 'joox') throw new HttpError(504, 'timeout');
    return json([]);
  } });
  assert.deepEqual(await music.search(query), { songs: [], failedSources: ['joox'] });
  await music.search(query);
  assert.equal(calls, 6);
  await assert.rejects(music.search({ ...query, source: 'joox' }), { status: 504 });
  await assert.rejects(music.search({ ...query, source: 'all', name: '' }), { status: 400 });
  await assert.rejects(music.search({ ...query, source: 'other' }), { status: 400 });
});

test('resolves audio by encoded source ID and requested quality and never caches it', async () => {
  const requests = [];
  const music = createMusicService({ baseUrl: 'https://api.example.com/api?key=value', sources: 'joox,joox', request: async value => {
    requests.push(new URL(value));
    return json({ url: `https://cdn.example.com/audio?s=${requests.length}` });
  } });
  const track = song('joox+', '名称', ['藝人'], 'joox');
  assert.match(await music.resolveAudio(track, '999'), /s=1$/);
  assert.match(await music.resolveAudio(track, '128'), /s=2$/);
  assert.match(requests[0].search, /id=joox%2B%2B%3D%3D/);
  assert.equal(requests[0].searchParams.get('br'), '999');
  assert.equal(requests[0].searchParams.get('source'), 'joox');
  assert.equal(requests[0].searchParams.get('key'), 'value');
  assert.equal(music.sources.length, 2);
  await assert.rejects(music.resolveAudio(track, 'bad'), { status: 400 });
});

test('retains the existing URL, lyric, picture and playlist response shapes', async () => {
  const payloads = { url: { url: '' }, lyric: { lyric: 'lrc' }, pic: { url: 'https://cdn.example.com/c.jpg' }, playlist: { playlist: { tracks: [] } } };
  const music = createMusicService({ request: async value => {
    const params = new URL(value).searchParams;
    assert.equal(params.get('id'), 'a+==');
    return json(payloads[params.get('types')]);
  } });
  for (const [types, expected] of Object.entries(payloads)) {
    assert.deepEqual(await music.proxy({ types, id: 'a+==' }), expected);
  }
});
