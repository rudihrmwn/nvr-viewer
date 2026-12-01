'use strict';
/*
 * Playback rekaman NVR Dahua dan salinan bukti (klip .dav asli + sidik jari SHA-256).
 *  - Daftar file: mediaFileFind.cgi (waktu dinding NVR)
 *  - Putar: stream RTSP playback NVR dibuatkan sementara di go2rtc (nama pb_xxxx), dihapus otomatis
 *  - Bukti: unduh file asli lewat /cgi-bin/RPC_Loadfile, hash SHA-256 dihitung saat mengalir, disimpan di data/evidence/<id>/
 *    bersama manifest.json. Log kustodi (custody.jsonl) berantai hash: tiap baris memuat hash baris sebelumnya.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { pipeline, Transform } = require('stream');
const { httpGetAuth, httpStreamAuth } = require('./nvrhttp');

const pad = (n) => String(n).padStart(2, '0');
const kv = (body) => { const o = {}; String(body).split(/\r?\n/).forEach((l) => { const i = l.indexOf('='); if (i > 0) o[l.slice(0, i).trim()] = l.slice(i + 1).trim(); }); return o; };
const reWall = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;
function normWall(s) { // "2026-7-3 9:02:32" -> "2026-07-03 09:02:32"
  const m = /(\d{4})-(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{1,2}):(\d{1,2})/.exec(s || '');
  return m ? `${m[1]}-${pad(m[2])}-${pad(m[3])} ${pad(m[4])}:${pad(m[5])}:${pad(m[6])}` : '';
}
const wallMs = (s) => { const m = reWall.exec(s); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null; };
const msWall = (ms) => { const d = new Date(ms); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`; };
const enc = (w) => w.replace(' ', '%20');
const rtspTime = (w) => w.replace(/[-: ]/g, '_');
// path file di NVR: harus di bawah /mnt/, berakhiran .dav, tanpa ".." dan karakter di luar daftar aman
const reNvrPath = /^\/mnt\/[A-Za-z0-9_.\-\/\[\]@()+]{1,300}\.dav$/;
const safePath = (p) => typeof p === 'string' && reNvrPath.test(p) && !p.includes('..') && !p.includes('//');

// ---------- klip bersih: file .dav dari NVR berisi blok disk utuh (data lama di awal, padding di akhir) ----------
// Pindai bingkai DHAV: header 24 byte ('DHAV', tipe, ..., ukuran @12, waktu terkemas @16). Ambil rentang byte
// dari bingkai pertama sampai terakhir yang waktunya ada di sekitar rentang rekaman; byte-nya tidak diubah.
function scanDav(file, loMs, hiMs) {
  const fd = fs.openSync(file, 'r'), W = 4 * 1024 * 1024, buf = Buffer.alloc(W);
  const total = fs.fstatSync(fd).size; let pos = 0, first = -1, firstKey = -1, keyT = null, lastEnd = -1, nFrames = 0, tMin = Infinity, tMax = -Infinity;
  try {
    while (pos < total - 24) {
      const n = fs.readSync(fd, buf, 0, W, pos); if (n < 24) break;
      let i = 0, jumped = false;
      while (i <= n - 24) {
        const k = buf.indexOf('DHAV', i); if (k < 0 || k > n - 24) { i = Math.max(i, n - 24 + 1); break; }
        const size = buf.readUInt32LE(k + 12), d = buf.readUInt32LE(k + 16);
        const sec = d & 63, mi = (d >> 6) & 63, h = (d >> 12) & 31, day = (d >> 17) & 31, mo = (d >> 22) & 15, y = 2000 + (d >>> 26);
        if (sec < 60 && mi < 60 && h < 24 && mo >= 1 && mo <= 12 && day >= 1 && day <= 31 && size > 4 && size < 5000000) {
          const t = Date.UTC(y, mo - 1, day, h, mi, sec), abs = pos + k;
          if (t >= loMs && t <= hiMs) { if (first < 0) first = abs; if (firstKey < 0 && buf[k + 4] === 0xfd) { firstKey = abs; keyT = t; } // 0xfd = bingkai kunci (I-frame)
             lastEnd = abs + Math.max(size, 24); nFrames++; tMin = Math.min(tMin, t); tMax = Math.max(tMax, t); }
          const next = k + Math.max(size, 24);
          if (next >= n - 24) { pos += next; jumped = true; break; }
          i = next;
        } else i = k + 4;
      }
      if (!jumped) pos += Math.max(1, Math.min(i, n - 24));
    }
  } finally { fs.closeSync(fd); }
  if (first < 0) return null;
  return { first, firstKey, keyT: keyT === null ? null : msWall(keyT), end: Math.min(lastEnd, total), nFrames, tMin: msWall(tMin), tMax: msWall(tMax), total };
}
function copyRange(src, dst, from, to) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256'); let n = 0;
    const tap = new Transform({ transform(c, _e, cb) { h.update(c); n += c.length; cb(null, c); } });
    pipeline(fs.createReadStream(src, { start: from, end: to - 1 }), tap, fs.createWriteStream(dst, { mode: 0o600 }), (e) => (e ? reject(e) : resolve({ size: n, sha256: h.digest('hex') })));
  });
}

function createPlayback({ dataDir, getSettings, getNvr, getMeta, log, g2Port = 1984 }) {
  const evDir = path.join(dataDir, 'evidence'); fs.mkdirSync(evDir, { recursive: true, mode: 0o700 });
  const custodyFile = path.join(evDir, 'custody.jsonl');
  const cfg = () => Object.assign({ viewers: false, capGB: 20 }, getSettings().playback);
  const jobs = new Map(); // id -> {state, bytes, total, error, kind}
  let ffmpegOk = null;

  // ---------- daftar file ----------
  async function find(nvr, ch, fromWall, toWall, limit = 1000) {
    const call = async (p, to) => {
      const r = await httpGetAuth(nvr.host, nvr.httpPort || 80, p, nvr.user, nvr.pass, { timeout: to || 15000 });
      if (r.status === 401) throw Object.assign(new Error('Login ditolak NVR (cek user/password dan izin akun)'), { kind: 'auth' });
      if (r.status !== 200) throw new Error('NVR menjawab HTTP ' + r.status);
      return r.body;
    };
    const base = '/cgi-bin/mediaFileFind.cgi?action=';
    const id = kv(await call(base + 'factory.create')).result; if (!id) throw new Error('NVR tidak memberi object pencarian');
    const items = {};
    try {
      await call(`${base}findFile&object=${id}&condition.Channel=${ch}&condition.StartTime=${enc(fromWall)}&condition.EndTime=${enc(toWall)}&condition.Types[0]=dav`, 30000);
      for (let guard = 0; guard < 20; guard++) {
        const body = await call(`${base}findNextFile&object=${id}&count=100`, 30000), r = kv(body), n = +r.found || 0;
        const off = Object.keys(items).length;
        Object.entries(r).forEach(([k, v]) => { const m = /^items\[(\d+)\]\.(\w+)$/.exec(k); if (m) { const i = +m[1] + off; (items[i] = items[i] || {})[m[2]] = v; } });
        if (n < 100 || Object.keys(items).length >= limit) break;
      }
    } finally {
      await call(`${base}close&object=${id}`, 8000).catch(() => {});
      await call(`${base}destroy&object=${id}`, 8000).catch(() => {});
    }
    return Object.values(items).filter((x) => x.FilePath && x.StartTime).map((x) => ({
      path: x.FilePath, start: normWall(x.StartTime), end: normWall(x.EndTime), length: +x.Length || 0, type: x.Type || '', stream: x.VideoStream || '',
    })).filter((x) => x.start && x.end).sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  }
  async function listDay(nvr, ch, day) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Tanggal tidak valid');
    return find(nvr, ch, day + ' 00:00:00', day + ' 23:59:59');
  }

  // ---------- putar (stream sementara di go2rtc) ----------
  const live = new Map(); // nama stream -> {user, t}
  const g2 = (method, p) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: g2Port, path: p, method, timeout: 5000 }, (res) => { res.resume(); res.on('end', () => (res.statusCode < 300 ? resolve() : reject(new Error('go2rtc HTTP ' + res.statusCode)))); });
    r.on('error', reject); r.on('timeout', () => r.destroy(new Error('go2rtc timeout'))); r.end();
  });
  const dropStream = (name) => { live.delete(name); return g2('DELETE', '/api/streams?src=' + encodeURIComponent(name)).catch(() => {}); };
  function sweep() { const lim = Date.now() - 30 * 60000; [...live].forEach(([n, v]) => { if (v.t < lim) dropStream(n); }); }
  const sweeper = setInterval(sweep, 60000); sweeper.unref && sweeper.unref();

  async function startPlay(nvr, ch, startWall, endWall, user) {
    if (nvr.brand === 'hikvision') throw new Error('Playback baru mendukung NVR Dahua');
    const a = wallMs(startWall), b = wallMs(endWall); if (a === null || b === null || b <= a) throw new Error('Rentang waktu tidak valid');
    const end = msWall(Math.min(b, a + 6 * 3600000)); // maksimal 6 jam per putaran
    [...live].filter(([, v]) => v.user === user).forEach(([n]) => dropStream(n)); // satu putaran per pengguna
    if (live.size >= 6) throw new Error('Terlalu banyak putaran aktif (maks 6). Coba lagi sebentar lagi.');
    const cred = nvr.user ? `${encodeURIComponent(nvr.user)}:${encodeURIComponent(nvr.pass || '')}@` : '';
    const url = `rtsp://${cred}${nvr.host}:${nvr.port}/cam/playback?channel=${ch}&starttime=${rtspTime(startWall)}&endtime=${rtspTime(end)}`;
    const name = 'pb_' + crypto.randomBytes(5).toString('hex');
    await g2('PATCH', `/api/streams?name=${name}&src=${encodeURIComponent(url)}`)  // PATCH = hanya di memori go2rtc, tidak menulis ke berkas konfigurasi
    .catch(() => { throw new Error('go2rtc tidak berjalan atau menolak stream playback'); });
    live.set(name, { user, t: Date.now() });
    return { src: name, start: startWall, end };
  }
  const stopPlay = (user) => { [...live].filter(([, v]) => v.user === user).forEach(([n]) => dropStream(n)); };

  // ---------- log kustodi berantai ----------
  let lastHash = (() => { try { const ls = fs.readFileSync(custodyFile, 'utf8').split('\n').filter(Boolean); return ls.length ? JSON.parse(ls[ls.length - 1]).h : ''; } catch { return ''; } })();
  let seq = (() => { try { return fs.readFileSync(custodyFile, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } })();
  function custody(ev, id, user, ip, detail) {
    const rec = { seq: ++seq, t: new Date().toISOString(), ev, id, user, ip, detail: detail || {}, prev: lastHash };
    rec.h = crypto.createHash('sha256').update(JSON.stringify(rec)).digest('hex'); lastHash = rec.h;
    fs.appendFileSync(custodyFile, JSON.stringify(rec) + '\n', { mode: 0o600 });
    return rec;
  }
  function custodyLog(n = 300) {
    let ls = []; try { ls = fs.readFileSync(custodyFile, 'utf8').split('\n').filter(Boolean); } catch {}
    let prev = '', ok = true, badAt = 0;
    const all = ls.map((l) => { try { return JSON.parse(l); } catch { return null; } });
    all.forEach((r, i) => {
      if (!ok) return;
      if (!r) { ok = false; badAt = i + 1; return; }
      const { h, ...rest } = r;
      if (r.prev !== prev || crypto.createHash('sha256').update(JSON.stringify(rest)).digest('hex') !== h) { ok = false; badAt = r.seq || i + 1; return; }
      prev = h;
    });
    return { intact: ok, badAt, total: all.length, entries: all.filter(Boolean).slice(-n).reverse() };
  }

  // ---------- bukti ----------
  const idOk = (id) => typeof id === 'string' && /^E\d{8}-\d{6}-[0-9a-f]{4}$/.test(id);
  const dirOf = (id) => path.join(evDir, id);
  const readManifest = (id) => { try { return JSON.parse(fs.readFileSync(path.join(dirOf(id), 'manifest.json'), 'utf8')); } catch { return null; } };
  const writeManifest = (id, m) => { const f = path.join(dirOf(id), 'manifest.json'); fs.writeFileSync(f + '.tmp', JSON.stringify(m, null, 2), { mode: 0o600 }); fs.renameSync(f + '.tmp', f); };
  function usedBytes() { let t = 0; try { fs.readdirSync(evDir).forEach((d) => { const p = path.join(evDir, d); try { if (fs.statSync(p).isDirectory()) fs.readdirSync(p).forEach((f) => { t += fs.statSync(path.join(p, f)).size; }); } catch {} }); } catch {} return t; }
  function freeBytes() { try { const s = fs.statfsSync(evDir); return s.bavail * s.bsize; } catch { return null; } }
  function storage() { return { used: usedBytes(), capBytes: cfg().capGB * 1e9, free: freeBytes() }; }

  function list() {
    const out = [];
    try {
      fs.readdirSync(evDir).filter(idOk).forEach((id) => {
        const m = readManifest(id), j = jobs.get(id);
        if (m) out.push(Object.assign({}, m, { job: j ? { kind: j.kind, state: j.state, bytes: j.bytes, total: j.total, error: j.error } : null }));
        else if (j) out.push({ id, status: 'berjalan', job: j });
      });
    } catch {}
    return out.sort((a, b) => (a.id < b.id ? 1 : -1));
  }

  async function createEvidence({ nvr, ch, file, note, user, ip }) {
    if (nvr.brand === 'hikvision') throw new Error('Unduh bukti baru mendukung NVR Dahua');
    if (!file || !safePath(file.path) || !reWall.test(file.start || '') || !reWall.test(file.end || '')) throw new Error('Data file tidak valid');
    for (const [, j] of jobs) if (j.state === 'running' && j.nvrId === nvr.id) throw new Error('Masih ada unduhan lain dari NVR ini. Tunggu sampai selesai.');
    // file harus benar-benar ada di NVR (bukan jalur sembarang)
    const cand = await find(nvr, ch, file.start, file.end, 200);
    const f = cand.find((x) => x.path === file.path); if (!f) throw new Error('File itu tidak ditemukan di NVR (mungkin sudah tertimpa)');
    const st = storage(), need = f.length || 0;
    if (st.used + need > st.capBytes) throw new Error(`Penyimpanan bukti penuh (batas ${cfg().capGB} GB). Hapus salinan lama atau naikkan batas di Pengaturan.`);
    if (st.free !== null && st.free - need < 2e9) throw new Error('Ruang disk server hampir habis (sisa kurang dari 2 GB setelah unduhan).');
    const t = new Date(), id = `E${t.getFullYear()}${pad(t.getMonth() + 1)}${pad(t.getDate())}-${pad(t.getHours())}${pad(t.getMinutes())}${pad(t.getSeconds())}-${crypto.randomBytes(2).toString('hex')}`;
    fs.mkdirSync(dirOf(id), { mode: 0o700 });
    const meta = (getMeta && getMeta(nvr.id)) || {};
    const fname = `${nvr.name}_ch${ch}_${f.start.replace(/[-: ]/g, '')}-${f.end.slice(11).replace(/:/g, '')}.dav`.replace(/[^A-Za-z0-9_.\-]+/g, '_');
    const manifest = {
      version: 1, id, status: 'menyalin', createdAt: t.toISOString(), createdBy: user, clientIp: ip, serverHost: os.hostname(),
      nvr: { id: nvr.id, name: nvr.name, host: nvr.host, brand: nvr.brand, model: meta.deviceType || '', serial: meta.serial || '' },
      channel: ch, channelName: (nvr.names && nvr.names[ch]) || '', nvrClockOffsetSec: meta.offsetSec === undefined ? null : meta.offsetSec,
      file: { pathOnNvr: f.path, start: f.start, end: f.end, type: f.type, stream: f.stream, lengthReportedByNvr: f.length },
      note: typeof note === 'string' ? note.trim().slice(0, 300) : '', algorithm: 'SHA-256', saved: { name: fname, size: 0, sha256: '' },
    };
    writeManifest(id, manifest);
    custody('mulai-salin', id, user, ip, { nvr: nvr.name, ch, file: f.path });
    const job = { kind: 'dav', state: 'running', bytes: 0, total: f.length || 0, error: '', nvrId: nvr.id }; jobs.set(id, job);
    runDownload(nvr, id, manifest, job).catch(() => {});
    return { id };
  }

  async function runDownload(nvr, id, m, job) {
    const dst = path.join(dirOf(id), m.saved.name), part = dst + '.part', hash = crypto.createHash('sha256');
    const fail = (msg) => { job.state = 'failed'; job.error = msg; m.status = 'gagal'; m.error = msg; try { fs.rmSync(part, { force: true }); writeManifest(id, m); } catch {} custody('gagal-salin', id, m.createdBy, m.clientIp, { error: msg }); };
    try {
      const { res, req } = await httpStreamAuth(nvr.host, nvr.httpPort || 80, '/cgi-bin/RPC_Loadfile' + m.file.pathOnNvr, nvr.user, nvr.pass, 30000);
      if (res.statusCode !== 200) { res.resume(); return fail(res.statusCode === 401 ? 'Login ditolak NVR (akun perlu izin Playback/Backup)' : 'NVR menjawab HTTP ' + res.statusCode); }
      const cl = +res.headers['content-length'] || 0; if (cl) job.total = cl;
      res.setTimeout(60000, () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
      let n = 0;
      const tap = new Transform({ transform(chunk, _e, cb) { hash.update(chunk); n += chunk.length; job.bytes = n; cb(null, chunk); } });
      await new Promise((resolve, reject) => pipeline(res, tap, fs.createWriteStream(part, { mode: 0o600 }), (e) => (e ? reject(e) : resolve())));
      if (cl && n !== cl) return fail(`Ukuran tidak sama (diterima ${n} dari ${cl} byte): unduhan terputus`);
      if (n === 0) return fail('NVR mengirim file kosong');
      fs.renameSync(part, dst);
      m.saved.size = n; m.saved.sha256 = hash.digest('hex'); m.status = 'selesai'; m.finishedAt = new Date().toISOString();
      writeManifest(id, m); job.state = 'done';
      custody('selesai-salin', id, m.createdBy, m.clientIp, { file: m.saved.name, size: n, sha256: m.saved.sha256 });
      try { await makeClean(id, m.createdBy, m.clientIp); } catch (e) { log('[bukti] klip bersih ' + id + ': ' + e.message); }
    } catch (e) { fail(e.code === 'ETIMEDOUT' ? 'NVR berhenti mengirim data (timeout)' : (e.code === 'ECONNRESET' || e.message === 'aborted' || e.code === 'ERR_STREAM_PREMATURE_CLOSE') ? `Koneksi ke NVR terputus saat mengunduh (diterima ${job.bytes} byte)` : 'Gagal: ' + (e.message || e.code)); }
  }

  async function makeClean(id, user, ip) {
    const m = readManifest(id); if (!m || m.status !== 'selesai') throw new Error('Salinan .dav belum selesai');
    if (m.clean) return { ok: true, already: true };
    const src = path.join(dirOf(id), m.saved.name), a = wallMs(m.file.start), b = wallMs(m.file.end), tol = 15000;
    const sc = scanDav(src, a - tol, b + tol);
    if (!sc) { m.cleanNote = 'Bingkai video dalam rentang waktu tidak ditemukan; klip bersih tidak dibuat'; writeManifest(id, m); throw new Error(m.cleanNote); }
    const from = sc.firstKey >= 0 ? sc.firstKey : sc.first; // mulai dari bingkai kunci: bingkai P sebelum I-frame pertama tidak bisa didekode pemutar
    if (from < 4096 && sc.total - sc.end < 4096) { m.cleanNote = 'File asli sudah bersih (tidak ada data di luar rentang)'; writeManifest(id, m); return { ok: true, already: true }; }
    const name = m.saved.name.replace(/\.dav$/, '') + '_klip.dav', dst = path.join(dirOf(id), name);
    const r = await copyRange(src, dst, from, sc.end);
    m.clean = { name, size: r.size, sha256: r.sha256, fromOffset: from, toOffset: sc.end, frames: sc.nFrames, firstFrameTime: sc.keyT || sc.tMin, lastFrameTime: sc.tMax, createdAt: new Date().toISOString(),
      note: 'Dipotong dari file .dav asli: mulai dari bingkai kunci pertama dalam rentang waktu rekaman sampai bingkai terakhir; byte tidak diubah. File asli tetap barang bukti utama.' };
    delete m.cleanNote; writeManifest(id, m);
    custody('klip-bersih', id, user, ip, { size: r.size, sha256: r.sha256, parentSha256: m.saved.sha256, fromOffset: from, toOffset: sc.end });
    return { ok: true };
  }
  function hashFile(f, job) {
    return new Promise((resolve, reject) => {
      const h = crypto.createHash('sha256'); let n = 0;
      fs.createReadStream(f).on('data', (c) => { h.update(c); n += c.length; if (job) job.bytes = n; }).on('end', () => resolve({ sha256: h.digest('hex'), size: n })).on('error', reject);
    });
  }
  async function verify(id, user, ip) {
    const m = readManifest(id); if (!m || m.status !== 'selesai') throw new Error('Salinan belum selesai');
    const checks = [];
    const one = async (label, name, size, sha) => {
      const f = path.join(dirOf(id), name);
      if (!fs.existsSync(f)) { checks.push({ label, ok: false, msg: 'File hilang' }); return; }
      const r = await hashFile(f);
      checks.push({ label, ok: r.sha256 === sha && r.size === size, expected: sha, actual: r.sha256, size: r.size });
    };
    await one('.dav asli', m.saved.name, m.saved.size, m.saved.sha256);
    if (m.clean) await one('Klip bersih', m.clean.name, m.clean.size, m.clean.sha256);
    if (m.mp4) await one('MP4 turunan', m.mp4.name, m.mp4.size, m.mp4.sha256);
    const ok = checks.every((c) => c.ok);
    custody('verifikasi', id, user, ip, { ok, checks: checks.map((c) => ({ label: c.label, ok: c.ok })) });
    m.lastVerify = { t: new Date().toISOString(), by: user, ok }; writeManifest(id, m);
    return { ok, checks };
  }

  function hasFfmpeg() {
    if (ffmpegOk !== null) return Promise.resolve(ffmpegOk);
    return new Promise((resolve) => { const p = spawn('ffmpeg', ['-version'], { stdio: 'ignore' }); p.on('error', () => resolve((ffmpegOk = false))); p.on('exit', (c) => resolve((ffmpegOk = c === 0))); });
  }
  async function makeMp4(id, user, ip) {
    const m = readManifest(id); if (!m || m.status !== 'selesai') throw new Error('Salinan .dav belum selesai');
    if (!(await hasFfmpeg())) throw new Error('ffmpeg belum terpasang di server (apt install ffmpeg)');
    if ([...jobs.values()].some((j) => j.kind === 'mp4' && j.state === 'running')) throw new Error('Masih ada konversi MP4 lain');
    const src = path.join(dirOf(id), m.clean ? m.clean.name : m.saved.name), out = path.join(dirOf(id), m.saved.name.replace(/\.dav$/, '') + '.mp4'), tmp = out + '.part.mp4'; // MP4 dibuat dari klip bersih bila ada
    const job = { kind: 'mp4', state: 'running', bytes: 0, total: m.saved.size, error: '', nvrId: 0 }; jobs.set(id, job);
    custody('mulai-mp4', id, user, ip, {});
    const run = (args) => new Promise((resolve) => {
      const p = spawn('ffmpeg', ['-nostdin', '-y', '-v', 'error', '-i', src, ...args, '-movflags', '+faststart', tmp], { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = ''; p.stderr.on('data', (c) => { if (err.length < 2000) err += c; });
      const tm = setTimeout(() => p.kill('SIGKILL'), 60 * 60000);
      p.on('error', (e) => { clearTimeout(tm); resolve({ ok: false, err: e.message }); });
      p.on('exit', (c) => { clearTimeout(tm); resolve({ ok: c === 0, err }); });
    });
    (async () => {
      let r = await run(['-c:v', 'copy', '-c:a', 'aac']);                       // cepat: video disalin tanpa mengubah
      if (!r.ok) { fs.rmSync(tmp, { force: true }); r = await run(['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-c:a', 'aac']); }
      if (!r.ok) { fs.rmSync(tmp, { force: true }); job.state = 'failed'; job.error = 'Konversi gagal: ' + (r.err || '').split('\n')[0]; custody('gagal-mp4', id, user, ip, { error: job.error }); return; }
      fs.renameSync(tmp, out);
      const h = await hashFile(out);
      m.mp4 = { name: path.basename(out), size: h.size, sha256: h.sha256, createdAt: new Date().toISOString(), note: 'Salinan untuk ditonton, turunan dari .dav asli. Bukti utama tetap file .dav.' };
      writeManifest(id, m); job.state = 'done';
      custody('selesai-mp4', id, user, ip, { size: h.size, sha256: h.sha256 });
    })().catch((e) => { job.state = 'failed'; job.error = e.message; });
    return { ok: true };
  }

  function filePath(id, kind) {
    const m = readManifest(id); if (!m || m.status !== 'selesai') return null;
    const name = kind === 'mp4' ? (m.mp4 && m.mp4.name) : kind === 'clean' ? (m.clean && m.clean.name) : m.saved.name; if (!name) return null;
    const f = path.join(dirOf(id), path.basename(name)); return fs.existsSync(f) ? { file: f, name: path.basename(name), size: fs.statSync(f).size } : null;
  }
  function remove(id, user, ip) {
    const m = readManifest(id); if (!m) throw new Error('Tidak ditemukan');
    if ([...jobs].some(([k, j]) => k === id && j.state === 'running')) throw new Error('Masih berjalan');
    custody('dihapus', id, user, ip, { name: m.saved.name, sha256: m.saved.sha256 });
    fs.rmSync(dirOf(id), { recursive: true, force: true }); jobs.delete(id);
  }

  return { makeClean, scanDav, listDay, find, startPlay, stopPlay, createEvidence, list, verify, makeMp4, filePath, remove, custody, custodyLog, storage, hasFfmpeg, idOk, readManifest, safePath, cfg };
}
module.exports = { createPlayback };
