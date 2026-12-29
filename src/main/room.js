'use strict';
// A listening session. Whoever starts it orders the changes and provides the shared clock;
// everyone (host included) runs the same Sync against the resulting timeline.
const { EventEmitter } = require('events');
const crypto = require('crypto');
const { Sync } = require('./sync');
const { PeerClock } = require('./clock');
const { applyIntent, positionAt } = require('./timeline');
const { cleanIntent, cleanTimeline, str, num, TRACK } = require('./wire');

class Room extends EventEmitter {
  constructor({ net, player, sync }) {
    super();
    this.net = net;
    this.player = player;
    this.role = null; // 'host' | 'guest'
    this.clocks = new Map();
    this.invites = new Map(); // peer -> room id they invited us to
    this.members = new Map();
    this.sync = sync || new Sync({ player, selfId: net.id, hostNow: () => this.hostNow(), lead: () => this._lead() });
    this.sync.on('intent', (i) => (this.role === 'host' ? this._decide(i, net.id) : this._sendIntent(i)));
    this.sync.on('enqueue', (uris) => (this.role === 'host' ? this._enqueue(uris) : this.net.send(this.host, { t: 'enqueue', uris })));
    this.sync.on('ad', (ad) => (this.role === 'host' ? this._waiting(net.id, ad) : this.net.send(this.host, { t: 'ad', ad })));
    this.sync.on('problem', (p) => { this.problem = p; this.emit('change'); });
    this.sync.on('drift', () => this._report());
    net.on('message', (id, m) => this._message(id, m));
    net.on('online', (id) => this._online(id));
    net.on('offline', (id) => this._offline(id));
    this.pinger = setInterval(() => this._ping(), 1500);
  }

  // Until the host has seen our latest change, its timelines describe the past.
  _sendIntent(i) { this.seq++; this.seqAt = Date.now(); this.net.send(this.host, { t: 'intent', ...i, seq: this.seq }); }
  _sendTimeline(id) { this.net.send(id, { t: 'timeline', ...this.tl, ack: this.members.get(id)?.ack }); }

  _follow(tl) {
    clearTimeout(this.heldTimer);
    const left = 2500 - (Date.now() - this.seqAt);
    if (tl.ack !== undefined && tl.ack < this.seq && left > 0) { this.heldTimer = setTimeout(() => this.role === 'guest' && this.tl && this.sync.setTimeline(this.tl), left); return; }
    this.sync.setTimeline(tl);
  }

  hostNow() { return Date.now() + (this.role === 'guest' ? this._clock(this.host).offset : 0); }
  _clock(id) { if (!this.clocks.has(id)) this.clocks.set(id, new PeerClock()); return this.clocks.get(id); }
  rtt(id) { return this.clocks.get(id)?.rtt ?? null; }
  _peers() { return this.role === 'host' ? [...this.members.keys()] : this.role === 'guest' ? [this.host] : []; }
  // Far enough ahead that a scheduled start reaches everyone before it is due.
  _lead() { return Math.min(500, 90 + Math.max(0, ...this._peers().map((id) => (this.rtt(id) ?? 100) / (this.role === 'host' ? 2 : 1)))); }

  invite(id) {
    if (this.role === 'guest') this.leave();
    if (!this.role) {
      this.role = 'host';
      this.id = crypto.randomBytes(8).toString('hex');
      this.problem = null;
      this.sync.start(null);
    }
    this.invited = new Set(this.invited).add(id);
    this.net.send(id, { t: 'invite', room: this.id });
    this.emit('change');
  }

  join(id) {
    const room = this.invites.get(id);
    if (!room) return;
    this.leave();
    this.invites.delete(id);
    Object.assign(this, { role: 'guest', host: id, id: room, problem: null, started: false, seq: 0, seqAt: 0 });
    this._burst(id);
    this.net.send(id, { t: 'join', room });
    this.emit('change');
  }

  leave() {
    if (!this.role) return;
    if (this.role === 'host') this._broadcast({ t: 'ended', room: this.id });
    else this.net.send(this.host, { t: 'leave', room: this.id });
    this._end();
  }

  _end(note = null) {
    this.role = null; this.host = null; this.id = null; this.invited = null; this.tl = null; this.lost = false;
    clearTimeout(this.lostTimer);
    clearTimeout(this.heldTimer);
    this.members.clear();
    this.sync.stop();
    this.problem = note;
    this.emit('change');
  }

  _broadcast(m) { for (const id of this.members.keys()) this.net.send(id, m); }

  // ---- host: order changes ----

  _decide(intent, from) {
    const now = Date.now();
    const at = Math.min(now + 500, Math.max(now - 5000, intent.at));
    const next = applyIntent(this.tl, { ...intent, at }, from);
    if (!next) { if (from !== this.net.id && this.tl) this._sendTimeline(from); return; }
    this._publish(next);
  }

  _publish(tl) {
    this.rev = (this.rev || 0) + 1;
    this.tl = { ...tl, rev: this.rev };
    for (const id of this.members.keys()) this._sendTimeline(id);
    this.sync.setTimeline(this.tl);
    this.emit('change');
  }

  _waiting(id, on) {
    if (!this.tl) return;
    const has = this.tl.waiting.includes(id);
    if (has === !!on) return;
    const now = Date.now();
    const position = positionAt(this.tl, now);
    const waiting = on ? [...this.tl.waiting, id] : this.tl.waiting.filter((x) => x !== id);
    this._publish({ ...this.tl, kind: 'waiting', position, at: waiting.length ? now : now + this._lead(), waiting });
  }

