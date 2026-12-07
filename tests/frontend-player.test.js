'use strict';
const { test } = require('node:test');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const root = path.resolve(__dirname, '..');

// Execute real browser ES modules; only browser/network boundaries are stubbed.
function moduleTest(name, body) {
    test(name, () => {
        const runner = `
const vm = require('node:vm'), fs = require('node:fs'), path = require('node:path');
const assert = require('node:assert/strict');
const storage = new Map();
const classes = () => ({ add() {}, remove() {}, toggle() {}, contains() { return false; } });
const document = { readyState: 'loading', addEventListener() {}, removeEventListener() {},
    getElementById() { return null; }, querySelector() { return null; }, querySelectorAll() { return []; },
    body: { classList: classes() }, documentElement: { classList: classes(), style: { setProperty() {} } } };
const sandbox = { console, assert, setTimeout, clearTimeout, AbortController, URL, URLSearchParams, Response,
    document, navigator: {}, location: { origin: 'http://localhost' },
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)), removeItem: key => storage.delete(key) },
    fetch: async () => { throw new Error('unexpected network request'); },
    requestAnimationFrame: cb => setTimeout(cb, 0), cancelAnimationFrame: clearTimeout,
    addEventListener() {}, removeEventListener() {} };
sandbox.window = sandbox;
const context = vm.createContext(sandbox), cache = new Map();
function getModule(file) {
    if (cache.has(file)) return cache.get(file);
    const mod = new vm.SourceTextModule(fs.readFileSync(file, 'utf8'), { context, identifier: file });
    cache.set(file, mod); return mod;
}
(async () => {
    const entry = new vm.SourceTextModule(${JSON.stringify(body)}, { context, identifier: path.resolve('frontend-test-entry.mjs') });
    await entry.link((specifier, parent) => getModule(path.resolve(path.dirname(parent.identifier), specifier)));
    await entry.evaluate();
})().catch(error => { console.error(error); process.exitCode = 1; });`;
        try {
            execFileSync(process.execPath, ['--no-warnings', '--experimental-vm-modules', '-e', runner], { cwd: root, stdio: 'pipe', timeout: 20000 });
        } catch (error) {
            throw new Error(error.stderr?.toString() || error.message);
        }
    });
}

moduleTest('JOOX plus and equals IDs survive every proxy URL without truncation', `
import { API } from './js/constants.js';
const song = { id: 'ab+c==', url_id: 'url+d==', lyric_id: 'lyric+e==', pic_id: 'pic+f==', source: 'joox' };
for (const [url, expected] of [[API.getSongUrl(song), song.url_id], [API.getLyric(song), song.lyric_id], [API.getPicUrl(song), song.pic_id]]) {
    const params = new URL(url, location.origin).searchParams;
    assert.equal(params.get('id'), expected);
    assert.equal(params.get('source'), 'joox');
}
`);

moduleTest('sources come from the server; obsolete persisted values migrate to all', `
import { SOURCE_OPTIONS, loadSources, normalizeSource } from './js/constants.js';
import { sanitizeStoredSearchState } from './js/core/storage.js';
const urls = [];
window.fetch = async url => { urls.push(url); return new Response(JSON.stringify({ sources: [{ value: 'all', label: '全部' }, { value: 'joox', label: 'JOOX' }, { value: 'netease', label: '网易云' }] })); };
await loadSources();
assert.deepEqual(urls, ['/api/sources']);
assert.deepEqual(Array.from(SOURCE_OPTIONS, item => item.value), ['all', 'joox', 'netease']);
assert.equal(normalizeSource('kuwo'), 'all');
assert.equal(normalizeSource('joox'), 'joox');
assert.equal(sanitizeStoredSearchState({ source: 'kuwo', results: [] }).source, 'all');
`);

moduleTest('proxy JSON errors are surfaced even for HTTP 200 and malformed data', `
import { API } from './js/constants.js';
window.fetch = async () => new Response(JSON.stringify({ error: 'JOOX 暂不可用' }));
await assert.rejects(() => API.fetchJson('/proxy'), /JOOX 暂不可用/);
window.fetch = async () => new Response('<html>bad</html>');
await assert.rejects(() => API.fetchJson('/proxy'), /JSON/);
`);

