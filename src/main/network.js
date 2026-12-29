'use strict';
// Friends and direct connections. Each install is a key pair; a friend code is the public
// key plus an invite token. HyperDHT finds the peer and punches through both routers, and
// every connection is end-to-end encrypted and authenticated by those keys.
const { EventEmitter } = require('events');
const crypto = require('crypto');
const DHT = require('hyperdht');
const { encode, Decoder, str } = require('./wire');

const PREFIX = 'JAM-';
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
  constructor({ seed, token, name, friends = {}, dht = {} }) {
    super();
    this.keyPair = DHT.keyPair(seed);
    this.id = this.keyPair.publicKey.toString('hex');
    this.token = token;
    this.name = name;
    this.friends = friends;
    this.requests = new Map(); // id -> { name, conn }
    this.conns = new Map(); // id -> { socket, initiator, ready }
    this.dialing = new Map();
    this.dht = new DHT(dht);
    this.closed = false;
  }

  get code() { return makeCode(this.keyPair.publicKey, Buffer.from(this.token, 'hex')); }

  async start() {
    this.server = this.dht.createServer((socket) => this._attach(socket, false));
    await this.server.listen(this.keyPair);
    for (const id of Object.keys(this.friends)) this._dial(id);
  }

  isFriend(id) { return this.friends[id]?.status === 'friend'; }
  online(id) { return this.isFriend(id) && !!this.conns.get(id)?.ready; }

  add(code) {
    const { id, token } = parseCode(code);
    if (id === this.id) throw new Error('That is your own code. Send it to your friend and paste theirs here.');
    if (this.isFriend(id)) throw new Error('You are already friends.');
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
    if (c) { c.ready = true; this._raw(c, { t: 'accepted', name: this.name }); }
    this._changed();
    if (c) this.emit('online', id); else this._dial(id, true);
  }

  decline(id) { this.requests.delete(id); this.conns.get(id)?.socket.destroy(); this._changed(); }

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

  _raw(c, msg) {
    if (c.socket.destroyed || c.socket.destroying) return false;
    c.socket.write(encode(msg));
    return true;
  }

  _dial(id, now = false) {
    if (this.closed || !this.friends[id]) return;
    const d = this.dialing.get(id) || { tries: 0, timer: null, socket: null };
    this.dialing.set(id, d);
    if (d.socket || (d.timer && !now)) return;
    clearTimeout(d.timer);
    d.timer = null;
    if (this.conns.has(id)) return;
    const socket = this.dht.connect(Buffer.from(id, 'hex'), { keyPair: this.keyPair });
    d.socket = socket;
    let opened = false;
    socket.once('open', () => { opened = true; d.tries = 0; d.lastError = null; });
    socket.once('error', (e) => { d.lastError = e.code || e.message; });
    socket.once('close', () => {
      d.socket = null;
      if (this.dialing.get(id) !== d) return;
      if (!opened) d.tries++;
      this.emit('dial-failed', id, d.lastError);
      d.timer = setTimeout(() => { d.timer = null; this._dial(id); }, Math.min(20000, 1500 * 2 ** Math.min(d.tries, 4)));
    });
    this._attach(socket, true, id);
  }

  _attach(socket, initiator, expected) {
    socket.on('error', () => {});
    const c = { socket, initiator, ready: false, seen: Date.now() };
    let id = expected;
    const decoder = new Decoder((m) => this._message(id, c, m));
    socket.on('data', (chunk) => {
      c.seen = Date.now();
      try { decoder.push(chunk); } catch { socket.destroy(); }
    });
    const opened = () => {
      id = socket.remotePublicKey.toString('hex');
      // Both sides may dial at once. Both keep the connection opened by the lower key.
      const old = this.conns.get(id);
      if (old && old.initiator !== initiator && old.socket !== socket) {
        const mineWins = this.id < id;
        if (initiator !== mineWins) { socket.destroy(); return; }
      }
      this.conns.set(id, c);
      if (old) { c.replaces = true; old.socket.destroy(); }
      socket.setKeepAlive?.(4000);
      const f = this.friends[id];
      this._raw(c, { t: 'hello', v: 1, name: this.name, token: f?.status === 'outgoing' ? f.token : undefined, friend: f?.status === 'friend' });
      c.watch = setInterval(() => {
        if (Date.now() - c.seen > 9000) socket.destroy(); else this._raw(c, { t: 'alive' });
      }, 2500);
    };
    if (initiator) socket.once('open', opened); else opened();
    socket.once('close', () => {
      clearInterval(c.watch);
      if (this.conns.get(id) !== c) return;
      this.conns.delete(id);
      this.requests.delete(id);
      if (c.ready) this.emit('offline', id);
      this._changed();
      if (this.friends[id]) setTimeout(() => this._dial(id, true), 400);
    });
  }

  _message(id, c, m) {
    if (this.conns.get(id) !== c) return;
    if (m.t === 'alive') return;
    const f = this.friends[id];
    if (m.t === 'hello') {
      const name = str(m.name, 40) || 'Friend';
      if (f?.status === 'friend') {
        f.name = name;
        // They may have missed our acceptance (their app was closed), so repeat it.
        if (!m.friend) this._raw(c, { t: 'accepted', name: this.name });
        this._ready(id, c);
      } else if (f?.status === 'outgoing' && (m.friend || m.token === this.token)) {
        this.friends[id] = { name, status: 'friend' };
        this._raw(c, { t: 'accepted', name: this.name });
        this._ready(id, c);
      } else if (!f && typeof m.token === 'string' && m.token === this.token) {
        this.requests.set(id, { name });
        this._changed();
      } else if (!f) c.socket.destroy(); // a stranger without an invite
      return;
    }
    if (m.t === 'accepted') {
      if (f?.status === 'outgoing') { this.friends[id] = { name: str(m.name, 40) || 'Friend', status: 'friend' }; this._ready(id, c); }
      return;
    }
    if (!c.ready || !this.isFriend(id)) return;
    if (m.t === 'name') { f.name = str(m.name, 40) || f.name; this._changed(); return; }
    this.emit('message', id, m);
  }

  _ready(id, c) {
    const first = !c.ready;
    c.ready = true;
    this._changed();
    if (first) this.emit('online', id);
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
    for (const c of this.conns.values()) { clearInterval(c.watch); c.socket.destroy(); }
    await this.dht.destroy({ force: true });
  }
}

module.exports = { Network, makeCode, parseCode };
