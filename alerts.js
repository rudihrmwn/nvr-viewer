'use strict';
// Alert Telegram: mengumpulkan temuan dari pemantauan NVR dan switch, mengirim hanya saat ada perubahan.
const fs = require('fs');
const path = require('path');
const https = require('https');

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const dur = (ms) => { const m = Math.max(1, Math.round(ms / 60000)); if (m < 60) return m + ' mnt'; const h = Math.floor(m / 60); return h >= 24 ? Math.floor(h / 24) + ' hr ' + (h % 24) + ' j' : h + ' j ' + (m % 60) + ' mnt'; };
const hhmm = (t) => { const d = new Date(t); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };

function tgCall(token, method, body, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body || {});
    const r = https.request({ host: 'api.telegram.org', path: `/bot${token}/${method}`, method: 'POST', timeout, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
      let s = ''; res.on('data', (c) => { s += c; if (s.length > 1e6) r.destroy(new Error('jawaban terlalu besar')); });
      res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch {} if (j && j.ok) resolve(j.result); else reject(new Error(j && j.description ? j.description : 'HTTP ' + res.statusCode)); });
    });
    r.on('timeout', () => r.destroy(new Error('timeout menghubungi Telegram')));
    r.on('error', (e) => reject(new Error(String(e.message).split(token).join('***'))));
    r.end(data);
  });
}

// Jenis alert (untuk filter di Pengaturan): kunci temuan -> kode jenis
const KIND_TYPES = { nvr: ['nvr_down', 'hdd', 'clock', 'cam_off', 'cam_norec', 'log'], sw: ['sw_down', 'port_down', 'poe', 'port_err'], cam: ['cam_direct'] };
const ALERT_TYPES = [].concat(KIND_TYPES.nvr, KIND_TYPES.sw, KIND_TYPES.cam);
function typeOf(key) {
  const k = String(key);
  if (/^cam:/.test(k)) return 'cam_direct';
  if (/^nvr:\d+:(down|auth)$/.test(k)) return 'nvr_down';
  if (/^nvr:\d+:(disk:|nodisk)/.test(k)) return 'hdd';
  if (/^nvr:\d+:clock$/.test(k)) return 'clock';
  if (/^nvr:\d+:c\d+:off$/.test(k)) return 'cam_off';
  if (/^nvr:\d+:c\d+:norec$/.test(k)) return 'cam_norec';
  if (/^sw:\d+:down$/.test(k)) return 'sw_down';
  if (/^sw:\d+:p\d+:down$/.test(k)) return 'port_down';
  if (/^sw:\d+:(p\d+:poe|poemain|poebudget)$/.test(k)) return 'poe';
  if (/^sw:\d+:p\d+:err$/.test(k)) return 'port_err';
  return 'lain';
}
// Sumber alert: nvr:ID, sw:ID, atau "cam" (semua kamera langsung)
const srcKey = (src) => (/^cam:/.test(src) ? 'cam' : src);
function isMuted(mute, src, key) {
  const m = mute || {};
  const sk = srcKey(src), ty = typeOf(key);
  return (Array.isArray(m.sources) && m.sources.includes(sk)) || (Array.isArray(m.types) && m.types.includes(ty))
    || !!(m.items && Array.isArray(m.items[sk]) && m.items[sk].includes(ty)); // items: { 'nvr:1': ['hdd', ...] } = jenis yang dimatikan per perangkat
}

