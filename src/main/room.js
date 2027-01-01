'use strict';
// A listening session. Whoever starts it orders the changes and provides the shared clock;
// everyone (host included) runs the same Sync against the resulting timeline.
const { EventEmitter } = require('events');
const crypto = require('crypto');
const { Sync } = require('./sync');
const { PeerClock } = require('./clock');
const { applyIntent, positionAt } = require('./timeline');
const { cleanIntent, cleanTimeline, cleanQueueEdit, cleanUris, isReaction, str, num } = require('./wire');

const SAME_ADD = 3000; // two people queueing one song this close together mean the same thing
const REACTIONS_A_SECOND = 12; // from one person, the rest is dropped
const PATIENCE = 30 * 60000; // how long a lost connection may take to come back

class Room extends EventEmitter {
  // patience() says how long a guest keeps trying to get back to a host they lost.
  constructor({ net, player, sync, patience = () => PATIENCE }) {
    super();
    this.net = net;
    this.patience = patience;
    this.player = player;
    this.role = null; // 'host' | 'guest'
    this.clocks = new Map();
    this.invites = new Map(); // peer -> room id they invited us to
    this.members = new Map();
    this.away = new Map(); // host: who lost the connection without leaving -> since when
    this.sync = sync || new Sync({ player, selfId: net.id, hostNow: () => this.hostNow(), lead: () => this._lead() });
    this.sync.on('intent', (i) => (this.role === 'host' ? this._decide(i, net.id) : this._sendIntent(i)));
    this.sync.on('enqueue', (uris) => this._add(uris, net.id));
    this.sync.on('added', (uris) => { const now = Date.now(); for (const u of uris) if (!(now - this.adds.get(u)?.at < SAME_ADD)) this.adds.set(u, { by: net.id, at: now }); });
    this.sync.on('closed', () => this._readiness());
    this.sync.on('ad', (ad) => (this.role === 'host' ? this._waiting(net.id, ad) : this.net.send(this.host, { t: 'ad', ad })));
    this.sync.on('problem', (p) => { this.problem = p; this.emit('change'); });
    this.sync.on('drift', () => this._report());
    this.adds = new Map(); // song -> who queued it last, and when
    this.reacted = new Map(); // who -> when, during the last second
    this.isReady = this._playerReady();
    this._onStatus = () => this._readiness();
    player.on?.('status', this._onStatus);
    net.on('message', (id, m) => this._message(id, m));
    net.on('online', (id) => this._online(id));
    net.on('offline', (id) => this._offline(id));
    this.pinger = setInterval(() => this._ping(), 1500);
  }

  // Until the host has seen our latest change, its timelines describe the past.
  _sendIntent(i) {
    this.seq++;
    this.seqAt = Date.now();
    if (['pause', 'resume', 'seek'].includes(i.kind)) this.unheard = { ...i, seq: this.seq }; // until the host confirms it
    else if (i.kind !== 'queue') this.unheard = null;
    this.net.send(this.host, { t: 'intent', ...i, seq: this.seq });
  }
  _sendTimeline(id) { this.net.send(id, { t: 'timeline', ...this.tl, ack: this.members.get(id)?.ack }); }

  _follow(tl) {
    clearTimeout(this.heldTimer);
    if (tl.ack >= this.unheard?.seq) this.unheard = null;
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
    Object.assign(this, { role: 'guest', host: id, id: room, problem: null, started: false, welcomed: Infinity, seq: 0, seqAt: 0, unheard: null });
    this._burst(id);
    this._sendJoin();
    this.emit('change');
  }
  _sendJoin() {
    this.net.send(this.host, { t: 'join', room: this.id });
    if (!this._playerReady()) this._sendStatus();
  }

  leave() {
    if (!this.role) return;
    if (this.role === 'host') for (const id of new Set([...this.members.keys(), ...this.invited])) this.net.send(id, { t: 'ended', room: this.id });
    else this.net.send(this.host, { t: 'leave', room: this.id });
    this._end();
  }

  _end(note = null) {
    this.role = null; this.host = null; this.id = null; this.invited = null; this.tl = null; this.lost = false;
    clearTimeout(this.lostTimer);
    clearTimeout(this.heldTimer);
    clearTimeout(this.membersTimer);
    this.membersTimer = null;
    this.adds.clear();
    this.reacted.clear();
    this.members.clear();
    this.away.clear();
    this.net.wanted?.clear();
    this.sync.stop();
    this.problem = note;
    this.emit('change');
  }

