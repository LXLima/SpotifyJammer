'use strict';
// Playlists: our own, and a friend's over the direct connection. Only accepted friends can
// ask, only for playlists in our library, and only while sharing is switched on.
const { cleanPlaylist, cleanTracks, PLAYLIST, num, str } = require('./wire');
const PAGE = 200;
const FOUND = 40; // songs per search

class Library {
  constructor({ net, room, bridge, store }) {
    Object.assign(this, { net, room, bridge, store, id: 0, waiting: new Map(), serving: new Map(), importing: new Map() });
    room.on('library', (peer, m) => this._message(peer, m));
    net.on?.('offline', (peer) => {
      for (const [id, w] of this.waiting) if (w.peer === peer) { this.waiting.delete(id); clearTimeout(w.timer); w.no(new Error('Your friend went offline.')); }
    });
  }

  async playlists(owner) {
    const list = owner === 'me' ? await this.bridge.call('library') : await this._ask(owner, 'playlists');
    // A DJ only works for the person it belongs to.
    return (Array.isArray(list) ? list : []).slice(0, 5000).map(cleanPlaylist).filter((p) => p && (owner === 'me' || !p.dj));
  }

  async _mine() { return (await this.playlists('me')).filter((p) => !p.dj); }

  // Songs from all of Spotify.
  async search(text) {
    const q = str(text).trim();
    return q ? cleanTracks(await this.bridge.call('search', { q, limit: FOUND }), FOUND) : [];
  }

  async tracks(owner, uri, onProgress = () => {}) {
    if (!PLAYLIST.test(uri)) throw new Error('Unknown playlist');
    const all = [];
    for (let offset = 0, pages = 0; offset < 10000 && pages < 60; pages++) {
      const page = owner === 'me' ? await this.bridge.call('tracks', { uri, offset, limit: PAGE }) : await this._ask(owner, 'tracks', { uri, offset });
      all.push(...cleanTracks(page?.tracks, PAGE));
      const got = Math.floor(num(page?.count, 0, PAGE)); // a peer could send fractions and never finish
      offset += got;
      onProgress(all.length, num(page?.total, 0, 1e6));
      if (!got || offset >= page.total) break;
    }
    return all;
  }

  // Makes a real playlist in our own Spotify. Importing again only adds what is new.
  import(owner, uri, name) {
    const key = `${owner}|${uri}`;
    if (!this.importing.has(key)) this.importing.set(key, this._import(owner, uri, name).finally(() => this.importing.delete(key)));
    return this.importing.get(key); // a second press joins the copy already running
  }

  async _import(owner, uri, name) {
    const theirs = (await this.tracks(owner, uri)).map((t) => t.uri);
    if (!theirs.length) throw new Error('That playlist has no songs that can be copied.');
    const copies = { ...this.store.get('copies') };
    const key = `${owner}|${uri}`;
    let mine = copies[key];
    const have = new Map(); // song -> how many copies we already have
    if (mine) {
      const known = (await this.playlists('me')).some((p) => p.uri === mine);
      if (known) for (const t of await this.tracks('me', mine)) have.set(t.uri, (have.get(t.uri) || 0) + 1);
      else mine = null;
    }
    if (!mine) {
      mine = await this.bridge.call('createPlaylist', { name: str(name, 100) || 'Copied playlist' });
      if (!PLAYLIST.test(mine || '')) throw new Error('Spotify did not create the playlist.');
      this.store.set('copies', { ...copies, [key]: mine });
    }
    // A playlist may repeat a song on purpose, so count copies instead of just looking it up.
    const fresh = theirs.filter((u) => { const n = have.get(u) || 0; have.set(u, n - 1); return n <= 0; });
    for (let i = 0; i < fresh.length; i += 100) await this.bridge.call('addToPlaylist', { uri: mine, uris: fresh.slice(i, i + 100) });
    return { added: fresh.length, total: theirs.length };
  }

  _ask(peer, what, args = {}) {
    return new Promise((ok, no) => {
      const id = ++this.id;
      if (!this.net.send(peer, { t: 'library-req', id, what, ...args })) { no(new Error('Your friend is offline.')); return; }
      const timer = setTimeout(() => { this.waiting.delete(id); no(new Error('Your friend did not answer in time.')); }, 25000);
      this.waiting.set(id, { peer, ok, no, timer });
    });
  }

  async _message(peer, m) {
    if (m.t === 'library-res') {
      const w = this.waiting.get(m.id);
      if (!w || w.peer !== peer) return;
      this.waiting.delete(m.id);
      clearTimeout(w.timer);
      if (m.error) w.no(new Error(str(m.error))); else w.ok(m.data);
      return;
    }
    const reply = (x) => this.net.send(peer, { t: 'library-res', id: num(m.id, 0, 1e9), ...x });
    const busy = this.serving.get(peer) || 0; // each request makes Spotify work
    if (busy >= 3) { reply({ error: 'Still answering the last request. Try again.' }); return; }
    this.serving.set(peer, busy + 1);
    try {
      if (!this.store.get('shareLibrary')) throw new Error('They are not sharing their playlists.');
      if (this.bridge.status !== 'ready') throw new Error('Their Spotify is not open.');
      if (m.what === 'playlists') { this.shared = await this._mine(); reply({ data: this.shared }); return; }
      if (!this.shared) this.shared = await this._mine();
      if (!this.shared.some((p) => p.uri === m.uri)) throw new Error('That playlist is not shared.');
      reply({ data: await this.bridge.call('tracks', { uri: m.uri, offset: num(m.offset, 0, 1e5), limit: PAGE }) });
    } catch (e) { reply({ error: e.message }); } finally {
      const left = this.serving.get(peer) - 1;
      if (left) this.serving.set(peer, left); else this.serving.delete(peer);
    }
  }
}
module.exports = { Library };
