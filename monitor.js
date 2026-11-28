'use strict';
/*
 * Pemantauan NVR Dahua: status kamera, status rekaman per channel, kesehatan HDD, jam NVR.
 * Tiap sampel disimpan 1 baris JSON per NVR di data/monitor/YYYY-MM.jsonl
 *   {t, n, up, cs, d, o, e}
 *   cs : 1 huruf per channel -> R merekam | N terhubung tapi tidak merekam | O kamera offline
 *                              D tidak dipantau/tidak dipasang | X NVR tidak terjangkau | ? tidak diketahui
 *   d  : disk [[nama, level(0/1/2), suhuC|null, terpakai%|null, kapasitasGB]]
 *   o  : selisih jam NVR terhadap server (detik)
 */
const fs = require('fs');
const path = require('path');
const { httpGetAuth } = require('./nvrhttp');

const pad = (n) => String(n).padStart(2, '0');
const LEVEL = ['ok', 'warn', 'crit'];

// ---------- util ----------
function parseSkip(str, max) {
  const s = new Set();
  String(str || '').split(',').forEach((p) => {
    const m = /^\s*(\d+)\s*(?:-\s*(\d+))?\s*$/.exec(p); if (!m) return;
    const a = +m[1], b = m[2] ? +m[2] : a;
    for (let i = Math.max(1, a); i <= Math.min(b, max); i++) s.add(i);
  });
  return s;
}
function kv(body) {
  const o = {};
  String(body).split(/\r?\n/).forEach((l) => { const i = l.indexOf('='); if (i > 0) o[l.slice(0, i).trim()] = l.slice(i + 1).trim(); });
  return o;
}
function parseDahuaTime(s) { // "2011-7-3 21:02:32" = waktu dinding NVR
  const m = /(\d{4})-(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{1,2}):(\d{1,2})/.exec(s || '');
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null; // ms sebagai "UTC semu"
}
const wallNow = () => { const d = new Date(); return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()); };
const fmtWall = (ms) => { const d = new Date(ms); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}%20${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`; };
const monthKey = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; };

class ApiError extends Error {
  constructor(kind, msg, status) { super(msg); this.kind = kind; this.status = status || 0; }
}
function netMsg(e) {
  const m = { ECONNREFUSED: 'Ditolak: tidak ada layanan web di port NVR', ETIMEDOUT: 'Waktu habis: NVR tidak menjawab', EHOSTUNREACH: 'IP NVR tidak terjangkau',
    ENETUNREACH: 'IP NVR tidak terjangkau', ECONNRESET: 'Koneksi diputus NVR', EALGO: e.message };
  return m[e.code] || ('Gagal: ' + (e.code || e.message));
}
const unwrap = (j) => (j && j.params && typeof j.params === 'object' && !Array.isArray(j.params) ? j.params : j) || {};

async function call(nvr, method, pth, body, timeoutMs) {
  let r;
  try {
    r = await httpGetAuth(nvr.host, nvr.httpPort || 80, pth, nvr.user, nvr.pass, {
      method, body: body === undefined ? null : JSON.stringify(body), timeout: timeoutMs || 8000,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    });
  } catch (e) { throw new ApiError('net', netMsg(e)); }
  if (r.status === 401) throw new ApiError('auth', 'Login ditolak NVR (cek user/password dan izin akun)', 401);
  if (r.status >= 400) throw new ApiError('unsupported', `HTTP ${r.status}`, r.status);
  if (r.status !== 200) throw new ApiError('http', `HTTP ${r.status}`, r.status);
  return r.body;
}
const callJson = async (nvr, method, pth, body) => {
  const t = await call(nvr, method, pth, body);
  try { return unwrap(JSON.parse(t)); } catch { throw new ApiError('parse', 'Jawaban NVR bukan JSON'); }
};

// ---------- pengambilan data dari NVR ----------
async function getCameraStates(nvr) {
  const j = await callJson(nvr, 'POST', '/cgi-bin/api/LogicDeviceManager/getCameraState', { uniqueChannels: [-1] });
  const states = Array.isArray(j.states) ? j.states : [];
  const zeroBased = states.some((s) => s.channel === 0);
  const out = {};
  states.forEach((s) => { out[s.channel + (zeroBased ? 1 : 0)] = { conn: s.connectionState, err: s.errorMessage || '' }; });
  return out;
}
async function getRecordStates(nvr) {
  const j = await callJson(nvr, 'POST', '/cgi-bin/api/recordManager/getStateAll', {});
  const arr = Array.isArray(j.state) ? j.state : [];
  const out = {};
  arr.forEach((s, i) => { const st = s && (s.Main ? s.Main.State : s.State); out[i + 1] = !!(st && +st !== 0); });
  return out;
}
// cadangan untuk firmware tanpa getStateAll: ada file rekaman dalam N menit terakhir?
async function hasRecentFile(nvr, ch, nvrWallMs, minutes) {
  const created = kv(await call(nvr, 'GET', '/cgi-bin/mediaFileFind.cgi?action=factory.create'));
  const id = created.result; if (!id) throw new ApiError('parse', 'mediaFileFind tidak memberi object');
  const base = '/cgi-bin/mediaFileFind.cgi?action=';
  try {
    await call(nvr, 'GET', `${base}findFile&object=${id}&condition.Channel=${ch}&condition.StartTime=${fmtWall(nvrWallMs - minutes * 60000)}&condition.EndTime=${fmtWall(nvrWallMs)}&condition.Types[0]=dav`);
    const r = kv(await call(nvr, 'GET', `${base}findNextFile&object=${id}&count=1`));
    return +r.found > 0;
  } finally {
    await call(nvr, 'GET', `${base}close&object=${id}`).catch(() => {});
    await call(nvr, 'GET', `${base}destroy&object=${id}`).catch(() => {});
  }
}
async function getRecordStatesFallback(nvr, channels, connected, nvrWallMs, window) {
  const out = {}; const list = channels.filter((c) => connected[c]);
  let i = 0;
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (i < list.length) { const ch = list[i++]; try { out[ch] = await hasRecentFile(nvr, ch, nvrWallMs, window); } catch { /* tidak diketahui */ } }
  }));
  return out;
}

// file rekaman pertama dalam rentang (waktu dinding NVR) -> ms "UTC semu" atau null bila tidak ada
async function firstFile(nvr, ch, fromWall, toWall) {
  const created = kv(await call(nvr, 'GET', '/cgi-bin/mediaFileFind.cgi?action=factory.create', undefined, 30000));
  const id = created.result; if (!id) throw new ApiError('parse', 'mediaFileFind tidak memberi object');
  const base = '/cgi-bin/mediaFileFind.cgi?action=';
  try {
    await call(nvr, 'GET', `${base}findFile&object=${id}&condition.Channel=${ch}&condition.StartTime=${fmtWall(fromWall)}&condition.EndTime=${fmtWall(toWall)}&condition.Types[0]=dav`, undefined, 30000);
    const r = kv(await call(nvr, 'GET', `${base}findNextFile&object=${id}&count=1`, undefined, 30000));
    if (!(+r.found > 0)) return null;
    const t = parseDahuaTime(r['items[0].StartTime']);
    return t === null ? fromWall : t;
  } finally {
    await call(nvr, 'GET', `${base}close&object=${id}`, undefined, 15000).catch(() => {});
    await call(nvr, 'GET', `${base}destroy&object=${id}`, undefined, 15000).catch(() => {});
  }
}
const dayStr = (wallMs) => { const d = new Date(wallMs); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };
const dayStart = (str) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str); return Date.UTC(+m[1], +m[2] - 1, +m[3]); };

const num = (x) => (x === undefined || x === null || x === '' || isNaN(+x) ? null : +x);
async function getDisks(nvr) {
  try {
    const j = await callJson(nvr, 'POST', '/cgi-bin/api/StorageDeviceManager/getDeviceInfos', { volume: 'PhysicalVolume' });
    const dev = Array.isArray(j.device) ? j.device : [];
    return dev.filter((d) => d.Media !== 'CDROM').map((d) => {
      const parts = Array.isArray(d.Partitions) ? d.Partitions : [];
      return { name: d.Name, model: d.Module || '', serial: d.SerialNo || '', state: d.State || '', tempC: num(d.Temperature),
        capacity: num(d.Capacity) || 0, total: parts.reduce((a, p) => a + (num(p.Total) || 0), 0), remain: parts.reduce((a, p) => a + (num(p.Remain) || 0), 0),
        fs: (parts[0] && parts[0].FileSystem) || '', partErr: parts.some((p) => p.IsError === true), pdc: d.PreDiskCheck || '', media: d.Media || '' };
    });
  } catch (e) { if (e.kind === 'auth' || e.kind === 'net') throw e; }
  const k = kv(await call(nvr, 'GET', '/cgi-bin/storageDevice.cgi?action=getDeviceAllInfo'));
  const map = {};
  Object.entries(k).forEach(([key, v]) => {
    let m = /^list\.info\[(\d+)\]\.(Name|State)$/.exec(key);
    if (m) { (map[m[1]] = map[m[1]] || { parts: {} })[m[2].toLowerCase()] = v; return; }
    m = /^list\.info\[(\d+)\]\.Detail\[(\d+)\]\.(TotalBytes|UsedBytes|IsError)$/.exec(key);
    if (m) { const o = (map[m[1]] = map[m[1]] || { parts: {} }); (o.parts[m[2]] = o.parts[m[2]] || {})[m[3]] = v; }
  });
  return Object.values(map).map((o) => {
    const parts = Object.values(o.parts);
    const total = parts.reduce((a, p) => a + (num(p.TotalBytes) || 0), 0), used = parts.reduce((a, p) => a + (num(p.UsedBytes) || 0), 0);
    return { name: o.name || '', model: '', serial: '', state: o.state || '', tempC: null, capacity: total, total, remain: Math.max(0, total - used), fs: '',
      partErr: parts.some((p) => String(p.IsError) === 'true'), pdc: '', media: 'DISK' };
  });
}
function evalDisk(d) {
  let level = 0; const why = [];
  const bump = (l, t) => { level = Math.max(level, l); why.push(t); };
  if (['Error', 'Fatal', 'Offline', 'WriteError', 'Faulty', 'Removed', 'WantReplacement'].includes(d.state)) bump(2, 'Status disk: ' + d.state);
  else if (['Initializing', 'Rebuilding', 'Sync'].includes(d.state)) bump(1, 'Status disk: ' + d.state);
  if (d.partErr) bump(2, 'Sistem file bermasalah');
  if (['Error', 'Willfail', 'Fail', 'Checkfail'].includes(d.pdc)) bump(2, 'Pemeriksaan kesehatan (SMART ringkas): ' + d.pdc);
  else if (d.pdc === 'Warn') bump(1, 'Pemeriksaan kesehatan (SMART ringkas): peringatan');
  if (d.tempC !== null) { if (d.tempC >= 60) bump(2, `Suhu ${d.tempC}°C (sangat panas)`); else if (d.tempC >= 50) bump(1, `Suhu ${d.tempC}°C (panas)`); }
  return { level, why };
}

// ---------- modul ----------
function createMonitor({ dataDir, getSettings, log, onCycle }) {
  const dir = path.join(dataDir, 'monitor');
  fs.mkdirSync(dir, { recursive: true });
  const latestFile = path.join(dir, 'latest.json');
  let latest = (() => { try { return JSON.parse(fs.readFileSync(latestFile, 'utf8')); } catch { return {}; } })();
  let timer = null, polling = false;

  const interval = () => (getSettings().monitor && getSettings().monitor.intervalMin) || 15;
  const nvrById = (id) => getSettings().nvrs.find((x) => x.id === +id);
  const monitored = () => getSettings().nvrs.filter((x) => x.monitor !== false);

  async function pollNvr(nvr) {
    const channels = Array.from({ length: nvr.channels }, (_, i) => i + 1);
    const skip = parseSkip(nvr.skip, nvr.channels);
    const t = Date.now();
    const lt = { t, up: false, error: '', warnings: [], disks: [], cams: [], offsetSec: null, deviceType: '', serial: '', totalRun: null, notes: [] };
    let nvrWall = null;

    // 1) NVR terjangkau? (jam NVR); ulangi sekali bila gagal agar tidak ada alarm palsu
    for (let attempt = 0; attempt < 2 && nvrWall === null && !lt.up; attempt++) {
      try {
        const k = kv(await call(nvr, 'GET', '/cgi-bin/global.cgi?action=getCurrentTime'));
        lt.up = true; lt.error = ''; nvrWall = parseDahuaTime(k.result);
        if (nvrWall !== null) lt.offsetSec = Math.round((nvrWall - wallNow()) / 1000);
      } catch (e) {
        lt.error = e.message;
        if (e.kind === 'auth') { lt.up = true; lt.authFail = true; break; }
        if (e.kind === 'unsupported') { lt.up = true; break; } // NVR menjawab, hanya perintah ini yang tidak ada
        if (attempt === 0) await new Promise((r) => setTimeout(r, 4000));
      }
    }
    const sample = { t, n: nvr.id, up: lt.up ? 1 : 0, cs: '', d: [], o: lt.offsetSec };
    if (!lt.up) {
      sample.cs = 'X'.repeat(nvr.channels);
      lt.warnings.push({ level: 2, text: 'NVR tidak terjangkau: ' + lt.error });
      return { sample, lt };
    }
    if (lt.authFail) {
      sample.cs = '?'.repeat(nvr.channels);
      lt.warnings.push({ level: 2, text: lt.error + '. Data tidak bisa dibaca.' });
      return { sample, lt };
    }

    // 2) info sistem (opsional)
    try { const k = kv(await call(nvr, 'GET', '/cgi-bin/magicBox.cgi?action=getSystemInfo')); lt.serial = k.serialNumber || ''; lt.deviceType = k.deviceType || ''; } catch { /* opsional */ }
    try { const body = await call(nvr, 'GET', '/cgi-bin/magicBox.cgi?action=getSystemInfoNew'); const m = /TotalRunTime\s*[=:]\s*"?(\d+)/.exec(body); if (m) lt.totalRun = +m[1]; } catch { /* opsional */ }

    // 3) status koneksi kamera dan status rekaman
    let conn = null, rec = null;
    try { conn = await getCameraStates(nvr); } catch (e) { lt.notes.push('Status kamera tidak bisa dibaca: ' + e.message); }
    try { rec = await getRecordStates(nvr); } catch (e) {
      lt.notes.push('Status rekaman langsung tidak tersedia (' + e.message + '); memakai pencarian file rekaman 20 menit terakhir.');
      try {
        const connected = {}; channels.forEach((c) => { connected[c] = !conn || (conn[c] && conn[c].conn === 'Connected'); });
        rec = await getRecordStatesFallback(nvr, channels, connected, nvrWall === null ? wallNow() : nvrWall, 20);
      } catch { rec = null; }
    }
    const names = nvr.names || {};
    const codes = channels.map((ch) => {
      const c = conn && conn[ch], r = rec ? rec[ch] : undefined;
      let code;
      if (skip.has(ch)) code = 'D';
      else if (c && ['Empty', 'Disable'].includes(c.conn)) code = 'D';
      else if (c && c.conn !== 'Connected') code = 'O';
      else if (r === true) code = 'R';
      else if (r === false) code = c ? 'N' : '?';
      else code = c ? '?' : '?';
      lt.cams.push({ ch, name: names[ch] || `Kamera ${ch}`, code, conn: c ? c.conn : '', err: c ? c.err : '' });
      return code;
    });
    sample.cs = codes.join('');

    // 4) HDD
    try {
      const disks = await getDisks(nvr);
      lt.disks = disks.map((d) => Object.assign(d, evalDisk(d)));
      sample.d = lt.disks.map((d) => [d.name, d.level, d.tempC, d.total ? Math.round(((d.total - d.remain) / d.total) * 100) : null, Math.round(d.capacity / 1e9)]);
      if (!disks.length) lt.warnings.push({ level: 2, text: 'Tidak ada HDD terdeteksi di NVR' });
    } catch (e) { lt.notes.push('Info HDD tidak bisa dibaca: ' + e.message); }

    // 5) peringatan
    lt.disks.forEach((d) => d.why.forEach((w) => lt.warnings.push({ level: d.level, text: `${d.name}: ${w}` })));
    if (lt.offsetSec !== null && Math.abs(lt.offsetSec) > 120)
      lt.warnings.push({ level: Math.abs(lt.offsetSec) > 900 ? 2 : 1, text: `Jam NVR berbeda ${Math.round(lt.offsetSec / 60 * 10) / 10} menit dari server${Math.abs(lt.offsetSec) >= 1800 ? ' (mungkin zona waktu berbeda)' : ''}` });
    const off = lt.cams.filter((c) => c.code === 'O');
    if (off.length) lt.warnings.push({ level: 1, text: `${off.length} kamera offline: ` + off.slice(0, 6).map((c) => `${c.name}${c.err ? ' (' + c.err + ')' : ''}`).join(', ') + (off.length > 6 ? ' ...' : '') });
    if (nvr.recMode !== 'motion') {
      const nr = lt.cams.filter((c) => c.code === 'N');
      if (nr.length) lt.warnings.push({ level: 1, text: `${nr.length} kamera terhubung tetapi tidak merekam: ` + nr.slice(0, 6).map((c) => c.name).join(', ') + (nr.length > 6 ? ' ...' : '') });
    }
    return { sample, lt };
  }

  function save(results) {
    results.forEach(({ sample, lt, nvr }) => {
      sample.i = interval(); // interval saat sampel dicatat; dipakai agar riwayat tetap benar jika interval diganti
      fs.appendFileSync(path.join(dir, monthKey(sample.t) + '.jsonl'), JSON.stringify(sample) + '\n');
      lt.level = lt.warnings.reduce((m, w) => Math.max(m, w.level), 0);
      latest[nvr.id] = lt;
    });
    fs.writeFileSync(latestFile + '.tmp', JSON.stringify(latest)); fs.renameSync(latestFile + '.tmp', latestFile);
  }

  async function pollAll() {
    if (polling) return { skipped: true };
    polling = true;
    try {
      const list = monitored();
      const res = await Promise.all(list.map(async (nvr) => {
        try { const r = await pollNvr(nvr); r.nvr = nvr; return r; }
        catch (e) { log('[monitor] gagal memeriksa ' + nvr.name + ': ' + e.message); return null; }
      }));
      const ok = res.filter(Boolean); save(ok);
      if (onCycle) try { onCycle(); } catch (e) { log('[monitor] ' + e.message); }
      ok.forEach((r) => { if (!r.lt.up || r.lt.level >= 2) log(`[monitor] ${r.nvr.name}: ${r.lt.warnings.map((w) => w.text).join(' | ') || 'OK'}`); });
      return { results: ok.map((r) => ({ nvr: r.nvr.name, up: r.lt.up, level: LEVEL[r.lt.level], warnings: r.lt.warnings.map((w) => w.text), notes: r.lt.notes })) };
    } finally { polling = false; }
  }

  function schedule() {
    clearTimeout(timer);
    const iv = interval() * 60000, now = Date.now(), next = Math.ceil((now + 1000) / iv) * iv;
    timer = setTimeout(async () => { try { await pollAll(); } catch (e) { log('[monitor] ' + e.message); } schedule(); }, next - now);
    timer.unref && timer.unref();
  }
  function prune() {
    const cutoff = Date.now() - 400 * 864e5;
    fs.readdirSync(dir).forEach((f) => { const m = /^(\d{4})-(\d{2})\.jsonl$/.exec(f); if (m && new Date(+m[1], +m[2], 1).getTime() < cutoff) { try { fs.unlinkSync(path.join(dir, f)); } catch {} } });
  }
  function start() {
    prune(); schedule(); startRec();
    const t0 = setTimeout(() => pollAll().catch((e) => log('[monitor] ' + e.message)), 8000); t0.unref && t0.unref();
    setInterval(prune, 864e5).unref();
  }

  // ---------- hari rekaman per channel ----------
  const REC_DAYS = 90; // jendela pembacaan per hari (rekaman tertua tetap dicari sampai 400 hari)
  const recFile = path.join(dir, 'recdays.json');
  let rec = (() => { try { return JSON.parse(fs.readFileSync(recFile, 'utf8')); } catch { return {}; } })();
  let recBusy = false, recProg = null, recTimer = null, recRetries = 0;
  const saveRec = () => { try { fs.writeFileSync(recFile + '.tmp', JSON.stringify(rec)); fs.renameSync(recFile + '.tmp', recFile); } catch (e) { log('[rekaman] ' + e.message); } };

  // Pengisian awal mundur sampai rekaman tertua; sesudahnya hanya hari ini dan kemarin yang dicek ulang.
  async function refreshRecDays() {
    if (recBusy) return { skipped: true };
    recBusy = true; recProg = { done: 0, total: 0, nvr: '' };
    let needRetry = false;
    try {
      for (const nvr of monitored()) {
        recProg.nvr = nvr.name;
        let wall;
        try { wall = parseDahuaTime(kv(await call(nvr, 'GET', '/cgi-bin/global.cgi?action=getCurrentTime')).result); } catch (e) { log(`[rekaman] ${nvr.name}: ${e.message}`); continue; }
        if (wall === null) wall = wallNow();
        const store = (rec[nvr.id] = rec[nvr.id] || { ch: {} }), skip = parseSkip(nvr.skip, nvr.channels);
        const today = dayStr(wall), yesterday = dayStr(wall - 864e5), floor = dayStr(wall - 400 * 864e5), floorRead = dayStr(wall - (REC_DAYS - 1) * 864e5);
        const chans = Array.from({ length: nvr.channels }, (_, i) => i + 1).filter((c) => !skip.has(c));
        recProg.total += chans.length;
        let i = 0, failedDays = 0, firstErr = '', okAny = false;
        const query = async (ch, a, b) => { // satu kali coba ulang; kegagalan tidak boleh menghentikan hari-hari lain
          try { return await firstFile(nvr, ch, a, b); } catch (e1) {
            await new Promise((r) => setTimeout(r, 1500));
            try { return await firstFile(nvr, ch, a, b); } catch (e2) { throw e2; }
          }
        };
        await Promise.all(Array.from({ length: 2 }, async () => {
          while (i < chans.length) {
            const ch = chans[i++], cs = (store.ch[ch] = store.ch[ch] || { oldest: null, d: {} });
            let first;
            try { first = await query(ch, wall - 400 * 864e5, wall); okAny = true; } catch (e) { failedDays++; if (!firstErr) firstErr = `ch ${ch}: ${e.message}`; recProg.done++; continue; }
            cs.oldest = first === null ? null : dayStr(first);
            const from = cs.oldest ? (cs.oldest > floorRead ? cs.oldest : floorRead) : yesterday;
            for (let t = dayStart(from); dayStr(t) <= today; t += 864e5) {
              const ds = dayStr(t);
              if (cs.d[ds] !== undefined && ds < yesterday) continue; // hari lampau yang sudah tercatat tidak berubah
              try { cs.d[ds] = (await query(ch, t, t + 864e5 - 1000)) !== null ? 1 : 0; okAny = true; }
              catch (e) { failedDays++; if (!firstErr) firstErr = `ch ${ch}, ${ds}: ${e.message}`; } // hari ini dibiarkan "belum diketahui", dicoba lagi nanti
            }
            Object.keys(cs.d).forEach((k) => { if (k < floor) delete cs.d[k]; });
            recProg.done++;
          }
        }));
        store.fail = failedDays ? { days: failedDays, first: firstErr } : null;
        if (failedDays) { log(`[rekaman] ${nvr.name}: ${failedDays} pembacaan gagal (${firstErr}); akan dicoba lagi`); needRetry = true; }
        if (okAny) { store.t = Date.now(); store.wall = wall; saveRec(); }
      }
      return { ok: true };
    } finally {
      recBusy = false; recProg = null;
      // hari yang gagal dibaca dicoba lagi 10 menit kemudian (maksimal 6 kali berturut-turut)
      if (needRetry && recRetries < 6) { recRetries++; const t = setTimeout(() => refreshRecDays().catch((e) => log('[rekaman] ' + e.message)), 10 * 60000); t.unref && t.unref(); } else if (!needRetry) recRetries = 0;
    }
  }
  function scheduleRec() {
    clearTimeout(recTimer);
    const n = new Date(); const next = new Date(n.getFullYear(), n.getMonth(), n.getDate(), 3, 30, 0); if (next <= n) next.setDate(next.getDate() + 1);
    recTimer = setTimeout(async () => { try { await refreshRecDays(); } catch (e) { log('[rekaman] ' + e.message); } scheduleRec(); }, next - n);
    recTimer.unref && recTimer.unref();
  }
  function startRec() {
    scheduleRec();
    const stale = monitored().some((n) => !rec[n.id] || !rec[n.id].t || Date.now() - rec[n.id].t > 26 * 36e5);
    if (stale) { const t0 = setTimeout(() => refreshRecDays().catch((e) => log('[rekaman] ' + e.message)), 45000); t0.unref && t0.unref(); }
  }
  function recSummary(nvr, mStart, mEnd) {
    const st = rec[nvr.id]; if (!st || !st.t) return null;
    const today = dayStr(st.wall), skip = parseSkip(nvr.skip, nvr.channels);
    const my = new Date(mStart).getFullYear(), mm = new Date(mStart).getMonth(), mDays = [];
    for (let d = 1, n = new Date(my, mm + 1, 0).getDate(); d <= n; d++) mDays.push(`${my}-${pad(mm + 1)}-${pad(d)}`);
    const cams = [];
    for (let ch = 1; ch <= nvr.channels; ch++) {
      if (skip.has(ch)) continue;
      const cs = st.ch[ch]; const name = (nvr.names || {})[ch] || `Kamera ${ch}`;
      if (!cs) { cams.push({ ch, name, unknown: true }); continue; }
      const keys = Object.keys(cs.d).sort(), within = mDays.filter((d) => d <= today);
      const span = cs.oldest ? Math.round((dayStart(today) - dayStart(cs.oldest)) / 864e5) + 1 : 0;
      const from120 = dayStr(dayStart(today) - (REC_DAYS - 1) * 864e5);
      const k120 = keys.filter((k) => k >= from120), inSpan = k120.filter((k) => cs.oldest && k >= cs.oldest);
      const win0 = cs.oldest && cs.oldest > from120 ? cs.oldest : from120; let unknown = 0;
      if (cs.oldest) for (let t = dayStart(win0); dayStr(t) <= today; t += 864e5) if (cs.d[dayStr(t)] === undefined) unknown++;
      const months = [], ty = +today.slice(0, 4), tmo = +today.slice(5, 7) - 1;
      for (let k = 3; k >= 0; k--) {
        const dt = new Date(ty, tmo - k, 1), y = dt.getFullYear(), m = dt.getMonth(), n = new Date(y, m + 1, 0).getDate(); let str = '';
        for (let d = 1; d <= 31; d++) {
          if (d > n) { str += ' '; continue; }
          const ds = `${y}-${pad(m + 1)}-${pad(d)}`; if (ds > today) { str += 'x'; continue; }
          const v = cs.d[ds]; str += v === 1 ? '1' : v === 0 ? '0' : '-';
        }
        months.push({ key: `${y}-${pad(m + 1)}`, days: n, s: str });
      }
      cams.push({ ch, name, oldest: cs.oldest, spanDays: span, daysWith: k120.filter((k) => cs.d[k] === 1).length, gapDays: inSpan.filter((k) => cs.d[k] === 0).length,
        monthWith: within.filter((d) => cs.d[d] === 1).length, monthKnown: within.filter((d) => cs.d[d] !== undefined).length, monthDays: within.length, unknownDays: unknown, months });
    }
    return { asOf: st.t, today, fail: st.fail || null, cams };
  }
  function recdays() {
    return { busy: recBusy, progress: recProg, nvrs: monitored().map((nvr) => { const s = recSummary(nvr, new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime(), new Date(new Date().getFullYear(), new Date().getMonth() + 1, 1).getTime()); return { id: nvr.id, name: nvr.name, asOf: s ? s.asOf : null, fail: s ? s.fail : null, cams: s ? s.cams : [] }; }) };
  }

  // ---------- baca riwayat ----------
  function readSamples(nvrId, fromMs, toMs) {
    const out = [];
    const d = new Date(fromMs); d.setDate(1); d.setHours(0, 0, 0, 0);
    while (d.getTime() <= toMs) {
      const f = path.join(dir, monthKey(d.getTime()) + '.jsonl');
      if (fs.existsSync(f)) fs.readFileSync(f, 'utf8').split('\n').forEach((l) => {
        if (!l) return; try { const s = JSON.parse(l); if (s.n === nvrId && s.t >= fromMs && s.t < toMs) out.push(s); } catch { /* baris rusak */ }
      });
      d.setMonth(d.getMonth() + 1);
    }
    return out.sort((a, b) => a.t - b.t);
  }
  // Kisi tetap 5 menit (pembagi semua interval yang diizinkan). Tiap sampel mengisi sebanyak interval-nya sendiri,
  // sehingga mengganti interval tidak merusak riwayat. Sampel yang lebih baru menimpa yang lama.
  const G = 5;
  function slotted(samples, startMs, slots) {
    const arr = new Array(slots).fill(null);
    samples.slice().sort((a, b) => a.t - b.t).forEach((s) => {
      const i0 = Math.floor((s.t - startMs) / (G * 60000)), n = Math.max(1, Math.round((s.i || 15) / G));
      for (let k = 0; k < n; k++) { const i = i0 + k; if (i >= 0 && i < slots) arr[i] = s; }
    });
    return arr;
  }
  function stats(str, recMode) {
    const c = { R: 0, N: 0, O: 0, X: 0, '?': 0, D: 0, '-': 0 };
    for (const ch of str) c[ch] = (c[ch] || 0) + 1;
    const good = recMode === 'motion' ? c.R + c.N : c.R;
    const denomRec = c.R + c.N + c.O + c.X, denomOn = c.R + c.N + c.O;
    return { c, recPct: denomRec ? (good / denomRec) * 100 : null, onlinePct: denomOn ? ((c.R + c.N) / denomOn) * 100 : null, monitored: denomRec };
  }
  const isBad = (ch, recMode) => ch === 'O' || ch === 'X' || (ch === 'N' && recMode !== 'motion');
  function incidents(str, recMode, iv, startMs, ch, name) {
    const out = []; let i = 0;
    while (i < str.length) {
      if (!isBad(str[i], recMode)) { i++; continue; }
      let j = i; while (j < str.length && isBad(str[j], recMode)) j++;
      const seg = str.slice(i, j);
      const kind = /^N+$/.test(seg) ? 'Tidak merekam' : /^X+$/.test(seg) ? 'NVR tidak terjangkau' : seg.includes('O') ? 'Kamera offline' : 'Gangguan';
      out.push({ ch, name, startMs: startMs + i * iv * 60000, durMin: (j - i) * iv, kind });
      i = j;
    }
    return out;
  }

  function day(nvrId, dateStr) {
    const nvr = nvrById(nvrId); if (!nvr) return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || ''); if (!m) return null;
    const start = new Date(+m[1], +m[2] - 1, +m[3]).getTime(), end = start + 864e5;
    const iv = interval(), slots = Math.round(1440 / G);
    const raw = readSamples(nvr.id, start - 36e5, end);
    const sl = slotted(raw, start, slots);
    const rows = Array.from({ length: nvr.channels }, (_, i) => {
      const s = sl.map((x) => (x ? (x.cs[i] || '-') : '-')).join('');
      return { ch: i + 1, name: (nvr.names || {})[i + 1] || `Kamera ${i + 1}`, s, stat: stats(s, nvr.recMode) };
    });
    const u = sl.map((x) => (x ? (x.up ? '1' : '0') : '-')).join('');
    const present = sl.filter(Boolean).length;
    return { nvr: { id: nvr.id, name: nvr.name, recMode: nvr.recMode || 'continuous' }, date: dateStr, interval: G, checkInterval: iv, slots, start, channels: rows, u,
      nvrUpPct: present ? (u.split('1').length - 1) / present * 100 : null, samples: raw.filter((x) => x.t >= start && x.t < end).length, coveredMin: present * G, expectedMin: 1440 };
  }

  function health() {
    return getSettings().nvrs.map((n) => {
      const l = latest[n.id] || null;
      return { id: n.id, name: n.name, host: n.host, monitor: n.monitor !== false, recMode: n.recMode || 'continuous', channels: n.channels, latest: l };
    });
  }

  function report(monthStr, nvrIds) {
    const mm = /^(\d{4})-(\d{2})$/.exec(monthStr || ''); if (!mm) return null;
    const mStart = new Date(+mm[1], +mm[2] - 1, 1).getTime(), mEnd = new Date(+mm[1], +mm[2], 1).getTime();
    const upTo = Math.min(Date.now(), mEnd), iv = interval();
    const slotsAll = Math.round((mEnd - mStart) / (G * 60000)), slotsExp = Math.max(1, Math.min(slotsAll, Math.ceil((upTo - mStart) / (G * 60000))));
    const list = getSettings().nvrs.filter((n) => (nvrIds === 'all' ? n.monitor !== false : nvrIds.includes(n.id)));
    const out = list.map((nvr) => {
      const sl = slotted(readSamples(nvr.id, mStart - 36e5, mEnd), mStart, slotsExp);
      const present = sl.filter(Boolean).length, up = sl.filter((x) => x && x.up).length;
      const cams = []; let allInc = []; const tot = { R: 0, N: 0, O: 0, X: 0 };
      for (let i = 0; i < nvr.channels; i++) {
        const s = sl.map((x) => (x ? (x.cs[i] || '-') : '-')).join('');
        const st = stats(s, nvr.recMode), name = (nvr.names || {})[i + 1] || `Kamera ${i + 1}`;
        const inc = incidents(s, nvr.recMode, G, mStart, i + 1, name); allInc = allInc.concat(inc);
        if (!st.monitored) continue;
        ['R', 'N', 'O', 'X'].forEach((k) => (tot[k] += st.c[k]));
        cams.push({ ch: i + 1, name, onlinePct: st.onlinePct, recPct: st.recPct, incidents: inc.length, longestMin: inc.reduce((a, b) => Math.max(a, b.durMin), 0),
          downMin: inc.reduce((a, b) => a + b.durMin, 0) });
      }
      const dm = {}; let maxOff = null;
      sl.forEach((x) => {
        if (!x) return;
        if (x.o !== null && x.o !== undefined) maxOff = maxOff === null ? Math.abs(x.o) : Math.max(maxOff, Math.abs(x.o));
        (x.d || []).forEach(([name, level, temp, usedPct]) => {
          const o = (dm[name] = dm[name] || { name, maxTemp: null, worst: 0, warnSamples: 0, usedPct: null });
          if (temp !== null && temp !== undefined) o.maxTemp = o.maxTemp === null ? temp : Math.max(o.maxTemp, temp);
          o.worst = Math.max(o.worst, level); if (level > 0) o.warnSamples++; if (usedPct !== null) o.usedPct = usedPct;
        });
      });
      const l = latest[nvr.id], ld = (l && l.disks) || [];
      const disks = Object.values(dm).map((d) => { const x = ld.find((y) => y.name === d.name); return Object.assign(d, { model: x ? x.model : '', capacityGB: x ? Math.round(x.capacity / 1e9) : null }); });
      const dn = tot.R + tot.N + tot.O, dr = tot.R + tot.N + tot.O + tot.X;
      return { id: nvr.id, name: nvr.name, host: nvr.host, recMode: nvr.recMode || 'continuous', channels: nvr.channels,
        coveragePct: (present / slotsExp) * 100, coveredMin: present * G, expectedMin: slotsExp * G,
        nvrUpPct: present ? (up / present) * 100 : null,
        avgOnlinePct: dn ? ((tot.R + tot.N) / dn) * 100 : null,
        avgRecPct: dr ? ((nvr.recMode === 'motion' ? tot.R + tot.N : tot.R) / dr) * 100 : null,
        cams, incidents: allInc.sort((a, b) => b.durMin - a.durMin).slice(0, 15), incidentCount: allInc.length,
        disks, maxClockOffsetSec: maxOff, recDays: recSummary(nvr, mStart, mEnd) };
    });
    return { month: monthStr, interval: iv, start: mStart, end: mEnd, partial: Date.now() < mEnd, generatedAt: Date.now(), nvrs: out };
  }

  return { start, pollAll, schedule, day, health, report, readSamples, refreshRecDays, startRec, recdays };
}

module.exports = { createMonitor, parseSkip };
