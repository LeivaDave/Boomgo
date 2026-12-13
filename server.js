'use strict';
// Servidor en línea de Boomgo. Sin dependencias: solo Node.js (versión 18 o más).
const http = require('http'), crypto = require('crypto'), fs = require('fs'), vm = require('vm'), path = require('path');
const PORT = process.env.PORT || 8080;
const MAX_ROOMS = +process.env.MAX_ROOMS || 40;
const CORE = fs.readFileSync(path.join(__dirname, 'gamecore.js'), 'utf8');
const ARENAS = ['classic', 'rock', 'ast', 'cryo', 'bh', 'mc'];
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const TICK = 1 / 60;
const pick = a => a[Math.floor(Math.random() * a.length)];

// ---------- Identidad de jugadores (Supabase) ----------
// El servidor NO confía en lo que diga el cliente: recibe el token de sesión, se lo pregunta a Supabase
// y de ahí saca el nombre de usuario y la skin equipada. Solo usa la llave PÚBLICA (publishable); no necesita llaves secretas.
const SBU = process.env.SUPABASE_URL || 'https://pecvfiablbfteaquybgx.supabase.co';
const SBK = process.env.SUPABASE_KEY || 'sb_publishable_ptJ_Yt6U-g1wrdIzQTBAqA_BJncAvFC';
const SKINS = ['default', 'invierno', 'ninja', 'alien', 'alfa', 'astronauta', 'dorado', 'rockero', 'zombie_rockero', 'pulpo'];
function cleanName(n) { return String(n || '').replace(/[^\p{L}\p{N}_\- ]/gu, '').trim().slice(0, 14); }
async function sbGet(pathq, tok) {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), 4000);
  try {
    const r = await fetch(SBU + pathq, { headers: { apikey: SBK, Authorization: 'Bearer ' + tok }, signal: ac.signal });
    if (!r.ok) return null; return await r.json();
  } catch (e) { return null; } finally { clearTimeout(t); }
}
async function verify(tok) {
  const u = await sbGet('/auth/v1/user', tok); if (!u || !u.id) return null;
  const pr = await sbGet('/rest/v1/profiles?select=username,equipped_skin&id=eq.' + encodeURIComponent(u.id), tok);
  if (!pr || !pr[0]) return null;
  const name = cleanName(pr[0].username); if (!name) return null;
  const skin = SKINS.includes(pr[0].equipped_skin) ? pr[0].equipped_skin : 'default';
  return { uid: u.id, name, skin };
}

// ---------- WebSocket mínimo (RFC 6455) ----------
class Conn {
  constructor(socket) {
    this.s = socket; this.buf = Buffer.alloc(0); this.alive = true; this.room = null; this.slot = -1;
    this.uid = null; this.name = ''; this.skin = 'default'; this.helloAt = 0; this.count = 0; this.winStart = Date.now(); this.onmsg = null; this.onclose = null;
    socket.on('data', d => { this.buf = Buffer.concat([this.buf, d]); this.parse(); });
    socket.on('close', () => this.close()); socket.on('error', () => this.close());
  }
  parse() {
    while (this.buf.length >= 2) {
      const b0 = this.buf[0], b1 = this.buf[1], op = b0 & 15, masked = (b1 & 128) !== 0;
      let len = b1 & 127, off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
      if (len > 8192) { this.close(); return; }
      const need = off + (masked ? 4 : 0) + len;
      if (this.buf.length < need) return;
      let payload = Buffer.from(this.buf.slice(off + (masked ? 4 : 0), need));
      if (masked) { const m = this.buf.slice(off, off + 4); for (let i = 0; i < payload.length; i++) payload[i] ^= m[i & 3]; }
      this.buf = this.buf.slice(need);
      if (op === 8) { this.close(); return; }
      if (op === 9) { this.raw(10, payload); continue; }
      if (op === 1) {
        const now = Date.now();
        if (now - this.winStart > 1000) { this.winStart = now; this.count = 0; }
        if (++this.count > 80) { this.close(); return; }
        if (this.onmsg) this.onmsg(payload.toString('utf8'));
      }
    }
  }
  raw(op, payload) {
    if (!this.alive) return;
    const n = payload.length; let h;
    if (n < 126) h = Buffer.from([128 | op, n]);
    else if (n < 65536) { h = Buffer.alloc(4); h[0] = 128 | op; h[1] = 126; h.writeUInt16BE(n, 2); }
    else { h = Buffer.alloc(10); h[0] = 128 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); }
    try { this.s.write(Buffer.concat([h, payload])); } catch (e) { this.close(); }
  }
  send(o) { this.raw(1, Buffer.from(typeof o === 'string' ? o : JSON.stringify(o))); }
  close() { if (!this.alive) return; this.alive = false; try { this.s.destroy(); } catch (e) {} if (this.onclose) this.onclose(); }
}

