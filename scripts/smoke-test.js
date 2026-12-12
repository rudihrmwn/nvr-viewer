'use strict';
// Uji asap: salin aplikasi ke folder sementara, jalankan, cek halaman login & proteksi API. Tanpa dependensi.
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const { spawn } = require('child_process');
const src = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cctv-ci-'));
fs.cpSync(src, tmp, { recursive: true, filter: (p) => !/[\\/](data|\.git|node_modules)([\\/]|$)/.test(p) });
const port = 20000 + Math.floor(Math.random() * 20000);
const child = spawn(process.execPath, ['server.js'], { cwd: tmp, env: Object.assign({}, process.env, { PORT: String(port) }), stdio: 'pipe' });
let out = ''; child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (out += d));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const req = (method, p, body, cookie) => new Promise((res, rej) => {
  const data = body ? JSON.stringify(body) : null;
  const h = { Origin: `http://127.0.0.1:${port}`, Host: `127.0.0.1:${port}` };
  if (data) { h['Content-Type'] = 'application/json'; h['Content-Length'] = Buffer.byteLength(data); }
  if (cookie) h.Cookie = cookie;
  const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: h, timeout: 4000 }, (x) => { x.resume(); x.on('end', () => res({ s: x.statusCode, c: (x.headers['set-cookie'] || []).map((v) => v.split(';')[0]).join('; ') })); });
  r.on('error', rej); r.on('timeout', () => r.destroy(new Error('timeout'))); r.end(data);
});
let fail = 0;
const check = (name, good, got) => { console.log((good ? 'OK    ' : 'GAGAL ') + name + ' -> ' + got); if (!good) fail = 1; };
(async () => {
  let ok = false, err;
  for (let i = 0; i < 30 && !ok; i++) { try { await req('GET', '/setup'); ok = true; } catch (e) { err = e; await wait(300); } }
  if (!ok) { console.error('Server tidak naik:', err && err.message); fail = 1; }
  else {
    let r = await req('GET', '/app/api/cameras'); check('API terkunci sebelum setup', r.s === 503 || r.s === 401, r.s);
    r = await req('POST', '/app/api/setup', { username: 'ci_admin', password: 'CiPassw0rd!x' }); check('buat admin pertama', r.s === 200, r.s);
    r = await req('GET', '/app/api/cameras'); check('API tanpa login ditolak', r.s === 401, r.s);
    r = await req('POST', '/app/api/login', { username: 'ci_admin', password: 'salah-salah' }); check('login password salah ditolak', r.s === 401 || r.s === 429, r.s);
    r = await req('POST', '/app/api/login', { username: 'ci_admin', password: 'CiPassw0rd!x' }); check('login benar', r.s === 200 && !!r.c, r.s);
    const ck = r.c;
    for (const p of ['/app/api/cameras', '/app/api/monitor/health', '/app/api/network', '/app/api/playback/nvrs', '/app/api/views', '/app/api/nvrlog', '/app/api/nvrlog/settings', '/app/api/evidence', '/app/api/evidence/custody', '/app/api/config', '/app/api/users']) { r = await req('GET', p, null, ck); check('GET ' + p + ' (login)', r.s === 200, r.s); }
    for (const p of ['/', '/settings', '/monitor', '/report', '/network', '/playback', '/evidence', '/handover', '/nvrlog', '/watch']) { r = await req('GET', p, null, ck); check('halaman ' + p, r.s === 200, r.s); }
  }
  if (fail) console.error('--- log server ---\n' + out);
  child.kill(); await wait(200); fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(fail);
})();
