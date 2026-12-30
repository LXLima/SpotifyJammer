'use strict';
// Friends and direct connections. Each install is a key pair; a friend code is the public
// key plus an invite token. HyperDHT finds the peer and punches through both routers, and
// every connection is end-to-end encrypted and authenticated by those keys.
const { EventEmitter } = require('events');
const crypto = require('crypto');
const DHT = require('hyperdht');
const { encode, Decoder, str } = require('./wire');

const PREFIX = 'JAM-';
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
// What others may do to us. Real use stays far below the message budget: a few a second, and
// about 30 at once when a friend comes online or 60 for the pages of a long playlist.
const LIMITS = { helloMs: 10000, strangers: 20, declined: 500, perSecond: 50, burst: 200, before: 4096, after: 4 * 1024 * 1024 };
const checksum = (b) => crypto.createHash('sha256').update('spotifyjammer').update(b).digest().subarray(0, 2);

function makeCode(publicKey, token) {
  const body = Buffer.concat([publicKey, token]);
  return PREFIX + Buffer.concat([body, checksum(body)]).toString('base64url');
}
function parseCode(code) {
  const raw = Buffer.from(String(code).trim().replace(/^JAM-/i, ''), 'base64url');
  if (raw.length !== 42) throw new Error('That is not a complete friend code. Copy the whole thing, starting with JAM-.');
  const body = raw.subarray(0, 40);
  if (!checksum(body).equals(raw.subarray(40))) throw new Error('That friend code has a typo. Copy and paste it again.');
  return { id: body.subarray(0, 32).toString('hex'), token: body.subarray(32).toString('hex') };
}

class Network extends EventEmitter {
  // friends: { [id]: { name, status: 'friend' | 'outgoing', token? } }
  constructor({ seed, token, name, version, friends = {}, dht = {}, limits = {} }) {
    super();
    this.keyPair = DHT.keyPair(seed);
    this.id = this.keyPair.publicKey.toString('hex');
    this.token = token;
    this.name = name;
    this.version = version; // of the app
    this.friends = friends;
    this.requests = new Map(); // id -> { name, conn }
    this.conns = new Map(); // id -> { socket, initiator, ready, app }
    this.dialing = new Map(); // id -> { tries, timer, socket, lastError }
    this.wanted = new Set(); // lost in the middle of a session, so look for them often
    this.declined = new Set(); // their app keeps asking, but we do not
    this.limits = { ...LIMITS, ...limits };
    this.dht = new DHT(dht);
    this.closed = false;
  }

  get code() { return makeCode(this.keyPair.publicKey, Buffer.from(this.token, 'hex')); }

  async start() {
    this.server = this.dht.createServer({ firewall: (key) => this.declined.has(key.toString('hex')) }, (socket) => this._attach(socket, false));
    await this.server.listen(this.keyPair);
    for (const id of Object.keys(this.friends)) this._dial(id);
  }

  isFriend(id) { return this.friends[id]?.status === 'friend'; }
  online(id) { return this.isFriend(id) && !!this.conns.get(id)?.ready; }

  add(code) {
    const { id, token } = parseCode(code);
    if (id === this.id) throw new Error('That is your own code. Send it to your friend and paste theirs here.');
    if (this.isFriend(id)) throw new Error('You are already friends.');
    this.declined.delete(id);
    if (this.requests.has(id)) return this.accept(id);
    this.friends[id] = { name: 'Waiting for them to accept', status: 'outgoing', token };
    this._changed();
    this._dial(id, true);
  }

  accept(id) {
    const req = this.requests.get(id);
    if (!req) return;
    this.requests.delete(id);
    this.friends[id] = { name: req.name, status: 'friend' };
    const c = this.conns.get(id);
    if (c) { c.ready = true; this._accepted(c); }
    this._changed();
    if (c) this._online(id, c); else this._dial(id, true);
  }

