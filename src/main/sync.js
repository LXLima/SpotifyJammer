'use strict';
// Keeps one Spotify client on the shared timeline, and turns whatever the person does in
// Spotify itself (pause, seek, pick a song, queue something) into changes for everyone.
const { EventEmitter } = require('events');
const { positionAt, isPaused, applyIntent } = require('./timeline');
const { median } = require('./clock');

const TOLERANCE = 45; // ms off before a playing client is nudged
const FINE = 25; // tighter, for the first corrections after a change
// Each nudge is a tiny blip, so correct quickly after a change and then ever more rarely.
const COOLDOWNS = [900, 900, 1500, 3000, 6000, 15000, 30000];
const USER_SEEK = 1200; // a bigger jump than this is a person seeking, not drift
const NEAR_END = 2500;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

class Sync extends EventEmitter {
  constructor({ player, selfId, hostNow, lead = () => 100 }) {
    super();
    Object.assign(this, { player, selfId, hostNow, lead });
    this.lag = { seek: 60, resume: 40, play: 250 }; // how late each command lands; learned
    this.trim = 0;
    this.active = false;
    this._onState = (s) => this._observe(s);
  }

  start(tl = null) {
    this.active = true;
    this.tl = tl;
    this.known = new Set(this.player.state?.queued || []);
    this.savedQueue = null;
    this._reset();
    this.player.on('state', this._onState);
    this.timer = setInterval(() => this._tick(), 300);
    if (tl) this._run(); else if (this.player.state) this._observe(this.player.state);
  }

  stop() {
    if (!this.active) return;
    this.active = false;
    this.player.off('state', this._onState);
    clearInterval(this.timer);
    clearTimeout(this.holdTimer);
    this._wake();
    if (this.savedQueue) this.player.setQueue(this.savedQueue).catch(() => {});
    this.tl = null;
  }

  _reset() {
    this.samples = []; this.drift = null; this.pending = null; this.retries = 0;
    this.nudges = 0; this.lastSeek = 0; this.calib = null; this.graced = null;
    this.busy = 0; this.landed = 0; this.sent = new Set(); this.adrift = 0;
    this.passed = new Map(); this.aims = []; this.trackCmd = null; clearTimeout(this.trackTimer); this.trackSince = Date.now(); this.queueAttempt = null;
  }

  // Sends a command, but stops waiting for it when the timeline changes: a pause must never
  // queue up behind a seek that Spotify is still chewing on.
  async _do(name, ...args) {
    this.busy++;
    const moves = name === 'next' || name === 'play';
    const mine = moves ? (this.trackCmd = { at: Date.now() }) : null;
    const target = this.pending?.track;
    const seek = name === 'seek' || name === 'play';
    if (seek) {
      this.lastSeek = Date.now();
      this.aims = [...this.aims.slice(-4), { at: Date.now(), to: name === 'play' ? args[1] : args[0] }];
    }
    const { sent: log } = this;
    const effect = ['pause', 'resume', 'next', 'play'].includes(name) ? { ...this.pending } : {};
    log.add(effect);
    const sent = this.player[name](...args).finally(() => {
      this.busy--;
      if (seek || moves) this.landed = Date.now();
      if (mine && this.trackCmd === mine) {
        this.trackCmd = null;
        if (this.active && this.tl && this.tl.track.uri !== target) this._run(); // more skips came in meanwhile
      }
      setTimeout(() => log.delete(effect), 400); // its state event may trail behind
    });
    const changed = new Promise((r) => { this.interrupt = r; });
    sent.catch(() => {});
    await Promise.race([sent, changed]);
  }

  get isDj() { return this.tl?.dj === this.selfId; }
  expected(t = this.hostNow()) { return positionAt(this.tl, t) + (isPaused(this.tl) ? 0 : this.trim); }
  _pos(s, t = Date.now()) { return s.paused ? s.position : s.position + (t - s.ts); }

  _passing(old, tl) {
    if (old && old.track.uri !== tl.track.uri) this.passed.set(old.track.uri, Date.now());
    this.passed.delete(tl.track.uri);
  }

  setTimeline(tl) {
    if (!this.active) return;
    const old = this.tl;
    this.tl = tl;
    this._passing(old, tl);
    if (!old || old.track.uri !== tl.track.uri || old.position !== tl.position || old.at !== tl.at || isPaused(old) !== isPaused(tl)) {
      this.samples = []; this.nudges = 0; this.retries = 0;
      if (!old || old.track.uri !== tl.track.uri) { this.trackSince = Date.now(); this.emit('problem', null); }
    }
    clearTimeout(this.holdTimer);
    this.holdTimer = null;
    this._wake();
    this._run();
  }

