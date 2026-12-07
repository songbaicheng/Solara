const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setImmediate: tick } = require('node:timers/promises');
const { createDownloadQueue } = require('../lib/download-queue');

const track = (id, source = 'joox') => ({ id, name: `Song ${id}`, source, artist: ['Artist'], url: 'http://private.invalid/' });
const result = { filename: 'song.mp3', bytes: 123, sha256: 'a'.repeat(64), warnings: ['Cover unavailable'] };

async function history(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solara-queue-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'downloads.json');
}

async function until(condition) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (condition()) return;
    await tick();
  }
  assert.fail('Timed out awaiting queue state');
}

test('limits concurrency, coalesces active duplicates and persists bounded public history', async t => {
  const file = await history(t);
  const running = new Map();
  const queue = createDownloadQueue({ file, maxJobs: 3, maxHistory: 3, run: (song, quality, update) => {
    assert.equal(quality, '999');
    assert.equal(song.url, undefined);
    update(62);
    return new Promise(resolve => running.set(song.id, () => { running.delete(song.id); resolve(result); }));
  } });
  const jobs = queue.enqueue([track(1), track(2), track(3), track(1)], '999');
  assert.equal(jobs.length, 3);
  assert.ok(jobs.every(job => job.status === 'queued'));
  assert.equal(queue.enqueue([track(1)], '999')[0].id, jobs[0].id);
  assert.throws(() => queue.enqueue([track(4)]), { status: 429 });
  await until(() => running.size === 2);
  assert.deepEqual([...running.keys()], [1, 2]);
  assert.equal(queue.list().find(job => job.id === jobs[0].id).progress, 62);
  running.get(1)();
  await until(() => running.has(3));
  running.get(2)();
  running.get(3)();
  await until(() => queue.list().every(job => job.status === 'completed'));
  const [first] = queue.list().filter(job => job.id === jobs[0].id);
  assert.equal(first.sha256, result.sha256);
  assert.equal(first.progress, 100);
  assert.equal(first.song, undefined);
  assert.equal(first.quality, undefined);
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(saved.jobs.length, 3);
  assert.equal(saved.jobs[0].song.url, undefined);
  assert.deepEqual(await fs.readdir(path.dirname(file)), ['downloads.json']);
});

test('recovers active jobs as failed and permits only failed jobs to retry', async t => {
  const file = await history(t);
  let fail = true;
  const initial = createDownloadQueue({ file, run: () => new Promise(() => {}) });
  const [active, other] = initial.enqueue([track('x'), track('y')], '192');
  assert.throws(() => initial.retry(active.id), { status: 409 });
  await until(() => initial.list().every(job => job.status === 'downloading'));
  const recovered = createDownloadQueue({ file, run: async (song, quality) => {
    assert.equal(song.id, 'x');
    assert.equal(quality, '192');
    if (fail) throw new Error('private filesystem path');
    return result;
  } });
  assert.ok(recovered.list().every(job => job.status === 'failed' && /restart/i.test(job.error)));
  assert.equal(recovered.retry(active.id).status, 'queued');
  await until(() => recovered.list().find(job => job.id === active.id).error === 'Download failed');
  fail = false;
  recovered.retry(active.id);
  await until(() => recovered.list().find(job => job.id === active.id).status === 'completed');
  assert.throws(() => recovered.retry(active.id), { status: 409 });
  assert.throws(() => recovered.retry('missing'), { status: 404 });
  assert.equal(recovered.list().find(job => job.id === other.id).status, 'failed');
});
