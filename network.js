'use strict';
// Pemantauan switch lewat SNMP (v1/v2c, hanya baca): port, PoE, LLDP, tabel MAC. Menyediakan temuan untuk alert dan data topologi.
const fs = require('fs');
const path = require('path');
const { Snmp, text, mac } = require('./snmpclient');

const OID = {
  sysDescr: '1.3.6.1.2.1.1.1.0', sysUpTime: '1.3.6.1.2.1.1.3.0', sysName: '1.3.6.1.2.1.1.5.0',
  ifType: '1.3.6.1.2.1.2.2.1.3', ifDescr: '1.3.6.1.2.1.2.2.1.2', ifAdmin: '1.3.6.1.2.1.2.2.1.7', ifOper: '1.3.6.1.2.1.2.2.1.8', ifInErr: '1.3.6.1.2.1.2.2.1.14',
  ifName: '1.3.6.1.2.1.31.1.1.1.1', ifHigh: '1.3.6.1.2.1.31.1.1.1.15', ifAlias: '1.3.6.1.2.1.31.1.1.1.18', ifSpeed: '1.3.6.1.2.1.2.2.1.5',
  poeAdmin: '1.3.6.1.2.1.105.1.1.1.3', poeDet: '1.3.6.1.2.1.105.1.1.1.6', poeClass: '1.3.6.1.2.1.105.1.1.1.10', poeMain: '1.3.6.1.2.1.105.1.3.1.1',
  lldp: '1.0.8802.1.1.2.1.4.1.1', fdbQ: '1.3.6.1.2.1.17.7.1.2.2.1.2', fdbOld: '1.3.6.1.2.1.17.4.3.1.2', bridgePort: '1.3.6.1.2.1.17.1.4.1.2',
};
const POE_DET = { 1: 'nonaktif', 2: 'mencari perangkat', 3: 'memberi daya', 4: 'gangguan', 5: 'uji', 6: 'gangguan lain' };
const rest = (oid, base) => oid.slice(base.length + 1);

