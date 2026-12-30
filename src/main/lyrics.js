'use strict';
// Lyrics for the song on screen, always from this person's own Spotify. They stay in memory:
// never written to disk, logged, or sent to a friend.
const { TRACK, num } = require('./wire');

const KEEP = 20;
const NONE_FOR = 60000; // ask again after a minute, in case Spotify had simply not loaded them yet

class Lyrics {
  constructor({ bridge, enabled = () => true, timeout = 8000, now = Date.now }) {
    Object.assign(this, { bridge, enabled, timeout, now, cache: new Map(), asking: new Map() });
  }

  async get(uri) {
    if (typeof uri !== 'string' || !TRACK.test(uri) || !uri.startsWith('spotify:track:') || !this._on()) return null;
    const hit = this.cache.get(uri);
    if (hit && (hit.value || this.now() < hit.until)) { this._keep(uri, hit); return hit.value; }
    if (!this.asking.has(uri)) this.asking.set(uri, this._ask(uri).finally(() => this.asking.delete(uri)));
    const value = await this.asking.get(uri);
    return this.enabled() ? value : null; // switched off while we waited
  }

  _on() { return !!this.enabled() && this.bridge.status === 'ready'; }

  async _ask(uri) {
    let timer;
    const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error('Spotify took too long to send the lyrics. Try again.')), this.timeout); });
    try {
      const value = cleanLyrics(await Promise.race([this.bridge.lyrics(uri), late]));
      this._keep(uri, { value, until: this.now() + NONE_FOR });
      return value;
    } finally { clearTimeout(timer); }
  }

  // Most recently used last, so the first one is the one to forget.
  _keep(uri, entry) {
    this.cache.delete(uri);
    this.cache.set(uri, entry);
    if (this.cache.size > KEEP) this.cache.delete(this.cache.keys().next().value);
  }
}

const cleanText = (v, max) => (typeof v === 'string' ? v : '').replace(/[\t\r\n\u2028\u2029]+/g, ' ').replace(/\p{Cc}/gu, '').trim()
  .slice(0, max).replace(/[\uD800-\uDBFF]$/, ''); // do not leave half an emoji at the cut

function cleanLyrics(raw) {
  if (!raw || !Array.isArray(raw.lines)) return null;
  const synced = raw.synced !== false && raw.lines.some((l) => Number.isFinite(l?.at) && l.at > 0);
  let last = 0; // a line without a time goes along with the one before it
  const all = raw.lines.filter((l) => l && typeof l === 'object').map((l) => {
    if (synced && Number.isFinite(l.at)) last = num(l.at, 0, 864e5);
    return { at: last, text: cleanText(l.text, 300) };
  });
  const lines = all.sort((a, b) => a.at - b.at).filter((l, i) => l.text || !i || all[i - 1].text).slice(0, 1000);
  return lines.some((l) => l.text) ? { synced, provider: cleanText(raw.provider, 100), lines } : null;
}

// The line being sung at this position, or -1 before the first. Only meaningful for synced lyrics.
function lineAt(lines, position) {
  let lo = 0;
  let hi = lines?.length || 0;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].at <= position) lo = mid + 1; else hi = mid;
  }
  return Number.isFinite(position) ? lo - 1 : -1;
}

module.exports = { Lyrics, cleanLyrics, lineAt };
