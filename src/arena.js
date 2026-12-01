import { ArenaCore } from './arena_core.js';
/* ===== Duel 2.0 match room (runs inside a Room durable object named "A-<code>") =====
   4 rounds × 60 s, roles alternate. Before the match each player sent his loadout (thief ability, guard ability, camera
   plan, map wishes). The map comes from the wishes both share; both clients build the arena from the same seed and send
   its hash — if they differ, the first one's layout is used for both. Every rule lives in ArenaCore (arena_core.js). */
const J = o => JSON.stringify(o);
const AB_T = ['decoy', 'smoke', 'silent'], AB_G = ['radar', 'flash', 'dog'], CAMS = ['safes', 'entries', 'exits'], NMAPS = 8;
export class ArenaRoom {
  constructor(host) { this.h = host; this.p = []; this.m = null; this.core = null; this.timer = null; this.sp = []; }
  send(ws, o) { try { ws.send(J(o)); } catch (e) {} }
  all(o) { for (const p of this.p) this.send(p.ws, o); this.spec(o, true); }
  spec(o, now) { if (!this.sp.length) return; const s = J(o); const go = () => { this.sp = this.sp.filter(w => { try { w.send(s); return true; } catch (e) { return false; } }); }; if (now) go(); else setTimeout(go, 3000); }
  join(ws, q, id, name, clean) {
    if (q.get('spec') === '1') { if (!this.m) { this.send(ws, { t: 'full' }); ws.close(1000, 'none'); return; } this.sp.push(ws); this.send(ws, { t: 'aspec', map: this.m.map, seed: this.m.seed, a: this.p[0].name, b: this.p[1] ? this.p[1].name : '', sc: this.m.sc, r: this.m.r }); return; }
    const back = this.m && !this.m.over && id && this.p.find(p => p.id === id && p.gone);
    if (back) { back.ws = ws; back.gone = 0; this.hook(back); this.send(ws, { t: 'aresume', map: this.m.map, seed: this.m.seed, you: this.p.indexOf(back), sc: this.m.sc, r: this.m.r }); const o = this.p.find(p => p !== back); if (o) this.send(o.ws, { t: 'oppback' }); return; }
    if (this.p.length >= 2) { this.send(ws, { t: 'full' }); ws.close(1000, 'full'); return; }
    const lo = String(q.get('lo') || ''), pick = (s, i, arr) => arr.includes(s[i]) ? s[i] : arr[0], parts = lo.split('.');
    const maps = (q.get('maps') || '').split(',').map(Number).filter(n => n >= 0 && n < NMAPS);
    const me = { ws, id, name, tAb: pick(parts, 0, AB_T), gAb: pick(parts, 1, AB_G), gCam: pick(parts, 2, CAMS), maps: maps.length ? maps : [...Array(NMAPS).keys()], lay: null, gone: 0, elo: +q.get('e') || 1000 };
    this.p.push(me); this.hook(me);
    this.send(ws, { t: 'await', n: this.p.length });
    if (this.p.length === 2) this.start();
  }
  hook(p) {
    const ws = p.ws;
    ws.addEventListener('message', ev => { if (p.ws === ws) try { this.msg(p, JSON.parse(ev.data)); } catch (e) {} });
    ws.addEventListener('close', () => { if (p.ws === ws) this.left(p); });
  }
  left(p) {
    if (!this.m) { this.p = this.p.filter(x => x !== p); return; }
    if (this.m.over) return;
    p.gone = Date.now(); const o = this.p.find(x => x !== p); if (o) this.send(o.ws, { t: 'oppdc', s: 20 });
    setTimeout(() => { if (p.gone && this.m && !this.m.over) this.finish(this.p.indexOf(p) === 0 ? 1 : 0, 'forfeit'); }, 20000);
  }
  start() {
    const [a, b] = this.p, both = a.maps.filter(x => b.maps.includes(x)), pool = both.length ? both : [...new Set(a.maps.concat(b.maps))];
    this.m = { map: pool[Math.floor(Math.random() * pool.length)], seed: Math.floor(Math.random() * 1e9), r: 0, sc: [0, 0], fast: [0, 0], first: Math.random() < .5 ? 0 : 1, over: false };
    this.p.forEach((p, i) => this.send(p.ws, { t: 'amatch', map: this.m.map, seed: this.m.seed, you: i, opp: this.p[1 - i].name, oe: Math.round(this.p[1 - i].elo) }));
    setTimeout(() => { if (this.m && !this.layout) this.useLayout(); }, 8000);
  }
  msg(p, m) {
    if (!this.m) return;
    if (m.t === 'lay') { if (typeof m.h === 'string' && m.L && typeof m.L === 'object') { p.lay = m; if (this.p.every(x => x.lay)) this.useLayout(); } return; }
    if (!this.core || this.core.over) return;
    const i = this.p.indexOf(p), thief = this.thiefIdx();
    if (i === thief) this.core.thief(m); else this.core.guard(m);
    this.flush();
  }
  useLayout() {
    if (this.layout) return; const L = (this.p[0].lay || this.p[1].lay || {}).L; if (!L || !Array.isArray(L.safes) || !Array.isArray(L.ent) || !L.ent.length || !Array.isArray(L.ex) || !L.ex.length || !Array.isArray(L.walk) || !(L.w > 0 && L.h > 0 && L.w <= 30 && L.h <= 30) || L.walk.length !== L.w * L.h || !L.cams || !Array.isArray(L.bush) || L.safes.length > 8) { this.all({ t: 'aerr' }); return; }
    if (this.p[0].lay && this.p[1].lay && this.p[0].lay.h !== this.p[1].lay.h) this.m.unranked = true;
    this.layout = L; this.round();
  }
  thiefIdx() { return (this.m.first + this.m.r - 1) % 2; }
  round() {
    const M = this.m; M.r++; const ti = this.thiefIdx(), gi = 1 - ti, T = this.p[ti], G = this.p[gi], entry = Math.floor(Math.random() * this.layout.ent.length);
    this.core = new ArenaCore(this.layout, { tAb: T.tAb, gAb: G.gAb, gCam: G.gCam, entry, dur: 60 });
    this.p.forEach((p, i) => this.send(p.ws, { t: 'around', r: M.r, role: i === ti ? 'thief' : 'guard', entry, gCam: G.gCam, tAb: T.tAb, gAb: G.gAb, sc: M.sc, you: i }));
    this.spec({ t: 'around', r: M.r, entry, gCam: G.gCam, tAb: T.tAb, gAb: G.gAb, sc: M.sc, thief: T.name, guard: G.name }, true);
    clearInterval(this.timer); let wait = 3.2;
    this.timer = setInterval(() => {
      if (wait > 0) { wait -= .1; if (wait <= 0) this.all({ t: 'ago' }); return; }
      const C = this.core; C.tick(.1); this.flush();
      if (C.over) { clearInterval(this.timer); M.sc[ti] += C.tp; M.sc[gi] += C.gp; if (C.over === 'caught') M.fast[gi] += C.t;
        this.all({ t: 'ascore', sc: M.sc, r: M.r });
        if (M.r >= 4) setTimeout(() => this.finish(), 2500); else setTimeout(() => this.round(), 3500); }
    }, 100);
  }
  flush() {
    const C = this.core; if (!C) return; const ti = this.thiefIdx(), T = this.p[ti], G = this.p[1 - ti];
    for (const o of C.out) { if (o.to === 't' || o.to === 'a') this.send(T.ws, o.m); if (o.to === 'g' || o.to === 'a') this.send(G.ws, o.m);
      if (o.m.t === 'tp' && !o.m.hid) continue; this.spec(o.m); }
    if (C.out.length) this.spec({ t: 'tp', x: Math.round(C.p.x), y: Math.round(C.p.y), h: C.p.h, m: Math.round(C.meter / 1.2 * 100) });
    C.out = [];
  }
  async finish(forced, why) {
    const M = this.m; if (!M || M.over) return; M.over = true; clearInterval(this.timer);
    let w = forced; if (w == null) { w = M.sc[0] > M.sc[1] ? 0 : M.sc[1] > M.sc[0] ? 1 : M.fast[0] && (!M.fast[1] || M.fast[0] < M.fast[1]) ? 0 : M.fast[1] ? 1 : -1; }
    let d = [0, 0];
    if (w >= 0 && !M.unranked && this.p[0].id && this.p[1].id && this.p[0].id !== this.p[1].id) {
      try { const r = await this.h.env.RANK.get(this.h.env.RANK.idFromName('global')).fetch('https://rank/result', { method: 'POST', body: J({ win: { id: this.p[w].id, name: this.p[w].name }, lose: { id: this.p[1 - w].id, name: this.p[1 - w].name } }) }); const j = await r.json(); if (j && j.d != null) d = w === 0 ? [j.d, -j.dl || -j.d] : [-j.dl || -j.d, j.d]; } catch (e) {}
    }
    this.p.forEach((p, i) => this.send(p.ws, { t: 'aend', sc: M.sc, win: w, you: i, why: why || 'score', d: d[i] }));
    this.spec({ t: 'aend', sc: M.sc, win: w }, true);
  }
}
