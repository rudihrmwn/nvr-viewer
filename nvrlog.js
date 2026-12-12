'use strict';
/*
 * Log dan alarm dari NVR Dahua (hanya baca), lewat /cgi-bin/log.cgi (startFind, doFind, stopFind).
 * Disimpan sebagai salinan lokal: data/nvrlog/nvr<ID>.jsonl, satu baris per kejadian
 *   {k, ts, time, type, user, detail, cat, lv}
 *   ts   : waktu dinding NVR sebagai "UTC semu" (ms), dipakai untuk urut dan filter
 *   cat  : akun | alarm | penyimpanan | konfigurasi | sistem | rekaman | lain
 *   lv   : 0 info, 1 perhatian, 2 serius
 * Format log tiap model/firmware berbeda, jadi parser memakai semua field "items[n].xxx" apa adanya.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { httpGetAuth } = require('./nvrhttp');

const pad = (n) => String(n).padStart(2, '0');
const CATS = ['akun', 'alarm', 'penyimpanan', 'konfigurasi', 'sistem', 'rekaman', 'lain'];
const DEFAULT_ALERT_CATS = ['akun', 'alarm', 'penyimpanan', 'konfigurasi'];

function kv(body) {
  const o = {};
  String(body).split(/\r?\n/).forEach((l) => { const i = l.indexOf('='); if (i > 0) o[l.slice(0, i).trim()] = l.slice(i + 1).trim(); });
  return o;
}
function parseWall(s) {
  const m = /(\d{4})-(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{1,2}):(\d{1,2})/.exec(s || '');
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
}
const fmtWall = (ms) => { const d = new Date(ms); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`; };
const wallNow = () => { const d = new Date(); return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()); };
const enc = (ms) => encodeURIComponent(fmtWall(ms));

// "items[3].Detail.Data=abc" -> daftar objek {Detail.Data: 'abc'}
function parseItems(body) {
  const items = [];
  String(body).split(/\r?\n/).forEach((l) => {
    const m = /^items\[(\d+)\]\.(.+?)=(.*)$/.exec(l.trim()); if (!m) return;
    const o = items[+m[1]] = items[+m[1]] || {}; o[m[2]] = m[3];
  });
  return items.filter(Boolean);
}
function normalize(raw) {
  const time = raw.Time || raw.StartTime || raw.time || '';
  const type = raw.Type || raw.type || raw.LogType || '';
  const user = raw.User || raw.user || raw['Detail.User'] || raw.UserName || '';
  const skip = new Set(['Time', 'StartTime', 'time', 'Type', 'type', 'LogType', 'User', 'user', 'Detail.User', 'UserName']);
  const detail = Object.entries(raw).filter(([k, v]) => !skip.has(k) && v !== '').map(([k, v]) => (/^(Detail\.)?Data$/.test(k) ? v : `${k.replace(/^Detail\./, '')}: ${v}`)).join('; ');
  return { time, type, user, detail };
}

// Nomor kanal dari teks log (format beda tiap firmware): "Channel: 3", "CH3", "camera 2"
function extractCh(e) {
  const m = /\b(?:channel|chn|ch|camera|cam)\b\s*[:=#_-]?\s*(\d{1,3})\b/i.exec(`${e.type} ${e.detail}`);
  return m ? +m[1] : null;
}
function classify(e) {
  const t = `${e.type} ${e.detail}`.toLowerCase();
  const bad = /fail|denied|lock|wrong|invalid|error|forbid|gagal|abnormal|illegal|unauthor/.test(t);
  if (/login|logout|log in|log out|account|password|auth|user/.test(t)) return { cat: 'akun', lv: bad ? 1 : 0 };
  if (/disk|hdd|storage|raid|smart|format|sd card/.test(t)) return { cat: 'penyimpanan', lv: /error|fail|full|abnormal|no disk|bad|offline|lost/.test(t) ? 2 : 0 };
  if (/config|setup|setting|parameter|upgrade|firmware|import|export|default|restore|modify/.test(t)) return { cat: 'konfigurasi', lv: 1 };
  if (/alarm|motion|video ?loss|videoloss|tamper|ip conflict|conflict|disconnect|offline|event|mask|cross|intrusion/.test(t)) return { cat: 'alarm', lv: /loss|tamper|conflict|disconnect|offline/.test(t) ? 2 : 1 };
  if (/reboot|restart|shutdown|power|start ?up|ntp|dst|time|system/.test(t)) return { cat: 'sistem', lv: /reboot|restart|shutdown|abnormal/.test(t) ? 1 : 0 };
  if (/record|playback|download|backup|search|clear|delete|remove|lock file/.test(t)) return { cat: 'rekaman', lv: /clear|delete|remove/.test(t) ? 1 : 0 };
  return { cat: 'lain', lv: bad ? 1 : 0 };
}

class LogError extends Error { constructor(kind, msg) { super(msg); this.kind = kind; } }
async function get(nvr, pth, timeout) {
  let r;
  try { r = await httpGetAuth(nvr.host, nvr.httpPort || 80, pth, nvr.user, nvr.pass, { method: 'GET', body: null, timeout: timeout || 10000, headers: {} }); }
  catch (e) { throw new LogError('net', { ECONNREFUSED: 'Ditolak: tidak ada layanan web di port NVR', ETIMEDOUT: 'Waktu habis: NVR tidak menjawab', EHOSTUNREACH: 'IP NVR tidak terjangkau' }[e.code] || ('Gagal: ' + (e.code || e.message))); }
  if (r.status === 401) throw new LogError('auth', 'Login ditolak NVR (cek user/password dan izin akun)');
  if (r.status >= 400) throw new LogError('unsupported', `NVR menjawab HTTP ${r.status} untuk log.cgi (firmware mungkin tidak mendukung)`);
  return r.body;
}

// Ambil log NVR pada rentang waktu dinding [from,to] (ms "UTC semu"). raw=true: kembalikan jawaban mentah untuk diagnosis.
async function fetchLogs(nvr, from, to, max, raw) {
  const start = kv(await get(nvr, `/cgi-bin/log.cgi?action=startFind&condition.StartTime=${enc(from)}&condition.EndTime=${enc(to)}`));
  const token = start.token;
  if (!token) throw new LogError('unsupported', 'NVR tidak memberi token pencarian log');
  const out = []; let rawText = '';
  try {
    while (out.length < max) {
      const body = await get(nvr, `/cgi-bin/log.cgi?action=doFind&token=${encodeURIComponent(token)}&count=100`);
      if (raw) { rawText = body.slice(0, 4000); break; }
      const items = parseItems(body).map(normalize);
      out.push(...items);
      const found = +(kv(body).found || items.length);
      if (!items.length || found < 100) break;
    }
  } finally { try { await get(nvr, `/cgi-bin/log.cgi?action=stopFind&token=${encodeURIComponent(token)}`, 4000); } catch { /* abaikan */ } }
  return raw ? rawText : out.slice(0, max);
}