// ---------- Mundo del juego (el mismo código del juego, sin pantalla) ----------
function makeCtx() {
  const P = () => new Proxy(function () {}, { get: (t, k) => k === 'naturalWidth' ? 100 : k === 'naturalHeight' ? 100 : k === 'dataset' ? {} : k === Symbol.toPrimitive ? () => 0 : k === 'length' ? 0 : P(), apply: () => P(), set: () => true, construct: () => P() });
  const el = () => ({ getContext: () => P(), querySelector: () => P(), classList: { toggle() {}, add() {}, remove() {}, contains: () => false }, style: {}, addEventListener() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 132 }), firstChild: {}, click() {}, appendChild() {}, innerHTML: '', textContent: '', dataset: {} });
  const sandbox = {
    console, document: { getElementById: () => el(), createElement: () => el(), querySelectorAll: () => [], body: { classList: { contains: () => false, toggle() {} } }, documentElement: { style: { setProperty() {} } } },
    window: { devicePixelRatio: 1 }, innerWidth: 390, innerHeight: 800, performance: { now: () => Date.now() },
    addEventListener() {}, requestAnimationFrame() {}, setInterval() { return 0; }, setTimeout() { return 0; }, clearTimeout() {},
    Image: function () { return { naturalWidth: 0, naturalHeight: 0 }; }, URLSearchParams: URLSearchParams, location: { search: '' }, localStorage: { getItem: () => null, setItem() {} }
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(CORE, ctx, { timeout: 10000 });
  return ctx;
}

// ---------- Salas ----------
const rooms = new Map();
function newCode() { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; for (;;) { let c = ''; for (let i = 0; i < 4; i++) c += A[Math.floor(Math.random() * A.length)]; if (!rooms.has(c)) return c; } }

class Room {
  constructor(pub, mode) { this.code = newCode(); this.pub = pub; this.mode = mode || 'pvp'; this.players = [null, null, null, null]; this.host = null; this.state = 'lobby'; this.ctx = null; this.startAt = pub ? Date.now() + 30000 : 0; this.tickN = 0; rooms.set(this.code, this); }
  humans() { return this.players.filter(Boolean); }
  add(conn) {
    if (this.mode === 'story' && this.humans().length >= 2) return false;
    const slot = this.players.findIndex(p => !p); if (slot < 0) return false;
    this.players[slot] = conn; conn.room = this; conn.slot = slot; if (!this.host) this.host = conn;
    if (this.pub && this.humans().length >= 2) this.startAt = Math.min(this.startAt, Date.now() + 10000);
    this.info(); return true;
  }
  remove(conn) {
    const i = this.players.indexOf(conn); if (i < 0) return;
    this.players[i] = null; conn.room = null; conn.slot = -1;
    if (this.state === 'play' && this.ctx) { try { this.ctx.NET.leave(i); } catch (e) {} }
    if (this.host === conn) this.host = this.humans()[0] || null;
    if (!this.humans().length) { rooms.delete(this.code); this.ctx = null; return; }
    if (this.state === 'lobby') this.info();
  }
  info() {
    const p = []; this.players.forEach((c, s) => { if (c) p.push({ s, n: c.name || '', k: c.skin || 'default' }); });
    const cd = this.pub && this.state === 'lobby' ? Math.max(0, Math.ceil((this.startAt - Date.now()) / 1000)) : 0;
    this.players.forEach((c, s) => { if (c) c.send({ t: 'room', code: this.code, pub: this.pub ? 1 : 0, story: this.mode === 'story' ? 1 : 0, p, me: s, host: this.host ? this.host.slot : -1, cd }); });
  }
  pl() { return this.players.map(c => c ? { n: c.name || '', k: c.skin || 'default' } : null); }
  begin() {
    if (this.state !== 'lobby') return;
    const hs = this.humans(); if (!hs.length) return;
    this.players = [null, null, null, null]; hs.forEach((c, i) => { this.players[i] = c; c.slot = i; });
    this.ctx = makeCtx();
    if (this.mode === 'story') {
      this.ctx.NET.startStory(hs.length); this.state = 'play'; this.tickN = 0;
      this.players.forEach((c, i) => { if (c) c.send({ t: 'start', slot: i, arena: 'classic', n: hs.length, story: '1-1', pl: this.pl() }); });
      return;
    }
    const arena = pick(ARENAS);
    this.ctx.NET.start(arena, hs.length); this.state = 'play'; this.tickN = 0;
    this.players.forEach((c, i) => { if (c) c.send({ t: 'start', slot: i, arena, n: hs.length, pl: this.pl() }); });
  }
  endStory() {
    this.state = 'lobby'; this.ctx = null;
    this.players.forEach(c => { if (c) c.send({ t: 'storyend' }); });
    this.info();
  }
  tick() {
    try { this.ctx.NET.tick(TICK); } catch (e) { console.error('tick error', e.message); return; }
    if (this.mode === 'tourn') {
      let f = null; try { f = this.ctx.NET.fin(); if (!f && Date.now() - this.t0 > 360000) f = { w: this.ctx.NET.tlead() }; } catch (e) {}
      if (f) { this.tm.t.matchEnd(this, f); return; }
    }
    if (this.mode === 'story' && this.ctx.NET.sfin()) { this.endStory(); return; }
    if (++this.tickN % 3 === 0) {
      let snap; try { snap = JSON.stringify(this.ctx.NET.snap()); } catch (e) { console.error('snap error', e.message); return; }
      this.players.forEach(c => { if (c) c.send(snap); });
    }
  }
}

