'use strict';
// Runs inside the Spotify desktop client's own page (as text, over the local debugging
// connection). It finds the client's player, queue and playlist services and exposes the
// few calls we need. Nothing on disk is changed; closing Spotify removes it.
module.exports = function inject() {
  if (window.__jam) window.__jam.dispose();

  const findPlatform = () => {
    const seen = new Set();
    for (const el of [document.getElementById('main'), document.body, ...document.body.children]) {
      if (!el) continue;
      const key = Object.keys(el).find((k) => k.startsWith('__reactContainer$'));
      if (!key) continue;
      const stack = [el[key]];
      while (stack.length && seen.size < 60000) {
        const f = stack.pop();
        if (!f || seen.has(f)) continue;
        seen.add(f);
        const p = f.memoizedProps;
        if (p && typeof p === 'object') {
          if (typeof p.platform?.getRegistry === 'function') return p.platform.getRegistry();
          if (typeof p.registry?.resolve === 'function') return p.registry;
        }
        if (f.sibling) stack.push(f.sibling);
        if (f.child) stack.push(f.child);
        if (f.stateNode?.current && f.stateNode.current !== f) stack.push(f.stateNode.current);
      }
    }
    return null;
  };
  const registry = findPlatform();
  if (!registry) return 'not-ready';
  const api = (name) => registry.resolve(Symbol.for(name));
  let player;
  try { player = api('PlayerAPI'); } catch { return 'not-ready'; }

  const image = (list) => {
    const url = (list || []).map((i) => i?.url || '').find(Boolean) || '';
    return url.startsWith('spotify:image:') ? `https://i.scdn.co/image/${url.slice(14)}` : url;
  };
  const track = (t) => t?.uri && {
    uri: t.uri, name: t.name || '', artists: (t.artists || []).map((a) => a.name).filter(Boolean).join(', ') || t.show?.name || '',
    album: t.album?.name || '', image: image(t.album?.images?.length ? t.album.images : t.images), duration: t.duration?.milliseconds || 0,
  };
  const playable = (t) => /^spotify:(track|episode):/.test(t?.uri || '');

  const snap = () => {
    const s = player.getState();
    if (!s?.item) return { track: null, paused: true, position: 0, ts: Date.now(), upcoming: [], queued: [], ad: false, buffering: false };
    const q = player.getQueue() || {};
    const ts = Date.now();
    const paused = !!s.isPaused;
    const queued = (q.queued || []).filter(playable);
    return {
      track: track(s.item), paused, ts,
      position: s.positionAsOfTimestamp + (paused || s.isBuffering ? 0 : (ts - s.timestamp) * (s.speed || 1)),
      upcoming: [...queued, ...(q.nextUp || []).filter(playable)].slice(0, 30).map(track),
      queued: queued.map((t) => t.uri),
      ad: s.item.type === 'ad' || s.item.uri.startsWith('spotify:ad:'),
      buffering: !!s.isBuffering,
    };
  };
  const push = () => { try { window.__jamEmit?.(JSON.stringify(snap())); } catch (e) { console.warn('jam', e); } };
  const events = player.getEvents();
  events.addListener('update', push);
  events.addListener('queue_update', push);

  const origin = { featureIdentifier: 'spotifyjammer', referrerIdentifier: 'spotifyjammer' };
  const flat = (items) => (items || []).flatMap((i) => (i.type === 'folder' ? flat(i.items) : [i]));
  const items = (uris) => uris.map((uri) => ({ uri }));

  const calls = {
    snap,
    play: ({ uris, index = 0, position = 0, paused = false }) => player.play(
      { uri: uris[index], pages: [{ items: items(uris) }] }, origin,
      { skipTo: { index }, seekTo: Math.max(0, Math.round(position)), paused, shuffle: false, repeat: 0 }),
    playContext: ({ uri, trackUri }) => player.play({ uri }, origin, trackUri ? { skipTo: { uri: trackUri } } : {}),
    pause: () => player.pause(),
    resume: () => player.resume(),
    seek: ({ ms }) => player.seekTo(Math.max(0, Math.round(ms))),
    next: ({ uri }) => {
      if (!uri) return player.skipToNext();
      if (player.getState()?.item?.uri === uri) return null;
      const q = player.getQueue() || {};
      const list = [...(q.queued || []), ...(q.nextUp || [])];
      const at = list.findIndex((t) => t.uri === uri);
      return at > 0 ? player.skipToNext({ uri, uid: list[at].uid }) : player.skipToNext();
    },
    previous: () => player.skipToPrevious(),
    addToQueue: ({ uris }) => player.addToQueue(items(uris)),
    setQueue: async ({ uris }) => { await player.clearQueue(); if (uris.length) await player.addToQueue(items(uris)); },
    me: async () => { const u = await api('UserAPI').getUser(); return { name: u?.displayName || u?.name || '' }; },
    library: async () => {
      const root = await api('RootlistAPI').getContents();
      const lists = flat(root.items).filter((p) => p.type === 'playlist' && p.uri).map((p) => ({
        uri: p.uri, name: p.name || '', owner: p.owner?.displayName || p.owner?.name || '', image: image(p.images), count: p.totalLength || 0 }));
      let liked = 0;
      try { liked = (await api('LibraryAPI').getTracks({ offset: 0, limit: 1 })).totalLength || 0; } catch { /* optional */ }
      return [...(liked ? [{ uri: 'spotify:collection:tracks', name: 'Liked songs', owner: '', image: '', count: liked }] : []), ...lists];
    },
    tracks: async ({ uri, offset = 0, limit = 200 }) => {
      const r = uri === 'spotify:collection:tracks'
        ? await api('LibraryAPI').getTracks({ offset, limit })
        : await api('PlaylistAPI').getContents(uri, { offset, limit });
      return { total: r.totalLength ?? r.items.length, count: r.items.length, tracks: r.items.filter(playable).map(track) };
    },
    createPlaylist: async ({ name }) => {
      const r = await api('RootlistAPI').createPlaylist(name, { before: 'start' });
      return typeof r === 'string' ? r : r?.uri;
    },
    addToPlaylist: ({ uri, uris }) => api('PlaylistAPI').add(uri, uris, { after: 'end' }),
  };
  window.__jam = {
    call: async (name, args) => (await calls[name](args || {})) ?? null,
    dispose() { events.removeListener?.('update', push); events.removeListener?.('queue_update', push); },
  };
  push();
  return 'ready';
};
