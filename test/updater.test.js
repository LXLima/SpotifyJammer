'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Updater, newer } = require('../src/main/updater');
const { release } = require('../scripts/release');

const SEC = 1000, MIN = 60 * SEC;

// Time that only moves when told to.
function fakeTime() {
  let now = 0, n = 0;
  const jobs = new Map();
  const settle = () => new Promise((r) => setImmediate(r));
  return {
    jobs,
    timer: (fn, ms) => { const id = ++n; jobs.set(id, { at: now + ms, fn }); return () => jobs.delete(id); },
    async pass(ms) {
      const end = now + ms;
      await settle();
      for (;;) {
        const [id, job] = [...jobs].filter(([, j]) => j.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0] || [];
        if (!job) break;
        now = job.at; jobs.delete(id); job.fn();
        await settle();
      }
      now = end;
    },
  };
}

// Behaves like electron-updater 6.8: failures are both thrown and emitted, a failed download
// also loses the older one, and a second quitAndInstall would run the installer twice.
class FakeEngine extends EventEmitter {
  constructor() { super(); Object.assign(this, { latest: '0.3.0', checks: 0, downloads: [], installs: [], file: null }); }
  async checkForUpdates() {
    this.checks++;
    await this.gate;
    if (this.offline) this.fail('offline');
    const token = { cancel: () => this.stuck?.(new Error('cancelled')) };
    return { isUpdateAvailable: newer(this.latest, '0.3.0'), updateInfo: { version: this.latest }, cancellationToken: token };
  }
  async downloadUpdate() {
    const version = this.latest;
    this.downloads.push(version);
    this.emit('download-progress', { percent: 41.7 });
    try { await new Promise((ok, no) => { this.finish = ok; this.stuck = no; if (!this.slow) ok(); }); } catch (e) { this.file = null; throw e; }
    this.file = version;
  }
  quitAndInstall(...args) { if (this.broken) return this.emit('error', new Error('no installer')); this.installs.push([this.file, ...args]); }
  fail(text) { const e = new Error(text); this.emit('error', e); throw e; }
}

function setup(opts = {}) {
  const s = { busy: false, unseen: false };
  const time = fakeTime();
  const engine = Object.assign(new FakeEngine(), opts.engine);
  const up = new Updater({ engine, busy: () => s.busy, unseen: () => s.unseen, current: '0.3.0', timer: time.timer, random: () => 0.5, tried: opts.tried });
  const seen = [];
  up.on('change', () => seen.push(up.seconds === null ? up.state : `${up.state} ${up.seconds}`));
  return { s, time, engine, up, seen };
}

test('an update found while the window is closed shows nothing', async () => {
  const { s, up, time, engine } = setup();
  await up.start();
  engine.latest = '0.3.1';
  s.unseen = true;
  await time.pass(6 * MIN);
  assert.deepEqual(engine.installs, [['0.3.1', true, true]]);
});

test('an update found on launch installs right away and reopens the app', async () => {
  const { up, time, engine, seen } = setup({ engine: { latest: '0.3.1' } });
  await up.start();
  assert.deepEqual([up.state, up.version, up.percent, up.seconds], ['installing', '0.3.1', 41, null]);
  await time.pass(2 * SEC);
  assert.deepEqual(engine.installs, [['0.3.1', false, true]]);
  assert.deepEqual(seen, ['checking', 'downloading', 'downloading', 'ready', 'installing']);
});

test('an open app finds a new release by itself and counts down', async () => {
  const { up, time, engine } = setup();
  await up.start();
  assert.equal(up.state, 'current');
  engine.latest = '0.3.1';
  await time.pass(4 * MIN);
  assert.equal(engine.checks, 1);
  await time.pass(MIN);
  assert.deepEqual([up.state, up.seconds], ['installing', 10]);
  await time.pass(9 * SEC);
  assert.deepEqual([up.seconds, engine.installs.length], [1, 0]);
  await time.pass(SEC);
  assert.deepEqual(engine.installs, [['0.3.1', false, true]]);
  await time.pass(3 * MIN);
  up.installIfFree();
  assert.equal(up.postpone(), false, 'too late');
  assert.equal(engine.installs.length, 1, 'the installer starts once');
});

