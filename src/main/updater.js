'use strict';
// Looks for a newer release on launch, every five minutes, and soon after a friend turns out to
// have one. Downloads it, installs it and reopens the app, but never during a session: then
// it waits until the session ends or the app closes.
const { EventEmitter } = require('events');

const SEC = 1000, MIN = 60 * SEC;
const EVERY = 5 * MIN, FRESH = MIN, COUNTDOWN = 10, POSTPONE = 60 * MIN, NUDGE_GAP = 10 * MIN, NUDGE_SPREAD = MIN, STALLED = 5 * MIN;

const parts = (v) => /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})(?!\d)/.exec(String(v))?.slice(1).map(Number);
function newer(a, b) {
  const x = parts(a), y = parts(b);
  if (!x || !y) return false;
  const i = x.findIndex((n, k) => n !== y[k]);
  return i >= 0 && x[i] > y[i];
}
// Runs fn later without keeping a closing app alive. Returns how to cancel it.
const later = (fn, ms) => { const t = setTimeout(fn, ms); t.unref(); return () => clearTimeout(t); };

class Updater extends EventEmitter {
  // engine is electron-updater's autoUpdater; busy() says whether a session is running, and
  // unseen() whether the window is put away.
  // tried is the last version an automatic install was started for (see the 'attempt' event).
  constructor({ engine, busy, unseen = () => false, current, tried = null, timer = later, random = Math.random }) {
    super();
    Object.assign(this, { engine, busy, unseen, current, tried, timer, random, state: 'idle', version: null, percent: 0, seconds: null });
    this.timers = new Map(); // name -> cancel
    this.fresh = true; // just opened, so restarting disturbs nobody
    // We start downloads ourselves: left to itself, the engine downloads after every check that
    // finds something, also when that would replace a file we are about to install.
    engine.autoDownload = false;
    engine.autoInstallOnAppQuit = true;
    engine.allowDowngrade = false;
    engine.on('download-progress', (p) => {
      if (this.state !== 'downloading') return;
      this._watch();
      this._set('downloading', { percent: Math.floor(p.percent) });
    });
    // Being offline or GitHub being down must never get in the way of listening.
    engine.on('error', (e) => {
      this.error = e.message;
      if (this.handed) { this.handed = false; this._set('failed'); } // the installer did not start
    });
  }

  _set(state, more = {}) { Object.assign(this, { state, seconds: null }, more); this.emit('change'); }
  _after(name, ms, fn) {
    this._cancel(name);
    if (!this.stopped) this.timers.set(name, this.timer(() => { this.timers.delete(name); fn(); }, ms));
  }
  _cancel(name) { this.timers.get(name)?.(); this.timers.delete(name); }

  start() {
    this._after('fresh', FRESH, () => { this.fresh = false; });
    const round = () => { this._after('round', EVERY, round); return this.check(); };
    return round();
  }

  // For when the app is closing. A finished download is still installed on the way out.
  stop() {
    this.stopped = true;
    for (const name of [...this.timers.keys()]) this._cancel(name);
  }

  // A friend runs this version. That is only a hint to ask GitHub ourselves.
  nudge(version) {
    const have = this.state === 'ready' ? this.version : this.current;
    if (this.stopped || this.timers.has('nudged') || !newer(version, have)) return false;
    this._after('nudged', NUDGE_GAP, () => {});
    // Spread out, so that a new release does not make everyone ask at once.
    this._after('nudge', this.random() * NUDGE_SPREAD, () => this.check());
    return true;
  }

  async check() {
    if (this.stopped || this.checking || this.state === 'downloading' || this.state === 'installing') return;
    this.checking = true;
    if (this.state === 'idle') this._set('checking'); // later checks go on quietly in the background
    let found = null;
    try { found = await this.engine.checkForUpdates(); } catch (e) {
      this.error = e.message;
      if (['checking', 'current'].includes(this.state)) this._set('failed'); // what we already downloaded stays good
      return;
    } finally { this.checking = false; }
    // Meanwhile the countdown may have begun. The file it will install must stay in place.
    if (this.stopped || this.state === 'installing') return;
    const version = found?.isUpdateAvailable ? found.updateInfo.version : null;
    if (version && (this.state !== 'ready' || newer(version, this.version))) return this._download(version, found.cancellationToken);
    if (this.state === 'ready') this.installIfFree(); else if (this.state !== 'current') this._set('current');
  }

  async _download(version, token) {
    this.token = token;
    this._set('downloading', { version, percent: 0 });
    this._watch();
    // When this fails the engine has also thrown away any older download, so start over next time.
    try { await this.engine.downloadUpdate(token); } catch (e) { this.error = e.message; this._set('failed'); return; } finally { this._cancel('stalled'); }
    this._set('ready');
    this.installIfFree();
  }
  // The engine has no time limit of its own, and one stuck download would block all later checks.
  _watch() { this._after('stalled', STALLED, () => this.token?.cancel()); }

  // Call this whenever a session starts or ends.
  installIfFree() {
    if (this.state === 'installing') { this._interrupted(); return false; }
    // An installer that did not work last time must not close the app again on every launch.
    // It still gets another chance when the app is closed, or with Install now.
    if (this.stopped || this.state !== 'ready' || this.timers.has('postponed') || this.version === this.tried || this.busy()) return false;
    this._set('installing', { seconds: this.fresh ? null : COUNTDOWN });
    this._count();
    return true;
  }

  // The person asks for it, so an earlier attempt or "Not now" does not matter.
  installNow() {
    if (this.stopped || this.state !== 'ready' || this.busy()) return false;
    this._cancel('postponed');
    this._set('installing', { seconds: null });
    this._count();
    return true;
  }

  _interrupted() {
    if (this.handed || !this.busy()) return false;
    this._cancel('count');
    this._set('ready');
    return true;
  }

  _count() {
    // Right after opening, only a short pause so the window can say what is happening.
    this._after('count', this.seconds === null ? 1200 : SEC, () => {
      if (this._interrupted()) return;
      if (this.seconds > 1) { this._set('installing', { seconds: this.seconds - 1 }); this._count(); return; }
      // Only ever once: a second call makes the engine run the installer twice.
      this.handed = true;
      this.tried = this.version;
      this.emit('attempt', this.version);
      // With a progress window, or the app would just vanish, unless nobody was looking. Then reopen.
      this.engine.quitAndInstall(!!this.unseen(), true);
    });
  }

  // Put a running countdown off for an hour. Closing the app still installs the update.
  postpone() {
    if (this.state !== 'installing' || this.handed) return false;
    this._cancel('count');
    this._after('postponed', POSTPONE, () => this.installIfFree());
    this._set('ready');
    return true;
  }
}

module.exports = { Updater, newer };
