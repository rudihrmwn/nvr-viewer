'use strict';
// Permintaan HTTP ke NVR dengan login Digest/Basic (GET dan POST JSON).
const http = require('http');
const crypto = require('crypto');

const md5 = (x) => crypto.createHash('md5').update(x).digest('hex');

function parseChallenge(h) {
  const o = {}; const re = /(\w+)=(?:"([^"]*)"|([^,\s]+))/g; let m;
  while ((m = re.exec(h))) o[m[1].toLowerCase()] = m[2] !== undefined ? m[2] : m[3];
  return o;
}

function digestHeader(method, uri, ch, user, pass) {
  const cnonce = crypto.randomBytes(8).toString('hex'), nc = '00000001';
  const ha1 = md5(`${user}:${ch.realm}:${pass}`), ha2 = md5(`${method}:${uri}`);
  const qop = (ch.qop || '').split(',').map((x) => x.trim()).includes('auth') ? 'auth' : '';
  const resp = qop ? md5(`${ha1}:${ch.nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${ch.nonce}:${ha2}`);
  let h = `Digest username="${user}", realm="${ch.realm}", nonce="${ch.nonce}", uri="${uri}", response="${resp}"`;
  if (ch.opaque) h += `, opaque="${ch.opaque}"`;
  if (qop) h += `, qop=${qop}, nc=${nc}, cnonce="${cnonce}"`;
  return h;
}

function httpOnce(host, port, pathq, auth, opts) {
  const { method = 'GET', body = null, headers = {}, timeout = 6000 } = opts || {};
  return new Promise((resolve, reject) => {
    const h = Object.assign({ 'User-Agent': 'cctv-monitor', Connection: 'close' }, headers, auth ? { Authorization: auth } : {});
    if (body !== null) h['Content-Length'] = Buffer.byteLength(body);
    const r = http.request({ host, port, path: pathq, method, timeout, headers: h }, (res) => {
      let n = 0; const chunks = [];
      res.on('data', (c) => { n += c.length; if (n > 2097152) r.destroy(new Error('Jawaban terlalu besar')); else chunks.push(c); });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    r.on('timeout', () => r.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    r.on('error', reject);
    r.end(body);
  });
}

// opts: { method, body (string), headers, timeout }
async function httpGetAuth(host, port, pathq, user, pass, opts) {
  const method = (opts && opts.method) || 'GET';
  const r = await httpOnce(host, port, pathq, null, opts);
  if (r.status !== 401) return r;
  const hdrs = [].concat(r.headers['www-authenticate'] || []);
  const dig = hdrs.find((h) => /^digest/i.test(h));
  if (dig) {
    const ch = parseChallenge(dig);
    if (ch.algorithm && !/^md5$/i.test(ch.algorithm)) throw Object.assign(new Error('algoritma login NVR tidak didukung: ' + ch.algorithm), { code: 'EALGO' });
    return httpOnce(host, port, pathq, digestHeader(method, pathq, ch, user, pass), opts);
  }
  if (hdrs.some((h) => /^basic/i.test(h))) return httpOnce(host, port, pathq, 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64'), opts);
  return r;
}

// Unduhan besar: mengembalikan aliran jawaban (IncomingMessage) setelah login Digest/Basic; pemanggil wajib menghabiskan/menutupnya.
function streamOnce(host, port, pathq, auth, timeout) {
  return new Promise((resolve, reject) => {
    const h = { 'User-Agent': 'cctv-monitor', Connection: 'close' }; if (auth) h.Authorization = auth;
    const r = http.request({ host, port, path: pathq, method: 'GET', timeout, headers: h }, (res) => resolve({ res, req: r }));
    r.on('timeout', () => r.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    r.on('error', reject); r.end();
  });
}
async function httpStreamAuth(host, port, pathq, user, pass, timeout = 30000) {
  let s = await streamOnce(host, port, pathq, null, timeout);
  if (s.res.statusCode !== 401) return s;
  const hdrs = [].concat(s.res.headers['www-authenticate'] || []); s.res.resume();
  const dig = hdrs.find((x) => /^digest/i.test(x));
  if (dig) {
    const ch = parseChallenge(dig);
    if (ch.algorithm && !/^md5$/i.test(ch.algorithm)) throw Object.assign(new Error('algoritma login NVR tidak didukung: ' + ch.algorithm), { code: 'EALGO' });
    return streamOnce(host, port, pathq, digestHeader('GET', pathq, ch, user, pass), timeout);
  }
  if (hdrs.some((x) => /^basic/i.test(x))) return streamOnce(host, port, pathq, 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64'), timeout);
  return streamOnce(host, port, pathq, null, timeout);
}

module.exports = { httpGetAuth, httpStreamAuth, parseChallenge, digestHeader };