test('an open app looks every five minutes without showing it', async () => {
  const { up, time, engine, seen } = setup();
  await up.start();
  await time.pass(20 * MIN);
  assert.equal(engine.checks, 5);
  assert.deepEqual(seen, ['checking', 'current']);
  engine.offline = true;
  await time.pass(10 * MIN);
  assert.equal(up.state, 'failed', 'no claim to be up to date when nobody could tell');
  engine.offline = false;
  await time.pass(5 * MIN);
  assert.deepEqual(seen, ['checking', 'current', 'failed', 'current']);
});

test('postponing holds for an hour, also when checks and sessions come by', async () => {
  const { up, s, time, engine } = setup();
  await up.start();
  engine.latest = '0.3.1';
  await time.pass(5 * MIN + 4 * SEC);
  assert.equal(up.postpone(), true);
  assert.deepEqual([up.state, up.seconds], ['ready', null]);
  s.busy = true; up.installIfFree();
  s.busy = false; up.installIfFree();
  await time.pass(59 * MIN);
  assert.deepEqual([up.state, engine.installs.length, engine.downloads.length], ['ready', 0, 1]);
  await time.pass(MIN + 10 * SEC);
  assert.equal(engine.installs.length, 1);
});

test('an update never interrupts a session', async () => {
  const { up, s, time, engine } = setup({ engine: { latest: '0.3.1' } });
  s.busy = true;
  await up.start();
  await time.pass(5 * 60 * MIN);
  assert.deepEqual([up.state, engine.installs.length, engine.downloads.length], ['ready', 0, 1]);
  s.busy = false;
  assert.equal(up.installIfFree(), true);
  await time.pass(4 * SEC);
  s.busy = true; up.installIfFree(); // a session starts during the countdown
  assert.equal(up.state, 'ready');
  await time.pass(MIN);
  s.busy = false; up.installIfFree();
  await time.pass(9 * SEC);
  s.busy = true; // starts in the last second, before anyone tells the updater
  await time.pass(SEC);
  assert.deepEqual([up.state, engine.installs.length], ['ready', 0]);
  s.busy = false; up.installIfFree();
  await time.pass(10 * SEC);
  assert.equal(engine.installs.length, 1);
});

test('a session that starts right after launch stops the quick install too', async () => {
  const { up, s, time, engine } = setup({ engine: { latest: '0.3.1' } });
  await up.start();
  s.busy = true;
  await time.pass(MIN);
  assert.deepEqual([up.state, engine.installs.length], ['ready', 0]);
});

test('checks leave a running download alone', async () => {
  const { up, time, engine } = setup({ engine: { latest: '0.3.1', slow: true } });
  const started = up.start();
  await time.pass(MIN);
  await up.check();
  up.nudge('0.3.2');
  await time.pass(MIN);
  assert.deepEqual([up.state, up.version, engine.checks, engine.downloads], ['downloading', '0.3.1', 1, ['0.3.1']]);
  engine.finish();
  await started;
  assert.equal(up.state, 'installing');
});

test('a second release replaces one that is still waiting', async () => {
  const { up, s, time, engine } = setup({ engine: { latest: '0.3.1' } });
  s.busy = true;
  await up.start();
  engine.latest = '0.3.2'; engine.slow = true;
  await time.pass(5 * MIN);
  s.busy = false;
  assert.equal(up.installIfFree(), false, 'the newer one is still coming in');
  assert.deepEqual([up.state, up.version], ['downloading', '0.3.2']);
  engine.finish();
  await time.pass(11 * SEC);
  assert.deepEqual(engine.installs, [['0.3.2', false, true]]);
});

test('a check that finishes during the countdown does not touch the installer', async () => {
  for (const offline of [false, true]) {
    const { up, s, time, engine } = setup({ engine: { latest: '0.3.1' } });
    s.busy = true;
    await up.start();
    await time.pass(2 * MIN);
    let open; engine.gate = new Promise((r) => { open = r; });
    Object.assign(engine, { latest: '0.3.2', offline });
    const check = up.check();
    s.busy = false; up.installIfFree();
    open(); await check;
    assert.deepEqual([up.state, engine.downloads], ['installing', ['0.3.1']]);
    await time.pass(10 * SEC);
    assert.deepEqual(engine.installs, [['0.3.1', false, true]]);
  }
});