function handle(conn, raw) {
  let m; try { m = JSON.parse(raw); } catch (e) { return; }
  if (!m || typeof m.t !== 'string') return;
  const r = conn.room;
  switch (m.t) {
    case 'hello': {
      const tok = typeof m.tok === 'string' ? m.tok : '';
      if (!tok || tok.length > 4096 || Date.now() - conn.helloAt < 3000) return;
      conn.helloAt = Date.now();
      conn.vp = verify(tok).then(v => {
        if (!conn.alive) return;
        if (v) { conn.uid = v.uid; conn.name = v.name; conn.skin = v.skin; } else { conn.uid = null; conn.name = ''; conn.skin = 'default'; }
        const rm = conn.room; if (!rm) return;
        if (rm.state === 'lobby') rm.info(); else rm.players.forEach(c => { if (c) c.send({ t: 'pl', pl: rm.pl() }); });
      }).catch(() => {});
      break;
    }
    case 'tq': case 'tparty': case 'tpjoin': {
      Promise.resolve(conn.vp).then(() => { if (!conn.alive) return; if (m.t === 'tq') tqJoin(conn, m); else if (m.t === 'tparty') partyCreate(conn); else partyJoin(conn, m.code); });
      break;
    }
    case 'tqleave': tqLeave(conn); break;
    case 'tdbg': if (TEST_MODE && r && r.tm) { const w = +m.w; try { r.tm.t.matchEnd(r, { w: r.tmTeam.indexOf(w) }); } catch (e) {} } break;
    case 'quick': {
      if (r || conn.tour || conn.tq || conn.party) return;
      let room = [...rooms.values()].find(x => x.pub && x.state === 'lobby' && x.humans().length < 4);
      if (!room) { if (rooms.size >= MAX_ROOMS) { conn.send({ t: 'err', m: 'Servidor lleno, intenta en un momento' }); return; } room = new Room(true); }
      room.add(conn); break;
    }
    case 'create': {
      if (r || conn.tour || conn.tq || conn.party) return;
      if (rooms.size >= MAX_ROOMS) { conn.send({ t: 'err', m: 'Servidor lleno, intenta en un momento' }); return; }
      new Room(false).add(conn); break;
    }
    case 'screate': {
      if (r || conn.tour || conn.tq || conn.party) return;
      if (rooms.size >= MAX_ROOMS) { conn.send({ t: 'err', m: 'Servidor lleno, intenta en un momento' }); return; }
      new Room(false, 'story').add(conn); break;
    }
    case 'join': {
      if (r || conn.tour || conn.tq || conn.party) return;
      const room = rooms.get(String(m.code || '').toUpperCase());
      if (!room) { conn.send({ t: 'err', m: 'No existe esa sala' }); return; }
      if (room.state !== 'lobby') { conn.send({ t: 'err', m: 'Esa partida ya empezó' }); return; }
      if (!room.add(conn)) conn.send({ t: 'err', m: 'La sala está llena' });
      break;
    }
    case 'start': if (r && r.state === 'lobby' && r.host === conn) r.begin(); break;
    case 'in': if (r && r.state === 'play' && conn.slot >= 0) { try { r.ctx.NET.inp(conn.slot, m.x, m.y); } catch (e) {} } break;
    case 'act': if (r && r.state === 'play' && conn.slot >= 0 && ['b', 'z', 'd', 'pR', 'pI', 'aR', 'aI'].includes(m.a)) { try { r.ctx.NET.act(conn.slot, m.a); } catch (e) {} } break;
    case 'rematch': if (r && r.state === 'play' && r.mode !== 'story' && r.mode !== 'tourn') { try { r.ctx.NET.rematch(pick(ARENAS)); } catch (e) {} } break;
    case 'leave': if (conn.tour || conn.tq || conn.party) tqLeave(conn); if (conn.room) conn.room.remove(conn); break;
  }
}