  // ---- what the person did ----

  _observe(s) {
    if (!this.active) return;
    const before = this.lastPos;
    this.lastPos = s.track && { uri: s.track.uri, at: this._pos(s) };
    if (!!s.ad !== !!this.ad) { this.ad = !!s.ad; this.emit('ad', this.ad); }
    if (s.ad || !s.track) return;
    if (!this.tl) { this._propose('select', s); return; }
    if (this.pending) {
      const p = this.pending;
      const done = (p.track === undefined || p.track === s.track.uri) && (p.paused === undefined || p.paused === s.paused);
      if (!done) return; // our own command is still landing; _tick handles the timeout
      this.pending = null;
      this._run();
      return;
    }
    // A command that was overtaken by a newer change can still land late. That is our own
    // echo, not the person pressing something, so put things right instead of announcing it.
    const wrongSong = s.track.uri !== this.tl.track.uri;
    const wrongPause = s.paused !== isPaused(this.tl);
    // While our own skips are landing, songs that were already passed can flicker by.
    const skipping = this.trackCmd || Date.now() - this.landed < 1000;
    if (wrongSong && skipping && Date.now() - (this.passed.get(s.track.uri) ?? 0) < 6000) { this._run(); return; }
    if ([...this.sent].some((c) => (wrongPause && c.paused === s.paused) || (wrongSong && c.track === s.track.uri))) { this._run(); return; }
    if (this.running) { this.recheck = true; return; }
    const tl = this.tl;
    const left = tl.track.duration ? tl.track.duration - positionAt(tl, this.hostNow()) : Infinity;

    if (s.track.uri !== tl.track.uri) {
      if (this.holdTimer) return;
      const ended = !isPaused(tl) && left < NEAR_END;
      if (this.isDj) this._propose(ended ? 'advance' : 'select', s);
      else if (ended || tl.waiting.length) {
        // We rolled into the next song by ourselves. The DJ is about to confirm which one.
        this.holdTimer = setTimeout(() => { this.holdTimer = null; this._run(); }, NEAR_END);
        if (tl.waiting.length) this._run();
      } else if (tl.upcoming[0]?.uri === s.track.uri) this._propose('skip', s);
      else this._propose('select', s);
      return;
    }
    if (tl.waiting.length) { if (!s.paused) this._run(); return; }
    if (s.paused !== tl.paused) {
      if (s.paused && left < 400) return; // Spotify briefly reports paused between songs
      this._propose(s.paused ? 'pause' : 'resume', s);
      return;
    }
    const off = this._pos(s) - this.expected();
    const ours = this.busy > 0 || Date.now() - Math.max(this.lastSeek, this.landed) < 1000;
    // Falling behind is only a person seeking if the song really went backwards. When it
    // merely stopped advancing, Spotify is loading.
    const stalled = !s.paused && off < 0 && (s.buffering || !before || before.uri !== s.track.uri || this._pos(s) > before.at - 1500);
    // Our own late seek lands where we aimed it. Anywhere else, it was the person.
    const here = this._pos(s);
    const aimed = ours && this.aims.some((a) => here > a.to - 300 && here < a.to + (Date.now() - a.at) + 500);
    if (!aimed && !stalled && Math.abs(off) > (s.paused ? 60 : USER_SEEK) && left > 400) { this._propose('seek', s); return; }
    if (this.isDj) {
      // Our song stalled while loading: tell the others straight away.
      if (!ours && !s.paused && !s.buffering && Math.abs(off) > TOLERANCE && left > 3000) { this._propose('seek', s); return; }
      if (signature(s.upcoming) !== signature(tl.upcoming)) this._propose('queue', s);
    } else this._followQueue(s);
  }

  _propose(kind, s, over = {}) {
    const intent = {
      kind, track: s.track, upcoming: s.upcoming.slice(0, 30), paused: s.paused,
      position: Math.max(0, s.position - (s.paused ? 0 : this.trim)), at: this.hostNow() - (Date.now() - s.ts),
      base: this.tl?.track.uri || '', ...over,
    };
    // Spotify announces a new song before its queue has moved on; do not list it as next.
    const planned = this.tl?.upcoming;
    if (s.track.uri !== this.tl?.track.uri && intent.upcoming[0]?.uri === s.track.uri && planned?.[0]?.uri === s.track.uri) intent.upcoming = planned.slice(1);
    const next = applyIntent(this.tl, intent, this.selfId);
    if (!next) return;
    this._passing(this.tl, next);
    this.tl = next; // assume it will be accepted, so our own client never waits for the network
    this.samples = [];
    this.emit('intent', intent);
  }

