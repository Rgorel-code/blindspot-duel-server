/* Blindspot Bandits — live duel server (guard vs thief), Cloudflare Workers + Durable Objects.
   /lobby          quick match: the first two waiting players get a fresh room code
   /room/CODE      one duel; a friend can join the same CODE
   /rank           global ladder (Elo) — answers once and closes
   The server relays positions, owns the clock and the result. Each side reports its own moves (the guard "caught",
   the thief "loot"/"escape") and the server checks them: thief speed, escape only at the map edge, time between
   lootings, and a catch only when the searchlight or a camera was really near the thief. */
const VER = 4, SETUP_MS = 20000, DUR_MS = 180000, MAX_LOOT = 3;
const MAPS = [{ w: 768, h: 1120 }, { w: 768, h: 1120 }];          // village, market (world px)
const CAMR = { bullet: 6.5 * 32, dome: 3 * 32, ptz: 7 * 32 };
const MAX_SPEED = 120, EDGE = 48, LOOT_GAP = 2500;
const json = (o) => JSON.stringify(o);
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'content-type' };
const reply = (o, st = 200) => new Response(json(o), { status: st, headers: { ...CORS, 'content-type': 'application/json' } });
const code = () => { const a = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = ''; for (let i = 0; i < 5; i++) s += a[Math.floor(Math.random() * a.length)]; return s; };
const clean = (s, n) => String(s || '').replace(/[<>&"]/g, '').slice(0, n);

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/' || url.pathname === '/health') return new Response('blindspot duel ok v' + VER, { headers: { 'content-type': 'text/plain', 'access-control-allow-origin': '*' } });
    if (url.pathname.startsWith('/street')) {                       // "My street": async raids on other players' camera layouts (plain HTTPS + CORS)
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
      return env.STREET.get(env.STREET.idFromName('global')).fetch(req);
    }
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    if (url.pathname === '/lobby') return env.LOBBY.get(env.LOBBY.idFromName('lobby')).fetch(req);
    if (url.pathname === '/rank') return env.RANK.get(env.RANK.idFromName('global')).fetch(req);
    const m = url.pathname.match(/^\/room\/([A-Z0-9]{4,8})$/);
    if (m) return env.ROOM.get(env.ROOM.idFromName(m[1])).fetch(req);
    return new Response('not found', { status: 404 });
  }
};

/* quick match: keeps at most one waiting player; the next one is paired with them */
export class Lobby {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.wait = null; }
  async fetch(req) {
    const pair = new WebSocketPair(), [client, server] = Object.values(pair);
    server.accept();
    const q = new URL(req.url).searchParams, name = clean(q.get('n') || 'Hráč', 16), id = clean(q.get('id'), 24);
    const me = { ws: server, name, id };
    if (this.wait && this.wait.ws.readyState === 1 && !(id && this.wait.id === id)) {
      const other = this.wait; this.wait = null; const room = code();
      try { other.ws.send(json({ t: 'match', room, opp: name })); other.ws.close(1000, 'matched'); } catch (e) {}
      try { server.send(json({ t: 'match', room, opp: other.name })); server.close(1000, 'matched'); } catch (e) {}
    } else {
      this.wait = me; server.send(json({ t: 'wait' }));
      server.addEventListener('close', () => { if (this.wait === me) this.wait = null; });
      server.addEventListener('error', () => { if (this.wait === me) this.wait = null; });
    }
    return new Response(null, { status: 101, webSocket: client });
  }
}

