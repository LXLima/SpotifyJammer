'use strict';
const { app, BrowserWindow, Menu, Tray, dialog, ipcMain, safeStorage, clipboard } = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { Store } = require('./store');
const { Network } = require('./network');
const { Room } = require('./room');
const { Library } = require('./library');
const { Bridge } = require('./spotify/bridge');
const { Updater, newer } = require('./updater');
const { Lyrics } = require('./lyrics');
const { cleanTracks, PLAYLIST, DJ, TRACK, REACTIONS, num, str } = require('./wire');

// A second copy with its own identity, for trying both sides on one PC during development.
const dev = !app.isPackaged;
const quiet = dev && !!process.env.JAMMER_QUIET; // tests stay out of sight
if (dev && process.env.JAMMER_PROFILE) app.setPath('userData', path.resolve(process.env.JAMMER_PROFILE));
else if (!app.requestSingleInstanceLock()) app.exit(0);

// Electron would show a box that holds up the whole app, music and connection included, until
// someone closes it. Write the mistake down instead and carry on.
let mistakes = 0;
process.on('uncaughtException', (e) => {
  console.error('uncaught', e);
  if (++mistakes <= 20) fs.appendFile(path.join(app.getPath('userData'), 'errors.log'), `${new Date().toISOString()} ${app.getVersion()} ${e?.stack || e}\n`, () => {});
});

let win, store, net, room, bridge, library, updater, lyrics, note = null;
const versions = {}; // friend -> version of their app

// ---- in the background ----
// Closing the window only puts it away. The app and its session go on, as an icon by the clock.
const ICON = path.join(__dirname, '../ui/tray.ico');
let tray = null, away = false, quitting = false;
function showTray() {
  const on = store.get('background') && !quiet;
  if (on && !tray) {
    tray = new Tray(ICON);
    tray.setToolTip('SpotifyJammer');
    tray.on('click', show);
    tray.on('balloon-click', show);
    tray.on('right-click', () => tray.popUpContextMenu(Menu.buildFromTemplate([
      { label: 'Open SpotifyJammer', click: show },
      ...(room.role ? [{ label: 'Leave session', click: () => room.leave() }] : []),
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() },
    ])));
  } else if (!on && tray) { tray.destroy(); tray = null; }
}
function putAway(e) {
  if (quitting || !(tray || quiet) || !store.get('background')) return;
  e.preventDefault();
  away = true;
  win.hide();
  if (!store.get('toldAway')) { store.set('toldAway', true); tell('SpotifyJammer is still running', 'You will find it by the clock. Right-click it there to quit.'); }
}
function show() {
  if (!win) return;
  const was = away;
  away = false;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (was && bridge.status === 'closed') bridge.launch().catch(() => {}); // as when the app is opened
}
// Something the window would have shown.
function tell(title, content) {
  if (away) tray?.displayBalloon({ title, content, icon: ICON, iconType: 'custom' });
  else win?.flashFrame(true);
}

function identity() {
  const sealed = store.get('seed');
  if (sealed) {
    const raw = Buffer.from(sealed.data, 'base64');
    try {
      const seed = sealed.encrypted ? Buffer.from(safeStorage.decryptString(raw), 'hex') : raw;
      if (seed.length === 32) return seed;
    } catch { /* made on another PC or Windows account */ }
    store.set('oldSeed', sealed);
    note = 'Your saved identity could not be read, so you have a new friend code. Send it to your friend.';
  }
  const seed = crypto.randomBytes(32);
  const encrypted = safeStorage.isEncryptionAvailable();
  store.set('seed', { encrypted, data: (encrypted ? safeStorage.encryptString(seed.toString('hex')) : seed).toString('base64') });
  return seed;
}