function createNetwork({ dataDir, getSettings, getNvrLatest, log, onCycle }) {
  const dir = path.join(dataDir, 'network');
  fs.mkdirSync(dir, { recursive: true });
  const latestFile = path.join(dir, 'latest.json'), eventsFile = path.join(dir, 'events.jsonl');
  let latest = (() => { try { return JSON.parse(fs.readFileSync(latestFile, 'utf8')); } catch { return {}; } })();
  const prevErr = {}; let timer = null, polling = false;

  const interval = () => (getSettings().monitor && getSettings().monitor.intervalMin) || 15;
  const switches = () => getSettings().switches || [];
  const monitored = () => switches().filter((s) => s.monitor !== false);
  const swById = (id) => switches().find((s) => s.id === +id);

  async function walkMap(cli, base) {
    try { return await cli.walk(base); } catch (e) { if (e.code === 'ETIMEDOUT') throw e; return []; }
  }

  // Baca satu switch. cfg: { host, port, community, version, poeOffset }
  async function readSwitch(cfg) {
    const cli = new Snmp({ host: cfg.host, port: cfg.port || 161, community: cfg.community, version: cfg.version || '2c' });
    let sys = null, lastErr = null;
    for (let a = 0; a < 2 && !sys; a++) {
      try { sys = await cli.get([OID.sysDescr, OID.sysUpTime, OID.sysName]); } catch (e) { lastErr = e; if (a === 0) await new Promise((r) => setTimeout(r, 1500)); }
    }
    if (!sys) throw Object.assign(new Error(lastErr && lastErr.code === 'ETIMEDOUT' ? 'tidak ada jawaban SNMP (alamat, port UDP 161, community, atau izin akses di switch)' : (lastErr ? lastErr.message : 'gagal')), { unreachable: true });
    const col = async (base) => { const m = {}; (await walkMap(cli, base)).forEach((r) => { m[r.oid.split('.').pop()] = r.value; }); return m; };
    const [type, descr, admin, oper, inErr, name, high, speed, alias] = await Promise.all([OID.ifType, OID.ifDescr, OID.ifAdmin, OID.ifOper, OID.ifInErr, OID.ifName, OID.ifHigh, OID.ifSpeed, OID.ifAlias].map(col));
    const ports = Object.keys(type).filter((i) => type[i] === 6 || type[i] === 117).map(Number).sort((a, b) => a - b).map((i) => ({
      idx: i, name: text(name[i]) || text(descr[i]) || 'port ' + i, descr: text(descr[i]), alias: text(alias[i]),
      up: oper[i] === 1, admin: admin[i] === 1,
      speed: high[i] ? high[i] : speed[i] ? Math.round(speed[i] / 1e6) : 0, errIn: inErr[i] || 0, poe: null, lldp: null, macs: [], macCount: 0,
    }));

    // PoE (POWER-ETHERNET-MIB). Indeks PoE (grup.port) dipetakan ke port fisik berdasarkan urutan + poeOffset.
    let poeMain = null;
    const [pa, pd, pc, pm] = await Promise.all([OID.poeAdmin, OID.poeDet, OID.poeClass].map((b) => walkMap(cli, b)).concat([walkMap(cli, OID.poeMain)]));
    if (pd.length) {
      const keys = pd.map((r) => rest(r.oid, OID.poeDet)).sort((a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); return x[0] - y[0] || x[1] - y[1]; });
      const get = (arr, base) => { const m = {}; arr.forEach((r) => { m[rest(r.oid, base)] = r.value; }); return m; };
      const A = get(pa, OID.poeAdmin), D = get(pd, OID.poeDet), C = get(pc, OID.poeClass);
      const off = Math.max(0, +cfg.poeOffset || 0);
      keys.forEach((k, n) => {
        const p = ports[n + off]; if (!p) return;
        p.poe = { key: k, admin: A[k] === 1, det: D[k], detText: POE_DET[D[k]] || '?', cls: C[k] !== undefined ? C[k] - 1 : null };
      });
    }
    if (pm.length) {
      const m = {}; pm.forEach((r) => { m[rest(r.oid, OID.poeMain)] = r.value; });
      let w = 0, cons = 0, st = 1, any = false;
      Object.keys(m).forEach((k) => { const [c, g] = k.split('.'); if (g === undefined) return; any = true; if (c === '2') w += m[k]; else if (c === '4') cons += m[k]; else if (c === '3' && m[k] !== 1) st = m[k]; });
      if (any) poeMain = { w, cons, status: st };
    }

    // LLDP
    const byIdx = new Map(ports.map((p) => [p.idx, p]));
    const ll = {};
    (await walkMap(cli, OID.lldp)).forEach((r) => {
      const [c, , lp] = rest(r.oid, OID.lldp).split('.'); if (!['5', '7', '9'].includes(c)) return;
      (ll[lp] = ll[lp] || {})[c] = r.value;
    });
    Object.entries(ll).forEach(([lp, v]) => {
      const p = byIdx.get(+lp); if (!p) return;
      const ch = Buffer.isBuffer(v['5']) ? (mac(v['5']) || text(v['5'])) : '';
      p.lldp = { sys: text(v['9']), port: Buffer.isBuffer(v['7']) ? (mac(v['7']) || text(v['7'])) : '', chassis: ch };
    });

    // Tabel MAC (FDB) -> MAC per port
    let fdb = await walkMap(cli, OID.fdbQ), q = true;
    if (!fdb.length) { fdb = await walkMap(cli, OID.fdbOld); q = false; }
    if (fdb.length) {
      const bp = {}; (await walkMap(cli, OID.bridgePort)).forEach((r) => { bp[r.oid.split('.').pop()] = r.value; });
      const per = {};
      fdb.forEach((r) => {
        const parts = rest(r.oid, q ? OID.fdbQ : OID.fdbOld).split('.').map(Number); const o = q ? parts.slice(1, 7) : parts.slice(0, 6);
        if (o.length !== 6) return;
        const ifx = bp[r.value] !== undefined ? bp[r.value] : r.value;
        (per[ifx] = per[ifx] || new Set()).add(o.map((x) => x.toString(16).padStart(2, '0')).join(':'));
      });
      Object.entries(per).forEach(([i, set]) => { const p = byIdx.get(+i); if (p) { p.macCount = set.size; p.macs = [...set].slice(0, 4); } });
    }
    return { name: text(sys[OID.sysName]), descr: text(sys[OID.sysDescr]).slice(0, 160), uptimeSec: Math.round((sys[OID.sysUpTime] || 0) / 100), ports, poeMain, hasPoe: ports.some((p) => p.poe) };
  }

  // ---------- polling ----------
  const portKey = (sw, idx) => `${sw.id}:${idx}`;
  function logEvent(e) { try { fs.appendFileSync(eventsFile, JSON.stringify(e) + '\n'); } catch {} }

  async function pollSwitch(sw) {
    const t = Date.now(); const old = latest[sw.id];
    const lt = { t, up: false, error: '', name: '', descr: '', uptimeSec: null, ports: [], poeMain: null, hasPoe: false };
    try {
      Object.assign(lt, await readSwitch(sw), { up: true });
    } catch (e) { lt.error = e.message; }
    if (lt.up) {
      const mapped = sw.ports || {};
      lt.ports.forEach((p) => {
        const k = portKey(sw, p.idx), prev = prevErr[k];
        p.errDelta = prev !== undefined && p.errIn >= prev ? p.errIn - prev : 0; prevErr[k] = p.errIn;
        const mp = mapped[p.idx]; if (mp) p.map = mp;
        const o = old && old.up && old.ports.find((x) => x.idx === p.idx);
        if (o && o.up !== p.up && (mp || p.up !== undefined)) logEvent({ t, sw: sw.id, swName: sw.name, port: p.name, label: mp ? mp.label : '', up: p.up });
      });
    } else if (old && old.up) logEvent({ t, sw: sw.id, swName: sw.name, port: '', label: '', up: false, whole: true });
    if (!lt.up && old && old.up === false && old.ports) { /* tetap simpan port terakhir untuk topologi */ }
    if (!lt.up && old && old.ports) { lt.ports = old.ports; lt.name = old.name; lt.descr = old.descr; lt.stale = true; }
    return lt;
  }

  async function pollAll() {
    if (polling) return { skipped: true };
    polling = true;
    try {
      const list = monitored();
      const res = await Promise.all(list.map(async (sw) => { try { return [sw, await pollSwitch(sw)]; } catch (e) { log('[jaringan] ' + sw.name + ': ' + e.message); return null; } }));
      res.filter(Boolean).forEach(([sw, lt]) => { latest[sw.id] = lt; if (!lt.up) log(`[jaringan] ${sw.name}: ${lt.error}`); });
      fs.writeFileSync(latestFile + '.tmp', JSON.stringify(latest)); fs.renameSync(latestFile + '.tmp', latestFile);
      if (onCycle) try { onCycle(); } catch (e) { log('[jaringan] ' + e.message); }
      return { results: res.filter(Boolean).map(([sw, lt]) => ({ switch: sw.name, up: lt.up, error: lt.error, ports: lt.ports.length, poe: lt.hasPoe })) };
    } finally { polling = false; }
  }
  function schedule() {
    clearTimeout(timer);
    const iv = interval() * 60000, now = Date.now(), next = Math.ceil((now + 1000) / iv) * iv + 20000; // 20 dtk setelah pengecekan NVR
    timer = setTimeout(async () => { try { await pollAll(); } catch (e) { log('[jaringan] ' + e.message); } schedule(); }, next - now);
    timer.unref && timer.unref();
  }
  function start() {
    try { // pangkas berkas kejadian
      const ls = fs.readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean); if (ls.length > 2000) fs.writeFileSync(eventsFile, ls.slice(-1000).join('\n') + '\n');
    } catch {}
    schedule();
    const t0 = setTimeout(() => pollAll().catch((e) => log('[jaringan] ' + e.message)), 12000); t0.unref && t0.unref();
  }

  // ---------- turunan data ----------
  const camLabel = (nvrId, ch) => { const n = getSettings().nvrs.find((x) => x.id === +nvrId); return n ? ((n.names || {})[ch] || `Kamera ${ch}`) : `Kamera ${ch}`; };
  const portLabel = (p) => (p.map && p.map.label ? `${p.name} (${p.map.label})` : p.name);

  // Petunjuk jaringan untuk satu kamera NVR (dipakai alert dan tampilan)
  function hintForCamera(nvrId, ch) {
    for (const sw of switches()) {
      const e = Object.entries(sw.ports || {}).find(([, m]) => m.kind === 'camera' && m.ref === `${nvrId}:${ch}`); if (!e) continue;
      const lt = latest[sw.id]; if (!lt) return null;
      if (!lt.up) return `switch ${sw.name} tidak terjangkau`;
      const p = lt.ports.find((x) => x.idx === +e[0]); if (!p) return null;
      if (!p.up) return `port ${p.name} switch ${sw.name} putus${p.poe ? ' (PoE: ' + p.poe.detText + ')' : ''}`;
      return `port ${p.name} switch ${sw.name} tersambung${p.speed ? ' ' + p.speed + ' Mbps' : ''}${p.poe ? ', PoE: ' + p.poe.detText : ''}`;
    }
    return null;
  }

  // Temuan untuk alert. level 2 = kritis, 1 = peringatan.
  function findings() {
    const out = [];
    monitored().forEach((sw) => {
      const lt = latest[sw.id]; if (!lt) return;
      const src = 'sw:' + sw.id, base = { src, group: 'Switch ' + sw.name, t: lt.t };
      if (!lt.up) { out.push(Object.assign({ key: `${src}:down`, level: 2, root: true, text: `Switch ${sw.name} tidak terjangkau lewat SNMP: ${lt.error}` }, base)); return; }
      const mapped = sw.ports || {};
      lt.ports.forEach((p) => {
        const mp = mapped[p.idx];
        if (mp && mp.kind !== undefined && !p.up && p.admin)
          out.push(Object.assign({ key: `${src}:p${p.idx}:down`, level: 2, text: `Port ${portLabel(p)} putus${p.poe ? ` (PoE: ${p.poe.detText})` : ''}` }, base));
        if (p.poe && (p.poe.det === 4 || p.poe.det === 6))
          out.push(Object.assign({ key: `${src}:p${p.idx}:poe`, level: 2, text: `PoE port ${portLabel(p)}: ${p.poe.detText}` }, base));
        if (mp && p.up && p.errDelta >= 100)
          out.push(Object.assign({ key: `${src}:p${p.idx}:err`, level: 1, text: `Port ${portLabel(p)}: ${p.errDelta} error paket sejak pengecekan terakhir (kabel/konektor?)` }, base));
      });
      const pm = lt.poeMain;
      if (pm && pm.status === 3) out.push(Object.assign({ key: `${src}:poemain`, level: 2, text: 'Catu daya PoE switch melaporkan gangguan' }, base));
      if (pm && pm.w > 0) {
        const pct = (pm.cons / pm.w) * 100;
        if (pct >= 90) out.push(Object.assign({ key: `${src}:poebudget`, level: pct >= 95 ? 2 : 1, text: `Beban PoE ${Math.round(pct)}% dari anggaran daya (${pm.cons} W / ${pm.w} W)` }, base));
      }
    });
    return out;
  }

  function topology() {
    const st = getSettings(), nodes = new Map(), edges = [], seen = new Map();
    const nvrLvl = (id) => { const l = getNvrLatest(id); return !l ? 'none' : ['ok', 'warn', 'crit'][l.level] || 'none'; };
    st.nvrs.forEach((n) => nodes.set('nvr:' + n.id, { id: 'nvr:' + n.id, type: 'nvr', label: n.name, sub: n.host, status: nvrLvl(n.id) }));
    switches().forEach((sw) => {
      const lt = latest[sw.id];
      nodes.set('sw:' + sw.id, { id: 'sw:' + sw.id, type: 'switch', label: sw.name, sub: sw.host + (lt && lt.poeMain ? ` · PoE ${lt.poeMain.cons}/${lt.poeMain.w} W` : ''), status: !lt ? 'none' : lt.up ? 'ok' : 'crit' });
    });
    const addEdge = (a, b, info) => {
      const k = [a, b].sort().join('|');
      if (seen.has(k)) { const e = seen.get(k); e.ports.push(info.port); if (info.up === false) e.up = false; return; }
      const e = { a, b, up: info.up, speed: info.speed, poe: info.poe, ports: [info.port] }; seen.set(k, e); edges.push(e);
    };
    switches().forEach((sw) => {
      const lt = latest[sw.id]; const A = 'sw:' + sw.id;
      const ports = lt ? lt.ports : [];
      const m = sw.ports || {};
      const handled = new Set();
      Object.entries(m).forEach(([idx, mp]) => {
        const p = ports.find((x) => x.idx === +idx); const up = lt && lt.up ? !!(p && p.up) : false;
        const info = { up, speed: p ? p.speed : 0, poe: p && p.poe ? p.poe.detText : null, port: p ? p.name : 'port ' + idx };
        let B = null;
        if (mp.kind === 'camera') {
          const [nid, ch] = String(mp.ref).split(':'); B = `cam:${nid}:${ch}`;
          if (!nodes.has(B)) {
            const l = getNvrLatest(+nid), c = l && l.cams && l.cams.find((x) => x.ch === +ch);
            nodes.set(B, { id: B, type: 'camera', label: mp.label || camLabel(nid, +ch), sub: `Ch ${ch}`, status: !c ? 'none' : { R: 'ok', N: 'warn', O: 'crit', D: 'none', '?': 'none' }[c.code] || 'none', nvr: +nid });
          }
        } else if (mp.kind === 'nvr') { B = 'nvr:' + mp.ref; if (!nodes.has(B)) return; }
        else if (mp.kind === 'switch') { B = 'sw:' + mp.ref; if (!nodes.has(B)) return; }
        else { B = `x:${sw.id}:${idx}`; nodes.set(B, { id: B, type: 'other', label: mp.label || 'Perangkat', sub: '', status: up ? 'ok' : 'crit' }); }
        handled.add(+idx); addEdge(A, B, info);
      });
      // tetangga LLDP yang belum dipetakan
      ports.forEach((p) => {
        if (handled.has(p.idx) || !p.up || !p.lldp || !p.lldp.sys) return;
        const other = switches().find((x) => x.id !== sw.id && ((latest[x.id] && latest[x.id].name && latest[x.id].name.toLowerCase() === p.lldp.sys.toLowerCase()) || x.name.toLowerCase() === p.lldp.sys.toLowerCase()));
        const info = { up: true, speed: p.speed, poe: p.poe ? p.poe.detText : null, port: p.name };
        if (other) addEdge(A, 'sw:' + other.id, info);
        else { const B = `lldp:${sw.id}:${p.idx}`; nodes.set(B, { id: B, type: 'unknown', label: p.lldp.sys, sub: 'terdeteksi LLDP', status: 'none' }); addEdge(A, B, info); }
      });
    });
    return { nodes: [...nodes.values()], edges, generatedAt: Date.now() };
  }

  function view() {
    return switches().map((sw) => ({ id: sw.id, name: sw.name, host: sw.host, monitor: sw.monitor !== false, latest: latest[sw.id] || null }));
  }
  function events(limit = 100) {
    try { return fs.readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean).slice(-limit).map((l) => JSON.parse(l)).reverse(); } catch { return []; }
  }
  async function probe(cfg) { return readSwitch(cfg); }

  return { start, pollAll, schedule, view, findings, topology, events, hintForCamera, probe, swById };
}

module.exports = { createNetwork };
