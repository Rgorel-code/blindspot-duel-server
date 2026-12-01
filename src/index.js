/* Blindspot Bandits — live duel server (guard vs thief), Cloudflare Workers + Durable Objects.
   /lobby          quick match: the first two waiting players get a fresh room code
   /room/CODE      one duel; a friend can join the same CODE
   /rank           global ladder (Elo) — answers once and closes
   The server relays positions, owns the clock and the result. Each side reports its own moves (the guard "caught",
   the thief "loot"/"escape") and the server checks them: thief speed, escape only at the map edge, time between
   lootings, and a catch only when the searchlight or a camera was really near the thief. */
const VER = 10, SETUP_MS = 45000, DUR_MS = 180000, MAX_LOOT = 3;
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
    if (url.pathname === '/town') { const r = await env.RANK.get(env.RANK.idFromName('global')).fetch('https://rank/town?di=' + (url.searchParams.get('di') | 0)); return new Response(await r.text(), { headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' } }); }
    if (url.pathname === '/live') { const r = await env.LOBBY.get(env.LOBBY.idFromName('lobby')).fetch('https://lobby/live'); return new Response(await r.text(), { headers: Object.assign({ 'content-type': 'application/json' }, CORS) }); }
    if (url.pathname === '/stats' || url.pathname === '/ghosts' || url.pathname === '/ghost' || url.pathname === '/factions' || url.pathname === '/tree') {
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
      const r = await env.RANK.get(env.RANK.idFromName('global')).fetch('https://rank' + url.pathname + url.search, req.method === 'POST' ? { method: 'POST', body: await req.text() } : undefined);
      return new Response(await r.text(), { headers: Object.assign({ 'content-type': 'application/json' }, CORS) });
    }
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    if (url.pathname === '/lobby') return env.LOBBY.get(env.LOBBY.idFromName('lobby')).fetch(req);
    if (url.pathname === '/rank') return env.RANK.get(env.RANK.idFromName('global')).fetch(req);
    const m = url.pathname.match(/^\/room\/([A-Z0-9]{4,8})$/);
    if (m) return env.ROOM.get(env.ROOM.idFromName(m[1])).fetch(req);
    return new Response('not found', { status: 404 });
  }
};

/* quick match: players wait in a queue and are paired by Elo; the allowed gap grows the longer they wait
   (±150, +100 every 5 s). The client falls back to a bot after 25 s. */
export class Lobby {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.q = []; }
  async elo(id) { try { if (!id) return 1000; const r = await this.env.RANK.get(this.env.RANK.idFromName('global')).fetch('https://rank/elo?id=' + encodeURIComponent(id)); const j = await r.json(); return j.elo || 1000; } catch (e) { return 1000; } }
  match() {
    const now = Date.now(); this.q = this.q.filter(p => p.ws.readyState === 1);
    for (let i = 0; i < this.q.length; i++) for (let j = i + 1; j < this.q.length; j++) {
      const a = this.q[i], b = this.q[j]; if (a.id && a.id === b.id) continue;
      const win = w => 150 + 100 * Math.floor((now - w.t) / 5000);
      if (Math.abs(a.elo - b.elo) <= Math.max(win(a), win(b))) {
        this.q = this.q.filter(p => p !== a && p !== b); const room = code();
        for (const [x, y] of [[a, b], [b, a]]) { try { x.ws.send(json({ t: 'match', room, opp: y.name, oe: Math.round(y.elo) })); x.ws.close(1000, 'matched'); } catch (e) {} }
        return this.match();
      }
    }
    if (this.q.length > 1) this.ctx.storage.setAlarm(Date.now() + 2000);
  }
  async alarm() { this.match(); }
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === '/live') { this.live = (this.live || []).filter(r => Date.now() - r.t < 9 * 60000); return Response.json(this.live.slice(-10)); }
    if (u.pathname === '/live/add') { this.live = (this.live || []).filter(r => r.code !== u.searchParams.get('code')); this.live.push({ code: clean(u.searchParams.get('code'), 8), a: clean(u.searchParams.get('a'), 16), b: clean(u.searchParams.get('b'), 16), t: Date.now() }); return Response.json({}); }
    if (u.pathname === '/live/del') { this.live = (this.live || []).filter(r => r.code !== u.searchParams.get('code')); return Response.json({}); }
    const pair = new WebSocketPair(), [client, server] = Object.values(pair);
    server.accept();
    const q = new URL(req.url).searchParams, name = clean(q.get('n') || 'Hráč', 16), id = clean(q.get('id'), 24);
    const me = { ws: server, name, id, t: Date.now(), elo: await this.elo(id) };
    this.q = this.q.filter(p => !(id && p.id === id)); this.q.push(me);
    server.send(json({ t: 'wait', n: this.q.length }));
    const off = () => { this.q = this.q.filter(p => p !== me); };
    server.addEventListener('close', off); server.addEventListener('error', off);
    this.match();
    return new Response(null, { status: 101, webSocket: client });
  }
}

