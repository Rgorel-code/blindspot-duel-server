/* Blindspot Bandits — live duel server (guard vs thief), Cloudflare Workers + Durable Objects.
   /lobby          quick match: the first two waiting players get a fresh room code
   /room/CODE      one duel; a friend can join the same CODE
   The server relays positions, owns the clock and the result; each side is the authority for its own moves:
   the guard decides "caught", the thief decides "loot" and "escape". */
const VER = 1, SETUP_MS = 20000, DUR_MS = 180000, MAX_LOOT = 3;
const json = (o) => JSON.stringify(o);
const code = () => { const a = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = ''; for (let i = 0; i < 5; i++) s += a[Math.floor(Math.random() * a.length)]; return s; };

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/' || url.pathname === '/health') return new Response('blindspot duel ok v' + VER, { headers: { 'content-type': 'text/plain', 'access-control-allow-origin': '*' } });
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    if (url.pathname === '/lobby') return env.LOBBY.get(env.LOBBY.idFromName('lobby')).fetch(req);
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
    const name = (new URL(req.url).searchParams.get('n') || 'Hráč').slice(0, 16);
    const me = { ws: server, name };
    if (this.wait && this.wait.ws.readyState === 1) {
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
    const name = (new URL(req.url).searchParams.get('n') || 'Hráč').slice(0, 16);
    const pl = { ws: server, name, role: null };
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
    const now = Date.now();
    this.st = { seed: Math.floor(Math.random() * 1e9), di: Math.floor(Math.random() * 2), t0: now, play: now + SETUP_MS, end: now + SETUP_MS + DUR_MS, loot: 0, over: false, cams: [] };
    for (const p of this.p) this.send(p.ws, { t: 'start', v: VER, role: p.role, opp: this.other(p.ws).name, seed: this.st.seed, di: this.st.di, setup: SETUP_MS, dur: DUR_MS, maxLoot: MAX_LOOT, now });
    this.ctx.storage.setAlarm(this.st.play);
  }
  async alarm() {
    if (!this.st || this.st.over) return;
    const now = Date.now();
    if (!this.st.played && now >= this.st.play - 50) {   // setup over: the thief gets the camera layout, the night begins
      this.st.played = true;
      for (const p of this.p) this.send(p.ws, { t: 'play', cams: this.st.cams });
      this.ctx.storage.setAlarm(this.st.end);
      return;
    }
    if (now >= this.st.end - 50) this.finish('guard', 'time');
  }
  onMsg(ws, data) {
    let m; try { m = JSON.parse(data); } catch (e) { return; }
    const me = this.me(ws), op = this.other(ws); if (!me || !this.st || this.st.over) return;
    if (m.t === 'ping') return this.send(ws, { t: 'pong', c: m.c, now: Date.now() });
    if (me.role === 'guard') {
      if (m.t === 'cams' && !this.st.played && Array.isArray(m.cams)) { this.st.cams = m.cams.slice(0, 6).map(c => [c[0] | 0, c[1] | 0, +c[2] || 0, String(c[3] || 'bullet').slice(0, 8)]); return; }
      if (m.t === 'spot' && op) return this.send(op.ws, { t: 'spot', x: m.x, y: m.y, on: !!m.on });
      if (m.t === 'flash' && op) return this.send(op.ws, { t: 'flash' });
      if (m.t === 'caught' && this.st.played) return this.finish('guard', 'caught');
    } else {
      if (m.t === 'pos' && op) return this.send(op.ws, { t: 'pos', x: m.x, y: m.y, d: m.d, m: m.m, s: m.s });
      if (m.t === 'loot' && this.st.played && this.st.loot < MAX_LOOT) { this.st.loot++; if (op) this.send(op.ws, { t: 'loot', n: this.st.loot, door: m.door }); this.send(ws, { t: 'loot', n: this.st.loot, door: m.door }); return; }
      if (m.t === 'escape' && this.st.played && this.st.loot > 0) return this.finish('thief', 'escape');
    }
  }
  finish(win, why) {
    if (this.st.over) return; this.st.over = true;
    for (const p of this.p) this.send(p.ws, { t: 'end', win, why, you: p.role === win, loot: this.st.loot });
    for (const p of this.p) try { p.ws.close(1000, 'over'); } catch (e) {}
    this.ctx.storage.deleteAlarm();
  }
  onLeave(ws) {
    const me = this.me(ws); this.p = this.p.filter(x => x.ws !== ws);
    if (!this.st || this.st.over) return;
    const op = this.p[0];
    if (op) { this.st.over = true; this.send(op.ws, { t: 'end', win: op.role, why: 'left', you: true, loot: this.st.loot }); try { op.ws.close(1000, 'over'); } catch (e) {} }
    this.ctx.storage.deleteAlarm();
  }
}
