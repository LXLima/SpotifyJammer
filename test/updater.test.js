'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { Updater } = require('../src/main/updater');
const { wait } = require('./fake');

function setup(inSession) {
  const engine = Object.assign(new EventEmitter(), { installs: [], async checkForUpdates() {}, quitAndInstall(...a) { this.installs.push(a); } });
  const s = { inSession };
  return { engine, s, up: new Updater({ engine, busy: () => s.inSession }) };
}

test('a downloaded update installs itself and reopens the app', async () => {
  const { engine, up } = setup(false);
  await up.check();
  engine.emit('update-available', { version: '9.0.0' });
  engine.emit('download-progress', { percent: 41.7 });
  assert.deepEqual([up.state, up.percent, up.version], ['downloading', 41, '9.0.0']);
  engine.emit('update-downloaded', { version: '9.0.0' });
  await wait(1400);
  assert.deepEqual(engine.installs, [[true, true]]);
});

test('an update never interrupts a session', async () => {
  const { engine, s, up } = setup(true);
  engine.emit('update-downloaded', { version: '9.0.0' });
  await wait(1400);
  assert.deepEqual([up.state, engine.installs.length], ['ready', 0]);
  s.inSession = false;
  up.installIfFree(); up.installIfFree();
  await wait(1400);
  assert.equal(engine.installs.length, 1);
});

test('failing to check leaves the app alone', async () => {
  const { engine, up } = setup(false);
  engine.checkForUpdates = async () => { const e = new Error('offline'); engine.emit('error', e); throw e; };
  await up.check();
  assert.deepEqual([up.state, engine.installs.length], ['failed', 0]);
});