function createAlerts({ dataDir, getSettings, monitor, network, camwatch, log, send = tgCall }) {
  const stateFile = path.join(dataDir, 'alerts-state.json');
  let state = (() => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return {}; } })();
  let busy = false, lastSend = null;
  const save = () => { try { fs.writeFileSync(stateFile + '.tmp', JSON.stringify(state)); fs.renameSync(stateFile + '.tmp', stateFile); } catch {} };
  const cfg = () => Object.assign({ enabled: false, token: '', chatId: '', confirm: 2, repeatMin: 0, notifyRecover: true, mute: { sources: [], types: [] } }, getSettings().telegram);

  // ---- temuan dari NVR ----
  function nvrFindings() {
    const out = [], srcT = {};
    monitor.health().forEach((h) => {
      const l = h.latest; if (!h.monitor || !l) return;
      const src = 'nvr:' + h.id, base = { src, group: 'NVR ' + h.name, t: l.t }; srcT[src] = l.t;
      if (!l.up) { out.push(Object.assign({ key: `${src}:down`, level: 2, root: true, text: `NVR tidak terjangkau: ${l.error}` }, base)); return; }
      if (l.authFail) { out.push(Object.assign({ key: `${src}:auth`, level: 2, root: true, text: `${l.error}. Pemantauan tidak bisa membaca NVR` }, base)); return; }
      (l.disks || []).filter((d) => d.level > 0).forEach((d) => out.push(Object.assign({ key: `${src}:disk:${d.name}`, level: d.level, text: `HDD ${d.name}: ${d.why.join('; ')}` }, base)));
      if ((l.warnings || []).some((w) => /Tidak ada HDD/.test(w.text))) out.push(Object.assign({ key: `${src}:nodisk`, level: 2, text: 'Tidak ada HDD terdeteksi di NVR' }, base));
      if (l.offsetSec !== null && l.offsetSec !== undefined && Math.abs(l.offsetSec) > 900) out.push(Object.assign({ key: `${src}:clock`, level: 2, text: `Jam NVR berbeda ${Math.round(Math.abs(l.offsetSec) / 60)} menit dari server` }, base));
      (l.cams || []).forEach((c) => {
        const hint = network ? network.hintForCamera(h.id, c.ch) : null;
        if (c.code === 'O') out.push(Object.assign({ key: `${src}:c${c.ch}:off`, level: 2, text: `${c.name} (ch ${c.ch}) offline${c.err ? ' - ' + c.err : ''}${hint ? ' · ' + hint : ''}` }, base));
        else if (c.code === 'N' && h.recMode !== 'motion') out.push(Object.assign({ key: `${src}:c${c.ch}:norec`, level: 2, text: `${c.name} (ch ${c.ch}) terhubung tetapi tidak merekam${hint ? ' · ' + hint : ''}` }, base));
      });
    });
    return { out, srcT };
  }

  function compose(group, items, now) {
    const L = [`<b>${esc(group)}</b>`];
    items.new.forEach((s) => L.push(`${s.level >= 2 ? '🔴' : '🟠'} ${esc(s.text)}`));
    items.again.forEach((s) => L.push(`⏰ Masih bermasalah (${dur(now - s.firstT)}): ${esc(s.text)}`));
    items.rec.forEach((s) => L.push(`✅ Pulih (setelah ${dur(s.resolvedAt - s.firstT)}): ${esc(s.text)}`));
    L.push(`<i>${hhmm(now)}</i>`);
    let m = L.join('\n'); if (m.length > 3900) m = m.slice(0, 3850) + '\n…';
    return m;
  }

  async function evaluate() {
    const c = cfg();
    if (!c.enabled || !c.token || !c.chatId) { if (Object.keys(state).length) { state = {}; save(); } return { skipped: true }; }
    if (busy) return { skipped: true };
    busy = true;
    try {
      const now = Date.now(), confirm = Math.min(3, Math.max(1, +c.confirm || 2));
      const a = nvrFindings(), sw = (network ? network.findings() : []).concat(camwatch ? camwatch.findings() : []);
      const srcT = Object.assign({}, a.srcT);
      if (network) network.view().forEach((v) => { if (v.monitor && v.latest) srcT['sw:' + v.id] = v.latest.t; });
      if (camwatch) Object.assign(srcT, camwatch.sourceTimes());
      // Data lebih tua dari 3 interval (mis. server baru menyala) tidak dipakai: tidak memicu dan tidak menyelesaikan alert.
      const staleMs = Math.max(3 * ((getSettings().monitor && getSettings().monitor.intervalMin) || 15), 20) * 60000;
      const stale = new Set(Object.keys(srcT).filter((k) => now - srcT[k] > staleMs));
      const mute = c.mute;
      Object.keys(state).forEach((k) => { if (isMuted(mute, state[k].src, k)) delete state[k]; }); // dimatikan di filter: lupakan tanpa pesan "pulih"
      const all = a.out.concat(sw).filter((f) => !stale.has(f.src) && !isMuted(mute, f.src, f.key)), seen = new Set(), rootDown = new Set();
      all.forEach((f) => { if (f.root) rootDown.add(f.src); });

      all.forEach((f) => {
        seen.add(f.key);
        let st = state[f.key];
        if (!st || st.resolved) st = state[f.key] = { key: f.key, src: f.src, firstT: f.t, lastT: 0, count: 0, notified: false };
        if (f.t > st.lastT) { st.count++; st.lastT = f.t; }
        Object.assign(st, { group: f.group, level: f.level, text: f.text, root: !!f.root });
      });
      Object.values(state).forEach((st) => {
        if (st.resolved || seen.has(st.key)) return;
        if (!st.root && rootDown.has(st.src)) return; // sumbernya mati: jangan anggap pulih
        if (stale.has(st.src)) return;
        const t = srcT[st.src];
        if (t === undefined) { delete state[st.key]; return; } // sumber sudah dihapus dari pengaturan
        if (t > st.lastT) { if (st.notified && c.notifyRecover) { st.resolved = true; st.resolvedAt = t; } else delete state[st.key]; }
      });

      const groups = {};
      const g = (n) => (groups[n] = groups[n] || { new: [], again: [], rec: [] });
      Object.values(state).forEach((st) => {
        if (st.resolved) { g(st.group).rec.push(st); return; }
        if (!st.notified && st.count >= (st.root ? 1 : confirm) && !(!st.root && rootDown.has(st.src))) g(st.group).new.push(st);
        else if (st.notified && c.repeatMin > 0 && st.level >= 2 && now - st.sentAt >= c.repeatMin * 60000) g(st.group).again.push(st);
      });
      let sent = 0, failed = 0;
      for (const [name, items] of Object.entries(groups)) {
        if (!items.new.length && !items.again.length && !items.rec.length) continue;
        try {
          await send(c.token, 'sendMessage', { chat_id: c.chatId, text: compose(name, items, now), parse_mode: 'HTML', disable_web_page_preview: true });
          items.new.concat(items.again).forEach((s) => { s.notified = true; s.sentAt = now; });
          items.rec.forEach((s) => delete state[s.key]);
          sent++; lastSend = { t: now, ok: true };
        } catch (e) { failed++; lastSend = { t: now, ok: false, error: e.message }; log('[telegram] gagal kirim: ' + e.message); }
        await new Promise((r) => setTimeout(r, 400));
      }
      save();
      return { sent, failed };
    } finally { busy = false; }
  }

  async function test(token, chatId) {
    await send(token, 'sendMessage', { chat_id: chatId, text: '✅ <b>Tes dari CCTV Monitor</b>\nAlert Telegram berfungsi. Pesan seperti ini akan dikirim saat ada kamera mati, tidak merekam, HDD bermasalah, atau switch/port putus.', parse_mode: 'HTML' });
  }
  async function chats(token) {
    const ups = await send(token, 'getUpdates', { limit: 100, timeout: 0 });
    const m = new Map();
    ups.forEach((u) => { const ch = (u.message || u.channel_post || u.my_chat_member || {}).chat; if (ch) m.set(String(ch.id), { id: String(ch.id), type: ch.type, name: ch.title || [ch.first_name, ch.last_name].filter(Boolean).join(' ') || ch.username || '' }); });
    return [...m.values()];
  }
  function status() {
    return { active: Object.values(state).filter((s) => !s.resolved).map((s) => ({ group: s.group, level: s.level, text: s.text, since: s.firstT, notified: s.notified, pending: !s.notified && s.count < 2 })), lastSend };
  }
  return { evaluate, test, chats, status, _nvrFindings: nvrFindings };
}

module.exports = { createAlerts, tgCall, ALERT_TYPES, KIND_TYPES, typeOf, isMuted };
