#!/usr/bin/env node
/* Pixelands 전용 서버 — 외부 패키지 없이 Node.js(18+)만으로 돌아가요.
   사용법:  node server.js            (포트 3000)
            PORT=8080 node server.js
   친구들은 브라우저에서  http://<서버 주소>:3000  으로 접속해요. */
'use strict';
const http = require('http'), crypto = require('crypto'), fs = require('fs'), zlib = require('zlib'), path = require('path'), os = require('os');

const PORT = +process.env.PORT || 3000;
const WW = +process.env.WORLD_W || 3200, HH = +process.env.WORLD_H || 480, N = WW * HH;   // 게임(HTML)의 WW/HH와 같아야 해요
const MAXP = +process.env.MAX_PLAYERS || 7;
const SAVE = process.env.WORLD_FILE || path.join(__dirname, 'world.json');
const HTML = process.env.GAME_HTML || path.join(__dirname, 'Pixelands-MP.html');

/* ---------- 월드 상태 ---------- */
let W = { seed: (crypto.randomBytes(4).readUInt32LE(0)) >>> 0, tod: .3, layers: null, doors: [], cs: {}, fs: {}, players: {}, acc: {} };
let dirty = false;
const hashPin = (pin, salt) => crypto.scryptSync(pin, salt, 32).toString('hex');
const FAILS = new Map();            // 비밀번호 틀린 횟수 (무차별 대입 방지)
function load() {
  try {
    const j = JSON.parse(fs.readFileSync(SAVE, 'utf8'));
    W.seed = j.seed >>> 0; W.tod = +j.tod || .3; W.doors = j.doors || []; W.cs = j.cs || {}; W.fs = j.fs || {}; W.players = j.players || {}; W.acc = j.acc || {};
    if (j.layers) { W.layers = j.layers.map(b => { const a = zlib.gunzipSync(Buffer.from(b, 'base64')); if (a.length !== N) throw 0; return new Uint8Array(a); }); }
    console.log('저장된 월드를 불러왔어요 (' + SAVE + ')');
  } catch (e) { if (fs.existsSync(SAVE)) console.log('저장 파일을 읽지 못했어요. 새 월드로 시작해요.'); else console.log('새 월드를 만들어요.'); }
}
function gz64(u8) { return zlib.gzipSync(Buffer.from(u8.buffer, u8.byteOffset, u8.length), { level: 3 }).toString('base64'); }
/* 큰 월드는 압축이 오래 걸려서, 바뀐 층만 다시 압축하고 나머지는 저장해 둔 걸 써요 */
const LV = [0, 0, 0], GZC = [null, null, null];
function gzLayer(i) { const c = GZC[i]; if (c && c.v === LV[i]) return c.s; const s = gz64(W.layers[i]); GZC[i] = { v: LV[i], s }; return s; }
const gzAll = () => W.layers ? [0, 1, 2].map(gzLayer) : null;
function save() {
  if (!dirty) return; dirty = false;
  try {
    const o = { seed: W.seed, tod: W.tod, doors: W.doors, cs: W.cs, fs: W.fs, players: W.players, acc: W.acc, layers: gzAll() };
    fs.writeFileSync(SAVE + '.tmp', JSON.stringify(o)); fs.renameSync(SAVE + '.tmp', SAVE);
  } catch (e) { console.error('저장 실패:', e.message); dirty = true; }
}
load();
setInterval(save, 20000);
for (const sg of ['SIGINT', 'SIGTERM']) process.on(sg, () => { console.log('\n저장하고 종료해요...'); dirty = true; save(); process.exit(0); });

/* ---------- 접속자 ---------- */
let nextId = 1;
const conns = new Map();            // id -> conn
const pending = [];                 // 월드 원본이 올라올 때까지 기다리는 접속자
let baseOwner = null;               // 월드 원본(tiles)을 올려줄 접속자 id
const leaderId = () => { let m = 1e9; for (const [id, c] of conns) if (c.joined && id < m) m = id; return m === 1e9 ? 0 : m; };
function bcast(msg, except) { const s = JSON.stringify(msg); for (const [id, c] of conns) if (c.joined && id !== except) c.send(s); }