  decline(id) {
    this.requests.delete(id);
    this.declined.add(id);
    if (this.declined.size > this.limits.declined) this.declined.delete(this.declined.values().next().value);
    this.conns.get(id)?.socket.destroy();
    this._changed();
  }

  remove(id) {
    delete this.friends[id];
    clearTimeout(this.dialing.get(id)?.timer);
    this.dialing.delete(id);
    this.conns.get(id)?.socket.destroy();
    this._changed();
  }

  rename(name) {
    this.name = name;
    for (const id of this.conns.keys()) this.send(id, { t: 'name', name });
  }

  send(id, msg) {
    const c = this.conns.get(id);
    if (!c?.ready || !this.isFriend(id)) return false;
    return this._raw(c, msg);
  }

  _accepted(c) { this._raw(c, { t: 'accepted', name: this.name, app: this.version }); }

  _raw(c, msg) {
    if (c.socket.destroyed || c.socket.destroying) return false;
    c.socket.write(encode(msg));
    return true;
  }

  _dial(id, now = false) {
    if (this.closed || !this.friends[id]) return;
    const d = this._dialer(id);
    if (d.socket || (d.timer && !now)) return;
    clearTimeout(d.timer);
    d.timer = null;
    if (this.conns.has(id)) return;
    const socket = this.dht.connect(Buffer.from(id, 'hex'), { keyPair: this.keyPair });
    d.socket = socket;
    let c = null;
    socket.once('open', () => { d.lastError = null; });
    socket.once('error', (e) => { d.lastError = e.code || e.message; });
    socket.once('close', () => {
      d.socket = null;
      if (this.dialing.get(id) !== d) return;
      // Getting through is not enough: someone who removed us answers and then hangs up.
      if (!c.ready) d.tries++;
      this.emit('dial-failed', id, d.lastError);
      this._retry(id);
    });
    c = this._attach(socket, true, id);
  }

  _dialer(id) {
    if (!this.dialing.has(id)) this.dialing.set(id, { tries: 0, timer: null, socket: null });
    return this.dialing.get(id);
  }

  _retry(id, ms) {
    if (this.closed || !this.friends[id]) return;
    const d = this._dialer(id);
    if (d.socket || (d.timer && ms === undefined)) return;
    clearTimeout(d.timer);
    d.timer = setTimeout(() => { d.timer = null; this._dial(id); }, ms ?? Math.min(this.wanted.has(id) ? 3000 : 20000, 1500 * 2 ** Math.min(d.tries, 4)));
  }

  _attach(socket, initiator, expected) {
    socket.on('error', () => {});
    const { helloMs, strangers, perSecond, burst, before, after } = this.limits;
    const c = { socket, initiator, ready: false, seen: performance.now(), since: performance.now(), budget: burst, at: performance.now() };
    let id = expected;
    const decoder = new Decoder((m) => {
      const now = performance.now();
      c.budget = Math.min(burst, c.budget + (now - c.at) * perSecond / 1000) - 1;
      c.at = now;
      if (c.budget < 0) throw new Error('Too many messages');
      this._message(id, c, m);
    }, () => (c.ready ? after : before));
    socket.on('data', (chunk) => {
      c.seen = performance.now();
      try { decoder.push(chunk); } catch { socket.destroy(); }
    });
    const opened = () => {
      id = socket.remotePublicKey.toString('hex');
      // Both sides may dial at once. Both keep the connection opened by the lower key. Against
      // an older connection the new one always wins: their app was restarted.
      const old = this.conns.get(id);
      if (!old && !this.friends[id] && [...this.conns.keys()].filter((x) => !this.friends[x]).length >= strangers) { socket.destroy(); return; }
      if (old && old.initiator !== initiator && old.socket !== socket && performance.now() - old.since < 5000) {
        const mineWins = this.id < id;
        if (initiator !== mineWins) { socket.destroy(); return; }
      }
      this.conns.set(id, c);
      if (old) { c.tookOver = old.ready || old.tookOver; old.socket.destroy(); }
      socket.setKeepAlive?.(4000);
      const f = this.friends[id];
      // Anyone can connect, so only people we chose get to see who we are.
      const who = f && { app: this.version, name: this.name };
      c.hurry = setTimeout(() => socket.destroy(), helloMs);
      this._raw(c, { t: 'hello', v: 1, ...who, token: f?.status === 'outgoing' ? f.token : undefined, friend: f?.status === 'friend' });
      c.watch = setInterval(() => {
        if (performance.now() - c.seen > 9000) socket.destroy(); else this._raw(c, { t: 'alive' });
      }, 2500);
    };
    if (initiator) socket.once('open', opened); else opened();
    socket.once('close', () => {
      clearInterval(c.watch);
      clearTimeout(c.hurry);
      if (this.conns.get(id) !== c) return;
      this.conns.delete(id);
      const asked = this.requests.delete(id);
      const was = c.ready || c.tookOver; // online, as far as others know
      if (was) this.emit('offline', id);
      if (was || asked) this._changed();
      this._retry(id, was ? 400 : undefined);
    });
    return c;
  }