  // ---- buttons in our own window ----

  pause() { this._command('pause', { paused: true, position: positionAt(this.tl, this.hostNow()), at: this.hostNow() }); }
  resume() { this._command('resume', { paused: false, position: this.tl.position, at: this.hostNow() + this.lead() }); }
  seek(position) { this._command('seek', { position: clamp(position, 0, this.tl.track.duration || Infinity), at: this.hostNow() }); }
  next() {
    if (!this.tl.upcoming[0]) return this.player.next();
    this._command('skip', { track: this.tl.upcoming[0], paused: false, position: 0, at: this.hostNow() });
  }
  // The person asked for the previous song, so an earlier one is not a leftover echo.
  previous() { this.passed.clear(); return this.player.previous(); }
  _command(kind, over) {
    const { track, upcoming, paused } = this.tl;
    this._propose(kind, { track, upcoming, paused, position: 0, ts: Date.now() }, over);
    this._wake();
    this._run();
  }

  // ---- making our Spotify match ----

  _run() {
    if (this.running) { this.again = true; return; }
    this.running = true;
    (async () => {
      try {
        do { this.again = false; if (this.active && this.tl) await this._apply(); } while (this.again && this.active);
        this.failed = 0;
      } catch (e) {
        if (++this.failed > 2 || !this.active) this.emit('problem', `Spotify refused a command: ${e.message}`);
      } finally {
        this.running = false;
        if (this.recheck) { this.recheck = false; if (this.player.state) this._observe(this.player.state); }
      }
    })();
  }

  _expect(p) { this.pending = { ...p, until: Date.now() + 2500 }; }

  async _apply() {
    const { player, tl } = this;
    const s = player.state;
    if (!s || s.ad) return;
    const paused = isPaused(tl);

    if (s.track?.uri !== tl.track.uri) {
      if (tl.waiting.length) { if (s.track && !s.paused) { this._expect({ paused: true }); await this._do('pause'); } return; }
      if (this.pending?.track === tl.track.uri) { // already on its way
        if (paused && this.pending.paused !== true) { this._expect({ track: tl.track.uri, paused: true }); await this._do('pause'); }
        return;
      }
      if (this.trackCmd) { // one song change at a time, then straight to wherever we should be by then
        const left = 700 - (Date.now() - this.trackCmd.at);
        if (left > 0) { clearTimeout(this.trackTimer); this.trackTimer = setTimeout(() => this.active && this._run(), left); return; }
      }
      const ownNext = s.upcoming?.[0]?.uri === tl.track.uri;
      const ahead = s.upcoming?.some((t) => t.uri === tl.track.uri);
      const left = s.track ? s.track.duration - this._pos(s) : 0;
      if (tl.kind === 'advance' && ownNext && !s.paused && left < 1500 && this.graced !== tl.track.uri) {
        this.graced = tl.track.uri; // about to get there without a cut: let the song finish
        await this._sleep(left + 200);
        this.again = true;
        return;
      }
      if (ahead && !paused && positionAt(tl, this.hostNow()) < 1500) {
        this._expect({ track: tl.track.uri });
        await this._do('next', tl.track.uri);
      } else {
        if (!this.isDj) this._saveQueue(s);
        this._expect({ track: tl.track.uri, paused });
        await this._do('play', [tl.track, ...tl.upcoming], Math.round(this.expected() + (paused ? 0 : this.lag.play)), paused);
        this.calib = paused ? null : { kind: 'play', at: Date.now() };
      }
      this.lastSeek = Date.now();
      return;
    }

    if (paused) {
      if (!s.paused) { this._expect({ paused: true }); await this._do('pause'); }
      const now = player.state;
      if (Math.abs(this._pos(now) - tl.position) > 25 && this.tl === tl) await this._do('seek', tl.position);
      return;
    }

    if (s.paused) {
      let wait = tl.at - this.hostNow() - this.lag.resume;
      if (wait > 0) {
        if (Math.abs(s.position - tl.position) > 25) await this._do('seek', tl.position + this.trim);
        wait = tl.at - this.hostNow() - this.lag.resume;
        if (wait > 0) await this._sleep(wait);
      } else {
        await this._do('seek', this.expected() + this.lag.resume);
      }
      if (this.tl !== tl) { this.again = true; return; }
      this._expect({ paused: false });
      this.calib = { kind: 'resume', at: Date.now() };
      await this._do('resume');
      return;
    }

    if (Math.abs(this._pos(s) - this.expected()) > TOLERANCE && Date.now() - this.lastSeek > 300) await this._nudge();
    if (!this.isDj && this.tl === tl) this._followQueue(player.state);
  }

