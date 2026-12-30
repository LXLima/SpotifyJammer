'use strict';
// Drop-in replacement for the Spotify bridge, used to drive the real app without Spotify.
const { FakePlayer, track } = require('./fake');
const NAMES = ['Paper Lanterns', 'Low Tide', 'Second Floor', 'Halogen', 'Long Way Round', 'Copper Wire', 'Night Bus'];
const songs = NAMES.map((name, i) => ({ ...track(String.fromCharCode(65 + i), 45000 + i * 9000), name, artists: 'Test Band', album: 'Test Songs' }));
module.exports = class extends FakePlayer {
  constructor() { super({ lag: [20, 60] }); this.status = 'searching'; this.state = null; this.copied = []; }
  start() { this.status = 'ready'; this.list = songs; this._set({ playing: songs[0], paused: false, position: 0 }); this.emit('status', 'ready'); }
  close() { this.stop(); }
  async launch() {}
  async previous() { this._set({ position: 0 }); }
  playList(tracks, index) { return this.play(tracks.slice(index)); }
  playContext(uri, trackUri) { return this.play(songs.slice(songs.findIndex((s) => s.uri === trackUri))); }
  async call(name, a) {
    if (name === 'library') return [{ uri: `spotify:playlist:${'P'.repeat(22)}`, name: 'Late drives', owner: 'Tester', image: '', count: songs.length }, ...this.copied.map((c) => ({ uri: c.uri, name: c.name, owner: '', image: '', count: c.uris.length }))];
    if (name === 'tracks') { const c = this.copied.find((x) => x.uri === a.uri); const t = c ? songs.filter((s) => c.uris.includes(s.uri)) : songs; return { total: t.length, count: t.length, tracks: t }; }
    if (name === 'createPlaylist') { const uri = `spotify:playlist:${'C'.repeat(22)}`; this.copied.push({ uri, name: a.name, uris: [] }); return uri; }
    if (name === 'addToPlaylist') { this.copied.find((x) => x.uri === a.uri).uris.push(...a.uris); return null; }
    if (name === 'lyrics') return null;
    if (name === 'me') return { name: process.env.JAMMER_NAME };
    return null;
  }
};
