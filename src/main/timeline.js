'use strict';
// The shared timeline: "track X was at position P at host time T". Pure functions only.
const isPaused = (tl) => tl.paused || tl.waiting.length > 0;

function positionAt(tl, t) {
  if (isPaused(tl)) return tl.position;
  const p = tl.position + Math.max(0, t - tl.at);
  return tl.track.duration ? Math.min(p, tl.track.duration) : p;
}

const fromIntent = (intent, from) => ({
  rev: 0, dj: from, by: from, kind: intent.kind, track: intent.track, upcoming: intent.upcoming,
  paused: intent.paused, position: intent.position, at: intent.at, turn: intent.turn, waiting: [],
});

// Where an entry is in a queue. The same song can be in there twice, so the uid decides. An
// entry without one (Spotify hands it out a moment later) is only certain if it is the only copy.
function indexOf(list, e) {
  if (e.uid) return list.findIndex((t) => t.uri === e.uri && t.uid === e.uid);
  const at = list.findIndex((t) => t.uri === e.uri);
  return list.some((t, i) => i > at && t.uri === e.uri) ? -1 : at;
}

// Returns the new timeline, or null when the change no longer applies (for example two
// people pressed Next together: the second press refers to a song that is already gone).
// `turn` names one play of a song, because a queue can hold the same song twice in a row.
// `ended` is the song that just finished by itself.
function applyIntent(tl, intent, from) {
  if (!tl) return ['select', 'advance', 'resume', 'pause', 'seek'].includes(intent.kind) ? fromIntent(intent, from) : null;
  const { kind, turn, paused, position, at } = intent;
  const next = { ...tl, by: from, kind };
  if (kind === 'select') return { ...next, dj: from, track: intent.track, upcoming: intent.upcoming, turn, paused, position, at, ended: '' };
  const again = tl.track.uri === ((kind === 'advance' || kind === 'skip') ? intent.track.uri : tl.ended);
  const other = again && tl.turn && intent.baseTurn && tl.turn !== intent.baseTurn; // meant for the previous play of this same song
  if (intent.base !== tl.track.uri || other) {
    // A pause pressed just as the song ended is still meant.
    return kind === 'pause' && tl.ended === intent.base && at - tl.at < 1500 ? { ...next, paused: true, position: positionAt(tl, at), at } : null;
  }
  switch (kind) {
    case 'advance':
      if (from !== tl.dj) return null;
      return { ...next, track: intent.track, upcoming: intent.upcoming, turn, paused: tl.paused || paused, position, at, ended: tl.track.uri };
    case 'skip': {
      const to = { ...next, turn, paused, position, at, ended: '' };
      if (!tl.upcoming.length) return { ...to, track: intent.track };
      // Someone may have edited the queue in the meantime: keep what they put in front, and
      // do not bring back a song they took out.
      let i = indexOf(tl.upcoming, intent.track);
      if (i < 0) i = Math.max(0, tl.upcoming.findIndex((t) => t.uri === intent.track.uri));
      return { ...to, track: tl.upcoming[i], upcoming: tl.upcoming.filter((_, k) => k !== i) };
    }
    case 'queue':
      return from === tl.dj ? { ...next, upcoming: intent.upcoming } : null;
    case 'seek': // may cross someone's pause, which must hold
      return { ...next, position, at };
    default: // pause, resume
      return { ...next, paused, position, at };
  }
}

// A queue edit on a plain list. Returns null when the entry it talks about is gone.
function applyEdit(list, edit) {
  const out = [...list];
  const hand = () => { const i = out.findIndex((t) => !t.queued); return i < 0 ? out.length : i; };
  if (edit.op === 'add') {
    out.splice(hand(), 0, ...edit.uris.map((uri) => ({ uri, name: '', artists: '', album: '', image: '', duration: 0, uid: '', queued: true })));
    return out;
  }
  const i = indexOf(out, edit);
  if (i < 0) return null;
  const [entry] = out.splice(i, 1);
  if (edit.op === 'remove') return out;
  const to = edit.before ? indexOf(out, edit.before) : hand();
  if (to < 0) return null;
  out.splice(to, 0, { ...entry, queued: edit.before ? !!out[to].queued : to > 0 });
  return out;
}

module.exports = { positionAt, isPaused, applyIntent, applyEdit, indexOf };