// ---------- Torneos ----------
// Entradas: 'solo' (1 contra 1) o 'duo' (2 contra 2). Tamaño del cuadro: 2, 3 o 4 participantes (jugadores o parejas).
// El servidor decide quién gana y paga los premios; el cliente no puede dar créditos ni experiencia.
const AWARD_SECRET = process.env.AWARD_SECRET || '';
const TEST_MODE = process.env.TEST_MODE === '1';
const T_WIN_CR = 5, T_WIN_XP = 120, T_CHAMP_CR = 10, T_CHAMP_XP = 300;
const TQ = new Map(), TRAND = { 2: [], 3: [], 4: [] }, parties = new Map(), tourneys = new Map();
let tidN = 0;
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const nm = c => c.name || 'Jugador';
const entLabel = e => e.conns.map(nm).join(' + ');
function terr(conn, msg) { conn.send({ t: 'terr', m: msg }); }
function newPartyCode() { for (;;) { let c = ''; for (let i = 0; i < 4; i++) c += '23456789'[Math.floor(Math.random() * 8)]; if (!parties.has(c)) return c; } }

async function award(conn, tid, key, credits, xp, win, champ) {
  if (!AWARD_SECRET || !conn.uid) return null;
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), 5000);
  try {
    const r = await fetch(SBU + '/rest/v1/rpc/award_tourney', {
      method: 'POST', signal: ac.signal, headers: { apikey: SBK, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_secret: AWARD_SECRET, p_uid: conn.uid, p_tid: tid, p_key: key, p_credits: credits, p_xp: xp, p_win: !!win, p_champ: !!champ })
    });
    const j = await r.json().catch(() => null);
    if (j === 'ok') conn.send({ t: 'tprize', credits, xp, key });
    else if (j === 'limite_diario') conn.send({ t: 'tprize', credits: 0, xp: 0, key, lim: 1 });
    return j;
  } catch (e) { return null; } finally { clearTimeout(t); }
}