/* global Elo ladder */
export class Rank {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env; this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS p (id TEXT PRIMARY KEY, name TEXT, elo REAL, w INTEGER, l INTEGER, upd INTEGER)');
  }
  get(id, name) {
    const r = [...this.sql.exec('SELECT id,name,elo,w,l FROM p WHERE id=?', id)][0];
    if (r) return r;
    this.sql.exec('INSERT INTO p (id,name,elo,w,l,upd) VALUES (?,?,?,?,?,?)', id, name, 1000, 0, 0, Date.now());
    return { id, name, elo: 1000, w: 0, l: 0 };
  }
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/result' && req.method === 'POST') {     // from a Room: {win:{id,name}, lose:{id,name}}
      const b = await req.json(); if (!b.win || !b.lose || !b.win.id || !b.lose.id || b.win.id === b.lose.id) return Response.json({});
      const W = this.get(b.win.id, b.win.name), L = this.get(b.lose.id, b.lose.name);
      const ew = 1 / (1 + Math.pow(10, (L.elo - W.elo) / 400)), K = 24, d = Math.max(1, Math.round(K * (1 - ew)));
      this.sql.exec('UPDATE p SET elo=elo+?, w=w+1, name=?, upd=? WHERE id=?', d, b.win.name, Date.now(), b.win.id);
      this.sql.exec('UPDATE p SET elo=MAX(0,elo-?), l=l+1, name=?, upd=? WHERE id=?', d, b.lose.name, Date.now(), b.lose.id);
      return Response.json({ d, win: Math.round(W.elo + d), lose: Math.round(Math.max(0, L.elo - d)) });
    }
    const pair = new WebSocketPair(), [client, server] = Object.values(pair);
    server.accept();
    const id = clean(url.searchParams.get('id'), 24);
    const top = [...this.sql.exec('SELECT name,elo,w,l FROM p WHERE w+l>0 ORDER BY elo DESC LIMIT 20')].map(r => ({ n: r.name, e: Math.round(r.elo), w: r.w, l: r.l }));
    let me = null;
    if (id) { const r = [...this.sql.exec('SELECT elo,w,l FROM p WHERE id=?', id)][0]; if (r) { const pos = [...this.sql.exec('SELECT COUNT(*) AS c FROM p WHERE elo>? AND w+l>0', r.elo)][0].c + 1; me = { e: Math.round(r.elo), w: r.w, l: r.l, pos }; } }
    server.send(json({ t: 'rank', top, me })); server.close(1000, 'done');
    return new Response(null, { status: 101, webSocket: client });
  }
}

