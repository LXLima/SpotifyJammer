'use strict';
// Keeps one Spotify client on the shared timeline, and turns whatever the person does in
// Spotify itself (pause, seek, pick a song, queue something) into changes for everyone.
const { EventEmitter } = require('events');
const { positionAt, isPaused, applyIntent, applyEdit, indexOf } = require('./timeline');
const { TRACK, is } = require('./wire');
const { median } = require('./clock');

const TOLERANCE = 45; // ms off before a playing client is nudged
const FINE = 25; // tighter, for the first corrections after a change
// Each nudge is a tiny blip, so correct quickly after a change and then ever more rarely.
const COOLDOWNS = [900, 900, 1500, 3000, 6000, 15000, 30000];
const USER_SEEK = 1200; // a bigger jump than this is a person seeking, not drift
const NEAR_END = 2500;
const LAST = 400; // a seek this close to the end would land in the next song
const MIRROR = 20; // how many songs a follower takes over from the DJ's queue
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

class Sync extends EventEmitter {
  constructor({ player, selfId, hostNow, lead = () => 100 }) {
    super();
    Object.assign(this, { player, selfId, hostNow, lead });
    this.lag = { seek: 60, resume: 40, play: 250 }; // how late each command lands; learned
    this.trim = 0;
    this.active = false;
    this.busy = 0; // commands under way; they outlive a session, so never reset
    this._onState = (s) => this._observe(s);
  }

  start(tl = null) {
    this.active = true;
    this.tl = tl;
    this._reset();
    const session = this.session = {};
    // The queue we gave back when the last session ended must be in place first, or it would
    // look like the person queueing those songs now.
    if (this.rewrite) this.rewrite.then(() => this.session === session && this._begin()); else this._begin();
  }

  _begin() {
    const s = this.player.state;
    this.listening = true;
    this.voice = !!s?.voice;
    this._recount();
    if (this.tl && !this.isDj) this._saveQueue(s);
    this.player.on('state', this._onState);
    this.timer = setInterval(() => this._tick(), 300);
    // Whatever Spotify does once it opens, or after its advert, is not the person choosing.
    if (this.tl && (!s?.track || s.ad)) this.away = {};
    if (s && (!this.tl || s.ad)) this._observe(s);
    if (this.tl) this._run();
  }

  // With keep, the session is only interrupted and our own queue stays put away.
  stop({ keep = false } = {}) {
    const was = this.active && this.listening;
    if (was) {
      this.player.off('state', this._onState);
      clearInterval(this.timer);
      clearTimeout(this.holdTimer);
      this.holdTimer = null;
      this._wake();
    }
    if (!keep && this.savedQueue) {
      // Someone who picked the music themselves keeps their queue, with the old songs added.
      const now = was && this.isDj && this.chose ? this._ours(this.player.state).filter((t) => t.queued).map((t) => t.uri) : [];
      const own = [...now, ...this.savedQueue];
      this.savedQueue = null;
      if (this.rewrite || own.join() !== (this.player.state?.queued || []).join()) this._do('setQueue', own, false).catch(() => {});
    }
    this.active = this.listening = false;
    this.session = null;
    this.tl = null;
  }

  _reset() {
    this.samples = []; this.drift = null; this.pending = null; this.retries = 0; this.lastPos = null;
    this.nudges = 0; this.lastSeek = 0; this.calib = null; this.graced = null;
    this.landed = 0; this.sent = new Set(); this.adrift = 0; this.ad = false; this.arrived = true;
    this.passed = new Map(); this.aims = []; this.trackCmd = null; clearTimeout(this.trackTimer); this.trackSince = Date.now();
    this.called = false; // a DJ is about to play its first song
    this.away = null; this.givenUp = null; this.nextUp = []; this.speedAt = 0; this.fast = 0;
    this.before = []; // the songs we had, for Previous
    this.rewind = null; // the turn that our Spotify can go back to by itself, and from which song
    // The same song can come twice in a row, so songs are counted: turn is how often the
    // timeline moved on, plays how often our player did, settled which play went with which turn.
    this.turn = 0; this.plays = 0; this.settled = {}; this.rolled = null; this.backAt = 0; this.cause = null;
    // owed: we lead, but our own queue is not what the timeline promises yet.
    // purge: we picked a song while following; how often each song in our queue may stay.
    this.owed = false; this.purge = null; this.chose = false; this.told = null; this.attempt = null; this.queueHold = 0; this.low = new Map(); this.seen = new Map();
  }