function partyInfo(p) {
  p.members.forEach(c => c.send({ t: 'party', code: p.code, names: p.members.map(nm), host: p.host === c ? 1 : 0 }));
}
function partyCreate(conn) {
  if (!conn.uid) return terr(conn, 'Inicia sesión para jugar torneos');
  if (conn.room || conn.tour || conn.tq || conn.party) return terr(conn, 'Ya estás en una partida, cola o dúo');
  const p = { code: newPartyCode(), host: conn, members: [conn] }; parties.set(p.code, p); conn.party = p; partyInfo(p);
}
function partyJoin(conn, code) {
  if (!conn.uid) return terr(conn, 'Inicia sesión para jugar torneos');
  if (conn.room || conn.tour || conn.tq || conn.party) return terr(conn, 'Ya estás en una partida, cola o dúo');
  const p = parties.get(String(code || '').toUpperCase());
  if (!p) return terr(conn, 'No existe ese código de dúo');
  if (p.members.length >= 2) return terr(conn, 'Ese dúo ya está completo');
  if (p.members[0].uid === conn.uid) return terr(conn, 'Ese dúo es tuyo');
  p.members.push(conn); conn.party = p; partyInfo(p);
}
function partyLeave(conn) {
  const p = conn.party; if (!p) return; conn.party = null;
  p.members = p.members.filter(c => c !== conn);
  if (!p.members.length) { parties.delete(p.code); return; }
  if (p.host === conn) { p.members.forEach(c => { c.party = null; c.send({ t: 'party', none: 1, m: 'El anfitrión salió del dúo' }); }); parties.delete(p.code); }
  else partyInfo(p);
}
function qStatus(type, size) {
  const k = type + ':' + size, q = TQ.get(k) || [];
  const have = q.length;
  const sendTo = [];
  q.forEach(e => e.conns.forEach(c => sendTo.push(c)));
  if (type === 'duo') TRAND[size].forEach(c => sendTo.push(c));
  sendTo.forEach(c => c.send({ t: 'tq', type, size, have, need: size, pool: type === 'duo' ? TRAND[size].length : 0 }));
}
function tqJoin(conn, m) {
  if (!conn.uid) return terr(conn, 'Inicia sesión para jugar torneos');
  const type = m.type, size = +m.size;
  if (!['solo', 'duo'].includes(type) || ![2, 3, 4].includes(size)) return;
  if (conn.room || conn.tour || conn.tq) return terr(conn, 'Ya estás en una partida o en cola');
  const k = type + ':' + size; if (!TQ.has(k)) TQ.set(k, []);
  if (type === 'solo') {
    if (conn.party) return terr(conn, 'Sal de tu dúo para jugar solo');
    const e = { conns: [conn], out: false }; conn.tq = k; conn.ent = e; TQ.get(k).push(e);
  } else if (m.rand) {
    if (conn.party) return terr(conn, 'Estás en un dúo con amigo');
    conn.tq = 'r:' + size; TRAND[size].push(conn);
    if (TRAND[size].length >= 2) {
      const a = TRAND[size].shift(), b = TRAND[size].shift(), e = { conns: [a, b], out: false };
      a.tq = b.tq = k; a.ent = b.ent = e; TQ.get(k).push(e);
    }
  } else {
    const p = conn.party;
    if (!p || p.host !== conn || p.members.length < 2) return terr(conn, 'Primero forma un dúo con un amigo');
    const e = { conns: p.members.slice(), out: false };
    e.conns.forEach(c => { c.tq = k; c.ent = e; c.party = null; }); parties.delete(p.code); TQ.get(k).push(e);
  }
  qStatus(type, size);
  const q = TQ.get(k);
  if (q.length >= size) { const es = q.splice(0, size); es.forEach(e => e.conns.forEach(c => { c.tq = null; })); new Tournament(type, size, es); }
}
function tqLeave(conn) {
  if (conn.tq) {
    const k = conn.tq;
    if (k.startsWith('r:')) { const s = +k.slice(2); TRAND[s] = TRAND[s].filter(c => c !== conn); conn.tq = null; qStatus('duo', s); return; }
    const q = TQ.get(k) || [], i = q.findIndex(e => e.conns.includes(conn));
    if (i >= 0) { const e = q.splice(i, 1)[0]; e.conns.forEach(c => { c.tq = null; c.ent = null; if (c !== conn) c.send({ t: 'tx', m: 'Tu compañero salió de la cola' }); }); }
    const [type, size] = k.split(':'); qStatus(type, +size); return;
  }
  if (conn.tour) conn.tour.leave(conn);
  if (conn.party) partyLeave(conn);
}

