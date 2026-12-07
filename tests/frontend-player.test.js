'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync(require('node:path').join(__dirname, '../js/index.js'), 'utf8');
const nas = require('../js/nas-workbench.js');
function section(start, end) { return source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start))); }
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }

test('late lyric response cannot overwrite a newer song', async () => {
    const pending = deferred();
    const a = { id: 1 }, b = { id: 2 };
    let parsed = null;
    const context = vm.createContext({
        state: { currentSong: a, lyricsData: [] }, API: { getLyric: () => '/lyric', fetchJson: () => pending.promise },
        debugLog() {}, console, AbortController, window: { SolaraNas: nas },
        parseLyrics(text) { parsed = text; }, setLyricsMessage() {},
        dom: { lyrics: { classList: { add() {}, remove() {} }, dataset: {} } }
    });
    vm.runInContext(section('async function loadLyrics(', '// 修复：解析歌词'), context);
    const request = context.loadLyrics(a);
    context.state.currentSong = b;
    pending.resolve({ lyric: '[00:01]旧歌词' });
    await request;
    assert.equal(parsed, null);
});

test('late audio URL cannot replace latest track or resume it', async () => {
    const pending = new Map();
    const audio = { src: '', currentTime: 0, pause() {}, load() {}, play() { return Promise.resolve(); } };
    const state = { currentSong: null, playbackQuality: '320', currentList: 'playlist' };
    const context = vm.createContext({
        state, pendingPaletteTimer: null, dom: { audioPlayer: audio, progressBar: {}, durationDisplay: {}, currentTimeDisplay: {} },
        API: { getSongUrl: song => String(song.id), fetchJson: url => { const d = deferred(); pending.set(url, d); return d.promise; } },
        window: { clearTimeout() {}, SolaraNas: nas }, console, AbortController,
        updateCurrentSongInfo(song) { state.currentSong = song; }, clearLyricsContent() {}, setLyricsMessage() {}, loadLyrics() {},
        cancelDeferredPaletteUpdate() {}, debugLog() {}, buildAudioProxyUrl: url => url, preferHttpsUrl: url => url,
        waitForAudioReady: async () => {}, safeSetLocalStorage() {}, setAudioCurrentTime() {},
        scheduleDeferredSongAssets() {}, updateProgressBarBackground() {}, showNotification() {}, savePlayerState() {}
    });
    vm.runInContext(section('async function playSong(', 'function scheduleDeferredSongAssets('), context);
    const first = context.playSong({ id: 1, name: '旧歌' });
    const second = context.playSong({ id: 2, name: '新歌' });
    pending.get('2').resolve({ url: 'https://audio/new.mp3' });
    await second;
    pending.get('1').resolve({ url: 'https://audio/old.mp3' });
    await first;
    assert.equal(audio.src, 'https://audio/new.mp3');
    assert.equal(state.currentSong.id, 2);
});

test('selected NAS batch submits once without client-side song URL resolution', async () => {
    const calls = [];
    const songs = [{ id: 1, source: 'netease' }, { id: 2, source: 'joox' }];
    const context = vm.createContext({
        state: { selectedSearchResults: new Set([0, 1]), searchResults: songs },
        window: { SolaraDownloads: { enqueue: async (...args) => { calls.push(args); } } },
        ensureSelectedSearchResultsSet() {}, resetSelectedSearchResults() {},
        queueNasSongs: async (...args) => { calls.push(args); return true; },
        showNotification() {}, console, setTimeout,
        downloadSongToNas: async song => { calls.push([song]); }
    });
    vm.runInContext(section('async function batchDownloadSongs(', '/**\n * 下载当前播放列表'), context);
    await context.batchDownloadSongs('320', true);
    assert.equal(calls.length, 1);
    assert.equal(JSON.stringify(calls[0]), JSON.stringify([songs, '320']));
});