  _enqueue(uris) {
    if (!this.tl) return;
    if (this.tl.dj === this.net.id) this.player.addToQueue(uris).catch(() => {});
    else this.net.send(this.tl.dj, { t: 'enqueue', uris });
  }

  // ---- messages ----

  _message(id, m) {
    switch (m.t) {
      case 'ping': this.net.send(id, { t: 'pong', a: m.a, b: Date.now() }); return;
      case 'pong': this._clock(id).add(num(m.a, 0, 1e15), num(m.b, 0, 1e15), Date.now()); this._maybeStart(id); return;
      case 'invite':
        this.invites.set(id, str(m.room, 32));
        this.emit('invite', id);
        this.emit('change');
        return;
      case 'join':
        if (this.role !== 'host' || m.room !== this.id || !this.invited?.has(id)) { this.net.send(id, { t: 'ended', room: str(m.room, 32) }); return; }
        this.members.set(id, { drift: null, ack: 0 });
        this._burst(id);
        this.net.send(id, { t: 'welcome', room: this.id });
        if (this.tl) this._sendTimeline(id);
        this._members();
        return;
      case 'ended':
        if (this.invites.get(id) === m.room) this.invites.delete(id);
        if (this.role === 'guest' && id === this.host && m.room === this.id) this._end('The session ended.');
        this.emit('change');
        return;
      case 'library-req': case 'library-res': this.emit('library', id, m); return;
      default:
    }
    if (this.role === 'host' && this.members.has(id)) {
      if (m.t === 'intent') {
        const i = cleanIntent(m);
        if (Number.isFinite(m.seq)) this.members.get(id).ack = m.seq;
        if (i) this._decide(i, id);
      }
      if (m.t === 'ad') this._waiting(id, !!m.ad);
      if (m.t === 'enqueue') { const u = uriList(m.uris); if (u.length) this._enqueue(u); }
      if (m.t === 'status') { this.members.get(id).drift = Number.isFinite(m.drift) ? m.drift : null; this._members(); }
      if (m.t === 'leave') this._drop(id);
    } else if (this.role === 'guest' && id === this.host) {
      if (m.t === 'timeline') {
        const tl = cleanTimeline({ ...m, kind: m.kind === 'waiting' ? 'seek' : m.kind });
        if (tl && (!this.tl || tl.rev >= this.tl.rev)) { this.tl = tl; if (this.started) this._follow(tl); else this._maybeStart(id); this.emit('change'); }
      }
      if (m.t === 'members' && Array.isArray(m.list)) {
        this.members = new Map(m.list.slice(0, 16).map((x) => [str(x.id, 64), { name: str(x.name, 40), drift: Number.isFinite(x.drift) ? x.drift : null }]));
        this.emit('change');
      }
      if (m.t === 'enqueue') { const u = uriList(m.uris); if (u.length) this.player.addToQueue(u).catch(() => {}); }
    }
  }

  _maybeStart(id) {
    if (this.role !== 'guest' || id !== this.host || this.started || !this.tl || !this._clock(id).ready) return;
    this.started = true;
    this.sync.start(this.tl);
    this.emit('change');
  }

  _drop(id) {
    if (!this.members.delete(id)) return;
    if (this.tl) {
      this._waiting(id, false);
      if (this.tl.dj === id) { // their song carries on, now led by the host
        this._publish({ ...this.tl, dj: this.net.id, kind: 'seek' });
      }
    }
    this._members();
  }

  _members() {
    const list = [{ id: this.net.id, name: this.net.name, drift: this.sync.drift }, ...[...this.members].map(([id, x]) => ({ id, name: this.net.friends[id]?.name, drift: x.drift }))];
    this._broadcast({ t: 'members', list });
    this.emit('change');
  }

  _report() {
    const now = Date.now();
    if (now - (this.reported || 0) < 900) return;
    this.reported = now;
    if (this.role === 'guest') this.net.send(this.host, { t: 'status', drift: this.sync.drift });
    else if (this.role === 'host') this._members();
    this.emit('change');
  }

  // ---- connection ----

  _online(id) {
    this.clocks.delete(id);
    this._burst(id);
    if (this.role === 'guest' && id === this.host) { // the link blinked: pick the session back up
      this.lost = false;
      clearTimeout(this.lostTimer);
      this.tl = null; this.started = false; this.seq = 0; this.seqAt = 0;
      clearTimeout(this.heldTimer);
      this.sync.stop();
      this.net.send(id, { t: 'join', room: this.id });
    } else if (this.role === 'host' && this.invited?.has(id)) this.net.send(id, { t: 'invite', room: this.id });
    this.emit('change');
  }

  _offline(id) {
    this.invites.delete(id);
    if (this.role === 'host') this._drop(id);
    if (this.role === 'guest' && id === this.host) {
      this.lost = true;
      this.lostTimer = setTimeout(() => this._end('Lost the connection to your friend.'), 30000);
    }
    this.emit('change');
  }

  _burst(id) { for (let i = 0; i < 12; i++) setTimeout(() => this._pingOne(id), i * 40); }
  _pingOne(id) { this.net.send(id, { t: 'ping', a: Date.now() }); }
  _ping() { for (const id of Object.keys(this.net.friends)) if (this.net.online(id)) this._pingOne(id); }

  close() { clearInterval(this.pinger); this.leave(); }
}

const uriList = (l) => (Array.isArray(l) ? l.slice(0, 50).filter((u) => TRACK.test(u)) : []);

module.exports = { Room };