function view() {
  const s = bridge.state;
  const tl = room.role ? room.sync.tl || room.tl : null;
  // In a session show the song we are heading for, not what Spotify passes on the way.
  // Until it has started following, right after (re)joining, there is nowhere to head for yet.
  const moving = room.sync.tl && s?.track && !s.ad && s.track.uri !== tl.track.uri;
  // The queue is the one of whoever leads. Our own Spotify takes it over later, and gives every
  // entry another uid, with which the others could not find it. Leading ourselves, ours is the
  // latest, except right after a new song: Spotify reports that before its queue has moved on.
  const shared = room.sync.tl && s?.track && (!room.sync.isDj || room.sync.owed || (s.upcoming[0]?.uri === tl.track.uri && tl.upcoming[0]?.uri !== tl.track.uri));
  return {
    me: { id: net.id, name: net.name, code: net.code, online: !!net.server?.address?.() },
    spotify: bridge.status,
    volume: bridge.volume ?? null, // of this PC only: a friend can neither see nor change it
    now: s && (moving
      ? { track: tl.track, paused: tl.paused, position: room.sync.expected(), ts: Date.now(), ad: false, voice: false, upcoming: tl.upcoming }
      : { track: s.track, paused: s.paused, position: s.position, ts: s.ts, ad: s.ad, voice: !!s.voice, upcoming: shared ? tl.upcoming : s.upcoming }),
    ...net.list(),
    rtts: Object.fromEntries(Object.keys(net.friends).map((id) => [id, room.rtt(id)])),
    invites: [...room.invites.keys()],
    room: room.role && {
      role: room.role, host: room.host, lost: !!room.lost, away: room.lostFriends().map((id) => ({ id, name: net.friends[id]?.name || 'Friend' })), dj: tl?.dj || null, waiting: tl?.waiting || [], last: tl && { rev: tl.rev, by: tl.by, kind: tl.kind }, drift: room.sync.drift,
      invited: [...(room.invited || [])].filter((id) => !room.members.has(id)),
      members: [...room.members].filter(([id]) => id !== net.id).map(([id, m]) => ({ id, name: m.name || net.friends[id]?.name || 'Friend', drift: m.drift, ready: m.ready !== false, reacts: dev || newer(versions[id], '0.4.2') })),
    },
    reactions: REACTIONS,
    problem: room.problem || note,
    settings: { trim: store.get('trim'), shareLibrary: store.get('shareLibrary'), autoJoin: store.get('autoJoin'), rejoin: store.get('rejoin'), background: store.get('background'), winter: store.get('winter'), lyrics: store.get('lyrics') },
    queue: queueState(),
    copies: Object.keys(store.get('copies')),
    app: { version: app.getVersion(), update: updater && { state: updater.state, version: updater.version, percent: updater.percent, seconds: updater.seconds } },
  };
}
let saving = null;
function saveFriends() { clearTimeout(saving); saving = null; store.set('friends', net.friends); }
let queued = false;
function push() {
  if (queued) return;
  queued = true;
  setTimeout(() => { queued = false; if (win && !win.isDestroyed()) win.webContents.send('view', view()); }, 12);
}

// An entry is a song plus its place in the queue: the same song can be in there twice.
const entry = (x) => (x && TRACK.test(x.uri) ? { uri: x.uri, uid: str(x.uid, 64) } : null);
function queueState() {
  if (bridge.status !== 'ready') return { editable: false, reason: 'Connect Spotify first.' };
  const r = active() ? room.queueEditable() : { ok: true };
  return { editable: r.ok, reason: r.reason || null };
}
function edit(op) {
  if (!active()) return op.op === 'remove' ? bridge.removeFromQueue([entry(op)]) : op.op === 'move' ? bridge.moveInQueue(entry(op), op.before) : bridge.addToQueue(op.uris);
  if (op.op !== 'add') { const r = room.queueEditable(); if (!r.ok) throw new Error(r.reason); }
  if (room.editQueue(op) === false) throw new Error('Could not reach your friend. Try again in a moment.');
}