  // Sends a command, but stops waiting for it when the timeline changes: a pause must never
  // queue up behind a seek that Spotify is still chewing on.
  async _do(name, ...args) {
    this.busy++;
    const { session, sent: log } = this;
    const moves = ['next', 'play', 'previous'].includes(name);
    if (moves) this.arrived = false;
    const mine = moves ? (this.trackCmd = { at: Date.now() }) : null;
    const target = this.pending?.track;
    const seek = name === 'seek' || name === 'play';
    if (seek) this.lastSeek = Date.now();
    if (seek || moves) this.aims = [...this.aims.slice(-4), { at: Date.now(), to: name === 'play' ? args[1] : name === 'seek' ? args[0] : 0 }];
    const effect = ['pause', 'resume', 'next', 'play', 'previous'].includes(name) ? { ...this.pending } : {};
    log.add(effect);
    const sent = this.player[name](...args).finally(() => {
      this.busy--;
      setTimeout(() => log.delete(effect), 400); // its state event may trail behind
      if (this.session !== session) return;
      if (name === 'setQueue') { this.queueHold = Date.now() + 1500; this._recount(args[0]); }
      if (seek || moves) this.landed = Date.now();
      if (mine && this.trackCmd === mine) {
        this.trackCmd = null;
        if (this.active && this.tl && this.tl.track.uri !== target) this._run(); // more skips came in meanwhile
      }
    });
    const changed = new Promise((r) => { this.interrupt = r; });
    const done = sent.catch(() => {}).then(() => { if (this.rewrite === done) this.rewrite = null; });
    if (name === 'setQueue') this.rewrite = done;
    await Promise.race([sent, changed]);
  }

  get isDj() { return this.tl?.dj === this.selfId; }
  expected(t = this.hostNow()) { return positionAt(this.tl, t) + (isPaused(this.tl) ? 0 : this.trim); }
  _pos(s, t = Date.now()) { return s.paused ? s.position : s.position + (t - s.ts) * (s.speed || 1); }
  // The song on the timeline has as good as finished. Going back to it would only replay its
  // last moment and skip on again; the DJ is about to say what comes next.
  _over() { const { duration } = this.tl.track; return !isPaused(this.tl) && !!duration && positionAt(this.tl, this.hostNow()) > duration - LAST; }

  // Did the timeline move on to another song, or to the next copy of the same one?
  _moved(old, tl) {
    if (!old || old.track.uri !== tl.track.uri) return true;
    if (old.turn && tl.turn) return old.turn !== tl.turn;
    return tl.kind === 'skip' && tl.by !== this.selfId && tl.rev !== old.rev; // the host is on 0.2.0
  }

  _newTurn(old, tl) {
    if (old && old.track.uri !== tl.track.uri) {
      this.passed.set(old.track.uri, Date.now());
      if (this.before.at(-1)?.uri === tl.track.uri) this.before.pop(); else this.before = [...this.before.slice(-29), old.track];
    }
    this.passed.delete(tl.track.uri);
    this.turn++;
    this.cause = tl.kind;
    this.trackSince = Date.now();
    this.givenUp = null;
  }

  setTimeline(tl) {
    if (!this.active) return;
    const old = this.tl;
    const moved = this._moved(old, tl);
    const same = !moved && old.position === tl.position && old.at === tl.at && isPaused(old) === isPaused(tl);
    this.tl = tl;
    if (!old && !this.isDj) this._saveQueue(this.player.state); // the first song is somebody else's
    if (old && old.dj !== tl.dj) {
      this.purge = null;
      this.chose = false;
      this.owed = tl.dj === this.selfId; // handed to us: play on from their queue, not from ours
      if (old.dj === this.selfId) { this._recount(); this._saveQueue(this.player.state); }
    }
    if (same && tl.kind === 'queue' && signature(old.upcoming, true) !== signature(tl.upcoming, true)) { // an edit does not touch the music
      if (this.running) this.again = true;
      return;
    }
    if (moved) { this._newTurn(old, tl); this.called = false; this.emit('problem', null); }
    if (!same) { this.samples = []; this.nudges = 0; this.retries = 0; }
    this.rolled = null;
    clearTimeout(this.holdTimer);
    this.holdTimer = null;
    this._wake();
    this._run();
  }

