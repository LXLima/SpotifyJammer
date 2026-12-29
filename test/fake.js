'use strict';
// A stand-in for a Spotify client with realistic flaws: commands land late, by a varying
// amount, and state events trail behind what is actually audible.
const { EventEmitter } = require('events');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const uri = (c) => `spotify:track:${String(c).padEnd(22, '0')}`;
const track = (c, duration = 60000) => ({ uri: uri(c), name: `Song ${c}`, artists: 'Band', album: 'LP', image: '', duration });

class FakePlayer extends EventEmitter {
  constructor({ lag = [20, 40], event = 8, clock = 0 } = {}) {
    super();
    Object.assign(this, { lagRange: lag, event, clock, list: [], index: 0, queue: [], paused: true, base: 0, since: performance.now(), log: [] });
  }
  // Like the real client, commands run one after another, and queue edits on a song that is
  // still loading hold everything up.
  serial(ms) { this.chain = (this.chain || Promise.resolve()).then(() => wait(ms)); return this.chain; }
  lag() { return this.serial(this.lagRange[0] + Math.random() * (this.lagRange[1] - this.lagRange[0])); }
  pos(t = performance.now()) { return this.paused || this.buffering ? this.base : this.base + (t - this.since); }
  current() { return this.playing || null; }
  _set({ playing = this.playing, paused = this.paused, position = this.pos() }) {
    this.playing = playing; this.base = position; this.since = performance.now(); this.paused = paused;
    clearTimeout(this.end);
    if (!paused && playing) this.end = setTimeout(() => this._advance(), Math.max(0, playing.duration - position));
    this._emit();
  }
  _emit() {
    // The real client announces a new song before its queue has caught up.
    if (this.messy && this.lastUri && this.lastUri !== this.playing?.uri) {
      const s = this.snap(); s.upcoming.unshift(s.track); this.state = s;
      setTimeout(() => this.emit('state', s), this.event);
      setTimeout(() => { this.state = this.snap(); this.emit('state', this.state); }, this.event + 120);
      this.lastUri = this.playing.uri;
      return;
    }
    this.lastUri = this.playing?.uri;
    this.state = this.snap(); const s = this.state; setTimeout(() => this.emit('state', s), this.event); }
  snap() {
    const upcoming = [...this.queue, ...this.list.slice(this.index + 1), track('suggested'), track('suggested2')];
    return { track: this.playing || null, paused: this.paused, position: this.pos(), ts: Date.now(), upcoming, queued: this.queue.map((t) => t.uri), ad: !!this.ad, buffering: !!this.buffering };
  }
  // Loading: sound and position freeze, and the client says it is buffering.
  async stallFor(ms) { const p = this.pos(); this.buffering = true; this._set({ position: p }); await wait(ms); this.buffering = false; this._set({ position: p }); }
  _advance(uri) {
    // Like the real client: with a target, jump straight to it.
    const q = uri ? this.queue.findIndex((t) => t.uri === uri) : -1;
    const i = uri && q < 0 ? this.list.findIndex((t, k) => k > this.index && t.uri === uri) : -1;
    if (q > 0) this.queue.splice(0, q);
    if (i > 0) { this.index = i; this._set({ playing: this.list[i], position: 0, paused: false }); return; }
    if (this.queue.length) return this._set({ playing: this.queue.shift(), position: 0, paused: false });
    if (this.index + 1 >= this.list.length) return this._set({ paused: true, position: 0 });
    this.index++;
    this._set({ playing: this.list[this.index], position: 0, paused: false });
  }
  async sample() { return this.snap(); }
  async play(tracks, position = 0, paused = false) { this.log.push('play'); await this.lag(); await this.lag(); this.list = tracks; this.index = 0; this.started = performance.now(); this._set({ playing: tracks[0], position, paused }); }
  async pause() { this.log.push('pause'); await this.lag(); this._set({ paused: true }); }
  async resume() { this.log.push('resume'); await this.lag(); this._set({ paused: false }); }
  async seek(ms) {
    this.log.push('seek');
    await this.lag();
    this._set({ position: ms });
    // Jumping far ahead means loading: the sound (and position) stalls for a moment.
    if (this.stall && !this.paused && Math.abs(ms - (this.loaded ?? 0)) > 15000) { this.loaded = ms; await this.stallFor(this.stall); }
  }
  async next(uri) { this.log.push('next'); await this.lag(); if (uri && this.playing.uri === uri) return; this._advance(uri); }
  async setQueue(uris) { this.log.push('setQueue'); if (performance.now() - (this.started ?? -1e9) < 2500) { this.log.push('clogged'); await this.serial(5000); } this.queue = uris.map((u) => ({ ...track('x'), uri: u })); this._emit(); }
  async addToQueue(uris) { this.queue.push(...uris.map((u) => ({ ...track('x'), uri: u }))); this._emit(); }
  stop() { clearTimeout(this.end); }
}

// Two network endpoints joined by a link with latency and jitter.
function link(delay = 30, jitter = 10) {
  const make = (id, name) => Object.assign(new EventEmitter(), { id, name, friends: {}, up: true, online() { return this.up; } });
  const a = make('a'.repeat(64), 'Ana');
  const b = make('b'.repeat(64), 'Ben');
  const join = (from, to) => {
    let last = 0;
    from.friends[to.id] = { name: to.name, status: 'friend' };
    from.send = (id, m) => {
      if (!from.up || id !== to.id) return false;
      const copy = JSON.parse(JSON.stringify(m));
      last = Math.max(last, performance.now() + delay + Math.random() * jitter); // ordered, like the real stream
      setTimeout(() => to.up && to.emit('message', from.id, copy), last - performance.now());
      return true;
    };
  };
  join(a, b); join(b, a);
  return { a, b, cut() { a.up = b.up = false; a.emit('offline', b.id); b.emit('offline', a.id); }, restore() { a.up = b.up = true; a.emit('online', b.id); b.emit('online', a.id); } };
}
module.exports = { FakePlayer, link, track, uri, wait };
