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
  constructor(onMessage) { this.buf = Buffer.alloc(0); this.onMessage = onMessage; }
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32BE(0);
      if (len > MAX) throw new Error('Message too large');
      if (this.buf.length < len + 4) return;
      const body = this.buf.subarray(4, len + 4);
      this.buf = this.buf.subarray(len + 4);
      const msg = JSON.parse(body.toString());
      if (msg && typeof msg === 'object' && typeof msg.t === 'string') this.onMessage(msg);
    }
  }
}

const TRACK = /^spotify:(track|episode):[A-Za-z0-9]{22}$/;
const PLAYLIST = /^spotify:(playlist:[A-Za-z0-9]{22}|user:[^:\s]{1,80}:playlist:[A-Za-z0-9]{22}|collection:tracks)$/;
const IMAGE = /^https:\/\/[a-z0-9-]+\.(scdn\.co|spotifycdn\.com)\/[\w\-/.%]+$/;

const str = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '');
const num = (v, lo, hi) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo);

function cleanTrack(t) {
  if (!t || !TRACK.test(t.uri)) return null;
  return {
    uri: t.uri, name: str(t.name), artists: str(t.artists), album: str(t.album),
    image: IMAGE.test(t.image) ? t.image : '', duration: num(t.duration, 0, 86400000),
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
  };
}
function cleanTimeline(m) {
  const base = cleanIntent({ ...m, base: '' });
  if (!base) return null;
  return { ...base, ack: Number.isFinite(m.ack) ? m.ack : undefined, rev: num(m.rev, 0, 1e12), dj: str(m.dj, 64), by: str(m.by, 64), waiting: Array.isArray(m.waiting) ? m.waiting.slice(0, 16).map((x) => str(x, 64)) : [] };
}
function cleanPlaylist(p) {
  if (!p || !PLAYLIST.test(p.uri)) return null;
  return { uri: p.uri, name: str(p.name), owner: str(p.owner), image: IMAGE.test(p.image) ? p.image : '', count: num(p.count, 0, 1e6) };
}

module.exports = { encode, Decoder, TRACK, PLAYLIST, IMAGE, str, num, cleanTrack, cleanTracks, cleanIntent, cleanTimeline, cleanPlaylist };