test('being offline leaves the app alone and keeps what was downloaded', async () => {
  const { up, s, time, engine } = setup({ engine: { offline: true } });
  await up.start();
  assert.deepEqual([up.state, up.error], ['failed', 'offline']);
  Object.assign(engine, { offline: false, latest: '0.3.1' }); s.busy = true;
  await time.pass(5 * MIN);
  assert.equal(up.state, 'ready');
  engine.offline = true;
  await time.pass(5 * MIN);
  assert.equal(up.state, 'ready');
});

test('a failed or stuck download is tried again at the next check', async () => {
  const { up, s, time, engine } = setup({ engine: { latest: '0.3.1' } });
  s.busy = true;
  await up.start();
  engine.latest = '0.3.2'; engine.slow = true;
  await time.pass(9 * MIN);
  assert.equal(up.state, 'downloading');
  await time.pass(2 * MIN);
  assert.equal(up.state, 'failed');
  engine.slow = false;
  await time.pass(5 * MIN);
  assert.deepEqual([up.state, up.version, engine.downloads], ['ready', '0.3.2', ['0.3.1', '0.3.2', '0.3.2']]);
});

test('an installer that does not work cannot keep closing the app', async () => {
  const a = setup({ engine: { latest: '0.3.1', broken: true } });
  const tried = [];
  a.up.on('attempt', (v) => tried.push(v));
  await a.up.start();
  await a.time.pass(2 * SEC);
  assert.deepEqual([a.up.state, tried], ['failed', ['0.3.1']]);
  await a.time.pass(60 * MIN);
  assert.deepEqual([a.up.state, tried.length], ['ready', 1]);
  // The next launch, still on the old version.
  const b = setup({ engine: { latest: '0.3.1' }, tried: '0.3.1' });
  await b.up.start();
  await b.time.pass(60 * MIN);
  assert.deepEqual([b.up.state, b.engine.installs.length, b.engine.autoInstallOnAppQuit], ['ready', 0, true]);
  b.engine.latest = '0.3.2';
  await b.time.pass(6 * MIN);
  assert.deepEqual(b.engine.installs, [['0.3.2', false, true]]);
});

test('a friend with a newer version causes one check, at most every ten minutes', async () => {
  const { up, time, engine } = setup();
  await up.start();
  for (const v of ['0.3.0', '0.2.9', 'x', '', null, undefined, {}, '1.2', '99999.0.0']) assert.equal(up.nudge(v), false, String(v));
  assert.equal(up.nudge('0.10.0'), true);
  assert.equal(up.nudge('0.11.0'), false);
  await time.pass(29 * SEC);
  assert.equal(engine.checks, 1);
  await time.pass(SEC);
  assert.deepEqual([engine.checks, up.state], [2, 'current'], 'only our own releases count');
  await time.pass(9 * MIN);
  assert.equal(up.nudge('0.10.0'), false);
  await time.pass(MIN);
  assert.equal(up.nudge('0.10.0'), true);
});

test('a friend is no news when that version is already waiting', async () => {
  const { up, s } = setup({ engine: { latest: '0.3.1' } });
  s.busy = true;
  await up.start();
  assert.equal(up.nudge('0.3.1'), false);
  assert.equal(up.nudge('0.3.2'), true);
});

test('Install now works after a failed attempt and after Not now, but not in a session', async () => {
  const { up, s, time, engine } = setup({ engine: { latest: '0.3.1' }, tried: '0.3.1' });
  await up.start();
  await time.pass(MIN);
  assert.deepEqual([up.state, engine.installs.length], ['ready', 0], 'not by itself again');
  s.busy = true;
  assert.equal(up.installNow(), false);
  s.busy = false;
  assert.equal(up.installNow(), true);
  assert.equal(up.installNow(), false, 'once is enough');
  await time.pass(2 * SEC);
  assert.deepEqual(engine.installs, [['0.3.1', false, true]]);
  const b = setup();
  await b.up.start();
  assert.equal(b.up.installNow(), false, 'nothing to install');
  b.engine.latest = '0.3.1';
  await b.time.pass(5 * MIN + 3 * SEC);
  b.up.postpone();
  assert.equal(b.up.installNow(), true);
  await b.time.pass(2 * SEC);
  assert.equal(b.engine.installs.length, 1);
});

test('stopping cancels everything', async () => {
  const { up, time, engine } = setup({ engine: { latest: '0.3.1' } });
  await up.start();
  up.nudge('0.3.2');
  up.stop();
  assert.equal(time.jobs.size, 0);
  assert.equal(up.installIfFree(), false);
  await time.pass(60 * MIN);
  assert.deepEqual([engine.checks, engine.installs.length], [1, 0]);
});

