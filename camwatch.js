'use strict';
// Pemantauan kamera langsung (RTSP): cek berkala dengan DESCRIBE, simpan status, riwayat, dan temuan untuk alert.
const fs = require('fs');
const path = require('path');
const { probe: rtspProbe } = require('./rtspprobe');

function createCamWatch({ dataDir, getSettings, log, onCycle, probe = rtspProbe }) {
  const dir = path.join(dataDir, 'monitor'); fs.mkdirSync(dir, { recursive: true });
  const latestFile = path.join(dir, 'cams-latest.json'), eventsFile = path.join(dir, 'cams-events.jsonl');
  let latest = (() => { try { return JSON.parse(fs.readFileSync(latestFile, 'utf8')); } catch { return {}; } })();
  let timer = null, polling = false;
  const interval = () => ((getSettings().monitor && getSettings().monitor.intervalMin) || 15);
  const watched = () => (getSettings().cams || []).filter((c) => c.enabled !== false && c.watch !== false);
  const monthFile = (t) => { const d = new Date(t); return path.join(dir, `cams-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}.jsonl`); };
  const append = (f, o) => { try { fs.appendFileSync(f, JSON.stringify(o) + '\n'); } catch {} };

  async function check(c) {
    const t0 = Date.now();
    try {
      const u = new URL(c.url); u.username = ''; u.password = '';
      const r = await probe(u, c.user || '', c.pass || '', 6000);
      return { up: !!r.ok, auth: r.status === 401, msg: r.ok ? '' : r.msg, video: r.video || '', audio: r.audio || '', ms: Date.now() - t0 };
    } catch (e) {
      const m = e.code === 'ETIMEDOUT' ? 'tidak ada jawaban (timeout)' : e.code === 'ECONNREFUSED' ? 'koneksi ditolak (port RTSP tertutup)' : e.code === 'EHOSTUNREACH' || e.code === 'ENETUNREACH' ? 'host tidak terjangkau' : (e.message || e.code || 'gagal');
      return { up: false, auth: false, msg: m, video: '', audio: '', ms: Date.now() - t0 };
    }
  }

  async function pollAll() {
    if (polling) return { skipped: true };
    polling = true;
    try {
      const list = watched(), t = Date.now(), res = [];
      let i = 0;
      await Promise.all(Array.from({ length: Math.min(5, list.length) }, async () => {
        while (i < list.length) { const c = list[i++]; res.push([c, await check(c)]); }
      }));
      res.forEach(([c, r]) => {
        const old = latest[c.id];
        const changed = !old || old.up !== r.up;
        latest[c.id] = Object.assign({ t, since: changed ? t : old.since }, r);
        append(monthFile(t), { t, id: c.id, up: r.up ? 1 : 0 });
        if (changed && (old || !r.up)) { append(eventsFile, { t, id: c.id, name: c.name, up: r.up, msg: r.msg }); log(`[kamera] ${c.name}: ${r.up ? 'kembali terhubung' : 'tidak terjangkau - ' + r.msg}`); }
      });
      const ids = new Set(list.map((c) => c.id));
      Object.keys(latest).forEach((k) => { if (!ids.has(+k)) delete latest[k]; });
      fs.writeFileSync(latestFile + '.tmp', JSON.stringify(latest)); fs.renameSync(latestFile + '.tmp', latestFile);
      if (onCycle) try { onCycle(); } catch (e) { log('[kamera] ' + e.message); }
      return { checked: res.length };
    } finally { polling = false; }
  }
  function schedule() {
    clearTimeout(timer);
    const iv = interval() * 60000, now = Date.now(), next = Math.ceil((now + 1000) / iv) * iv + 40000; // 40 dtk setelah pengecekan NVR
    timer = setTimeout(async () => { try { await pollAll(); } catch (e) { log('[kamera] ' + e.message); } schedule(); }, next - now);
    timer.unref && timer.unref();
  }
  function start() {
    try { const ls = fs.readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean); if (ls.length > 2000) fs.writeFileSync(eventsFile, ls.slice(-1000).join('\n') + '\n'); } catch {}
    try { // buang berkas riwayat lebih tua dari 14 bulan
      const lim = Date.now() - 430 * 86400000;
      fs.readdirSync(dir).filter((f) => /^cams-\d{4}-\d{2}\.jsonl$/.test(f)).forEach((f) => { const [y, m] = f.slice(5, 12).split('-'); if (new Date(+y, +m, 1).getTime() < lim) fs.unlinkSync(path.join(dir, f)); });
    } catch {}
    schedule();
    const t0 = setTimeout(() => pollAll().catch((e) => log('[kamera] ' + e.message)), 15000); t0.unref && t0.unref();
  }

  // uptime (%) dari contoh pengecekan dalam N hari terakhir
  function uptime(days) {
    const from = Date.now() - days * 86400000, tot = {}, up = {};
    const files = new Set([monthFile(Date.now()), monthFile(from)]);
    files.forEach((f) => {
      let s = ''; try { s = fs.readFileSync(f, 'utf8'); } catch { return; }
      s.split('\n').forEach((l) => { if (!l) return; try { const o = JSON.parse(l); if (o.t >= from) { tot[o.id] = (tot[o.id] || 0) + 1; up[o.id] = (up[o.id] || 0) + (o.up ? 1 : 0); } } catch {} });
    });
    return (id) => (tot[id] ? Math.round((up[id] / tot[id]) * 1000) / 10 : null);
  }
  function view() {
    const u7 = uptime(7), u30 = uptime(30);
    return (getSettings().cams || []).map((c) => {
      const l = latest[c.id] || null, w = c.enabled !== false && c.watch !== false;
      return { id: c.id, name: c.name, host: (() => { try { return new URL(c.url).host; } catch { return ''; } })(), enabled: c.enabled !== false, watch: w, latest: w ? l : null, uptime7: u7(c.id), uptime30: u30(c.id) };
    });
  }
  function events(n = 50) {
    try { return fs.readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean).slice(-n).map((l) => JSON.parse(l)).reverse(); } catch { return []; }
  }
  // temuan untuk alert (kunci tetap per kamera)
  function findings() {
    const out = [];
    watched().forEach((c) => {
      const l = latest[c.id]; if (!l || l.up) return;
      out.push({ src: 'cam:' + c.id, group: 'Kamera langsung', key: `cam:${c.id}:down`, level: 2, t: l.t, text: `${c.name} tidak terhubung: ${l.msg}` });
    });
    return out;
  }
  const sourceTimes = () => { const o = {}; watched().forEach((c) => { if (latest[c.id]) o['cam:' + c.id] = latest[c.id].t; }); return o; };
  return { start, pollAll, schedule, view, events, findings, sourceTimes };
}
module.exports = { createCamWatch };
