'use strict';
// Klien SNMP v1/v2c tanpa dependensi (UDP + BER). Hanya baca: GET, GETNEXT, GETBULK.
const dgram = require('dgram');
const net = require('net');
const dns = require('dns');
const crypto = require('crypto');

// ---------- BER ----------
const T = { INT: 0x02, STR: 0x04, NULL: 0x05, OID: 0x06, SEQ: 0x30, IP: 0x40, C32: 0x41, G32: 0x42, TICKS: 0x43, OPAQUE: 0x44, C64: 0x46,
  NOSUCHOBJ: 0x80, NOSUCHINST: 0x81, ENDMIB: 0x82, GET: 0xa0, GETNEXT: 0xa1, RESP: 0xa2, GETBULK: 0xa5 };

function encLen(n) {
  if (n < 128) return Buffer.from([n]);
  const b = []; while (n > 0) { b.unshift(n & 255); n = Math.floor(n / 256); }
  return Buffer.from([0x80 | b.length, ...b]);
}
const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), encLen(body.length), body]);
function encInt(n) {
  let v = BigInt(n); const out = [];
  for (;;) { out.unshift(Number(v & 255n)); v >>= 8n; if ((v === 0n && !(out[0] & 0x80)) || (v === -1n && (out[0] & 0x80))) break; }
  return tlv(T.INT, Buffer.from(out));
}
function encOid(s) {
  const a = s.split('.').filter(Boolean).map(Number);
  const out = [a[0] * 40 + a[1]];
  for (const x of a.slice(2)) {
    const p = [x & 127]; let v = Math.floor(x / 128);
    while (v > 0) { p.unshift((v & 127) | 128); v = Math.floor(v / 128); }
    out.push(...p);
  }
  return tlv(T.OID, Buffer.from(out));
}
function decLen(buf, o) {
  let l = buf[o++];
  if (l & 128) { const n = l & 127; l = 0; for (let i = 0; i < n; i++) l = l * 256 + buf[o++]; }
  return [l, o];
}
function readTlv(buf, o) {
  if (o >= buf.length) throw new Error('BER terpotong');
  const tag = buf[o]; const [len, p] = decLen(buf, o + 1);
  if (p + len > buf.length) throw new Error('BER terpotong');
  return { tag, start: p, end: p + len, next: p + len, body: buf.subarray(p, p + len) };
}
function decInt(b, signed) {
  if (!b.length) return 0;
  let v = 0n; for (const x of b) v = (v << 8n) | BigInt(x);
  if (signed && (b[0] & 0x80)) v -= 1n << BigInt(8 * b.length);
  return Number(v);
}
function decOid(b) {
  if (!b.length) return '';
  const out = [Math.floor(b[0] / 40), b[0] % 40]; let v = 0;
  for (let i = 1; i < b.length; i++) { v = v * 128 + (b[i] & 127); if (!(b[i] & 128)) { out.push(v); v = 0; } }
  return out.join('.');
}
function decValue(t) {
  switch (t.tag) {
    case T.INT: return decInt(t.body, true);
    case T.C32: case T.G32: case T.TICKS: case T.C64: return decInt(t.body, false);
    case T.STR: case T.OPAQUE: return Buffer.from(t.body);
    case T.OID: return decOid(t.body);
    case T.IP: return [...t.body].join('.');
    case T.NULL: return null;
    case T.NOSUCHOBJ: case T.NOSUCHINST: case T.ENDMIB: return { missing: t.tag };
    default: return null;
  }
}

function buildMsg(version, community, pduTag, reqId, a, b, oids) {
  const vbs = Buffer.concat(oids.map((o) => tlv(T.SEQ, Buffer.concat([encOid(o), Buffer.from([T.NULL, 0])]))));
  const pdu = tlv(pduTag, Buffer.concat([encInt(reqId), encInt(a), encInt(b), tlv(T.SEQ, vbs)]));
  return tlv(T.SEQ, Buffer.concat([encInt(version === 1 ? 0 : 1), tlv(T.STR, Buffer.from(community, 'latin1')), pdu]));
}
function parseResp(buf) {
  const top = readTlv(buf, 0); if (top.tag !== T.SEQ) throw new Error('bukan SNMP');
  let t = readTlv(buf, top.start); const version = decInt(t.body, true);
  t = readTlv(buf, t.next); // community
  const pdu = readTlv(buf, t.next); if (pdu.tag !== T.RESP) throw new Error('bukan response');
  let p = readTlv(buf, pdu.start); const reqId = decInt(p.body, true);
  p = readTlv(buf, p.next); const errStatus = decInt(p.body, true);
  p = readTlv(buf, p.next); const errIndex = decInt(p.body, true);
  const list = readTlv(buf, p.next); const vbs = [];
  for (let o = list.start; o < list.end;) {
    const vb = readTlv(buf, o); const oid = readTlv(buf, vb.start); const val = readTlv(buf, oid.next);
    vbs.push({ oid: decOid(oid.body), value: decValue(val) }); o = vb.next;
  }
  return { version, reqId, errStatus, errIndex, vbs };
}