function sendInit(c) {
  const players = [...conns.values()].filter(o => o.joined && o.id !== c.id).map(o => ({ id: o.id, name: o.name }));
  c.send(JSON.stringify({
    t: 'init', id: c.id, seed: W.seed, tod: W.tod, leader: leaderId(),
    layers: gzAll(), doors: W.doors, cs: W.cs, fs: W.fs,
    me: W.players[c.name] || null, players
  }));
}
function admit(c) {
  c.joined = true;
  if (!W.layers) { if (baseOwner === null) { baseOwner = c.id; } }
  if (!W.layers && baseOwner !== c.id) { pending.push(c); c.joined = false; return; }
  sendInit(c);
  bcast({ t: 'pj', id: c.id, name: c.name }, c.id);
  console.log('[+] ' + c.name + ' 입장 (' + [...conns.values()].filter(o => o.joined).length + '명)');
  announceLeader();
}
let lastLeader = 0;
function announceLeader() { const l = leaderId(); if (l !== lastLeader) { lastLeader = l; bcast({ t: 'leader', id: l }); } }

function onClose(c) {
  if (!conns.has(c.id)) return; conns.delete(c.id);
  const pi = pending.indexOf(c); if (pi >= 0) pending.splice(pi, 1);
  if (baseOwner === c.id && !W.layers) { baseOwner = null; const nx = pending.shift(); if (nx) { baseOwner = nx.id; nx.joined = true; sendInit(nx); } }
  if (c.joined) { console.log('[-] ' + c.name + ' 퇴장'); bcast({ t: 'pl', id: c.id }); announceLeader(); }
}

