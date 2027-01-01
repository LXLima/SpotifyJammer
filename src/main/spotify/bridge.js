'use strict';
// Talks to the Spotify desktop client on this PC over its built-in local debugging port.
const { EventEmitter } = require('events');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const fs = require('fs');
const net = require('net');
const path = require('path');
const inject = require('./inject');

const run = promisify(execFile);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

class Bridge extends EventEmitter {
  constructor({ port = 0, savePort = () => {} } = {}) {
    super();
    Object.assign(this, { port, savePort, status: 'searching', state: null, volume: null, id: 0, waiting: new Map() });
  }

  start() { this._watch(); this.timer = setInterval(() => this._watch(), 2000); }
  close() { clearInterval(this.timer); this.closed = true; this.ws?.close(); }

  _setStatus(s) { if (s !== this.status) { this.status = s; this.emit('status', s); } }

  static find() {
    return [path.join(process.env.APPDATA || '', 'Spotify', 'Spotify.exe'), path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WindowsApps', 'Spotify.exe')]
      .find((p) => { try { fs.lstatSync(p); return true; } catch { return false; } }) || null;
  }
  static async running() {
    const { stdout } = await run('tasklist', ['/FI', 'IMAGENAME eq Spotify.exe', '/NH'], { windowsHide: true });
    return /spotify\.exe/i.test(stdout);
  }

  async _watch() {
    if (this.closed || this.ws || this.busy || this.launching) return;
    this.busy = true;
    try {
      const target = this.port && await this._target();
      if (this.launching) return;
      if (target) { await this._attach(target); return; }
      const status = !Bridge.find() ? 'missing' : await Bridge.running() ? 'needs-restart' : 'closed';
      if (!this.launching) this._setStatus(status); // a launch may have begun meanwhile
    } catch (e) { this.lastError = e.message; } finally { this.busy = false; }
  }

  async _target() {
    try {
      const r = await fetch(`http://127.0.0.1:${this.port}/json/list`, { signal: AbortSignal.timeout(800) });
      return (await r.json()).find((t) => t.type === 'page' && /^https:\/\/xpui\.app\.spotify\.com/.test(t.url)) || null;
    } catch { return null; }
  }

  // Opens Spotify so we can talk to it. If it is already open it has to be reopened once.
  async launch() {
    const exe = Bridge.find();
    if (!exe) throw new Error('Spotify for desktop is not installed on this PC.');
    if (this.launching) return; // pressing twice must not close the Spotify that is starting
    this.launching = true;
    try {
      this._setStatus('starting');
      if (await Bridge.running()) {
        await run('taskkill', ['/IM', 'Spotify.exe'], { windowsHide: true }).catch(() => {});
        for (let i = 0; i < 12 && await Bridge.running(); i++) await wait(250);
        if (await Bridge.running()) await run('taskkill', ['/F', '/IM', 'Spotify.exe'], { windowsHide: true }).catch(() => {});
        await wait(500);
      }
      this.port = await freePort();
      this.savePort(this.port);
      const child = spawn(exe, [`--remote-debugging-port=${this.port}`], { detached: true, stdio: 'ignore' });
      child.on('error', (e) => { this.lastError = e.message; });
      child.unref();
      for (let i = 0; i < 80; i++) {
        await wait(250);
        const target = await this._target();
        if (target) { await this._attach(target); return; }
      }
      this._setStatus('failed');
      throw new Error('Spotify opened, but SpotifyJammer could not connect to it.');
    } finally { this.launching = false; }
  }

  async _attach(target) {
    const url = new URL(target.webSocketDebuggerUrl);
    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') throw new Error('Unexpected debugger address');
    const ws = new WebSocket(url);
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('Could not connect to Spotify')); });
    this.ws = ws;
    ws.onmessage = (e) => this._receive(JSON.parse(e.data));
    ws.onclose = () => {
      this.ws = null;
      this.state = null;
      this.volume = null;
      for (const p of this.waiting.values()) p.no(new Error('Spotify closed'));
      this.waiting.clear();
      if (this.closed) return;
      if (!this.launching) this._setStatus('closed');
      this.emit('state', { ...EMPTY(), closed: true });
    };
    await this._send('Runtime.enable');
    await this._send('Page.enable');
    await this._send('Runtime.addBinding', { name: '__jamEmit' });
    // Not awaited: with a sign-in page open this can take minutes.
    this._inject().catch((e) => { this.lastError = e.message; });
  }

  async _inject() {
    // Runs until Spotify is usable: it may be loading, updating or waiting for a sign-in.
    const turn = this.injecting = {};
    this._setStatus('starting');
    for (let i = 0; this.ws && this.injecting === turn; i++) {
      if (i === 60) this._setStatus('failed');
      const r = await this._send('Runtime.evaluate', { expression: `(${inject})()`, returnByValue: true });
      if (r.result?.value === 'ready') { this._setStatus('ready'); return; }
      if (r.exceptionDetails) this.lastError = r.exceptionDetails.exception?.description;
      await wait(i < 60 ? 500 : 2000);
    }
  }

  _receive(m) {
    if (m.id) {
      const p = this.waiting.get(m.id);
      this.waiting.delete(m.id);
      if (m.error) p?.no(new Error(m.error.message)); else p?.ok(m.result);
    } else if (m.method === 'Runtime.bindingCalled' && m.params.name === '__jamEmit') {
      const news = JSON.parse(m.params.payload);
      if ('volume' in news) { this.volume = news.volume; this.emit('volume'); return; } // nobody else's business
      this.state = news;
      this.emit('state', this.state);
    } else if (m.method === 'Page.loadEventFired') this._inject().catch(() => {});
  }

  _send(method, params = {}) {
    return new Promise((ok, no) => {
      if (!this.ws || this.ws.readyState !== 1) { no(new Error('Spotify is not connected')); return; }
      const id = ++this.id;
      this.waiting.set(id, { ok, no });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async call(name, args) {
    const r = await this._send('Runtime.evaluate', {
      expression: `window.__jam.call(${JSON.stringify(name)}, ${JSON.stringify(args || {})})`, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception?.description || r.exceptionDetails.text).split('\n')[0]);
    return r.result.value;
  }

  // The player interface used by Sync.
  async sample() { const s = await this.call('snap'); this.state = s; return s; }
  play(tracks, position, paused) { return this.call('play', { uris: tracks.map((t) => t.uri), position, paused }); }
  playList(tracks, index) { return this.call('play', { uris: tracks.map((t) => t.uri), index }); }
  playContext(uri, trackUri, uid) { return this.call('playContext', { uri, trackUri, uid }); }
  playDj(uri) { return this.call('playDj', { uri }); }
  pause() { return this.call('pause'); }
  resume() { return this.call('resume'); }
  seek(ms) { return this.call('seek', { ms }); }
  // With a uri: straight to that song in the queue. With a uid too: to exactly that copy.
  next(uri, uid) { return this.call('next', { uri, uid }); }
  previous() { return this.call('previous'); }
  setVolume(to) { return this.call('setVolume', { to }); }
  setSpeed(speed) { return this.call('setSpeed', { speed }); }
  addToQueue(uris) { return this.call('addToQueue', { uris }); }
  // replaceAll also drops what was left to play from the current playlist.
  setQueue(uris, replaceAll = false) { return this.call('setQueue', { uris, replaceAll }); }
  // Entries are { uri, uid }. Both resolve to false when nothing had to change.
  removeFromQueue(items) { return this.call('removeFromQueue', { items }); }
  moveInQueue(item, before = null) { return this.call('moveInQueue', { item, before }); } // null: after the last hand-queued song
  lyrics(uri) { return this.call('lyrics', { uri }); }
}

const EMPTY = () => ({ track: null, paused: true, position: 0, ts: Date.now(), upcoming: [], queued: [], ad: false, voice: false, buffering: false, speed: 1 });

function freePort() {
  return new Promise((ok, no) => {
    const s = net.createServer();
    s.once('error', no);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); });
  });
}

module.exports = { Bridge };