  // ---- what the person did ----

  _observe(s) {
    if (!this.active) return;
    const before = this.lastPos;
    const here = this._pos(s);
    this.lastPos = s.track && { uri: s.track.uri, at: here };
    if (this.tl) this._count(s, before, here);
    if (this.ad && !s.ad && this.tl && this.isDj && is(TRACK, s.track?.uri) && this._afterAd(s, here)) this._propose('advance', s);
    if (!!s.ad !== !!this.ad) { this.ad = !!s.ad; this.emit('ad', this.ad); }
    // While we follow, our Spotify only begins to talk because the person here turned their DJ on.
    if (s.voice && !this.voice && this.tl && !this.isDj) this.called = true;
    this.voice = !!s.voice;
    if (s.closed) { this.away = {}; this.pending = null; this.retries = 0; this.emit('closed'); }
    if (s.ad || !s.track) return;
    this._forget(s);
    if (this.tl && this.away && !this._back(s, here)) return;
    const { nextUp } = this; // what our own queue said would follow
    if (s.track.uri === this.tl?.track.uri) { if (!this.trackCmd) this.arrived = true; this.nextUp = s.upcoming.slice(0, 5).map((t) => t.uri); }
    if (!is(TRACK, s.track.uri)) {
      this.emit('problem', 'Only songs from Spotify itself can be shared, not files from your PC.');
      if (this.tl && this._over()) this.player.next().catch(() => {}); else if (this.tl) this._run();
      return;
    }
    if (!this.tl) { this._propose('select', s); return; }
    if (this.called) { this.called = false; if (!this.isDj) { this.pending = null; this._choose(s); return; } }
    if (this.pending) {
      if (!this._done(s)) { // our own command is still landing; _tick handles the timeout
        const { rewind } = this;
        if (rewind?.sent && rewind.turn === this.turn && ![rewind.from, this.tl.track.uri].includes(s.track.uri)) { this.pending = null; this._run(); } // Spotify remembers another way back
        return;
      }
      this.pending = null;
      this._run();
      return;
    }
    // A command that was overtaken by a newer change can still land late. That is our own
    // echo, not the person pressing something, so put things right instead of announcing it.
    const wrongSong = s.track.uri !== this.tl.track.uri;
    const wrongPause = s.paused !== isPaused(this.tl);
    if (wrongSong && this.givenUp && (s.paused || Date.now() - this.givenUp < 3000)) { this._run(); return; }
    // While our own skips are landing, songs that were already passed can flicker by.
    const skipping = this.trackCmd || Date.now() - this.landed < 1000;
    if (wrongSong && skipping && !this.arrived && Date.now() - (this.passed.get(s.track.uri) ?? 0) < 6000) { this._run(); return; }
    if ([...this.sent].some((c) => (wrongPause && c.paused === s.paused) || (wrongSong && c.track === s.track.uri))) { this._run(); return; }
    if (this.running) { this.recheck = true; return; }
    const tl = this.tl;
    const left = tl.track.duration ? tl.track.duration - positionAt(tl, this.hostNow()) : Infinity;

    if (wrongSong) {
      if (this.holdTimer) return;
      // At the very end Spotify may also have passed over a song it cannot play.
      const ended = !isPaused(tl) && left < NEAR_END && (this.isDj || nextUp[0] === s.track.uri || (left < 600 && (!nextUp.length || nextUp.includes(s.track.uri))));
      if (this.isDj) this._propose(ended ? 'advance' : 'select', s);
      else if (ended || tl.waiting.length) {
        // We rolled into the next song by ourselves. The DJ is about to confirm which one.
        this._hold();
        if (tl.waiting.length) this._run();
      } else if (tl.upcoming[0]?.uri === s.track.uri) this._propose('skip', { ...s, track: tl.upcoming[0] });
      else this._choose(s);
      return;
    }
    if (this.rolled === this.turn) { // the song ended and starts once more
      if (s.paused) return; // Spotify briefly reports paused between songs
      if (this.isDj) this._propose('advance', s); else if (!this.holdTimer) this._hold();
      return;
    }
    if (tl.waiting.length) { if (!s.paused) this._run(); return; }
    if (s.paused !== tl.paused) {
      if (s.paused && left < LAST) return; // Spotify briefly reports paused between songs
      this._propose(s.paused ? 'pause' : 'resume', s);
      return;
    }
    const off = here - this.expected();
    const ours = this._recent();
    // Next pressed in Spotify while the same song comes again: it starts over and one is gone.
    if (Date.now() - this.backAt < 1000 && tl.upcoming[0]?.uri === s.track.uri && !starts(s.upcoming, tl.upcoming.slice(0, 6)) && starts(s.upcoming, tl.upcoming.slice(1, 6))) {
      this._propose('skip', { ...s, track: tl.upcoming[0] });
      return;
    }
    // Falling behind is only a person seeking if the song really went backwards. When it
    // merely stopped advancing, Spotify is loading.
    const stalled = !s.paused && off < 0 && (s.buffering || !before || before.uri !== s.track.uri || here > before.at - 1500);
    if (!this._aimed(here) && !stalled && Math.abs(off) > (s.paused ? 60 : USER_SEEK) && left > LAST) { this._propose('seek', s); return; }
    if (this.isDj) {
      // Our song stalled while loading: tell the others straight away.
      if (!ours && !s.paused && !s.buffering && Math.abs(off) > TOLERANCE && left > 3000) { this._propose('seek', s); return; }
      // Right after our own change the queue may still list the song that just started.
      if (Date.now() - this.landed > 300) this._tellQueue(s);
    } else this._followQueue(s);
  }

