/* ===== ARENA CORE — the rules of Duel 2.0, one round =====
   The same file runs on the duel server (authoritative) and in the game for bot matches, so both play by identical rules.
   Units: world pixels (a tile = 32), seconds. Positions of the thief are his feet; the body centre is 14 px higher.
   L = layout {ox,oy,w,h (tiles), walk:[bool per tile, row-major over the rect], bush:[[tx,ty]], safes:[[x,y,v]] (front of the
   door, px), ent:[[x,y]×3], ex:[[x,y]×2], cams:{safes:[[x,y]×3],entries:[..],exits:[..]}, camR}
   o = {tAb, gAb, gCam, entry, dur}                                                                                    */
const AR_T = 32, AR_RUN = 96, AR_SPRINT = 144, AR_LIGHT = 120, AR_R = 60, AR_CATCH = 1.2, AR_STAM = 3, AR_SAFE = 4;   // AR_SAFE: seconds at the start of a round when nobody can be seen or caught
const AR_STEAL = { 1: 1, 2: 1.6, 3: 2.4 }, AR_CD = { decoy: 20, smoke: 18, silent: 30, radar: 15, flash: 12, dog: 18 };
class ArenaCore {
  constructor(L, o) {
    this.L = L; this.o = o; this.t = 0; this.dur = o.dur || 60; this.out = []; this.over = null;
    const e = L.ent[(o.entry | 0) % L.ent.length]; this.p = { x: e[0], y: e[1], h: 0, last: 0 }; this.pv = null;
    this.light = { x: L.ox * AR_T + L.w * AR_T / 2, y: L.oy * AR_T + L.h * AR_T / 2, tx: null, ty: null };
    this.meter = 0; this.tp = 0; this.gp = 0; this.taken = []; this.prog = {}; this.steal = null; this.cd = {}; this.silent = false;
    this.cams = (L.cams[o.gCam] || L.cams.safes).map(c => ({ x: c[0], y: c[1], off: 0, seen: 0 }));
    this.flashT = 0; this.radarT = 0; this.revealT = 0; this.decoy = null; this.dog = null; this.waveT = 0; this.lastWave = null; this.sentHid = 0; this.stam = AR_STAM;
  }
  send(to, m) { this.out.push({ to, m }); }
  walk(px, py) { const L = this.L, tx = Math.floor(px / AR_T) - L.ox, ty = Math.floor((py - 8) / AR_T) - L.oy; return tx >= 0 && ty >= 0 && tx < L.w && ty < L.h && !!L.walk[ty * L.w + tx]; }
  seg(x0, y0, x1, y1) { const n = Math.ceil(Math.hypot(x1 - x0, y1 - y0) / 8); for (let k = 1; k < n; k++) if (!this.walk(x0 + (x1 - x0) * k / n, y0 + (y1 - y0) * k / n)) return false; return true; }
  line(x0, y0, x1, y1) { return this.seg(x0, y0, x1, y1) || (this.walk(x1, y0) && this.seg(x0, y0, x1, y0) && this.seg(x1, y0, x1, y1)) || (this.walk(x0, y1) && this.seg(x0, y0, x0, y1) && this.seg(x0, y1, x1, y1)); }   // no walking through a wall (sliding round a corner is fine)
  onBush(px, py) { const tx = Math.floor(px / AR_T), ty = Math.floor((py - 8) / AR_T); return this.L.bush.some(b => b[0] === tx && b[1] === ty); }
  last15() { return this.dur - this.t <= 15; }
  rad() { return AR_R * (this.focus ? .8 : 1) * (this.flashT > 0 ? 2 : 1); }   // the focused beam is narrower
  lit(x, y) { return Math.hypot(this.light.x - x, this.light.y - (y - 14)) < this.rad(); }
  camSees(x, y) { for (const c of this.cams) { if (c.off > 0) continue; if (Math.hypot(c.x - x, c.y - (y - 14)) < this.L.camR) return c; } return null; }
  /* ---------- messages ---------- */
  thief(m) {
    if (this.over) return; const P = this.p;
    if (m.t === 'p') {                                   // position, ~10/s; speed and walls are checked here
      const x = +m.x, y = +m.y; if (!isFinite(x) || !isFinite(y)) return;
      // a movement budget that refills at a little over sprint speed: many small messages cannot add up to a teleport
      this.bud = Math.min(48, (this.bud == null ? 48 : this.bud) + AR_SPRINT * 1.25 * (this.t - (this.budT || 0))); this.budT = this.t;
      const dt = Math.max(.05, this.t - P.last), d = Math.hypot(x - P.x, y - P.y);
      if (d > this.bud || !this.walk(x, y) || !this.line(P.x, P.y, x, y)) { this.send('t', { t: 'fix', x: P.x, y: P.y }); return; }
      this.bud -= d;
      { const ex = d - AR_RUN * 1.05 * dt; if (ex > 0) { this.stam -= ex / (AR_SPRINT - AR_RUN); if (this.stam < -.6) { this.stam = -.6; this.send('t', { t: 'fix', x: P.x, y: P.y }); return; } } }   // sprint costs stamina by the extra distance (robust to network jitter)
      P.x = x; P.y = y; P.last = this.t; P.h = m.h && this.onBush(x, y) ? 1 : 0;
      if (this.steal) { const s = this.L.safes[this.steal.i]; if (Math.hypot(s[0] - x, s[1] - y) > 22) { this.keep(); this.send('t', { t: 'sx' }); } }
      return;
    }
    if (m.t === 'st') { const i = m.i | 0, s = this.L.safes[i]; if (!s || this.taken.includes(i) || this.steal || Math.hypot(s[0] - P.x, s[1] - P.y) > 22) return;
      this.steal = { i, el: this.prog[i] || 0, w: 0 }; this.send('t', { t: 'st', i, d: AR_STEAL[s[2]], el: this.steal.el }); return; }
    if (m.t === 'sx') { if (this.steal) { this.keep(); this.send('t', { t: 'sx' }); } return; }
    if (m.t === 'ex') { for (const e of this.L.ex) if (Math.hypot(e[0] - P.x, e[1] - P.y) < 26) { this.tp += 1; this.end('escape'); return; } return; }
    if (m.t === 'ab') this.ability('t', m);
  }
  guard(m) {
    if (this.over) return;
    if (m.t === 'l') { const x = +m.x, y = +m.y; if (isFinite(x) && isFinite(y)) { const L = this.L; this.light.tx = Math.max(L.ox * AR_T - 16, Math.min((L.ox + L.w) * AR_T + 16, x)); this.light.ty = Math.max(L.oy * AR_T - 16, Math.min((L.oy + L.h) * AR_T + 16, y)); } return; }
    if (m.t === 'ab') this.ability('g', m);
  }
  ability(side, m) {
    const k = side === 't' ? this.o.tAb : this.o.gAb; if (!k || (this.cd[k] || 0) > this.t) return; this.cd[k] = this.t + AR_CD[k];
    this.send(side, { t: 'cd', k, until: AR_CD[k] });
    const P = this.p;
    if (k === 'decoy') { let dx = +m.dx || 1, dy = +m.dy || 0; const n = Math.hypot(dx, dy) || 1; this.decoy = { x: P.x, y: P.y, dx: dx / n, dy: dy / n, t: 4, lit: 0 }; this.send('t', { t: 'decoy', x: P.x, y: P.y }); }
    if (k === 'smoke') { let best = -1, bd = 5 * AR_T; this.cams.forEach((c, i) => { const d = Math.hypot(c.x - P.x, c.y - P.y); if (d < bd) { bd = d; best = i; } });
      if (best >= 0) { this.cams[best].off = 3; this.send('a', { t: 'smoke', i: best, x: this.cams[best].x, y: this.cams[best].y }); } else this.send('a', { t: 'smoke', i: -1, x: P.x, y: P.y }); }
    if (k === 'silent') { this.silent = true; this.send('t', { t: 'silent' }); }
    if (k === 'radar') { this.radarT = .6; this.send('g', { t: 'radar' }); }
    if (k === 'flash') { this.flashT = .5; this.send('a', { t: 'flash' }); }
    if (k === 'dog') { const w = this.lastWave || { x: this.light.x, y: this.light.y + 14 }; this.dog = { x: this.light.x, y: this.light.y + 14, tx: w.x, ty: w.y, t: 1.5 }; this.send('a', { t: 'dog', x: w.x, y: w.y }); }
  }
  keep() { const S = this.steal; if (S) { this.prog[S.i] = S.el; this.send('a', { t: 'prog', i: S.i, p: Math.round(S.el / AR_STEAL[this.L.safes[S.i][2]] * 100) }); } this.steal = null; }   // a broken-off safe keeps its progress
  end(why) { if (this.over) return; this.over = why; this.steal = null; this.send('a', { t: 'rend', why, tp: this.tp, gp: this.gp, at: Math.round(this.t * 10) / 10 }); }
  /* ---------- the clock ---------- */
  tick(dt) {
    if (this.over) return; this.t += dt; const P = this.p, L = this.L;
    // the lamp slides towards where the guard points
    const Lg = this.light, lx0 = Lg.x, ly0 = Lg.y; if (Lg.tx != null) { const dx = Lg.tx - Lg.x, dy = Lg.ty - Lg.y, d = Math.hypot(dx, dy), mx = AR_LIGHT * dt; if (d > mx) { Lg.x += dx / d * mx; Lg.y += dy / d * mx; } else { Lg.x = Lg.tx; Lg.y = Lg.ty; } }
    { const lag = Lg.tx == null ? 99 : Math.hypot(Lg.tx - Lg.x, Lg.ty - Lg.y); this.steady = lag < 14 ? (this.steady || 0) + dt : 0; this.focus = this.steady > .12; }   // a beam held still for a moment focuses by itself
    this.flashT = Math.max(0, this.flashT - dt); this.radarT = Math.max(0, this.radarT - dt); this.revealT = Math.max(0, this.revealT - dt);
    for (const c of this.cams) c.off = Math.max(0, c.off - dt);
    { const k = this.lit(P.x, P.y) ? .3 : 1; if (this.t - P.last > .25) this.stam = Math.min(AR_STAM, this.stam + dt * .8 * k); else this.stam = Math.min(AR_STAM, this.stam + dt * .35 * k); }   // slower breath while the light is on you
    // the break-in: a wave every second (2× in the last 15 s), loot when the time is up
    if (this.steal) { const s = L.safes[this.steal.i]; this.steal.el += dt; this.steal.w -= dt;
      if (this.steal.w <= 0 && !this.silent) { this.steal.w = 1; const j = () => (Math.random() - .5) * AR_T * 3, w = { x: s[0] + j(), y: s[1] - 14 + j(), r: this.last15() ? 6 * AR_T : 3 * AR_T }; this.lastWave = w; this.send('g', Object.assign({ t: 'wave' }, w)); }
      if (this.steal.el >= AR_STEAL[s[2]]) { const v = s[2] * (this.last15() ? 2 : 1); this.taken.push(this.steal.i); this.tp += v; this.silent = false; this.send('a', { t: 'got', i: this.steal.i, v, tp: this.tp }); this.steal = null; } }
    // the decoy runs straight until a wall, 4 s
    const D = this.decoy; if (D) { D.t -= dt; const nx = D.x + D.dx * AR_SPRINT * dt, ny = D.y + D.dy * AR_SPRINT * dt; if (this.walk(nx, ny)) { D.x = nx; D.y = ny; }
      if (this.lit(D.x, D.y)) { D.lit += dt; if (D.lit > .4) { this.send('a', { t: 'puff', x: D.x, y: D.y }); this.decoy = null; } } else if (D.t <= 0) { this.send('a', { t: 'puff', x: D.x, y: D.y }); this.decoy = null; } }
    // the dog
    const G = this.dog; if (G) { G.t -= dt; if (G.t <= 0) { this.dog = null; if (Math.hypot(G.tx - P.x, G.ty - P.y) < 3 * AR_T) { this.revealT = 1; this.send('a', { t: 'bark', x: P.x, y: P.y }); } else this.send('g', { t: 'sniff' }); } }
    // cameras: one look = 1 s on the guard's map
    for (const c of this.cams) c.rest = Math.max(0, (c.rest || 0) - dt);
    if (!P.h && this.t > AR_SAFE) { const c = this.camSees(P.x, P.y); if (c && !c.rest) { this.send('t', { t: 'seen' }); c.rest = 3; this.revealT = Math.max(this.revealT, .7); } }   // a camera gives a glimpse, then rests 3 s
    // the catch: 1.2 s in the light (half speed in a bush); the meter drains when he gets out
    // the light only shows him; to catch, the guard has to focus it (narrower, half speed) and hold him for a second
    const inL = this.lit(P.x, P.y);
    if (inL && this.focus && this.t > AR_SAFE) this.meter += dt * (P.h ? .5 : 1); else this.meter = Math.max(0, this.meter - dt * (inL ? .2 : .45));
    if (this.meter >= AR_CATCH) { this.gp += 2 + Math.floor((this.dur - this.t) / 10); this.end('caught'); return; }
    if (this.t >= this.dur) { this.end('time'); return; }
    // what each side may see
    this.tp_t = (this.tp_t || 0) - dt;
    if (this.tp_t <= 0) { this.tp_t = .1;
      if (inL) this.litT = this.t;   // after the beam slides off him the guard still sees him for half a second (not in a bush)
      const vis = this.t > AR_SAFE && (inL || this.revealT > 0 || this.radarT > 0);
      if (vis) { this.sentHid = 0; this.send('g', { t: 'tp', x: Math.round(P.x), y: Math.round(P.y), h: P.h, m: Math.round(this.meter / AR_CATCH * 100) }); }
      else if ((this.sentHid -= .1) <= 0) { this.sentHid = .5; this.send('g', { t: 'tp', hid: 1, m: Math.round(this.meter / AR_CATCH * 100) }); }
      if (D) { if (this.lit(D.x, D.y) || this.camSees(D.x, D.y)) this.send('g', { t: 'dp', x: Math.round(D.x), y: Math.round(D.y) }); }
      this.send('t', { t: 'lp', x: Math.round(Lg.x), y: Math.round(Lg.y), r: this.rad(), f: this.focus ? 1 : 0, m: Math.round(this.meter / AR_CATCH * 100), st: Math.round(this.stam * 10) / 10, tl: Math.round((this.dur - this.t) * 10) / 10 });
      this.send('g', { t: 'gl', x: Math.round(Lg.x), y: Math.round(Lg.y), r: this.rad(), f: this.focus ? 1 : 0, tl: Math.round((this.dur - this.t) * 10) / 10 }); }
  }
}

export { ArenaCore, AR_STEAL, AR_CATCH };
