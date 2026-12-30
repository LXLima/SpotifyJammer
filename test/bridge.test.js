'use strict';
// The Spotify connection against a stand-in for its local control port.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Bridge } = require('../src/main/spotify/bridge');
const { wait } = require('./fake');

class Socket {
  static all = [];
  static slow = 0;
  constructor() { this.readyState = 0; Socket.all.push(this); setTimeout(() => { this.readyState = 1; this.onopen(); }, 20); }
  send(text) {
    const m = JSON.parse(text);
    const ready = m.method === 'Runtime.evaluate' && m.params.expression.startsWith('(') ? (Socket.slow-- > 0 ? 'not-ready' : 'ready') : null;
    setTimeout(() => this.onmessage({ data: JSON.stringify({ id: m.id, result: { result: { value: ready } } }) }), 5);
  }
  close() { this.readyState = 3; this.onclose(); }
}

test('connects once, waits for Spotify to load, and reports it closing', async (t) => {
  const real = global.WebSocket;
  global.WebSocket = Socket;
  const b = new Bridge({ port: 1 });
  t.after(() => { b.close(); global.WebSocket = real; });
  b._target = async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:1/x' });
  Socket.slow = 2; // still loading for two attempts
  const states = [];
  b.on('state', (s) => states.push(s));
  await Promise.all([b._watch(), b._watch()]);
  assert.equal(b.status, 'starting');
  await b._watch();
  await wait(1300);
  assert.equal(b.status, 'ready');
  assert.equal(Socket.all.length, 1);
  const pending = b.call('snap');
  Socket.all[0].close();
  await assert.rejects(pending, /Spotify closed/);
  assert.deepEqual([b.status, states.at(-1).closed, states.at(-1).track], ['closed', true, null]);
});

test('refuses a control address that is not this PC', async () => {
  await assert.rejects(new Bridge()._attach({ webSocketDebuggerUrl: 'ws://192.0.2.1:9/x' }), /Unexpected/);
});

test('a list with repeated songs gives every entry its own uid', async () => {
  const inject = require('../src/main/spotify/inject');
  const played = [];
  const player = { getState: () => null, getQueue: () => null, getEvents: () => ({ addListener() {} }), play: async (context) => { played.push(context.pages[0].items); } };
  const main = { __reactContainer$x: { memoizedProps: { registry: { resolve: (s) => { if (s === Symbol.for('PlayerAPI')) return player; throw new Error('none'); } } } } };
  global.window = {};
  global.document = { getElementById: () => main, body: { children: [] } };
  try {
    assert.equal(inject(), 'ready');
    for (let i = 0; i < 2; i++) await global.window.__jam.call('play', { uris: ['a', 'a', 'b', 'a'] });
  } finally { delete global.window; delete global.document; }
  const uids = played.flat().map((x) => x.uid);
  assert.equal(new Set(uids).size, 8);
  assert.ok(uids.every((u) => /^[0-9a-f]{16}$/.test(u)));
});
