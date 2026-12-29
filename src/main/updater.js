'use strict';
// On launch: look for a newer release, download it, install it and reopen the app. If a
// listening session is running by then, it waits until the session ends or the app closes.
const { EventEmitter } = require('events');

class Updater extends EventEmitter {
  // engine is electron-updater's autoUpdater; busy() says whether a session is running.
  constructor({ engine, busy }) {
    super();
    Object.assign(this, { engine, busy, state: 'idle', version: null, percent: 0 });
    engine.autoDownload = true;
    engine.autoInstallOnAppQuit = true;
    engine.allowDowngrade = false;
    engine.on('update-available', (i) => this._set('downloading', { version: i.version, percent: 0 }));
    engine.on('download-progress', (p) => this._set('downloading', { percent: Math.floor(p.percent) }));
    engine.on('update-not-available', () => this._set('current'));
    engine.on('update-downloaded', (i) => { this._set('ready', { version: i.version }); this.installIfFree(); });
    // Being offline or GitHub being down must never get in the way of listening.
    engine.on('error', (e) => { this.error = e.message; this._set('failed'); });
  }

  _set(state, more = {}) { Object.assign(this, { state }, more); this.emit('change'); }

  async check() {
    this._set('checking');
    try { await this.engine.checkForUpdates(); } catch { /* reported through the error event */ }
  }

  installIfFree() {
    if (this.state !== 'ready' || this.busy()) return false;
    this._set('installing');
    // Silent install, then reopen. The short pause lets the window say what is happening.
    setTimeout(() => this.engine.quitAndInstall(true, true), 1200);
    return true;
  }
}

module.exports = { Updater };
