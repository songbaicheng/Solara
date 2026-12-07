'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../js/index.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');

function control(properties = {}) {
    const handlers = new Map();
    return {
        ...properties,
        addEventListener(type, listener) { handlers.set(type, listener); },
        fire(type, fields = {}) {
            return handlers.get(type)?.({ preventDefault() {}, stopPropagation() {}, ...fields });
        }
    };
}

function setup(downloadSong) {
    const calls = [];
    const dialog = control({
        open: false,
        showModal() { assert.equal(this.open, false); this.open = true; },
        close() { this.open = false; this.fire('close'); }
    });
    const dom = {
        downloadChooser: dialog,
        downloadChooserForm: control(),
        downloadChooserSummary: { innerHTML: 'unchanged' },
        downloadChooserQuality: { value: '' },
        downloadChooserNas: { focus() { calls.push(['focus NAS']); } },
        downloadChooserCancel: control()
    };
    const buttons = [...html.matchAll(/<button\b[^>]*\bdata-download-list="([^"]+)"[^>]*>/g)].map(([markup, downloadList]) => {
        const id = markup.match(/\bid="([^"]+)"/)[1];
        const dataset = { downloadList };
        if (/\bdata-download-nas\b/.test(markup)) dataset.downloadNas = '';
        return control({ id, dataset });
    });
    const songs = [{ name: '<img src=x onerror=bad>', id: 1, source: 'netease' }, { name: '第二首', id: 2, source: 'joox' }];
    const state = { playlistSongs: songs, favoriteSongs: songs.slice(1), searchResults: songs, selectedSearchResults: new Set([0, 1]) };
    const context = vm.createContext({
        dom, state, document: { querySelectorAll: () => buttons },
        showNotification() {}, showDownloadErrorModal() {}, console,
        ensureSelectedSearchResultsSet() {}, resetSelectedSearchResults() { calls.push(['reset selection']); },
        setTimeout(callback) { callback(); },
        queueNasSongs: async (items, quality) => { calls.push(['nas', quality, ...items]); return true; },
        downloadSong: downloadSong || (async (song, quality) => { calls.push(['local', quality, song]); })
    });
    const start = source.indexOf('let downloadSelection = null;');
    assert.ok(start >= 0, 'the common download chooser should exist');
    vm.runInContext(source.slice(start, source.indexOf('function toggleSearchResultSelection(', start)), context);
    context.initializeDownloadChooser();
    const choose = (value, quality) => {
        dom.downloadChooserQuality.value = quality;
        return dom.downloadChooserForm.fire('submit', { submitter: { value } });
    };
    return { calls, context, dom, buttons, songs, choose };
}

test('single song chooser displays metadata as text and sends only the chosen destination', async () => {
    const { calls, context, dom, songs, choose } = setup();
    context.openDownloadChooser([songs[0]]);
    assert.equal(dom.downloadChooserSummary.textContent, songs[0].name);
    assert.equal(dom.downloadChooserSummary.innerHTML, 'unchanged');
    assert.equal(dom.downloadChooserQuality.value, '320');
    await choose('local', '192');
    assert.equal(dom.downloadChooser.open, false);
    context.openDownloadChooser([songs[1]]);
    await choose('nas', '999');
    assert.deepEqual(calls, [['local', '192', songs[0]], ['nas', '999', songs[1]]]);
});

test('normal desktop/mobile list buttons and selected search use the same two destinations', async () => {
    const { calls, dom, buttons, songs, choose } = setup();
    const listEntries = [
        ['downloadSelectedBtn', songs],
        ['downloadPlaylistBtn', songs],
        ['mobileDownloadPlaylistBtn', songs],
        ['downloadFavoritesBtn', songs.slice(1)],
        ['mobileDownloadFavoritesBtn', songs.slice(1)]
    ];
    for (const [id, expectedSongs] of listEntries) {
        const button = buttons.find(entry => entry.id === id);
        assert.ok(button, id);
        button.fire('click');
        assert.equal(dom.downloadChooser.open, true, id);
        await choose('nas', '128');
        assert.deepEqual(calls.shift(), ['nas', '128', ...expectedSongs]);
        if (id === 'downloadSelectedBtn') assert.deepEqual(calls.shift(), ['reset selection']);
        button.fire('click');
        await choose('local', '320');
        assert.deepEqual(calls.splice(0, expectedSongs.length), expectedSongs.map(song => ['local', '320', song]));
        if (id === 'downloadSelectedBtn') assert.deepEqual(calls.shift(), ['reset selection']);
        assert.deepEqual(calls, []);
    }
});

test('cancel leaves the selection untouched and a local batch waits for each song', async () => {
    const started = [];
    let completeFirst;
    const { calls, dom, buttons, songs, choose } = setup(async song => {
        started.push(song);
        if (started.length === 1) await new Promise(resolve => { completeFirst = resolve; });
    });
    const selected = buttons.find(entry => entry.id === 'downloadSelectedBtn');
    selected.fire('click');
    dom.downloadChooserCancel.fire('click');
    await choose('local', '320');
    assert.deepEqual(started, []);
    assert.deepEqual(calls, []);
    selected.fire('click');
    const batch = choose('local', '320');
    assert.deepEqual(started, [songs[0]]);
    completeFirst();
    await batch;
    assert.deepEqual(started, songs);
    assert.deepEqual(calls, [['reset selection']]);
});

test('failed NAS submission retains selected songs for a retry', async () => {
    const { calls, context, buttons, choose } = setup();
    context.queueNasSongs = async () => false;
    buttons.find(button => button.id === 'downloadSelectedBtn').fire('click');
    await choose('nas', '320');
    assert.equal(context.state.selectedSearchResults.size, 2);
    assert.deepEqual(calls, []);
});

test('completed downloads do not clear a newer search selection', async () => {
    const { calls, context, buttons, choose } = setup();
    let finish;
    context.queueNasSongs = () => new Promise(resolve => { finish = resolve; });
    buttons.find(button => button.id === 'downloadSelectedBtn').fire('click');
    const submission = choose('nas', '320');
    context.state.searchResults = [{ id: 3, name: '新搜索' }];
    context.state.selectedSearchResults = new Set([0]);
    finish(true);
    await submission;
    assert.deepEqual([...context.state.selectedSearchResults], [0]);
    assert.deepEqual(calls, []);
});

test('mobile pointer interaction inside a download dialog keeps the underlying library open', () => {
    const mobile = fs.readFileSync(path.join(__dirname, '../js/mobile.js'), 'utf8');
    const start = mobile.indexOf('const handleGlobalPointerDown = (event) => {');
    const end = mobile.indexOf('document.addEventListener("pointerdown"', start);
    let closed = 0;
    const context = vm.createContext({
        document: { body: { classList: { contains: () => true } } },
        dom: {}, closeAllMobileOverlaysImpl() { closed++; }
    });
    vm.runInContext(mobile.slice(start, end) + '\nglobalThis.pointerDown = handleGlobalPointerDown;', context);
    for (const id of ['#downloadChooser', '#downloadsPanel']) {
        context.pointerDown({ target: { tagName: 'BUTTON', closest: selector => selector.split(/,\s*/).includes(id) } });
        assert.equal(closed, 0, id);
    }
    context.pointerDown({ target: { tagName: 'DIV', closest: () => null } });
    assert.equal(closed, 1);
});