const num = (v, a, b) => Number.isFinite(v) ? Math.max(a, Math.min(b, v)) : a;
function onMsg(c, raw) {
  let m; try { m = JSON.parse(raw); } catch (_) { return; }
  if (!m || typeof m.t !== 'string') return;
  if (m.t === 'join') {
    if (c.joined || c.named) return;
    const nm = String(m.name || '').replace(/\s+/g, ' ').trim().slice(0, 12), pin = String(m.pin || '');
    const err = t => c.send(JSON.stringify({ t: 'err', m: t }));
    if (!nm) return err('이름을 입력해 주세요');
    if (!/^\d{4}$/.test(pin)) return err('비밀번호는 숫자 4자리예요');
    const key = nm.toLowerCase();                                   // 대소문자 무시
    if ([...conns.values()].some(o => o !== c && o.named && o.key === key)) return err('이미 접속 중인 이름이에요');
    if ([...conns.values()].filter(o => o.named).length >= MAXP) return err('서버가 가득 찼어요 (최대 ' + MAXP + '명)');
    const fl = FAILS.get(key);
    if (fl && fl.n >= 5 && Date.now() - fl.t < 60000) return err('비밀번호를 여러 번 틀렸어요. 1분 뒤에 다시 시도해 주세요');
    let acc = W.acc[key];
    if (!acc) { const salt = crypto.randomBytes(8).toString('hex'); acc = W.acc[key] = { name: nm, salt, hash: hashPin(pin, salt) }; dirty = true; }   // 처음이면 계정 생성
    else if (hashPin(pin, acc.salt) !== acc.hash) { FAILS.set(key, { n: (fl ? fl.n : 0) + 1, t: Date.now() }); return err('비밀번호가 틀렸어요'); }
    FAILS.delete(key);
    c.name = acc.name; c.key = key; c.named = true; admit(c); return;
  }
  if (!c.joined) return;
  switch (m.t) {
    case 'base': if (c.id === baseOwner && !W.layers) acceptBase(c, m); break;
    case 'p': {                         // 위치 · 모습 (15Hz)
      m.id = c.id; if (!Number.isFinite(m.x) || !Number.isFinite(m.y)) return;
      bcast(m, c.id); break;
    }
    case 'e': {                         // 블록 변경
      if (!W.layers || !Array.isArray(m.l)) return;
      for (const ent of m.l) { const L = W.layers[ent[0]], d = ent[1]; if (!L || !Array.isArray(d)) continue; for (let k = 0; k + 1 < d.length; k += 2) { const i = d[k], v = d[k + 1]; if (i >= 0 && i < N && v >= 0 && v < 256) L[i | 0] = v; } }
      for (const ent of m.l) if (ent[0] >= 0 && ent[0] < 3) LV[ent[0] | 0]++;
      dirty = true; bcast(m, c.id); break;
    }
    case 'doors': if (Array.isArray(m.d) && m.d.length < 3000) { W.doors = m.d; dirty = true; bcast(m, c.id); } break;
    case 'cs': if (typeof m.k === 'string' && m.k.length < 20) { if (m.v) W.cs[m.k] = m.v; else delete W.cs[m.k]; dirty = true; bcast(m, c.id); } break;
    case 'fs': if (typeof m.k === 'string' && m.k.length < 20) { if (m.v) W.fs[m.k] = m.v; else delete W.fs[m.k]; dirty = true; bcast(m, c.id); } break;
    case 'tod': if (c.id === leaderId()) { W.tod = num(+m.v, 0, 1); dirty = true; bcast({ t: 'tod', v: W.tod }, c.id); } break;
    case 'mobs': if (c.id === leaderId()) bcast(m, c.id); break;
    case 'mh': { const l = conns.get(leaderId()); if (l && l !== c) { m.from = c.id; l.send(JSON.stringify(m)); } break; }
    case 'hurt': case 'give': { const o = conns.get(m.to); if (o && o.joined) o.send(JSON.stringify(m)); break; }
    case 'save': if (m.st && typeof m.st === 'object') { const s = JSON.stringify(m.st); if (s.length < 60000) { W.players[c.name] = m.st; dirty = true; } } break;
    case 'chat': { const s = String(m.m || '').slice(0, 100); if (s) bcast({ t: 'chat', id: c.id, name: c.name, m: s }, c.id); break; }
    case 'gd': if (m.g && typeof m.g === 'object') bcast(m, c.id); break;
    case 'gx': if (typeof m.gid === 'string' && m.gid.length < 60) bcast(m, c.id); break;
    case 'pvp': { const o = conns.get(m.to), now = Date.now(); c.lp = c.lp || {}; if (!o || !o.joined || o === c || now - (c.lp[m.to] || 0) < 250) break; c.lp[m.to] = now; o.send(JSON.stringify({ t: 'pvp', from: c.id, d: num(+m.d, 1, 6), dir: +m.dir >= 0 ? 1 : -1 })); break; }
  }
}
function acceptBase(c, m) {
  try {
    const L = m.layers.map(b => { const a = zlib.gunzipSync(Buffer.from(b, 'base64')); if (a.length !== N) throw 0; return new Uint8Array(a); });
    if (L.length !== 3) throw 0;
    /* 브라우저 백업으로 월드를 되살릴 때는 시드·문·상자도 같이 받아요 */
    if (Number.isFinite(m.seed)) W.seed = m.seed >>> 0;
    if (Array.isArray(m.doors) && m.doors.length < 3000) W.doors = m.doors;
    if (m.cs && typeof m.cs === 'object' && JSON.stringify(m.cs).length < 2e6) W.cs = m.cs;
    if (m.fs && typeof m.fs === 'object' && JSON.stringify(m.fs).length < 2e6) W.fs = m.fs;
    W.layers = L; for (let i = 0; i < 3; i++) LV[i]++; baseOwner = null; dirty = true; console.log('월드 원본을 받았어요.');
    while (pending.length) { const p = pending.shift(); p.joined = true; sendInit(p); bcast({ t: 'pj', id: p.id, name: p.name }, p.id); }
    announceLeader();
  } catch (e) { console.log('잘못된 월드 데이터'); }
}

