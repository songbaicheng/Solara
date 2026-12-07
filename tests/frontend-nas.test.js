'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const modulePath = path.join(__dirname, '../js/nas-workbench.js');
const nas = fs.existsSync(modulePath) ? require(modulePath) : {};

test('server jobs validate status and never invent progress', () => {
    assert.equal(typeof nas.validateJobs, 'function');
    const jobs = nas.validateJobs([{ id: 'one', status: 'downloading', progress: 37.5, filename: '<img>.mp3' }]);
    assert.equal(jobs[0].progress, 37.5);
    assert.equal(jobs[0].filename, '<img>.mp3');
    assert.equal(nas.validateJobs([{ id: 'two', status: 'completed' }])[0].progress, null);
    assert.throws(() => nas.validateJobs({}), /任务/);
    assert.throws(() => nas.validateJobs([{ id: 'x', status: 'imaginary' }]), /状态/);
});

test('enqueue sends one durable batch and preserves matching metadata/source', async () => {
    assert.equal(typeof nas.createDownloadsClient, 'function');
    const calls = [];
    const client = nas.createDownloadsClient(async (url, options) => {
        calls.push({ url, options });
        return { jobs: [{ id: 'j1', status: 'queued', progress: 0 }] };
    });
    const song = { id: 17, name: '曲目', artist: ['歌手'], source: 'joox', duration: 213, matchedFrom: { source: 'netease', id: 3 }, url_id: 'url-17' };
    const jobs = await client.enqueue([song], '320');
    assert.equal(jobs[0].status, 'queued');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/downloads');
    assert.deepEqual(JSON.parse(calls[0].options.body), { songs: [song], quality: '320' });
    await assert.rejects(() => client.enqueue([{ id: 1, name: 'no source' }]), /音源/);
    await assert.rejects(() => client.enqueue([]), /歌曲/);
    await client.retry('a/b');
    assert.equal(calls.at(-1).url, '/api/downloads/a%2Fb/retry');
});

test('bounded JSON requests surface upstream JSON.error and timeout', async () => {
    assert.equal(typeof nas.requestJson, 'function');
    await assert.rejects(() => nas.requestJson('/proxy', {}, 100, async () => new Response(JSON.stringify({ error: 'JOOX 暂不可用' }), { status: 502 })), /JOOX 暂不可用/);
    await assert.rejects(() => nas.requestJson('/proxy', {}, 100, async () => new Response(JSON.stringify({ error: '额度用尽' }))), /额度用尽/);
    await assert.rejects(() => nas.requestJson('/proxy', {}, 100, async () => new Response('<html>bad</html>')), /JSON/);
    await assert.rejects(() => nas.requestJson('/proxy', {}, 10, (_url, options) => new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))), /超时/);
});

test('source migration uses only configured sources, all default and netease radar first', () => {
    assert.equal(typeof nas.normalizeSources, 'function');
    const sources = nas.normalizeSources([{ value: 'joox', label: 'JOOX' }, { value: 'netease', label: '网易云' }, { value: 'joox', label: 'duplicate' }]);
    assert.deepEqual(sources.map(s => s.value), ['all', 'joox', 'netease']);
    assert.equal(nas.selectSource('kuwo', sources), 'all');
    assert.equal(nas.selectSource('joox', sources), 'joox');
    assert.equal(nas.radarSource(sources), 'netease');
    assert.equal(nas.radarSource([{ value: 'all' }]), null);
    assert.throws(() => nas.normalizeSources(null), /音源/);
});

test('lyrics support multiple timestamps, whole seconds and plain text without markup', () => {
    assert.equal(typeof nas.parseLrc, 'function');
    assert.deepEqual(nas.parseLrc('[00:01][00:02.50]<img>\n[00:03.125]第三句'), [
        { time: 1, text: '<img>' }, { time: 2.5, text: '<img>' }, { time: 3.125, text: '第三句' }
    ]);
    assert.deepEqual(nas.parseLrc('[ar:歌手]\n[ti:标题]'), []);
    assert.deepEqual(nas.parseLrc('纯文本歌词'), [{ time: 0, text: '纯文本歌词' }]);
    assert.deepEqual(nas.parseLrc(''), []);
});

test('scrubbing rejects unknown/infinite duration and clamps finite positions', () => {
    assert.equal(typeof nas.clampSeek, 'function');
    assert.equal(nas.clampSeek(20, Infinity), null);
    assert.equal(nas.clampSeek(20, 0), null);
    assert.equal(nas.clampSeek(NaN, 60), null);
    assert.equal(nas.clampSeek(80, 60), 60);
    assert.equal(nas.clampSeek(-4, 60), 0);
});

test('HTML escaping prevents imported song metadata from becoming markup', () => {
    assert.equal(typeof nas.escapeHtml, 'function');
    assert.equal(nas.escapeHtml('<img src="x" onerror=\'bad\'>&'), '&lt;img src=&quot;x&quot; onerror=&#39;bad&#39;&gt;&amp;');
});

test('file sizes distinguish unknown, zero and completed bytes', () => {
    assert.equal(typeof nas.formatBytes, 'function', 'NAS formatting helper must exist');
    assert.equal(nas.formatBytes(null), '大小未知');
    assert.equal(nas.formatBytes(-1), '大小未知');
    assert.equal(nas.formatBytes(0), '0 B');
    assert.equal(nas.formatBytes(1536), '1.5 KB');
    assert.equal(nas.formatBytes(1048576), '1 MB');
});
