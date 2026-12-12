'use strict';
// Invisible bot protection for Common Room (replaces the old "one person per IP" rule).
//
// Nobody is asked to click, tick or solve anything. Instead, while you use the site:
//   1. Every connection gets a small proof-of-work puzzle the browser solves silently in the background.
//      Cheap for one real browser, expensive for someone running hundreds of bots.
//   2. The browser sends a tiny "heartbeat" every ~20s with anonymous signals: is it an automated browser,
//      are the mouse/keyboard events real (isTrusted), is mouse movement or typing robotically perfect.
//   3. The server scores those signals. Score too high -> the connection is kicked and that browser is
//      blocked for a few minutes. Real people are never kicked just for being idle.
//   4. Actions that write something (chat, DMs, games, registering...) need at least one real human input
//      (tap / key / click) from that browser first.
//   5. Plain flood protection per socket and per IP. The IP limits are generous on purpose, because many
//      real people can share one IP (schools, offices, mobile carriers).
//
// Honest limit: a bot driving a real, well-disguised browser can still pass behaviour checks. These layers
// stop the cheap, mass-produced bots, and the existing mute/ban/report tools handle the rest.
//
// Tuning via environment variables (all optional):
//   SENTINEL=0                  turn the behaviour/proof checks off (IP flood limits stay)
//   POW_BITS=16                 puzzle difficulty (0 = off, ~16 is under a second on a phone; max 28)
//   SENTINEL_GRACE_MS=60000     how long a new connection has to solve the puzzle
//   SENTINEL_BLOCK_MS=600000    how long a kicked browser is blocked
//   MAX_SOCKETS_PER_IP=50       simultaneous connections allowed from one IP
//   CONNECTS_PER_MIN_PER_IP=120 new connections per minute from one IP
const crypto = require('crypto');

const num = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' && Number.isFinite(Number(process.env[k])) ? Number(process.env[k]) : d);
const CFG = {
  ENABLED: num('SENTINEL', 1) !== 0,
  POW_BITS: Math.max(0, Math.min(28, Math.floor(num('POW_BITS', 16)))),
  GRACE_MS: num('SENTINEL_GRACE_MS', 60000),
  STALE_MS: num('SENTINEL_STALE_MS', 180000),
  BLOCK_MS: num('SENTINEL_BLOCK_MS', 10 * 60000),
  MAX_PER_IP: num('MAX_SOCKETS_PER_IP', 50),
  CONNECTS_PER_MIN: num('CONNECTS_PER_MIN_PER_IP', 120),
  FLOOD_PKTS_5S: num('FLOOD_PKTS_PER_5S', 400),
  KICK_SCORE: 100,
};

// Events that change things. They are refused until the browser has reported a real human input.
const WRITE = /^(account:(register|recover)|chat:send|dm:send|server:(create|join)|game:(create|join|move)|report:send|ws:create|task:add|channel:add|invite:create)$/;

// true if sha256(nonce + ':' + k) starts with `bits` zero bits
function powOk(nonce, k, bits) {
  if (!bits) return true;
  if (typeof k !== 'number' || !Number.isInteger(k) || k < 0 || k > 4e9) return false;
  const h = crypto.createHash('sha256').update(nonce + ':' + k).digest();
  return (h.readUInt32BE(0) >>> (32 - bits)) === 0;
}
const clampInt = (x, max) => Math.max(0, Math.min(max, Math.floor(Number(x) || 0)));