  _recent() { return this.busy > 0 || Date.now() - Math.max(this.lastSeek, this.landed) < 1000; }
  // Our own late seek lands where we aimed it. Anywhere else, it was the person.
  _aimed(here) { return this._recent() && this.aims.some((a) => here > a.to - 300 && here < a.to + (Date.now() - a.at) + 500); }

  // Counts the songs our player starts, also when the next one is the same song again.
  _count(s, before, here) {
    if (!s.track || s.ad) return;
    const again = restarted(before, s, here);
    if (again || before?.uri !== s.track.uri) this.plays++;
    if (again && !this._aimed(here)) this.backAt = Date.now();
    const { tl, settled } = this;
    if (s.track.uri !== tl.track.uri || settled.turn !== this.turn || this.rolled === this.turn) return;
    const left = tl.track.duration ? tl.track.duration - positionAt(tl, this.hostNow()) : Infinity;
    // Either the same song is next, or our Spotify is set to repeat it.
    if (again && !isPaused(tl) && left < (tl.upcoming[0]?.uri === s.track.uri ? NEAR_END : this.isDj ? LAST : 0)) this.rolled = this.turn;
    else settled.play = this.plays;
  }

  _done(s) { const p = this.pending; return (p.track === undefined || p.track === s.track.uri) && (p.paused === undefined || p.paused === s.paused); }
  _hold() { this.holdTimer = setTimeout(() => { this.holdTimer = null; this.rolled = null; this._run(); }, NEAR_END); }

  // An advert that came between two songs hid the change from one to the other.
  _afterAd(s, here) {
    const { track, upcoming, position } = this.tl;
    return s.track.uri !== track.uri || (upcoming[0]?.uri === track.uri && here < NEAR_END && position > track.duration - NEAR_END);
  }

  // Spotify was closed, or not open yet, and comes back paused and perhaps on another song.
  // Nobody pressed anything: get back in step first, and only then listen to the person again.
  _back(s, here) {
    const { away } = this;
    if (away.since) {
      const there = s.track.uri === this.tl.track.uri && s.paused === isPaused(this.tl) && Math.abs(here - this.expected()) < (s.paused ? 60 : USER_SEEK);
      if (there || Date.now() - away.since > 20000) { this.away = null; return true; }
    } else { away.since = Date.now(); this.pending = null; }
    if (this.pending && this._done(s)) this.pending = null;
    if (!this.pending) this._run();
    return false;
  }

  // Picking a song makes us the DJ. The old DJ's playlist, which we copied into our own queue,
  // must not come before the new one. Songs that were queued by hand stay.
  _choose(s) {
    this.purge = tally(this.tl.upcoming.filter((t) => t.queued).map((t) => t.uri));
    if (this._ours(s).length === s.upcoming.length) this.purge = null;
    this.owed = false;
    this._propose('select', s);
    this.chose = true;
  }
  _ours(s) {
    const list = s?.upcoming || [];
    if (!this.purge) return list;
    const room = new Map(this.purge);
    return list.filter((t) => { const n = room.get(t.uri) || 0; if (t.queued && n) room.set(t.uri, n - 1); return !t.queued || n; });
  }

