'use strict';
// Tes koneksi RTSP: kirim DESCRIBE (dengan login Digest/Basic), baca SDP. Tanpa dependensi.
const net = require('net');
const tls = require('tls');
const { parseChallenge, digestHeader } = require('./nvrhttp');

function once(u, auth, timeoutMs) {
  return new Promise((resolve, reject) => {
    const secure = u.protocol === 'rtsps:';
    const port = +u.port || (secure ? 322 : 554);
    const clean = `${u.protocol}//${u.host}${u.pathname}${u.search}`; // alamat tanpa user:password
    const sock = (secure ? tls.connect({ host: u.hostname, port, rejectUnauthorized: false, servername: net.isIP(u.hostname) ? undefined : u.hostname }) : net.connect({ host: u.hostname, port }));
    let buf = Buffer.alloc(0), done = false;
    const fin = (err, val) => { if (done) return; done = true; clearTimeout(tm); sock.destroy(); err ? reject(err) : resolve(val); };
    const tm = setTimeout(() => fin(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), timeoutMs);
    sock.on('error', (e) => fin(e));
    sock.on('connect', () => {}); sock.on('secureConnect', () => {});
    const send = () => sock.write(`DESCRIBE ${clean} RTSP/1.0\r\nCSeq: 1\r\nAccept: application/sdp\r\nUser-Agent: cctv-monitor\r\n${auth ? 'Authorization: ' + auth + '\r\n' : ''}\r\n`);
    sock.on(secure ? 'secureConnect' : 'connect', send);
    sock.on('data', (c) => {
      buf = Buffer.concat([buf, c]); if (buf.length > 65536) return fin(new Error('Jawaban terlalu besar'));
      const i = buf.indexOf('\r\n\r\n'); if (i < 0) return;
      const head = buf.slice(0, i).toString('utf8'), lines = head.split('\r\n');
      const m = /^RTSP\/1\.\d (\d{3})/.exec(lines[0]); if (!m) return fin(new Error('Bukan jawaban RTSP'));
      const headers = {}; lines.slice(1).forEach((l) => { const k = l.indexOf(':'); if (k > 0) { const n = l.slice(0, k).toLowerCase(); (headers[n] = headers[n] || []).push(l.slice(k + 1).trim()); } });
      const len = +((headers['content-length'] || [])[0] || 0);
      if (buf.length < i + 4 + len) return;
      fin(null, { status: +m[1], headers, body: buf.slice(i + 4, i + 4 + len).toString('utf8'), clean });
    });
  });
}

// u: URL tanpa user:password; hasil: { ok, status, msg, video, audio }
async function probe(u, user, pass, timeoutMs = 6000) {
  let r = await once(u, null, timeoutMs);
  if (r.status === 401 && user) {
    const hs = r.headers['www-authenticate'] || [];
    const dig = hs.find((h) => /^digest/i.test(h));
    if (dig) r = await once(u, digestHeader('DESCRIBE', r.clean, parseChallenge(dig), user, pass || ''), timeoutMs);
    else if (hs.some((h) => /^basic/i.test(h))) r = await once(u, 'Basic ' + Buffer.from(`${user}:${pass || ''}`).toString('base64'), timeoutMs);
  }
  if (r.status === 401) return { ok: false, status: 401, msg: user ? 'Login ditolak kamera: username/password salah.' : 'Kamera meminta login: isi username dan password.' };
  if (r.status === 404) return { ok: false, status: 404, msg: 'Kamera menjawab, tetapi alamat stream (path) tidak ditemukan. Periksa bagian setelah alamat IP.' };
  if (r.status !== 200) return { ok: false, status: r.status, msg: 'Kamera menjawab kode RTSP ' + r.status + '.' };
  const sdp = r.body; const codec = (kind) => { const m = new RegExp('m=' + kind + '[\\s\\S]*?a=rtpmap:\\d+ ([A-Za-z0-9.\\-]+)/', 'i').exec(sdp); return m ? m[1].toUpperCase() : ''; };
  return { ok: true, status: 200, msg: 'Tersambung.', video: codec('video'), audio: codec('audio') };
}
module.exports = { probe };
