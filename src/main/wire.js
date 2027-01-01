'use strict';
// Length-prefixed JSON over an encrypted peer stream, plus validation of what peers send.
const MAX = 4 * 1024 * 1024;

function encode(msg) {
  const body = Buffer.from(JSON.stringify(msg));
  const out = Buffer.allocUnsafe(body.length + 4);
  out.writeUInt32BE(body.length, 0);
  body.copy(out, 4);
  return out;
}

class Decoder {
  // limit() is the largest message we accept right now.
  constructor(onMessage, limit = () => MAX) { Object.assign(this, { onMessage, limit, parts: [], size: 0, need: null }); }
  push(chunk) {
    this.parts.push(chunk);
    this.size += chunk.length;
    for (;;) {
      if (this.need === null) {
        if (this.size < 4) return;
        const len = this._take(4).readUInt32BE(0);
        if (len > this.limit()) throw new Error('Message too large');
        this.need = len;
      }
      if (this.size < this.need) return;
      const body = this._take(this.need);
      this.need = null;
      const msg = JSON.parse(body.toString());
      if (msg && typeof msg === 'object' && typeof msg.t === 'string') this.onMessage(msg);
    }
  }
  // Joins the pieces only once enough of them are here, so a slow drip stays cheap.
  _take(n) {
    const all = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts);
    this.parts = all.length > n ? [all.subarray(n)] : [];
    this.size -= n;
    return all.subarray(0, n);
  }
}

const TRACK = /^spotify:(track|episode):[A-Za-z0-9]{22}$/;
const PLAYLIST = /^spotify:(playlist:[A-Za-z0-9]{22}|user:[^:\s]{1,80}:playlist:[A-Za-z0-9]{22}|collection:tracks)$/;
// Spotify's DJ is made up while it plays, for one person: a playlist without songs.
const DJ = /^spotify:playlist:37i9dQZF1EYkqdzj(48dyYq|8OSOas|dvy3mw|icdiyA|mSSxKE|rzxMWI)$/;
const IMAGE = /^https:\/\/[a-z0-9-]+\.(scdn\.co|spotifycdn\.com)\/[\w\-/.%]+$/;

// RegExp.test turns anything into text first, so an array holding an address would pass.
const is = (re, v) => typeof v === 'string' && re.test(v);
const str = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '');
const num = (v, lo, hi) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo);

function cleanTrack(t) {
  if (!t || !is(TRACK, t.uri)) return null;
  return {
    uri: t.uri, name: str(t.name), artists: str(t.artists), album: str(t.album),
    image: is(IMAGE, t.image) ? t.image : '', duration: num(t.duration, 0, 86400000),
    // Which copy in the queue this is, and whether it was queued by hand. 0.2.0 does not say.
    ...(typeof t.uid === 'string' ? { uid: str(t.uid, 64) } : {}), ...(typeof t.queued === 'boolean' ? { queued: t.queued } : {}),
  };
}
const cleanTracks = (list, max) => (Array.isArray(list) ? list.slice(0, max).map(cleanTrack).filter(Boolean) : []);

const KINDS = ['select', 'advance', 'skip', 'pause', 'resume', 'seek', 'queue'];
function cleanIntent(m) {
  const track = cleanTrack(m.track);
  if (!track || !KINDS.includes(m.kind)) return null;
  return {
    kind: m.kind, track, upcoming: cleanTracks(m.upcoming, 30), paused: !!m.paused,
    position: num(m.position, 0, 86400000), at: num(m.at, 0, 1e15), base: str(m.base, 64),
    turn: str(m.turn, 64) || undefined, baseTurn: str(m.baseTurn, 64) || undefined,
  };
}
function cleanTimeline(m) {
  const base = cleanIntent({ ...m, base: '' });
  if (!base) return null;
  return { ...base, ack: Number.isFinite(m.ack) ? m.ack : undefined, rev: num(m.rev, 0, 1e12), dj: str(m.dj, 64), by: str(m.by, 64), waiting: Array.isArray(m.waiting) ? m.waiting.slice(0, 16).map((x) => str(x, 64)) : [] };
}
const cleanUris = (l) => (Array.isArray(l) ? l.slice(0, 50).filter((u) => is(TRACK, u)) : []);
const cleanEntry = (e) => (e && is(TRACK, e.uri) ? { uri: e.uri, uid: str(e.uid, 64) } : null);
function cleanQueueEdit(m) {
  if (m?.op === 'add') { const uris = cleanUris(m.uris); return uris.length ? { op: 'add', uris } : null; }
  const entry = cleanEntry(m);
  if (!entry) return null;
  if (m.op === 'remove') return { op: 'remove', ...entry };
  if (m.op !== 'move') return null;
  const before = cleanEntry(m.before);
  return before || m.before === null || m.before === undefined ? { op: 'move', ...entry, before } : null;
}
function cleanPlaylist(p) {
  if (!p || !is(PLAYLIST, p.uri)) return null;
  return { uri: p.uri, name: str(p.name), owner: str(p.owner), image: is(IMAGE, p.image) ? p.image : '', count: num(p.count, 0, 1e6), ...(DJ.test(p.uri) && { dj: true }) };
}

// What people can send each other during a song. Anything else a peer sends is not shown.
const REACTIONS = { '❤️': 'Love', '🔥': 'Fire', '😂': 'Laughing', '🤯': 'Mind blown', '😭': 'Crying', '🙌': 'Hands up' };
const isReaction = (e) => typeof e === 'string' && Object.hasOwn(REACTIONS, e);

module.exports = { REACTIONS, isReaction, encode, Decoder, TRACK, PLAYLIST, DJ, IMAGE, is, str, num, cleanTrack, cleanTracks, cleanIntent, cleanTimeline, cleanPlaylist, cleanUris, cleanQueueEdit };