class Tournament {
  constructor(type, size, entrants) {
    this.id = 'T' + (++tidN) + '-' + Date.now().toString(36); this.type = type; this.size = size;
    this.es = shuffle(entrants.slice()); this.es.forEach((e, i) => { e.i = i; e.st = 'wait'; e.conns.forEach(c => { c.tour = this; c.ent = e; }); });
    const R = (a, b) => ({ a, b, w: null, room: null, started: false, done: false });
    if (size === 2) this.rounds = [{ name: 'Final', ms: [R({ e: 0 }, { e: 1 })] }];
    else if (size === 3) this.rounds = [{ name: 'Semifinal', ms: [R({ e: 0 }, { e: 1 })] }, { name: 'Final', ms: [R({ from: [0, 0] }, { e: 2 })] }];
    else this.rounds = [{ name: 'Semifinales', ms: [R({ e: 0 }, { e: 1 }), R({ e: 2 }, { e: 3 })] }, { name: 'Final', ms: [R({ from: [0, 0] }, { from: [0, 1] })] }];
    this.nextAt = Date.now() + 10000; this.finished = false; this.champ = null; this.note = '¡Torneo listo! Las partidas empiezan en unos segundos';
    tourneys.set(this.id, this); this.broadcast();
  }
  ent(ref) { if (ref.e !== undefined) return this.es[ref.e]; const m = this.rounds[ref.from[0]].ms[ref.from[1]]; return m.done ? m.w : undefined; }
  label(ref) { const e = this.ent(ref); if (e) return entLabel(e); if (ref.from) return 'Ganador ' + (this.rounds[ref.from[0]].ms.length > 1 ? 'semifinal ' + (ref.from[1] + 1) : 'anterior'); return '—'; }
  msg(e) {
    const rounds = this.rounds.map(r => ({ name: r.name, ms: r.ms.map(m => { const ea = this.ent(m.a), eb = this.ent(m.b); return { a: this.label(m.a), b: this.label(m.b), w: m.done && m.w ? (m.w === ea ? 0 : 1) : null, live: m.started && !m.done, bye: !!m.bye }; }) }));
    return { t: 'tb', tid: this.id, type: this.type, size: this.size, rounds, me: e ? { st: e.st } : null, champ: this.champ ? entLabel(this.champ) : null, fin: this.finished ? 1 : 0, cd: Math.max(0, Math.ceil((this.nextAt - Date.now()) / 1000)), note: this.note };
  }
  broadcast() { this.es.forEach(e => e.conns.forEach(c => { if (c.alive && c.tour === this) c.send(this.msg(e)); })); }
  leave(conn) {
    const e = conn.ent; conn.tour = null;
    if (conn.room && conn.room.tm) { try { conn.room.remove(conn); } catch (x) {} }
    if (e && !e.out) { e.out = true; e.st = 'out'; this.note = nm(conn) + ' salió del torneo'; }
    conn.ent = null; this.step(); this.broadcast(); this.check();
  }
  check() {
    if (this.es.every(e => e.conns.every(c => c.tour !== this))) this.destroy();
  }
  destroy() { tourneys.delete(this.id); this.rounds.forEach(r => r.ms.forEach(m => { if (m.room) { m.room.state = 'dead'; rooms.delete(m.room.code); m.room.ctx = null; } })); }
  step() {
    if (this.finished) return;
    // victorias por abandono y partidas listas
    for (let ri = 0; ri < this.rounds.length; ri++) for (const m of this.rounds[ri].ms) {
      if (m.started) continue;
      const ea = this.ent(m.a), eb = this.ent(m.b); if (!ea || !eb) continue;
      if (ea.out || eb.out) {
        m.started = m.done = true; m.bye = true;
        if (ea.out && eb.out) { m.w = { conns: [], out: true, st: 'out' }; } else { m.w = ea.out ? eb : ea; }
        this.afterMatch(ri, m, false);
        return this.step();
      }
      if (Date.now() >= this.nextAt) this.startMatch(ri, m, ea, eb);
    }
  }
  startMatch(ri, m, ea, eb) {
    m.started = true; ea.st = eb.st = 'play';
    const rm = new Room(false, 'tourn'); rm.tm = { t: this, m, ri };
    let act, team;
    if (this.type === 'solo') { act = [1, 0, 0, 1]; team = [0, -1, -1, 1]; rm.players = [ea.conns[0], null, null, eb.conns[0]]; }
    else { act = [1, 1, 1, 1]; team = [0, 0, 1, 1]; rm.players = [ea.conns[0], ea.conns[1], eb.conns[0], eb.conns[1]]; }
    rm.tmTeam = team; rm.tmEnt = [ea, eb];
    rm.players.forEach((c, s) => { if (c) { c.room = rm; c.slot = s; } });
    rm.host = rm.players.find(Boolean);
    const arena = pick(ARENAS); rm.ctx = makeCtx(); rm.ctx.NET.startT(arena, act, team); rm.state = 'play'; rm.t0 = Date.now(); rm.tickN = 0;
    const pl = rm.pl(); const rname = this.rounds[ri].name;
    rm.players.forEach((c, s) => { if (c) c.send({ t: 'start', slot: s, arena, n: 4, pl, tm: { act, team, r: rname, type: this.type } }); });
    m.room = rm; this.note = rname + ' en juego'; this.broadcast();
  }
  matchEnd(room, f) {
    const { m, ri } = room.tm; if (m.done) return; m.done = true;
    const wTeam = room.tmTeam[f.w], we = room.tmEnt[wTeam], le = room.tmEnt[1 - wTeam];
    m.w = we; le.st = 'out'; le.out = true;
    room.players.forEach(c => { if (c) { c.room = null; c.slot = -1; } });
    room.state = 'dead'; rooms.delete(room.code); room.ctx = null; m.room = null;
    // premios: cada integrante del equipo ganador que siga conectado
    we.conns.forEach(c => { if (c.tour === this) { award(c, this.id, 'm' + ri + '_' + this.rounds[ri].ms.indexOf(m), T_WIN_CR, T_WIN_XP, true, false); } });
    this.afterMatch(ri, m, true);
  }
  afterMatch(ri, m, real) {
    const last = ri === this.rounds.length - 1;
    if (last) {
      this.finished = true; this.champ = m.w;
      if (m.w && m.w.conns.length) { m.w.st = 'champ'; this.note = '🏆 ¡Campeón: ' + entLabel(m.w) + '!';
        if (real) m.w.conns.forEach(c => { if (c.tour === this) award(c, this.id, 'champ', T_CHAMP_CR, T_CHAMP_XP, false, true); }); }
      else this.note = 'El torneo terminó sin campeón';
      this.es.forEach(e => { if (e.st === 'wait' || e.st === 'play') e.st = 'out'; });
      this.broadcast(); setTimeout(() => { this.es.forEach(e => e.conns.forEach(c => { if (c.tour === this) { c.tour = null; c.ent = null; } })); this.destroy(); }, 60000); return;
    }
    if (m.w && m.w.conns.length) { m.w.st = 'wait'; this.note = entLabel(m.w) + ' avanza a la ' + this.rounds[ri + 1].name; }
    this.nextAt = Date.now() + (real ? 8000 : 2000);
    this.broadcast();
  }
}
setInterval(() => { for (const t of [...tourneys.values()]) { t.step(); if (!t.finished) t.broadcast(); } }, 1000);