  _broadcast(m) { for (const id of this.members.keys()) this.net.send(id, m); }

  // ---- host: order changes ----

  _decide(intent, from) {
    const now = Date.now();
    const at = Math.min(now + 500, Math.max(now - 5000, intent.at));
    const next = applyIntent(this.tl, { ...intent, at, turn: intent.turn || `h${(this.rev || 0) + 1}` }, from);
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

  // ---- queue: the DJ's Spotify owns it, so every change ends up there ----

  // Songs somebody queued. Sent as 0.2.0 sends them, so that it can still take part. With
  // again, they saw that the song is in there already and want it once more.
  _add(uris, by, again = false) {
    if (this.role === 'guest' && !this.sync.isDj) return this.net.send(this.host, { t: 'enqueue', uris, again });
    if (!this.tl) return false;
    const now = Date.now();
    for (const [u, a] of this.adds) if (now - a.at > SAME_ADD) this.adds.delete(u);
    const wanted = uris.filter((u) => { const a = this.adds.get(u); return again || !a || a.by === by; });
    for (const u of wanted) this.adds.set(u, { by, at: now });
    if (!wanted.length) return true;
    if (this.sync.isDj) { this.sync.edit({ op: 'add', uris: wanted }); return true; }
    return this.net.send(this.tl.dj, { t: 'enqueue', uris: wanted, again });
  }

  // { op: 'remove', uri, uid } | { op: 'move', uri, uid, before } | { op: 'add', uris }.
  // Returns false when it could not be sent.
  editQueue(edit) {
    if (!this.role || !this.sync.tl) return false;
    if (edit.op === 'add') return this._add(edit.uris, this.net.id, this.sync.tl.upcoming.some((t) => edit.uris.includes(t.uri)));
    if (this.sync.isDj) { this.sync.edit(edit); return true; }
    return this.net.send(this.role === 'host' ? this.tl.dj : this.host, { t: 'queue-edit', ...edit });
  }

  // Before 0.3.0 the DJ's app did not say which entry is which. An entry that was only just
  // added has an empty uid for a moment, which is something else.
  queueEditable() {
    const list = this.sync.isDj ? [] : (this.sync.tl || this.tl)?.upcoming || [];
    return !list.length || list.some((t) => typeof t.uid === 'string') ? { ok: true } : { ok: false, reason: 'Your friend needs SpotifyJammer 0.3.0 to change the queue.' };
  }

  // ---- reactions: shown when they arrive, and kept nowhere ----

  react(e) {
    if (!this.role || this.lost || !this._peers().length || !this._mayReact(e, this.net.id)) return false;
    if (this.role === 'host') this._broadcast({ t: 'react', e, by: this.net.id }); else this.net.send(this.host, { t: 'react', e });
    return true;
  }
  _mayReact(e, by) {
    if (!isReaction(e)) return false;
    const now = Date.now();
    const recent = (this.reacted.get(by) || []).filter((at) => now - at < 1000);
    if (recent.length >= REACTIONS_A_SECOND) return false;
    this.reacted.set(by, [...recent, now]);
    return true;
  }

  // ---- whose Spotify is open ----

  _playerReady() { return !this.player.status || this.player.status === 'ready'; }
  _canPlay(id) { return id === this.net.id ? this._playerReady() : this.members.get(id)?.ready !== false; }
  _sendStatus() { this.net.send(this.host, { t: 'status', drift: this.sync.drift ?? null, ready: this._playerReady() }); }
  _readiness() {
    const was = this.isReady;
    this.isReady = this._playerReady();
    if (this.role === 'host' && !this.isReady) this._handOver(this.net.id);
    if (!this.role || was === this.isReady) return;
    if (this.role === 'guest') this._sendStatus(); else this._members();
    this.emit('change');
  }

  // The one who leads can no longer play. The song carries on, led by someone who can.
  _handOver(id) {
    if (this.tl?.dj !== id) return;
    const next = [this.net.id, ...this.members.keys()].find((x) => x !== id && this._canPlay(x));
    if (next) { this._publish({ ...this.tl, dj: next, kind: 'seek' }); return; }
    const now = Date.now();
    const dj = this.members.has(id) ? id : this.net.id;
    // Nobody is listening: hold the song here until someone is back.
    if (!this.tl.paused && !this.player.state) this._publish({ ...this.tl, dj, kind: 'pause', paused: true, position: positionAt(this.tl, now), at: now });
    else if (dj !== id) this._publish({ ...this.tl, dj, kind: 'seek' });
  }

  // ---- messages ----

  _message(id, m) {
    switch (m.t) {
      case 'ping': this.net.send(id, { t: 'pong', a: m.a, b: Date.now() }); return;
      case 'pong': this._clock(id).add(num(m.a, 0, 1e15), num(m.b, 0, 1e15), Date.now()); this._maybeStart(id); return;
      case 'invite':
        if (this.role === 'guest' && id === this.host && m.room === this.id) return; // we are in it; the link only blinked
        this.invites.set(id, str(m.room, 32));
        // We invited each other. Somebody has to be the guest, and both apps pick the same one.
        if (this.role === 'host' && this.invited.has(id) && !this.members.size && this.net.id > id) { this.join(id); return; }
        this.emit('invite', id);
        this.emit('change');
        return;
      case 'join':
        if (this.role !== 'host' || m.room !== this.id || !this.invited?.has(id)) { this.net.send(id, { t: 'ended', room: str(m.room, 32) }); return; }
        if (this.members.has(id)) { // their link blinked and ours did not: only they need to hear from us
          this.members.get(id).ack = 0;
          this.net.send(id, { t: 'welcome', room: this.id });
          if (this.tl) this._sendTimeline(id);
          return;
        }
        this.members.set(id, { drift: null, ack: 0, ready: true });
        this.away.delete(id);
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
        if (i) this._decide(i, id); else if (this.tl) this._sendTimeline(id); // we will not follow, so they have to come back
      }
      if (m.t === 'ad') this._waiting(id, !!m.ad);
      if (m.t === 'enqueue') { const u = cleanUris(m.uris); if (u.length) this._add(u, id, m.again === true); }
      if (m.t === 'queue-edit') this._relayEdit(cleanQueueEdit(m), id);
      if (m.t === 'status') {
        const x = this.members.get(id);
        x.drift = Number.isFinite(m.drift) ? m.drift : null;
        if (typeof m.ready === 'boolean') x.ready = m.ready;
        if (!x.ready) this._handOver(id);
        this._members();
      }
      if (m.t === 'react' && this._mayReact(m.e, id)) {
        for (const other of this.members.keys()) if (other !== id) this.net.send(other, { t: 'react', e: m.e, by: id });
        this.emit('reaction', m.e, id);
      }
      if (m.t === 'leave') { this.invited.delete(id); this._drop(id); }
    } else if (this.role === 'guest' && id === this.host) {
      if (m.t === 'welcome') this.welcomed = Date.now();
      if (m.t === 'timeline') {
        const tl = cleanTimeline({ ...m, kind: m.kind === 'waiting' ? 'seek' : m.kind });
        if (tl && (!this.tl || tl.rev >= this.tl.rev)) { this.tl = tl; if (this.started) this._follow(tl); else this._maybeStart(id); this.emit('change'); }
      }
      if (m.t === 'members' && Array.isArray(m.list)) {
        this.members = new Map(m.list.slice(0, 16).filter(Boolean).map((x) => [str(x.id, 64), { name: str(x.name, 40), drift: Number.isFinite(x.drift) ? x.drift : null, ready: x.ready !== false }]));
        this.emit('change');
      }
      if (m.t === 'react') { const by = this.members.has(m.by) ? m.by : id; if (by !== this.net.id && this._mayReact(m.e, by)) this.emit('reaction', m.e, by); }
      if (m.t === 'enqueue') { const u = cleanUris(m.uris); if (u.length && this.sync.isDj) this._add(u, id, m.again === true); }
      if (m.t === 'queue-edit') { const e = cleanQueueEdit(m); if (e && this.sync.isDj) this.editQueue(e); }
    }
  }

