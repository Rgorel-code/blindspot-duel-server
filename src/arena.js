import { ArenaCore, AR_STEAL, AR_CATCH } from './arena_core.js';
/* ===== Duel 2.0 match room (runs inside a Room durable object named "A-<code>"; in the game for bot matches) =====
   2 rounds × 50 s (each player is thief once and guard once), roles alternate. Before the match each player sent his loadout (thief ability, guard ability, camera
   plan, map wishes). The map comes from the wishes both share; both clients build the arena from the map and send it with
   its hash — if the hashes differ the match is unranked. Every rule lives in ArenaCore (arena_core.js).
   A player who drops out has 20 s to come back (he gets the whole state again); "quit" gives the match up at once.
   Spectators get everything 3 s late, including where the thief really is. */
const J = o => JSON.stringify(o);
const AB_T = ['decoy', 'smoke', 'silent'], AB_G = ['radar', 'flash', 'dog'], CAMS = ['safes', 'entries', 'exits'], NMAPS = 8;
export class ArenaRoom {
  constructor(host, code) { this.h = host; this.code = code || ''; this.p = []; this.m = null; this.core = null; this.timer = null; this.sp = []; this.wait = 0; this.rd = null; }
  send(ws, o) { try { ws.send(J(o)); } catch (e) {} }
  all(o) { for (const p of this.p) if (!p.gone) this.send(p.ws, o); this.spec(o, true); }
  spec(o, now) { if (!this.sp.length) return; const s = J(o); const go = () => { this.sp = this.sp.filter(w => { try { w.send(s); return true; } catch (e) { return false; } }); }; if (now) go(); else setTimeout(go, 3000); }
  lobby(path) { try { if (this.h && this.h.env && this.code) this.h.env.LOBBY.get(this.h.env.LOBBY.idFromName('lobby')).fetch('https://lobby' + path).catch(() => {}); } catch (e) {} }
  state() { const C = this.core; return C ? { taken: C.taken, prog: Object.fromEntries(Object.entries(C.prog).map(([i, v]) => [i, Math.round(v / AR_STEAL[this.layout.safes[i][2]] * 100)])), tl: Math.round((C.dur - C.t) * 10) / 10, on: !this.wait && !C.over } : null; }
  join(ws, q, id, name) {
    if (q.get('spec') === '1') {
      if (!this.m || this.m.over || this.sp.length >= 20) { this.send(ws, { t: 'full' }); try { ws.close(1000, 'none'); } catch (e) {} return; }
      this.sp.push(ws); this.send(ws, { t: 'aspec', map: this.m.map, a: this.p[0].name, b: this.p[1] ? this.p[1].name : '', sc: this.m.sc, r: this.m.r, rd: this.rd, st: this.state() });
      ws.addEventListener('close', () => { this.sp = this.sp.filter(w => w !== ws); }); return;
    }
    const back = this.m && !this.m.over && id && this.p.find(p => p.id === id && p.gone);
    if (back) { const i = this.p.indexOf(back); back.ws = ws; back.gone = 0; this.hook(back);
      this.send(ws, { t: 'aresume', map: this.m.map, you: i, opp: this.p[1 - i].name, sc: this.m.sc, r: this.m.r, rd: this.rd ? Object.assign({}, this.rd, { role: i === this.thiefIdx() ? 'thief' : 'guard', you: i }) : null, st: this.state() });
      const o = this.p[1 - i]; if (o && !o.gone) this.send(o.ws, { t: 'oppback' }); return; }
    if (this.p.length >= 2 || (this.m && this.m.over)) { this.send(ws, { t: 'full' }); try { ws.close(1000, 'full'); } catch (e) {} return; }
    if (id && this.p.some(p => p.id === id)) { this.send(ws, { t: 'full' }); try { ws.close(1000, 'same'); } catch (e) {} return; }
    const lo = String(q.get('lo') || ''), pick = (s, i, arr) => arr.includes(s[i]) ? s[i] : arr[0], parts = lo.split('.');
    const maps = [...new Set((q.get('maps') || '').split(',').map(Number).filter(n => Number.isInteger(n) && n >= 0 && n < NMAPS))];
    const me = { ws, id, name, tAb: pick(parts, 0, AB_T), gAb: pick(parts, 1, AB_G), gCam: pick(parts, 2, CAMS), maps: maps.length ? maps : [...Array(NMAPS).keys()], lay: null, gone: 0, elo: +q.get('e') || 1000 };
    this.p.push(me); this.hook(me);
    this.send(ws, { t: 'await', n: this.p.length });
    if (this.p.length === 2) this.start();
  }
  hook(p) {
    const ws = p.ws;
    ws.addEventListener('message', ev => { if (p.ws === ws) try { this.msg(p, JSON.parse(ev.data)); } catch (e) {} });
    ws.addEventListener('close', () => { try { ws.close(1000, 'bye'); } catch (e) {} if (p.ws === ws) this.left(p); });
  }
  left(p) {
    if (!this.m) { this.p = this.p.filter(x => x !== p); return; }
    if (this.m.over || p.gone) return;
    const t0 = p.gone = Date.now(), o = this.p.find(x => x !== p); if (o && !o.gone) this.send(o.ws, { t: 'oppdc', s: 20 });
    if (this.p.every(x => x.gone)) { this.finish(-1, 'abandon'); return; }
    setTimeout(() => { if (p.gone === t0 && this.m && !this.m.over) this.finish(1 - this.p.indexOf(p), 'forfeit'); }, 20000);
  }
  start() {
    const [a, b] = this.p, both = a.maps.filter(x => b.maps.includes(x)), pool = both.length ? both : [...new Set(a.maps.concat(b.maps))];
    this.m = { map: pool[Math.floor(Math.random() * pool.length)], r: 0, sc: [0, 0], ct: [0, 0], fast: [0, 0], esc: [0, 0], loot: [0, 0], first: Math.random() < .5 ? 0 : 1, over: false };
    this.p.forEach((p, i) => this.send(p.ws, { t: 'amatch', map: this.m.map, you: i, opp: this.p[1 - i].name, oe: Math.round(this.p[1 - i].elo) }));
    this.lobby('/alive/add?code=' + this.code + '&a=' + encodeURIComponent(a.name) + '&b=' + encodeURIComponent(b.name) + '&map=' + this.m.map);
    setTimeout(() => { if (this.m && !this.layout && !this.m.over) this.useLayout(); }, 8000);
  }
  msg(p, m) {
    if (!this.m || this.m.over || !m || typeof m.t !== 'string') return;
    if (m.t === 'quit') { this.finish(1 - this.p.indexOf(p), 'forfeit'); return; }
    if (m.t === 'lay') { if (!p.lay && typeof m.h === 'string' && m.L && typeof m.L === 'object') { p.lay = m; if (this.p.every(x => x.lay)) this.useLayout(); } return; }
    if (!this.core || this.core.over || this.wait > 0) return;   // nobody moves during the countdown
    const i = this.p.indexOf(p);
    if (i === this.thiefIdx()) this.core.thief(m); else this.core.guard(m);
    this.flush();
  }
  useLayout() {
    if (this.layout) return; const L = (this.p[0].lay || this.p[1].lay || {}).L;
    const num = a => Array.isArray(a) && a.every(v => typeof v === 'number' && isFinite(v)), pts = a => Array.isArray(a) && a.every(num);
    if (!L || !(L.w > 0 && L.h > 0 && L.w <= 30 && L.h <= 30) || !Array.isArray(L.walk) || L.walk.length !== L.w * L.h || !pts(L.safes) || L.safes.length > 8 || L.safes.some(s => ![1, 2, 3].includes(s[2]))
      || !pts(L.ent) || !L.ent.length || !pts(L.ex) || !L.ex.length || !L.cams || !CAMS.every(k => pts(L.cams[k])) || !pts(L.bush) || !(L.camR > 0 && L.camR < 200)) { this.all({ t: 'aerr' }); this.finish(-1, 'error'); return; }
    if (!this.p[0].lay || !this.p[1].lay || this.p[0].lay.h !== this.p[1].lay.h) this.m.unranked = true;
    this.layout = L; this.round();
  }
  thiefIdx() { return (this.m.first + this.m.r - 1) % 2; }
  round() {
    const M = this.m; if (M.over) return; M.r++; const ti = this.thiefIdx(), gi = 1 - ti, T = this.p[ti], G = this.p[gi], entry = Math.floor(Math.random() * this.layout.ent.length);
    this.core = new ArenaCore(this.layout, { tAb: T.tAb, gAb: G.gAb, gCam: G.gCam, entry, dur: 50 });
    this.rd = { t: 'around', r: M.r, entry, gCam: G.gCam, tAb: T.tAb, gAb: G.gAb, sc: M.sc, thief: T.name, guard: G.name };
    this.p.forEach((p, i) => { if (!p.gone) this.send(p.ws, Object.assign({}, this.rd, { role: i === ti ? 'thief' : 'guard', you: i })); });
    this.spec(this.rd, true);
    clearInterval(this.timer); this.wait = 2.2;
    this.timer = setInterval(() => {
      if (M.over) { clearInterval(this.timer); return; }
      if (this.wait > 0) { this.wait -= .1; if (this.wait <= 1e-6) { this.wait = 0; this.all({ t: 'ago' }); } return; }
      const C = this.core; C.tick(.1); this.flush();
      this.spec({ t: 'tp', x: Math.round(C.p.x), y: Math.round(C.p.y), h: C.p.h, m: Math.round(C.meter / AR_CATCH * 100) });
      if (C.over) { clearInterval(this.timer); M.sc[ti] += C.tp; M.sc[gi] += C.gp; if (C.over === 'caught') { M.ct[gi]++; M.fast[gi] += C.t; } if (C.over === 'escape') M.esc[ti]++; M.loot[ti] += C.taken.length;
        this.all({ t: 'ascore', sc: M.sc, r: M.r });
        if (M.r >= 2) setTimeout(() => this.finish(), 2000); else setTimeout(() => this.round(), 3000); }
    }, 100);
  }
  flush() {
    const C = this.core; if (!C) return; const ti = this.thiefIdx(), T = this.p[ti], G = this.p[1 - ti];
    for (const o of C.out) { if ((o.to === 't' || o.to === 'a') && !T.gone) this.send(T.ws, o.m); if ((o.to === 'g' || o.to === 'a') && !G.gone) this.send(G.ws, o.m);
      if (o.m.t === 'tp') continue; this.spec(o.m); }
    C.out = [];
  }
  async finish(forced, why) {
    const M = this.m; if (!M || M.over) return; M.over = true; clearInterval(this.timer);
    // higher score; a tie goes to more catches, then more escapes, then more safes opened, then the faster catches; else a draw
    let w = forced; if (w == null) { const by = (a, low) => a[0] === a[1] ? null : (low ? a[0] < a[1] : a[0] > a[1]) ? 0 : 1; w = by(M.sc) ?? by(M.ct) ?? by(M.esc) ?? by(M.loot) ?? (M.ct[0] ? by(M.fast, 1) : null) ?? -1; }
    let d = [0, 0];
    if (w >= 0 && !M.unranked && this.h && this.h.env && this.p[0].id && this.p[1] && this.p[1].id && this.p[0].id !== this.p[1].id) {
      try { const r = await this.h.env.RANK.get(this.h.env.RANK.idFromName('global')).fetch('https://rank/result', { method: 'POST', body: J({ win: { id: this.p[w].id, name: this.p[w].name }, lose: { id: this.p[1 - w].id, name: this.p[1 - w].name } }) }); const j = await r.json(); if (j && j.d != null) d = w === 0 ? [j.d, -(j.dl || j.d)] : [-(j.dl || j.d), j.d]; } catch (e) {}
    }
    this.p.forEach((p, i) => { if (!p.gone) this.send(p.ws, { t: 'aend', sc: M.sc, win: w, you: i, why: why || 'score', d: d[i], ur: M.unranked ? 1 : 0 }); });
    this.spec({ t: 'aend', sc: M.sc, win: w, you: 0, why: why || 'score' }, true);
    this.lobby('/alive/del?code=' + this.code);
  }
}
