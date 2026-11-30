/* Blindspot Bandits — live duel server (guard vs thief), Cloudflare Workers + Durable Objects.
   /lobby          quick match: the first two waiting players get a fresh room code
   /room/CODE      one duel; a friend can join the same CODE
   /rank           global ladder (Elo) — answers once and closes
   The server relays positions, owns the clock and the result. Each side reports its own moves (the guard "caught",
   the thief "loot"/"escape") and the server checks them: thief speed, escape only at the map edge, time between
   lootings, and a catch only when the searchlight or a camera was really near the thief. */
const VER = 2, SETUP_MS = 20000, DUR_MS = 180000, MAX_LOOT = 3;
const MAPS = [{ w: 768, h: 1120 }, { w: 768, h: 1120 }];          // village, market (world px)
const CAMR = { bullet: 6.5 * 32, dome: 3 * 32, ptz: 7 * 32 };
const MAX_SPEED = 120, EDGE = 48, LOOT_GAP = 2500;
const json = (o) => JSON.stringify(o);
const code = () => { const a = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = ''; for (let i = 0; i < 5; i++) s += a[Math.floor(Math.random() * a.length)]; return s; };
const clean = (s, n) => String(s || '').replace(/[<>&"]/g, '').slice(0, n);

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/' || url.pathname === '/health') return new Response('blindspot duel ok v' + VER, { headers: { 'content-type': 'text/plain', 'access-control-allow-origin': '*' } });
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
    this.st = { seed: Math.floor(Math.random() * 1e9), di, t0: now, play: now + SETUP_MS, end: now + SETUP_MS + DUR_MS, loot: 0, lootAt: 0, over: false, cams: [], pos: null, spot: null, bad: 0 };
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
    for (const c of st.cams) { const px = c[0] * 32 + 16, py = c[1] * 32 + 14; if (Math.hypot(px - t.x, py - t.y) < (CAMR[c[3]] || 200) + 40) return true; }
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
      if (m.t === 'caught' && st.played) { if (this.nearThief(st)) return this.finish('guard', 'caught'); st.bad++; return; }
    } else {
      if (m.t === 'pos') {
        const now = Date.now(), x = +m.x || 0, y = +m.y || 0, mp = MAPS[st.di];
        if (st.pos && st.played) { const dt = Math.max(.05, (now - st.pos.t) / 1000), sp = Math.hypot(x - st.pos.x, y - st.pos.y) / dt; if (sp > MAX_SPEED * 1.6 && dt < 2) { st.bad++; if (st.bad > 6) return this.finish('guard', 'cheat'); } }
        st.pos = { x: Math.max(0, Math.min(mp.w, x)), y: Math.max(0, Math.min(mp.h, y)), t: now };
        if (op) this.send(op.ws, { t: 'pos', x: st.pos.x, y: st.pos.y, d: m.d, m: m.m, s: m.s });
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
