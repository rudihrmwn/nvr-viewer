'use strict';
/*
 * CCTV Monitor - server aman (tanpa dependensi, hanya butuh Node.js 18+)
 *  - Login (peran: admin / viewer), sesi cookie HttpOnly, pembatasan percobaan login
 *  - go2rtc dijalankan oleh server ini dan hanya mendengarkan di 127.0.0.1
 *  - Semua video diteruskan (proxy) hanya untuk pengguna yang sudah login
 *  - Halaman pengaturan (admin): NVR, nama kamera, pengguna, log
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { probe: rtspProbe } = require('./rtspprobe');

const ROOT = __dirname;
const DATA = path.join(ROOT, 'data');
const PUB = path.join(ROOT, 'public');
fs.mkdirSync(DATA, { recursive: true });

const FILES = {
  users: path.join(DATA, 'users.json'),
  settings: path.join(DATA, 'settings.json'),
  views: path.join(DATA, 'views.json'),
  go2rtc: path.join(DATA, 'go2rtc.json'),
  cert: path.join(DATA, 'cert.pem'),
  key: path.join(DATA, 'key.pem'),
};
const G_PORT = 1984; // port internal go2rtc (hanya 127.0.0.1)

const DEFAULTS = {
  server: { host: '0.0.0.0', port: 8080 },
};
const NVR_DEFAULT = { name: 'NVR 1', brand: 'dahua', host: '192.168.1.100', port: 554, httpPort: 80, user: 'admin', pass: '', channels: 4, names: {}, monitor: true, recMode: 'continuous', skip: '', zero: true, zeroCh: '' };

// ---------- util file ----------
function readJSON(f, fallback) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; }
}
function writeJSON(f, obj) {
  const tmp = f + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, f);
}

let settings = Object.assign({}, DEFAULTS, readJSON(FILES.settings, {}));
settings.server = Object.assign({}, DEFAULTS.server, settings.server);
if (!Array.isArray(settings.nvrs) || !settings.nvrs.length) {
  // migrasi dari format lama (satu NVR: settings.nvr + settings.names) atau pengaturan awal
  settings.nvrs = [Object.assign({}, NVR_DEFAULT, settings.nvr || {}, { id: 1, name: 'NVR 1', names: settings.names || {} })];
}
delete settings.nvr; delete settings.names;
settings.monitor = Object.assign({ intervalMin: 15 }, settings.monitor);
settings.switches = Array.isArray(settings.switches) ? settings.switches : [];
settings.cams = Array.isArray(settings.cams) ? settings.cams : []; // kamera langsung (RTSP), bukan dari NVR
settings.nvrlog = Object.assign({ enabled: true, alertCats: ['akun', 'alarm', 'penyimpanan', 'konfigurasi'], retainDays: 60, chZero: false }, settings.nvrlog);
settings.playback = Object.assign({ viewers: false, capGB: 20 }, settings.playback); // viewers: pengguna biasa boleh memutar rekaman (unduh bukti tetap khusus admin)
settings.telegram = Object.assign({ enabled: false, token: '', chatId: '', confirm: 2, repeatMin: 0, notifyRecover: true, baseUrl: '', mute: { sources: [], types: [] } }, settings.telegram);
if (process.env.PORT) settings.server.port = +process.env.PORT;
let users = readJSON(FILES.users, {});

// ---------- log ----------
const logs = [];
function log(s) {
  String(s).split(/\r?\n/).forEach((l) => {
    l = l.replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (!l) return;
    l = l.replace(/\/\/[^\/\s:@]+:[^\/\s@]*@/g, '//***:***@'); // sembunyikan user:password
    logs.push(/^\d\d:\d\d:\d\d/.test(l) ? l : new Date().toLocaleTimeString('id-ID') + ' ' + l);
    if (logs.length > 300) logs.shift();
  });
}

// ---------- pemantauan NVR ----------
const { createMonitor } = require('./monitor');
const { createNetwork } = require('./network');
const { createAlerts, tgCall, ALERT_TYPES, KIND_TYPES } = require('./alerts');
const { createCamWatch } = require('./camwatch');
const { createPlayback } = require('./playback');
const { createNvrLog, CATS: LOG_CATS, DEFAULT_ALERT_CATS } = require('./nvrlog');
let alerts = null;
const runAlerts = () => { if (alerts) alerts.evaluate().catch((e) => log('[alert] ' + e.message)); };
const monitor = createMonitor({ dataDir: DATA, getSettings: () => settings, log, onCycle: runAlerts });
const network = createNetwork({ dataDir: DATA, getSettings: () => settings, log, onCycle: runAlerts,
  getNvrLatest: (id) => { const h = monitor.health().find((x) => x.id === id); return h ? h.latest : null; } });
const camwatch = createCamWatch({ dataDir: DATA, getSettings: () => settings, log, onCycle: runAlerts });
const playback = createPlayback({ dataDir: DATA, getSettings: () => settings, log, g2Port: 1984,
  getNvr: (id) => settings.nvrs.find((x) => x.id === id),
  getMeta: (id) => { const h = monitor.health().find((x) => x.id === id); const l = h && h.latest; return l ? { deviceType: l.deviceType, serial: l.serial, offsetSec: l.offsetSec } : {}; } });
alerts = createAlerts({ dataDir: DATA, getSettings: () => settings, monitor, network, camwatch, log });
const nvrlog = createNvrLog({ dataDir: DATA, getSettings: () => settings, log,
  notify: async (text) => { const t = settings.telegram || {}; if (!t.enabled || !t.token || !t.chatId) return; await tgCall(t.token, 'sendMessage', { chat_id: t.chatId, text, parse_mode: 'HTML', disable_web_page_preview: true }); } });

// ---------- konfigurasi go2rtc ----------
const streamName = (nvr, n, hd) => `n${nvr.id}_cam${n}${hd ? '_hd' : ''}`;
const zeroName = (nvr, hd) => `n${nvr.id}_zero${hd ? '_hd' : ''}`;
// Zero channel (channel 0: gambar gabungan semua kamera dari NVR). Hanya Dahua; aktif kecuali dimatikan di Pengaturan.
const hasZero = (nvr) => nvr.brand !== 'hikvision' && nvr.zero !== false;
// Nomor channel Zero channel: isian manual, atau otomatis = jumlah channel + 1 (mis. NVR 64 channel -> 65)
const zeroChannel = (nvr) => (Number.isInteger(nvr.zeroCh) ? nvr.zeroCh : nvr.channels + 1);
function rtspUrl(nvr, n, hd) {
  const { brand, host, port, user, pass } = nvr;
  const cred = user ? `${encodeURIComponent(user)}:${encodeURIComponent(pass || '')}@` : '';
  const base = `rtsp://${cred}${host}:${port}`;
  if (brand === 'hikvision') return `${base}/Streaming/Channels/${n * 100 + (hd ? 1 : 2)}`;
  return `${base}/cam/realmonitor?channel=${n}&subtype=${hd ? 0 : 1}`;
}
// ---------- kamera langsung (RTSP) ----------
const camStream = (c, hd) => `d${c.id}${hd ? '_hd' : ''}`;
function camUrl(raw, c) {
  const u = new URL(raw);
  if (c.user) { u.username = c.user; u.password = c.pass || ''; } // URL setter meng-encode karakter khusus
  return u.toString();
}
function writeGo2rtcConfig() {
  const streams = {};
  for (const c of settings.cams) {
    if (c.enabled === false) continue;
    if (c.urlSub) { streams[camStream(c, false)] = camUrl(c.urlSub, c); streams[camStream(c, true)] = camUrl(c.url, c); }
    else streams[camStream(c, false)] = camUrl(c.url, c); // tanpa sub-stream: satu stream dipakai untuk grid dan perbesar
  }
  for (const nvr of settings.nvrs)
    {
      for (let n = 1; n <= nvr.channels; n++) {
        streams[streamName(nvr, n, false)] = rtspUrl(nvr, n, false);
        streams[streamName(nvr, n, true)] = rtspUrl(nvr, n, true);
      }
      if (hasZero(nvr)) { streams[zeroName(nvr, false)] = rtspUrl(nvr, zeroChannel(nvr), false); streams[zeroName(nvr, true)] = rtspUrl(nvr, zeroChannel(nvr), true); }
    }
  writeJSON(FILES.go2rtc, {
    api: { listen: `127.0.0.1:${G_PORT}` },
    rtsp: { listen: '127.0.0.1:8554' },
    webrtc: { listen: ':8555' },
    streams,
  });
  try { fs.chmodSync(FILES.go2rtc, 0o600); } catch {}
}

// ---------- proses go2rtc ----------
let proc = null, expectStop = false, restartTimer = null;
const bin = path.join(ROOT, process.platform === 'win32' ? 'go2rtc.exe' : 'go2rtc');
function startGo2rtc() {
  if (!fs.existsSync(bin)) { log('[app] go2rtc tidak ditemukan di ' + bin + ' - letakkan go2rtc di folder ini.'); return; }
  writeGo2rtcConfig();
  proc = spawn(bin, ['-config', FILES.go2rtc], { cwd: ROOT, windowsHide: true });
  log('[app] go2rtc dijalankan');
  proc.stdout.on('data', log);
  proc.stderr.on('data', log);
  proc.on('error', (e) => log('[app] gagal menjalankan go2rtc: ' + e.message));
  proc.on('exit', (code) => {
    proc = null;
    if (expectStop) return;
    log(`[app] go2rtc berhenti (kode ${code}), mulai ulang dalam 3 detik`);
    restartTimer = setTimeout(startGo2rtc, 3000);
  });
}
function stopGo2rtc() {
  return new Promise((resolve) => {
    clearTimeout(restartTimer);
    if (!proc) return resolve();
    const p = proc;
    expectStop = true;
    p.once('exit', () => { expectStop = false; resolve(); });
    p.kill();
    setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, 3000);
  });
}
async function restartGo2rtc() { await stopGo2rtc(); startGo2rtc(); }
process.on('exit', () => { try { proc && proc.kill(); } catch {} });
['SIGINT', 'SIGTERM'].forEach((s) => process.on(s, () => process.exit(0)));

// ---------- password & sesi ----------
function hashPw(pw, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  return { salt, hash: crypto.scryptSync(pw, salt, 64).toString('hex') };
}
function checkPw(pw, u) {
  const h = crypto.scryptSync(pw, u.salt, 64);
  const b = Buffer.from(u.hash, 'hex');
  return h.length === b.length && crypto.timingSafeEqual(h, b);
}
const DUMMY = hashPw('dummy-password');
const sessions = new Map();           // token -> { user, exp }
const SESSION_MS = 12 * 3600 * 1000;  // kedaluwarsa jika tidak aktif 12 jam
const useTLS = fs.existsSync(FILES.cert) && fs.existsSync(FILES.key);

function parseCookies(h) {
  const o = {};
  (h || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) o[p.slice(0, i).trim()] = p.slice(i + 1).trim();
  });
  return o;
}
function getSession(req) {
  const t = parseCookies(req.headers.cookie).sid;
  const s = t && sessions.get(t);
  if (!s) return null;
  if (s.exp < Date.now() || !users[s.user]) { sessions.delete(t); return null; }
  s.exp = Date.now() + SESSION_MS;
  return { token: t, user: s.user, role: users[s.user].role };
}
function sidCookie(v, maxAge) {
  return `sid=${v}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${useTLS ? '; Secure' : ''}`;
}
setInterval(() => { const n = Date.now(); for (const [k, s] of sessions) if (s.exp < n) sessions.delete(k); }, 600000).unref();

// pembatasan percobaan login: 5 kali gagal -> dikunci 5 menit per alamat IP
const fails = new Map();
function locked(ip) { const f = fails.get(ip); return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 1000) : 0; }
function failed(ip) {
  const f = fails.get(ip) || { n: 0, until: 0 };
  if (f.until && f.until <= Date.now()) { f.n = 0; f.until = 0; }
  f.n++;
  if (f.n >= 5) { f.until = Date.now() + 300000; f.n = 0; }
  fails.set(ip, f);
}

// ---------- helper HTTP ----------
function secHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
}
function sendJSON(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function sendFile(res, name, type) {
  fs.readFile(path.join(PUB, name), (e, b) => {
    if (e) return sendJSON(res, 404, { error: 'tidak ditemukan' });
    res.writeHead(200, { 'Content-Type': type || 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(b);
  });
}
function redirect(res, to) { res.writeHead(302, { Location: to, 'Cache-Control': 'no-store' }); res.end(); }
function readBody(req, max = 65536) {
  return new Promise((ok, bad) => {
    let n = 0; const chunks = [];
    req.on('data', (c) => { n += c.length; if (n > max) { req.destroy(); bad(new Error('Data terlalu besar')); } else chunks.push(c); });
    req.on('end', () => { try { ok(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch { bad(new Error('JSON tidak valid')); } });
    req.on('error', bad);
  });
}
function sameOrigin(req) {
  const o = req.headers.origin;
  if (!o) return true;
  try { return new URL(o).host === req.headers.host; } catch { return false; }
}
const isLoopback = (a) => a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
const clientIp = (req) => req.socket.remoteAddress || '?';

// hanya jalur go2rtc ini yang boleh diteruskan ke pengguna yang login
const PROXY_OK = /^\/(stream\.html|video-stream\.js|video-rtc\.js|api\/ws)$/;

function proxyHttp(req, res) {
  const headers = Object.assign({}, req.headers);
  delete headers.cookie; // jangan teruskan cookie sesi ke go2rtc
  const up = http.request({ host: '127.0.0.1', port: G_PORT, path: req.url, method: req.method, headers }, (r) => {
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  up.on('error', () => { if (!res.headersSent) sendJSON(res, 502, { error: 'go2rtc tidak berjalan' }); else res.destroy(); });
  res.on('close', () => up.destroy());
  req.pipe(up);
}

// ---------- validasi ----------
const reUser = /^[A-Za-z0-9_.-]{3,32}$/;
function cleanNvr(b, old) {
  if (!b || typeof b !== 'object') return { error: 'Data NVR tidak valid' };
  const n = {};
  n.name = typeof b.name === 'string' && b.name.trim() && b.name.trim().length <= 40 ? b.name.trim() : null;
  n.brand = ['dahua', 'hikvision'].includes(b.brand) ? b.brand : null;
  n.host = typeof b.host === 'string' && /^[A-Za-z0-9.\-]{1,253}$/.test(b.host.trim()) ? b.host.trim() : null;
  n.port = Number.isInteger(+b.port) && +b.port >= 1 && +b.port <= 65535 ? +b.port : null;
  n.user = typeof b.user === 'string' && b.user.length <= 64 ? b.user : null;
  n.httpPort = b.httpPort === undefined || b.httpPort === '' ? 80 : (Number.isInteger(+b.httpPort) && +b.httpPort >= 1 && +b.httpPort <= 65535 ? +b.httpPort : null);
  n.channels = Number.isInteger(+b.channels) && +b.channels >= 1 && +b.channels <= 64 ? +b.channels : null;
  n.monitor = b.monitor !== false;
  n.zero = b.zero !== false && b.brand !== 'hikvision';
  n.zeroCh = b.zeroCh === undefined || b.zeroCh === null || b.zeroCh === '' ? '' : (Number.isInteger(+b.zeroCh) && +b.zeroCh >= 0 && +b.zeroCh <= 512 ? +b.zeroCh : null);
  n.recMode = b.recMode === 'motion' ? 'motion' : 'continuous';
  n.skip = b.skip === undefined || b.skip === null ? '' : (typeof b.skip === 'string' && /^[0-9,\-\s]{0,100}$/.test(b.skip) ? b.skip.trim() : null);
  const label = n.name || (typeof b.name === 'string' && b.name.trim()) || 'tanpa nama';
  for (const [k, v] of Object.entries(n)) if (v === null) return { error: `Isian "${k}" pada NVR "${label}" tidak valid` };
  if (b.pass !== undefined && (typeof b.pass !== 'string' || b.pass.length > 128)) return { error: `Password NVR "${label}" tidak valid` };
  n.pass = b.pass ? b.pass : (old ? old.pass : ''); // kosong = tetap pakai yang lama
  n.names = {};
  for (let i = 1; i <= n.channels; i++) {
    const v = b.names && b.names[i];
    if (typeof v === 'string' && v.trim()) n.names[i] = v.trim().slice(0, 40);
  }
  return { nvr: n };
}
function cleanConfig(b) {
  if (!Array.isArray(b.nvrs) || b.nvrs.length < 1 || b.nvrs.length > 16) return { error: 'Jumlah NVR harus 1 sampai 16' };
  const byId = new Map(settings.nvrs.map((x) => [x.id, x]));
  let nextId = Math.max(0, ...settings.nvrs.map((x) => x.id)) + 1;
  const used = new Set(), names = new Set(), out = [];
  for (const item of b.nvrs) {
    const old = item && Number.isInteger(item.id) ? byId.get(item.id) : null;
    const r = cleanNvr(item, old);
    if (r.error) return r;
    if (names.has(r.nvr.name.toLowerCase())) return { error: `Nama NVR "${r.nvr.name}" dipakai dua kali` };
    names.add(r.nvr.name.toLowerCase());
    r.nvr.id = old && !used.has(old.id) ? old.id : nextId++;
    used.add(r.nvr.id);
    out.push(r.nvr);
  }
  const iv = b.monitor && b.monitor.intervalMin !== undefined ? +b.monitor.intervalMin : settings.monitor.intervalMin;
  if (![5, 10, 15, 20, 30, 60].includes(iv)) return { error: 'Interval pengecekan harus 5, 10, 15, 20, 30, atau 60 menit' };
  return { nvrs: out, monitor: { intervalMin: iv } };
}

// alamat RTSP: hanya rtsp:// atau rtsps://, tanpa '#' (opsi go2rtc) dan tanpa karakter kontrol/spasi
function parseRtsp(v, label) {
  if (typeof v !== 'string') return { error: `${label} tidak valid` };
  const t = v.trim();
  if (!/^rtsps?:\/\/[^\s#]+$/i.test(t) || t.length > 400) return { error: `${label}: harus diawali rtsp:// atau rtsps://, tanpa spasi atau tanda #` };
  let u; try { u = new URL(t); } catch { return { error: `${label}: alamat tidak valid` }; }
  if (!/^[A-Za-z0-9.\-]{1,253}$/.test(u.hostname)) return { error: `${label}: nama host tidak valid` };
  if (u.port && !(+u.port >= 1 && +u.port <= 65535)) return { error: `${label}: port tidak valid` };
  return { u };
}
function cleanCams(b) {
  if (!b || !Array.isArray(b.cams) || b.cams.length > 64) return { error: 'Jumlah kamera langsung maksimal 64' };
  const byId = new Map(settings.cams.map((x) => [x.id, x]));
  let nextId = Math.max(0, ...settings.cams.map((x) => x.id)) + 1;
  const names = new Set(), used = new Set(), out = [];
  for (const it of b.cams) {
    if (!it || typeof it !== 'object') return { error: 'Data kamera tidak valid' };
    const old = Number.isInteger(it.id) ? byId.get(it.id) : null;
    const name = typeof it.name === 'string' ? it.name.trim() : '';
    if (!name || name.length > 40) return { error: 'Nama kamera wajib diisi (maksimal 40 karakter)' };
    if (names.has(name.toLowerCase())) return { error: `Nama kamera "${name}" dipakai dua kali` };
    names.add(name.toLowerCase());
    const m = parseRtsp(it.url, `Alamat RTSP "${name}"`); if (m.error) return m;
    let sub = null;
    if (typeof it.urlSub === 'string' && it.urlSub.trim()) { sub = parseRtsp(it.urlSub, `Alamat sub-stream "${name}"`); if (sub.error) return sub; }
    // user:password boleh ditempel di alamat; dipindah ke isian terpisah dan tidak ikut disimpan di alamat
    let user = typeof it.user === 'string' ? it.user : '', pass = typeof it.pass === 'string' ? it.pass : '';
    if (!user && m.u.username) { user = decodeURIComponent(m.u.username); pass = pass || decodeURIComponent(m.u.password); }
    if (user.length > 64 || pass.length > 128) return { error: `Username/password "${name}" terlalu panjang` };
    if (!pass && old && old.user === user) pass = old.pass || ''; // kosong = tetap pakai yang lama
    const strip = (u) => { const c = new URL(u.toString()); c.username = ''; c.password = ''; return c.toString(); };
    const id = old && !used.has(old.id) ? old.id : nextId++; used.add(id);
    out.push({ id, name, url: strip(m.u), urlSub: sub ? strip(sub.u) : '', user, pass, enabled: it.enabled !== false, watch: it.watch !== false });
  }
  return { cams: out };
}

// ---------- view tersimpan (layout kustom: kotak berukuran bebas di grid kolom x baris) ----------
let viewStore = readJSON(FILES.views, { views: [] }); if (!Array.isArray(viewStore.views)) viewStore = { views: [] };
const saveViews = () => { writeJSON(FILES.views, viewStore); try { fs.chmodSync(FILES.views, 0o600); } catch {} };
const reCam = /^[A-Za-z0-9_]{1,40}$/;
function cleanView(b, user, admin) {
  if (!b || typeof b !== 'object') return { error: 'Data tidak valid' };
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (!name || name.length > 40) return { error: 'Nama view wajib diisi (maksimal 40 karakter)' };
  const cols = b.cols, rows = b.rows;
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || cols > 12 || rows < 1 || rows > 12) return { error: 'Kolom dan baris harus 1 sampai 12' };
  if (!Array.isArray(b.cells) || b.cells.length > 64) return { error: 'Jumlah kotak maksimal 64' };
  const taken = new Set(), cells = [];
  for (const c of b.cells) {
    if (!c || ![c.x, c.y, c.w, c.h].every(Number.isInteger) || c.x < 0 || c.y < 0 || c.w < 1 || c.h < 1 || c.x + c.w > cols || c.y + c.h > rows) return { error: 'Ada kotak yang keluar dari grid' };
    if (c.cam !== null && c.cam !== undefined && !(typeof c.cam === 'string' && reCam.test(c.cam))) return { error: 'Kode kamera tidak valid' };
    for (let i = c.x; i < c.x + c.w; i++) for (let j = c.y; j < c.y + c.h; j++) { const k = j * 16 + i; if (taken.has(k)) return { error: 'Ada kotak yang saling menumpuk' }; taken.add(k); }
    cells.push({ x: c.x, y: c.y, w: c.w, h: c.h, cam: c.cam || null });
  }
  return { view: { name, cols, rows, cells, shared: admin && b.shared === true } };
}

const reToken = /^\d{5,15}:[A-Za-z0-9_-]{30,60}$/, reChat = /^(-?\d{3,20}|@[A-Za-z0-9_]{5,32})$/;
function cleanNetwork(b) {
  if (!b || !Array.isArray(b.switches) || b.switches.length > 16) return { error: 'Jumlah switch maksimal 16' };
  const byId = new Map(settings.switches.map((x) => [x.id, x]));
  let nextId = Math.max(0, ...settings.switches.map((x) => x.id)) + 1;
  const names = new Set(), used = new Set(), out = [];
  for (const it of b.switches) {
    const old = it && Number.isInteger(it.id) ? byId.get(it.id) : null;
    const name = typeof it.name === 'string' && it.name.trim() && it.name.trim().length <= 40 ? it.name.trim() : null;
    if (!name) return { error: 'Nama switch wajib diisi (maks. 40 karakter)' };
    if (names.has(name.toLowerCase())) return { error: `Nama switch "${name}" dipakai dua kali` };
    names.add(name.toLowerCase());
    const host = typeof it.host === 'string' && /^[A-Za-z0-9.\-]{1,253}$/.test(it.host.trim()) ? it.host.trim() : null;
    const port = it.port === undefined || it.port === '' ? 161 : (Number.isInteger(+it.port) && +it.port >= 1 && +it.port <= 65535 ? +it.port : null);
    const poeOffset = it.poeOffset === undefined || it.poeOffset === '' ? 0 : (Number.isInteger(+it.poeOffset) && +it.poeOffset >= 0 && +it.poeOffset <= 48 ? +it.poeOffset : null);
    if (!host || port === null || poeOffset === null) return { error: `Alamat, port, atau geseran PoE switch "${name}" tidak valid` };
    if (it.community !== undefined && (typeof it.community !== 'string' || it.community.length > 64)) return { error: `Community switch "${name}" tidak valid` };
    const community = it.community ? it.community : (old ? old.community : '');
    if (!community) return { error: `Community SNMP switch "${name}" belum diisi` };
    const ports = {}; const pe = it.ports && typeof it.ports === 'object' ? Object.entries(it.ports) : [];
    if (pe.length > 256) return { error: 'Terlalu banyak port dipetakan' };
    for (const [idx, m] of pe) {
      if (!/^\d{1,6}$/.test(idx) || !m || typeof m !== 'object') return { error: `Pemetaan port pada "${name}" tidak valid` };
      const kind = ['camera', 'nvr', 'switch', 'other'].includes(m.kind) ? m.kind : null;
      const label = typeof m.label === 'string' ? m.label.trim().slice(0, 40) : '';
      const ref = String(m.ref === undefined ? '' : m.ref);
      if (!kind) continue; // port tanpa pemetaan dilewati
      if (kind === 'camera' && !/^\d{1,4}:\d{1,3}$/.test(ref)) return { error: `Port ${idx} pada "${name}": pilih kamera` };
      if ((kind === 'nvr' || kind === 'switch') && !/^\d{1,4}$/.test(ref)) return { error: `Port ${idx} pada "${name}": pilih tujuan` };
      ports[idx] = { kind, ref: kind === 'other' ? '' : ref, label };
    }
    const id = old && !used.has(old.id) ? old.id : nextId++; used.add(id);
    out.push({ id, name, host, port, community, version: it.version === '1' ? '1' : '2c', poeOffset, monitor: it.monitor !== false, ports });
  }
  const t = b.telegram || {}, old = settings.telegram;
  const token = t.token ? String(t.token).trim() : old.token;
  const chatId = t.chatId === undefined ? old.chatId : String(t.chatId).trim();
  const enabled = !!t.enabled;
  if (token && !reToken.test(token)) return { error: 'Format token bot tidak valid (contoh 123456789:AA...)' };
  if (chatId && !reChat.test(chatId)) return { error: 'Chat ID tidak valid (angka, atau @namachannel)' };
  if (enabled && (!token || !chatId)) return { error: 'Untuk mengaktifkan Telegram, isi token bot dan Chat ID' };
  const baseUrl = t.baseUrl === undefined ? (old.baseUrl || '') : String(t.baseUrl).trim().replace(/\/+$/, '');
  if (baseUrl && !/^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(baseUrl)) return { error: 'Alamat aplikasi tidak valid (contoh: http://192.168.1.10:8080, tanpa folder di belakangnya)' };
  const confirm = [1, 2, 3].includes(+t.confirm) ? +t.confirm : 2;
  const repeatMin = [0, 60, 240, 720, 1440].includes(+t.repeatMin) ? +t.repeatMin : 0;
  const known = new Set(['cam'].concat(settings.nvrs.map((x) => 'nvr:' + x.id), out.map((x) => 'sw:' + x.id)));
  const m = t.mute || {}, mute = t.mute === undefined ? (old.mute || { sources: [], types: [] }) : {
    sources: Array.isArray(m.sources) ? [...new Set(m.sources.map(String).filter((x) => known.has(x)))] : [],
    types: Array.isArray(m.types) ? [...new Set(m.types.map(String).filter((x) => ALERT_TYPES.includes(x)))] : [],
    items: {} };
  if (t.mute !== undefined) Object.entries(m.items && typeof m.items === 'object' ? m.items : {}).forEach(([k, v]) => {
    if (!known.has(k) || !Array.isArray(v)) return; const ok = KIND_TYPES[k.split(':')[0]] || [];
    const list = [...new Set(v.map(String).filter((x) => ok.includes(x)))]; if (list.length) mute.items[k] = list;
  });
  return { switches: out, telegram: { enabled, token, chatId, confirm, repeatMin, notifyRecover: t.notifyRecover !== false, mute, baseUrl } };
}

// ---------- ambil nama kamera dari NVR (HTTP API Dahua / Hikvision) ----------
const { httpGetAuth } = require('./nvrhttp');
const cleanName = (t) => String(t).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
  .replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 40);
function parseNames(brand, body) {
  const names = {};
  if (brand === 'hikvision') {
    const re = /<(InputProxyChannel|VideoInputChannel)\b[^>]*>([\s\S]*?)<\/\1>/g; let m;
    while ((m = re.exec(body))) {
      const id = /<id>\s*(\d+)\s*<\/id>/.exec(m[2]), nm = /<name>([\s\S]*?)<\/name>/.exec(m[2]);
      if (id && nm && cleanName(nm[1])) names[+id[1]] = cleanName(nm[1]);
    }
  } else {
    const re = /^table\.ChannelTitle\[(\d+)\]\.Name=(.*)$/gm; let m;
    while ((m = re.exec(body))) if (cleanName(m[2])) names[+m[1] + 1] = cleanName(m[2]);
  }
  return names;
}
async function fetchNvrNames({ brand, host, port, user, pass }) {
  const paths = brand === 'hikvision'
    ? ['/ISAPI/ContentMgmt/InputProxy/channels', '/ISAPI/System/Video/inputs/channels']
    : ['/cgi-bin/configManager.cgi?action=getConfig&name=ChannelTitle'];
  let last = null;
  try {
    for (const pth of paths) {
      const r = await httpGetAuth(host, port, pth, user, pass);
      if (r.status === 401) return { ok: false, msg: 'Login ditolak NVR: username/password salah, atau akun tidak punya izin. Port web yang benar? (bawaan 80)' };
      if (r.status === 200) {
        const names = parseNames(brand, r.body);
        if (Object.keys(names).length) return { ok: true, names, total: Math.max(...Object.keys(names).map(Number)) };
        last = 'NVR menjawab tetapi tidak berisi nama channel.';
      } else last = `NVR menjawab HTTP ${r.status} (mungkin merek/firmware tidak mendukung perintah ini).`;
    }
    return { ok: false, msg: last || 'Tidak ada data nama dari NVR.' };
  } catch (e) {
    const m = { ECONNREFUSED: `Ditolak: tidak ada layanan web di port ${port}. Cek "Port web NVR" (bukan port RTSP).`,
      ETIMEDOUT: 'Waktu habis: NVR tidak menjawab di port web itu.', EHOSTUNREACH: 'IP NVR tidak terjangkau.', ENETUNREACH: 'IP NVR tidak terjangkau.',
      ECONNRESET: 'Koneksi diputus NVR (cek daftar IP yang diizinkan di NVR).', EALGO: e.message };
    return { ok: false, msg: m[e.code] || 'Gagal: ' + (e.code || e.message) };
  }
}

function testRtsp(host, port) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port, timeout: 4000 });
    let got = false;
    const done = (ok, msg) => { s.destroy(); resolve({ ok, msg }); };
    s.on('connect', () => s.write(`OPTIONS rtsp://${host}:${port}/ RTSP/1.0\r\nCSeq: 1\r\n\r\n`));
    s.on('data', (d) => {
      got = true;
      const line = d.toString().split('\r\n')[0];
      done(/^RTSP\/1\.0/.test(line), /^RTSP\/1\.0/.test(line) ? `NVR menjawab RTSP (${line}). Jalur jaringan dan port benar.` : `Port terbuka tetapi jawabannya bukan RTSP: ${line.slice(0, 60)}`);
    });
    s.on('timeout', () => done(false, 'Waktu habis: tidak ada jawaban. IP salah, perangkat mati, atau diblokir firewall/router.'));
    s.on('error', (e) => {
      if (e.code === 'ECONNREFUSED') done(false, 'Ditolak (refused): tidak ada layanan di port itu. Cek nomor port RTSP di NVR atau port-forward di router.');
      else if (e.code === 'ETIMEDOUT' || e.code === 'EHOSTUNREACH' || e.code === 'ENETUNREACH') done(false, 'IP tidak terjangkau dari komputer ini. Cek IP dan jaringan/VLAN.');
      else if (e.code === 'ECONNRESET') done(false, 'Koneksi diputus NVR (reset). Biasanya daftar IP yang diizinkan (Firewall/Access Control) di NVR menolak komputer ini.');
      else done(false, 'Gagal: ' + e.code);
    });
    s.on('close', () => { if (!got) resolve({ ok: false, msg: 'Port terbuka tetapi NVR langsung menutup koneksi tanpa jawaban. Biasanya daftar IP yang diizinkan di NVR (Setup > Security > Firewall) menolak komputer ini, atau RTSP tidak aktif.' }); });
  });
}

// ---------- router ----------
async function handler(req, res) {
  secHeaders(res);
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const ip = clientIp(req);
  const isApi = p.startsWith('/app/api/');

  try {
    // ----- pengaturan awal: buat admin pertama (hanya dari komputer server) -----
    if (Object.keys(users).length === 0) {
      if (p === '/app/style.css') return sendFile(res, 'style.css', 'text/css; charset=utf-8');
      if (p === '/setup' && req.method === 'GET') return sendFile(res, isLoopback(ip) ? 'setup.html' : 'setup-remote.html');
      if (p === '/app/api/setup' && req.method === 'POST') {
        if (!isLoopback(ip) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'Hanya dari komputer server' });
        const b = await readBody(req);
        if (!reUser.test(b.username || '') || typeof b.password !== 'string' || b.password.length < 8 || b.password.length > 128)
          return sendJSON(res, 400, { error: 'Username 3-32 karakter (huruf/angka/._-) dan password minimal 8 karakter' });
        users[b.username] = Object.assign({ role: 'admin' }, hashPw(b.password));
        writeJSON(FILES.users, users);
        try { fs.chmodSync(FILES.users, 0o600); } catch {}
        log('[app] admin pertama dibuat: ' + b.username);
        return sendJSON(res, 200, { ok: true });
      }
      return isApi ? sendJSON(res, 503, { error: 'Belum diatur' }) : redirect(res, '/setup');
    }

    // ----- halaman publik: login -----
    if (p === '/app/style.css') return sendFile(res, 'style.css', 'text/css; charset=utf-8');
    if (p === '/login' && req.method === 'GET') return sendFile(res, 'login.html');
    if (p === '/app/api/login' && req.method === 'POST') {
      if (!sameOrigin(req)) return sendJSON(res, 403, { error: 'Asal permintaan tidak valid' });
      const wait = locked(ip);
      if (wait) return sendJSON(res, 429, { error: `Terlalu banyak percobaan. Coba lagi dalam ${wait} detik.` });
      const b = await readBody(req);
      const u = typeof b.username === 'string' ? users[b.username] : null;
      const ok = checkPw(String(b.password || ''), u || DUMMY) && !!u; // waktu sama walau user tidak ada
      if (!ok) {
        failed(ip);
        log(`[app] login gagal untuk "${String(b.username).slice(0, 32)}" dari ${ip}`);
        await new Promise((r) => setTimeout(r, 600));
        return sendJSON(res, 401, { error: 'Username atau password salah' });
      }
      fails.delete(ip);
      const token = crypto.randomBytes(32).toString('hex');
      sessions.set(token, { user: b.username, exp: Date.now() + SESSION_MS });
      log(`[app] login: ${b.username} dari ${ip}`);
      res.setHeader('Set-Cookie', sidCookie(token, SESSION_MS / 1000));
      return sendJSON(res, 200, { ok: true });
    }

    // ----- semua yang lain wajib login -----
    const s = getSession(req);
    if (!s) {
      if (isApi || p.startsWith('/api/')) return sendJSON(res, 401, { error: 'Belum login' });
      return redirect(res, '/login' + (req.method === 'GET' && p !== '/' ? '?next=' + encodeURIComponent(p + url.search) : ''));
    }
    const admin = s.role === 'admin';
    const post = req.method === 'POST';
    if (post && !sameOrigin(req)) return sendJSON(res, 403, { error: 'Asal permintaan tidak valid' });

    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return sendFile(res, 'viewer.html');
    if (req.method === 'GET' && p === '/cam.html') return sendFile(res, 'cam.html');
    if (req.method === 'GET' && p === '/monitor') return sendFile(res, 'monitor.html');
    if (req.method === 'GET' && p === '/report') return sendFile(res, 'report.html');
    if (req.method === 'GET' && p === '/handover') return sendFile(res, 'handover.html');
    if (req.method === 'GET' && p === '/network') return sendFile(res, 'network.html');
    if (req.method === 'GET' && p === '/watch') return admin || settings.playback.viewers ? sendFile(res, 'watch.html') : redirect(res, '/');
    if (req.method === 'GET' && p === '/playback') return admin || settings.playback.viewers ? sendFile(res, 'playback.html') : redirect(res, '/');
    if (req.method === 'GET' && p === '/nvrlog') return admin ? sendFile(res, 'nvrlog.html') : redirect(res, '/');
    if (req.method === 'GET' && p === '/evidence') return admin ? sendFile(res, 'evidence.html') : redirect(res, '/');
    if (req.method === 'GET' && p === '/settings') return admin ? sendFile(res, 'settings.html') : redirect(res, '/');

    if (isApi) {
      if (p === '/app/api/me') return sendJSON(res, 200, { user: s.user, role: s.role });
      if (p === '/app/api/logout' && post) {
        sessions.delete(s.token);
        res.setHeader('Set-Cookie', sidCookie('', 0));
        return sendJSON(res, 200, { ok: true });
      }
      if (p === '/app/api/cameras') {
        const direct = settings.cams.filter((c) => c.enabled !== false);
        return sendJSON(res, 200, {
          nvrs: settings.nvrs.map((v) => ({
            id: v.id, name: v.name,
            zero: hasZero(v) ? { id: zeroName(v, false), hd: zeroName(v, true), name: 'Zero channel', channel: zeroChannel(v) } : null,
            cameras: Array.from({ length: v.channels }, (_, i) => ({ id: streamName(v, i + 1, false), hd: streamName(v, i + 1, true), name: v.names[i + 1] || `Kamera ${i + 1}` })),
          })).concat(direct.length ? [{ id: 'cams', name: 'Kamera langsung', zero: null,
            cameras: direct.map((c) => ({ id: camStream(c, false), hd: c.urlSub ? camStream(c, true) : camStream(c, false), name: c.name })) }] : []),
        });
      }
      if (p === '/app/api/cams/status') return sendJSON(res, 200, { cams: camwatch.view(), events: camwatch.events(30), interval: settings.monitor.intervalMin, now: Date.now() });
      // ----- playback & bukti rekaman -----
      const canPlay = admin || settings.playback.viewers;
      const nvrOf = (v) => settings.nvrs.find((x) => x.id === +v);
      if (p === '/app/api/playback/nvrs') {
        if (!canPlay) return sendJSON(res, 403, { error: 'Pemutaran rekaman tidak diizinkan untuk akun ini' });
        return sendJSON(res, 200, { admin, ffmpeg: await playback.hasFfmpeg(), nvrs: settings.nvrs.map((v) => ({ id: v.id, name: v.name, brand: v.brand, channels: Array.from({ length: v.channels }, (_, i) => ({ ch: i + 1, name: v.names[i + 1] || `Kamera ${i + 1}` })) })) });
      }
      if (p === '/app/api/playback/files') {
        if (!canPlay) return sendJSON(res, 403, { error: 'Tidak diizinkan' });
        const nvr = nvrOf(url.searchParams.get('nvr')), ch = +url.searchParams.get('ch');
        if (!nvr || !Number.isInteger(ch) || ch < 1 || ch > nvr.channels) return sendJSON(res, 400, { error: 'NVR atau channel tidak valid' });
        if (nvr.brand === 'hikvision') return sendJSON(res, 400, { error: 'Playback baru mendukung NVR Dahua' });
        try { return sendJSON(res, 200, { files: await playback.listDay(nvr, ch, url.searchParams.get('date') || '') }); }
        catch (e) { return sendJSON(res, 200, { files: [], error: e.message }); }
      }
      if (p === '/app/api/playback/start' && post) {
        if (!canPlay) return sendJSON(res, 403, { error: 'Tidak diizinkan' });
        const b = await readBody(req), nvr = nvrOf(b.nvr), ch = +b.ch;
        if (!nvr || !Number.isInteger(ch) || ch < 1 || ch > nvr.channels) return sendJSON(res, 400, { error: 'NVR atau channel tidak valid' });
        try { const r = await playback.startPlay(nvr, ch, String(b.start || ''), String(b.end || ''), s.user); log(`[playback] ${s.user}: ${nvr.name} ch${ch} ${r.start} - ${r.end}`); return sendJSON(res, 200, r); }
        catch (e) { return sendJSON(res, 400, { error: e.message }); }
      }
      if (p === '/app/api/playback/stop' && post) { playback.stopPlay(s.user); return sendJSON(res, 200, { ok: true }); }
      if (p === '/app/api/playback/config') {
        if (post) {
          if (!admin) return sendJSON(res, 403, { error: 'Hanya admin' });
          const b = await readBody(req), cap = +b.capGB;
          if (!Number.isFinite(cap) || cap < 1 || cap > 5000) return sendJSON(res, 400, { error: 'Batas penyimpanan bukti harus 1 sampai 5000 GB' });
          settings.playback = { viewers: b.viewers === true, capGB: Math.round(cap * 10) / 10 };
          writeJSON(FILES.settings, settings); try { fs.chmodSync(FILES.settings, 0o600); } catch {}
          log(`[app] pengaturan playback diubah oleh ${s.user}`);
          return sendJSON(res, 200, { ok: true });
        }
        return sendJSON(res, 200, Object.assign({}, settings.playback, { ffmpeg: await playback.hasFfmpeg() }));
      }
      if (p.startsWith('/app/api/nvrlog')) {
        if (!admin) return sendJSON(res, 403, { error: 'Log NVR hanya untuk admin' });
        const q = url.searchParams, nvrOf = () => settings.nvrs.find((x) => x.id === +q.get('nvr'));
        try {
          if (p === '/app/api/nvrlog/settings') {
            if (post) {
              const b = await readBody(req), cats = Array.isArray(b.alertCats) ? b.alertCats.filter((c) => LOG_CATS.includes(c)) : DEFAULT_ALERT_CATS;
              const days = Math.round(+b.retainDays);
              if (!(days >= 7 && days <= 365)) return sendJSON(res, 400, { error: 'Lama simpan harus 7 sampai 365 hari' });
              settings.nvrlog = { enabled: b.enabled !== false, alertCats: cats, retainDays: days, chZero: !!b.chZero };
              writeJSON(FILES.settings, settings); try { fs.chmodSync(FILES.settings, 0o600); } catch {}
              log(`[app] pengaturan log NVR diubah oleh ${s.user}`);
              return sendJSON(res, 200, { ok: true });
            }
            return sendJSON(res, 200, Object.assign({ cats: LOG_CATS }, settings.nvrlog));
          }
          if (p === '/app/api/nvrlog/poll' && post) {
            const b = await readBody(req), n = settings.nvrs.find((x) => x.id === +b.nvr); if (!n) return sendJSON(res, 404, { error: 'NVR tidak ditemukan' });
            return sendJSON(res, 200, await nvrlog.pollOne(n.id));
          }
          if (p === '/app/api/nvrlog/raw') {
            const n = nvrOf(); if (!n) return sendJSON(res, 404, { error: 'NVR tidak ditemukan' });
            try { return sendJSON(res, 200, { raw: await nvrlog.raw(n) }); } catch (e) { return sendJSON(res, 200, { error: e.message }); }
          }
          if (p === '/app/api/nvrlog' && !post) {
            const n = nvrOf(); const list = settings.nvrs.filter((x) => (x.brand || 'dahua') === 'dahua').map((x) => ({ id: x.id, name: x.name }));
            if (!n) return sendJSON(res, 200, { nvrs: list, status: nvrlog.status(), cats: LOG_CATS, total: 0, items: [], counts: {} });
            return sendJSON(res, 200, Object.assign({ nvrs: list, status: nvrlog.status(), cats: LOG_CATS }, nvrlog.query(n.id, { from: q.get('from'), to: q.get('to'), cat: q.get('cat'), q: q.get('q'), lv: q.get('lv'), limit: q.get('limit') })));
          }
        } catch (e) { return sendJSON(res, 500, { error: e.message }); }
        return sendJSON(res, 404, { error: 'Tidak ditemukan' });
      }
      if (p.startsWith('/app/api/evidence')) {
        if (!admin) return sendJSON(res, 403, { error: 'Salinan bukti hanya untuk admin' });
        const ip = clientIp(req);
        try {
          if (p === '/app/api/evidence' && !post) return sendJSON(res, 200, { items: playback.list(), storage: playback.storage(), ffmpeg: await playback.hasFfmpeg(), capGB: settings.playback.capGB });
          if (p === '/app/api/evidence/custody') return sendJSON(res, 200, playback.custodyLog(300));
          if (p === '/app/api/evidence/file') {
            const id = url.searchParams.get('id'), kind = ['mp4', 'clean'].includes(url.searchParams.get('kind')) ? url.searchParams.get('kind') : 'dav';
            const f = playback.idOk(id) ? playback.filePath(id, kind) : null; if (!f) return sendJSON(res, 404, { error: 'File tidak ada' });
            playback.custody('diunduh', id, s.user, ip, { kind, name: f.name }); log(`[bukti] ${s.user} mengunduh ${f.name}`);
            res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': f.size, 'Content-Disposition': `attachment; filename="${f.name}"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
            const rs = fs.createReadStream(f.file); rs.on('error', () => res.destroy()); res.on('close', () => rs.destroy()); return rs.pipe(res);
          }
          if (post) {
            const b = await readBody(req);
            if (p === '/app/api/evidence/create') {
              const nvr = nvrOf(b.nvr), ch = +b.ch;
              if (!nvr || !Number.isInteger(ch) || ch < 1 || ch > nvr.channels) return sendJSON(res, 400, { error: 'NVR atau channel tidak valid' });
              const r = await playback.createEvidence({ nvr, ch, file: b.file, note: b.note, user: s.user, ip });
              log(`[bukti] ${s.user} mulai menyalin ${r.id}`); return sendJSON(res, 200, r);
            }
            if (!playback.idOk(b.id)) return sendJSON(res, 400, { error: 'ID tidak valid' });
            if (p === '/app/api/evidence/verify') return sendJSON(res, 200, await playback.verify(b.id, s.user, ip));
            if (p === '/app/api/evidence/clean') return sendJSON(res, 200, await playback.makeClean(b.id, s.user, ip));
            if (p === '/app/api/evidence/mp4') return sendJSON(res, 200, await playback.makeMp4(b.id, s.user, ip));
            if (p === '/app/api/evidence/delete') { playback.remove(b.id, s.user, ip); log(`[bukti] ${s.user} menghapus ${b.id}`); return sendJSON(res, 200, { ok: true }); }
          }
        } catch (e) { return sendJSON(res, 400, { error: e.message }); }
        return sendJSON(res, 404, { error: 'tidak ditemukan' });
      }
      if (p === '/app/api/views' && !post) {
        const vis = viewStore.views.filter((v) => v.owner === s.user || v.shared);
        return sendJSON(res, 200, { views: vis.map((v) => Object.assign({}, v, { mine: v.owner === s.user, canEdit: v.owner === s.user || admin })) });
      }
      if (p === '/app/api/views/save' && post) {
        const b = await readBody(req), c = cleanView(b, s.user, admin); if (c.error) return sendJSON(res, 400, { error: c.error });
        const old = Number.isInteger(b.id) ? viewStore.views.find((v) => v.id === b.id) : null;
        if (old && old.owner !== s.user && !admin) return sendJSON(res, 403, { error: 'Bukan view Anda' });
        const owner = old ? old.owner : s.user;
        if (viewStore.views.some((v) => v.owner === owner && v.id !== (old && old.id) && v.name.toLowerCase() === c.view.name.toLowerCase())) return sendJSON(res, 400, { error: 'Nama view sudah dipakai' });
        if (!old && viewStore.views.filter((v) => v.owner === owner).length >= 30) return sendJSON(res, 400, { error: 'Maksimal 30 view per pengguna' });
        const id = old ? old.id : Math.max(0, ...viewStore.views.map((v) => v.id)) + 1;
        const nv = Object.assign({ id, owner }, c.view);
        if (old) viewStore.views[viewStore.views.indexOf(old)] = nv; else viewStore.views.push(nv);
        saveViews(); log(`[view] ${s.user} menyimpan view "${nv.name}"`);
        return sendJSON(res, 200, { ok: true, id });
      }
      if (p === '/app/api/views/delete' && post) {
        const b = await readBody(req), old = viewStore.views.find((v) => v.id === b.id);
        if (!old) return sendJSON(res, 404, { error: 'View tidak ditemukan' });
        if (old.owner !== s.user && !admin) return sendJSON(res, 403, { error: 'Bukan view Anda' });
        viewStore.views = viewStore.views.filter((v) => v !== old); saveViews(); log(`[view] ${s.user} menghapus view "${old.name}"`);
        return sendJSON(res, 200, { ok: true });
      }
      if (p === '/app/api/monitor/nvrs') return sendJSON(res, 200, { nvrs: settings.nvrs.filter((v) => v.monitor !== false).map((v) => ({ id: v.id, name: v.name })), interval: settings.monitor.intervalMin, role: s.role });
      if (p === '/app/api/monitor/day') {
        const r = monitor.day(+url.searchParams.get('nvr'), url.searchParams.get('date'));
        return r ? sendJSON(res, 200, r) : sendJSON(res, 400, { error: 'NVR atau tanggal tidak valid' });
      }
      if (p === '/app/api/monitor/recdays' && !post) return sendJSON(res, 200, monitor.recdays());
      if (p === '/app/api/monitor/health') return sendJSON(res, 200, { nvrs: monitor.health(), interval: settings.monitor.intervalMin, now: Date.now() });
      if (p === '/app/api/monitor/report') {
        const q = url.searchParams.get('nvr');
        const r = monitor.report(url.searchParams.get('month'), q === 'all' || !q ? 'all' : [+q]);
        return r ? sendJSON(res, 200, r) : sendJSON(res, 400, { error: 'Bulan tidak valid (format YYYY-MM)' });
      }
      if (p === '/app/api/network') return sendJSON(res, 200, { switches: network.view(), events: network.events(60), alerts: alerts.status(), telegram: !!(settings.telegram.enabled && settings.telegram.token && settings.telegram.chatId), interval: settings.monitor.intervalMin, now: Date.now() });
      if (p === '/app/api/network/topology') return sendJSON(res, 200, network.topology());
      if (p === '/app/api/password' && post) {
        const b = await readBody(req);
        if (!checkPw(String(b.old || ''), users[s.user])) return sendJSON(res, 400, { error: 'Password lama salah' });
        if (typeof b.new !== 'string' || b.new.length < 8 || b.new.length > 128) return sendJSON(res, 400, { error: 'Password baru minimal 8 karakter' });
        Object.assign(users[s.user], hashPw(b.new));
        writeJSON(FILES.users, users);
        for (const [k, v] of sessions) if (v.user === s.user && k !== s.token) sessions.delete(k);
        return sendJSON(res, 200, { ok: true });
      }

      // ----- khusus admin -----
      if (!admin) return sendJSON(res, 403, { error: 'Hanya admin' });

      if (p === '/app/api/cams' && req.method === 'GET') {
        return sendJSON(res, 200, { cams: settings.cams.map(({ pass, ...v }) => Object.assign(v, { hasPass: !!pass })), go2rtc: !!proc });
      }
      if (p === '/app/api/cams' && post) {
        const c = cleanCams(await readBody(req));
        if (c.error) return sendJSON(res, 400, { error: c.error });
        settings.cams = c.cams;
        writeJSON(FILES.settings, settings);
        try { fs.chmodSync(FILES.settings, 0o600); } catch {}
        log(`[app] kamera langsung disimpan oleh ${s.user}: ${c.cams.length} kamera`);
        await restartGo2rtc();
        camwatch.pollAll().catch(() => {});
        return sendJSON(res, 200, { ok: true });
      }
      if (p === '/app/api/cams/poll' && post) return sendJSON(res, 200, await camwatch.pollAll());
      if (p === '/app/api/cams/test' && post) {
        const b = await readBody(req);
        const m = parseRtsp(b.url, 'Alamat RTSP'); if (m.error) return sendJSON(res, 200, { ok: false, msg: m.error });
        const old = Number.isInteger(b.id) ? settings.cams.find((x) => x.id === b.id) : null;
        let user = typeof b.user === 'string' ? b.user : '', pass = typeof b.pass === 'string' ? b.pass : '';
        if (!user && m.u.username) { user = decodeURIComponent(m.u.username); pass = pass || decodeURIComponent(m.u.password); }
        if (!pass && old && old.user === user) pass = old.pass || '';
        const c = new URL(m.u.toString()); c.username = ''; c.password = '';
        try { return sendJSON(res, 200, await rtspProbe(c, user, pass)); }
        catch (e) { return sendJSON(res, 200, { ok: false, msg: e.code === 'ETIMEDOUT' ? 'Tidak ada jawaban (timeout). Periksa IP, port, dan jaringan.' : e.code === 'ECONNREFUSED' ? 'Koneksi ditolak: port RTSP salah atau RTSP belum aktif di kamera.' : 'Gagal: ' + (e.message || e.code) }); }
      }
      if (p === '/app/api/config' && req.method === 'GET') {
        return sendJSON(res, 200, { nvrs: settings.nvrs.map(({ pass, ...v }) => Object.assign(v, { hasPass: !!pass })), monitor: settings.monitor, go2rtc: !!proc });
      }
      if (p === '/app/api/config' && post) {
        const c = cleanConfig(await readBody(req));
        if (c.error) return sendJSON(res, 400, { error: c.error });
        settings.nvrs = c.nvrs; settings.monitor = c.monitor;
        writeJSON(FILES.settings, settings);
        try { fs.chmodSync(FILES.settings, 0o600); } catch {}
        log(`[app] konfigurasi disimpan oleh ${s.user}: ` + c.nvrs.map((v) => `${v.name} (${v.brand} ${v.host}:${v.port}, ${v.channels} ch)`).join('; '));
        monitor.schedule();
        await restartGo2rtc();
        return sendJSON(res, 200, { ok: true });
      }
      if (p === '/app/api/test' && post) {
        const b = await readBody(req);
        const host = String(b.host || settings.nvrs[0].host).trim();
        const port = +b.port || settings.nvrs[0].port;
        if (!/^[A-Za-z0-9.\-]{1,253}$/.test(host) || !(port >= 1 && port <= 65535)) return sendJSON(res, 400, { error: 'Host/port tidak valid' });
        return sendJSON(res, 200, await testRtsp(host, port));
      }
      if (p === '/app/api/nvr-names' && post) {
        const b = await readBody(req);
        const old = Number.isInteger(b.id) ? settings.nvrs.find((x) => x.id === b.id) : null;
        const host = String(b.host || '').trim(), port = +b.port || 80;
        const user = typeof b.user === 'string' ? b.user : '';
        if (!/^[A-Za-z0-9.\-]{1,253}$/.test(host) || !(port >= 1 && port <= 65535) || user.length > 64 || /["\r\n]/.test(user) || !['dahua', 'hikvision'].includes(b.brand))
          return sendJSON(res, 400, { error: 'Isian host / port web / user / merek tidak valid' });
        const pass = b.pass ? String(b.pass).slice(0, 128) : (old ? old.pass : '');
        return sendJSON(res, 200, await fetchNvrNames({ brand: b.brand, host, port, user, pass }));
      }
      if (p === '/app/api/monitor/poll' && post) return sendJSON(res, 200, await monitor.pollAll());
      if (p === '/app/api/monitor/recdays' && post) { monitor.refreshRecDays().catch((e) => log('[rekaman] ' + e.message)); return sendJSON(res, 200, { started: true }); }
      if (p === '/app/api/network/poll' && post) return sendJSON(res, 200, await network.pollAll());
      if (p === '/app/api/network/config' && req.method === 'GET') {
        return sendJSON(res, 200, {
          switches: settings.switches.map(({ community, ...v }) => Object.assign(v, { hasCommunity: !!community })),
          telegram: { enabled: settings.telegram.enabled, chatId: settings.telegram.chatId, hasToken: !!settings.telegram.token, confirm: settings.telegram.confirm, repeatMin: settings.telegram.repeatMin, notifyRecover: settings.telegram.notifyRecover, baseUrl: settings.telegram.baseUrl || '', mute: settings.telegram.mute || { sources: [], types: [] } },
          nvrs: settings.nvrs.map((v) => ({ id: v.id, name: v.name, channels: v.channels, names: v.names })),
        });
      }
      if (p === '/app/api/network/config' && post) {
        const c = cleanNetwork(await readBody(req));
        if (c.error) return sendJSON(res, 400, { error: c.error });
        settings.switches = c.switches; settings.telegram = c.telegram;
        writeJSON(FILES.settings, settings);
        try { fs.chmodSync(FILES.settings, 0o600); } catch {}
        log(`[app] pengaturan jaringan/Telegram disimpan oleh ${s.user}: ${c.switches.length} switch, Telegram ${c.telegram.enabled ? 'aktif' : 'nonaktif'}`);
        network.schedule(); runAlerts();
        return sendJSON(res, 200, { ok: true });
      }
      if (p === '/app/api/network/probe' && post) {
        const b = await readBody(req), old = settings.switches.find((x) => x.id === b.id);
        const host = typeof b.host === 'string' && /^[A-Za-z0-9.\-]{1,253}$/.test(b.host.trim()) ? b.host.trim() : null;
        const community = b.community ? String(b.community) : (old ? old.community : '');
        if (!host || !community) return sendJSON(res, 400, { error: 'Isi alamat dan community' });
        try {
          const r = await network.probe({ host, port: +b.port || 161, community, version: b.version === '1' ? '1' : '2c', poeOffset: +b.poeOffset || 0 });
          return sendJSON(res, 200, { ok: true, name: r.name, descr: r.descr, hasPoe: r.hasPoe, poeMain: r.poeMain, ports: r.ports.map((x) => ({ idx: x.idx, name: x.name, alias: x.alias, up: x.up, speed: x.speed, poe: x.poe ? x.poe.detText : null, lldp: x.lldp ? x.lldp.sys : '', macs: x.macs, macCount: x.macCount })) });
        } catch (e) { return sendJSON(res, 200, { ok: false, error: e.message }); }
      }
      if (p === '/app/api/telegram/test' && post) {
        const b = await readBody(req), tg = settings.telegram;
        const token = b.token ? String(b.token) : tg.token, chat = b.chatId ? String(b.chatId) : tg.chatId;
        if (!reToken.test(token) || !reChat.test(chat)) return sendJSON(res, 400, { error: 'Token bot atau Chat ID belum diisi dengan benar' });
        try { await alerts.test(token, chat); return sendJSON(res, 200, { ok: true }); } catch (e) { return sendJSON(res, 200, { ok: false, error: e.message }); }
      }
      if (p === '/app/api/telegram/chats' && post) {
        const b = await readBody(req), token = b.token ? String(b.token) : settings.telegram.token;
        if (!reToken.test(token)) return sendJSON(res, 400, { error: 'Isi token bot dulu' });
        try { return sendJSON(res, 200, { ok: true, chats: await alerts.chats(token) }); } catch (e) { return sendJSON(res, 200, { ok: false, error: e.message }); }
      }
      if (p === '/app/api/logs') return sendJSON(res, 200, { lines: logs.slice(-150), running: !!proc });
      if (p === '/app/api/restart' && post) { await restartGo2rtc(); return sendJSON(res, 200, { ok: true }); }

      if (p === '/app/api/users' && req.method === 'GET')
        return sendJSON(res, 200, { users: Object.entries(users).map(([name, u]) => ({ name, role: u.role })), me: s.user });
      if (p === '/app/api/users' && post) {
        const b = await readBody(req);
        if (!reUser.test(b.name || '')) return sendJSON(res, 400, { error: 'Username 3-32 karakter (huruf/angka/._-)' });
        if (!['admin', 'viewer'].includes(b.role)) return sendJSON(res, 400, { error: 'Peran tidak valid' });
        if (typeof b.password !== 'string' || b.password.length < 8 || b.password.length > 128) return sendJSON(res, 400, { error: 'Password minimal 8 karakter' });
        if (users[b.name] && users[b.name].role === 'admin' && b.role !== 'admin' && Object.values(users).filter((u) => u.role === 'admin').length < 2)
          return sendJSON(res, 400, { error: 'Harus ada minimal satu admin' });
        users[b.name] = Object.assign({ role: b.role }, hashPw(b.password));
        writeJSON(FILES.users, users);
        for (const [k, v] of sessions) if (v.user === b.name && k !== s.token) sessions.delete(k);
        log(`[app] pengguna ${b.name} (${b.role}) disimpan oleh ${s.user}`);
        return sendJSON(res, 200, { ok: true });
      }
      if (p === '/app/api/users/delete' && post) {
        const b = await readBody(req);
        if (!users[b.name]) return sendJSON(res, 404, { error: 'Pengguna tidak ada' });
        if (b.name === s.user) return sendJSON(res, 400, { error: 'Tidak bisa menghapus akun sendiri' });
        delete users[b.name];
        writeJSON(FILES.users, users);
        log(`[app] pengguna ${b.name} dihapus oleh ${s.user}`);
        return sendJSON(res, 200, { ok: true });
      }
      return sendJSON(res, 404, { error: 'Tidak ditemukan' });
    }

    // ----- teruskan ke go2rtc (daftar putih) -----
    if (PROXY_OK.test(p) && ['GET', 'HEAD'].includes(req.method)) return proxyHttp(req, res);

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Tidak ditemukan');
  } catch (e) {
    if (!res.headersSent) sendJSON(res, 400, { error: e.message || 'Error' });
  }
}

// WebSocket (video) hanya untuk pengguna yang login
function onUpgrade(req, socket, head) {
  const p = new URL(req.url, 'http://x').pathname;
  const deny = (c) => { socket.write(`HTTP/1.1 ${c}\r\nConnection: close\r\n\r\n`); socket.destroy(); };
  if (!getSession(req)) return deny('401 Unauthorized');
  if (p !== '/api/ws' || !sameOrigin(req)) return deny('403 Forbidden');
  const up = net.connect(G_PORT, '127.0.0.1', () => {
    let h = `${req.method} ${req.url} HTTP/1.1\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2)
      if (req.rawHeaders[i].toLowerCase() !== 'cookie') h += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
    up.write(h + '\r\n');
    if (head && head.length) up.write(head);
    socket.pipe(up); up.pipe(socket);
  });
  up.on('error', () => socket.destroy());
  socket.on('error', () => up.destroy());
  socket.on('close', () => up.destroy());
  up.on('close', () => socket.destroy());
}

const server = useTLS
  ? https.createServer({ key: fs.readFileSync(FILES.key), cert: fs.readFileSync(FILES.cert) }, handler)
  : http.createServer(handler);
server.on('upgrade', onUpgrade);
server.on('error', (e) => { console.error('Gagal membuka port ' + settings.server.port + ': ' + e.message); process.exit(1); });

if (process.argv.includes('--create-admin')) {
  // Buat/ganti admin dari terminal (untuk server tanpa layar, mis. LXC).
  // Baris 1 = username, baris 2 = password (dibaca dari stdin).
  let buf = '';
  process.stdin.on('data', (d) => (buf += d)).on('end', () => {
    const [name, pw] = buf.split(/\r?\n/);
    if (!reUser.test(name || '') || !pw || pw.length < 8 || pw.length > 128) {
      console.error('Username 3-32 karakter (huruf/angka/._-) dan password minimal 8 karakter.');
      process.exit(1);
    }
    users[name] = Object.assign({ role: 'admin' }, hashPw(pw));
    writeJSON(FILES.users, users);
    try { fs.chmodSync(FILES.users, 0o600); } catch {}
    console.log('Admin disimpan: ' + name);
    process.exit(0);
  });
} else {
  writeGo2rtcConfig();
  startGo2rtc();
  monitor.start();
  network.start();
  camwatch.start();
  nvrlog.start();
  server.listen(settings.server.port, settings.server.host, () => {
    const proto = useTLS ? 'https' : 'http';
    console.log(`\nCCTV Monitor berjalan di ${proto}://localhost:${settings.server.port}/`);
    if (Object.keys(users).length === 0) console.log(`Belum ada akun: buka ${proto}://localhost:${settings.server.port}/setup di komputer ini untuk membuat admin.`);
    if (!useTLS) console.log('Catatan: tanpa HTTPS. Gunakan hanya di jaringan tepercaya/VPN (lihat README).');
  });
}