function createNvrLog({ dataDir, getSettings, log, notify, fetcher = fetchLogs }) {
  const dir = path.join(dataDir, 'nvrlog'); fs.mkdirSync(dir, { recursive: true });
  const file = (id) => path.join(dir, `nvr${id}.jsonl`);
  const stFile = path.join(dir, 'state.json');
  let st = (() => { try { return JSON.parse(fs.readFileSync(stFile, 'utf8')); } catch { return {}; } })();
  const saveSt = () => { try { fs.writeFileSync(stFile + '.tmp', JSON.stringify(st)); fs.renameSync(stFile + '.tmp', stFile); } catch { /* abaikan */ } };
  const cfg = () => Object.assign({ enabled: true, alertCats: DEFAULT_ALERT_CATS, retainDays: 60, chZero: false }, getSettings().nvrlog);
  const chOf = (e) => (e.ch === null || e.ch === undefined ? null : e.ch + (cfg().chZero ? 1 : 0));
  const baseUrl = () => String((getSettings().telegram || {}).baseUrl || '');
  const linkOf = (nvrId, e) => { const b = baseUrl(); if (!b) return ''; const c = chOf(e); return `${b}/playback?nvr=${nvrId}${c ? '&ch=' + c : ''}&at=${encodeURIComponent(e.time)}`; };
  const nvrs = () => getSettings().nvrs.filter((x) => x.monitor !== false && (x.brand || 'dahua') === 'dahua');
  let timer = null, busy = false;

  const keyOf = (e) => crypto.createHash('sha1').update([e.time, e.type, e.user, e.detail].join('\u0001')).digest('hex').slice(0, 16);
  const readAll = (id) => { try { return fs.readFileSync(file(id), 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };

  async function pollNvr(nvr, opts) {
    const id = nvr.id, s = st[id] = st[id] || {};
    const now = wallNow(), first = !s.lastTs;
    const from = Math.max(first ? now - 86400000 : s.lastTs - 5 * 60000, now - 7 * 86400000);
    let list;
    try { list = await fetcher(nvr, from, now + 3600000, 3000); }
    catch (e) { s.error = e.message; s.errT = Date.now(); saveSt(); return { error: e.message, added: 0 }; }
    s.error = ''; s.okT = Date.now();
    const seen = new Set(readAll(id).slice(-6000).map((e) => e.k)), fresh = [];
    list.forEach((raw) => {
      const ts = parseWall(raw.time); if (ts === null) return;
      const e = Object.assign({ ts }, raw), k = keyOf(e); if (seen.has(k)) return; seen.add(k);
      Object.assign(e, classify(e), { k, ch: extractCh(e) }); fresh.push(e);
    });
    fresh.sort((a, b) => a.ts - b.ts);
    if (fresh.length) {
      try { fs.appendFileSync(file(id), fresh.map((e) => JSON.stringify(e)).join('\n') + '\n'); } catch (e) { log('[nvrlog] gagal simpan: ' + e.message); }
      s.lastTs = Math.max(s.lastTs || 0, fresh[fresh.length - 1].ts);
    } else if (first) s.lastTs = now - 60000;
    saveSt();
    // alert hanya untuk kejadian baru (bukan pemuatan pertama) dan yang masih baru (<2 jam)
    if (!first && !(opts && opts.quiet) && notify) {
      const mu = (getSettings().telegram || {}).mute || {};
      if ((Array.isArray(mu.sources) && mu.sources.includes('nvr:' + id)) || (mu.items && Array.isArray(mu.items['nvr:' + id]) && mu.items['nvr:' + id].includes('log'))) return { added: fresh.length };
      const cats = cfg().alertCats || [];
      const hot = fresh.filter((e) => e.lv >= 1 && cats.includes(e.cat) && now - e.ts < 2 * 3600000);
      if (hot.length) {
        const esc = (x) => String(x).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
        const L = [`<b>Log NVR ${esc(nvr.name)}</b>`];
        hot.slice(0, 10).forEach((e) => L.push(`${e.lv >= 2 ? '🔴' : '🟠'} ${esc(e.time.slice(11, 16))} [${esc(e.cat)}] ${esc(e.type)}${e.user ? ' · ' + esc(e.user) : ''}${e.detail ? ' · ' + esc(e.detail.slice(0, 120)) : ''}${linkOf(nvr.id, e) ? ` · <a href="${esc(linkOf(nvr.id, e)).replace(/"/g, '&quot;')}">▶ Rekaman</a>` : ''}`));
        if (hot.length > 10) L.push(`… dan ${hot.length - 10} kejadian lain`);
        try { await notify(L.join('\n')); } catch (e) { log('[nvrlog] telegram gagal: ' + e.message); }
      }
    }
    return { added: fresh.length };
  }

  async function pollAll() {
    if (busy) return { skipped: true };
    busy = true;
    try {
      if (!cfg().enabled) return { skipped: true };
      for (const n of nvrs()) { try { await pollNvr(n); } catch (e) { log('[nvrlog] ' + n.name + ': ' + e.message); } }
      prune();
    } finally { busy = false; }
    return { ok: true };
  }
  async function pollOne(id) {
    const n = getSettings().nvrs.find((x) => x.id === id); if (!n) return { error: 'NVR tidak ditemukan' };
    return pollNvr(n, { quiet: true });
  }
  function prune() {
    const keep = Math.max(7, Math.min(365, +cfg().retainDays || 60)) * 86400000, lim = wallNow() - keep;
    nvrs().forEach((n) => {
      const all = readAll(n.id); if (!all.length || all[0].ts >= lim) return;
      try { fs.writeFileSync(file(n.id) + '.tmp', all.filter((e) => e.ts >= lim).map((e) => JSON.stringify(e)).join('\n') + '\n'); fs.renameSync(file(n.id) + '.tmp', file(n.id)); } catch { /* abaikan */ }
    });
  }

  // from/to: 'YYYY-MM-DD' (tanggal dinding NVR, termasuk), cat, q, limit
  function query(id, o) {
    o = o || {};
    const f = o.from ? parseWall(o.from + ' 00:00:00') : null, t = o.to ? parseWall(o.to + ' 23:59:59') : null;
    const q = String(o.q || '').toLowerCase().trim(), cat = CATS.includes(o.cat) ? o.cat : '', minLv = Math.max(0, Math.min(2, +o.lv || 0));
    let all = readAll(id).filter((e) => (f === null || e.ts >= f) && (t === null || e.ts <= t) && (!cat || e.cat === cat) && e.lv >= minLv
      && (!q || `${e.type} ${e.user} ${e.detail}`.toLowerCase().includes(q)));
    all.sort((a, b) => b.ts - a.ts);
    const total = all.length, counts = {}; all.forEach((e) => { counts[e.cat] = (counts[e.cat] || 0) + 1; });
    return { total, counts, items: all.slice(0, Math.max(1, Math.min(2000, +o.limit || 300))).map(({ k, ...e }) => Object.assign(e, { ch: chOf(e) })) };
  }
  const status = () => { const o = {}; Object.keys(st).forEach((id) => { o[id] = { okT: st[id].okT || 0, error: st[id].error || '', errT: st[id].errT || 0 }; }); return o; };
  async function raw(nvr) { const now = wallNow(); return fetcher(nvr, now - 86400000, now + 3600000, 100, true); }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(async () => { try { await pollAll(); } catch (e) { log('[nvrlog] ' + e.message); } schedule(); }, 5 * 60000);
    timer.unref && timer.unref();
  }
  function start() { const t0 = setTimeout(() => pollAll().catch((e) => log('[nvrlog] ' + e.message)), 20000); t0.unref && t0.unref(); schedule(); }
  return { start, pollAll, pollOne, query, status, raw, prune };
}

module.exports = { createNvrLog, classify, parseItems, normalize, CATS, DEFAULT_ALERT_CATS };
