// Invisible bot check, client side. Nothing is shown and nothing needs to be clicked.
// It (1) quietly solves a small proof-of-work puzzle the server sends, and (2) sends anonymous
// "is this a real browser with real input" signals every ~20s. See guard.js for what the server does with them.
(function () {
  'use strict';

  // ---------- tiny SHA-256 (works on plain http too, where crypto.subtle is unavailable) ----------
  const K = new Int32Array(64), H0 = new Int32Array(8);
  for (let c = 2, n = 0; n < 64; c++) {
    let prime = true;
    for (let d = 2; d * d <= c; d++) if (c % d === 0) { prime = false; break; }
    if (!prime) continue;
    if (n < 8) H0[n] = (Math.pow(c, 1 / 2) * 4294967296) | 0;
    K[n++] = (Math.pow(c, 1 / 3) * 4294967296) | 0;
  }
  const ror = (x, n) => (x >>> n) | (x << (32 - n));
  const X = new Int32Array(64);
  function hash0(str) {          // first 32 bits of sha256(ascii string), as an unsigned number
    const l = str.length, total = ((l + 8) >> 6) + 1, w = new Int32Array(total * 16);
    for (let i = 0; i < l; i++) w[i >> 2] |= str.charCodeAt(i) << (24 - (i & 3) * 8);
    w[l >> 2] |= 0x80 << (24 - (l & 3) * 8);
    w[total * 16 - 1] = l * 8;
    const h = H0.slice();
    for (let blk = 0; blk < total; blk++) {
      for (let i = 0; i < 16; i++) X[i] = w[blk * 16 + i];
      for (let i = 16; i < 64; i++) {
        const a = X[i - 15], c = X[i - 2];
        X[i] = (X[i - 16] + (ror(a, 7) ^ ror(a, 18) ^ (a >>> 3)) + X[i - 7] + (ror(c, 17) ^ ror(c, 19) ^ (c >>> 10))) | 0;
      }
      let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
      for (let i = 0; i < 64; i++) {
        const t1 = (hh + (ror(e, 6) ^ ror(e, 11) ^ ror(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + X[i]) | 0;
        const t2 = ((ror(a, 2) ^ ror(a, 13) ^ ror(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
        hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
      h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + hh) | 0;
    }
    return h[0] >>> 0;
  }

  // yields to the browser without the heavy throttling that background-tab timers get
  const yieldNow = () => new Promise((resolve) => {
    if (typeof MessageChannel === 'undefined') return setTimeout(resolve, 0);
    const mc = new MessageChannel(); mc.port1.onmessage = () => resolve(); mc.port2.postMessage(0);
  });
  async function solve(nonce, bits) {
    for (let k = 0; ; ) {
      for (let j = 0; j < 3000; j++, k++) if ((hash0(nonce + ':' + k) >>> (32 - bits)) === 0) return k;
      await yieldNow();
    }
  }

  function attach(socket) {
    let solved = null, everInput = false, totalIn = 0;
    const fresh = () => ({ i: 0, u: 0, m: 0, ln: 0, gaps: [], lk: 0, p0: null, p1: null });
    let w = fresh();

    const flags = () => {
      const n = navigator; let f = 0;
      if (n.webdriver) f |= 1;
      if (/HeadlessChrome|PhantomJS|Puppeteer|Playwright|Selenium/i.test(n.userAgent || '')) f |= 2;
      if (!n.languages || !n.languages.length) f |= 4;
      if (!window.outerWidth && !window.outerHeight) f |= 8;
      return f;
    };

    function beat() {
      if (!socket.connected) return;
      const g = w.gaps; let kc = g.length, kv = 100;
      if (kc >= 15) {
        const mean = g.reduce((a, x) => a + x, 0) / kc;
        const sd = Math.sqrt(g.reduce((a, x) => a + (x - mean) * (x - mean), 0) / kc);
        kv = Math.round((sd / (mean || 1)) * 100);
      }
      const l = w.m >= 40 ? Math.round((100 * w.ln) / w.m) : 0;
      socket.emit('sentinel:beat', { f: flags(), i: w.i, u: w.u, m: w.m, l, kc, kv, t: Math.min(totalIn, 1e6), k: solved === null ? undefined : solved });
      w = fresh();
    }

    // real input: taps, clicks, keys, scrolling, typing. Events made by scripts have isTrusted === false.
    const opt = { capture: true, passive: true };
    const human = (e) => {
      if (!e.isTrusted) { w.u++; return; }
      w.i++; totalIn++;
      if (!everInput) { everInput = true; beat(); }   // tell the server right away so the first action isn't refused
    };
    ['pointerdown', 'keydown', 'touchstart', 'wheel', 'input'].forEach((ev) => addEventListener(ev, human, opt));
    addEventListener('keydown', (e) => {
      if (!e.isTrusted || e.repeat) return;
      const t = performance.now();
      if (w.lk && t - w.lk < 2000) { w.gaps.push(Math.round(t - w.lk)); if (w.gaps.length > 80) w.gaps.shift(); }
      w.lk = t;
    }, opt);
    addEventListener('mousemove', (e) => {
      if (!e.isTrusted) { w.u++; return; }
      const p = [e.clientX, e.clientY];
      if (w.p0 && w.p1) {
        const ax = w.p1[0] - w.p0[0], ay = w.p1[1] - w.p0[1], bx = p[0] - w.p1[0], by = p[1] - w.p1[1];
        const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
        if (la > 0 && lb > 0) { w.m++; if (Math.abs(ax * by - ay * bx) / (la * lb) < 0.02 && ax * bx + ay * by > 0) w.ln++; }
      }
      w.p0 = w.p1; w.p1 = p;
    }, opt);

    socket.on('sentinel:challenge', async (c) => {
      solved = null;
      if (!c || !c.n || !(c.bits > 0)) return;
      solved = await solve(String(c.n), Math.min(28, c.bits | 0));
      beat();
    });
    socket.on('connect', () => { if (totalIn) beat(); });
    socket.on('sentinel:kick', () => { try { socket.disconnect(); } catch (e) {} });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) beat(); });
    setInterval(beat, 20000);
  }

  window.Sentinel = { attach, _t: { hash0, solve } };
})();
