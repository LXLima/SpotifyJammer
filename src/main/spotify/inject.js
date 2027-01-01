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
  const need = (service, ...methods) => {
    if (!methods.every((m) => typeof service?.[m] === 'function')) throw new Error('This version of Spotify does not support that.');
    return service;
  };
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
  // Between songs Spotify's DJ talks, to its own listener only.
  const voice = (t) => t?.metadata?.is_narration === 'true';
  const playable = (t) => /^spotify:(track|episode):/.test(t?.uri || '') && !voice(t);

  const entry = (t, queued) => ({ ...track(t), uid: typeof t.uid === 'string' ? t.uid : '', queued });

  const snap = () => {
    const s = player.getState();
    if (!s?.item) return { track: null, paused: true, position: 0, ts: Date.now(), upcoming: [], queued: [], ad: false, voice: false, buffering: false };
    const q = player.getQueue() || {};
    const ts = Date.now();
    const paused = !!s.isPaused;
    const queued = (q.queued || []).filter(playable);
    return {
      track: track(s.item), paused, ts,
      position: s.positionAsOfTimestamp + (paused || s.isBuffering ? 0 : (ts - s.timestamp) * (s.speed || 1)),
      upcoming: [...queued.map((t) => entry(t, true)), ...(q.nextUp || []).filter(playable).map((t) => entry(t, false))].slice(0, 30),
      queued: queued.map((t) => t.uri),
      ad: s.item.type === 'ad' || s.item.uri.startsWith('spotify:ad:') || voice(s.item), // nothing a friend could hear
      voice: voice(s.item),
      buffering: !!s.isBuffering,
      speed: Number(s.speed) || 1,
    };
  };
  const push = () => { try { window.__jamEmit?.(JSON.stringify(snap())); } catch (e) { console.warn('jam', e); } };
  const events = player.getEvents();
  events.addListener('update', push);
  let settled = null;
  const onQueue = () => { push(); settled?.(); };
  events.addListener('queue_update', onQueue);

  // How loud this PC plays. Told apart from everything a friend gets to hear about.
  let sound = null;
  try { sound = api('PlaybackAPI'); } catch { /* then there is no slider */ }
  const onVolume = (e) => { const volume = e?.data?.volume; window.__jamEmit?.(JSON.stringify({ volume: volume >= 0 ? volume : null })); };
  const sounds = typeof sound?.setVolume === 'function' ? sound.getEvents?.() : null;
  sounds?.addListener('volume', onVolume);

  const origin = { featureIdentifier: 'spotifyjammer', referrerIdentifier: 'spotifyjammer' };
  const flat = (items) => (items || []).flatMap((i) => (i.type === 'folder' ? flat(i.items) : [i]));
  const items = (uris) => uris.map((uri) => ({ uri }));
  // Spotify loads nothing at all from a list with the same song in it twice, unless every
  // entry has its own uid.
  let lists = Math.floor(Math.random() * 0xffff0000);
  const hex = (n) => n.toString(16).padStart(8, '0');
  const entries = (uris) => { const list = hex(++lists); return uris.map((uri, i) => ({ uri, uid: list + hex(i) })); };

  // ---- queue edits ----
  // Spotify matches by uid when both sides have one and by song otherwise, so a uid sent with
  // an empty uri can never touch another copy of the same song.
  const exact = ({ uid }) => ({ uri: '', uid });
  const liveQueue = () => { const q = player.getQueue() || {}; return { queued: q.queued || [], all: [...(q.queued || []), ...(q.nextUp || [])] }; };
  const locate = (list, e) => (e?.uid ? list.findIndex((t) => t.uid === e.uid && t.uri === e.uri) : -1);
  // Every edit rewrites the whole queue from Spotify's last known copy. Two at once would undo
  // each other, so each one waits until Spotify has reported the result of the one before.
  let editing = Promise.resolve();
  const within = (promise, ms) => { let timer; return Promise.race([promise, new Promise((r) => { timer = setTimeout(r, ms); })]).finally(() => clearTimeout(timer)); };
  const edit = (change) => {
    const mine = editing.then(async () => {
      const updated = new Promise((r) => { settled = r; });
      try {
        const sent = change();
        if (!sent) return false;
        await within(sent, 5000);
        await within(updated, 1500);
        return true;
      } finally { settled = null; }
    });
    editing = mine.catch(() => {});
    return mine;
  };

  // ---- search ----
  // Spotify's search is a stored question, known by a number that can change with every version.
  // The page that is installed knows the right one.
  let question;
  const ask = () => (question ||= fetch('/xpui-routes-search.js').then((r) => (r.ok ? r.text() : '')).catch(() => '')
    .then((page) => /"searchTracks","query","([0-9a-f]{64})"/.exec(page)?.[1] || 'b02683192a98dde7966b5e6655a79eeb62713eab703eda9902c932818dd52751'));

  // ---- lyrics ----
  // The address needs a cover image, which only decides the page colours we do not use.
  const cover = (uri) => {
    const item = player.getState()?.item;
    const own = [item, ...liveQueue().all].find((t) => t?.uri === uri);
    for (const t of [own, item]) {
      const list = (t?.album?.images?.length ? t.album.images : t?.images) || [];
      const url = (list.find((i) => i?.label === 'large') || list[0])?.url;
      if (url) return url;
    }
    return '';
  };

  const calls = {
    snap,
    play: ({ uris, index = 0, position = 0, paused = false }) => player.play(
      { uri: uris[index], pages: [{ items: entries(uris) }] }, origin,
      { skipTo: { index }, seekTo: Math.max(0, Math.round(position)), paused, shuffle: false, repeat: 0 }),
    playContext: ({ uri, trackUri, uid: trackUid }) => player.play({ uri }, origin, trackUri ? { skipTo: { uri: trackUri, uid: trackUid || undefined } } : {}),
    // Like the DJ card in Spotify: the address says where its songs come from.
    playDj: async ({ uri }) => {
      let url;
      try { url = (await api('PlaylistAPI').getMetadata(uri))?.formatListData?.attributes?.lexicon_context_url; } catch { /* reported below */ }
      if (!url) throw new Error('Your Spotify does not offer the DJ right now.');
      await player.play({ uri, url }, origin, {});
      for (let i = 0; i < 40; i++) {
        const s = player.getState();
        if (s?.context?.uri === uri && s.item && !s.isPaused) return;
        await new Promise((r) => setTimeout(r, 200));
      }
      throw new Error('Spotify could not start the DJ. Try it in Spotify itself.');
    },
    pause: () => player.pause(),
    resume: () => player.resume(),
    seek: ({ ms }) => player.seekTo(Math.max(0, Math.round(ms))),
    next: ({ uri, uid }) => {
      if (!uri) return player.skipToNext();
      if (uid) {
        const { all } = liveQueue();
        const at = locate(all, { uri, uid });
        if (at === 0) return player.skipToNext();
        if (at > 0) return player.skipToNext({ uri, uid });
        if (player.getState()?.item?.uid === uid) return null; // already there
      }
      if (player.getState()?.item?.uri === uri) return null;
      const q = player.getQueue() || {};
      const list = [...(q.queued || []), ...(q.nextUp || [])];
      const at = list.findIndex((t) => t.uri === uri);
      return at > 0 ? player.skipToNext({ uri, uid: list[at].uid }) : player.skipToNext();
    },
    previous: () => player.skipToPrevious(),
    setVolume: ({ to }) => { need(sound, 'setVolume'); return sound.setVolume(Math.min(1, Math.max(0, to))); },
    setSpeed: ({ speed }) => { need(player, 'setSpeed'); return player.setSpeed(speed); }, // podcasts only
    addToQueue: ({ uris }) => edit(() => player.addToQueue(items(uris))),
    setQueue: ({ uris, replaceAll }) => edit(async () => {
      const old = replaceAll && uris.length ? liveQueue().all.filter((t) => t.uid) : [];
      await player.clearQueue();
      if (uris.length) await player.addToQueue(items(uris));
      if (!old.length) return;
      // Only after the new songs are in, so the queue is never empty. The songs in front have
      // to show up first: Spotify edits its last known copy, which would undo the adding.
      const added = () => { const q = liveQueue().queued.map((t) => t.uri); return uris.every((u, i) => q[i] === u); };
      for (let i = 0; i < 20 && !added(); i++) await new Promise((r) => setTimeout(r, 100));
      const rest = liveQueue().all.filter((t) => old.some((o) => o.uid === t.uid));
      if (added() && rest.length) await player.removeFromQueue(rest.map(exact));
    }),
    removeFromQueue: ({ items: gone }) => edit(() => {
      need(player, 'removeFromQueue');
      const { all } = liveQueue();
      const found = (gone || []).filter((e) => locate(all, e) >= 0);
      return found.length ? player.removeFromQueue(found.map(exact)) : null;
    }),
    moveInQueue: ({ item, before }) => edit(() => {
      need(player, 'reorderQueue');
      const { queued, all } = liveQueue();
      const from = locate(all, item);
      const to = before ? locate(all, before) : queued.length;
      if (from < 0 || to < 0 || to === from + 1) return null; // gone, or already there
      if (to === from && (before || !queued.length)) return null;
      if (before) return player.reorderQueue([exact(item)], { before: exact(before) });
      // Placed after a hand-queued song it becomes hand-queued too; before the playlist's it would not.
      const anchor = queued.length ? queued[queued.length - 1] : all[0];
      return anchor.uid ? player.reorderQueue([exact(item)], { [queued.length ? 'after' : 'before']: exact(anchor) }) : null;
    }),
    search: async ({ q, limit }) => {
      let run;
      try { run = api('GraphQLLoader'); } catch { /* reported below */ }
      if (typeof run !== 'function') throw new Error('This version of Spotify cannot be searched from here.');
      let found;
      try {
        found = (await run({ name: 'searchTracks', operation: 'query', sha256Hash: await ask(), value: null }, {
          searchTerm: q, offset: 0, limit, numberOfTopResults: limit, includeAudiobooks: false, includePreReleases: false,
          includeAlbumPreReleases: false, includeAuthors: false, includeEpisodeContentRatingsV2: false }))?.data?.searchV2?.tracksV2?.items;
      } catch { /* reported below */ }
      // Music videos are left out: not everyone can play them, and the song itself is in the list too.
      if (!Array.isArray(found)) { question = null; throw new Error('Spotify could not search right now.'); }
      return found.map((x) => x?.item?.data).filter((t) => t?.uri && t.playability?.playable !== false && t.trackMediaType !== 'VIDEO').map((t) => {
        const covers = t.albumOfTrack?.coverArt?.sources || [];
        return { uri: t.uri, name: t.name || '', artists: (t.artists?.items || []).map((a) => a?.profile?.name).filter(Boolean).join(', '),
          album: t.albumOfTrack?.name || '', image: (covers.find((c) => c?.width === 300) || covers[0])?.url || '', duration: t.duration?.totalMilliseconds || 0 };
      });
    },
    lyrics: async ({ uri }) => {
      const id = /^spotify:track:([A-Za-z0-9]{22})$/.exec(uri || '')?.[1];
      if (!id) return null;
      let requests;
      try { requests = api('RequestBuilder'); } catch { /* reported below */ }
      if (typeof requests?.build !== 'function') throw new Error('This version of Spotify does not share lyrics.');
      const image = cover(uri);
      if (!image) throw new Error('Spotify is not ready to show lyrics yet.');
      let found;
      try {
        found = (await requests.build().withHost('https://spclient.wg.spotify.com/color-lyrics/v2')
          .withPath(`/track/${id}/image/${encodeURIComponent(image)}`)
          .withQueryParameters({ format: 'json', vocalRemoval: false })
          .withEndpointIdentifier('/track/{trackId}').send())?.body?.lyrics;
      } catch (e) {
        if (e?.status === 404) return null; // Spotify's way of saying this song has none
        throw new Error(`Spotify could not load the lyrics${e?.status ? ` (${e.status})` : ''}.`);
      }
      if (!Array.isArray(found?.lines) || !found.lines.length) return null;
      return {
        synced: found.syncType === 'LINE_SYNCED' || found.syncType === 'SYLLABLE_SYNCED',
        provider: String(found.providerDisplayName || found.provider || ''),
        lines: found.lines.map((l) => ({ at: Number(l?.startTimeMs) || 0, text: String(l?.words ?? '') })),
      };
    },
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
      return { total: r.totalLength ?? r.items.length, count: r.items.length, tracks: r.items.filter(playable).map((t) => ({ ...track(t), uid: typeof t.uid === 'string' ? t.uid : '' })) };
    },
    createPlaylist: async ({ name }) => {
      const r = await api('RootlistAPI').createPlaylist(name, { before: 'start' });
      return typeof r === 'string' ? r : r?.uri;
    },
    addToPlaylist: ({ uri, uris }) => api('PlaylistAPI').add(uri, uris, { after: 'end' }),
  };
  window.__jam = {
    call: async (name, args) => (await calls[name](args || {})) ?? null,
    dispose() { events.removeListener?.('update', push); events.removeListener?.('queue_update', onQueue); sounds?.removeListener?.('volume', onVolume); },
  };
  push();
  if (sounds) Promise.resolve(sound.getVolume?.()).then((volume) => onVolume({ data: { volume } })).catch(() => {});
  return 'ready';
};