// ---------- klien ----------
const inside = (oid, base) => oid === base || oid.startsWith(base + '.');
const cmpOid = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] ?? -1) - (y[i] ?? -1); if (d) return d; } return 0; };

class Snmp {
  constructor({ host, port = 161, community = 'public', version = '2c', timeout = 2500, retries = 1 }) {
    Object.assign(this, { host, port, community, v: version === '1' ? 1 : 2, timeout, retries });
  }
  async _addr() {
    if (net.isIP(this.host)) return { address: this.host, family: net.isIP(this.host) };
    return dns.promises.lookup(this.host);
  }
  async _request(pduTag, a, b, oids) {
    const { address, family } = await this._addr();
    const reqId = crypto.randomInt(1, 2 ** 31 - 1);
    const msg = buildMsg(this.v, this.community, pduTag, reqId, a, b, oids);
    let lastErr = new Error('timeout');
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      try {
        return await new Promise((resolve, reject) => {
          const sock = dgram.createSocket(family === 6 ? 'udp6' : 'udp4');
          const done = (fn, v) => { clearTimeout(tm); try { sock.close(); } catch {} fn(v); };
          const tm = setTimeout(() => done(reject, Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), this.timeout);
          sock.on('error', (e) => done(reject, e));
          sock.on('message', (m, rinfo) => {
            if (rinfo.address !== address) return;
            let r; try { r = parseResp(m); } catch { return; }
            if (r.reqId === reqId) done(resolve, r);
          });
          sock.send(msg, this.port, address, (e) => { if (e) done(reject, e); });
        });
      } catch (e) { lastErr = e; if (e.code !== 'ETIMEDOUT') break; }
    }
    throw lastErr;
  }
  // GET beberapa OID -> { oid: nilai | undefined }
  async get(oids) {
    const r = await this._request(T.GET, 0, 0, oids);
    const out = {};
    if (r.errStatus === 2 && oids.length > 1) { // noSuchName (v1): coba satu per satu
      for (const o of oids) { try { Object.assign(out, await this.get([o])); } catch { out[o] = undefined; } }
      return out;
    }
    if (r.errStatus) throw Object.assign(new Error('SNMP error ' + r.errStatus), { code: 'ESNMP' });
    r.vbs.forEach((v) => { out[v.oid] = v.value && v.value.missing ? undefined : v.value; });
    return out;
  }
  // walk subtree -> [{ oid, value }]
  async walk(base, max = 6000) {
    const out = []; let cur = base;
    for (let guard = 0; guard < 1000 && out.length < max; guard++) {
      const r = this.v === 2 ? await this._request(T.GETBULK, 0, 20, [cur]) : await this._request(T.GETNEXT, 0, 0, [cur]);
      if (r.errStatus === 2) break; // v1: akhir MIB
      if (r.errStatus) throw Object.assign(new Error('SNMP error ' + r.errStatus), { code: 'ESNMP' });
      let progressed = false, ended = false;
      for (const v of r.vbs) {
        if (v.value && v.value.missing === T.ENDMIB) { ended = true; break; }
        if (!inside(v.oid, base)) { ended = true; break; }
        if (cmpOid(v.oid, cur) <= 0) { ended = true; break; }
        out.push({ oid: v.oid, value: v.value }); cur = v.oid; progressed = true;
      }
      if (ended || !progressed) break;
    }
    return out;
  }
}

const text = (b) => (Buffer.isBuffer(b) ? b.toString('utf8').replace(/[\x00-\x1f\x7f]/g, '').trim() : b == null ? '' : String(b));
const mac = (b) => (Buffer.isBuffer(b) && b.length === 6 ? [...b].map((x) => x.toString(16).padStart(2, '0')).join(':') : '');

module.exports = { Snmp, text, mac, inside, cmpOid, T, _ber: { buildMsg, parseResp, readTlv, encOid, encInt, tlv, decOid, decInt, decValue, encLen } };