test('waiting timers do not keep a process alive', () => {
  const code = `const { Updater } = require(${JSON.stringify(path.join(__dirname, '../src/main/updater'))});
    const engine = Object.assign(new (require('events'))(), { checkForUpdates: async () => null });
    const up = new Updater({ engine, busy: () => false, current: '0.3.0' });
    up.start().then(() => { up.nudge('9.0.0'); console.log(up.state, up.timers.size); });`;
  const r = require('child_process').spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', timeout: 10000 });
  assert.deepEqual([r.status, r.stdout.trim()], [0, 'current 4']);
});

// Releasing: git, npm and gh are all pretend, and one step can be told to fail.
function pretend(t, version = '0.2.0') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jammer-release-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'package.json');
  const put = (v) => fs.writeFileSync(file, JSON.stringify({ version: v, build: { publish: { owner: 'o', repo: 'r' } } }));
  const get = () => JSON.parse(fs.readFileSync(file, 'utf8')).version;
  put(version);
  const w = { get, branch: 'main', head: 'c0', n: 0, behind: '0', dirty: '', tags: {}, failAt: null, committed: version,
    origin: { main: 'c0', tags: { [`v${version}`]: 'c-old' } }, releases: { [`v${version}`]: { draft: false, assets: [] } } };
  w.commit = () => { w.head = `c${++w.n}`; w.committed = get(); w.dirty = ''; };
  const upload = (tag, args) => {
    for (const f of args.filter((x) => x.startsWith('dist'))) {
      const size = fs.statSync(path.join(root, f)).size - (w.cut ? 1 : 0);
      w.releases[tag].assets = [...w.releases[tag].assets.filter((a) => a.name !== path.basename(f)), { name: path.basename(f), size }];
    }
  };
  const fails = (line) => w.failAt && line.startsWith(w.failAt);
  const fail = () => { throw new Error(`failed: ${w.failAt}`); };
  const run = (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    if (fails(line) && !w.failLate) fail();
    const [a, b, tag] = args;
    if (cmd === 'git' && a === 'commit') w.commit();
    else if (cmd === 'git' && a === 'checkout') { put(w.committed); w.dirty = ''; }
    else if (cmd === 'git' && a === 'tag') w.tags[args[3]] = w.head;
    else if (cmd === 'git' && a === 'push') { w.origin.main = w.head; for (const r of args.filter((x) => x.startsWith('refs/tags/'))) w.origin.tags[r.slice(10)] = w.tags[r.slice(10)]; }
    else if (cmd === 'gh' && b === 'create') {
      assert.ok(args.includes('--draft') && w.origin.tags[tag] === w.head && !w.releases[tag]);
      w.releases[tag] = { draft: true, assets: [] };
      upload(tag, args);
    } else if (cmd === 'gh' && b === 'upload') upload(tag, args);
    else if (cmd === 'gh' && b === 'edit') w.releases[tag].draft = false;
    if (fails(line)) fail();
  };
  const read = (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    if (fails(line)) fail();
    if (line === 'git status --porcelain') return w.dirty;
    if (line === 'git rev-parse HEAD') return w.head;
    if (line === 'git rev-parse --abbrev-ref HEAD') return w.branch;
    if (line.startsWith('git rev-list')) return w.behind;
    if (line.startsWith('git ls-remote')) { const c = w.origin.tags[args[2].slice(10)]; return c ? `tagobject\t${args[2]}\n${c}\t${args[3]}` : ''; }
    if (line.startsWith('gh release list')) return JSON.stringify(Object.entries(w.releases).map(([tagName, r]) => ({ tagName, isDraft: r.draft })));
    if (line.startsWith('gh release view')) return JSON.stringify({ assets: w.releases[args[2]].assets });
    throw new Error(`unexpected: ${line}`);
  };
  const npm = (...args) => {
    const line = `npm ${args.join(' ')}`;
    if (args[0] === 'version') {
      const i = ['major', 'minor', 'patch'].indexOf(args[1]);
      put(get().split('.').map((x, k) => (k > i ? 0 : k === i ? +x + 1 : x)).join('.'));
      w.dirty = 'M package.json';
    }
    if (fails(line)) fail();
    if (line !== 'npm run dist') return;
    const v = get();
    fs.mkdirSync(path.join(root, 'dist'));
    for (const f of [`SpotifyJammer-Setup-${v}.exe`, `SpotifyJammer-Setup-${v}.exe.blockmap`]) fs.writeFileSync(path.join(root, 'dist', f), 'x'.repeat(++w.n));
    fs.writeFileSync(path.join(root, 'dist', 'latest.yml'), `version: ${v}\n`);
    w.duringBuild?.();
  };
  w.release = (bump) => release({ root, bump, run, read, npm, log: () => {} });
  w.live = () => Object.keys(w.releases).filter((x) => !w.releases[x].draft);
  return w;
}

