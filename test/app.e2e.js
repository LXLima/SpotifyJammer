'use strict';
// Starts two copies of the real app with fake players, over a private DHT, and drives them
// through their windows. Run with: npm run test:app [folder for screenshots]
const { spawn, execFileSync } = require('child_process');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const createTestnet = require('hyperdht/testnet');
const electron = require('electron');
const shots = process.argv[2];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const root = path.join(__dirname, '..');
const kids = [];

async function open(name, port, bootstrap) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jammer-test-'));
  const kid = spawn(electron, ['.', `--inspect=${port + 100}`, `--remote-debugging-port=${port}`, '--disable-backgrounding-occluded-windows', '--disable-features=CalculateNativeWinOcclusion'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, JAMMER_PROFILE: profile, JAMMER_PLAYER: path.join(__dirname, 'fake-spotify.js'), JAMMER_NAME: name, JAMMER_QUIET: '1', JAMMER_BOOTSTRAP: JSON.stringify(bootstrap) } });
  let err = '';
  kid.stderr.on('data', (d) => { err += d; });
  kids.push({ kid, profile });
  let target;
  for (let i = 0; i < 60 && !target; i++) {
    await wait(250);
    target = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json()).then((l) => l.find((t) => t.type === 'page' && t.url.includes('index.html'))).catch(() => null);
  }
  if (!target) throw new Error(`${name} did not start: ${err}`);
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  let id = 0; const pending = new Map(); const errors = [];
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id) { pending.get(m.id)(m); pending.delete(m.id); } else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); };
  const send = (method, params) => new Promise((r) => { pending.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
  await send('Runtime.enable');
  for (let i = 0; i < 100; i++) { const r = await send('Runtime.evaluate', { expression: "!!window.jam && document.readyState === 'complete'", returnByValue: true }); if (r.result.result?.value) break; await wait(100); }
  const js = async (expression) => { const r = (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result; if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description); return r.result.value; };
  return {
    name, errors, js, pid: kid.pid, behind: (code) => behind(port + 100, code), said: () => err, close: () => ws.close(),
    view: () => js("window.jam.do('view').then(r=>r.data)"),
    click: (text) => js(`(()=>{const b=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(text)}&&b.offsetParent);if(!b)throw new Error('no button: '+${JSON.stringify(text)}+' in '+document.body.innerText);b.click()})()`),
    async shot(file) { if (!shots) return; const r = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(shots, file), Buffer.from(r.result.data, 'base64')); },
  };
}
// Runs code in the process behind the window, for what a person does outside of it.
async function behind(port, code) {
  const [{ webSocketDebuggerUrl }] = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  const answer = new Promise((r) => { ws.onmessage = (e) => r(JSON.parse(e.data)); });
  ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: `{ const { app, BrowserWindow } = process.mainModule.require('electron'); ${code} }`, returnByValue: true } }));
  const { result } = await answer;
  ws.close();
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description);
  return result.result.value;
}
// Stops a whole process for a while, as if its PC had lost the network.
function freeze(pid, on) {
  const code = `Add-Type -Name N -Namespace W -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h); [DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr h);'; $h=(Get-Process -Id ${pid}).Handle; [W.N]::${on ? 'NtSuspendProcess' : 'NtResumeProcess'}($h)`;
  assert.equal(execFileSync('powershell', ['-NoProfile', '-Command', code], { encoding: 'utf8' }).trim(), '0');
}
async function until(what, fn, ms = 15000) { const end = Date.now() + ms; for (;;) { if (await fn()) return; if (Date.now() > end) throw new Error(`timed out waiting: ${what}`); await wait(80); } }

