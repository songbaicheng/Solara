const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns/promises');
const { BlockList, isIP } = require('node:net');

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const reserved = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
]) reserved.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
]) reserved.addSubnet(address, prefix, 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

function isPublic(address, family) {
  if (isIP(address) !== family) return false;
  if (family === 4) return !reserved.check(address, 'ipv4');
  return family === 6 && globalV6.check(address, 'ipv6') && !reserved.check(address, 'ipv6');
}

function parsePublicUrl(value) {
  let url;
  if (typeof value === 'string' && value.length <= 8192 && !/[\\\s\u0000-\u001f\u007f]/u.test(value)) {
    try { url = new URL(value); } catch { /* handled below */ }
  }
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new HttpError(400, 'Invalid outbound URL');
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  const family = isIP(hostname);
  if (family ? !isPublic(hostname, family) : !hostname.includes('.') || /(?:^|\.)(localhost|local|internal|home\.arpa)$/.test(hostname)) {
    throw new HttpError(400, 'Outbound address is prohibited');
  }
  return url;
}

function connectHttp(url, record, { headers, signal }) {
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = transport.get(url, {
      agent: false,
      headers,
      signal,
      lookup(_host, options, callback) {
        if (options.all) callback(null, [record]);
        else callback(null, record.address, record.family);
      },
    }, resolve);
    req.on('error', reject);
  });
}

function abortable(operation, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(operation).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function createPublicRequester({ lookup = dns.lookup, connect = connectHttp } = {}) {
  return async function request(value, { timeout = 8000, signal: callerSignal, headers = {} } = {}) {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new HttpError(504, 'Upstream request timed out')), timeout);
    timer.unref();
    const signal = callerSignal ? AbortSignal.any([callerSignal, deadline.signal]) : deadline.signal;
    const dispose = () => clearTimeout(timer);
    try {
      let url = parsePublicUrl(value);
      for (let redirects = 0; ; redirects++) {
        const host = url.hostname.replace(/^\[|\]$/g, '');
        const family = isIP(host);
        const records = family ? [{ address: host, family }]
          : await abortable(() => lookup(host, { all: true }), signal);
        if (!records.length || records.some(record => !isPublic(record.address, record.family))) {
          throw new HttpError(400, 'Outbound address is prohibited');
        }
        // Only the checked DNS answer is used for this socket. TLS still uses the URL hostname.
        const body = await abortable(async () => {
          const response = await connect(url, records[0], { signal, headers });
          if (signal.aborted) response.destroy();
          return response;
        }, signal);
        if ([301, 302, 303, 307, 308].includes(body.statusCode)) {
          body.destroy();
          if (redirects >= 4 || !body.headers.location) throw new HttpError(502, 'Invalid upstream redirect');
          try {
            url = parsePublicUrl(new URL(body.headers.location, url).href);
          } catch (error) {
            if (error instanceof HttpError) throw error;
            throw new HttpError(502, 'Invalid upstream redirect');
          }
          continue;
        }
        const abort = () => body.destroy(signal.reason);
        body.on('error', () => {});
        signal.addEventListener('abort', abort, { once: true });
        body.once('close', () => {
          dispose();
          signal.removeEventListener('abort', abort);
        });
        body.requestSignal = signal;
        if (signal.aborted) abort();
        return body;
      }
    } catch (error) {
      dispose();
      if (signal.aborted) throw signal.reason;
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, 'Upstream connection failed');
    }
  };
}

async function readBody(body, limit) {
  if (Number(body.headers['content-length']) > limit) {
    body.destroy();
    throw new HttpError(502, 'Upstream response is too large');
  }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of body) {
      const buffer = Buffer.from(chunk);
      size += buffer.length;
      if (size > limit) throw new HttpError(502, 'Upstream response is too large');
      chunks.push(buffer);
    }
  } catch (error) {
    if (body.requestSignal?.aborted) throw body.requestSignal.reason;
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, 'Upstream response was interrupted');
  }
  return Buffer.concat(chunks, size);
}

module.exports = { HttpError, createPublicRequester, parsePublicUrl, readBody };