  async _nudge() {
    this.calib = { kind: 'seek', at: Date.now() };
    this.samples = [];
    await this._do('seek', this.expected() + this.lag.seek);
  }

  async _tick() {
    if (!this.active || !this.tl) return;
    if (this.pending && Date.now() > this.pending.until + (this.busy ? 8000 : 0)) {
      this.pending = null;
      if (++this.retries > 3) this.emit('problem', 'This song will not play on your Spotify. It may not be available for your account.');
      else this._run();
      return;
    }
    this._queueIfQuiet();
    if (this.pending || this.running || this.busy || this.sampling || this.ad) return;
    this.sampling = true;
    const tl = this.tl;
    let s = null;
    try { s = await this.player.sample(); } catch { /* the bridge reports disconnects itself */ } finally { this.sampling = false; }
    if (!s || this.tl !== tl || !this.active || this.pending) return;
    if (s.track?.uri !== tl.track.uri || s.paused !== isPaused(tl)) {
      if (!this.holdTimer && !this.running && ++this.adrift >= 4) { this.adrift = 0; this._run(); }
      return;
    }
    this.adrift = 0;
    this.lastPos = { uri: s.track.uri, at: this._pos(s) };
    const off = this._pos(s) - this.expected();
    this.drift = Math.round(off);
    this.emit('drift', this.drift);
    if (s.paused || s.buffering) return;
    if (Date.now() < Math.max(this.lastSeek, this.landed) + 400) return; // still settling
    this.samples.push(off);
    if (this.samples.length < 2) return;
    if (this.samples.length > 3) this.samples.shift();
    const mid = median(this.samples);
    if (this.calib) {
      const { kind } = this.calib;
      // A loading stall says nothing about how late commands normally land, so ignore big
      // misses and move in small steps.
      if (Math.abs(mid) < 250) this.lag[kind] = clamp(this.lag[kind] - clamp(mid * 0.7, -80, 80), 0, 500);
      this.calib = null;
    }
    const left = tl.track.duration ? tl.track.duration - this._pos(s) : Infinity;
    if (Math.abs(mid) <= (this.nudges < 2 ? FINE : TOLERANCE) || left < 3000) return;
    if (Date.now() - this.lastSeek < COOLDOWNS[Math.min(this.nudges, COOLDOWNS.length - 1)]) return;
    if (this.isDj) {
      // The DJ's playback is what everyone follows, so move the timeline, not the music.
      this.lastSeek = Date.now();
      this._propose('seek', s);
      return;
    }
    this.nudges++;
    try { await this._nudge(); } catch { /* retried on a later tick */ }
  }

  // ---- queue ----

  _saveQueue(s) { if (!this.savedQueue) this.savedQueue = [...(s.queued || [])]; }

  _followQueue(s) {
    const planned = new Set(this.tl.upcoming.map((t) => t.uri));
    const added = s.queued.filter((u) => !this.known.has(u) && !planned.has(u));
    if (added.length) {
      added.forEach((u) => this.known.add(u));
      this.emit('enqueue', added);
      return;
    }
  }

  // Rewriting the queue is slow for Spotify and only matters once the song ends, so it
  // waits until the song has been running smoothly for a while.
  _queueIfQuiet() {
    const s = this.player.state;
    if (!s?.track || this.isDj || this.pending || this.running || this.busy || s.buffering || s.ad || s.track.uri !== this.tl.track.uri) return;
    if (Date.now() - Math.max(this.trackSince, this.landed) < 3000) return;
    // Spotify adds its own suggestions after a list ends, so only compare what we asked for.
    const next = this.tl.upcoming.slice(0, 5);
    const want = next.map((t) => t.uri).join();
    if (!want || want === s.upcoming.slice(0, next.length).map((t) => t.uri).join()) return;
    const attempt = `${this.tl.track.uri}|${want}`;
    if (this.queueAttempt === attempt) return;
    this.queueAttempt = attempt;
    this._saveQueue(s);
    const uris = this.tl.upcoming.slice(0, 20).map((t) => t.uri);
    uris.forEach((u) => this.known.add(u));
    this._do('setQueue', uris).catch(() => {});
  }

  _sleep(ms) { return new Promise((r) => { const t = setTimeout(r, ms); this.wakeUp = () => { clearTimeout(t); r(); }; }); }
  _wake() { this.wakeUp?.(); this.wakeUp = null; this.interrupt?.(); this.interrupt = null; }
}

const signature = (list) => list.slice(0, 30).map((t) => t.uri).join();

module.exports = { Sync };