  _propose(kind, s, over = {}) {
    const old = this.tl;
    const intent = {
      kind, track: s.track, upcoming: this._ours(s).slice(0, 30), paused: s.paused,
      position: Math.max(0, s.position - (s.paused ? 0 : this.trim)), at: this.hostNow() - (Date.now() - s.ts),
      base: old?.track.uri || '', baseTurn: old?.turn, ...over,
    };
    const songs = ['select', 'advance', 'skip'].includes(kind);
    if (songs && old?.turn) intent.turn = `${this.selfId.slice(0, 6)}.${Date.now().toString(36)}.${this.turn}`;
    // Spotify announces a new song before its queue has moved on; do not list it as next.
    if (songs && kind !== 'skip' && intent.upcoming[0]?.uri === s.track.uri && old?.upcoming[0]?.uri === s.track.uri) intent.upcoming = old.upcoming.slice(1);
    // The same goes for the way back: the song we came from is next again.
    if (kind === 'select' && !over.track && old && s.track.uri === this.before.at(-1)?.uri && intent.upcoming[0]?.uri !== old.track.uri) intent.upcoming = putBack(old);
    const next = applyIntent(old, intent, this.selfId);
    if (!next) return;
    this.tl = next; // assume it will be accepted, so our own client never waits for the network
    this.rolled = null;
    if (songs) {
      this._newTurn(old, next);
      if (!over.track) this.settled = { play: this.plays, turn: this.turn }; // our player is already there
    }
    if (songs || kind === 'queue') this.told = signature(intent.upcoming, true);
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
  redo({ paused, position, at }) { const now = this.hostNow(); this._command(paused ? 'pause' : 'resume', { paused, position: position + (paused ? 0 : Math.max(0, now - at)), at: now }); }
  // Like in Spotify, a song that has been going for a while starts over first. The way back is
  // announced at once, like a skip: seen from Spotify's side only, it can look like an echo.
  previous() {
    if (positionAt(this.tl, this.hostNow()) > 3000) return this.seek(0);
    const track = this.before.at(-1);
    if (!track) { this.passed.clear(); return this.player.previous(); }
    this.rewind = this.isDj ? { turn: this.turn + 1, from: this.tl.track.uri } : null;
    this._command('select', { track, upcoming: putBack(this.tl), paused: false, position: 0, at: this.hostNow() });
  }
  _command(kind, over) {
    const { track, upcoming, paused } = this.tl;
    this._propose(kind, { track, upcoming, paused, position: 0, ts: Date.now() }, over);
    this._wake();
    this._run();
  }

  // ---- making our Spotify match ----

  _run() {
    if (!this.listening) return;
    if (this.running) { this.again = true; return; }
    this.running = true;
    (async () => {
      try {
        do { this.again = false; if (this.active && this.tl) await this._apply(); } while (this.again && this.active);
        this.failed = 0;
      } catch (e) {
        if ((this.failed = (this.failed || 0) + 1) > 2 && this.active && this.player.state) this.emit('problem', `Spotify refused a command: ${e.message}`);
      } finally {
        this.running = false;
        if (this.recheck) { this.recheck = false; if (this.player.state) this._observe(this.player.state); }
      }
    })();
  }

  _expect(p) { this.pending = { ...p, until: Date.now() + 2500 }; }

  // Which entry of our own queue the timeline is at. With the same song in there more than
  // once, go by its uid, or else by what should follow it. With here, -1 means that we need
  // not move: what follows us now fits at least as well.
  _entry(s, tl, here = false) {
    const list = s.upcoming || [];
    if (this.isDj && tl.track.uid) { const i = indexOf(list, tl.track); if (i >= 0) return i; }
    let best = -1;
    let score = here ? fit(list, tl.upcoming) : -Infinity;
    list.forEach((t, i) => {
      if (t.uri !== tl.track.uri) return;
      const f = fit(list.slice(i + 1), tl.upcoming);
      if (f > score) { best = i; score = f; }
    });
    return best;
  }

  _jump(s, i) {
    // Spotify may keep hand-queued songs that a jump went past, but for everyone they are gone.
    if (this.isDj && i > 0 && s.upcoming[0].queued) this.owed = true;
    return this._do('next', s.upcoming[i].uri, s.upcoming[i].uid || undefined);
  }

  // One song change at a time, then straight to wherever we should be by then.
  _changing() {
    if (!this.trackCmd) return false;
    const left = 700 - (Date.now() - this.trackCmd.at);
    if (left <= 0) return false;
    clearTimeout(this.trackTimer);
    this.trackTimer = setTimeout(() => this.active && this._run(), left);
    return true;
  }

  async _apply() {
    const { player, tl } = this;
    const s = player.state;
    if (!s || s.ad) return;
    const paused = isPaused(tl);
    const left = s.track ? s.track.duration - this._pos(s) : 0;
    // About to get there without a cut: let the song finish.
    const finish = async () => { this.graced = this.turn; await this._sleep(left + 200); this.again = true; };
    const soon = this.cause === 'advance' && !s.paused && left < 1500 && this.graced !== this.turn;

    if (s.track?.uri !== tl.track.uri) {
      if (this.givenUp) { if (!s.paused && Date.now() - this.givenUp < 3000) await this._do('pause'); return; }
      if (s.track && !this.pending && !this.trackCmd && this._over()) { if (this.isDj && is(TRACK, s.track.uri)) this._propose('advance', s); return; }
      if (tl.waiting.length) { if (s.track && !s.paused) { this._expect({ paused: true }); await this._do('pause'); } return; }
      if (this.pending?.track === tl.track.uri) { // already on its way
        if (paused && this.pending.paused !== true) { this._expect({ track: tl.track.uri, paused: true }); await this._do('pause'); }
        return;
      }
      if (this._changing()) return;
      const { rewind } = this;
      if (rewind?.turn === this.turn && !rewind.sent && rewind.from === s.track?.uri && !paused) { // that way our Spotify stays in its playlist
        rewind.sent = true;
        this._expect({ track: tl.track.uri, paused: false });
        await this._do('previous');
        this.lastSeek = Date.now();
        return;
      }
      const i = this._entry(s, tl);
      if (soon && i === 0) return finish();
      if (i >= 0 && !paused && positionAt(tl, this.hostNow()) < 1500) {
        this._expect({ track: tl.track.uri });
        await this._jump(s, i);
      } else {
        if (this.isDj) this.owed = s.queued.length > 0; // those stay in front of the list we play
        else this._saveQueue(s);
        this._expect({ track: tl.track.uri, paused });
        await this._do('play', [tl.track, ...tl.upcoming], Math.round(this.expected() + (paused ? 0 : this.lag.play)), paused);
        this.calib = paused ? null : { kind: 'play', at: Date.now() };
      }
      this.lastSeek = Date.now();
      return;
    }

    if (this.settled.turn !== this.turn) {
      // The right song, but this may still be its previous play while the next copy is due.
      if (this._changing()) return;
      const i = this.settled.play === this.plays && !tl.waiting.length ? this._entry(s, tl, true) : -1;
      if (soon && i === 0) return finish();
      this.settled = { play: this.plays, turn: this.turn };
      if (i >= 0) {
        await this._jump(s, i);
        this.lastSeek = Date.now();
        this.again = true;
        return;
      }
    } else if (this.rolled !== this.turn) this.settled.play = this.plays;

    if (paused) {
      if (!s.paused) { this._expect({ paused: true }); await this._do('pause'); }
      const now = player.state;
      if (now?.track?.uri === tl.track.uri && Math.abs(this._pos(now) - tl.position) > 25) { if (this.tl === tl) await this._do('seek', tl.position); else this.again = true; }
      return;
    }

    if (this._over()) { if (s.paused && this.isDj) this._propose('pause', s); return; } // the list is finished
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
    if (!this.isDj && this.tl === tl && player.state) this._followQueue(player.state);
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
      if (++this.retries > 3 && !this.away) this._giveUp(); else this._run();
      return;
    }
    this._queueIfQuiet();
    if (this.pending || this.running || this.busy || this.sampling || this.ad) return;
    this.sampling = true;
    const tl = this.tl;
    let s = null;
    try { s = await this.player.sample(); } catch { /* the bridge reports disconnects itself */ } finally { this.sampling = false; }
    if (!s || this.tl !== tl || !this.active || this.pending) return;
    if (s.track) this._forget(s);
    // Its event has not come through yet, or we are waiting for Spotify to be back in step.
    if (s.track && !s.ad && (this.away || restarted(this.lastPos, s, this._pos(s)))) { this._observe(s); return; }
    if (s.track?.uri !== tl.track.uri || s.paused !== isPaused(tl)) {
      if (!this.holdTimer && !this.running && ++this.adrift >= 4) { this.adrift = 0; this._run(); }
      return;
    }
    this.adrift = 0;
    if (this.holdTimer) return;
    this.lastPos = { uri: s.track.uri, at: this._pos(s) };
    const off = this._pos(s) - this.expected();
    this.drift = Math.round(off);
    this.emit('drift', this.drift);
    this._checkSpeed(s);
    if (Date.now() - Math.max(this.trackSince, this.landed) > 1000) { if (this.isDj) this._tellQueue(s); else this._followQueue(s); }
    if (this.tl !== tl || s.paused || s.buffering || this._over()) return;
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

  _giveUp() {
    const s = this.player.state;
    this.emit('problem', 'This song will not play on your Spotify. It may not be available for your account.');
    if (this.isDj && is(TRACK, s?.track?.uri) && s.track.uri !== this.tl.track.uri) { this._propose('select', s); return; }
    this.givenUp = Date.now(); // sit this one out; the next song is a fresh start
    this._run();
  }

  // Podcasts can run at another speed, which nobody can follow.
  _checkSpeed(s) {
    if (!s.speed || s.speed === 1) { if (this.fast > 1) this.emit('problem', null); this.fast = 0; return; }
    if (Date.now() - this.speedAt < 5000) return;
    this.speedAt = Date.now();
    if (++this.fast > 1) this.emit('problem', 'Set the playback speed in Spotify to 1x to stay in step.');
    this.player.setSpeed?.(1)?.catch?.(() => {});
  }

  // ---- queue ----

  _saveQueue(s) { if (s && !this.savedQueue) this.savedQueue = [...(s.queued || [])]; }

  // What is in our hand-made queue now, or will be once our own rewrite has shown up.
  _recount(uris = []) {
    this.seen = tally(this.player.state?.queued || []);
    for (const [u, n] of tally(uris)) this.seen.set(u, Math.max(n, this.seen.get(u) || 0));
  }

  // Songs leave our queue as they play. A count only goes down once it has stayed down for a
  // moment, because Spotify's reports can briefly be behind.
  _forget(s) {
    if (this.rewrite) return; // ours is still under way
    const now = tally(s.queued);
    for (const [u, had] of this.seen) {
      const n = now.get(u) || 0;
      if (n >= had) this.low.delete(u);
      else if (!this.low.has(u)) this.low.set(u, Date.now());
      else if (Date.now() - this.low.get(u) > 1500) { this.low.delete(u); if (n) this.seen.set(u, n); else this.seen.delete(u); }
    }
  }

  // Songs that were queued since the last look. Compared by count, because the same song can
  // be queued again, or twice.
  _added(s) {
    if (this.rewrite) return [];
    const extra = new Map();
    for (const [u, n] of tally(s.queued)) {
      const had = this.seen.get(u) || 0;
      if (n > had) { extra.set(u, n - had); this.seen.set(u, n); this.low.delete(u); }
    }
    if (!extra.size) return [];
    return [...s.queued].reverse().filter((u) => { const n = extra.get(u) || 0; extra.set(u, n - 1); return n > 0; }).reverse();
  }

  _followQueue(s) {
    const added = this._added(s);
    if (!added.length) return;
    this.queueHold = Date.now() + 2500; // the DJ will list them in a moment; do not wipe them now
    this.emit('enqueue', added);
  }

  // We lead: our own queue is what everyone will hear.
  _tellQueue(s) {
    const added = this._added(s);
    if (added.length) {
      if (this.purge) for (const u of added) this.purge.set(u, (this.purge.get(u) || 0) + 1);
      this.emit('added', added);
    }
    if (this.owed) {
      if (!added.length && !starts(s.upcoming, this.tl.upcoming.slice(0, MIRROR))) return;
      this.owed = false;
    }
    // Uids matter for edits, but a host on 0.2.0 loses them, so tell each list only once.
    const list = this._ours(s);
    const full = signature(list, true);
    if (signature(list) === signature(this.tl.upcoming) && (full === this.told || full === signature(this.tl.upcoming, true))) return;
    this._propose('queue', s);
  }

  // A queue edit from anyone in the session, for us to carry out as the DJ. What our Spotify
  // makes of it is what everyone gets to see, so edits that cross each other end up the same.
  edit(e) {
    const { player } = this;
    if (this.owed) { // the queue the others see is still to be made; change it before it is
      const upcoming = applyEdit(this.tl.upcoming, e);
      if (upcoming) this._propose('queue', { ...this.tl, ts: Date.now(), upcoming });
      return;
    }
    const list = player.state?.upcoming || [];
    const at = (x) => list[indexOf(list, x)];
    let done;
    if (e.op === 'add') done = player.addToQueue(e.uris);
    else {
      const entry = at(e);
      const before = e.before && at(e.before);
      if (!entry || (e.before && (!before || before === entry))) return;
      done = e.op === 'remove' ? player.removeFromQueue([ref(entry)]) : player.moveInQueue(ref(entry), before ? ref(before) : null);
    }
    Promise.resolve(done).catch(() => {});
  }

  // Rewriting the queue is slow for Spotify and only matters once the song ends, so it
  // waits until the song has been running smoothly for a while.
  _queueIfQuiet() {
    const s = this.player.state;
    if (!s?.track || (this.isDj && !this.owed && !this.purge)) return;
    if (this.away || this.pending || this.running || this.busy || s.buffering || s.ad || s.track.uri !== this.tl.track.uri) return;
    if (Date.now() - Math.max(this.trackSince, this.landed) < 3000 || Date.now() < this.queueHold) return;
    const own = s.queued.length;
    if (this.isDj && this.purge) {
      const keep = this._ours(s).filter((t) => t.queued).map((t) => t.uri);
      this.purge = null;
      if (keep.length !== own) this._rewrite(keep);
      return;
    }
    // Spotify adds its own suggestions after a list ends, so only compare what we asked for.
    const { upcoming } = this.tl;
    if (!upcoming.length || starts(s.upcoming, upcoming.slice(0, this.owed ? MIRROR : 5))) { this.owed = false; return; }
    const key = `${this.turn}|${signature(upcoming)}`;
    if (this.attempt?.key !== key) this.attempt = { key, tries: 0 };
    if (++this.attempt.tries > 2) { this.owed = false; return; }
    // Often only the first few differ and our own playlist goes on just like the DJ's. Then
    // put those in front. Otherwise replace everything, so that no old songs stay behind.
    const list = s.upcoming.slice(own);
    let k = 0;
    while (k < upcoming.length && k <= MIRROR && !starts(list, upcoming.slice(k, k + 5))) k++;
    if (this.attempt.tries > 1 || k > MIRROR || k === upcoming.length) this._rewrite(upcoming.slice(0, MIRROR).map((t) => t.uri), true);
    else this._rewrite(upcoming.slice(0, k).map((t) => t.uri));
  }

  _rewrite(uris, replaceAll = false) {
    if (!this.isDj) this._saveQueue(this.player.state);
    this._do('setQueue', uris, replaceAll).catch(() => {});
  }

  _sleep(ms) { return new Promise((r) => { const t = setTimeout(r, ms); this.wakeUp = () => { clearTimeout(t); r(); }; }); }
  _wake() { this.wakeUp?.(); this.wakeUp = null; this.interrupt?.(); this.interrupt = null; }
}

// The queue after going back: the current song comes first again, behind what was queued by hand.
function putBack({ track, upcoming }) {
  const hand = upcoming.findIndex((t) => !t.queued);
  const at = hand < 0 ? upcoming.length : hand;
  return [...upcoming.slice(0, at), { ...track, queued: false }, ...upcoming.slice(at)].slice(0, 30);
}
const signature = (list, full) => list.slice(0, 30).map((t) => (full ? `${t.uri} ${t.uid || ''} ${!!t.queued}` : t.uri)).join();
const starts = (list, head) => head.every((t, i) => list[i]?.uri === t.uri);
const tally = (uris) => uris.reduce((m, u) => m.set(u, (m.get(u) || 0) + 1), new Map());
const ref = ({ uri, uid }) => ({ uri, uid: uid || '' });
// How well a queue matches the one we want: first by how far they agree, then by length.
const fit = (list, want) => { let n = 0; while (n < want.length && list[n]?.uri === want[n].uri) n++; return n * 100 - Math.abs(list.length - want.length); };
// The song went back to its start.
const restarted = (before, s, here) => before?.uri === s.track.uri && here < NEAR_END && before.at > here + 300;

module.exports = { Sync };
