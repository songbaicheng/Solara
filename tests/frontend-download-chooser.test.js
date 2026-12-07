'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

test('desktop/mobile batch buttons use a single download chooser with both destinations', () => {
    const buttons = [...html.matchAll(/<button\b[^>]*\bdata-download-list="([^"]+)"[^>]*>/g)].map(([markup, list]) => [markup.match(/\bid="([^"]+)"/)[1], list]);
    assert.deepEqual(new Map(buttons), new Map([
        ['downloadSelectedBtn', 'search'], ['downloadPlaylistBtn', 'playlist'], ['mobileDownloadPlaylistBtn', 'playlist'],
        ['downloadFavoritesBtn', 'favorites'], ['mobileDownloadFavoritesBtn', 'favorites']
    ]));
    assert.match(html, /<dialog\b[^>]*id="downloadChooser"/);
    assert.match(html, /<dialog\b[^>]*id="downloadsPanel"/);
    assert.match(html, /<button\b[^>]*value="local"/);
    assert.match(html, /<button\b[^>]*value="nas"/);
    assert.doesNotMatch(html, /data-download-nas/);
    const app = fs.readFileSync(path.join(root, 'js/app.js'), 'utf8');
    assert.match(app, /createDownloadController\(state, dom/);
    assert.match(app, /downloadController\.open\(\[song\]\)/);
});

test('mobile click within either download dialog keeps underlying library open and propagates to controls', () => {
    const mobile = fs.readFileSync(path.join(root, 'js/mobile.js'), 'utf8');
    const start = mobile.indexOf('const handleGlobalClickOutside = (event) => {');
    const end = mobile.indexOf('document.addEventListener("click", handleGlobalClickOutside', start);
    let closed = 0, stopped = 0;
    const context = vm.createContext({
        document: { body: { classList: { contains: value => value === 'mobile-panel-open' } } },
        $: () => ({ contains: () => false }), closeMobilePanel() { closed++; }
    });
    vm.runInContext(mobile.slice(start, end) + '\nglobalThis.outside = handleGlobalClickOutside;', context);
    for (const id of ['#downloadChooser', '#downloadsPanel']) {
        context.outside({ target: { closest: selector => selector.split(/,\s*/).includes(id) }, stopPropagation() { stopped++; } });
        assert.equal(closed, 0, id);
        assert.equal(stopped, 0, id);
    }
    context.outside({ target: { closest: () => null }, stopPropagation() { stopped++; } });
    assert.equal(closed, 1);
    assert.equal(stopped, 1);
});

test('NAS history ignores a closed dialog snapshot and retries failed jobs by ID', async () => {
    function element(tag = '') {
        return {
            tag, children: [], dataset: {}, listeners: {}, classList: { toggle() {} },
            append(...children) { this.children.push(...children); },
            replaceChildren(...children) { this.children = children; },
            addEventListener(type, callback) { this.listeners[type] = callback; },
            showModal() { this.open = true; },
            close() { this.open = false; this.listeners.close(); }
        };
    }
    const ids = ['downloadsPanel', 'downloadsList', 'downloadsMessage', 'downloadsDirectory', 'downloadsSummary', 'downloadsRefresh', 'downloadsClose'];
    for (const id of ids) assert.ok(html.includes(`id="${id}"`), id);
    assert.match(html, /<button\b[^>]*data-open-downloads/);
    const elements = Object.fromEntries(ids.map(id => [id, element()]));
    const entry = element('button');
    const requests = [];
    const pending = [];
    const context = vm.createContext({
        AbortController, setTimeout, clearTimeout,
        fetch(url, options) {
            requests.push([url, options.method || 'GET']);
            return new Promise(resolve => pending.push(payload => resolve({ ok: true, text: async () => JSON.stringify(payload) })));
        },
        document: {
            readyState: 'complete', getElementById: id => elements[id], createElement: element,
            querySelectorAll: selector => selector === '[data-open-downloads]' ? [entry] : [], addEventListener() {}
        }
    });
    context.window = context;
    vm.runInContext(fs.readFileSync(path.join(root, 'js/nas-workbench.js'), 'utf8'), context);
    const job = { id: 'job+1', status: 'failed', name: '<b>测试歌曲</b>', error: '请求失败' };
    const flush = () => new Promise(resolve => setImmediate(resolve));
    try {
        entry.listeners.click();
        assert.equal(elements.downloadsPanel.open, true);
        elements.downloadsClose.listeners.click();
        pending.shift()({ jobs: [job], directory: '/old' });
        await flush();
        assert.equal(elements.downloadsList.children.length, 0, 'closed dialog must discard pending snapshots');

        entry.listeners.click();
        pending.shift()({ jobs: [job], directory: '/music' });
        await flush();
        const [row] = elements.downloadsList.children;
        assert.equal(row.children[0].children[0].textContent, job.name);
        assert.match(elements.downloadsDirectory.textContent, /\/music/);
        const retry = row.children.find(child => child.tag === 'button');
        const submission = retry.listeners.click();
        pending.shift()({ job: { ...job, status: 'queued' } });
        await flush();
        pending.shift()({ jobs: [{ ...job, status: 'queued', error: null }], directory: '/music' });
        await submission;
        assert.deepEqual(requests, [
            ['/api/downloads', 'GET'], ['/api/downloads', 'GET'],
            ['/api/downloads/job%2B1/retry', 'POST'], ['/api/downloads', 'GET']
        ]);
        assert.equal(elements.downloadsList.children[0].children[0].children[1].textContent, '排队中');
    } finally {
        if (elements.downloadsPanel.open) elements.downloadsPanel.close();
    }
});
