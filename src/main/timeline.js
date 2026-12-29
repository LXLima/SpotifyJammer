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
  paused: intent.paused, position: intent.position, at: intent.at, waiting: [],
});

// Returns the new timeline, or null when the change no longer applies (for example two
// people pressed Next together: the second press refers to a song that is already gone).
function applyIntent(tl, intent, from) {
  if (!tl) return ['select', 'advance', 'resume', 'pause', 'seek'].includes(intent.kind) ? fromIntent(intent, from) : null;
  const next = { ...tl, by: from, kind: intent.kind };
  if (intent.kind === 'select') {
    return { ...next, dj: from, track: intent.track, upcoming: intent.upcoming, paused: intent.paused, position: intent.position, at: intent.at };
  }
  if (intent.base !== tl.track.uri) return null;
  switch (intent.kind) {
    case 'advance':
      if (from !== tl.dj) return null;
      return { ...next, track: intent.track, upcoming: intent.upcoming, paused: intent.paused, position: intent.position, at: intent.at };
    case 'skip':
      return { ...next, track: intent.track, upcoming: tl.upcoming.slice(1), paused: intent.paused, position: intent.position, at: intent.at };
    case 'queue':
      return from === tl.dj ? { ...next, upcoming: intent.upcoming } : null;
    default: // pause, resume, seek
      return { ...next, paused: intent.paused, position: intent.position, at: intent.at };
  }
}

module.exports = { positionAt, isPaused, applyIntent };