export class Rank {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env; this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS p (id TEXT PRIMARY KEY, name TEXT, elo REAL, w INTEGER, l INTEGER, upd INTEGER)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS td (wk INTEGER, di INTEGER, door INTEGER, n INTEGER, PRIMARY KEY (wk, di, door))');
    try { this.sql.exec('ALTER TABLE p ADD COLUMN season INTEGER DEFAULT 0'); } catch (e) {}
    this.sql.exec('CREATE TABLE IF NOT EXISTS st (ts INTEGER, th TEXT, gd TEXT, esc INTEGER, bank INTEGER, time INTEGER)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS gh (ts INTEGER, di INTEGER, name TEXT, path TEXT)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS fw (season INTEGER, f TEXT, pts INTEGER, PRIMARY KEY (season, f))');
    this.sql.exec('CREATE TABLE IF NOT EXISTS tree (k TEXT PRIMARY KEY, n INTEGER)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS treel (id TEXT, day INTEGER, n INTEGER, PRIMARY KEY (id, day))');
    this.sql.exec('CREATE TABLE IF NOT EXISTS tg (wk INTEGER, di INTEGER, id TEXT, name TEXT, n INTEGER, PRIMARY KEY (wk, di, id))');
  }
  season() { const d = new Date(); return d.getUTCFullYear() * 12 + d.getUTCMonth(); }     // a season = a calendar month
  get(id, name) {
    const ss = this.season();
    const r = [...this.sql.exec('SELECT id,name,elo,w,l,season FROM p WHERE id=?', id)][0];
    if (r) { if ((r.season || 0) !== ss) { const e = 1000 + (r.elo - 1000) * .5; this.sql.exec('UPDATE p SET elo=?, w=0, l=0, season=? WHERE id=?', e, ss, id); return { id, name: r.name, elo: e, w: 0, l: 0 }; } return r; }
    this.sql.exec('INSERT INTO p (id,name,elo,w,l,upd,season) VALUES (?,?,?,?,?,?,?)', id, name, 1000, 0, 0, Date.now(), ss);
    return { id, name, elo: 1000, w: 0, l: 0 };
  }
  k(P) { return (P.w + P.l) < 10 ? 48 : P.elo > 1600 ? 16 : 24; }
  async fetch(req) {
    const url = new URL(req.url), wk = Math.floor((Date.now() / 86400000 + 3) / 7);   // weeks start on Monday
    if (url.pathname === '/town' && req.method === 'POST') {          // from a Room after each round: {di, doors:[...], guard:{id,name}|null}
      const b = await req.json(), di = b.di | 0;
      for (const d of (b.doors || []).slice(0, 10)) this.sql.exec('INSERT INTO td (wk,di,door,n) VALUES (?,?,?,1) ON CONFLICT(wk,di,door) DO UPDATE SET n=n+1', wk, di, d | 0);
      if (b.guard && b.guard.id) this.sql.exec('INSERT INTO tg (wk,di,id,name,n) VALUES (?,?,?,?,1) ON CONFLICT(wk,di,id) DO UPDATE SET n=n+1, name=excluded.name', wk, di, b.guard.id, b.guard.name || '');
      return Response.json({});
    }
    if (url.pathname === '/fw' && req.method === 'POST') { const b = await req.json(), f = b.f === 'g' ? 'g' : b.f === 't' ? 't' : null; if (f) this.sql.exec('INSERT INTO fw (season,f,pts) VALUES (?,?,?) ON CONFLICT(season,f) DO UPDATE SET pts=pts+excluded.pts', this.season(), f, Math.max(0, Math.min(10, b.pts | 0))); return Response.json({}); }
    if (url.pathname === '/factions') { const o = { season: this.season(), g: 0, t: 0 }; for (const r of this.sql.exec('SELECT f,pts FROM fw WHERE season=?', this.season())) o[r.f] = r.pts; return Response.json(o); }
    if (url.pathname === '/tree') {                                 // the shared Christmas tree: ornaments from every player
      const d = new Date(), k = 'xmas' + (d.getUTCMonth() === 11 ? d.getUTCFullYear() : d.getUTCFullYear() - 1);
      if (req.method === 'POST') { const b = await req.json(), id = clean(b.id, 24) || 'anon', day = Math.floor(Date.now() / 86400000); let n = Math.max(0, Math.min(200, b.n | 0));
        const used = ([...this.sql.exec('SELECT n FROM treel WHERE id=? AND day=?', id, day)][0] || { n: 0 }).n; n = Math.max(0, Math.min(n, 600 - used));
        if (n) { this.sql.exec('INSERT INTO treel (id,day,n) VALUES (?,?,?) ON CONFLICT(id,day) DO UPDATE SET n=n+excluded.n', id, day, n); this.sql.exec('INSERT INTO tree (k,n) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET n=n+excluded.n', k, n); } }
      const r = [...this.sql.exec('SELECT n FROM tree WHERE k=?', k)][0]; return Response.json({ k, n: r ? r.n : 0 });
    }
    if (url.pathname === '/elo') { const id = clean(url.searchParams.get('id'), 24); const r = id ? [...this.sql.exec('SELECT elo FROM p WHERE id=?', id)][0] : null; return Response.json({ elo: r ? r.elo : 1000 }); }
    if (url.pathname === '/stat' && req.method === 'POST') { const b = await req.json(); this.sql.exec('INSERT INTO st (ts,th,gd,esc,bank,time) VALUES (?,?,?,?,?,?)', Date.now(), clean(b.th, 12), clean(b.gd, 12), b.esc ? 1 : 0, b.bank | 0, b.time | 0); return Response.json({}); }
    if (url.pathname === '/stats') {
      const th = [...this.sql.exec('SELECT th AS c, COUNT(*) AS n, AVG(esc) AS esc, AVG(bank) AS bank FROM st GROUP BY th')], gd = [...this.sql.exec('SELECT gd AS c, COUNT(*) AS n, 1-AVG(esc) AS hold FROM st GROUP BY gd')];
      return Response.json({ thief: th, guard: gd });
    }
    if (url.pathname === '/ghost' && req.method === 'POST') { const b = await req.json(); const path = String(b.path || '').slice(0, 4000); if (/^[0-9a-z,;]+$/.test(path)) { this.sql.exec('INSERT INTO gh (ts,di,name,path) VALUES (?,?,?,?)', Date.now(), b.di | 0, clean(b.name, 16), path); this.sql.exec('DELETE FROM gh WHERE ts < ?', Date.now() - 30 * 86400000); } return Response.json({}); }
    if (url.pathname === '/ghosts') { const di = url.searchParams.get('di') | 0; return Response.json([...this.sql.exec('SELECT name,path FROM gh WHERE di=? ORDER BY RANDOM() LIMIT 3', di)]); }
    if (url.pathname === '/elo') { const id = clean(url.searchParams.get('id'), 24); const r = id ? [...this.sql.exec('SELECT elo FROM p WHERE id=?', id)][0] : null; return Response.json({ elo: r ? r.elo : 1000 }); }
    if (url.pathname === '/stat' && req.method === 'POST') { const b = await req.json(); this.sql.exec('INSERT INTO st (ts,th,gd,esc,bank,time) VALUES (?,?,?,?,?,?)', Date.now(), clean(b.th, 12), clean(b.gd, 12), b.esc ? 1 : 0, b.bank | 0, b.time | 0); return Response.json({}); }
    if (url.pathname === '/stats') {
      const th = [...this.sql.exec('SELECT th AS c, COUNT(*) AS n, AVG(esc) AS esc, AVG(bank) AS bank FROM st GROUP BY th')], gd = [...this.sql.exec('SELECT gd AS c, COUNT(*) AS n, 1-AVG(esc) AS hold FROM st GROUP BY gd')];
      return Response.json({ thief: th, guard: gd });
    }
    if (url.pathname === '/ghost' && req.method === 'POST') { const b = await req.json(); const path = String(b.path || '').slice(0, 4000); if (/^[0-9a-z,;]+$/.test(path)) { this.sql.exec('INSERT INTO gh (ts,di,name,path) VALUES (?,?,?,?)', Date.now(), b.di | 0, clean(b.name, 16), path); this.sql.exec('DELETE FROM gh WHERE ts < ?', Date.now() - 30 * 86400000); } return Response.json({}); }
    if (url.pathname === '/ghosts') { const di = url.searchParams.get('di') | 0; return Response.json([...this.sql.exec('SELECT name,path FROM gh WHERE di=? ORDER BY RANDOM() LIMIT 3', di)]); }
    if (url.pathname === '/town') {
      const di = url.searchParams.get('di') | 0, doors = {};let robbed = 0;
      for (const r of this.sql.exec('SELECT door,n FROM td WHERE wk=? AND di=?', wk, di)) { doors[r.door] = r.n; robbed += r.n; }
      const best = [...this.sql.exec('SELECT name,n FROM tg WHERE wk=? AND di=? ORDER BY n DESC LIMIT 1', wk, di)][0];
      return Response.json({ wk, di, robbed, doors, best: best ? { name: best.name, n: best.n } : null });
    }
    if (url.pathname === '/result' && req.method === 'POST') {     // from a Room: {win:{id,name}, lose:{id,name}}
      const b = await req.json(); if (!b.win || !b.lose || !b.win.id || !b.lose.id || b.win.id === b.lose.id) return Response.json({});
      const W = this.get(b.win.id, b.win.name), L = this.get(b.lose.id, b.lose.name);
      const ew = 1 / (1 + Math.pow(10, (L.elo - W.elo) / 400)), dw = Math.max(1, Math.round(this.k(W) * (1 - ew))), dl = Math.max(1, Math.round(this.k(L) * (1 - ew)));
      this.sql.exec('UPDATE p SET elo=elo+?, w=w+1, name=?, upd=? WHERE id=?', dw, b.win.name, Date.now(), b.win.id);
      this.sql.exec('UPDATE p SET elo=MAX(0,elo-?), l=l+1, name=?, upd=? WHERE id=?', dl, b.lose.name, Date.now(), b.lose.id);
      return Response.json({ d: dw, dl, win: Math.round(W.elo + dw), lose: Math.round(Math.max(0, L.elo - dl)) });
    }
    const pair = new WebSocketPair(), [client, server] = Object.values(pair);
    server.accept();
    const id = clean(url.searchParams.get('id'), 24);
    const top = [...this.sql.exec('SELECT name,elo,w,l FROM p WHERE w+l>0 AND season=? ORDER BY elo DESC LIMIT 20', this.season())].map(r => ({ n: r.name, e: Math.round(r.elo), w: r.w, l: r.l }));
    let me = null;
    if (id) { const r = [...this.sql.exec('SELECT elo,w,l FROM p WHERE id=?', id)][0]; if (r) { const pos = [...this.sql.exec('SELECT COUNT(*) AS c FROM p WHERE elo>? AND w+l>0 AND season=?', r.elo, this.season())][0].c + 1; me = { e: Math.round(r.elo), w: r.w, l: r.l, pos }; } }
    server.send(json({ t: 'rank', top, me })); server.close(1000, 'done');
    return new Response(null, { status: 101, webSocket: client });
  }
}