(async () => {
  const net = await createTestnet(3);
  const [a, b] = await Promise.all([open('Ana', 9341, net.bootstrap), open('Ben', 9342, net.bootstrap)]);
  const step = (s) => console.log('ok  ', s);
  await until('names', async () => (await a.view()).me.name === 'Ana' && (await b.view()).me.name === 'Ben');
  await a.shot('1-first-run.png');
  const code = (await a.view()).me.code;
  await b.js(`(()=>{document.getElementById('code').value=${JSON.stringify(code)};document.getElementById('add').requestSubmit()})()`);
  await until('request', async () => (await a.view()).requests.length === 1);
  await wait(200); await a.click('Accept');
  await until('friends online', async () => (await b.view()).friends[0]?.online && (await a.view()).friends[0]?.online);
  step('friend added by code');
  await wait(300); await a.click('Listen together');
  await until('invite', async () => (await b.view()).invites.length === 1);
  await wait(200); await b.click('Join');
  const gap = async () => { const [x, y] = await Promise.all([a.view(), b.view()]); const p = (n) => n.now.position + (n.now.paused ? 0 : Date.now() - n.now.ts); return { x, y, gap: Math.abs(p(x) - p(y)), same: x.now.track.uri === y.now.track.uri }; };
  await until('in step', async () => { const g = await gap(); return g.same && g.gap < 80; });
  await wait(2500);
  step(`listening together, ${(await gap()).gap.toFixed(0)} ms apart`);
  await a.shot('2-together.png');
  const t0 = Date.now();
  await b.js("document.getElementById('toggle').click()");
  await until('pause on both', async () => { const g = await gap(); return g.x.now.paused && g.y.now.paused; }, 3000);
  step(`pause from friend reached both within ${Date.now() - t0} ms (including test polling)`);
  await wait(300); await b.js("document.getElementById('toggle').click()");
  await until('resume on both', async () => { const g = await gap(); return !g.x.now.paused && !g.y.now.paused; }, 3000);
  // Reactions: with a key on one side, with a click on the other, and nothing stays behind.
  const watch = (x) => x.js("(()=>{window.seen=[];new MutationObserver((l)=>l.forEach((m)=>m.addedNodes.forEach((n)=>window.seen.push([n.textContent,Date.now()])))).observe(document.getElementById('air'),{childList:true})})()");
  await Promise.all([watch(a), watch(b)]);
  const seen = (x) => x.js('window.seen');
  await b.js("document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'2',bubbles:true}))");
  await until('reaction on both', async () => (await seen(a)).length === 1 && (await seen(b)).length === 1, 2000);
  const [[[e1, at1]], [[e2, at2]]] = await Promise.all([seen(a), seen(b)]);
  assert.deepEqual([e1, e2], ['🔥', '🔥']);
  await wait(350); await a.shot('3-reaction.png');
  await a.js("document.querySelectorAll('#beads button')[1].click()");
  await until('both sent the same one', async () => (await seen(a)).length === 13 && (await seen(b)).length === 13, 2000);
  await wait(250); await a.shot('3-cheer.png');
  await until('nothing left behind', async () => (await Promise.all([a, b].map((x) => x.js("document.getElementById('air').childElementCount")))).join() === '0,0', 4000);
  step(`reactions fly on both sides, ${at1 - at2} ms after the key`);
  await b.click("Ana's playlists");
  await until('list', () => b.js("document.getElementById('pane').innerText.includes('Late drives')"));
  await b.js("document.querySelector('#pane .row').click()");
  await until('tracks', () => b.js("document.getElementById('pane').innerText.includes('Halogen')"));
  await b.shot('3-friend-playlist.png');
  await b.click('Copy to my Spotify');
  await until('copied', () => b.js("document.getElementById('toast').textContent.includes('7 songs added')"));
  await until('button changes', () => b.js("document.getElementById('pane').innerText.includes('Add new songs to my copy')"));
  step('friend playlist browsed and copied');
  await b.js("document.querySelectorAll('#pane .row')[3].dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))");
  await until('picked song on both', async () => { const g = await gap(); return g.same && g.x.now.track.name === 'Halogen' && g.gap < 80; });
  step('song picked by friend plays on both');
  // Queue: add, warn about a repeat, move and remove from the friend's side.
  const next = async (x) => (await x.view()).now.upcoming;
  const same = async () => { const [x, y] = await Promise.all([next(a), next(b)]); return x.slice(0, 3).map((t) => t.uri).join() === y.slice(0, 3).map((t) => t.uri).join(); };
  const list = await next(b);
  const q = (name, args) => b.js(`window.jam.do(${JSON.stringify(name)}, ${JSON.stringify(args)})`);
  assert.deepEqual((await q('queue', { uri: list[0].uri })).data, { duplicate: true });
  assert.deepEqual((await q('queue', { uri: list[1].uri, force: true })).data, { added: true });
  await until('repeat queued on both', async () => (await next(a)).filter((t) => t.uri === list[1].uri).length === 2 && await same());
  step('repeated song needs confirming, then plays twice');
  const extra = (await next(b)).find((t) => t.uri === list[1].uri && t.queued);
  await q('queueRemove', { uri: extra.uri, uid: extra.uid });
  await until('only that copy removed', async () => (await next(a)).filter((t) => t.uri === list[1].uri).length === 1 && await same());
  step('friend removed exactly one copy');
  const [x0, x1] = await next(b);
  await q('queueMove', { uri: x1.uri, uid: x1.uid, before: { uri: x0.uri, uid: x0.uid } });
  await until('moved on both', async () => (await next(a))[0].uri === x1.uri && await same());
  assert.equal((await a.view()).now.track.name, 'Halogen');
  step('friend reordered the queue without disturbing the song');
  // The same from the window of whoever does not lead, first the host and then the guest.
  for (const [who, x, y] of [['host', a, b], ['guest', b, a]]) {
    if (who === 'guest') {
      await a.behind("globalThis.fakeSpotify.playContext('', 'spotify:track:' + 'A'.padEnd(22, '0')); 0");
      await until('the host leads', async () => { const w = await b.view(); return w.room.dj !== w.me.id && w.now.track.name === 'Paper Lanterns'; });
    }
    assert.notEqual((await x.view()).room.dj, (await x.view()).me.id);
    const press = (n, label) => x.js(`document.querySelectorAll('.q')[${n}].querySelector('[title="${label}"]').click()`);
    await x.click('Up next');
    await until('the same queue in both windows', same);
    const shows = () => x.js("[...document.querySelectorAll('.q')].slice(0, 3).map((r) => r.entry.uid).join()");
    await until('and on the screen', async () => await shows() === (await next(x)).slice(0, 3).map((t) => t.uid).join());
    const [q0, q1, q2] = await next(x);
    await press(1, 'Remove');
    await until(`${who} removed a song`, async () => { const [m, n] = await Promise.all([next(x), next(y)]); return [m, n].every((l) => l[0].uri === q0.uri && l[1].uri === q2.uri); }, 5000);
    await wait(300);
    await press(1, 'Play next');
    await until(`${who} moved a song`, async () => { const [m, n] = await Promise.all([next(x), next(y)]); return [m, n].every((l) => l[0].uri === q2.uri && l[1].uri === q0.uri); }, 5000);
    assert.ok(q1);
  }
  step('whoever does not lead can change the queue just as well');
  // Search: typing finds songs, and one click puts one in the queue for both.
  await b.click('Search');
  const type = (x, id, text) => x.js(`(()=>{const n=document.getElementById('${id}');n.value=${JSON.stringify(text)};n.dispatchEvent(new Event('input',{bubbles:true}))})()`);
  const rows = (x) => x.js("[...document.querySelectorAll('#pane .song b')].map((n)=>n.textContent)");
  await type(b, 'find-song', 'num');
  await type(b, 'find-song', 'number 77');
  await until('found', async () => (await rows(b))[0] === 'Number 77');
  assert.ok((await rows(b)).every((n) => n.startsWith('Number 77')), 'and nothing from before');
  assert.equal(await b.js("document.activeElement.id"), 'find-song');
  const sought = await b.js("document.querySelector('#found .song').dataset.uri"); // a queue only knows songs by this
  await b.shot('4-search.png');
  assert.equal(await b.js("(()=>{const x=document.querySelector('#found .acts button');x.click();return x.textContent})()"), 'Queued', 'the button answers at once');
  await until('the found song is queued for both', async () => (await Promise.all([next(a), next(b)])).every((l) => l.filter((t) => t.queued).at(-1)?.uri === sought), 5000);
  await type(b, 'find-song', 'no such song');
  await until('nothing found', () => b.js("document.getElementById('found').innerText.includes('Nothing found')"));
  await type(b, 'find-song', 'number 77');
  assert.equal((await rows(b))[0], 'Number 77', 'an answer from before is there right away');
  await b.js("document.querySelector('#found .song').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))");
  await until('the found song plays for both', async () => { const g = await gap(); return g.same && g.x.now.track.uri === sought && g.gap < 80; });
  assert.ok((await next(b)).some((t) => t.name === 'Night Bus' || t.name === 'Copper Wire'), 'what was up next still follows');
  step('a song found in the app is queued and played for both');
  // Without the mouse: type, Enter, and right on to the next one.
  const key = (x, id, k, more = '') => x.js(`document.getElementById('${id}').dispatchEvent(new KeyboardEvent('keydown',{key:'${k}',bubbles:true,cancelable:true${more}}))`);
  await type(b, 'find-song', 'number 55'); await key(b, 'find-song', 'Enter');
  await type(b, 'find-song', 'number 66'); await key(b, 'find-song', 'Enter');
  const typedIn = [55, 66].map((n) => `spotify:track:${`n${9999 + n}n`.padEnd(22, '0')}`);
  await until('both are queued for both, in that order', async () => (await Promise.all([next(a), next(b)])).every((l) => l.filter((t) => t.queued).slice(-2).map((t) => t.uri).join() === typedIn.join()), 5000);
  assert.equal(await b.js('document.activeElement.id'), 'find-song');
  step('typing and Enter queue one song after the other');
  // The volume is for your own ears.
  const loud = (x) => x.behind('globalThis.fakeSpotify.volume');
  const slider = (x) => x.js("[document.getElementById('volume').value, document.getElementById('mute').title].join(' ')");
  const turns = (x) => x.behind("globalThis.fakeSpotify.log.filter((c) => c === 'volume').length");
  const hears = async (x) => { const { track, paused } = (await x.view()).now; return [track.uri, paused]; };
  const untouched = await hears(a);
  assert.equal(await slider(b), '60 Mute');
  for (let i = 0; i < 40; i++) await type(b, 'volume', 20 + i);
  await until('Spotify follows the slider', async () => await loud(b) === 0.59);
  assert.ok(await turns(b) < 40, 'and is not asked at every step');
  await b.js("document.getElementById('mute').click()");
  assert.equal(await slider(b), '0 Unmute', 'the slider answers at once');
  await until('silent', async () => await loud(b) === 0);
  await b.js("document.getElementById('mute').click()");
  await until('as loud as before', async () => await loud(b) === 0.59);
  await key(b, 'pane', 'ArrowUp', ',ctrlKey:true');
  await until('louder with the keyboard', async () => await loud(b) === 0.64);
  await wait(1000);
  await b.behind('globalThis.fakeSpotify.setVolume(0.3); 0');
  await until('the slider follows Spotify', async () => await slider(b) === '30 Mute');
  assert.deepEqual([await loud(a), await turns(a), await hears(a)], [0.6, 0, untouched], 'the friend notices nothing');
  step('the volume slider is only for whoever moves it');
  // A list with a great many songs is built as you scroll, and complete at the end.
  await b.click('My playlists');
  await until('my playlists', () => b.js("document.getElementById('pane').innerText.includes('A great many')"));
  await b.js("[...document.querySelectorAll('#pane .row')].find((r)=>r.innerText.includes('A great many')).click()");
  await until('songs', async () => (await rows(b))[0] === 'Number 1');
  assert.ok((await rows(b)).length < 100);
  const tall = await b.js("document.getElementById('pane').scrollHeight");
  assert.ok(tall > 1200 * 55, `the scrollbar knows how long the list is: ${tall}`);
  await b.js("document.getElementById('pane').scrollTop=30000");
  await until('the middle', async () => (await rows(b)).length > 500 && (await rows(b)).length < 700);
  await b.js("document.getElementById('pane').scrollTop=1e6");
  await until('the end', async () => (await rows(b)).length === 1200 && (await rows(b))[1199] === 'Number 1200');
  await type(b, 'filter', 'number 119');
  assert.deepEqual((await rows(b)).slice(0, 2), ['Number 119', 'Number 1190']);
  step('a list of 1200 songs grows while you scroll');
  // The DJ: its songs are for both, its voice is not, and a friend is not offered one.
  await b.js("document.querySelector('#pane .round').click()");
  await until('the DJ is there', () => b.js("document.getElementById('pane').innerText.includes('Picks songs for you')"));
  await a.click("Ben's playlists");
  await until('their playlists', () => a.js("document.getElementById('pane').innerText.includes('A great many')"));
  assert.equal(await a.js("document.getElementById('pane').innerText.includes('DJ')"), false);
  await b.js("[...document.querySelectorAll('#pane .row')].find((r)=>r.innerText.includes('Picks songs for you')).click()");
  await until('the DJ talks', async () => { const [t, u] = await Promise.all([a, b].map((x) => x.js("document.getElementById('title').parentNode.innerText"))); return /a DJ to finish/.test(t) && /Your DJ is talking/.test(u); }, 3000);
  await until('its first song plays for both', async () => { const g = await gap(); return g.same && g.x.now.track.name === 'Long Way Round' && !g.x.now.paused && g.gap < 80; });
  assert.deepEqual((await next(a)).filter((t) => !t.queued).slice(0, 2).map((t) => t.name), ['Copper Wire', 'Night Bus']);
  step('a DJ turned on by one plays for both');
  await b.click('Lyrics');
  await wait(500); await b.shot('4-lyrics.png');
  await b.click('Up next');
  await wait(400); await b.shot('5-queue.png');
  const { name: before } = (await b.view()).now.track;
  freeze(a.pid, true);
  await until('connection lost', async () => (await b.view()).room?.lost, 25000);
  await b.js("document.getElementById('next').click()");
  await until('the friend plays on alone', async () => { const { now } = await b.view(); return now.track.name !== before && !now.paused; }, 3000);
  await b.shot('6-lost.png');
  freeze(a.pid, false);
  await until('together again without pressing anything', async () => { const g = await gap(); return g.y.room && !g.y.room.lost && g.x.room.members.length === 1 && g.same && g.gap < 80; }, 30000);
  step('a lost connection comes back by itself');
  // Closing the window leaves everything running behind it.
  const visible = () => b.behind('BrowserWindow.getAllWindows()[0].isVisible()');
  await b.behind('BrowserWindow.getAllWindows()[0].close()');
  await until('window closed', async () => !await visible(), 3000);
  await a.js("document.getElementById('toggle').click()");
  await until('pause reaches a closed window', async () => { const g = await gap(); return g.x.now.paused && g.y.now.paused; }, 3000);
  await a.js("document.getElementById('toggle').click()");
  await until('in step with a closed window', async () => { const g = await gap(); return !g.y.now.paused && g.same && g.gap < 80; }, 5000);
  await b.behind("app.emit('second-instance', {}, ['--updated'])");
  assert.equal(await visible(), false, 'an update does not open the window');
  await b.behind("app.emit('second-instance', {}, [])");
  await until('window open again', visible, 3000);
  step('the session carries on while the window is closed');
  // Skipping shows at once, however slow Spotify is, and nothing old flashes by afterwards.
  await b.behind('Object.assign(globalThis.fakeSpotify, { lagRange: [250, 350], messy: true }); 0');
  // Picks a song that is not up anyway, and so leads.
  const { track: on, upcoming: [soon] } = (await b.view()).now;
  const pick = [...'ABCD'].map((x) => `spotify:track:${x.padEnd(22, '0')}`).find((u) => ![on.uri, soon.uri].includes(u));
  await b.behind(`globalThis.fakeSpotify.playContext('', '${pick}'); 0`);
  await until('the friend leads', async () => { const x = await b.view(); return x.room.dj === x.me.id && x.now.track.uri === pick && (await a.view()).now.track.uri === pick; }, 8000);
  await wait(1500);
  const look = "[document.getElementById('title').textContent, ...[...document.querySelectorAll('.q b')].slice(0, 3).map((x) => x.textContent)].join(' > ')";
  // Presses a button, and lists everything the window showed from then on.
  const press = (x, id, times, ms = 2600) => x.js(`(async()=>{const look=()=>${look};const seen=[look()];const see=()=>{const x=look();if(x!==seen.at(-1))seen.push(x)};
    const t=setInterval(see,4);for(let i=0;i<${times};i++){document.getElementById('${id}').click();see();if(i<${times - 1})await new Promise(r=>setTimeout(r,120))}const quick=seen.length;await new Promise(r=>setTimeout(r,${ms}));clearInterval(t);return{quick,seen}})()`);
  const instant = async (x, id, times) => {
    const { quick, seen: views } = await press(x, id, times);
    assert.equal(quick, times + 1, `${id} shows at once: ${JSON.stringify(views)}`);
    assert.equal(views.length, times + 1, `${id} shows nothing else on the way: ${JSON.stringify(views)}`);
  };
  await a.behind('Object.assign(globalThis.fakeSpotify, { messy: true }); 0');
  await a.click('Up next');
  const other = press(a, 'nothing', 0);
  await instant(b, 'next', 1);
  assert.equal((await other).seen.length, 2, `the friend sees one clean change: ${JSON.stringify((await other).seen)}`);
  await instant(b, 'next', 2);
  await instant(b, 'prev', 1);
  await until('both on that song', async () => { const g = await gap(); return g.same; }, 5000);
  step('skipping and going back show at once, song and queue together');
  await b.click('Leave');
  await until('left', async () => !(await b.view()).room && !(await a.view()).room?.members.length);
  step('left the session');
  await wait(1500); // the queue from before the session is put back
  await instant(b, 'next', 1);
  await instant(b, 'prev', 1);
  const alone = press(b, 'nothing', 0, 3500);
  await b.behind('{ const p = globalThis.fakeSpotify; p._set({ position: p.playing.duration - 800 }); } 0');
  assert.equal((await alone).seen.length, 2, `a song that ends makes one clean change: ${JSON.stringify((await alone).seen)}`);
  step('alone it is just as quick, and a song that ends moves the queue in one go');
  // Nothing on at all, as on a new PC: the first song that is queued simply plays.
  await b.behind('{ const p = globalThis.fakeSpotify; p.list = []; p.queue = []; p._set({ playing: null, paused: true, position: 0 }); } 0');
  await until('nothing playing', () => b.js("document.getElementById('now').innerText.includes('Search for a song')"));
  await b.click('Search');
  await type(b, 'find-song', 'number 88'); await key(b, 'find-song', 'Enter');
  await until('it plays', async () => { const { now } = await b.view(); return now.track?.name === 'Number 88' && !now.paused; }, 5000);
  step('starting from nothing, the first song found plays right away');
  assert.deepEqual([...a.errors, ...b.errors], []);
  for (const x of [a, b]) assert.doesNotMatch(x.said(), /uncaught/);
  step('no errors in either window or behind it');
  await a.js("window.jam.do('settings', { background: false })");
  await a.behind('BrowserWindow.getAllWindows()[0].close()');
  await b.behind('BrowserWindow.getAllWindows()[0].close()');
  await until('window closed', async () => !await visible(), 3000);
  const exit = (x) => kids.find(({ kid }) => kid.pid === x.pid).kid.exitCode;
  await until('closing quits when that is what you want', () => exit(a) === 0, 8000);
  assert.equal(exit(b), null);
  await b.behind('app.quit()');
  await until('Quit really quits', () => exit(b) === 0, 8000);
  step('closing and quitting do what Settings says');
  a.close(); b.close();
  await net.destroy();
})().then(() => 0, (e) => { console.error('FAILED', e.message); return 1; }).then(async (exit) => {
  await Promise.all(kids.map(({ kid }) => new Promise((r) => { if (kid.exitCode !== null) r(); else { kid.once('exit', () => r()); spawn('taskkill', ['/T', '/F', '/PID', String(kid.pid)], { stdio: 'ignore' }); } })));
  for (const { profile } of kids) await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  process.exit(exit);
});