const active = () => room.role && room.sync.active && room.sync.tl;
const actions = {
  view,
  launch: () => bridge.launch(),
  copyCode: () => clipboard.writeText(net.code),
  addFriend: ({ code }) => net.add(str(code, 200)),
  accept: ({ id }) => net.accept(id),
  decline: ({ id }) => net.decline(id),
  removeFriend: ({ id }) => net.remove(id),
  invite: ({ id }) => room.invite(id),
  join: ({ id }) => room.join(id),
  leave: () => room.leave(),
  toggle: () => {
    if (active()) return room.sync.tl.paused ? room.sync.resume() : room.sync.pause();
    return bridge.state?.paused ? bridge.resume() : bridge.pause();
  },
  next: () => (active() ? room.sync.next() : bridge.next()),
  previous: () => (active() ? room.sync.previous() : bridge.previous()),
  seek: ({ ms }) => (active() ? room.sync.seek(num(ms, 0, 864e5)) : bridge.seek(num(ms, 0, 864e5))),
  volume: ({ to }) => bridge.setVolume(num(to, 0, 1)),
  playlists: ({ owner }) => library.playlists(owner),
  tracks: ({ owner, uri }) => library.tracks(owner, uri),
  search: ({ q }) => library.search(q),
  // Playing here counts as picking a song in Spotify, so in a session everyone hears it.
  play: ({ owner, uri, tracks, index }) => {
    const list = cleanTracks(tracks, 10000);
    const i = Math.floor(num(index, 0, list.length - 1));
    if (!list[i]) throw new Error('Nothing to play');
    if (owner === 'me' && PLAYLIST.test(uri) && !uri.includes('collection')) return bridge.playContext(uri, list[i].uri, list[i].uid);
    const from = Math.max(0, i - 50);
    return bridge.playList(list.slice(from, from + 500), i - from);
  },
  playDj: ({ uri }) => { if (!DJ.test(uri)) throw new Error('That is not a DJ'); return bridge.playDj(uri); },
  queue: async ({ uri, force }) => {
    if (!TRACK.test(uri)) throw new Error('That cannot be queued');
    const tl = active();
    const now = tl ? [tl.track, ...tl.upcoming] : [bridge.state?.track, ...(bridge.state?.upcoming || [])];
    if (!now[0] && bridge.state && bridge.status === 'ready') { await bridge.playList([{ uri }], 0); return { playing: true }; } // nothing to wait for
    if (!force && now.some((t) => t?.uri === uri)) return { duplicate: true };
    await edit({ op: 'add', uris: [uri] });
    return { added: true };
  },
  queueRemove: (x) => { const e = entry(x); if (e) return edit({ op: 'remove', ...e }); },
  queueMove: (x) => { const e = entry(x); if (e) return edit({ op: 'move', ...e, before: entry(x.before) }); },
  lyrics: ({ uri }) => lyrics.get(uri),
  react: ({ e }) => { room.react(e); },
  dismissProblem: () => { room.problem = null; note = null; },
  postponeUpdate: () => updater?.postpone(),
  installUpdate: () => updater?.installNow(),
  import: ({ owner, uri, name }) => library.import(owner, uri, name),
  settings: (s) => {
    if (typeof s.name === 'string' && s.name.trim()) { store.set('name', str(s.name.trim(), 40)); net.rename(store.get('name')); }
    if (Number.isFinite(s.trim)) { store.set('trim', num(s.trim, -500, 500)); room.sync.trim = store.get('trim'); }
    for (const k of ['shareLibrary', 'autoJoin', 'rejoin', 'background', 'winter', 'lyrics']) if (typeof s[k] === 'boolean') store.set(k, s[k]);
    showTray();
  },
};