function create({ log = () => {} } = {}) {
  const perIp = new Map(), recent = new Map(), blocked = new Map();
  setInterval(() => {
    const t = Date.now();
    for (const [k, until] of blocked) if (until < t) blocked.delete(k);
    for (const [k, a] of recent) if (!a.length || t - a[a.length - 1] > 60000) recent.delete(k);
  }, 60000).unref();

  // Called while the connection is being accepted. Returns an error code, or null if fine.
  function gate(ip, th) {
    const t = Date.now();
    if ((blocked.get(th) || 0) > t) return 'bot-blocked';
    if ((perIp.get(ip) || 0) >= CFG.MAX_PER_IP) return 'too-many';
    const a = (recent.get(ip) || []).filter((x) => t - x < 60000);
    if (a.length >= CFG.CONNECTS_PER_MIN) { recent.set(ip, a); return 'too-fast'; }
    a.push(t); recent.set(ip, a);
    return null;
  }

  // Called once per accepted socket.
  function attach(s) {
    const ip = s.data.ip;
    perIp.set(ip, (perIp.get(ip) || 0) + 1);
    let timer = null;
    s.on('disconnect', () => {
      clearTimeout(timer);
      const n = (perIp.get(ip) || 1) - 1;
      if (n <= 0) perIp.delete(ip); else perIp.set(ip, n);
    });
    if (!CFG.ENABLED) return;

    const t0 = Date.now();
    const b = {
      nonce: crypto.randomBytes(12).toString('hex'), solved: CFG.POW_BITS === 0,
      score: 0, beats: 0, lastBeatAt: t0, human: false, strikes: 0, softDone: false,
      winStart: t0, n: 0, beatTimes: [], kicked: false,
    };

    function kick(why) {
      if (b.kicked) return;
      b.kicked = true;
      blocked.set(s.data.th, Date.now() + CFG.BLOCK_MS);
      log(`kick why=${why} score=${b.score} ip=${ip}`);
      try { s.emit('sentinel:kick', { why }); } catch (e) {}
      setTimeout(() => s.disconnect(true), 150);
    }

    if (CFG.POW_BITS > 0) {
      s.emit('sentinel:challenge', { n: b.nonce, bits: CFG.POW_BITS });
      timer = setTimeout(() => { if (!b.solved) kick('no-proof'); }, CFG.GRACE_MS);
    }

    // Looks at every incoming packet before the normal handlers do.
    s.use((packet, next) => {
      if (b.kicked) return;
      const t = Date.now();
      if (t - b.winStart > 5000) { b.winStart = t; b.n = 0; }
      if (++b.n > CFG.FLOOD_PKTS_5S) return kick('flood');
      const ev = String(packet[0]), last = packet[packet.length - 1];
      if (WRITE.test(ev)) {
        let err = null;
        if (!b.human) { err = 'Tap or type somewhere on the page first.'; if (++b.strikes >= 4) return kick('no-human'); }
        else if (t - b.lastBeatAt > CFG.STALE_MS) err = 'Checking your browser... try again in a moment.';
        if (err) { if (typeof last === 'function') { try { last({ error: err }); } catch (e) {} } return; }
      }
      next();
    });

    s.on('sentinel:beat', (p) => {
      if (b.kicked || !p || typeof p !== 'object') return;
      const t = Date.now();
      b.beatTimes = b.beatTimes.filter((x) => t - x < 10000); b.beatTimes.push(t);
      if (b.beatTimes.length > 8) return kick('beat-spam');

      if (!b.solved && powOk(b.nonce, p.k, CFG.POW_BITS)) b.solved = true;
      b.lastBeatAt = t; b.beats++;

      const f = clampInt(p.f, 255), i = clampInt(p.i, 1e6), u = clampInt(p.u, 1e6), m = clampInt(p.m, 1e6);
      const l = clampInt(p.l, 100), kc = clampInt(p.kc, 1e6), kv = clampInt(p.kv, 1e5), tot = clampInt(p.t, 1e9);
      if (i > 0 || tot > 0) b.human = true;

      if (f & 3) return kick('automation');      // navigator.webdriver, or a headless/automation user agent
      let hits = 0;
      if (!b.softDone) { b.softDone = true; if (f & 4) hits += 1.4; if (f & 8) hits += 1.4; }   // odd-browser hints, only weighed once
      if (u > 0 && i === 0) hits++;                // synthetic (script-made) events and nothing real
      if (m >= 40 && l >= 97) hits++;              // mouse moves in perfectly straight lines
      if (kc >= 15 && kv <= 4) hits++;             // keystrokes at perfectly even intervals
      if (hits) b.score += Math.round(hits * 30); else b.score = Math.max(0, b.score - 10);
      if (b.score >= CFG.KICK_SCORE) kick('behavior');
    });
  }

  return { gate, attach, cfg: CFG, _powOk: powOk };
}

module.exports = { create, powOk, CFG };
