const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { createPublicRequester, readBody } = require('../lib/public-network');

const publicRecord = { address: '1.1.1.1', family: 4 };

function response(statusCode, headers = {}, chunks = []) {
  return Object.assign(Readable.from(chunks), { statusCode, headers });
}

test('rejects unsafe schemes, literal addresses and deceptive host syntax before connecting', async () => {
  const request = createPublicRequester({
    lookup: async () => assert.fail('must not resolve'),
    connect: async () => assert.fail('must not connect'),
  });
  for (const url of [
    'file:///etc/passwd', 'ftp://cdn.example.com/file', 'http://localhost./',
    'http://127.1/', 'http://2130706433/', 'http://10.1.2.3/', 'http://192.168.1.2/',
    'http://100.64.0.1/', 'http://169.254.169.254/', 'http://198.18.0.1/',
    'http://224.0.0.1/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/',
    'http://[fc00::1]/', 'http://[fe80::1]/', 'http://[2002:7f00:1::1]/',
    'https://music.163.com@127.0.0.1/', 'http://127.0.0.1\\@cdn.example.com/',
  ]) {
    await assert.rejects(request(url), { status: 400 }, url);
  }
});

test('rejects mixed DNS answers and validates every redirect before connecting', async () => {
  const targets = [];
  const request = createPublicRequester({
    lookup: async hostname => hostname === 'blocked.example.com'
      ? [publicRecord, { address: '::ffff:10.0.0.1', family: 6 }]
      : [publicRecord],
    connect: async (url, address) => {
      targets.push(url.hostname);
      assert.deepEqual(address, publicRecord);
      return response(302, { location: 'https://blocked.example.com/file' });
    },
  });
  await assert.rejects(request('https://music.163.com.example.com/file'), { status: 400 });
  assert.deepEqual(targets, ['music.163.com.example.com']);
  await assert.rejects(request('https://blocked.example.com/file'), { status: 400 });
});

test('allows public CDN redirects, pins each connection and caps buffered responses', async () => {
  const hits = [];
  const request = createPublicRequester({
    lookup: async hostname => [hostname === 'cdn.example.com'
      ? { address: '2606:4700::1', family: 6 } : publicRecord],
    connect: async (url, address) => {
      hits.push(address.address);
      if (url.hostname !== 'cdn.example.com') return response(307, { location: 'https://cdn.example.com/file' });
      return response(200, {}, [Buffer.from('abc'), Buffer.from('def')]);
    },
  });
  const body = await request('https://music.163.com/file');
  await assert.rejects(readBody(body, 5), { status: 502 });
  assert.deepEqual(hits, ['1.1.1.1', '2606:4700::1']);
});

test('time limits DNS and a body that stalls after headers', async () => {
  // The injected promises and streams have no sockets to keep Node alive.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    const hanging = createPublicRequester({ lookup: () => new Promise(() => {}) });
    await assert.rejects(hanging('https://cdn.example.com/', { timeout: 15 }), { status: 504 });
    const request = createPublicRequester({
      lookup: async () => [publicRecord],
      connect: async () => Object.assign(new Readable({ read() {} }), { statusCode: 200, headers: {} }),
    });
    await assert.rejects(readBody(await request('https://cdn.example.com/', { timeout: 15 }), 100), { status: 504 });
  } finally {
    clearInterval(keepAlive);
  }
});