/* one duel room */
export class Room {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.p = []; this.st = null; }
  send(ws, o) { try { ws.send(json(o)); } catch (e) {} }
  other(ws) { return this.p.find(x => x.ws !== ws); }
  me(ws) { return this.p.find(x => x.ws === ws); }
  async fetch(req) {
    const pair = new WebSocketPair(), [client, server] = Object.values(pair);
    server.accept();
    if (this.p.length >= 2 || (this.st && this.st.over)) { this.send(server, { t: 'full' }); server.close(1000, 'full'); return new Response(null, { status: 101, webSocket: client }); }
    const q = new URL(req.url).searchParams;
    const pl = { ws: server, name: clean(q.get('n') || 'Hráč', 16), id: clean(q.get('id'), 24), role: null };
    this.p.push(pl);
    server.addEventListener('message', ev => this.onMsg(server, ev.data));
    server.addEventListener('close', () => this.onLeave(server));
    server.addEventListener('error', () => this.onLeave(server));
    if (this.p.length === 2) this.start(); else this.send(server, { t: 'wait' });
    return new Response(null, { status: 101, webSocket: client });
  }
  start() {
    const g = Math.random() < .5 ? 0 : 1;
    this.p[g].role = 'guard'; this.p[1 - g].role = 'thief';
    const now = Date.now(), di = Math.floor(Math.random() * MAPS.length);
    this.st = { seed: Math.floor(Math.random() * 1e9), di, t0: now, play: now + SETUP_MS, end: now + SETUP_MS + DUR_MS, loot: 0, lootAt: 0, over: false, cams: [], pos: null, spot: null, bad: 0, spray: {}, decoys: 0, radar: 0 };
    for (const p of this.p) this.send(p.ws, { t: 'start', v: VER, role: p.role, opp: this.other(p.ws).name, seed: this.st.seed, di, setup: SETUP_MS, dur: DUR_MS, maxLoot: MAX_LOOT, now });
    this.ctx.storage.setAlarm(this.st.play);
  }
  async alarm() {
    if (!this.st || this.st.over) return;
    const now = Date.now();
    if (!this.st.played && now >= this.st.play - 50) {
      this.st.played = true;
      for (const p of this.p) this.send(p.ws, { t: 'play', cams: this.st.cams });
      this.ctx.storage.setAlarm(this.st.end);
      return;
    }
    if (now >= this.st.end - 50) this.finish('guard', 'time');
  }
  nearThief(st) {                       // was the searchlight or a camera really near the thief?
    const t = st.pos; if (!t) return false;
    if (st.spot && st.spot.on && Math.hypot(st.spot.x - t.x, st.spot.y - (t.y - 14)) < 90) return true;
    const now = Date.now();
    for (let i = 0; i < st.cams.length; i++) { const c = st.cams[i]; if ((st.spray[i] || 0) > now) continue; const px = c[0] * 32 + 16, py = c[1] * 32 + 14; if (Math.hypot(px - t.x, py - t.y) < (CAMR[c[3]] || 200) + 40) return true; }
    return false;
  }
  onMsg(ws, data) {
    let m; try { m = JSON.parse(data); } catch (e) { return; }
    const me = this.me(ws), op = this.other(ws), st = this.st; if (!me || !st || st.over) return;
    if (m.t === 'ping') return this.send(ws, { t: 'pong', c: m.c, now: Date.now() });
    if (me.role === 'guard') {
      if (m.t === 'cams' && !st.played && Array.isArray(m.cams)) { st.cams = m.cams.slice(0, 4).map(c => [c[0] | 0, c[1] | 0, +c[2] || 0, ['bullet', 'dome', 'ptz'].includes(c[3]) ? c[3] : 'bullet']); return; }
      if (m.t === 'spot') { st.spot = { x: +m.x || 0, y: +m.y || 0, on: !!m.on }; if (op) this.send(op.ws, { t: 'spot', x: st.spot.x, y: st.spot.y, on: st.spot.on }); return; }
      if (m.t === 'flash' && op) return this.send(op.ws, { t: 'flash' });
      if (m.t === 'act' && st.played && m.k === 'radar' && st.radar < 2) { st.radar++; if (op) this.send(op.ws, { t: 'act', k: 'radar' }); return; }
      if (m.t === 'caught' && st.played) { if (this.nearThief(st)) return this.finish('guard', 'caught'); st.bad++; return; }
    } else {
      if (m.t === 'pos') {
        const now = Date.now(), x = +m.x || 0, y = +m.y || 0, mp = MAPS[st.di];
        if (st.pos && st.played) { const dt = Math.max(.05, (now - st.pos.t) / 1000), sp = Math.hypot(x - st.pos.x, y - st.pos.y) / dt; if (sp > MAX_SPEED * 1.6 && dt < 2) { st.bad++; if (st.bad > 6) return this.finish('guard', 'cheat'); } }
        st.pos = { x: Math.max(0, Math.min(mp.w, x)), y: Math.max(0, Math.min(mp.h, y)), t: now };
        if (op) this.send(op.ws, { t: 'pos', x: st.pos.x, y: st.pos.y, d: m.d, m: m.m, s: m.s });
        return;
      }
      if (m.t === 'act' && st.played) {                         // thief tricks: checked, then relayed to the guard
        const k = m.k, t = st.pos, num = v => Math.round(+v || 0);
        if (k === 'hide') { if (op) this.send(op.ws, { t: 'act', k, on: m.on ? 1 : 0 }); return; }
        if (k === 'sprint') { if (op) this.send(op.ws, { t: 'act', k }); return; }
        if (k === 'noise') { if (t && Math.hypot(num(m.x) - t.x, num(m.y) - t.y) < 7 * 32 + 40 && op) this.send(op.ws, { t: 'act', k, x: num(m.x), y: num(m.y) }); return; }
        if (k === 'decoy') { if (st.decoys < 2 && t) { st.decoys++; if (op) this.send(op.ws, { t: 'act', k, x: t.x, y: t.y, s: num(m.s) }); } return; }
        if (k === 'spray') { const i = m.i | 0, c = st.cams[i]; if (c && t && Math.hypot(c[0] * 32 + 16 - t.x, c[1] * 32 + 14 - (t.y - 14)) < 2.6 * 32 + 24) { st.spray[i] = Date.now() + 15000; if (op) this.send(op.ws, { t: 'act', k, i }); } return; }
        return;
      }
      if (m.t === 'loot' && st.played && st.loot < MAX_LOOT) {
        const now = Date.now(); if (now - st.lootAt < LOOT_GAP) return; st.lootAt = now; st.loot++;
        if (op) this.send(op.ws, { t: 'loot', n: st.loot, door: m.door }); this.send(ws, { t: 'loot', n: st.loot, door: m.door }); return;
      }
      if (m.t === 'escape' && st.played && st.loot > 0) {
        const t = st.pos, mp = MAPS[st.di];
        if (t && (t.x < EDGE || t.y < EDGE + 24 || t.x > mp.w - EDGE || t.y > mp.h - EDGE)) return this.finish('thief', 'escape');
        return;
      }
    }
  }
  async rank(win, lose) {
    try {
      if (!win || !lose || !win.id || !lose.id) return null;
      const r = await this.env.RANK.get(this.env.RANK.idFromName('global')).fetch('https://rank/result', { method: 'POST', body: json({ win: { id: win.id, name: win.name }, lose: { id: lose.id, name: lose.name } }) });
      return await r.json();
    } catch (e) { return null; }
  }
  async finish(win, why) {
    if (this.st.over) return; this.st.over = true; this.ctx.storage.deleteAlarm();
    const W = this.p.find(p => p.role === win), L = this.p.find(p => p.role !== win);
    const r = await this.rank(W, L);
    for (const p of this.p) this.send(p.ws, { t: 'end', win, why, you: p.role === win, loot: this.st.loot, elo: r ? (p === W ? r.win : r.lose) : null, d: r ? (p === W ? r.d : -r.d) : null });
    for (const p of this.p) try { p.ws.close(1000, 'over'); } catch (e) {}
  }
  async onLeave(ws) {
    const me = this.me(ws); this.p = this.p.filter(x => x.ws !== ws);
    if (!this.st || this.st.over) return;
    const op = this.p[0]; this.st.over = true; this.ctx.storage.deleteAlarm();
    const r = op ? await this.rank(op, me) : null;          // leaving a duel counts as a loss
    if (op) { this.send(op.ws, { t: 'end', win: op.role, why: 'left', you: true, loot: this.st.loot, elo: r ? r.win : null, d: r ? r.d : null }); try { op.ws.close(1000, 'over'); } catch (e) {} }
  }
}