// ---------- HTTP + WebSocket ----------
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'access-control-allow-origin': '*' });
  res.end('Boomgo servidor OK\nsalas: ' + rooms.size + '\n');
});
server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key || (req.headers.upgrade || '').toLowerCase() !== 'websocket') { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  socket.setNoDelay(true);
  const conn = new Conn(socket);
  conn.onmsg = raw => handle(conn, raw);
  conn.onclose = () => { try { tqLeave(conn); } catch (e) {} if (conn.room) conn.room.remove(conn); };
  const ping = setInterval(() => { if (!conn.alive) clearInterval(ping); else conn.raw(9, Buffer.alloc(0)); }, 25000);
});

// reloj fijo a 60 pasos por segundo para todas las salas en juego
let last = Date.now(), acc = 0;
setInterval(() => {
  const now = Date.now(); acc = Math.min(0.25, acc + (now - last) / 1000); last = now;
  while (acc >= TICK) { acc -= TICK; for (const r of rooms.values()) if (r.state === 'play' && r.ctx) r.tick(); }
}, 8);
// salas públicas: arrancan solas con la cuenta regresiva
setInterval(() => {
  const now = Date.now();
  for (const r of rooms.values()) {
    if (r.state !== 'lobby' || !r.pub) continue;
    if (r.humans().length >= 4 || now >= r.startAt) r.begin(); else r.info();
  }
}, 1000);

server.listen(PORT, () => console.log('Boomgo servidor escuchando en el puerto ' + PORT));