/* ---------- 아주 작은 WebSocket 구현 (RFC 6455) ---------- */
class Conn {
  constructor(sock) { this.s = sock; this.id = nextId++; this.buf = Buffer.alloc(0); this.frag = []; this.fragOp = 0; this.joined = false; this.named = false; this.name = ''; this.alive = true; }
  send(str) {
    if (!this.alive) return; const p = Buffer.from(str), n = p.length; let h;
    if (n < 126) { h = Buffer.from([0x81, n]); } else if (n < 65536) { h = Buffer.alloc(4); h[0] = 0x81; h[1] = 126; h.writeUInt16BE(n, 2); } else { h = Buffer.alloc(10); h[0] = 0x81; h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); }
    if (this.s.writableLength > 8e6) return;         // 느린 접속자는 건너뛰어요
    this.s.write(Buffer.concat([h, p]));
  }
  ctrl(op, payload) { if (!this.alive) return; const h = Buffer.from([0x80 | op, payload.length]); this.s.write(Buffer.concat([h, payload])); }
  feed(d) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      const b = this.buf; if (b.length < 2) return;
      const fin = !!(b[0] & 0x80), op = b[0] & 15, masked = !!(b[1] & 0x80); let len = b[1] & 127, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
      if (len > 8e6) return this.close();
      if (!masked) return this.close();
      if (b.length < off + 4 + len) return;
      const mask = b.subarray(off, off + 4), pl = Buffer.from(b.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < pl.length; i++) pl[i] ^= mask[i & 3];
      this.buf = b.subarray(off + 4 + len);
      if (op === 8) return this.close();
      if (op === 9) { this.ctrl(10, pl); continue; }
      if (op === 10) continue;
      if (op === 1 || op === 2) { this.fragOp = op; this.frag = [pl]; } else if (op === 0) this.frag.push(pl);
      if (fin && (op === 0 || op === 1 || op === 2)) { const full = Buffer.concat(this.frag); this.frag = []; if (this.fragOp === 1) { try { onMsg(this, full.toString('utf8')); } catch (e) { console.error(e); } } }
    }
  }
  close() { if (!this.alive) return; this.alive = false; try { this.s.end(); this.s.destroy(); } catch (_) { } onClose(this); }
}

const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url.startsWith('/?') || req.url === '/index.html') {
    fs.readFile(HTML, (e, d) => { if (e) { res.writeHead(500); res.end('게임 파일(' + path.basename(HTML) + ')을 찾을 수 없어요'); return; } res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }); res.end(d); });
  } else if (req.url === '/health') { res.writeHead(200); res.end('ok'); }
  else { res.writeHead(404); res.end('not found'); }
});
server.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key'];
  if (!key || (req.headers.upgrade || '').toLowerCase() !== 'websocket') { sock.destroy(); return; }
  const acc = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acc + '\r\n\r\n');
  sock.setNoDelay(true);
  const c = new Conn(sock); conns.set(c.id, c);
  sock.on('data', d => { try { c.feed(d); } catch (e) { console.error(e); c.close(); } });
  sock.on('close', () => { c.alive = false; onClose(c); });
  sock.on('error', () => { c.alive = false; onClose(c); });
  const hb = setInterval(() => { if (!c.alive) return clearInterval(hb); c.ctrl(9, Buffer.alloc(0)); }, 25000);
});
server.listen(PORT, '0.0.0.0', () => {
  console.log('\nPixelands 서버가 켜졌어요 (최대 ' + MAXP + '명)');
  console.log('  이 컴퓨터:  http://localhost:' + PORT);
  for (const list of Object.values(os.networkInterfaces())) for (const i of list || []) if (i.family === 'IPv4' && !i.internal) console.log('  같은 와이파이:  http://' + i.address + ':' + PORT);
  console.log('  (인터넷 친구는 공유기에서 포트 ' + PORT + '을 열거나 터널 서비스를 써야 해요)\n');
});