moduleTest('late lyric success or failure cannot overwrite the newly selected track', `
import { loadLyrics } from './js/features/lyrics.js';
let finish;
window.fetch = () => new Promise(resolve => { finish = resolve; });
const oldSong = { id: 1 }, current = { id: 2 };
const state = { currentSong: oldSong, lyricsData: [{ time: 0, text: 'new' }] };
const dom = { lyricsContent: { innerHTML: 'new' } };
const request = loadLyrics(oldSong, state, dom);
state.currentSong = current;
finish(new Response(JSON.stringify({ lyric: '[00:01]old' })));
await request;
assert.equal(dom.lyricsContent.innerHTML, 'new');
assert.equal(state.lyricsData[0].text, 'new');
let fail;
window.fetch = () => new Promise((_resolve, reject) => { fail = reject; });
const third = { id: 3 };
state.currentSong = third;
const second = loadLyrics(third, state, dom);
state.currentSong = current;
fail(new Error('late failure'));
await second;
assert.equal(dom.lyricsContent.innerHTML, 'new');
`);

moduleTest('late audio URL success and rejection cannot replace or retry over the newest track', `
import { playSong } from './js/core/audio.js';
const waits = new Map(), calls = [];
window.fetch = url => {
    const id = new URL(url, location.origin).searchParams.get('id'); calls.push(id);
    if (calls.filter(value => value === id).length > 1) return Promise.resolve(new Response(JSON.stringify({ url: 'https://audio/old.mp3' })));
    return new Promise((resolve, reject) => waits.set(id, { resolve, reject }));
};
const audio = { src: '', currentTime: 0, duration: 60, readyState: 1, pause() {}, load() {}, play() { return Promise.resolve(); } };
const state = { playbackQuality: '320', currentList: 'playlist' };
const dom = { audioPlayer: audio };
const first = playSong({ id: 1, name: 'old' }, {}, state, dom);
const next = playSong({ id: 2, name: 'new' }, {}, state, dom);
waits.get('2').resolve(new Response(JSON.stringify({ url: 'https://audio/new.mp3' })));
await next;
waits.get('1').resolve(new Response(JSON.stringify({ url: 'https://audio/old.mp3' })));
await first;
assert.match(audio.src, /new.mp3/);
const failed = playSong({ id: 3, name: 'failed old' }, {}, state, dom);
const latest = playSong({ id: 4, name: 'latest' }, {}, state, dom);
waits.get('4').resolve(new Response(JSON.stringify({ url: 'https://audio/latest.mp3' })));
await latest;
waits.get('3').reject(new Error('late network failure'));
await failed;
assert.match(audio.src, /latest.mp3/);
assert.equal(state.currentSong.id, 4);
assert.equal(calls.filter(id => id === '3').length, 1);
`);

moduleTest('seek ignores unknown or infinite durations and clamps finite progress', `
import { setAudioCurrentTime, updateProgressBarBackground } from './js/core/audio.js';
const audio = { currentTime: 5, duration: Infinity };
let progress;
const dom = { audioPlayer: audio, progressBar: { max: 0, style: { setProperty(_key, value) { progress = value; } } } };
const state = { currentList: 'playlist' };
setAudioCurrentTime(20, state, dom);
assert.equal(audio.currentTime, 5);
audio.duration = 60;
setAudioCurrentTime(80, state, dom);
assert.equal(audio.currentTime, 60);
setAudioCurrentTime(-4, state, dom);
assert.equal(audio.currentTime, 0);
updateProgressBarBackground(dom, Infinity, Infinity);
assert.equal(progress, '0%');
`);

moduleTest('real lyrics parser preserves multiple timestamps/plain text and escapes rendered lyrics', `
import { parseLyrics, displayLyrics } from './js/features/lyrics.js';
const state = {};
parseLyrics('[00:01][00:02.50]<img src=x onerror=bad>\\n[00:03.125]third', state);
assert.equal(state.lyricsData.length, 3);
assert.equal(state.lyricsData[1].time, 2.5);
const dom = { lyricsContent: { innerHTML: '' }, mobileInlineLyricsContent: { innerHTML: '' } };
displayLyrics(state, dom);
assert.doesNotMatch(dom.lyricsContent.innerHTML, /<img/);
assert.match(dom.lyricsContent.innerHTML, /&lt;img/);
assert.equal(dom.mobileInlineLyricsContent.innerHTML, dom.lyricsContent.innerHTML);
parseLyrics('纯文本歌词', state);
assert.equal(state.lyricsData[0].text, '纯文本歌词');
`);