async function start() {
  store = new Store(path.join(app.getPath('userData'), 'jammer.json'), {
    name: '', token: crypto.randomBytes(8).toString('hex'), friends: {}, port: 0, trim: 0, shareLibrary: true, autoJoin: false, rejoin: true, background: true, toldAway: false, updatedAway: false, winter: true, lyrics: true, triedUpdate: null, copies: {} });
  if (store.damaged) note = 'Your settings could not be read, so you have a new friend code. Send it to your friend.';
  store.set('token', store.get('token'));
  const Player = dev && process.env.JAMMER_PLAYER ? require(path.resolve(process.env.JAMMER_PLAYER)) : Bridge;
  bridge = new Player({ port: store.get('port'), savePort: (p) => store.set('port', p) });
  net = new Network({ seed: identity(), token: store.get('token'), version: app.getVersion(), name: store.get('name') || os.userInfo().username, friends: store.get('friends'),
    dht: dev && process.env.JAMMER_BOOTSTRAP ? { bootstrap: JSON.parse(process.env.JAMMER_BOOTSTRAP) } : {} });
  room = new Room({ net, player: bridge, patience: () => (store.get('rejoin') ? 30 * 60000 : 30000) });
  room.sync.trim = store.get('trim');
  library = new Library({ net, room, bridge, store });
  lyrics = new Lyrics({ bridge, enabled: () => store.get('lyrics') });

  // Peers can cause changes, so writing to disk is batched.
  net.on('change', () => { clearTimeout(saving); saving = setTimeout(saveFriends, 1000); push(); });
  net.on('dial-failed', push);
  room.on('change', () => { updater?.installIfFree(); push(); });
  room.on('invite', (id) => { if (store.get('autoJoin') && !room.role) room.join(id); else tell(`${net.friends[id]?.name || 'A friend'} wants to listen together`, 'Click here to open SpotifyJammer and join.'); });
  room.on('reaction', (e, by) => { if (!away) win?.webContents.send('reaction', { e, by }); });
  net.on('friend-version', (id, version) => { versions[id] = version; });
  let asking = 0;
  net.on('change', () => { if (net.requests.size > asking) tell(`${[...net.requests.values()].pop().name} wants to be friends`, 'Click here to open SpotifyJammer and answer.'); asking = net.requests.size; });
  bridge.on('state', push);
  bridge.on('volume', push);
  bridge.on('status', async (s) => {
    push();
    if (s === 'ready' && !store.get('name')) {
      const me = await bridge.call('me').catch(() => null);
      if (me?.name) actions.settings({ name: me.name });
      push();
    }
  });

  ipcMain.handle('do', async (e, name, args) => {
    if (e.senderFrame !== win?.webContents.mainFrame || !Object.hasOwn(actions, name)) return { error: 'Not allowed' };
    try { return { data: await actions[name](args || {}) }; } catch (err) { return { error: err.message }; } finally { push(); }
  });

  // An update that came in while the window was away must not make it pop up.
  away = store.get('updatedAway') && store.get('background') && process.argv.includes('--updated');
  store.set('updatedAway', false);
  showTray();
  win = new BrowserWindow({
    show: !away, paintWhenInitiallyHidden: !away, // or it would go on animating unseen
    ...(quiet && { show: false, focusable: false, skipTaskbar: true, x: -6000, y: 0 }),
    width: 1180, height: 780, minWidth: 720, minHeight: 540, backgroundColor: '#17181b', autoHideMenuBar: true, title: 'SpotifyJammer',
    titleBarStyle: 'hidden', titleBarOverlay: { color: '#00000000', symbolColor: '#d5d6da', height: 36 },
    webPreferences: { preload: path.join(__dirname, '../preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false } });
  if (quiet) win.showInactive();
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('focus', () => win.flashFrame(false));
  win.on('close', putAway);
  win.on('closed', () => { win = null; });
  await win.loadFile(path.join(__dirname, '../ui/index.html'));
  // The address of the releases is written into packaged builds, so only those can update.
  if (fs.existsSync(path.join(process.resourcesPath, 'app-update.yml'))) {
    updater = new Updater({ engine: require('electron-updater').autoUpdater, busy: () => !!room.role, unseen: () => away, current: app.getVersion(), tried: store.get('triedUpdate') });
    updater.on('attempt', (v) => { store.set('triedUpdate', v); store.set('updatedAway', away); });
    net.on('friend-version', (_id, version) => updater.nudge(version));
    updater.on('change', push);
    updater.start();
  }
  // Opened from here, Spotify is ready to be controlled. One that is running is left alone.
  bridge.once('status', (s) => { if (s === 'closed' && !away) bridge.launch().catch(() => {}); });
  bridge.start();
  net.start().catch((e) => { note = `Could not reach the peer network: ${e.message}`; }).finally(push);
}

app.on('second-instance', (_e, argv) => { if (!argv.includes('--updated')) show(); });
app.whenReady().then(start).catch((e) => { dialog.showErrorBox('SpotifyJammer could not start', e.message); app.exit(1); });
app.on('window-all-closed', () => app.quit());
app.on('before-quit', (e) => {
  if (quitting || !net) return;
  quitting = true;
  e.preventDefault();
  tray?.destroy();
  tray = null;
  if (saving) saveFriends();
  updater?.stop(); // first: leaving the room would otherwise count as a good moment to update
  room.close();
  bridge.close();
  setTimeout(() => Promise.race([net.close(), new Promise((r) => setTimeout(r, 1500))]).finally(() => app.exit(0)), 150);
});