  _relayEdit(e, by) {
    if (!e || !this.tl) return;
    if (e.op === 'add') this._add(e.uris, by); else if (this.tl.dj !== by) this.editQueue(e);
  }

  _maybeStart(id) {
    if (this.role !== 'guest' || id !== this.host || this.started || !this._clock(id).ready) return;
    // The timeline comes right behind the welcome. Without one the host has nothing on yet, and
    // whoever plays something first begins.
    if (!this.tl && !(Date.now() - this.welcomed > 300)) return;
    this.started = true;
    this.sync.start(this.tl);
    // Something pressed while the link was down still counts, if the song is still on.
    const late = this.unheard;
    this.unheard = null;
    if (late && late.base === this.tl?.track.uri) this.sync.redo(late);
    this.emit('change');
  }

  _drop(id) {
    if (!this.members.delete(id)) return;
    if (this.tl) {
      this._waiting(id, false);
      this._handOver(id);
    }
    this._members();
  }

  // At most once a second: anyone in the session can set this off.
  _members() {
    this.emit('change');
    if (this.membersTimer) return;
    const wait = (this.membersAt || 0) + 1000 - Date.now();
    if (wait > 0) this.membersTimer = setTimeout(() => { this.membersTimer = null; if (this.role === 'host') this._sendMembers(); }, wait);
    else this._sendMembers();
  }
  _sendMembers() {
    this.membersAt = Date.now();
    const list = [{ id: this.net.id, name: this.net.name, drift: this.sync.drift, ready: this._playerReady() }, ...[...this.members].map(([id, x]) => ({ id, name: this.net.friends[id]?.name, drift: x.drift, ready: x.ready }))];
    this._broadcast({ t: 'members', list });
  }