moduleTest('playlist and favorites escape metadata and attribute values without changing upstream row layout', `
import { renderPlaylist } from './js/features/playlist.js';
import { renderFavorites } from './js/features/favorites.js';
const item = () => ({ innerHTML: '', querySelectorAll() { return []; }, classList: { add() {}, remove() {} } });
const bad = '<img src=x onerror=bad>';
const songs = [{ id: '\" onclick=bad', name: bad, artist: [bad], source: 'joox' }];
const state = { playlistSongs: songs, favoriteSongs: songs };
const dom = { playlistItems: item(), favoriteItems: item(), favorites: item() };
renderPlaylist(state, dom);
renderFavorites(state, dom);
for (const html of [dom.playlistItems.innerHTML, dom.favoriteItems.innerHTML]) {
    assert.doesNotMatch(html, /<img/);
    assert.match(html, /&lt;img/);
    assert.match(html, /data-favorite-key="joox:&quot;/);
    assert.match(html, /class="playlist-item/);
}
`);

moduleTest('local download resolves encoded media then POSTs metadata and delivers the actual attachment', `
import { downloadLocalSong } from './js/features/downloads.js';
const song = { id: 'abc+==', name: 'Song', artist: ['Artist'], source: 'joox', pic: 'https://images/cover.jpg', matchedFrom: { id: 2 } };
const calls = [], delivered = [];
window.fetch = async (url, options) => {
    calls.push([url, options]);
    if (url === '/api/download') return new Response('audio-data', { headers: { 'Content-Type': 'audio/flac', 'Content-Disposition': "attachment; filename*=UTF-8''actual.flac" } });
    return new Response(JSON.stringify({ url: 'https://audio/test.flac' }));
};
await downloadLocalSong(song, '999', { deliver: (blob, filename) => delivered.push({ blob, filename }) });
assert.equal(new URL(calls[0][0], location.origin).searchParams.get('id'), song.id);
assert.equal(calls[1][0], '/api/download');
assert.equal(calls[1][1].method, 'POST');
assert.deepEqual(JSON.parse(calls[1][1].body), { url: 'https://audio/test.flac', filename: 'Song - Artist.flac', song, picUrl: song.pic });
assert.equal(delivered[0].filename, 'actual.flac');
assert.equal(await delivered[0].blob.text(), 'audio-data');
window.fetch = async url => url === '/api/download' ? new Response(JSON.stringify({ error: 'download failed' }), { status: 502, headers: { 'Content-Type': 'application/json' } }) : new Response(JSON.stringify({ url: 'https://audio/test.mp3' }));
await assert.rejects(() => downloadLocalSong(song, '320', { deliver: () => assert.fail('must not deliver errors') }), /download failed/);
`);

moduleTest('NAS adapter normalizes mixed-source imports without losing matching metadata in its single batch', `
import { queueNasSongs } from './js/features/downloads.js';
const calls = [];
window.SolaraDownloads = { enqueue: async (...args) => { calls.push(args); return [{ id: 'job', status: 'queued' }]; } };
const songs = [{ id: 1, name: 'one', source: 'netease', duration: 123 }, { id: 'ab+==', name: 'two', platform: 'joox', matchedFrom: { source: 'netease', id: 2 } }];
await queueNasSongs(songs, '999');
assert.equal(calls.length, 1);
assert.equal(calls[0][1], '999');
assert.equal(calls[0][0][1].source, 'joox');
assert.equal(calls[0][0][1].id, 'ab+==');
assert.deepEqual(calls[0][0][1].matchedFrom, songs[1].matchedFrom);
assert.equal(calls[0][0][0].duration, 123);
`);

