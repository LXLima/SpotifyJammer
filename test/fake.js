'use strict';
// A stand-in for a Spotify client with realistic flaws: commands land late, by a varying
// amount, and state events trail behind what is actually audible.
const { EventEmitter } = require('events');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const uri = (c) => `spotify:track:${String(c).padEnd(22, '0')}`;
const track = (c, duration = 60000) => ({ uri: uri(c), name: `Song ${c}`, artists: 'Band', album: 'LP', image: '', duration });
let uids = 0;
const entry = (t) => ({ ...t, uid: `${t.queued ? 'q' : 'c'}${++uids}` }); // every place in a queue has its own
const hand = (u) => entry({ ...track(u.split(':')[2].replace(/0+$/, '')), uri: u, queued: true });
const SUGGESTED = [track('suggested'), track('suggested2')].map(entry);

class FakePlayer extends EventEmitter {
  constructor({ lag = [20, 40], event = 8, clock = 0 } = {}) {
    super();
    Object.assign(this, { lagRange: lag, event, clock, list: [], index: 0, queue: [], paused: true, base: 0, since: performance.now(), log: [], status: 'ready', plays: 0, speed: 1, volume: 0.6 });
  }
  get list() { return this._list; }
  set list(l) { this._list = l.map((t) => entry({ ...t, queued: false })); }
  get queue() { return this._queue; }
  set queue(l) { this._queue = l.map((t) => entry({ ...t, queued: true })); }
  // Like the real client, commands run one after another, and queue edits on a song that is
  // still loading hold everything up.
  serial(ms) { this.chain = (this.chain || Promise.resolve()).then(() => wait(ms)); return this.chain; }
  lag() { return this.serial(this.lagRange[0] + Math.random() * (this.lagRange[1] - this.lagRange[0])); }
  pos(t = performance.now()) { return this.paused || this.buffering ? this.base : this.base + (t - this.since) * this.speed; }
  current() { return this.playing || null; }
  _set({ playing = this.playing, paused = this.paused, position = this.pos() }) {
    this.playing = playing; this.base = position; this.since = performance.now(); this.paused = paused;
    clearTimeout(this.end);
    if (!paused && playing) this.end = setTimeout(() => this._advance(), Math.max(0, playing.duration - position));
    this._emit();
  }
  _emit() {
    if (this.gone) return;
    // The real client announces a new song before its queue has caught up.
    if (this.messy && this.lastPlay && this.lastPlay !== this.plays) {
      const s = this.snap();
      if (this.wentBack) s.upcoming.splice(this.queue.length, 1); else s.upcoming.unshift({ ...s.track, uid: this.playing.uid || '', queued: !!this.playing.queued });
      this.wentBack = false;
      this._tell(s);
      setTimeout(() => this._tell(this.snap(), 0), this.event + 120);
      this.lastPlay = this.plays;
      return;
    }
    this.lastPlay = this.plays;
    this._tell(this.snap());
  }
  // What is known of the client changes at the moment it says so, never before.
  _tell(s, ms = this.event) {
    this.state ||= s;
    const tell = () => { if (!this.gone) { this.state = s; this.emit('state', s); } };
    if (ms) setTimeout(tell, ms); else tell();
  }
  snap() {
    const upcoming = [...this.queue, ...this.list.slice(this.index + 1), ...SUGGESTED].slice(0, 30).map((t) => ({ ...t }));
    if (this.old) for (const t of upcoming) { delete t.uid; delete t.queued; } // as SpotifyJammer 0.2.0 saw it
    const { uid, queued, ...playing } = this.playing || {};
    return { track: this.playing ? playing : null, speed: this.speed, paused: this.paused, position: this.pos(), ts: Date.now(), upcoming, queued: this.queue.map((t) => t.uri), ad: !!this.ad || !!this.voice, voice: !!this.voice, buffering: !!this.buffering };
  }
  // Loading: sound and position freeze, and the client says it is buffering.
  async stallFor(ms) { const p = this.pos(); this.buffering = true; this._set({ position: p }); await wait(ms); this.buffering = false; this._set({ position: p }); }
  _advance(uri, uid) {
    this.plays++;
    // Like the real client: with a target, jump straight to it. What was queued by hand and
    // comes before a playlist song stays queued.
    const is = (t) => t.uri === uri && (!uid || t.uid === uid);
    const q = uri ? this.queue.findIndex(is) : -1;
    const i = uri && q < 0 ? this.list.findIndex((t, k) => k > this.index && is(t)) : -1;
    if (q > 0) this.queue.splice(0, q);
    if (i > 0) { this.index = i; this._set({ playing: this.list[i], position: 0, paused: false }); return; }
    if (this.queue.length) return this._set({ playing: this.queue.shift(), position: 0, paused: false });
    if (this.index + 1 >= this.list.length) return this._set({ paused: true, position: 0 });
    this.index++;
    this._set({ playing: this.list[this.index], position: 0, paused: false });
  }
  async sample() { if (this.gone) throw new Error('Spotify is not connected'); return this.snap(); }
  async play(tracks, position = 0, paused = false) { this.log.push('play'); await this.lag(); await this.lag(); this.list = tracks; this.index = 0; this.plays++; this.started = performance.now(); this._set({ playing: this.list[0], position, paused }); }
  // Spotify's DJ: it talks for a moment, then plays songs nobody knew of.
  async playDj(tracks, ms = 900) {
    await this.lag();
    this.plays++;
    this.voice = true;
    this._set({ playing: { ...track('voice'), uri: 'spotify:narration:x' }, position: 0, paused: false });
    clearTimeout(this.end);
    this.end = setTimeout(() => { this.voice = false; this.list = tracks; this.index = 0; this.plays++; this._set({ playing: this.list[0], position: 0, paused: false }); }, ms);
  }
  async pause() { this.log.push('pause'); await this.lag(); this._set({ paused: true }); }
  async resume() { this.log.push('resume'); await this.lag(); this._set({ paused: false }); }
  async seek(ms) {
    this.log.push('seek');
    await this.lag();
    this._set({ position: ms });
    // Jumping far ahead means loading: the sound (and position) stalls for a moment.
    if (this.stall && !this.paused && Math.abs(ms - (this.loaded ?? 0)) > 15000) { this.loaded = ms; await this.stallFor(this.stall); }
  }
  async next(uri, uid) {
    this.log.push('next');
    await this.lag();
    const found = uid && [...this.queue, ...this.list.slice(this.index + 1)].some((t) => t.uid === uid && t.uri === uri);
    if (uri && !found && this.playing.uri === uri) return;
    this._advance(uri, found ? uid : undefined);
  }
  // Like the real client: a song that has been going for a while starts over first.
  async previous() {
    this.log.push('previous');
    await this.lag();
    if (this.pos() > 3000 || !this.index) { this._set({ position: 0 }); return; }
    this.plays++; this.index--; this.wentBack = true;
    this._set({ playing: this.list[this.index], position: 0, paused: false });
  }
  async setVolume(to) { this.log.push('volume'); await wait(this.event); this.volume = to; this.emit('volume'); }
  async setQueue(uris, replaceAll = false) {
    this.log.push('setQueue');
    if (performance.now() - (this.started ?? -1e9) < 2500) { this.log.push('clogged'); await this.serial(5000); }
    this.queue = []; this._emit(); // clearing and adding are two steps
    await wait(20);
    this._queue = uris.map(hand);
    if (replaceAll && uris.length) this._list = this.list.slice(0, this.index + 1);
    this._emit();
  }
  async addToQueue(uris) { this.queue.push(...uris.map(hand)); this._emit(); }
  // Where an entry is. Without a uid Spotify cannot tell copies apart, so that never matches.
  _find(e) {
    for (const l of [this.queue, this.list]) {
      const i = l.findIndex((t, k) => e?.uid && t.uid === e.uid && t.uri === e.uri && (l === this.queue || k > this.index));
      if (i >= 0) return [l, i];
    }
    return null;
  }
  async removeFromQueue(items) {
    this.log.push('remove');
    await wait(15);
    const gone = items.map((e) => { const at = this._find(e); if (at) at[0].splice(at[1], 1); return !!at; });
    if (gone.includes(true)) this._emit();
    return gone.includes(true);
  }
  async moveInQueue(item, before = null) {
    this.log.push('move');
    await wait(15);
    const from = this._find(item);
    if (!from || (before && !this._find(before)) || (before && before.uid === item.uid)) return false;
    const [t] = from[0].splice(from[1], 1);
    const [l, i] = before ? this._find(before) : this.queue.length ? [this.queue, this.queue.length] : [this.list, this.index + 1];
    l.splice(i, 0, { ...t, queued: l === this.queue });
    this._emit();
    return true;
  }
  async setSpeed(speed) { this.log.push('speed'); this._set({}); this.speed = this.fixedSpeed ?? speed; this._emit(); }
  async lyrics(uri) { return this.wordless ? null : { synced: true, provider: 'Test', lines: [{ at: 0, text: 'first test line' }, { at: 4000, text: '' }, { at: 6000, text: 'second test line' }] }; }
  // Spotify being closed, and opened again: paused, on whatever song it remembers.
  quit() {
    clearTimeout(this.end); this.gone = true; this.paused = true; this.status = 'closed'; this.state = null; this.emit('status', 'closed');
    this.emit('state', { track: null, paused: true, position: 0, ts: Date.now(), upcoming: [], queued: [], ad: false, buffering: false, closed: true });
  }
  reopen(tracks, position = 0) { this.gone = false; this.list = tracks; this.queue = []; this.index = 0; this.plays++; this._set({ playing: this.list[0], paused: true, position }); this.status = 'ready'; this.emit('status', 'ready'); }
  stop() { clearTimeout(this.end); }
}

// Two network endpoints joined by a link with latency and jitter.
function link(delay = 30, jitter = 10) {
  const make = (id, name) => Object.assign(new EventEmitter(), { id, name, friends: {}, up: true, online() { return this.up; } });
  const a = make('a'.repeat(64), 'Ana');
  const b = make('b'.repeat(64), 'Ben');
  const join = (from, to) => {
    let last = 0;
    const under = []; // first in, first out: timers due in the same millisecond can swap places
    from.friends[to.id] = { name: to.name, status: 'friend' };
    from.send = (id, m) => {
      if (!from.up || id !== to.id) return false;
      const copy = JSON.parse(JSON.stringify(m));
      last = Math.max(last, performance.now() + delay + Math.random() * jitter); // ordered, like the real stream
      under.push(copy);
      setTimeout(() => { const next = under.shift(); if (to.up) to.emit('message', from.id, next); }, last - performance.now());
      return true;
    };
  };
  join(a, b); join(b, a);
  return { a, b, cut() { a.up = b.up = false; a.emit('offline', b.id); b.emit('offline', a.id); }, restore() { a.up = b.up = true; a.emit('online', b.id); b.emit('online', a.id); } };
}
module.exports = { FakePlayer, link, track, uri, wait };