  _report() {
    const now = Date.now();
    if (now - (this.reported || 0) < 900) return;
    this.reported = now;
    if (this.role === 'guest') this._sendStatus();
    else if (this.role === 'host') this._members();
    this.emit('change');
  }

  // ---- connection ----

  _online(id) {
    this.net.wanted?.delete(id);
    this.clocks.delete(id);
    this._burst(id);
    if (this.role === 'guest' && id === this.host) { // pick the session back up, wherever it is by now
      this.lost = false;
      clearTimeout(this.lostTimer);
      this.tl = null; this.started = false; this.welcomed = Infinity; this.seq = 0; this.seqAt = 0;
      clearTimeout(this.heldTimer);
      this.sync.stop({ keep: true });
      this._sendJoin();
    } else if (this.role === 'host' && this.invited?.has(id)) this.net.send(id, { t: 'invite', room: this.id });
    this.emit('change');
  }

  _offline(id) {
    this.invites.delete(id);
    if (this.role === 'host' && this.members.has(id)) {
      this.away.set(id, Date.now());
      this.net.wanted?.add(id);
      this._drop(id);
    }
    if (this.role === 'guest' && id === this.host) {
      this.lost = true;
      this.net.wanted?.add(id);
      clearTimeout(this.lostTimer);
      this.lostTimer = setTimeout(() => this._end('Lost the connection to your friend.'), this.patience());
      this._goAlone();
    }
    this.emit('change');
  }

  // Until the host is back we lead ourselves, so the music goes on and every button works.
  _goAlone() {
    const { tl } = this.sync;
    if (!tl) return;
    const waiting = tl.waiting.filter((id) => id === this.net.id);
    const freed = tl.waiting.length > 0 && !waiting.length; // we were only waiting for them
    this.sync.setTimeline({ ...tl, dj: this.net.id, kind: 'seek', waiting, at: freed ? this.hostNow() + this._lead() : tl.at });
  }
  // Who we are waiting for as the host. After a while they are simply gone.
  lostFriends() { return [...this.away].filter(([id, since]) => this.net.friends[id] && Date.now() - since < PATIENCE).map(([id]) => id); }

  _burst(id) { for (let i = 0; i < 12; i++) setTimeout(() => this._pingOne(id), i * 40); }
  _pingOne(id) { this.net.send(id, { t: 'ping', a: Date.now() }); }
  _ping() { for (const id of Object.keys(this.net.friends)) if (this.net.online(id)) this._pingOne(id); }

  close() { clearInterval(this.pinger); this.player.off?.('status', this._onStatus); this.leave(); }
}

module.exports = { Room };
