'use strict';
// Playlists: our own, and a friend's over the direct connection. Only accepted friends can
// ask, only for playlists in our library, and only while sharing is switched on.
const { cleanPlaylist, cleanTracks, PLAYLIST, num, str } = require('./wire');
const PAGE = 200;

class Library {
  constructor({ net, room, bridge, store }) {
    Object.assign(this, { net, room, bridge, store, id: 0, waiting: new Map() });
    room.on('library', (peer, m) => this._message(peer, m));
  }

  async playlists(owner) {
    const list = owner === 'me' ? await this.bridge.call('library') : await this._ask(owner, 'playlists');
    return (Array.isArray(list) ? list : []).slice(0, 5000).map(cleanPlaylist).filter(Boolean);
  }

  async tracks(owner, uri, onProgress = () => {}) {
    if (!PLAYLIST.test(uri)) throw new Error('Unknown playlist');
    const all = [];
    for (let offset = 0; offset < 10000;) {
      const page = owner === 'me' ? await this.bridge.call('tracks', { uri, offset, limit: PAGE }) : await this._ask(owner, 'tracks', { uri, offset });
      all.push(...cleanTracks(page?.tracks, PAGE));
      const got = num(page?.count, 0, PAGE);
      offset += got;
      onProgress(all.length, num(page?.total, 0, 1e6));
      if (!got || offset >= page.total) break;
    }
    return all;
  }

  // Makes a real playlist in our own Spotify. Importing again only adds what is new.
  async import(owner, uri, name) {
    const theirs = [...new Set((await this.tracks(owner, uri)).map((t) => t.uri))];
    if (!theirs.length) throw new Error('That playlist has no songs that can be copied.');
    const copies = { ...this.store.get('copies') };
    const key = `${owner}|${uri}`;
    let mine = copies[key];
    let have = new Set();
    if (mine) {
      const known = (await this.playlists('me')).some((p) => p.uri === mine);
      if (known) have = new Set((await this.tracks('me', mine)).map((t) => t.uri)); else mine = null;
    }
    if (!mine) {
      mine = await this.bridge.call('createPlaylist', { name: str(name, 100) || 'Copied playlist' });
      if (!PLAYLIST.test(mine || '')) throw new Error('Spotify did not create the playlist.');
      this.store.set('copies', { ...copies, [key]: mine });
    }
    const fresh = theirs.filter((u) => !have.has(u));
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
    const reply = (x) => this.net.send(peer, { t: 'library-res', id: m.id, ...x });
    try {
      if (!this.store.get('shareLibrary')) throw new Error('They are not sharing their playlists.');
      if (this.bridge.status !== 'ready') throw new Error('Their Spotify is not open.');
      if (m.what === 'playlists') { this.shared = await this.playlists('me'); reply({ data: this.shared }); return; }
      if (!this.shared) this.shared = await this.playlists('me');
      if (!this.shared.some((p) => p.uri === m.uri)) throw new Error('That playlist is not shared.');
      reply({ data: await this.bridge.call('tracks', { uri: m.uri, offset: num(m.offset, 0, 1e5), limit: PAGE }) });
    } catch (e) { reply({ error: e.message }); }
  }
}
module.exports = { Library };