  _message(id, c, m) {
    if (this.conns.get(id) !== c) return;
    if (m.t === 'alive') return;
    const f = this.friends[id];
    if (m.t === 'hello') {
      if (c.hello) return;
      c.hello = true;
      clearTimeout(c.hurry);
      const name = str(m.name, 40);
      this._saysVersion(c, m);
      if (f?.status === 'friend') {
        // They sent neither, so they removed us. They are about to hang up.
        if (!m.friend && typeof m.token !== 'string') return;
        // They may have missed our acceptance (their app was closed), so repeat it.
        if (!m.friend) this._accepted(c);
        this._ready(id, c, name);
      } else if (f?.status === 'outgoing' && (m.friend || m.token === this.token)) {
        this.friends[id] = { name: name || 'Friend', status: 'friend' };
        this._accepted(c);
        this._ready(id, c);
      } else if (!f && !this.declined.has(id) && typeof m.token === 'string' && m.token === this.token) {
        this.requests.set(id, { name: name || 'Friend' });
        this._changed();
      } else if (!f) c.socket.destroy(); // a stranger without an invite, or one we declined
      return;
    }
    if (m.t === 'accepted') {
      if (f?.status !== 'outgoing') return;
      this.friends[id] = { name: str(m.name, 40) || 'Friend', status: 'friend' };
      this._saysVersion(c, m);
      this._ready(id, c);
      return;
    }
    if (!c.ready || !this.isFriend(id)) return;
    if (m.t === 'name') { this._named(id, str(m.name, 40)); return; }
    this.emit('message', id, m);
  }

  _named(id, name) {
    const f = this.friends[id];
    if (!name || name === f.name) return;
    f.name = name;
    this._changed();
  }

  _saysVersion(c, m) { if (typeof m.app === 'string' && VERSION.test(m.app)) c.app = m.app; } // 0.2.0 does not say

  _ready(id, c, name) {
    if (name) this.friends[id].name = name;
    c.ready = true;
    this._changed();
    this._online(id, c);
  }

  _online(id, c) {
    this._dialer(id).tries = 0;
    this.emit('online', id);
    if (c.app) this.emit('friend-version', id, c.app);
  }

  _changed() { this.emit('change'); }

  list() {
    return {
      friends: Object.entries(this.friends).map(([id, f]) => ({ id, name: f.name, status: f.status, online: this.online(id), error: this.dialing.get(id)?.lastError || null })),
      requests: [...this.requests].map(([id, r]) => ({ id, name: r.name })),
    };
  }

  async close() {
    this.closed = true;
    for (const d of this.dialing.values()) clearTimeout(d.timer);
    for (const c of this.conns.values()) { clearInterval(c.watch); clearTimeout(c.hurry); c.socket.destroy(); }
    await this.dht.destroy({ force: true });
  }
}

module.exports = { Network, makeCode, parseCode };