/* one duel room */
export class Room {
  /* a match = 2 rounds with swapped roles. Each round: 30 s setup (characters, cameras, barriers), 3 min night.
     The thief banks what he carries out; caught or out of time = 0. Higher bank wins; ties: loot in the bag when caught,
     then the longer survival / faster escape; a full tie is a draw. */
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.p = []; this.st = null; this.m = null; this.sp = []; this.code = ''; }
  spec(o) { if (!this.sp.length) return; const s = json(o); this.sp = this.sp.filter(w => { try { w.send(s); return true; } catch (e) { return false; } }); }
  send(ws, o) { try { ws.send(json(o)); } catch (e) {} if (o && (o.t === 'act' || o.t === 'cams') && this.p.some(p => p.ws === ws)) this.spec(o); }
  other(ws) { return this.p.find(x => x.ws !== ws); }
  me(ws) { return this.p.find(x => x.ws === ws); }
  async fetch(req) {
    const pair = new WebSocketPair(), [client, server] = Object.values(pair);
    server.accept();
    { const mm = new URL(req.url).pathname.match(/\/room\/([A-Z0-9]{4,8})/); if (mm) this.code = mm[1]; }
    if (new URL(req.url).searchParams.get('spec') === '1') {         // a spectator: gets everything, sends nothing
      if (!this.m || this.m.over || this.sp.length >= 20) { this.send(server, { t: 'full' }); server.close(1000, 'full'); return new Response(null, { status: 101, webSocket: client }); }
      this.sp.push(server); const st = this.st, now = Date.now(), th = this.thief(), gd = this.p.find(p => p.role === 'guard');
      this.send(server, { t: 'spec', round: this.m.round, seed: this.m.seed, di: this.m.di, thief: th ? th.name : '', guard: gd ? gd.name : '', phase: st.over ? 'rend' : st.played ? 'play' : 'setup', setupLeft: st.play - now, left: st.end - now, cams: st.cams, bars: st.bars, chars: st.chars, bag: st.bag, doors: [...st.doors], pos: st.pos });
      server.addEventListener('close', () => { this.sp = this.sp.filter(w => w !== server); });
      return new Response(null, { status: 101, webSocket: client });
    }
    { const q0 = new URL(req.url).searchParams, id0 = clean(q0.get('id'), 24), back = this.m && !this.m.over && id0 && this.p.find(p => p.dc && p.id === id0);
      if (back) {                                            // the same player is back within 20 s: rebind and resync
        { const gap = Date.now() - back.dc; const st0 = this.st; if (st0 && !st0.over) { if (st0.played) st0.end += gap; else { st0.play += gap; st0.end += gap; } this.ctx.storage.setAlarm(st0.played ? st0.end : st0.play); } }
        back.ws = server; back.dc = 0;
        server.addEventListener('message', ev => this.onMsg(server, ev.data));
        server.addEventListener('close', () => { try { server.close(1000, 'bye'); } catch (e) {} this.onLeave(server); });
        server.addEventListener('error', () => this.onLeave(server));
        const st = this.st, now = Date.now(), o = this.p.find(p => p !== back);
        this.send(server, { t: 'resume', round: this.m.round, role: back.role, phase: st.over ? 'rend' : st.played ? 'play' : 'setup', setupLeft: st.play - now, left: st.end - now, cams: st.cams, bars: st.bars, chars: st.chars, bag: st.bag, doors: [...st.doors], pos: st.pos });
        if (o) this.send(o.ws, { t: 'oppback' });
        return new Response(null, { status: 101, webSocket: client });
      } }
    if (this.p.length >= 2 || (this.m && this.m.over)) { this.send(server, { t: 'full' }); server.close(1000, 'full'); return new Response(null, { status: 101, webSocket: client }); }
    const q = new URL(req.url).searchParams;
    const pl = { ws: server, name: clean(q.get('n') || 'Hráč', 16), id: clean(q.get('id'), 24), role: null, score: null, f: q.get('f') === 'g' ? 'g' : q.get('f') === 't' ? 't' : '' };
    this.p.push(pl);
    server.addEventListener('message', ev => this.onMsg(server, ev.data));
    server.addEventListener('close', () => { try { server.close(1000, 'bye'); } catch (e) {} this.onLeave(server); });
    server.addEventListener('error', () => this.onLeave(server));
    if (this.p.length === 2) { this.m = { round: 0, g: Math.random() < .5 ? 0 : 1, seed: Math.floor(Math.random() * 1e9), di: Math.floor(Math.random() * MAPS.length), over: false }; this.startRound(); }
    else this.send(server, { t: 'wait' });
    return new Response(null, { status: 101, webSocket: client });
  }
  startRound() {
    const m = this.m; m.round++; const g = m.round === 1 ? m.g : 1 - m.g;
    this.p[g].role = 'guard'; this.p[1 - g].role = 'thief';
    const now = Date.now();
    this.st = { t0: now, play: now + SETUP_MS, end: now + SETUP_MS + DUR_MS, bag: 0, doors: new Set(), lootAt: 0, over: false, played: false, cams: [], bars: [], chars: {}, pos: null, spot: null, bad: 0, spray: {}, decoys: 0, radar: 0, lay: {}, layout: null };
    for (const p of this.p) { const o = this.other(p.ws); this.send(p.ws, { t: 'start', v: VER, round: m.round, rounds: 2, role: p.role, opp: o.name, seed: m.seed, di: m.di, setup: SETUP_MS, dur: DUR_MS, mine: p.score, theirs: o.score, now }); }
    this.ctx.storage.setAlarm(this.st.play);
    this.spec({ t: 'start', round: m.round, role: 'spec', seed: m.seed, di: m.di, setup: SETUP_MS, dur: DUR_MS, opp: '', thief: this.thief().name, guard: this.p.find(p => p.role === 'guard').name });
    if (m.round === 1 && this.code) { try { const P = this.p; this.env.LOBBY.get(this.env.LOBBY.idFromName('lobby')).fetch('https://lobby/live/add?code=' + this.code + '&a=' + encodeURIComponent(P[0].name) + '&b=' + encodeURIComponent(P[1].name)).catch(() => {}); } catch (e) {} }
  }
  async alarm() {
    const st = this.st; if (!st || !this.m || this.m.over) return;
    const now = Date.now();
    if (this.p.some(p => p.dc)) { this.ctx.storage.setAlarm(now + 1000); return; }
    if (st.next && now >= st.next - 50) { st.next = 0; return this.startRound(); }
    if (st.over) return;
    if (!st.played && now >= st.play - 50) {
      st.played = true;st.bars = st.bars.slice(0, 1);
      for (const p of this.p) this.send(p.ws, { t: 'play', cams: st.cams, bars: st.bars, chars: st.chars, skins: st.skins || {} });
      this.spec({ t: 'play', cams: st.cams, bars: st.bars, chars: st.chars, skins: st.skins || {} });
      this.ctx.storage.setAlarm(st.end);
      return;
    }
    if (now >= st.end - 50) this.endRound(false, 'time');
  }
  thief() { return this.p.find(p => p.role === 'thief'); }
  nearThief(st) {                       // a catch counts only with the searchlight on the thief
    const t = st.pos; if (!t) return false;
    return !!(st.spot && st.spot.on && Math.hypot(st.spot.x - t.x, st.spot.y - (t.y - 14)) < 100);
  }
  onMsg(ws, data) {
    let m; try { m = JSON.parse(data); } catch (e) { return; }
    const me = this.me(ws), op = this.other(ws), st = this.st; if (!me || !st || st.over || !this.m || this.m.over) return;
    if (m.t === 'ping') return this.send(ws, { t: 'pong', c: m.c, now: Date.now() });
    if (m.t === 'ready' && !st.played) {                       // both ready: the night starts in 1.5 s
      st.ready = st.ready || {}; st.ready[me.role] = 1;
      if (st.ready.guard && st.ready.thief) { const now = Date.now(); if (st.play - now > 1500) { st.play = now + 1500; st.end = st.play + DUR_MS; this.ctx.storage.setAlarm(st.play); } for (const p of this.p) this.send(p.ws, { t: 'go', setupLeft: st.play - now }); this.spec({ t: 'go', setupLeft: st.play - now }); }
      else if (op) this.send(op.ws, { t: 'oppready' });
      return;
    }
    if (m.t === 'pick' && !st.played) { const c = clean(m.c, 12); st.chars[me.role] = c; st.skins = st.skins || {}; if (m.s) st.skins[me.role] = clean(m.s, 10); return; }
    if (m.t === 'layout' && !st.played && Array.isArray(m.houses) && Array.isArray(m.exits)) {   // both clients derive the same layout from the seed
      st.lay[me.role] = { h: m.h | 0, houses: m.houses.slice(0, 10).map(a => [a[0] | 0, a[1] | 0, a[2] | 0, [50, 100, 250].includes(a[3] | 0) ? a[3] | 0 : 50]), exits: m.exits.slice(0, 6).map(e => (Array.isArray(e) ? e : []).slice(0, 24).map(q => [q[0] | 0, q[1] | 0])) };
      const g = st.lay.guard, t = st.lay.thief;
      if (m.walk && typeof m.walk === 'string' && m.walk.length <= 4000 && /^[01]+$/.test(m.walk)) st.lay[me.role].walk = m.walk, st.lay[me.role].cols = m.cols | 0;
      if (Array.isArray(m.holes)) st.lay[me.role].holes = m.holes.slice(0, 4).map(q => [q[0] | 0, q[1] | 0]);
      if (g && t) { if (g.h === t.h) st.layout = g; else this.m.unranked = true; }
      return;
    }
    if (me.role === 'guard') {
      if (m.t === 'cams' && Array.isArray(m.cams) && (!st.played || m.move)) { st.cams = m.cams.slice(0, 7).map(c => [c[0] | 0, c[1] | 0, +c[2] || 0, ['bullet', 'dome', 'ptz'].includes(c[3]) ? c[3] : 'bullet']); if (st.played && op) this.send(op.ws, { t: 'cams', cams: st.cams }); return; }
      if (m.t === 'bars' && !st.played && Array.isArray(m.bars)) { st.bars = m.bars.slice(0, 2).map(v => v | 0); return; }
      if (m.t === 'spot') { st.spot = { x: +m.x || 0, y: +m.y || 0, on: !!m.on }; const o = { t: 'spot', x: st.spot.x, y: st.spot.y, on: st.spot.on, w: m.w ? 1 : 0 }; if (op) this.send(op.ws, o); this.spec(o); return; }
      if (m.t === 'flash' && op) return this.send(op.ws, { t: 'flash' });
      if (m.t === 'act' && st.played) {
        if (m.k === 'radar' && st.radar < 3) { st.radar++; if (op) this.send(op.ws, { t: 'act', k: 'radar' }); }
        if (m.k === 'dog' && op) this.send(op.ws, { t: 'act', k: 'dog', x: Math.round(+m.x || 0), y: Math.round(+m.y || 0) });
        if (m.k === 'reveal' && op) this.send(op.ws, { t: 'act', k: 'reveal' });
        return;
      }
      if (m.t === 'caught' && st.played) { if (this.nearThief(st)) return this.endRound(false, 'caught'); st.bad++; return; }
    } else {
      if (m.t === 'pos') {
        const now = Date.now(), x = +m.x || 0, y = +m.y || 0, mp = MAPS[this.m.di];
        if (st.pos && st.played) { const dt = Math.max(.05, (now - st.pos.t) / 1000), sp = Math.hypot(x - st.pos.x, y - st.pos.y) / dt; if (sp > MAX_SPEED * 1.9 && dt < 2) { st.bad++; if (st.bad > 8) return this.endRound(false, 'cheat'); } }
        if (st.played && st.layout && st.layout.walk && st.layout.cols) { const L = st.layout, c = L.cols, tx = Math.floor(x / 32), ty = Math.floor((y - 8) / 32), ok = (a, b) => a >= 0 && b >= 0 && a < c && L.walk[b * c + a] === '1';
          if (!ok(tx, ty) && !ok(tx + 1, ty) && !ok(tx - 1, ty) && !ok(tx, ty + 1) && !ok(tx, ty - 1)) { st.bad++; if (st.bad > 8) return this.endRound(false, 'cheat'); return; } }
        st.pos = { x: Math.max(0, Math.min(mp.w, x)), y: Math.max(0, Math.min(mp.h, y)), t: now };
        { const o = { t: 'pos', x: st.pos.x, y: st.pos.y, d: m.d, m: m.m, s: m.s, h: m.h ? 1 : 0 }; if (op) this.send(op.ws, o); this.spec(o); }
        return;
      }
      if (m.t === 'act' && st.played) {                         // thief tricks: checked, then relayed to the guard
        const k = m.k, t = st.pos, num = v => Math.round(+v || 0);
        if (k === 'hide') { if (op) this.send(op.ws, { t: 'act', k, on: m.on ? 1 : 0 }); return; }
        if (k === 'sprint') { if (op) this.send(op.ws, { t: 'act', k }); return; }
        if (k === 'tap') { const i = m.i | 0, c = st.cams[i]; if (c && t && Math.hypot(c[0] * 32 + 16 - t.x, c[1] * 32 + 14 - (t.y - 14)) < 3.4 * 32 + 24 && op) this.send(op.ws, { t: 'act', k, i }); return; }
        if (k === 'hack') { const until = Date.now() + 6000; st.cams.forEach((c, i) => st.spray[i] = until); if (op) this.send(op.ws, { t: 'act', k }); return; }
        if (k === 'noise') { if (t && Math.hypot(num(m.x) - t.x, num(m.y) - t.y) < 7 * 32 + 40 && op) this.send(op.ws, { t: 'act', k, x: num(m.x), y: num(m.y) }); return; }
        if (k === 'decoy') { if (st.decoys < 2 && t) { st.decoys++; const o = { t: 'act', k, x: t.x, y: t.y, s: num(m.s) }; if (m.tx != null && Math.hypot(num(m.tx) * 32 - t.x, num(m.ty) * 32 - t.y) < 13 * 32) { o.tx = num(m.tx); o.ty = num(m.ty); } if (op) this.send(op.ws, o); } return; }
        if (k === 'spray') { const i = m.i | 0, c = st.cams[i]; if (c && t && Math.hypot(c[0] * 32 + 16 - t.x, c[1] * 32 + 14 - (t.y - 14)) < 3.4 * 32 + 24) { st.spray[i] = Date.now() + 15000; if (op) this.send(op.ws, { t: 'act', k, i }); } return; }
        return;
      }
      if (m.t === 'loot' && st.played) {
        const now = Date.now(), d = m.door | 0;let v = [50, 100, 250].includes(m.v | 0) ? (m.v | 0) : 50;
        if (st.doors.has(d) || st.doors.size >= 10 || now - st.lootAt < 1800) return;
        if (st.layout) { const h = st.layout.houses.find(a => a[0] === d), t = st.pos; if (!h || !t || Math.hypot(h[1] * 32 + 16 - t.x, (h[2] + 1) * 32 + 16 - t.y) > 3 * 32) { st.bad++; return; } v = h[3]; }
        st.doors.add(d); st.lootAt = now; st.bag += v;
        const o = { t: 'loot', n: st.doors.size, door: d, v, bag: st.bag };
        if (op) this.send(op.ws, o); this.send(ws, o); this.spec(o); return;
      }
      if (m.t === 'escape' && st.played && st.bag >= 100) {
        const t = st.pos, mp = MAPS[this.m.di];if (!t) return;
        if (st.layout) { const tx = Math.floor(t.x / 32), ty = Math.floor((t.y - 8) / 32);
          const shop = st.layout.houses.some(h => h[3] === 100 && st.doors.has(h[0]));
          const ok = st.layout.exits.some((e, i) => !st.bars.includes(i) && e.some(q => Math.abs(q[0] - tx) + Math.abs(q[1] - ty) <= 1)) || (shop && (st.layout.holes || []).some(q => Math.abs(q[0] - tx) + Math.abs(q[1] - ty) <= 1));
          if (ok) return this.endRound(true, 'escape'); st.bad++; return; }
        if (t.x < EDGE || t.y < EDGE + 24 || t.x > mp.w - EDGE || t.y > mp.h - EDGE) return this.endRound(true, 'escape');
        return;
      }
    }
  }
  endRound(escaped, why) {
    const st = this.st; if (st.over) return; st.over = true;
    const th = this.thief(), time = Math.round((Math.min(Date.now(), st.end) - st.play) / 1000);
    if (th) th.score = { bank: escaped ? st.bag : 0, bag: st.bag, time, esc: escaped ? 1 : 0, why };
    try { const gd = this.p.find(p => p.role === 'guard'); this.env.RANK.get(this.env.RANK.idFromName('global')).fetch('https://rank/town', { method: 'POST', body: json({ di: this.m.di, doors: [...st.doors], guard: why === 'caught' && gd ? { id: gd.id, name: gd.name } : null }) }).catch(() => {}); } catch (e) {}
    try { this.env.RANK.get(this.env.RANK.idFromName('global')).fetch('https://rank/stat', { method: 'POST', body: json({ th: st.chars.thief || '', gd: st.chars.guard || '', esc: escaped, bank: escaped ? st.bag : 0, time }) }).catch(() => {}); } catch (e) {}
    for (const p of this.p) this.send(p.ws, { t: 'rend', round: this.m.round, thief: th ? th.name : '', you: p === th, bank: escaped ? st.bag : 0, bag: st.bag, time, why });
    this.spec({ t: 'rend', round: this.m.round, thief: th ? th.name : '', you: false, bank: escaped ? st.bag : 0, bag: st.bag, time, why });
    try { const gd = this.p.find(p => p.role === 'guard'), f = escaped ? (th && th.f) : (gd && gd.f), pts = escaped ? 1 + Math.floor(st.bag / 100) : why === 'caught' ? 2 : 1; if (f) this.env.RANK.get(this.env.RANK.idFromName('global')).fetch('https://rank/fw', { method: 'POST', body: json({ f, pts }) }).catch(() => {}); } catch (e) {}
    if (this.m.round < 2) { st.next = Date.now() + 7000; this.ctx.storage.setAlarm(st.next); }
    else this.finish();
  }
  better(a, b) {                        // > 0 when score a beats score b
    if (!a || !b) return a ? 1 : b ? -1 : 0;
    if (a.bank !== b.bank) return a.bank - b.bank;
    if (a.bank > 0) return b.time - a.time;              // both escaped with the same bank: faster wins
    if (a.bag !== b.bag) return a.bag - b.bag;           // both caught: more in the bag
    return a.time - b.time;                              // then who lasted longer
  }
  async rank(win, lose) {
    try {
      if (!win || !lose || !win.id || !lose.id) return null;
      const r = await this.env.RANK.get(this.env.RANK.idFromName('global')).fetch('https://rank/result', { method: 'POST', body: json({ win: { id: win.id, name: win.name }, lose: { id: lose.id, name: lose.name } }) });
      return await r.json();
    } catch (e) { return null; }
  }
  async finish() {
    if (this.m.over) return; this.m.over = true; this.ctx.storage.deleteAlarm();
    const [A, B] = this.p, c = this.better(A && A.score, B && B.score);
    const W = c > 0 ? A : c < 0 ? B : null, L = W ? (W === A ? B : A) : null;
    const r = W && !this.m.unranked ? await this.rank(W, L) : null;
    for (const p of this.p) { const o = this.other(p.ws); this.send(p.ws, { t: 'end', why: 'match', draw: !W, you: p === W, mine: p.score, theirs: o ? o.score : null, opp: o ? o.name : '', unranked: this.m.unranked ? 1 : 0, elo: r ? (p === W ? r.win : r.lose) : null, d: r ? (p === W ? r.d : -(r.dl || r.d)) : null }); }
    for (const p of this.p) try { p.ws.close(1000, 'over'); } catch (e) {}
    this.spec({ t: 'end', why: 'spec' }); for (const w of this.sp) try { w.close(1000, 'over'); } catch (e) {}
    if (this.code) try { this.env.LOBBY.get(this.env.LOBBY.idFromName('lobby')).fetch('https://lobby/live/del?code=' + this.code).catch(() => {}); } catch (e) {}
  }
  async onLeave(ws) {
    const me = this.me(ws); if (!me) return;
    if (this.m && !this.m.over && me.id) {                  // a dropped connection gets 20 s to come back
      me.ws = null; me.dc = Date.now(); const o = this.p.find(p => p !== me); if (o) this.send(o.ws, { t: 'oppdc' });
      setTimeout(() => { if (me.dc && this.m && !this.m.over) this.forfeit(me); }, 20000); return;
    }
    this.p = this.p.filter(x => x !== me);
    if (!this.m || this.m.over) return;
    return this.forfeit(me);
  }
  async forfeit(me) {
    this.p = this.p.filter(x => x !== me);
    const op = this.p[0]; this.m.over = true; this.ctx.storage.deleteAlarm();
    const r = op ? await this.rank(op, me) : null;          // leaving a match counts as a loss
    if (op) { this.send(op.ws, { t: 'end', why: 'left', you: true, elo: r ? r.win : null, d: r ? r.d : null }); try { op.ws.close(1000, 'over'); } catch (e) {} }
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
        const mp = MAPS[di], cams = b.cams.slice(0, 7).map(c => [Math.max(0, Math.min(mp.w / 32 - 1, c[0] | 0)), Math.max(0, Math.min(mp.h / 32 - 1, c[1] | 0)), +(+c[2] || 0).toFixed(3), ['bullet', 'dome', 'ptz'].includes(c[3]) ? c[3] : 'bullet']);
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
