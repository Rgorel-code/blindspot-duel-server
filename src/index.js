import { ArenaRoom } from './arena.js';
/* Blindspot Bandits — live duel server (guard vs thief), Cloudflare Workers + Durable Objects.
   /lobby          quick match: the first two waiting players get a fresh room code
   /room/CODE      one duel; a friend can join the same CODE
   /rank           global ladder (Elo) — answers once and closes
   The server relays positions, owns the clock and the result. Each side reports its own moves (the guard "caught",
   the thief "loot"/"escape") and the server checks them: thief speed, escape only at the map edge, time between
   lootings, and a catch only when the searchlight or a camera was really near the thief. */
const VER = 16, SETUP_MS = 45000, DUR_MS = 180000, MAX_LOOT = 3;
const MAPS = [{ w: 768, h: 1120 }, { w: 768, h: 1120 }];          // village, market (world px)
const CAMR = { bullet: 6.5 * 32, dome: 3 * 32, ptz: 7 * 32 };
const MAX_SPEED = 120, EDGE = 48, LOOT_GAP = 2500;
const json = (o) => JSON.stringify(o);
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'content-type' };
const reply = (o, st = 200) => new Response(json(o), { status: st, headers: { ...CORS, 'content-type': 'application/json' } });
const code = () => { const a = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = ''; for (let i = 0; i < 5; i++) s += a[Math.floor(Math.random() * a.length)]; return s; };
const clean = (s, n) => String(s || '').replace(/[<>&"]/g, '').slice(0, n);
/* names other people see (duel, ladder, ghosts, spectators): no slurs or swearing (SK/CZ/EN/DE/PL/HU basics) */
const BAD = /(kurv|kokot|pic[aio]|piča|pice|jeb|jebat|debil|kret[eé]n|buzn|hovn|sra[čc]|cig[aá]n|negr|nigg|fuck|shit|cunt|bitch|whore|fag|nazi|hitler|hure|scheis|fotze|kurw|chuj|pierdol|baszd|geci|kurva)/i;
const cleanName = (s, n) => { let v = clean(s, n).replace(/[\u0000-\u001f]/g, '').trim(); if (!v || BAD.test(v.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[0@]/g, 'o').replace(/[1!]/g, 'i').replace(/3/g, 'e').replace(/\$/g, 's'))) v = 'Hráč'; return v; };

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/' || url.pathname === '/health') return new Response('blindspot duel ok v' + VER, { headers: { 'content-type': 'text/plain', 'access-control-allow-origin': '*' } });
    if (url.pathname.startsWith('/street')) {                       // "My street": async raids on other players' camera layouts (plain HTTPS + CORS)
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
      return env.STREET.get(env.STREET.idFromName('global')).fetch(req);
    }
    if (url.pathname === '/town') { const r = await env.RANK.get(env.RANK.idFromName('global')).fetch('https://rank/town?di=' + (url.searchParams.get('di') | 0)); return new Response(await r.text(), { headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' } }); }
    if (url.pathname === '/arstat' || url.pathname === '/arstat/add') { const r = await env.LOBBY.get(env.LOBBY.idFromName('lobby')).fetch('https://lobby' + url.pathname + url.search); return new Response(await r.text(), { headers: Object.assign({ 'content-type': 'application/json' }, CORS) }); }
    if (url.pathname === '/alive') { const r = await env.LOBBY.get(env.LOBBY.idFromName('lobby')).fetch('https://lobby/alive'); return new Response(await r.text(), { headers: Object.assign({ 'content-type': 'application/json' }, CORS) }); }
    if (url.pathname === '/live') { const r = await env.LOBBY.get(env.LOBBY.idFromName('lobby')).fetch('https://lobby/live'); return new Response(await r.text(), { headers: Object.assign({ 'content-type': 'application/json' }, CORS) }); }
    if (['/stats', '/ghosts', '/ghost', '/factions', '/tree', '/report', '/dghost', '/async', '/elo', '/err', '/errs'].includes(url.pathname)) {
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
      const r = await env.RANK.get(env.RANK.idFromName('global')).fetch('https://rank' + url.pathname + url.search, req.method === 'POST' ? { method: 'POST', body: await req.text(), headers: { 'x-ip': req.headers.get('CF-Connecting-IP') || '' } } : undefined);
      return new Response(await r.text(), { headers: Object.assign({ 'content-type': 'application/json' }, CORS) });
    }
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    if (url.pathname === '/lobby') return env.LOBBY.get(env.LOBBY.idFromName('lobby')).fetch(req);
    if (url.pathname === '/rank') return env.RANK.get(env.RANK.idFromName('global')).fetch(req);
    const ma = url.pathname.match(/^\/arena\/([A-Z0-9]{4,8})$/);
    if (ma) return env.ROOM.get(env.ROOM.idFromName('A-' + ma[1])).fetch(req);
    const m = url.pathname.match(/^\/room\/([A-Z0-9]{4,8})$/);
    if (m) return env.ROOM.get(env.ROOM.idFromName(m[1])).fetch(req);
    return new Response('not found', { status: 404 });
  }
};

/* quick match: players wait in a queue and are paired by Elo; the allowed gap grows the longer they wait
   (±150, +100 every 5 s). The client falls back to a bot after 25 s. */
async function authId(env, id, sig) { if (!id) return { id: '' }; try { const r = await env.RANK.get(env.RANK.idFromName('global')).fetch('https://rank/auth?id=' + encodeURIComponent(id) + '&sig=' + encodeURIComponent(sig || '')); const j = await r.json(); return j.ok ? { id, sig: j.sig } : { id: '' }; } catch (e) { return { id }; } }
export class Lobby {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.q = []; }
  async elo(id) { try { if (!id) return 1000; const r = await this.env.RANK.get(this.env.RANK.idFromName('global')).fetch('https://rank/elo?id=' + encodeURIComponent(id)); const j = await r.json(); return j.elo || 1000; } catch (e) { return 1000; } }
  match() {
    const now = Date.now(); this.q = this.q.filter(p => p.ws.readyState === 1);
    for (let i = 0; i < this.q.length; i++) for (let j = i + 1; j < this.q.length; j++) {
      const a = this.q[i], b = this.q[j]; if (a.id && a.id === b.id) continue; if ((a.mode || '') !== (b.mode || '')) continue;
      const win = w => 150 + 100 * Math.floor((now - w.t) / 5000);
      if (Math.abs(a.elo - b.elo) <= Math.max(win(a), win(b))) {
        this.q = this.q.filter(p => p !== a && p !== b); const room = code();
        for (const [x, y] of [[a, b], [b, a]]) { try { x.ws.send(json({ t: 'match', room, opp: y.name, oe: Math.round(y.elo), arena: a.mode === 'arena' ? 1 : 0 })); x.ws.close(1000, 'matched'); } catch (e) {} }
        return this.match();
      }
    }
    { const w = json({ t: 'wait', n: this.q.length }); for (const p of this.q) { try { p.ws.send(w); } catch (e) {} } }
    if (this.q.length > 1) this.ctx.storage.setAlarm(Date.now() + 2000);
  }
  async alarm() { this.match(); }
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === '/live') { this.live = (this.live || []).filter(r => Date.now() - r.t < 9 * 60000); return Response.json(this.live.slice(-10)); }
    if (u.pathname === '/live/add') { this.live = (this.live || []).filter(r => r.code !== u.searchParams.get('code')); this.live.push({ code: clean(u.searchParams.get('code'), 8), a: clean(u.searchParams.get('a'), 16), b: clean(u.searchParams.get('b'), 16), t: Date.now() }); return Response.json({}); }
    if (u.pathname === '/arstat/add') {   // arena balance: anonymous round outcomes (mode, why, points, seconds, safes, bot level)
      const q = u.searchParams, m = q.get('m') === 'online' ? 'online' : 'bot', w = ['caught', 'escape', 'time'].includes(q.get('w')) ? q.get('w') : 'other';
      const st = (await this.ctx.storage.get('arstat')) || {}, b = st[m] = st[m] || { n: 0, caught: 0, escape: 0, time: 0, other: 0, pts: 0, secs: 0, safes: 0, sk: {} };
      b.n++; b[w]++; b.pts += Math.max(0, Math.min(99, q.get('p') | 0)); b.secs += Math.max(0, Math.min(120, q.get('t') | 0)); b.safes += Math.max(0, Math.min(9, q.get('k') | 0));
      if (m === 'bot' && q.get('s')) { const k = String(Math.round(Math.max(0, Math.min(100, q.get('s') | 0)) / 10) * 10), s = b.sk[k] = b.sk[k] || { n: 0, caught: 0 }; s.n++; if (w === 'caught') s.caught++; }
      st.since = st.since || new Date().toISOString().slice(0, 10); await this.ctx.storage.put('arstat', st); return Response.json({ ok: 1 }); }
    if (u.pathname === '/arstat') { const st = (await this.ctx.storage.get('arstat')) || {}, out = { since: st.since || null };
      for (const m of ['bot', 'online']) { const b = st[m]; if (!b || !b.n) continue; out[m] = { rounds: b.n, caughtPct: Math.round(b.caught / b.n * 100), escapePct: Math.round(b.escape / b.n * 100), timePct: Math.round(b.time / b.n * 100), avgPts: +(b.pts / b.n).toFixed(1), avgSecs: Math.round(b.secs / b.n), avgSafes: +(b.safes / b.n).toFixed(1), byBotLevel: b.sk }; }
      return Response.json(out); }
    if (u.pathname === '/alive') { this.alive = (this.alive || []).filter(r => Date.now() - r.t < 6 * 60000); return Response.json(this.alive.slice(-10)); }
    if (u.pathname === '/alive/add') { this.alive = (this.alive || []).filter(r => r.code !== u.searchParams.get('code')); this.alive.push({ code: clean(u.searchParams.get('code'), 8), a: clean(u.searchParams.get('a'), 16), b: clean(u.searchParams.get('b'), 16), map: +u.searchParams.get('map') || 0, t: Date.now() }); return Response.json({}); }
    if (u.pathname === '/alive/del') { this.alive = (this.alive || []).filter(r => r.code !== u.searchParams.get('code')); return Response.json({}); }
    if (u.pathname === '/live/del') { this.live = (this.live || []).filter(r => r.code !== u.searchParams.get('code')); return Response.json({}); }
    const pair = new WebSocketPair(), [client, server] = Object.values(pair);
    server.accept();
    const q = new URL(req.url).searchParams, name = cleanName(q.get('n') || 'Hráč', 16), au = await authId(this.env, clean(q.get('id'), 24), q.get('sig')), id = au.id;
    if (au.sig) server.send(json({ t: 'sig', sig: au.sig }));
    const me = { ws: server, name, id, t: Date.now(), elo: await this.elo(id), mode: q.get('mode') === 'arena' ? 'arena' : '' };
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
    this.sql.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS claim (id TEXT PRIMARY KEY, ts INTEGER)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS rep (ts INTEGER, who TEXT, name TEXT, why TEXT, by TEXT)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS err (ts INTEGER, m TEXT, s TEXT, v TEXT, p TEXT, ua TEXT)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS dg (ts INTEGER, id TEXT, name TEXT, elo REAL, di INTEGER, seed INTEGER, ch TEXT, path TEXT, loot TEXT, bank INTEGER, time INTEGER, esc INTEGER)');
    this.ipn = new Map();
  }
  /* rate limit per IP for the public POSTs (ghosts, tree, reports): n per hour */
  limited(ip, key, n) { const k = key + ':' + (ip || '?'), now = Date.now(); let r = this.ipn.get(k); if (!r || now - r.t > 3600000) r = { t: now, n: 0 }; r.n++; this.ipn.set(k, r); if (this.ipn.size > 5000) this.ipn.clear(); return r.n > n; }
  async secret() { let r = [...this.sql.exec('SELECT v FROM kv WHERE k=?', 'hmac')][0]; if (r) return r.v; const a = new Uint8Array(32); crypto.getRandomValues(a); const v = [...a].map(b => b.toString(16).padStart(2, '0')).join(''); this.sql.exec('INSERT INTO kv (k,v) VALUES (?,?)', 'hmac', v); return v; }
  async sign(id) { const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(await this.secret()), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']); const b = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(id))); return [...b.slice(0, 12)].map(x => x.toString(16).padStart(2, '0')).join(''); }
  season() { return 1000 + Math.floor((Date.now() / 86400000 - 20424) / 56); }     // a season = 8 weeks (a month was too short for a small ladder)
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
    if (url.pathname === '/auth') {     // signed player ids: the first device to use an id gets its signature, later ones must show it
      const id = clean(url.searchParams.get('id'), 24), sig = clean(url.searchParams.get('sig'), 40); if (!id) return Response.json({ ok: false });
      const want = await this.sign(id); if (sig && sig === want) return Response.json({ ok: true });
      const c = [...this.sql.exec('SELECT ts FROM claim WHERE id=?', id)][0]; if (c) return Response.json({ ok: false });
      this.sql.exec('INSERT INTO claim (id,ts) VALUES (?,?)', id, Date.now()); return Response.json({ ok: true, sig: want });
    }
    if (url.pathname === '/dghost' && req.method === 'POST') {   // a recorded thief round from a real duel: later someone plays against it
      if (this.limited(req.headers.get('x-ip'), 'dg', 20)) return Response.json({}); const b = await req.json(), id = clean(b.id, 24);
      if (!id || clean(b.sig, 40) !== await this.sign(id)) return Response.json({ ok: 0 });
      const path = String(b.path || '').slice(0, 6000), loot = String(b.loot || '').slice(0, 300); if (!/^[0-9,;]+$/.test(path) || !/^[0-9,;]*$/.test(loot)) return Response.json({ ok: 0 });
      const P = this.get(id, cleanName(b.name, 16));
      this.sql.exec('INSERT INTO dg (ts,id,name,elo,di,seed,ch,path,loot,bank,time,esc) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', Date.now(), id, cleanName(b.name, 16), P.elo, b.di | 0, b.seed | 0, clean(b.ch, 12), path, loot, b.bank | 0, b.time | 0, b.esc ? 1 : 0);
      this.sql.exec('DELETE FROM dg WHERE ts < (SELECT ts FROM dg ORDER BY ts DESC LIMIT 1 OFFSET 400)'); return Response.json({ ok: 1 });
    }
    if (url.pathname === '/dghost') { const e = +url.searchParams.get('elo') || 1000, not = clean(url.searchParams.get('not'), 24);
      const rows = [...this.sql.exec('SELECT name,elo,di,seed,ch,path,loot,bank,time,esc FROM dg WHERE id<>? ORDER BY ABS(elo-?) LIMIT 6', not, e)]; return Response.json(rows.length ? rows[Math.floor(Math.random() * rows.length)] : {}); }
    if (url.pathname === '/async' && req.method === 'POST') {    // a ranked game against a recording: half the usual Elo step
      const b = await req.json(), id = clean(b.id, 24); if (!id || clean(b.sig, 40) !== await this.sign(id) || this.limited(id, 'as', 30)) return Response.json({ ok: 0 });
      const P = this.get(id, cleanName(b.name, 16)), g = Math.max(100, Math.min(3000, +b.gelo || 1000)), sc = b.r === 1 ? 1 : b.r === 0 ? 0 : .5, ex = 1 / (1 + Math.pow(10, (g - P.elo) / 400));
      const d = Math.round(this.k(P) / 2 * (sc - ex)); this.sql.exec('UPDATE p SET elo=MAX(0,elo+?), w=w+?, l=l+?, name=?, upd=? WHERE id=?', d, sc === 1 ? 1 : 0, sc === 0 ? 1 : 0, cleanName(b.name, 16), Date.now(), id);
      return Response.json({ ok: 1, d, elo: Math.round(Math.max(0, P.elo + d)) });
    }
    if (url.pathname === '/err' && req.method === 'POST') { if (this.limited(req.headers.get('x-ip'), 'err', 30)) return Response.json({}); const b = await req.json(); this.sql.exec('INSERT INTO err (ts,m,s,v,p,ua) VALUES (?,?,?,?,?,?)', Date.now(), clean(b.m, 300), clean(b.s, 120), clean(b.v, 20), clean(b.p, 12), clean(b.ua, 120)); this.sql.exec('DELETE FROM err WHERE ts < ?', Date.now() - 14 * 864e5); return Response.json({}); }
    if (url.pathname === '/errs') { return Response.json([...this.sql.exec('SELECT ts,m,s,v,p FROM err ORDER BY ts DESC LIMIT 100')]); }
    if (url.pathname === '/report' && req.method === 'POST') { if (this.limited(req.headers.get('x-ip'), 'rep', 20)) return Response.json({}); const b = await req.json(); this.sql.exec('INSERT INTO rep (ts,who,name,why,by) VALUES (?,?,?,?,?)', Date.now(), clean(b.who, 24), clean(b.name, 16), clean(b.why, 40), clean(b.by, 24)); return Response.json({ ok: 1 }); }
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
      if (req.method === 'POST' && this.limited(req.headers.get('x-ip'), 'tree', 40)) return Response.json({ k, n: ([...this.sql.exec('SELECT n FROM tree WHERE k=?', k)][0] || { n: 0 }).n });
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
    if (url.pathname === '/ghost' && req.method === 'POST') { if (this.limited(req.headers.get('x-ip'), 'gh', 30)) return Response.json({}); const b = await req.json(); b.name = cleanName(b.name, 16); const path = String(b.path || '').slice(0, 4000); if (/^[0-9a-z,;]+$/.test(path)) { this.sql.exec('INSERT INTO gh (ts,di,name,path) VALUES (?,?,?,?)', Date.now(), b.di | 0, clean(b.name, 16), path); this.sql.exec('DELETE FROM gh WHERE ts < ?', Date.now() - 30 * 86400000); } return Response.json({}); }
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
  spec(o) { if (!this.sp.length) return; const s = json(o), late = o && ['pos', 'spot', 'act', 'loot', 'cams'].includes(o.t); const go = () => { this.sp = this.sp.filter(w => { try { w.send(s); return true; } catch (e) { return false; } }); }; if (late) setTimeout(go, 3000); else go(); }   // spectators watch 3 s behind
  send(ws, o) { try { ws.send(json(o)); } catch (e) {} if (o && (o.t === 'act' || o.t === 'cams') && this.p.some(p => p.ws === ws)) this.spec(o); }
  other(ws) { return this.p.find(x => x.ws !== ws); }
  me(ws) { return this.p.find(x => x.ws === ws); }
  async fetch(req) {
    const pair = new WebSocketPair(), [client, server] = Object.values(pair);
    server.accept();
    if (new URL(req.url).pathname.startsWith('/arena/')) {
      if (!this.ar) this.ar = new ArenaRoom(this, (new URL(req.url).pathname.match(/\/arena\/([A-Z0-9]{4,8})/) || [])[1]);
      const qa = new URL(req.url).searchParams; let id = '';
      if (qa.get('spec') !== '1') { const au = await authId(this.env, clean(qa.get('id'), 24), qa.get('sig')); id = au.id; if (au.sig) this.send(server, { t: 'sig', sig: au.sig }); }
      this.ar.join(server, qa, id, cleanName(qa.get('n') || 'Hráč', 16));
      return new Response(null, { status: 101, webSocket: client });
    }
    { const mm = new URL(req.url).pathname.match(/\/room\/([A-Z0-9]{4,8})/); if (mm) this.code = mm[1]; }
    if (new URL(req.url).searchParams.get('spec') === '1') {         // a spectator: gets everything, sends nothing
      if (!this.m || this.m.over || this.sp.length >= 20) { this.send(server, { t: 'full' }); server.close(1000, 'full'); return new Response(null, { status: 101, webSocket: client }); }
      this.sp.push(server); const st = this.st, now = Date.now(), th = this.thief(), gd = this.p.find(p => p.role === 'guard');
      this.send(server, { t: 'spec', round: this.m.round, seed: this.m.seed, di: this.m.di, thief: th ? th.name : '', guard: gd ? gd.name : '', phase: st.over ? 'rend' : st.played ? 'play' : 'setup', setupLeft: st.play - now, left: st.end - now, cams: st.cams, bars: st.bars, chars: st.chars, bag: st.bag, doors: [...st.doors], pos: st.pos });
      server.addEventListener('message', ev => { try { const m = JSON.parse(ev.data); const st = this.st; if (m.t === 'vote' && st && st.played && !st.over && st.vote && ['car', 'bark', 'alarm'].includes(m.k) && !st.vote.who.has(server)) { st.vote.who.add(server); st.vote.n[m.k] = (st.vote.n[m.k] || 0) + 1; } } catch (e) {} });
      server.addEventListener('close', () => { this.sp = this.sp.filter(w => w !== server); });
      return new Response(null, { status: 101, webSocket: client });
    }
    const q00 = new URL(req.url).searchParams, au = await authId(this.env, clean(q00.get('id'), 24), q00.get('sig'));   // once per connection: the first call may claim the id
    { const id0 = au.id, back = this.m && !this.m.over && id0 && this.p.find(p => p.dc && p.id === id0);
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
    if (au.sig) this.send(server, { t: 'sig', sig: au.sig });
    const pl = { ws: server, name: cleanName(q.get('n') || 'Hráč', 16), id: au.id, role: null, score: null, f: q.get('f') === 'g' ? 'g' : q.get('f') === 't' ? 't' : '' };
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
      this.voteOpen();
      for (const p of this.p) this.send(p.ws, { t: 'play', cams: st.cams, bars: st.bars, chars: st.chars, skins: st.skins || {} });
      this.spec({ t: 'play', cams: st.cams, bars: st.bars, chars: st.chars, skins: st.skins || {} });
      this.ctx.storage.setAlarm(st.end);
      return;
    }
    if (now >= st.end - 50) this.endRound(false, 'time');
  }
  /* the crowd as a third player: every 30 s the spectators vote for one street event that both players get */
  voteOpen() { const st = this.st; if (!st || st.over || !this.m || this.m.over) return; st.vote = { n: {}, who: new Set() }; this.spec({ t: 'votes', open: 1, s: 12 });
    setTimeout(() => { try { const S2 = this.st; if (S2 !== st || st.over) return; const n = st.vote.n, ks = Object.keys(n); if (ks.length) { const k = ks.sort((a, b) => n[b] - n[a])[0], t = st.pos || { x: 384, y: 560 }, mp = MAPS[this.m.di];
      let x = t.x, y = t.y; if (k === 'bark') { x += (Math.random() - .5) * 128; y += (Math.random() - .5) * 128; } else if (k === 'alarm') { const a = Math.random() * 6.283; x += Math.cos(a) * 320; y += Math.sin(a) * 320; } else { x = 0; y = Math.round((t.y + (Math.random() - .5) * 200) / 32) * 32 + 16; }
      const o = { t: 'ev', k, x: Math.round(Math.max(16, Math.min(mp.w - 16, x))), y: Math.round(Math.max(16, Math.min(mp.h - 16, y))), n: n[k] }; for (const p of this.p) this.send(p.ws, o); this.spec(Object.assign({}, o)); }
      st.vote = null; setTimeout(() => this.voteOpen(), 18000); } catch (e) {} }, 12000); }
  thief() { return this.p.find(p => p.role === 'thief'); }
  nearThief(st) {                       // a catch counts only with the searchlight on the thief, and on him for a moment
    const t = st.pos; if (!t) return false; this.litTick(st, Date.now());
    return !!(st.spot && st.spot.on && Math.hypot(st.spot.x - t.x, st.spot.y - (t.y - 14)) < 100 && (st.lit || 0) >= .25);
  }
  /* anti-cheat: the guard's client only learns where the thief is when something of his could see him: the searchlight,
     a working camera, a dog, the radar, listening mode, or a reveal. Otherwise it gets {hid:1} — a hacked client has
     nothing to draw. Margins are generous so the honest client still decides the exact moment of discovery itself. */
  canSee(st, now) {
    const t = st.pos; if (!t || !st.played) return !st.played ? false : true;
    if ((st.seeUntil || 0) > now) return true;
    if (st.spot && st.spot.on && Math.hypot(st.spot.x - t.x, st.spot.y - (t.y - 14)) < 150) return true;
    for (let i = 0; i < st.cams.length; i++) { const c = st.cams[i]; if ((st.spray[i] || 0) > now) continue; const r = (CAMR[c[3]] || 200) + 40; if (Math.hypot(c[0] * 32 + 16 - t.x, c[1] * 32 + 14 - (t.y - 14)) < r) return true; }
    if (st.dogAt && now - st.dogAt.t < 9000 && Math.hypot(st.dogAt.x - t.x, st.dogAt.y - t.y) < 9 * 32) return true;
    return false;
  }
  litTick(st, now) {                    // how long the light has really been on the thief (server's own view)
    const t = st.pos, on = !!(t && st.spot && st.spot.on && Math.hypot(st.spot.x - t.x, st.spot.y - (t.y - 14)) < 70);
    const dt = Math.min(.25, (now - (st.litAt || now)) / 1000); st.litAt = now; st.lit = on ? Math.min(3, (st.lit || 0) + dt) : Math.max(0, (st.lit || 0) - dt * 2);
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
    if (m.t === 'bribe' && !st.played && me.role === 'thief' && !st.bribe) { st.bribe = 1; if (op) this.send(op.ws, { t: 'bribe' }); return; }
    if (m.t === 'audit' && st.played && me.role === 'guard' && !st.audit) { st.audit = 1; if (op) this.send(op.ws, { t: 'audit', hit: m.hit ? 1 : 0 }); return; }
    if (m.t === 'pick' && !st.played) { const c = clean(m.c, 12); st.chars[me.role] = c; st.skins = st.skins || {}; if (m.s) st.skins[me.role] = clean(m.s, 10); return; }
    if (m.t === 'layout' && !st.played && Array.isArray(m.houses) && Array.isArray(m.exits)) {   // both clients derive the same layout from the seed
      st.lay[me.role] = { h: m.h | 0, houses: m.houses.slice(0, 10).map(a => [a[0] | 0, a[1] | 0, a[2] | 0, [50, 100, 250].includes(a[3] | 0) ? a[3] | 0 : 50]), exits: m.exits.slice(0, 6).map(e => (Array.isArray(e) ? e : []).slice(0, 24).map(q => [q[0] | 0, q[1] | 0])) };
      const g = st.lay.guard, t = st.lay.thief;
      if (m.walk && typeof m.walk === 'string' && m.walk.length <= 4000 && /^[01]+$/.test(m.walk)) st.lay[me.role].walk = m.walk, st.lay[me.role].cols = m.cols | 0;
      if (Array.isArray(m.holes)) st.lay[me.role].holes = m.holes.slice(0, 4).map(q => [q[0] | 0, q[1] | 0]);
      if (g && t) { if (g.h === t.h) st.layout = g; else this.m.unranked = true;
        if (st.layout && st.contract == null && st.layout.houses.length) {     // a secret contract: one house is worth +50 %; the guard only knows there is one
          const h = st.layout.houses[Math.floor(Math.random() * st.layout.houses.length)]; st.contract = h[0];
          const th = this.thief(), gd = this.p.find(p => p.role === 'guard'); if (th) this.send(th.ws, { t: 'contract', door: h[0] }); if (gd) this.send(gd.ws, { t: 'contract' }); } }
      return;
    }
    if (me.role === 'guard') {
      if (m.t === 'cams' && Array.isArray(m.cams) && (!st.played || m.move)) { st.cams = m.cams.slice(0, 7).map(c => [c[0] | 0, c[1] | 0, +c[2] || 0, ['bullet', 'dome', 'ptz'].includes(c[3]) ? c[3] : 'bullet']); if (st.played && op) this.send(op.ws, { t: 'cams', cams: st.cams }); return; }
      if (m.t === 'bars' && !st.played && Array.isArray(m.bars)) { st.bars = m.bars.slice(0, 2).map(v => v | 0); return; }
      if (m.t === 'spot') { const now = Date.now(), nx = +m.x || 0, ny = +m.y || 0;
        if (st.spot && st.played && st.spot.t) { const dt = (now - st.spot.t) / 1000, d = Math.hypot(nx - st.spot.x, ny - st.spot.y); if (dt < .2 && d > 420) { st.bad++; if (st.bad > 12) return this.endRound(true, 'cheat'); } }
        st.spot = { x: nx, y: ny, on: !!m.on, t: now }; this.litTick(st, now);
        if (st.trail && st.spot.on) { const fp = []; for (const q of st.trail) if (!q[3] && now - q[2] < 6500 && Math.hypot(q[0] - nx, q[1] - ny) < 70) { q[3] = 1; fp.push([q[0], q[1], now - q[2]]); } if (fp.length) this.send(ws, { t: 'fp', p: fp }); } const o = { t: 'spot', x: st.spot.x, y: st.spot.y, on: st.spot.on, w: m.w ? 1 : 0 }; if (op) this.send(op.ws, o); this.spec(o); return; }
      if (m.t === 'flash' && op) return this.send(op.ws, { t: 'flash' });
      if (m.t === 'act' && st.played) {
        if (m.k === 'radar' && st.radar < 3) { st.radar++; st.seeUntil = Math.max(st.seeUntil || 0, Date.now() + 3000); if (op) this.send(op.ws, { t: 'act', k: 'radar' }); }
        if (m.k === 'ear' && !st.ear) { st.ear = 1; st.seeUntil = Math.max(st.seeUntil || 0, Date.now() + 5200); }
        if (m.k === 'dog') st.dogAt = { x: +m.x || 0, y: +m.y || 0, t: Date.now() };
        if (m.k === 'dog' && op) this.send(op.ws, { t: 'act', k: 'dog', x: Math.round(+m.x || 0), y: Math.round(+m.y || 0) });
        if (m.k === 'reveal') st.seeUntil = Math.max(st.seeUntil || 0, Date.now() + 2500);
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
        { const o = { t: 'pos', x: st.pos.x, y: st.pos.y, d: m.d, m: m.m, s: m.s, h: m.h ? 1 : 0 };
          const tr = st.trail || (st.trail = []), lt = tr[tr.length - 1]; if (st.played && m.m && !m.h && (!lt || Math.hypot(lt[0] - o.x, lt[1] - o.y) > 22)) { tr.push([Math.round(o.x), Math.round(o.y), now, 0]); if (tr.length > 60) tr.shift(); }
          if (op) { if (this.canSee(st, now)) { st.hidSent = 0; this.send(op.ws, o); } else if (!st.hidSent || now - st.hidSent > 900) { st.hidSent = now; this.send(op.ws, { t: 'pos', hid: 1 }); } }
          this.spec(o); }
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
        if (st.doors.has(d) || st.doors.size >= 10 || now - st.lootAt < 1200) return;
        if (st.layout) { const h = st.layout.houses.find(a => a[0] === d), t = st.pos; if (!h || !t || Math.hypot(h[1] * 32 + 16 - t.x, (h[2] + 1) * 32 + 16 - t.y) > 3 * 32) { st.bad++; return; } v = h[3]; }
        if (d === st.contract) v = Math.round(v * 1.5); if (v > 50 && d !== st.contract) st.bold = (st.bold || 0) + 1;
        st.doors.add(d); st.lootAt = now; st.bag += v;
        const o = { t: 'loot', n: st.doors.size, door: d, v, bag: st.bag, bold: st.bold || 0, k: d === st.contract ? 1 : 0 };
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
    const bank = escaped ? Math.round(st.bag * (1 + .2 * Math.min(3, st.bold || 0))) : 0;     // daring pays: every house above 50 € adds ×0.2 to what you carry out
    if (th) th.score = { bank, bag: st.bag, time, esc: escaped ? 1 : 0, why };
    try { const gd = this.p.find(p => p.role === 'guard'); this.env.RANK.get(this.env.RANK.idFromName('global')).fetch('https://rank/town', { method: 'POST', body: json({ di: this.m.di, doors: [...st.doors], guard: why === 'caught' && gd ? { id: gd.id, name: gd.name } : null }) }).catch(() => {}); } catch (e) {}
    try { this.env.RANK.get(this.env.RANK.idFromName('global')).fetch('https://rank/stat', { method: 'POST', body: json({ th: st.chars.thief || '', gd: st.chars.guard || '', esc: escaped, bank: escaped ? st.bag : 0, time }) }).catch(() => {}); } catch (e) {}
    for (const p of this.p) this.send(p.ws, { t: 'rend', round: this.m.round, thief: th ? th.name : '', you: p === th, bank, bag: st.bag, time, why, bold: st.bold || 0 });
    this.spec({ t: 'rend', round: this.m.round, thief: th ? th.name : '', you: false, bank, bag: st.bag, time, why });
    try { const gd = this.p.find(p => p.role === 'guard'), f = escaped ? (th && th.f) : (gd && gd.f), pts = escaped ? 1 + Math.floor(st.bag / 100) : why === 'caught' ? 2 : 1; if (f) this.env.RANK.get(this.env.RANK.idFromName('global')).fetch('https://rank/fw', { method: 'POST', body: json({ f, pts }) }).catch(() => {}); } catch (e) {}
    if (this.m.round < 2) { st.next = Date.now() + 7000; this.ctx.storage.setAlarm(st.next); }
    else this.finish();
  }
  better(a, b) {                        // > 0 when score a beats score b
    if (!a || !b) return a ? 1 : b ? -1 : 0;
    if (a.bank !== b.bank) return a.bank - b.bank;
    if (a.bank > 0) return b.time - a.time;              // both escaped with the same bank: faster wins
    if (a.bag !== b.bag) return a.bag - b.bag;           // both caught: more in the bag
    if (!a.bag) return 0;                                 // both caught empty-handed: a draw, no Elo moves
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