/* "My street": every player can publish one camera layout (map + up to 4 cameras) under a short code.
   Others raid it as the thief against those cameras; the street counts raids and defences. */
export class Street {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env; this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS s (code TEXT PRIMARY KEY, owner TEXT UNIQUE, name TEXT, di INTEGER, cams TEXT, plays INTEGER, wins INTEGER, upd INTEGER)');
  }
  row(r) { return r ? { code: r.code, name: r.name, di: r.di, cams: JSON.parse(r.cams), plays: r.plays, wins: r.wins } : null; }
  async fetch(req) {
    const url = new URL(req.url), p = url.pathname.replace(/^\/street\/?/, '').split('/').filter(Boolean);
    try {
      if (req.method === 'POST' && p.length === 0) {                 // publish / update my street
        const b = await req.json(), id = clean(b.id, 24), name = clean(b.name || 'Hráč', 16), di = Math.max(0, Math.min(MAPS.length - 1, b.di | 0));
        if (!id || !Array.isArray(b.cams) || !b.cams.length) return reply({ err: 'bad' }, 400);
        const mp = MAPS[di], cams = b.cams.slice(0, 4).map(c => [Math.max(0, Math.min(mp.w / 32 - 1, c[0] | 0)), Math.max(0, Math.min(mp.h / 32 - 1, c[1] | 0)), +(+c[2] || 0).toFixed(3), ['bullet', 'dome', 'ptz'].includes(c[3]) ? c[3] : 'bullet']);
        const old = [...this.sql.exec('SELECT code FROM s WHERE owner=?', id)][0];
        const cd = old ? old.code : code();
        if (old) this.sql.exec('UPDATE s SET name=?, di=?, cams=?, plays=0, wins=0, upd=? WHERE owner=?', name, di, json(cams), Date.now(), id);
        else this.sql.exec('INSERT INTO s (code,owner,name,di,cams,plays,wins,upd) VALUES (?,?,?,?,?,?,?,?)', cd, id, name, di, json(cams), 0, 0, Date.now());
        return reply({ code: cd });
      }
      if (req.method === 'GET' && p[0] === 'random') {
        const not = clean(url.searchParams.get('not'), 24);
        const r = [...this.sql.exec('SELECT * FROM s WHERE owner<>? ORDER BY RANDOM() LIMIT 1', not || '-')][0];
        return reply(this.row(r) || { err: 'none' }, r ? 200 : 404);
      }
      if (req.method === 'GET' && p[0] === 'top') {
        const top = [...this.sql.exec('SELECT code,name,plays,wins FROM s WHERE plays>=3 ORDER BY (wins*1.0/plays) DESC, plays DESC LIMIT 10')];
        return reply({ top });
      }
      if (req.method === 'GET' && p[0] === 'mine') {
        const r = [...this.sql.exec('SELECT * FROM s WHERE owner=?', clean(url.searchParams.get('id'), 24))][0];
        return reply(this.row(r) || {});
      }
      if (p[0] && /^[A-Z0-9]{4,8}$/.test(p[0])) {
        const cd = p[0];
        if (req.method === 'POST' && p[1] === 'result') {
          const b = await req.json();
          this.sql.exec('UPDATE s SET plays=plays+1, wins=wins+? WHERE code=?', b.escaped ? 0 : 1, cd);
          return reply({ ok: true });
        }
        const r = [...this.sql.exec('SELECT * FROM s WHERE code=?', cd)][0];
        return reply(this.row(r) || { err: 'none' }, r ? 200 : 404);
      }
    } catch (e) { return reply({ err: 'bad' }, 400); }
    return reply({ err: 'none' }, 404);
  }
}