test('a release goes out in one go', (t) => {
  const w = pretend(t);
  w.release('minor');
  assert.deepEqual([w.get(), w.live(), w.origin.main === w.head, w.origin.tags['v0.3.0'] === w.head, w.releases['v0.3.0'].assets.length], ['0.3.0', ['v0.2.0', 'v0.3.0'], true, true, 3]);
  assert.throws(() => w.release('patch'), /nothing new/);
  w.commit();
  w.release();
  assert.equal(w.live().at(-1), 'v0.3.1');
});

test('a release that failed anywhere is finished by running it again', (t) => {
  const steps = ['npm test', 'npm version', 'git commit', 'npm run dist', 'git tag', 'git push', 'gh release create', 'gh release view', 'gh release edit'];
  for (const step of steps) for (const late of [false, true]) {
    const w = pretend(t);
    Object.assign(w, { failAt: step, failLate: late });
    assert.throws(() => w.release('minor'), /failed/, step);
    const out = step === 'gh release edit' && late; // it did go out, only the answer got lost
    if (!out) assert.deepEqual(w.live(), ['v0.2.0'], `${step}: nothing half-finished is visible`);
    w.failAt = null;
    if (out) assert.throws(() => w.release('minor'), /nothing new/); else w.release('minor');
    assert.deepEqual([w.get(), w.live(), w.releases['v0.3.0'].assets.length, w.dirty, w.origin.tags['v0.3.0']], ['0.3.0', ['v0.2.0', 'v0.3.0'], 3, '', w.head], `${step} ${late}`);
  }
});

test('a fix after a failed build keeps the number, a tag on GitHub is never moved', (t) => {
  const w = pretend(t);
  w.failAt = 'npm run dist';
  assert.throws(() => w.release('minor'), /failed/);
  w.commit(); w.failAt = 'gh release create';
  assert.throws(() => w.release('minor'), /failed/);
  const old = w.head;
  assert.equal(w.origin.tags['v0.3.0'], old);
  w.commit(); w.failAt = null;
  assert.throws(() => w.release('current'), /different code/);
  w.release('patch');
  assert.deepEqual([w.live(), w.origin.tags['v0.3.0']], [['v0.2.0', 'v0.3.1'], old]);
});

test('a release is refused when something is off, before anything is public', (t) => {
  const refuse = (change, why, bump = 'minor') => {
    const w = pretend(t);
    change(w);
    assert.throws(() => w.release(bump), why);
    assert.deepEqual([w.live(), w.origin.main], [['v0.2.0'], 'c0'], String(why));
    return w;
  };
  refuse((w) => { w.branch = 'try-out'; }, /main/);
  refuse((w) => { w.dirty = 'M x'; }, /Commit/);
  refuse((w) => { w.behind = '2'; }, /Pull/);
  refuse(() => {}, /already published/, 'current');
  refuse(() => {}, /Use patch/, 'huge');
  refuse((w) => { w.failAt = 'gh release list'; }, /failed/);
  refuse((w) => { w.duringBuild = () => { w.dirty = 'M src'; }; }, /changed while/);
  const taken = refuse((w) => { w.origin.tags['v0.3.0'] = 'other'; }, /already exists/);
  assert.deepEqual([taken.get(), taken.dirty], ['0.2.0', '']);
  const cut = pretend(t);
  cut.cut = true;
  assert.throws(() => cut.release('minor'), /completely/);
  assert.deepEqual(cut.live(), ['v0.2.0']);
  cut.cut = false;
  cut.release('minor');
  assert.deepEqual(cut.live(), ['v0.2.0', 'v0.3.0']);
});
