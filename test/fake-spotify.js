'use strict';
// Drop-in replacement for the Spotify bridge, used to drive the real app without Spotify.
const { FakePlayer, track } = require('./fake');
const NAMES = ['Paper Lanterns', 'Low Tide', 'Second Floor', 'Halogen', 'Long Way Round', 'Copper Wire', 'Night Bus'];
const songs = NAMES.map((name, i) => ({ ...track(String.fromCharCode(65 + i), 45000 + i * 9000), name, artists: 'Test Band', album: 'Test Songs' }));
const DJ = 'spotify:playlist:37i9dQZF1EYkqdzj48dyYq';
const MANY = `spotify:playlist:${'M'.repeat(22)}`;
const many = Array.from({ length: 1200 }, (_, i) => ({ ...track(`n${10000 + i}n`), name: `Number ${i + 1}`, artists: 'Test Band' }));
module.exports = class extends FakePlayer {
  constructor() { super({ lag: [20, 60] }); this.status = 'searching'; this.state = null; this.copied = []; globalThis.fakeSpotify = this; }
  start() { this.status = 'ready'; this.list = songs; this._set({ playing: songs[0], paused: false, position: 0 }); this.emit('status', 'ready'); }
  close() { this.stop(); }
  async launch() {}
  playList(tracks, index) { return this.play(tracks.slice(index).map((t) => [...songs, ...many].find((s) => s.uri === t.uri) || t)); }
  playContext(uri, trackUri) { return this.play(songs.slice(songs.findIndex((s) => s.uri === trackUri))); }
  playDj() { return super.playDj([songs[4], songs[5], songs[6]]); }
  async call(name, a) {
    if (name === 'search') { await new Promise((r) => setTimeout(r, 60)); return [...songs, ...many].filter((s) => s.name.toLowerCase().includes(a.q)).slice(0, a.limit); }
    if (name === 'tracks' && a.uri === MANY) { const t = many.slice(a.offset, a.offset + a.limit); return { total: many.length, count: t.length, tracks: t }; }
    if (name === 'library') return [{ uri: `spotify:playlist:${'P'.repeat(22)}`, name: 'Late drives', owner: 'Tester', image: '', count: songs.length }, ...this.copied.map((c) => ({ uri: c.uri, name: c.name, owner: '', image: '', count: c.uris.length })),
      { uri: MANY, name: 'A great many', owner: 'Tester', image: '', count: many.length }, { uri: DJ, name: 'DJ', owner: 'Spotify', image: '', count: 0 }];
    if (name === 'tracks') { const c = this.copied.find((x) => x.uri === a.uri); const t = c ? songs.filter((s) => c.uris.includes(s.uri)) : songs; return { total: t.length, count: t.length, tracks: t }; }
    if (name === 'createPlaylist') { const uri = `spotify:playlist:${'C'.repeat(22)}`; this.copied.push({ uri, name: a.name, uris: [] }); return uri; }
    if (name === 'addToPlaylist') { this.copied.find((x) => x.uri === a.uri).uris.push(...a.uris); return null; }
    if (name === 'lyrics') return null;
    if (name === 'me') return { name: process.env.JAMMER_NAME };
    return null;
  }
};