const chooserFixture = `
import { createDownloadController } from './js/features/downloads.js';
const control = (extra = {}) => { const events = {}; return { ...extra, addEventListener: (type, handler) => { events[type] = handler; }, fire: (type, data = {}) => events[type]?.({ preventDefault() {}, stopPropagation() {}, ...data }) }; };
const calls = [], notices = [];
const songs = [{ id: '1', name: '<img src=x>', source: 'netease' }, { id: '2', name: 'second', source: 'joox' }];
const state = { playbackQuality: '320', playlistSongs: songs, favoriteSongs: songs.slice(1), searchResults: songs, selectedSearchResults: new Set([0, 1]) };
const dom = {
    downloadChooser: control({ open: false, showModal() { this.open = true; }, close() { this.open = false; this.fire('close'); }, querySelectorAll() { return []; } }),
    downloadChooserForm: control(), downloadChooserSummary: { innerHTML: 'untouched' }, downloadChooserMessage: {},
    downloadChooserQuality: { value: '' }, downloadChooserCancel: control()
};
const adapters = {
    enqueue: async (items, quality) => { calls.push(['nas', quality, ...items]); },
    local: async (song, quality) => { calls.push(['local', quality, song]); },
    notify: message => notices.push(message),
    resetSelection: () => { calls.push(['reset']); state.selectedSearchResults.clear(); }
};
const controller = createDownloadController(state, dom, adapters);
`;

moduleTest('single download uses one quality/destination chooser and displays metadata as text', chooserFixture + `
controller.open([songs[0]]);
assert.equal(dom.downloadChooserSummary.textContent, songs[0].name);
assert.equal(dom.downloadChooserSummary.innerHTML, 'untouched');
assert.equal(dom.downloadChooserQuality.value, '320');
await controller.submit('local', '192');
assert.equal(calls[0][0], 'local');
assert.equal(calls[0][1], '192');
assert.equal(dom.downloadChooser.open, false);
controller.open([songs[1]]);
await controller.submit('nas', '999');
assert.equal(calls[1][0], 'nas');
assert.equal(calls[1][1], '999');
`);

moduleTest('search, playlist and favorites batches share both destinations with only one selection', chooserFixture + `
for (const [list, count] of [['search', 2], ['playlist', 2], ['favorites', 1]]) {
    for (const target of ['nas', 'local']) {
        state.selectedSearchResults = new Set([0, 1]);
        calls.length = 0;
        controller.openList(list);
        assert.equal(dom.downloadChooser.open, true);
        await controller.submit(target, '128');
        const transfers = calls.filter(call => call[0] !== 'reset');
        assert.equal(transfers.length, target === 'nas' ? 1 : count);
        assert.equal(transfers[0][1], '128');
        assert.equal(transfers[0][0], target);
        if (target === 'nas') assert.equal(transfers[0].length - 2, count);
    }
}
`);

moduleTest('cancel preserves selection; local batch waits for each attachment before next transfer', chooserFixture + `
controller.openList('search');
controller.cancel();
await controller.submit('local', '320');
assert.equal(calls.length, 0);
assert.equal(state.selectedSearchResults.size, 2);
let finish;
adapters.local = async song => { calls.push(song.id); if (song.id === '1') await new Promise(resolve => { finish = resolve; }); };
controller.openList('search');
const pending = controller.submit('local', '320');
assert.deepEqual(calls, ['1']);
finish(); await pending;
assert.deepEqual(calls, ['1', '2', ['reset']]);
`);

moduleTest('failed NAS submission keeps selection and shows an actionable error', chooserFixture + `
adapters.enqueue = async () => { throw new Error('queue unavailable'); };
controller.openList('search');
assert.equal(await controller.submit('nas', '320'), false);
assert.equal(state.selectedSearchResults.size, 2);
assert.equal(dom.downloadChooser.open, true);
assert.match(dom.downloadChooserMessage.textContent, /queue unavailable/);
`);

moduleTest('finishing an old batch cannot clear a newer search selection', chooserFixture + `
let finish;
adapters.enqueue = () => new Promise(resolve => { finish = resolve; });
controller.openList('search');
const pending = controller.submit('nas', '320');
state.searchResults = [{ id: '3', name: 'new search', source: 'netease' }];
state.selectedSearchResults = new Set([0]);
finish(); await pending;
assert.deepEqual([...state.selectedSearchResults], [0]);
assert.equal(calls.length, 0);
`);

module.exports = { moduleTest };
