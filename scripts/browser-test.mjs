// browser-test.mjs – the page itself, in a real (headless) Chromium: the worker, the engine
// build it picks, the pak download, the game loop, the keys, a quick save and load, a game recorded
// at the console and played back from the Demo select.
//
//   node scripts/browser-test.mjs [--coi] [--keep]
//
// Builds and serves dist/ like scripts/build.mjs --serve. Without --coi the server sends no
// COOP/COEP headers, exactly like GitHub Pages: the page is not cross-origin isolated and runs
// firebird-wasm's build without threads. That is the deployed path, and the one tested by
// default. With --coi the headers come from the server and the page runs the threaded build.
//
// Needs the `playwright` dev dependency and a Chromium: `npx playwright install chromium`, or
// CHROME=/path/to/chrome to use one already there. The every-Node test scripts run the SQL
// through DirectTransport; this is the one that runs the page.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { parseDemo } from '../src/demo.js';
import { makeCin } from '../src/cinematic.js';
import { Pak, buildPak } from '../src/pak.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const coi = process.argv.includes('--coi');
const PORT = Number(process.env.PORT ?? 8097);
// SECTION=net (or page, touch, retire; several with commas): the page's load and those sections alone, the 404s and the console's errors
// checked after them as ever; none given, every section, CI's run. A change to one part waits for that part, not ten minutes a build
const SECTIONS = (process.env.SECTION ?? '').split(',').map((x) => x.trim()).filter(Boolean);
const KNOWN_SECTIONS = ['page', 'net', 'touch', 'retire'];
if (SECTIONS.some((x) => !KNOWN_SECTIONS.includes(x))) { console.error(`SECTION takes ${KNOWN_SECTIONS.join(', ')} (several with commas), not ${SECTIONS.join(',')}`); process.exit(1); }
const section = (name) => { const on = !SECTIONS.length || SECTIONS.includes(name); if (!on) console.log(`--   the ${name} section left out (SECTION=${SECTIONS.join(',')})`); return on; };
const base = `http://localhost:${PORT}/`;

let failed = 0;
function assert(cond, msg) {
  if (!cond) { console.error(`FAIL: ${msg}`); failed++; } else console.log(`ok   ${msg}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── the server: build, then serve dist/ ───────────────────────────────────────────────────
const server = spawn(process.execPath, ['scripts/build.mjs', '--serve', ...(coi ? ['--coi'] : [])], {
  cwd: root, env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d; });
server.stderr.on('data', (d) => { serverLog += d; });
let up = false;
for (let i = 0; i < 180 && !up; i++) {
  try { up = (await fetch(base)).ok; } catch { await sleep(1000); }
}
if (!up) { console.error('the dev server did not come up:\n' + serverLog); server.kill(); process.exit(1); }
console.log(`serving on ${base} (${coi ? 'COOP/COEP from the server: the threaded build' : 'no headers, like Pages: the build without threads'})`);
// the signalling relay (scripts/signal.mjs) on the next port, for the network section: the pages' rtc_signal
const RELAY_PORT = PORT + 1;
// (the relay is told an id of this run's and asked for it back: a relay a stopped run left on the port answers with another, or with
// none if it is older than the id, and this run would talk to it and its code, so the test stops and says so)
const RELAY_ID = `run-${process.pid}-${Date.now()}`;
const relay = spawn(process.execPath, ['scripts/signal.mjs'], { cwd: root, env: { ...process.env, PORT: String(RELAY_PORT), RELAY_ID }, stdio: ['ignore', 'ignore', 'pipe'] });
let relayLog = '';
relay.stderr.on('data', (d) => { relayLog += d; });
let relayUp = false, relayOther = null;
for (let i = 0; i < 60 && !relayUp && relayOther === null; i++) {
  try {
    const who = await (await fetch(`http://localhost:${RELAY_PORT}/`)).json().catch(() => ({}));
    if (who.id === RELAY_ID) relayUp = true;
    else if (relay.exitCode !== null) relayOther = who.id ?? '(a relay from before the id)';
    else await sleep(500);
  } catch { if (relay.exitCode !== null) relayOther = ''; else await sleep(500); }
}
if (!relayUp) {
  console.error(relayOther === null || relayOther === ''
    ? `the signalling relay did not come up on port ${RELAY_PORT}:\n${relayLog}`
    : `port ${RELAY_PORT} is held by a relay this run did not start (${relayOther}), one a stopped run left behind: stop it (pkill -f scripts/signal.mjs) and run again`);
  relay.kill(); server.kill(); process.exit(1);
}

// ── the browser ───────────────────────────────────────────────────────────────────────────
const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
const page = await browser.newPage({ viewport: { width: 960, height: 720 } });
const errors = [];
const missing = [];
const pingedRooms = new Set();   // (rooms the join menu's public games pinged after their answer came: gone at the relay, a 404 expected)
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('response', (r) => { if (r.status() === 404) missing.push(new URL(r.url()).pathname); });
// The engine binary each page asked for: the build it runs.
const engines = new Set();
page.on('request', (r) => { const m = /(firebird-embedded(-st)?\.wasm)/.exec(r.url()); if (m) engines.add(m[1]); });

const status = () => page.evaluate(() => document.getElementById('status')?.textContent ?? '').catch(() => '');
// (the status texts seen since the last clearSeen: the first matching `re`, else the line as it is now)
const clearSeen = () => page.evaluate(() => { if (window.__statusSeen) window.__statusSeen.length = 0; }).catch(() => undefined);
const seenStatus = (re) => page.evaluate((src) => (window.__statusSeen ?? []).find((t) => new RegExp(src).test(t)) ?? document.getElementById('status')?.textContent ?? '', re.source).catch(() => '');
const stats = () => page.evaluate(() => document.getElementById('stats')?.textContent ?? '').catch(() => '');
// The frames the game has played (src/session.js counts them): the stats line is rounded, and two reads of it
// can match while frames come, so whether the game runs or stands is read from this count.
const frames = (p) => p.evaluate(() => window.quake2?.session?.frameNo ?? -1).catch(() => -1);
const isolated = () => page.evaluate(() => window.crossOriginIsolated).catch(() => false);

try {
  // every text the status line shows, kept from the page's first moment: a message shown a moment (Game loaded, 2 s) can come and go
  // between two looks when what it reports is quick (the same map's load keeps its geometry), so a check waits for it among these
  await page.addInitScript(() => {
    window.__statusSeen = [];
    document.addEventListener('DOMContentLoaded', () => {
      const el = document.getElementById('status');
      if (el) new MutationObserver(() => { window.__statusSeen.push(el.textContent); if (window.__statusSeen.length > 200) window.__statusSeen.shift(); }).observe(el, { childList: true, characterData: true, subtree: true });
    });
  });
  await page.goto(base, { waitUntil: 'load' });

  // isolation comes from the server's headers or not at all: no service worker supplies it
  assert((await isolated()) === coi, coi ? 'the page is cross-origin isolated (the server\'s headers)' : 'the page is not cross-origin isolated, as on Pages');

  // the pak downloads, Firebird starts in its worker, the map loads and the loop runs
  let ready = false;
  const t0 = Date.now();
  while (Date.now() - t0 < 300_000) {
    const s = await stats();
    if (/q2_tic \d+ ms/.test(s) && !/^0\.0 fps/.test(s)) { ready = true; break; }
    await sleep(1000);
  }
  assert(ready, `the page is up (${((Date.now() - t0) / 1000).toFixed(0)} s to the first frames): ${await stats()}`);
  // the attract loop: the page opens on the pak's demo with the main menu over it, as Quake 2 did; Escape puts the menu
  // away and the demo plays on, a key brings it back; the save menu is not to be had; the Map select starts the game
  const attractState = () => page.evaluate(() => ({ demo: window.quake2?.demo, running: window.quake2?.running, menu: window.quake2?.menu?.current?.id ?? null,
    map: document.getElementById('mapname')?.textContent, select: document.getElementById('map')?.value })).catch(() => ({}));
  let at = await attractState();
  assert(at.demo?.name === 'q2demo1' && at.running === true && at.menu === 'main' && /\(demo q2demo1\)/.test(at.map ?? '') && at.select === 'demo1',
    `the page opens on the attract loop: the demo with the main menu over it (${JSON.stringify({ demo: at.demo?.name, menu: at.menu, map: at.map, select: at.select })})`);
  const af0 = at.demo.frame; await sleep(800); at = await attractState();
  assert(at.demo?.frame > af0 && at.menu === 'main', `the demo plays on behind the menu (frame ${af0} → ${at.demo?.frame})`);
  await page.keyboard.press('Escape'); await sleep(300);
  at = await attractState();
  assert(at.menu === null && at.demo, 'Escape puts the menu away, the demo stays');
  await page.keyboard.press('Space'); await sleep(300);
  await page.keyboard.press('F2'); await sleep(300);
  at = await attractState();
  assert(at.menu === 'main' && at.demo, `a key brings the main menu back, and F2 opens no save menu over a demo (${at.menu})`);
  await page.selectOption('#map', 'demo1');
  let playing = false;
  for (let i = 0; i < 240 && !playing; i++) { await sleep(250); const a = await attractState(); const s = await stats(); playing = a.demo === null && a.running === true && a.menu === null && /q2_tic \d+ ms/.test(s) && !/^0\.0 fps/.test(s); }
  assert(playing, `the Map select starts the game, the demo and the menu gone (${JSON.stringify(await attractState())})`);
  const want = coi ? 'firebird-embedded.wasm' : 'firebird-embedded-st.wasm';
  assert(engines.size === 1 && engines.has(want), `it runs ${coi ? 'the threaded build' : 'the build without threads'} (${[...engines].join(', ') || 'none'})`);
  assert((await page.evaluate(() => document.getElementById('engine')?.textContent ?? '')).includes(coi ? ', threads' : 'Firebird'),
    'the page says which build it runs');
  assert((await status()) === '', 'no status message is left showing');

  // the caching service worker (public/sw.js) is registered once the game is up, and the page fills its caches: the
  // build's files under their ?v= URLs and the pak; the manifest and its icons are served; the "offline ready" pill shows
  const offline = () => page.evaluate(async () => ({
    workers: (await navigator.serviceWorker.getRegistrations()).map((r) => (r.active ?? r.waiting ?? r.installing)?.scriptURL ?? '?'),
    caches: await caches.keys(),
    pill: !document.getElementById('offline').hidden,
    build: await caches.open((await caches.keys()).find((k) => k.startsWith('fbq2-build-')) ?? 'none').then((c) => c.keys()).then((ks) => ks.map((r) => new URL(r.url).pathname + new URL(r.url).search)),
    pak: await caches.open('fbq2-data').then((c) => c.keys()).then((ks) => ks.map((r) => new URL(r.url).pathname)),
  })).catch((e) => ({ error: e.message }));
  let off = {};
  for (let i = 0; i < 240 && !off.pill; i++) { await sleep(250); off = await offline(); }
  assert(off.workers?.length === 1 && /\/sw\.js$/.test(off.workers[0]), `the caching service worker is registered, and no other (${JSON.stringify(off.workers ?? off.error)})`);
  const engineFile = coi ? 'firebird-embedded' : 'firebird-embedded-st';
  assert(off.pill && off.build?.some((p) => /\/main\.js\?v=\w+$/.test(p)) && off.build.some((p) => p.endsWith('/') || p.endsWith('/index.html')) && off.build.some((p) => new RegExp(`/${engineFile}\\.wasm\\?v=`).test(p))
    && off.build.some((p) => p.endsWith('/manifest.webmanifest')) && off.pak?.some((p) => p.endsWith('/pak/pak0.pak')),
    `the build's files and the pak are cached and the page says offline ready (${off.build?.length} build files, pak: ${off.pak?.join(', ')})`);
  const manifest = await page.evaluate(() => fetch('./manifest.webmanifest').then((r) => r.json())).catch(() => null);
  assert(manifest?.name === 'Firebird Quake 2' && manifest.display === 'standalone' && manifest.icons?.length === 2 && (await page.evaluate(() => document.querySelector('link[rel=manifest]')?.href ?? '')).endsWith('/manifest.webmanifest'),
    'the web app manifest is linked and served, with its two icons');
  const icons = await page.evaluate(() => Promise.all(['./icon-192.png', './icon-512.png'].map((u) => fetch(u).then((r) => r.ok && r.headers.get('content-type'))))).catch(() => []);
  assert(icons.every((t) => /image\/png/.test(t || '')), `the icons are served as PNG (${icons.join(', ')})`);

  if (ready && section('page')) {
    // the loop advances: the frame counter in the stats line changes between reads
    const a = await frames(page); await sleep(700); const b = await frames(page);
    assert(b > a, `frames keep coming (${b - a} in 0.7 s)`);

    // keys reach the game: walk forward, then the quick save and quick load
    await page.mouse.click(480, 360);
    await page.keyboard.down('w'); await sleep(1200); await page.keyboard.up('w');
    await page.keyboard.press('F6');
    let saved = '';
    for (let i = 0; i < 20 && !/Game saved/.test(saved); i++) { await sleep(250); saved = await status(); }
    assert(/Game saved \(demo1, \d+ KB\)/.test(saved), `F6 saves: ${JSON.stringify(saved)}`);
    await clearSeen();
    await page.keyboard.press('F9');
    let loaded = '';
    for (let i = 0; i < 240 && !/Game loaded/.test(loaded); i++) { await sleep(250); loaded = await seenStatus(/Game loaded/); }
    assert(/Game loaded/.test(loaded), `F9 loads: ${JSON.stringify(loaded)}`);
    await sleep(1500);
    assert(/q2_tic \d+ ms/.test(await stats()), `the game runs on after the load: ${await stats()}`);
    const slot = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('firebird-quake2:save:')).length);
    assert(slot >= 1, `a save is in localStorage (${slot} slot(s))`);

    // the menu opens over the game (the loop pauses: no frame is played) and closes again
    await page.keyboard.press('Escape'); await sleep(500);
    const m1 = await frames(page); await sleep(700); const m2 = await frames(page);
    assert(m1 === m2, 'Escape opens the menu and the game pauses');
    await page.keyboard.press('Escape'); await sleep(500);
    const m3 = await frames(page); await sleep(700); const m4 = await frames(page);
    assert(m4 > m3, `Escape again closes it and the game goes on (${m4 - m3} frames in 0.7 s)`);

    // the credits scroll from the game menu; the keys menu (options, customize controls) binds K to attack through
    // the page's keys, kept in the settings, and K then fires; reset defaults puts the keys back
    const menuId = () => page.evaluate(() => window.quake2?.menu?.current?.id ?? null).catch(() => null);
    const press = async (...codes) => { for (const c of codes) { await page.keyboard.press(c); await sleep(120); } };
    await press('Escape', 'Enter', 'ArrowUp', 'Enter');
    assert((await menuId()) === 'credits', 'the game menu\'s last item opens the credits');
    await sleep(1200);
    const scrolled = await page.evaluate(() => performance.now() - (window.quake2.menu.current.start ?? performance.now())).catch(() => 0);
    assert(scrolled > 1000, `which scroll (${scrolled.toFixed(0)} ms in)`);
    await press('Escape', 'Escape', 'ArrowDown', 'ArrowDown', 'Enter', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'Enter');
    assert((await menuId()) === 'keys', 'options, customize controls opens the keys menu');
    await press('Enter', 'KeyK');
    const bound = await page.evaluate(() => ({ attack: window.quake2.settings.binds.attack, stored: JSON.parse(localStorage.getItem('firebird-quake2:settings')).binds.attack, input: window.quake2.input.bound('KeyK') })).catch(() => ({}));
    assert(bound.attack?.join() === 'KeyK' && bound.stored?.join() === 'KeyK' && bound.input === 'attack', `Enter then K binds attack to K, kept in the settings (${JSON.stringify(bound)})`);
    await press('Escape', 'Escape', 'Escape');
    assert((await menuId()) === null, 'Escape leaves the menus');
    const shots = () => page.evaluate(() => window.quake2.sql("SELECT COUNT(*) n FROM sound_events WHERE snd = 'weapons/blastf1a.wav'").then((r) => r[0].N)).catch(() => -1);
    const sh0 = await shots();
    await page.keyboard.down('k'); await sleep(700); await page.keyboard.up('k'); await sleep(300);
    const sh1 = await shots();
    assert(sh1 > sh0 && sh0 >= 0, `K now fires the blaster (${sh0} → ${sh1} shots)`);
    await press('Escape', 'Enter', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'Enter');   // (the main menu's cursor stayed on options; reset defaults is the eleventh row)
    const reset = await page.evaluate(() => window.quake2.settings.binds.attack.join()).catch(() => '');
    assert(reset === 'Control,Mouse1', `reset defaults puts the keys back (${reset})`);
    await press('Escape', 'Escape');
    assert((await menuId()) === null, 'and the menus close');
    // the mouse: the left button fires under the lock (MOUSE1, attack's second default key), the wheel changes weapon,
    // and in the keys menu a button binds (Enter on attack, then the right button)
    // (the lock: Chromium refuses a request made too soon after the menus let the pointer go, so the click is
    // tried until the canvas holds it, and the button held until a shot is heard, a slow runner allowed its time)
    const locked = () => page.evaluate(() => document.pointerLockElement === document.getElementById('screen')).catch(() => false);
    for (let i = 0; i < 10 && !(await locked()); i++) { await page.mouse.click(480, 360); await sleep(500); }
    assert(await locked(), 'a click on the view locks the pointer');
    const sm0 = await shots();
    await page.mouse.down();
    let sm1 = sm0;
    for (let i = 0; i < 30 && !(sm1 > sm0); i++) { await sleep(200); sm1 = await shots(); }
    await page.mouse.up(); await sleep(300);
    assert(sm1 > sm0, `the left mouse button fires the blaster under the lock (${sm0} → ${sm1} shots)`);
    await page.evaluate(() => document.exitPointerLock?.()); await sleep(400);
    if ((await menuId()) !== 'main') await press('Escape');   // (the pointer let go brings the main menu up by itself)
    await press('Enter', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'Enter');   // (the main menu's cursor stayed on options; customize controls is the tenth row)
    assert((await menuId()) === 'keys', `the keys menu again (${await menuId()})`);
    await press('Enter');
    await page.mouse.click(480, 360, { button: 'right' }); await sleep(200);
    const mouseBound = await page.evaluate(() => ({ attack: window.quake2.settings.binds.attack.join(), grab: !!window.quake2.menu.current?.grab, menu: window.quake2.menu.current?.id })).catch(() => ({}));
    assert(mouseBound.attack === 'Mouse2' && !mouseBound.grab && mouseBound.menu === 'keys', `Enter then the right button binds attack to MOUSE2 (${JSON.stringify(mouseBound)})`);
    await press('Escape', 'ArrowDown', 'Enter');   // (back in options, the cursor on customize controls: reset defaults is next)
    await press('Escape', 'Escape');
    assert((await page.evaluate(() => window.quake2.settings.binds.attack.join()).catch(() => '')) === 'Control,Mouse1' && (await menuId()) === null, 'reset defaults puts MOUSE1 back on attack, and the menus close');

    // the tics are paced by the wall clock (20 Hz) and the frames painted between them: the game's clock never runs
    // ahead of the wall's, and at twenty frames a second or more runs at it, within what a runner's jitter loses (a
    // frame past 150 ms drops a tic by design); a slower page (CI's runner paints four a second right after a load)
    // runs at most two tics a frame and falls behind, slow motion as Quake 2's SV_Frame clamp gave it. Every frame
    // that tics paints; a tic counted between the two reads may not have painted yet. Measured once the page has
    // settled (right after a load it is at its slowest), over three seconds.
    const clock = () => page.evaluate(() => ({ game: window.quake2.session.last.TIME_, wall: performance.now(), tics: window.quake2.session.frameNo, paints: window.quake2.paints })).catch(() => null);
    await sleep(1000);
    const k0 = await clock(); await sleep(3000); const k1 = await clock();
    const secs = (k1.wall - k0.wall) / 1000, rate = (k1.game - k0.game) / secs, fps = (k1.paints - k0.paints) / secs;
    const ticFrames = k1.tics - k0.tics, gameTics = Math.round((k1.game - k0.game) / 0.05);
    if (fps >= 20) assert(rate > 0.6 && rate < 1.3, `the game's clock runs at the wall's (${rate.toFixed(2)}× over ${secs.toFixed(1)} s at ${fps.toFixed(0)} fps)`);
    else assert(rate < 1.3 && gameTics >= ticFrames && gameTics <= 2 * ticFrames + 2,
      `a page slower than the tic rate (${fps.toFixed(1)} fps) plays in slow motion, at most two tics a frame (${rate.toFixed(2)}×, ${gameTics} tics in ${ticFrames} frames)`);
    assert(k1.paints - k0.paints >= ticFrames - 1, `the frames painted (${k1.paints - k0.paints}) are at least the frames that ticked (${ticFrames})`);

    // the game as a file (the pointer is not locked here, so the page's controls take clicks): Download writes a
    // .q2sav (a slot's text), and the Saves file input loads one back
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }).catch(() => null), page.click('#save-download')]);
    const dlPath = dl ? await dl.path() : null;
    const dlText = dlPath ? fs.readFileSync(dlPath, 'utf8') : '';
    assert(dl && /^demo1-\d{4}-\d\d-\d\d-\d{4}\.q2sav$/.test(dl.suggestedFilename()) && dlText.startsWith('q2gz1\n'), `Download writes the game as a file (${dl?.suggestedFilename()}, ${(dlText.length / 1024).toFixed(0)} KB)`);
    // (the game's clock says whether the file came back: it ran on a second after the download, and the load sets it back)
    const gameTime = () => page.evaluate(() => window.quake2.session.last.TIME_).catch(() => -1);
    const tSaved = await gameTime();
    await sleep(1000);
    const tOn = await gameTime();
    await clearSeen();
    await page.setInputFiles('#save-file', { name: 'moved.q2sav', mimeType: 'text/plain', buffer: Buffer.from(dlText) });
    let fileLoaded = '';
    for (let i = 0; i < 240 && !/Game loaded/.test(fileLoaded); i++) { await sleep(250); fileLoaded = await seenStatus(/Game loaded/); }
    // (the session's row is the last tic's: the first tic after the load brings the file's clock)
    let tBack = tOn;
    for (let i = 0; i < 40 && tBack >= tOn; i++) { await sleep(100); tBack = await gameTime(); }
    assert(/Game loaded/.test(fileLoaded) && tOn > tSaved + 0.5 && tBack < tOn && tBack <= tSaved + 0.5,
      `the file loads back and the game is where the file had it (${JSON.stringify(fileLoaded)}: the clock at ${tSaved.toFixed(2)} s when saved, ${tOn.toFixed(2)} s before the load, ${tBack.toFixed(2)} s after)`);
    await page.setInputFiles('#save-file', { name: 'junk.q2sav', mimeType: 'text/plain', buffer: Buffer.from('not a save') });
    await sleep(500);
    assert(/is not a saved game/.test(await status()), `a file that is no save is refused: ${JSON.stringify(await status())}`);
    // a slot of the load menu as a file: F2 Enter saves slot 1, F3 opens the load menu on it, d writes it as it is stored
    await page.keyboard.press('F2'); await sleep(300); await page.keyboard.press('Enter');
    let slotSaved = '';
    for (let i = 0; i < 20 && !/Game saved/.test(slotSaved); i++) { await sleep(250); slotSaved = await status(); }
    await page.keyboard.press('F3'); await sleep(300);
    const loadMenu = await page.evaluate(() => ({ id: window.quake2?.menu?.current?.id ?? null, cursor: window.quake2?.menu?.current?.cursor, slot1: localStorage.getItem('firebird-quake2:save:save1') })).catch(() => ({}));
    const [dl3] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }).catch(() => null), page.keyboard.press('KeyD')]);
    const dl3Text = dl3 ? fs.readFileSync(await dl3.path(), 'utf8') : '';
    const stillLoad = await page.evaluate(() => window.quake2?.menu?.current?.id ?? null).catch(() => null);
    assert(/Game saved/.test(slotSaved) && loadMenu.id === 'load' && loadMenu.cursor === 1 && dl3 && dl3.suggestedFilename() === 'save1-demo1.q2sav' && dl3Text === loadMenu.slot1 && stillLoad === 'load',
      `F2 Enter saves slot 1, the load menu opens on it, and d writes the slot as a file, as stored (${dl3?.suggestedFilename()}, ${(dl3Text.length / 1024).toFixed(0)} KB), the menu staying up`);
    await page.keyboard.press('Escape'); await sleep(300);
    await sleep(1500);
    assert(/q2_tic \d+ ms/.test(await stats()), `the game runs on after the file load: ${await stats()}`);

    // two players: the players select starts a new coop game; both clients come with every tic, the screen is
    // split in two views half as high, the game runs on; then one player again, the whole screen
    const state = () => page.evaluate(() => ({ coop: window.quake2?.session?.coop, deathmatch: window.quake2?.session?.deathmatch, clients: window.quake2?.session?.clients?.length,
      views: window.quake2?.renderer?.views, h: window.quake2?.renderer?.h, screenH: window.quake2?.renderer?.screenH, canvasH: document.getElementById('screen').height,
      dm: window.quake2?.session?.clients?.[0]?.DEATHMATCH, monsters: null })).catch(() => ({}));
    await page.selectOption('#players', '2');
    let two = {};
    for (let i = 0; i < 240 && !(two.coop === true && two.clients === 2 && two.views === 2); i++) { await sleep(250); two = await state(); }
    assert(two.coop === true && two.clients === 2 && two.views === 2, `two players: a new coop game with both clients and a split view (${JSON.stringify(two)})`);
    assert(two.h * 2 === two.screenH && two.screenH === two.canvasH, `each view is half the screen (${two.h} of ${two.screenH})`);
    const c1 = await frames(page); await sleep(700); const c2 = await frames(page);
    assert(c2 > c1, `the coop game runs on (${c2 - c1} frames in 0.7 s)`);
    await page.keyboard.press('Escape'); await sleep(500);
    assert((await state()).views === 1, 'the menu over a coop game takes the whole screen');
    await page.keyboard.press('Escape'); await sleep(700);
    assert((await state()).views === 2, 'and the split view comes back with the game');
    // a deathmatch: two clients against each other, the split view, the rows marked
    await page.selectOption('#players', 'dm');
    let dm = {};
    for (let i = 0; i < 240 && !(dm.deathmatch === true && dm.clients === 2 && dm.views === 2 && dm.dm === 1); i++) { await sleep(250); dm = await state(); }
    assert(dm.deathmatch === true && dm.coop === false && dm.clients === 2 && dm.views === 2 && dm.dm === 1, `two players in deathmatch: a new deathmatch with both clients, the split view, the rows marked (${JSON.stringify(dm)})`);
    const monsters = await page.evaluate(() => window.quake2.sql('SELECT COUNT(*) n FROM ents WHERE mtype IS NOT NULL').then((r) => r[0].N)).catch(() => -1);
    assert(monsters === 0, `and no monsters (${monsters})`);
    const d1 = await frames(page); await sleep(700); const d2 = await frames(page);
    assert(d2 > d1, `the deathmatch runs on (${d2 - d1} frames in 0.7 s)`);
    // four players: four clients, the screen in quarters (each view half as wide and half as high), the game runs on
    await page.selectOption('#players', '4');
    let fourp = {};
    const state4 = () => page.evaluate(() => ({ coop: window.quake2?.session?.coop, clients: window.quake2?.session?.clients?.length, views: window.quake2?.renderer?.views,
      w: window.quake2?.renderer?.w, h: window.quake2?.renderer?.h, screenW: window.quake2?.renderer?.screenW, screenH: window.quake2?.renderer?.screenH, players: window.quake2?.settings?.players })).catch(() => ({}));
    for (let i = 0; i < 240 && !(fourp.coop === true && fourp.clients === 4 && fourp.views === 4); i++) { await sleep(250); fourp = await state4(); }
    assert(fourp.coop === true && fourp.clients === 4 && fourp.views === 4 && fourp.players === 4, `four players: a new coop game with four clients and four views (${JSON.stringify(fourp)})`);
    assert(fourp.w * 2 === fourp.screenW && fourp.h * 2 === fourp.screenH, `each view a quarter of the screen (${fourp.w}×${fourp.h} of ${fourp.screenW}×${fourp.screenH})`);
    const q1 = await frames(page); await sleep(700); const q2 = await frames(page);
    assert(q2 > q1, `the game of four runs on (${q2 - q1} frames in 0.7 s)`);
    await page.selectOption('#players', '1');
    let one = {};
    for (let i = 0; i < 240 && !(one.coop === false && one.clients === 1 && one.views === 1); i++) { await sleep(250); one = await state(); }
    assert(one.coop === false && one.clients === 1 && one.views === 1 && one.h === one.screenH, `one player again: a new single-player game on the whole screen (${JSON.stringify(one)})`);

    // the console: the backquote opens the line; `skill 3` sets nightmare for the next game (the setting keeps it, the
    // Skill select shows it through its hidden option, Quake's latched-cvar notice shows), `map demo1` starts a game
    // whose row says 3, and `skill 1` puts medium back
    const skillState = () => page.evaluate(() => ({ setting: window.quake2?.settings?.skill, select: document.getElementById('skill').value,
      shown: document.getElementById('skill').selectedOptions[0]?.textContent, status: document.getElementById('status')?.textContent,
      stored: JSON.parse(localStorage.getItem('firebird-quake2:settings') ?? '{}').skill })).catch(() => ({}));
    const typeCommand = async (line) => { await page.mouse.click(480, 360); await sleep(200); await page.keyboard.press('Backquote'); await sleep(200); await page.keyboard.type(line); await page.keyboard.press('Enter'); await sleep(300); };
    await typeCommand('skill 3');
    const nm = await skillState();
    assert(nm.setting === 3 && nm.stored === 3 && nm.select === '3' && nm.shown === 'Nightmare' && /skill will be changed for next game/.test(nm.status ?? ''),
      `skill 3 at the console sets nightmare for the next game, kept in the settings and shown by the select (${JSON.stringify(nm)})`);
    await typeCommand('map demo1');
    let gskill = -1;
    for (let i = 0; i < 240 && gskill !== 3; i++) { await sleep(250); gskill = await page.evaluate(() => window.quake2.sql('SELECT skill FROM game').then((r) => r[0].SKILL)).catch(() => -1); }
    assert(gskill === 3, `and the next game is played at nightmare (game.skill ${gskill})`);
    for (let i = 0; i < 240 && !/q2_tic \d+ ms/.test(await stats()); i++) await sleep(250);
    await typeCommand('skill 1');
    const md = await skillState();
    assert(md.setting === 1 && md.select === '1' && md.shown === 'Medium', `skill 1 puts medium back (${JSON.stringify({ setting: md.setting, shown: md.shown })})`);
    // the silencer's and the power shield's keys (l and h: default.cfg's s and p are the page's back and pause): with
    // everything given, l silences thirty shots and h turns the power shield on
    await typeCommand('give all');
    const items = () => page.evaluate(() => window.quake2.sql('SELECT silencer_shots, power_armor, inv_silencer FROM player').then((r) => r[0])).catch(() => ({}));
    const it0 = await items();
    await page.keyboard.press('KeyL'); await sleep(300);
    const it1 = await items();
    await page.keyboard.press('KeyH'); await sleep(300);
    const it2 = await items();
    assert(it0.SILENCER_SHOTS === 0 && it1.SILENCER_SHOTS === 30 && it1.INV_SILENCER === it0.INV_SILENCER - 1 && it0.POWER_ARMOR === 0 && it2.POWER_ARMOR === 1,
      `l uses the silencer (${it0.SILENCER_SHOTS} → ${it1.SILENCER_SHOTS} silenced shots) and h the power shield (on: ${it2.POWER_ARMOR})`);
    // the notify lines (src/notify.js): the game's answer to `use nosuch` ("unknown item: nosuch", a print) is drawn at the
    // top for three seconds; the console opened again shows its scrollback with the line typed and the print, and hides
    // it when it closes
    await typeCommand('use nosuch');
    const nl = await page.evaluate(() => { const q = window.quake2; return { lines: q.notify.lines(q.session.last.TIME_), log: q.notify.log(6) }; }).catch(() => ({}));
    await page.keyboard.press('Backquote'); await sleep(200);
    const opened = await page.evaluate(() => ({ shown: !document.getElementById('conlog').hidden, text: document.getElementById('conlog').textContent })).catch(() => ({}));
    await page.keyboard.press('Escape'); await sleep(200);
    const closed = await page.evaluate(() => document.getElementById('conlog').hidden).catch(() => false);
    assert(nl.lines?.includes('unknown item: nosuch') && nl.log?.includes(']use nosuch') && opened.shown && /\]use nosuch\nunknown item: nosuch/.test(opened.text ?? '') && closed,
      `the print is drawn in the notify lines and kept in the scrollback after the line typed, which the console shows and hides (${JSON.stringify({ lines: nl.lines, log: nl.log })})`);
    // condump downloads the scrollback as <name>.txt (Con_Dump_f), the lines typed and the answers in it; clear empties it (Con_Clear_f)
    const [dumpDl] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }).catch(() => null), typeCommand('condump mylog')]);
    const dumpText = dumpDl ? fs.readFileSync(await dumpDl.path(), 'utf8') : '';
    await typeCommand('clear');
    const clearedLog = await page.evaluate(() => ({ log: window.quake2.notify.log(64), shown: !document.getElementById('conlog').hidden })).catch(() => ({}));
    assert(dumpDl && dumpDl.suggestedFilename() === 'mylog.txt' && /^\]use nosuch\nunknown item: nosuch$/m.test(dumpText) && dumpText.endsWith(']condump mylog\n')
      && Array.isArray(clearedLog.log) && clearedLog.log.length === 0 && !clearedLog.shown,
      `condump writes the scrollback as mylog.txt (${dumpText.split('\n').length - 1} lines) and clear empties it (${JSON.stringify(clearedLog)})`);
    // logfile 1 writes the scrollback to qconsole.log as it grows (the file store keeps it); logfile 0 downloads it: the lines typed and
    // the answers since. developer 1 puts the page's warnings (console.warn's) on the console, 0 keeps them off it
    await typeCommand('logfile 1'); await typeCommand('echo logged line'); await sleep(1500);
    const lf1 = await page.evaluate(() => window.quake2.logfile).catch(() => ({}));
    const [logDl] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }).catch(() => null), typeCommand('logfile 0')]);
    const logText = logDl ? fs.readFileSync(await logDl.path(), 'utf8') : '';
    const lf0 = await page.evaluate(() => window.quake2.logfile).catch(() => ({}));
    assert(lf1.on === true && lf1.kept > 0 && logDl && logDl.suggestedFilename() === 'qconsole.log' && /^\]echo logged line\nlogged line$/m.test(logText) && logText.endsWith(']logfile 0\n') && lf0.on === false && lf0.kept === 0,
      `logfile 1 keeps the scrollback as qconsole.log (${lf1.kept} characters flushed), logfile 0 downloads it (${logText.split('\n').length - 1} lines) and drops it`);
    // s_khz 22 makes the next snd_restart's context at 22050 (soundinfo says so), 44 the browser's own again; cl_showclamp reaches the settings
    await typeCommand('s_khz 22'); await typeCommand('snd_restart'); await sleep(500);
    const khz22 = await page.evaluate(() => ({ s: window.quake2.settings.sKhz, rate: window.quake2.audio.ctx?.sampleRate })).catch(() => ({}));
    await typeCommand('soundinfo'); const si22 = await status();
    await typeCommand('s_khz 44'); await typeCommand('snd_restart'); await sleep(500);
    const khz44 = await page.evaluate(() => ({ s: window.quake2.settings.sKhz, rate: window.quake2.audio.ctx?.sampleRate })).catch(() => ({}));
    await typeCommand('cl_showclamp 1');
    const clampOn = await page.evaluate(() => window.quake2.settings.clShowclamp).catch(() => null);
    await typeCommand('cl_showclamp 0');
    assert(khz22.s === 22 && khz22.rate === 22050 && /22050 Hz/.test(si22) && khz44.s === 44 && khz44.rate !== 22050 && clampOn === true,
      `s_khz 22 and snd_restart make the mixer at 22050 (${JSON.stringify(khz22)}, "${si22}"), 44 the browser's own again (${khz44.rate}); cl_showclamp reaches the settings (${clampOn})`);
    // s_mixahead reaches the mixer's lead; s_testsound 1 plays the sine with the mix muted, 0 brings the mix back at the volume
    await typeCommand('s_mixahead 0.3');
    const mixLead = await page.evaluate(() => ({ s: window.quake2.settings.sMixahead, a: window.quake2.audio.mixahead })).catch(() => ({}));
    await typeCommand('s_mixahead 0.05');
    await typeCommand('s_testsound 1');
    const tone = await page.evaluate(() => ({ s: window.quake2.settings.sTestsound, on: !!window.quake2.audio.testTone, hz: window.quake2.audio.testTone?.osc.frequency.value, master: window.quake2.audio.master?.gain.value })).catch(() => ({}));
    await typeCommand('s_testsound 0');
    const toneOff = await page.evaluate(() => ({ on: !!window.quake2.audio.testTone, master: window.quake2.audio.master?.gain.value })).catch(() => ({}));
    assert(mixLead.s === 0.3 && mixLead.a === 0.3 && tone.s === true && tone.on === true && tone.hz > 300 && tone.master === 0 && toneOff.on === false && toneOff.master > 0,
      `s_mixahead reaches the mixer (${JSON.stringify(mixLead)}); s_testsound plays the sine (${tone.hz?.toFixed(0)} Hz) with the mix muted and 0 brings it back (${JSON.stringify(toneOff)})`);
    // log_stats 1 writes a line a painted frame to stats.log (the header first), 0 downloads it; in_joystick 0 leaves the pads unread;
    // cl_paused shows the pause's state
    await typeCommand('log_stats 1'); await sleep(1500);
    const ls1 = await page.evaluate(() => window.quake2.logStats).catch(() => ({}));
    const [statsDl] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }).catch(() => null), typeCommand('log_stats 0')]);
    const statsText = statsDl ? fs.readFileSync(await statsDl.path(), 'utf8') : '';
    const statsLines = statsText.split('\n').filter((l) => l);
    await typeCommand('in_joystick 0');
    const joyOff = await page.evaluate(() => ({ s: window.quake2.settings.inJoystick, i: window.quake2.input.joystick })).catch(() => ({}));
    await typeCommand('in_joystick 1');
    const joyOn = await page.evaluate(() => ({ s: window.quake2.settings.inJoystick, i: window.quake2.input.joystick })).catch(() => ({}));
    await typeCommand('cl_paused'); const cp0 = await status();
    await typeCommand('pause'); await typeCommand('cl_paused'); const cp1 = await status();
    await typeCommand('pause'); await typeCommand('cl_paused'); const cp2 = await status();
    // cl_stereo: the view drawn for two eyes 8 units apart, the left eye's kept and differing from the right's; off, none kept
    await typeCommand('cl_stereo_separation 8'); await typeCommand('cl_stereo 1'); await sleep(600);
    const st1 = await page.evaluate(() => { const r = window.quake2.renderer; const L = r.stereoLeft; let d = 0; if (L) for (let i = 0; i < L.length; i++) if (L[i] !== r.fb[i]) d++; return { kept: !!L, differ: d, of: r.fb.length }; }).catch(() => ({}));
    await typeCommand('cl_stereo 0'); await typeCommand('cl_stereo_separation -0.4'); await sleep(400);
    const st0 = await page.evaluate(() => window.quake2.renderer.stereoLeft === null).catch(() => false);
    assert(st1.kept && st1.differ > 100 && st0, `cl_stereo 1 draws the left eye apart from the right (${st1.differ} of ${st1.of} pixels differ), off none is kept (${st0})`);
    // paused (sv_paused): paused 1 pauses, paused 0 goes on
    await typeCommand('paused 1'); const pz1 = await page.evaluate(() => window.quake2.paused).catch(() => null);
    await typeCommand('paused 0'); const pz0 = await page.evaluate(() => window.quake2.paused).catch(() => null);
    assert(pz1 === true && pz0 === false, `paused 1 pauses the game and paused 0 goes on (${pz1}, ${pz0})`);
    assert(ls1.on === true && ls1.kept > 0 && statsDl && statsDl.suggestedFilename() === 'stats.log' && statsLines[0] === 'entities,dlights,parts,frame time' && statsLines.length > 5 && statsLines.slice(1).every((l) => /^\d+,\d+,\d+,\d+$/.test(l))
      && joyOff.s === false && joyOff.i === false && joyOn.s === true && joyOn.i === true && cp0 === '"cl_paused" is "0"' && cp1 === '"cl_paused" is "1"' && cp2 === '"cl_paused" is "0"',
      `log_stats keeps a line a frame as stats.log (${statsLines.length} lines downloaded, the header first; ${JSON.stringify(ls1)}; the first line out of shape: ${JSON.stringify(statsLines.find((l, i) => i > 0 && !/^\d+,\d+,\d+,\d+$/.test(l)) ?? null)}), in_joystick reaches the input (${JSON.stringify(joyOff)} → ${JSON.stringify(joyOn)}), cl_paused follows pause (${cp0}, ${cp1}, ${cp2})`);
    // the joy_ cvars reach the settings and the input's pad reading (Input.joy), and the defaults come back
    await typeCommand('joy_yawthreshold 0.5'); await typeCommand('joy_pitchsensitivity -1');
    const joyc = await page.evaluate(() => ({ t: window.quake2.settings.joyYawthreshold, s: window.quake2.settings.joyPitchsensitivity, it: window.quake2.input.joy?.yawThreshold, is: window.quake2.input.joy?.pitchSensitivity })).catch(() => ({}));
    await typeCommand('joy_yawthreshold 0.15'); await typeCommand('joy_pitchsensitivity 1');
    const joycBack = await page.evaluate(() => ({ t: window.quake2.settings.joyYawthreshold, it: window.quake2.input.joy?.yawThreshold, is: window.quake2.input.joy?.pitchSensitivity })).catch(() => ({}));
    assert(joyc.t === 0.5 && joyc.s === -1 && joyc.it === 0.5 && joyc.is === -1 && joycBack.t === 0.15 && joycBack.it === 0.15 && joycBack.is === 1,
      `joy_yawthreshold and joy_pitchsensitivity reach the settings and the pad reading (${JSON.stringify(joyc)}) and the defaults come back (${JSON.stringify(joycBack)})`);
    // impulse 12 at the console is the next command's: the weapon changes (weapnext's), 22 changes it back; in_mouse 0 leaves the mouse unread
    // (the input's mouseOn), 1 reads it again; in_restart forgets the pads' presses
    const weaponNow = () => page.evaluate(() => window.quake2.session.last?.WEAPON ?? null).catch(() => null);
    const w0 = await weaponNow();
    await typeCommand('impulse 12');
    let w1 = w0;
    for (let i = 0; i < 20 && w1 === w0; i++) { await sleep(150); w1 = await weaponNow(); }
    await typeCommand('impulse 22');
    let w2 = w1;
    for (let i = 0; i < 20 && w2 !== w0; i++) { await sleep(150); w2 = await weaponNow(); }
    await typeCommand('in_mouse 0');
    const imOff = await page.evaluate(() => ({ s: window.quake2.settings.inMouse, m: window.quake2.input.mouseOn })).catch(() => ({}));
    await typeCommand('in_mouse 1');
    const imOn = await page.evaluate(() => ({ s: window.quake2.settings.inMouse, m: window.quake2.input.mouseOn })).catch(() => ({}));
    await page.evaluate(() => { window.quake2.input.pads[0] = { held: new Set([1]), last: null }; }).catch(() => undefined);
    await typeCommand('in_restart');
    const irs = await page.evaluate(() => window.quake2.input.pads.length).catch(() => -1);
    assert(w0 !== null && w1 !== w0 && w2 === w0 && imOff.s === false && imOff.m === false && imOn.s === true && imOn.m === true && irs === 0,
      `impulse 12 changes the weapon (${w0} → ${w1}) and impulse 22 changes it back (${w2}); in_mouse reaches the settings and the input (${JSON.stringify(imOff)} → ${JSON.stringify(imOn)}); in_restart forgets the pads (${irs})`);
    await typeCommand('developer 1');
    await page.evaluate(() => console.warn('dev note', 7)); await sleep(200);
    const devOn = await page.evaluate(() => window.quake2.notify.log(4)).catch(() => []);
    await typeCommand('developer 0');
    await page.evaluate(() => console.warn('quiet note')); await sleep(200);
    const devOff = await page.evaluate(() => window.quake2.notify.log(4)).catch(() => []);
    assert(devOn.includes('dev note 7') && !devOff.includes('quiet note'), `developer 1 puts a warning on the console (${JSON.stringify(devOn)}), developer 0 keeps it off (${JSON.stringify(devOff)})`);
    // echo, cmdlist, version and pause: the words printed, the commands counted (listed in the scrollback), the build named,
    // the game paused and on again
    await typeCommand('echo Hello, World!');
    const echoed = await status();
    await typeCommand('version');
    const ver = await status();
    await typeCommand('cmdlist');
    const cl = await page.evaluate(() => ({ status: document.getElementById('status').textContent, log: window.quake2.notify.log(100).length })).catch(() => ({}));
    await typeCommand('pause');
    const p1 = await page.evaluate(() => window.quake2.paused).catch(() => null);
    await typeCommand('pause');
    const p2 = await page.evaluate(() => window.quake2.paused).catch(() => null);
    assert(echoed === 'Hello, World!' && /^Firebird Quake 2 \d+\.\d+\.\d+ build \w+, firebird-wasm \d+\.\d+\.\d+, Firebird \d/.test(ver) && /^\d+ commands$/.test(cl.status ?? '') && cl.log > 60 && p1 === true && p2 === false,
      `echo prints its words (${echoed}), version names the build (${ver}), cmdlist counts the commands (${cl.status}, ${cl.log} lines in the scrollback), pause pauses and unpauses (${p1}, ${p2})`);
    // path, dir and the listings: the pak named with its files, the maps listed by a wildcard, the models, images and sounds counted
    await typeCommand('path'); const pathLine = await status();
    await typeCommand('dir maps/*.bsp');
    const dirRes = await page.evaluate(() => ({ status: document.getElementById('status').textContent, log: window.quake2.notify.log(6).join('|') })).catch(() => ({}));
    await typeCommand('modellist'); const models = await status();
    await typeCommand('imagelist'); const images = await status();
    await typeCommand('soundlist'); const sounds = await status();
    assert(/^Current search path: pak0\.pak \(\d{3,} files, the demo's, \.\/pak\/pak0\.pak\)$/.test(pathLine) && dirRes.status === 'dir maps/*.bsp: 3 files' && /Directory of pak0\.pak\/maps\/\*\.bsp\|----\|demo1\.bsp\|demo2\.bsp\|demo3\.bsp/.test(dirRes.log ?? '')
      && /^\d{2,} models loaded, \d{6,} bytes$/.test(models) && /^\d{2,} images, \d{5,} texels$/.test(images) && /^\d+ sounds loaded, \d+ bytes$/.test(sounds),
      `path names the pak (${pathLine}), dir lists the maps (${dirRes.status}: ${dirRes.log}), modellist, imagelist and soundlist count what is loaded (${models}; ${images}; ${sounds})`);
    // the chat: T (messagemode) brings the chat prompt up over the view (Key_Message: the console stays closed, the keys type
    // the line), Enter says it and the words go to the message line by the player's name (Cmd_Say_f), drawn in the notify
    // lines; messagemode2 at the console is the team's prompt, Escape drops it with nothing said
    await page.mouse.click(480, 360); await sleep(200);
    await page.keyboard.press('KeyT'); await sleep(200);
    const chatUp = await page.evaluate(() => ({ hidden: document.getElementById('cmdline').hidden, chat: window.quake2.chat })).catch(() => ({}));
    await page.keyboard.type('Hello, World!'); await sleep(200);
    const chatTyped = await page.evaluate(() => window.quake2.chat).catch(() => null);
    await page.keyboard.press('Enter'); await sleep(400);
    const chat = await page.evaluate(() => { const q = window.quake2; return { lines: q.notify.lines(q.session.last.TIME_), msg: q.session.last.MSG, chat: q.chat }; }).catch(() => ({}));
    await typeCommand('messagemode2');
    const team = await page.evaluate(() => ({ chat: window.quake2.chat, hidden: document.getElementById('cmdline').hidden })).catch(() => ({}));
    await page.keyboard.type('secret'); await page.keyboard.press('Escape'); await sleep(300);
    const dropped = await page.evaluate(() => ({ chat: window.quake2.chat, msg: window.quake2.session.last.MSG })).catch(() => ({}));
    assert(chatUp.hidden && chatUp.chat?.team === false && chatUp.chat.text === '' && chatTyped?.text === 'Hello, World!' && chat.chat === null && chat.msg === 'player 1: Hello, World!' && chat.lines?.includes('player 1: Hello, World!')
      && team.chat?.team === true && team.hidden && dropped.chat === null && dropped.msg !== 'player 1: secret',
      `T brings the chat prompt up, the line typed reaches the message line by the player's name on Enter; messagemode2 is the team's prompt, Escape drops it (${JSON.stringify({ chatUp, chatTyped, chat, team, dropped })})`);
    // rtc_ice: the ICE server for the network game, kept in the settings and shown; cleared again before the network
    // section below (a relay that is not there would hold each offer three seconds)
    await typeCommand('rtc_ice turn:relay.example.org:3478 ace secret');
    const ice = await page.evaluate(() => ({ setting: window.quake2.settings.rtcIce, stored: JSON.parse(localStorage.getItem('firebird-quake2:settings')).rtcIce, status: document.getElementById('status')?.textContent })).catch(() => ({}));
    await typeCommand('rtc_ice none');
    const iceOff = await page.evaluate(() => window.quake2.settings.rtcIce).catch(() => null);
    assert(ice.setting === 'turn:relay.example.org:3478 ace secret' && ice.stored === ice.setting && /rtc_ice: turn:relay.example.org:3478 for the next network game/.test(ice.status ?? '') && iceOff === '',
      `rtc_ice keeps a TURN server in the settings for the next network game, and none clears it (${JSON.stringify(ice)})`);
    // the settings as cvars: sensitivity and name set at the console reach the settings (stored), the name the game's
    // player row as the player setup's does; cvarlist shows them
    await typeCommand('sensitivity 5');
    await typeCommand('name Ace');
    let cvName = '';
    for (let i = 0; i < 20 && cvName !== 'Ace'; i++) { await sleep(250); cvName = await page.evaluate(() => window.quake2.session.last.NETNAME).catch(() => ''); }
    // save and load with a name: save mine keeps a save of its own beside the slots, load mine plays it, load nosuch says so; save save2
    // writes the menus' second slot
    await typeCommand('save mine');
    let named = '';
    for (let i = 0; i < 20 && !/Game saved/.test(named); i++) { await sleep(250); named = await status(); }
    const namedKey = await page.evaluate(() => (localStorage.getItem('firebird-quake2:save:mine') ?? '').slice(0, 5)).catch(() => '');
    await clearSeen();
    await typeCommand('load mine');
    let namedLoaded = '';
    for (let i = 0; i < 240 && !/Game loaded/.test(namedLoaded); i++) { await sleep(250); namedLoaded = await seenStatus(/Game loaded/); }
    await typeCommand('load nosuch'); const noSuch = await status();
    await typeCommand('save save2');
    let slot2 = null;
    for (let i = 0; i < 20 && !slot2; i++) { await sleep(250); slot2 = await page.evaluate(() => localStorage.getItem('firebird-quake2:save:save2')).catch(() => null); }
    await page.evaluate(() => { localStorage.removeItem('firebird-quake2:save:mine'); localStorage.removeItem('firebird-quake2:save:save2'); }).catch(() => undefined);
    assert(/Game saved/.test(named) && namedKey === 'q2gz1' && /Game loaded/.test(namedLoaded) && noSuch === 'No such savegame: nosuch' && typeof slot2 === 'string' && slot2.startsWith('q2gz1'),
      `save mine keeps a save of its own (${namedKey}), load mine plays it ("${namedLoaded}"), load nosuch says so ("${noSuch}"), save save2 writes the second slot`);
    // scr_conspeed 1: the console drops over half a second (SCR_RunConsole's half screen at a screen a second); 0 at once
    await typeCommand('scr_conspeed 1');
    await page.keyboard.press('Backquote'); await sleep(100);
    const drop1 = await page.evaluate(() => ({ ms: window.quake2.conDrop?.ms, anim: document.getElementById('cmdline').getAnimations()[0]?.effect.getTiming().duration ?? null })).catch(() => ({}));
    await page.keyboard.press('Escape'); await sleep(100);
    await typeCommand('scr_conspeed 0');
    await page.keyboard.press('Backquote'); await sleep(100);
    const drop0 = await page.evaluate(() => ({ ms: window.quake2.conDrop?.ms, anims: document.getElementById('cmdline').getAnimations().length })).catch(() => ({}));
    await page.keyboard.press('Escape'); await sleep(100);
    await typeCommand('scr_conspeed 3');
    assert(drop1.ms === 500 && drop1.anim === 500 && drop0.ms === 0 && drop0.anims === 0, `scr_conspeed 1 drops the console over 500 ms (${JSON.stringify(drop1)}), 0 at once (${JSON.stringify(drop0)})`);
    await typeCommand('cvarlist');
    const cvLog = await page.evaluate(() => window.quake2.notify.log(300)).catch(() => []);
    const cv = await page.evaluate(() => ({ sens: window.quake2.settings.sensitivity, stored: JSON.parse(localStorage.getItem('firebird-quake2:settings')).sensitivity, name: window.quake2.settings.name, list: document.getElementById('status')?.textContent })).catch(() => ({}));
    assert(cv.sens === 5 && cv.stored === 5 && cv.name === 'Ace' && cvName === 'Ace' && /sensitivity "5"/.test(cv.list ?? '') && /name "Ace"/.test(cv.list ?? '')
      && cvLog.some((l) => /^\* SL skill "\d"$/.test(l)) && cvLog.some((l) => /^\* {4}vid_ref "(soft|sql)"$/.test(l)) && cvLog.some((l) => /^\d+ cvars$/.test(l)),
      `sensitivity and name at the console reach the settings and the game's row, cvarlist shows them (${JSON.stringify(cv)}) and its flagged lines in the scrollback (${JSON.stringify(cvLog.filter((l) => /skill|vid_ref|cvars$/.test(l)))})`);
    // the mouse look cvars reach the settings (free look is on by default; +mlook on \ by default), the options menu shows them
    await typeCommand('freelook 0'); await typeCommand('lookspring 1');
    const ml = await page.evaluate(() => ({ freelook: window.quake2.settings.freelook, lookspring: window.quake2.settings.lookspring, mlook: window.quake2.settings.binds.mlook.join() })).catch(() => ({}));
    await typeCommand('freelook 1'); await typeCommand('lookspring 0');
    assert(ml.freelook === false && ml.lookspring === true && ml.mlook === 'Backslash', `freelook 0 and lookspring 1 at the console reach the settings, +mlook on \\ by default (${JSON.stringify(ml)})`);
    // score in single player shows nothing (Cmd_Score_f: coop or deathmatch alone); the shared game's check is further down
    await typeCommand('score');
    const sc1 = await page.evaluate(() => window.quake2.screens).catch(() => ({}));
    assert(sc1.scores === false && !sc1.help && !sc1.inventory, `score in single player shows no score board (${JSON.stringify(sc1)})`);
    // viewsize (SCR_CalcVrect): the 3D view's rectangle within the screen, the backtile around it; sizeup and sizedown step it by
    // ten, = and - by default (default.cfg); the SQL's frustum follows the rectangle
    const vrect = () => page.evaluate(() => window.quake2.sql('SELECT w, h FROM viewcfg').then((r) => ({ setting: window.quake2.settings.viewsize, vr: window.quake2.renderer.vr, sqlW: r[0].W, sqlH: r[0].H, tile: !!window.quake2.renderer.backtile }))).catch(() => ({}));
    await typeCommand('viewsize 60');
    const vs60 = await vrect();
    await typeCommand('sizeup');
    const vs70 = await vrect();
    await page.keyboard.press('Equal'); await sleep(300);
    const vs80 = await vrect();
    await page.keyboard.press('Minus'); await sleep(300);
    const vs70b = await vrect();
    await typeCommand('viewsize 100');
    const vs100 = await vrect();
    assert(vs60.setting === 60 && vs60.vr?.w === 192 && vs60.vr?.h === 144 && vs60.vr?.x === 64 && vs60.vr?.y === 48 && vs60.sqlW === 192 && vs60.sqlH === 144 && vs60.tile
      && vs70.setting === 70 && vs70.vr?.w === 224 && vs80.setting === 80 && vs80.vr?.w === 256 && vs70b.setting === 70 && vs100.setting === 100 && vs100.vr?.w === 320 && vs100.vr?.x === 0 && vs100.sqlW === 320,
      `viewsize 60 draws the view in a 192×144 rectangle at 64,48 with the backtile around it and the SQL's frustum its size, sizeup and = step it up, - down, viewsize 100 is the whole screen again (${JSON.stringify({ vs60, vs70, vs80, vs70b, vs100 })})`);
    // ref_soft's switches: r_novis marks every leaf (the frame has more faces), r_fullbright lights everything (the painter's flag, its
    // surfaces built again), r_speeds prints the frame's figures on the console's line once a second; back to the defaults after
    // (the faces the kept vis set holds for the eye's cluster, counted after a frame query: r_novis marks every leaf, so the set grows;
    // the faces in the frame itself would depend on where the view looks between the two counts)
    const setFaces = () => page.evaluate(() => window.quake2.sql('SELECT COUNT(*) c FROM frame_faces_fast').then(() => window.quake2.sql('SELECT COUNT(*) c FROM vis_faces WHERE slot = (SELECT vis_slot FROM viewcfg WHERE id = 1)')).then((r) => r[0].C)).catch(() => -1);
    const withPvs = await setFaces();
    await typeCommand('r_novis 1'); await sleep(300);
    const novis = await page.evaluate(() => window.quake2.sql('SELECT novis FROM viewcfg').then((r) => ({ novis: r[0].NOVIS, setting: window.quake2.settings.rNovis }))).catch(() => ({}));
    const allFaces = await setFaces();
    await typeCommand('r_novis 0');
    await typeCommand('r_fullbright 1');
    const fb1 = await page.evaluate(() => ({ flag: window.quake2.renderer.fullbright, setting: window.quake2.settings.rFullbright })).catch(() => ({}));
    await typeCommand('r_fullbright 0');
    await typeCommand('r_speeds 1');
    let speeds = null;
    for (let i = 0; i < 20 && !speeds; i++) { await sleep(200); speeds = await page.evaluate(() => window.quake2.notify.log(64).find((l) => / ms, \d+ wpoly \d+ epoly/.test(l)) ?? null).catch(() => null); }
    await typeCommand('r_speeds 0');
    const rDefaults = await page.evaluate(() => ({ fullbright: window.quake2.renderer.fullbright, novis: window.quake2.settings.rNovis, speeds: window.quake2.settings.rSpeeds, ents: window.quake2.settings.rDrawentities, world: window.quake2.settings.rDrawworld })).catch(() => ({}));
    assert(novis.novis === 1 && novis.setting === true && allFaces > withPvs && withPvs > 0 && fb1.flag === true && fb1.setting === true && typeof speeds === 'string'
      && rDefaults.fullbright === false && rDefaults.novis === false && rDefaults.speeds === false && rDefaults.ents === true && rDefaults.world === true,
      `r_novis 1 marks every leaf (the set holds ${allFaces} faces against the PVS's ${withPvs}), r_fullbright 1 sets the painter's flag, r_speeds 1 prints the frame's figures ("${speeds}"), and the switches come back (${JSON.stringify(rDefaults)})`);
    // r_lockpvs reaches the view's row and the settings; r_dspeeds prints the painter's times in detail
    await typeCommand('r_lockpvs 1'); await sleep(300);
    const lock = await page.evaluate(() => window.quake2.sql('SELECT lockpvs l FROM viewcfg').then((r) => ({ row: r[0].L, setting: window.quake2.settings.rLockpvs }))).catch(() => ({}));
    await typeCommand('r_lockpvs 0'); await sleep(300);
    const unlock = await page.evaluate(() => window.quake2.sql('SELECT lockpvs l FROM viewcfg').then((r) => r[0].L)).catch(() => null);
    await typeCommand('r_dspeeds 1');
    let dspeeds = null;
    for (let i = 0; i < 20 && !dspeeds; i++) { await sleep(200); dspeeds = await page.evaluate(() => window.quake2.notify.log(64).find((l) => /^[\d.]+ ms world, [\d.]+ ms ents, [\d.]+ ms fx, [\d.]+ ms rest$/.test(l)) ?? null).catch(() => null); }
    await typeCommand('r_dspeeds 0');
    assert(lock.row === 1 && lock.setting === true && unlock === 0 && typeof dspeeds === 'string', `r_lockpvs 1 holds the view's cluster on the row (${JSON.stringify(lock)}) and 0 lets it go (${unlock}); r_dspeeds prints the painter's times ("${dspeeds}")`);
    // serverinfo, userinfo and status: the game's cvars, this page's userinfo and the clients, on the line (status's lines in the scrollback too)
    await typeCommand('serverinfo');
    const svInfo = await status();
    await typeCommand('userinfo');
    const usInfo = await status();
    await typeCommand('status');
    const stLine = await page.evaluate(() => ({ line: document.getElementById('status')?.textContent, log: window.quake2.notify.log(8) })).catch(() => ({}));
    assert(/^Server info settings: mapname "demo1" · deathmatch "0" · coop "0" · dmflags "\d+" · fraglimit "\d+" · timelimit "\d+" · cheats "\d" · skill "\d" · hostname "noname" · needpass "0"$/.test(svInfo)
      && /^User info settings: name "[^"]*" · hand "0" · gender "male" · msg "1" · fov "90" · spectator "0" · rate "500000" · skin "male\/grunt"$/.test(usInfo) && /^map: demo1 · 1 client: 1 .+ 0 frags, 0 ms$/.test(stLine.line ?? '')
      && stLine.log?.includes('num score ping name'),
      `serverinfo lists the game's cvars ("${svInfo}"), userinfo this page's ("${usInfo}"), status the map and the client ("${stLine.line}", the lines in the scrollback)`);
    // playerlist (3.20's) lists the client's time in the game, ping, score and name; cmd god runs god here (Cmd_ForwardToServer_f at a page of its own)
    await typeCommand('playerlist');
    const plLine = await page.evaluate(() => ({ line: document.getElementById('status')?.textContent, log: window.quake2.notify.log(3) })).catch(() => ({}));
    const godAt = async () => page.evaluate(async () => ((await window.quake2.sql('SELECT e.flags FROM player p JOIN ents e ON e.id = p.ent_id WHERE p.id = 1'))[0]?.FLAGS ?? 0) & 16).catch(() => -1);
    const cg0 = await godAt();
    await typeCommand('cmd god'); await sleep(300); const cg1 = await godAt();
    await typeCommand('cmd god'); await sleep(300); const cg2 = await godAt();
    assert(/^\d\d:\d\d {4}0 {3}0 .+$/.test(plLine.line ?? '') && plLine.log?.some((l) => /^\d\d:\d\d {4}0 {3}0 /.test(l)) && cg0 === 0 && cg1 === 16 && cg2 === 0,
      `playerlist lists the client's time in the game, ping, score and name ("${plLine.line}", the line in the scrollback), cmd god runs god here and again puts it off (${cg0} → ${cg1} → ${cg2})`);
    // skins lists the client's name and skin; toggleconsole typed at the console (which Enter closed) brings it back up and Escape closes it;
    // togglechat does the same with the notify lines cleared off the view
    await typeCommand('skins');
    const skLine = await status();
    await typeCommand('toggleconsole'); await sleep(200);
    const tcUp = await page.evaluate(() => !document.getElementById('cmdline').hidden).catch(() => null);
    await page.keyboard.press('Escape'); await sleep(200);
    const tcDown = await page.evaluate(() => !document.getElementById('cmdline').hidden).catch(() => null);
    await typeCommand('echo a line to clear'); await typeCommand('togglechat'); await sleep(200);
    const tch = await page.evaluate(() => ({ up: !document.getElementById('cmdline').hidden, lines: window.quake2.notify.lines(window.quake2.session.last.TIME_).length })).catch(() => ({}));
    await page.keyboard.press('Escape'); await sleep(200);
    assert(/^1: .+\\male\/grunt$/.test(skLine) && tcUp === true && tcDown === false && tch.up === true && tch.lines === 0,
      `skins lists the client's name and skin ("${skLine}"); toggleconsole brings the console up (${tcUp}) and Escape closes it (${tcDown}); togglechat brings it up with the notify lines cleared (${JSON.stringify(tch)})`);
    // dumpuser 1 prints this page's client's userinfo in the scrollback as Info_Print laid it out; a client not in the game is not
    // active; the flood cvars are on the game row (flood_waitdelay 20 reaches it)
    await typeCommand('dumpuser 1');
    const du = await page.evaluate(() => ({ line: document.getElementById('status')?.textContent, log: window.quake2.notify.log(12) })).catch(() => ({}));   // (the layout's ten lines and the line summing them)
    await typeCommand('dumpuser 3');
    const du3 = await status();
    await typeCommand('flood_waitdelay 20');
    const fl = await page.evaluate(async () => (await window.quake2.sql('SELECT flood_msgs m, flood_waitdelay w FROM game'))[0]).catch(() => ({}));
    await typeCommand('flood_waitdelay 10');
    assert(/^client 1: name "[^"]*" · hand "0" · gender "male" · msg "1" · fov "90" · spectator "0" · rate "500000" · skin "male\/grunt"$/.test(du.line ?? '') && du.log?.includes('userinfo') && du.log?.includes('--------') && du.log?.some((l) => /^hand {16}0$/.test(l))
      && du3 === 'Client 3 is not active' && fl?.M === 4 && fl?.W === 20,
      `dumpuser 1 prints this page's userinfo in the scrollback and sums it on the line ("${du.line}"), client 3 is not active ("${du3}"), flood_waitdelay 20 reaches the game row (${JSON.stringify(fl)})`);
    // host_speeds 1 prints a frame's times on the line once a second as Qcommon_Frame did; m_filter reaches the settings
    await typeCommand('host_speeds 1'); await typeCommand('m_filter 1');
    let hs = null;
    for (let i = 0; i < 20 && !hs; i++) { await sleep(200); hs = await page.evaluate(() => window.quake2.notify.log(64).find((l) => /^all: *\d+ sv: *\d+ gm: *\d+ cl: *\d+ rf: *\d+$/.test(l)) ?? null).catch(() => null); }
    const mf = await page.evaluate(() => window.quake2.settings.mFilter).catch(() => null);
    await typeCommand('host_speeds 0'); await typeCommand('m_filter 0');
    assert(typeof hs === 'string' && mf === true, `host_speeds prints the frame's times ("${hs}"), m_filter reaches the settings (${mf})`);
    // cd_nocd 1 stops the music and cd_loopcount, cd_looptrack reach the audio; off again, the map's track plays
    await typeCommand('cd_loopcount 2'); await typeCommand('cd_looptrack 3'); await typeCommand('cd_nocd 1'); await sleep(300);
    const cd1 = await page.evaluate(() => ({ count: window.quake2.audio.loopCount, loop: window.quake2.audio.loopTrack, nocd: window.quake2.audio.nocd, music: window.quake2.audio.music?.kind ?? null })).catch(() => ({}));
    await typeCommand('cd_nocd 0'); await typeCommand('cd_loopcount 4'); await typeCommand('cd_looptrack 11'); await sleep(500);
    const cd0 = await page.evaluate(() => ({ count: window.quake2.audio.loopCount, loop: window.quake2.audio.loopTrack, nocd: window.quake2.audio.nocd, music: window.quake2.audio.music?.kind ?? null })).catch(() => ({}));
    assert(cd1.count === 2 && cd1.loop === 3 && cd1.nocd === true && cd1.music === null && cd0.nocd === false && cd0.count === 4 && cd0.loop === 11 && cd0.music !== null,
      `cd_loopcount and cd_looptrack reach the audio, cd_nocd 1 stops the music and 0 plays it again (${JSON.stringify(cd1)} → ${JSON.stringify(cd0)})`);
    // ref_soft's sw_ switches reach the painter: sw_drawflat the flat faces (the surfaces built again), sw_clearcolor the clear's colour, sw_waterwarp the settings
    await typeCommand('sw_drawflat 1'); await typeCommand('sw_clearcolor 2'); await typeCommand('sw_waterwarp 0'); await sleep(300);
    const sw1 = await page.evaluate(() => ({ flat: window.quake2.renderer.drawflat, cc: window.quake2.renderer.clearColor, warp: window.quake2.settings.swWaterwarp })).catch(() => ({}));
    await typeCommand('sw_drawflat 0'); await typeCommand('sw_clearcolor 0'); await typeCommand('sw_waterwarp 1'); await sleep(300);
    const sw0 = await page.evaluate(() => ({ flat: window.quake2.renderer.drawflat, cc: window.quake2.renderer.clearColor, warp: window.quake2.settings.swWaterwarp })).catch(() => ({}));
    assert(sw1.flat === true && sw1.cc === 2 && sw1.warp === false && sw0.flat === false && sw0.cc === 0 && sw0.warp === true, `sw_drawflat, sw_clearcolor and sw_waterwarp reach the painter and the settings and go back (${JSON.stringify(sw1)} → ${JSON.stringify(sw0)})`);
    // V_RenderView's switches and tests: cl_testlights 1 adds 32 lights to a frame, cl_testentities 32 models, cl_testparticles 4096
    // particles, cl_testblend the test blend; cl_add_lights 0, cl_add_entities 0, cl_add_particles 0 and cl_add_blend 0 leave them out
    const frameInfo = () => page.evaluate(() => window.quake2.frameInfo).catch(() => null);
    await typeCommand('cl_testlights 1'); await typeCommand('cl_testentities 1'); await typeCommand('cl_testparticles 1'); await typeCommand('cl_testblend 1'); await sleep(500);
    const withTests = await frameInfo();
    await typeCommand('cl_add_lights 0'); await typeCommand('cl_add_entities 0'); await typeCommand('cl_add_particles 0'); await typeCommand('cl_add_blend 0'); await sleep(500);
    const without = await frameInfo();
    await typeCommand('cl_add_lights 1'); await typeCommand('cl_add_entities 1'); await typeCommand('cl_add_particles 1'); await typeCommand('cl_add_blend 1');
    await typeCommand('cl_testlights 0'); await typeCommand('cl_testentities 0'); await typeCommand('cl_testparticles 0'); await typeCommand('cl_testblend 0'); await sleep(500);
    const plain = await frameInfo();
    assert(withTests?.dlights >= 32 && withTests.ents >= 32 && withTests.particles >= 4096 && withTests.tint?.join() === '255,128,64,0.5'
      && without?.dlights === 0 && without.ents === 0 && without.particles === 0 && without.tint === null && plain?.dlights < 32 && plain.ents < 32 && plain.particles < 4096,
      `the cl_test cvars add their rings and blend to a frame (${JSON.stringify(withTests)}), the cl_add switches at 0 leave everything out (${JSON.stringify(without)}), back as it was (${JSON.stringify(plain)})`);
    // vid_mode and vid_ref reach the Detail and renderer controls (the painter remade): 0 is 160×120, sql the projector, and back
    await typeCommand('vid_mode 0'); await sleep(700);
    const vm0 = await page.evaluate(() => ({ detail: window.quake2.settings.detail, select: document.getElementById('detail')?.value, w: window.quake2.renderer.screenW, line: document.getElementById('status')?.textContent })).catch(() => ({}));
    await typeCommand('vid_ref sql'); await sleep(300);
    const vr = await page.evaluate(() => ({ renderer: window.quake2.settings.renderer, select: document.getElementById('renderer')?.value })).catch(() => ({}));
    await typeCommand('vid_mode 1'); await typeCommand('vid_ref soft'); await sleep(700);
    const vm1 = await page.evaluate(() => ({ detail: window.quake2.settings.detail, renderer: window.quake2.settings.renderer, w: window.quake2.renderer.screenW })).catch(() => ({}));
    assert(vm0.detail === 'low' && vm0.select === 'low' && vm0.w === 160 && /"vid_mode" is "0"/.test(vm0.line ?? '') && vr.renderer === 'sql' && vr.select === 'sql' && vm1.detail === 'high' && vm1.renderer === 'fast' && vm1.w === 320,
      `vid_mode 0 is 160×120 through the Detail control (${JSON.stringify(vm0)}), vid_ref sql the projector (${JSON.stringify(vr)}), and back (${JSON.stringify(vm1)})`);
    // vid_restart makes the painter anew (another object, the sky and the view kept, the game painting on); snd_restart the mixer
    // (another context, the decoded sounds forgotten, the music back)
    const painterBefore = await page.evaluate(() => ({ r: window.quake2.renderer, sky: window.quake2.renderer.skyName, w: window.quake2.renderer.screenW, paints: window.quake2.paints })).then((x) => x).catch(() => ({}));
    const sameRenderer = await page.evaluate(() => { window.__r0 = window.quake2.renderer; return true; }).catch(() => false);
    await typeCommand('vid_restart'); await sleep(700);
    const painterAfter = await page.evaluate(() => ({ same: window.quake2.renderer === window.__r0, sky: window.quake2.renderer.skyName, w: window.quake2.renderer.screenW, paints: window.quake2.paints, line: document.getElementById('status')?.textContent })).catch(() => ({}));
    await page.evaluate(() => { window.__c0 = window.quake2.audio.ctx; }).catch(() => undefined);
    await typeCommand('snd_restart'); await sleep(500);
    const mixer = await page.evaluate(() => ({ same: window.quake2.audio.ctx === window.__c0, up: !!window.quake2.audio.ctx, music: !!window.quake2.audio.music, line: document.getElementById('status')?.textContent })).catch(() => ({}));
    assert(sameRenderer && painterAfter.same === false && painterAfter.sky === painterBefore.sky && painterAfter.w === painterBefore.w && painterAfter.paints > painterBefore.paints && /painter made again/.test(painterAfter.line ?? '')
      && mixer.same === false && mixer.up && /sound system restarted/.test(mixer.line ?? ''),
      `vid_restart remakes the painter with the sky and the size kept and the game painting on (${JSON.stringify(painterAfter)}), snd_restart remakes the mixer (${JSON.stringify(mixer)})`);
    // timegraph 1 adds a frame's time as a column each painted frame (colour 0, cls.frametime × 300); debuggraph, graphheight,
    // graphscale and graphshift reach the settings, and back
    await typeCommand('timegraph 1'); await sleep(300);
    const tg1 = await page.evaluate(() => window.quake2.netgraph).catch(() => null);
    await sleep(600);
    const tg2 = await page.evaluate(() => window.quake2.netgraph).catch(() => null);
    await typeCommand('debuggraph 1'); await typeCommand('graphheight 16'); await typeCommand('graphscale 2'); await typeCommand('graphshift 3');
    const gs = await page.evaluate(() => { const s = window.quake2.settings; return [s.debuggraph, s.graphheight, s.graphscale, s.graphshift].join(); }).catch(() => '');
    await typeCommand('timegraph 0'); await typeCommand('debuggraph 0'); await typeCommand('graphheight 32'); await typeCommand('graphscale 1'); await typeCommand('graphshift 0');
    const gs0 = await page.evaluate(() => { const s = window.quake2.settings; return [s.timegraph, s.debuggraph, s.graphheight, s.graphscale, s.graphshift].join(); }).catch(() => '');
    assert(tg1 && tg2 && tg2.added > tg1.added && tg2.last?.colour === 0 && tg2.last.value > 0 && tg2.last.value <= 300 && gs === 'true,16,2,3' && gs0 === 'false,false,32,1,0',
      `timegraph adds a column a painted frame (${tg2?.added - tg1?.added} in 0.6 s, the last ${tg2?.last?.value?.toFixed(1)} high), debuggraph and the graph's layout reach the settings (${gs}) and go back (${gs0})`);
    // sw_mipcap, sw_mipscale and sw_stipplealpha reach the painter: under the cap the frame's surfaces are built at mip 3
    await typeCommand('sw_mipcap 3'); await typeCommand('sw_mipscale 2'); await typeCommand('sw_stipplealpha 1'); await sleep(600);
    const mp1 = await page.evaluate(() => { const r = window.quake2.renderer; return { cap: r.mipcap, scale: r.mipscale, stipple: r.stipplealpha, at3: [...r.surfCache.keys()].some((k) => k % 4 === 3), s: [window.quake2.settings.swMipcap, window.quake2.settings.swMipscale, window.quake2.settings.swStipplealpha] }; }).catch(() => ({}));
    await typeCommand('sw_mipcap 0'); await typeCommand('sw_mipscale 1'); await typeCommand('sw_stipplealpha 0'); await sleep(300);
    const mp0 = await page.evaluate(() => { const r = window.quake2.renderer; return { cap: r.mipcap, scale: r.mipscale, stipple: r.stipplealpha }; }).catch(() => ({}));
    assert(mp1.cap === 3 && mp1.scale === 2 && mp1.stipple === true && mp1.at3 === true && mp1.s?.join() === '3,2,true' && mp0.cap === 0 && mp0.scale === 1 && mp0.stipple === false,
      `sw_mipcap 3, sw_mipscale 2 and sw_stipplealpha 1 reach the painter and the settings, surfaces are built at mip 3 under the cap, and go back (${JSON.stringify(mp1)} → ${JSON.stringify(mp0)})`);
    // sw_aliasstats prints the models drawn a frame once a second; sw_maxsurfs 10 makes the cache overflow each frame and sw_reportsurfout says the
    // surfaces short; z_stats prints what the page holds and sums it on the line
    await typeCommand('sw_aliasstats 1'); await typeCommand('sw_maxsurfs 10'); await typeCommand('sw_reportsurfout 1');
    let prLog = [];
    for (let i = 0; i < 20 && !(prLog.some((l) => /^ *\d+ polygon models drawn, \d+ triangles$/.test(l)) && prLog.some((l) => /^Short \d+ surfaces$/.test(l))); i++) { await sleep(250); prLog = await page.evaluate(() => window.quake2.notify.log(30)).catch(() => []); }
    const prMax = await page.evaluate(() => ({ max: window.quake2.renderer.maxSurfs, size: window.quake2.renderer.surfCache.size, s: window.quake2.settings.swMaxsurfs })).catch(() => ({}));
    await typeCommand('sw_aliasstats 0'); await typeCommand('sw_reportsurfout 0'); await typeCommand('sw_maxsurfs 0');
    await typeCommand('z_stats');
    const zs = await page.evaluate(() => ({ line: document.getElementById('status')?.textContent, log: window.quake2.notify.log(6) })).catch(() => ({}));
    assert(prLog.some((l) => /^ *\d+ polygon models drawn, \d+ triangles$/.test(l)) && prLog.some((l) => /^Short \d+ surfaces$/.test(l)) && prMax.max === 10 && prMax.size <= 11 && prMax.s === 10
      && /^\d+ bytes in \d+ blocks$/.test(zs.line ?? '') && zs.log?.some((l) => /bytes in +\d+ blocks  surfaces built/.test(l)),
      `sw_aliasstats prints the models drawn (${JSON.stringify(prLog.filter((l) => /polygon/.test(l)).slice(-1))}), sw_maxsurfs 10 and sw_reportsurfout the surfaces short (${JSON.stringify(prLog.filter((l) => /^Short/.test(l)).slice(-1))}, ${JSON.stringify(prMax)}), z_stats what the page holds ("${zs.line}")`);
    // m_yaw, cl_gun and con_notifytime reach the settings, con_notifytime the notify's seconds; back to the defaults after
    await typeCommand('m_yaw 0.044'); await typeCommand('cl_gun 0'); await typeCommand('con_notifytime 1');
    const three = await page.evaluate(() => ({ yaw: window.quake2.settings.mYaw, gun: window.quake2.settings.clGun, notify: window.quake2.settings.conNotifytime, seconds: window.quake2.notify.seconds })).catch(() => ({}));
    await typeCommand('m_yaw 0.022'); await typeCommand('cl_gun 1'); await typeCommand('con_notifytime 3');
    const threeBack = await page.evaluate(() => ({ yaw: window.quake2.settings.mYaw, gun: window.quake2.settings.clGun, seconds: window.quake2.notify.seconds })).catch(() => ({}));
    assert(three.yaw === 0.044 && three.gun === false && three.notify === 1 && three.seconds === 1 && threeBack.yaw === 0.022 && threeBack.gun === true && threeBack.seconds === 3,
      `m_yaw, cl_gun and con_notifytime reach the settings, the last the notify's seconds (${JSON.stringify(three)} → ${JSON.stringify(threeBack)})`);
    // killserver ends the game for the attract loop (SV_KillServer_f), as quit does; a map brings a game back
    // (a key during the attract loop brings the menu up, not the console: the Map select starts the game again)
    await typeCommand('killserver');
    let killed = {};
    for (let i = 0; i < 80 && !killed.demo; i++) { await sleep(250); killed = await page.evaluate(() => ({ demo: !!window.quake2.demo, map: window.quake2.session?.map?.name ?? null })).catch(() => ({})); }
    await page.selectOption('#map', 'demo1');
    for (let i = 0; i < 240 && !(await page.evaluate(() => window.quake2.running && !window.quake2.demo).catch(() => false)); i++) await sleep(250);
    for (let i = 0; i < 240 && !/q2_tic \d+ ms/.test(await stats()); i++) await sleep(250);
    const backAgain = await page.evaluate(() => ({ running: window.quake2.running, demo: !!window.quake2.demo })).catch(() => ({}));
    // gamemap keeps the level running aside and loads the next (SV_GameMap_f); map with a picture and "+" shows the picture, nextserver
    // holding what follows, a key then starting a new game on it, the unit's levels forgotten (SV_Map_f)
    const mapState = () => page.evaluate(() => ({ map: window.quake2.session?.map?.name ?? null, kept: [...(window.quake2.session?.unitLevels?.keys() ?? [])].sort().join(), running: window.quake2.running, next: window.quake2.nextServer })).catch(() => ({}));
    await typeCommand('gamemap demo2');
    let gm = {};
    for (let i = 0; i < 240 && !(gm.map === 'demo2' && gm.running); i++) { await sleep(250); gm = await mapState(); }
    for (let i = 0; i < 240 && !/q2_tic \d+ ms/.test(await stats()); i++) await sleep(250);
    await typeCommand('map victory.pcx+demo1'); await sleep(1500);
    const pic = await mapState();
    await page.keyboard.press('Space');
    let gmBack = {};
    for (let i = 0; i < 240 && !(gmBack.map === 'demo1' && gmBack.running); i++) { await sleep(250); gmBack = await mapState(); }
    for (let i = 0; i < 240 && !/q2_tic \d+ ms/.test(await stats()); i++) await sleep(250);
    assert(gm.map === 'demo2' && gm.kept === 'demo1' && pic.running === false && pic.next === 'demo1' && gmBack.map === 'demo1' && gmBack.kept === '',
      `gamemap demo2 keeps demo1 aside (${JSON.stringify(gm)}); map victory.pcx+demo1 shows the picture with nextserver holding demo1 (${JSON.stringify(pic)}), a key starts a new game on it, the unit forgotten (${JSON.stringify(gmBack)})`);
    await typeCommand('give all');   // (the new game's inventory as the checks below expect it)
    assert(killed.demo === true && backAgain.running === true && backAgain.demo === false,
      `killserver ends the game for the attract loop (${JSON.stringify(killed)}), the Map select brings a game back (${JSON.stringify(backAgain)})`);
    // the keys' speeds (cl_yawspeed, cl_forwardspeed) reach the settings and the defaults come back
    await typeCommand('cl_yawspeed 280'); await typeCommand('cl_forwardspeed 100');
    const spd = await page.evaluate(() => ({ yaw: window.quake2.settings.clYawspeed, fwd: window.quake2.settings.clForwardspeed })).catch(() => ({}));
    await typeCommand('cl_yawspeed 140'); await typeCommand('cl_forwardspeed 200');
    const spdBack = await page.evaluate(() => ({ yaw: window.quake2.settings.clYawspeed, fwd: window.quake2.settings.clForwardspeed })).catch(() => ({}));
    assert(spd.yaw === 280 && spd.fwd === 100 && spdBack.yaw === 140 && spdBack.fwd === 200,
      `cl_yawspeed and cl_forwardspeed reach the settings and go back (${JSON.stringify(spd)} → ${JSON.stringify(spdBack)})`);
    // cl_upspeed reaches the settings and the usercmd's upmove (the input's read); cl_lightlevel shows the light at the eye
    await typeCommand('cl_upspeed 100');
    const up = await page.evaluate(() => ({ setting: window.quake2.settings.clUpspeed, cmd: (window.quake2.input.hold('Space', true), (() => { const c = window.quake2.input.read(1, window.quake2.settings); window.quake2.input.hold('Space', false); return c[6]; })()) })).catch(() => ({}));
    await typeCommand('cl_upspeed 200');
    await typeCommand('cl_lightlevel'); const ll = await status();
    assert(up.setting === 100 && up.cmd === 100 && /^"cl_lightlevel" is "\d+"$/.test(ll), `cl_upspeed 100 reaches the settings and the upmove read from the keys (${JSON.stringify(up)}), cl_lightlevel shows the light at the eye (${ll})`);
    // viewpos says the eye and the yaw; timerefresh spins the view a full turn in 128 frames and times it, the game going on after
    await typeCommand('viewpos'); const vpos = await status();
    await typeCommand('timerefresh'); await sleep(1500); const tref = await status();
    const tBefore = await page.evaluate(() => window.quake2.session.last.TIME_).catch(() => null);
    await sleep(600);
    const tAfter = await page.evaluate(() => window.quake2.session.last.TIME_).catch(() => null);
    assert(/^\(-?\d+ -?\d+ -?\d+\) : -?\d+$/.test(vpos) && /^\d+\.\d{6} seconds \(\d+\.\d{6} fps\)$/.test(tref) && tAfter > tBefore,
      `viewpos says the eye and the yaw (${vpos}), timerefresh times a full turn (${tref}) and the game goes on (${tBefore} → ${tAfter})`);
    // play plays a pak sound at the ear, soundinfo says the mix's figures (the context exists: the page was clicked), stopsound cuts every sound
    // s_show 1: a sound started is printed on the scrollback with its volumes; the cd word plays, pauses, resumes and stops the
    // music (the drone standing in for a track with no file), info on the line, off and on
    await typeCommand('s_show 1'); await typeCommand('play weapons/blastf1a'); await sleep(300);
    const sShown = await page.evaluate(() => window.quake2.notify.log(6)).catch(() => []);
    await typeCommand('s_show 0');
    await typeCommand('cd play 9'); await sleep(400);
    const cdPlay = await page.evaluate(() => ({ track: window.quake2.audio.music?.track, how: window.quake2.audio.music?.how, line: document.getElementById('status')?.textContent })).catch(() => ({}));
    await typeCommand('cd pause'); await sleep(200);
    const cdPause = await page.evaluate(() => ({ music: window.quake2.audio.music, paused: window.quake2.audio.pausedMusic?.track })).catch(() => ({}));
    await typeCommand('cd resume'); await sleep(400);
    const cdResume = await page.evaluate(() => window.quake2.audio.music?.track).catch(() => null);
    await typeCommand('cd info'); const cdInfo = await status();
    await typeCommand('cd off'); await sleep(200);
    const cdOff = await page.evaluate(() => ({ music: window.quake2.audio.music, enabled: window.quake2.audio.enabled })).catch(() => ({}));
    await typeCommand('cd on'); await sleep(400);
    const cdOn = await page.evaluate(() => ({ track: window.quake2.audio.music?.track, enabled: window.quake2.audio.enabled })).catch(() => ({}));
    await typeCommand('cd stop'); await sleep(200);
    const cdStop = await page.evaluate(() => window.quake2.audio.music).catch(() => 'x');
    assert(sShown.some((l) => /^\s*\d+\s+\d+ weapons\/blastf1a\.wav$/.test(l)) && cdPlay.track === 9 && cdPlay.how === 'once' && /playing track 9/.test(cdPlay.line ?? '') && cdPause.music === null && cdPause.paused === 9 && cdResume === 9
      && /^11 tracks · Currently playing track 9 · volume/.test(cdInfo) && cdOff.music === null && cdOff.enabled === false && cdOn.track === 9 && cdOn.enabled === true && cdStop === null,
      `s_show prints the sound started, cd play 9, pause, resume, info, off, on and stop drive the music (${JSON.stringify({ sShown: sShown.slice(-2), cdPlay, cdPause, cdResume, cdInfo, cdOff, cdOn })})`);
    await typeCommand('play weapons/blastf1a'); const played = await status();
    await typeCommand('soundinfo'); const sinfo = await status();
    await typeCommand('stopsound'); const sstop = await status();
    assert(played === 'playing weapons/blastf1a.wav' && /^sound: \d+ Hz (stereo|mono), \d+ decoded, \d+ playing, \d+ looping$/.test(sinfo) && sstop === 'sounds stopped',
      `play plays a pak sound (${played}), soundinfo says the figures (${sinfo}), stopsound cuts them (${sstop})`);
    // sky spins the map's sky box about an axis (the demo pak's unit1_), a sky the pak lacks is refused and the one up stays; sv_maplist goes on the game row
    await typeCommand('sky unit1_ 20 0 1 0'); await sleep(200);
    const sky1 = await page.evaluate(() => ({ name: window.quake2.renderer.skyName, rot: window.quake2.renderer.skyRotate, axis: window.quake2.renderer.skyAxis.join(','), up: !!window.quake2.renderer.sky })).catch(() => ({}));
    await typeCommand('sky nosuch'); const skyNo = await status();
    const sky2 = await page.evaluate(() => ({ name: window.quake2.renderer.skyName, up: !!window.quake2.renderer.sky })).catch(() => ({}));
    await typeCommand('sky unit1_ 0'); await typeCommand('sv_maplist demo1 demo2'); await sleep(200);
    const mlist = await page.evaluate(async () => (await window.quake2.sql('SELECT sv_maplist m FROM game'))[0]?.M).catch(() => null);
    await typeCommand('sv_maplist ""');
    assert(sky1.name === 'unit1_' && sky1.rot === 20 && sky1.axis === '0,1,0' && sky1.up === true && skyNo === 'sky: no env/nosuch*.pcx in the pak' && sky2.name === 'unit1_' && sky2.up === true && mlist === 'demo1 demo2',
      `sky spins the sky box (${JSON.stringify(sky1)}), a missing one is refused and the box stays (${skyNo}; ${JSON.stringify(sky2)}), sv_maplist reaches the game row (${mlist})`);
    // sv_airaccelerate and g_select_empty reach the game row; weapnext and weapprev are words: the shotgun next (give all was typed), the blaster back
    await typeCommand('sv_airaccelerate 10'); await typeCommand('g_select_empty 1'); await typeCommand('use blaster'); await typeCommand('weapnext'); await sleep(300);
    const wn = await page.evaluate(async () => (await window.quake2.sql('SELECT g.sv_airaccelerate a, g.g_select_empty s, p.weapon w FROM game g CROSS JOIN player p WHERE p.id = 1'))[0]).catch(() => ({}));
    await typeCommand('weapprev'); await sleep(300);
    const wp = await page.evaluate(async () => (await window.quake2.sql('SELECT weapon w FROM player WHERE id = 1'))[0]?.W).catch(() => null);
    await typeCommand('sv_airaccelerate 0'); await typeCommand('g_select_empty 0');
    assert(wn?.A === 10 && wn?.S === 1 && wn?.W === 2 && wp === 1, `sv_airaccelerate and g_select_empty reach the game row, weapnext takes the shotgun and weapprev the blaster back (${JSON.stringify(wn)} → ${wp})`);
    // the pause plaque: paused, the page draws pics/pause.pcx (scr_showpause 1) and nothing with scr_showpause 0; cl_maxfps 10 caps the
    // paints in a second, 90 back; scr_showturtle reaches the settings (the turtle needs three slow frames in a row)
    await typeCommand('pause'); await sleep(400);
    const plaqueOn = await page.evaluate(() => ({ paused: window.quake2.paused, plaque: window.quake2.plaque })).catch(() => ({}));
    await typeCommand('scr_showpause 0'); await sleep(400);
    const plaqueOff = await page.evaluate(() => ({ paused: window.quake2.paused, plaque: window.quake2.plaque })).catch(() => ({}));
    await typeCommand('scr_showpause 1'); await typeCommand('pause'); await sleep(200);
    await typeCommand('cl_maxfps 10'); await sleep(300);
    const paints0 = await page.evaluate(() => window.quake2.paints).catch(() => null);
    await sleep(1000);
    const capped = (await page.evaluate(() => window.quake2.paints).catch(() => null)) - paints0;
    await typeCommand('cl_maxfps 90'); await typeCommand('scr_showturtle 1');
    const turtle = await page.evaluate(() => ({ s: window.quake2.settings.scrShowturtle, t: window.quake2.turtle, fps: window.quake2.settings.clMaxfps, paused: window.quake2.paused })).catch(() => ({}));
    await typeCommand('scr_showturtle 0');
    assert(plaqueOn.paused === true && plaqueOn.plaque === true && plaqueOff.paused === true && plaqueOff.plaque === false && capped >= 1 && capped <= 14 && turtle.s === true && typeof turtle.t?.slow === 'number' && turtle.fps === 90 && turtle.paused === false,
      `paused, the plaque is drawn (${JSON.stringify(plaqueOn)}) and not with scr_showpause 0 (${JSON.stringify(plaqueOff)}); cl_maxfps 10 caps the paints (${capped} in a second); scr_showturtle reaches the settings (${JSON.stringify(turtle)})`);
    // cl_footsteps 0 reaches the settings and the audio's switch, 1 puts it back
    await typeCommand('cl_footsteps 0');
    const fs0 = await page.evaluate(() => ({ s: window.quake2.settings.clFootsteps, a: window.quake2.audio?.footsteps ?? null })).catch(() => ({}));
    await typeCommand('cl_footsteps 1');
    const fs1 = await page.evaluate(() => ({ s: window.quake2.settings.clFootsteps, a: window.quake2.audio?.footsteps ?? null })).catch(() => ({}));
    assert(fs0.s === false && fs0.a !== true && fs1.s === true && fs1.a !== false, `cl_footsteps 0 and 1 reach the settings and the audio (${JSON.stringify(fs0)} → ${JSON.stringify(fs1)})`);
    // p_view.c's cvars reach the game row (bob_up, sv_rollangle), and the defaults come back
    await typeCommand('bob_up 0'); await typeCommand('sv_rollangle 4');
    const pv = await page.evaluate(async () => (await window.quake2.sql('SELECT bob_up, sv_rollangle FROM game'))[0]).catch(() => ({}));
    await typeCommand('bob_up 0.005'); await typeCommand('sv_rollangle 2');
    const pvBack = await page.evaluate(async () => (await window.quake2.sql('SELECT bob_up, sv_rollangle FROM game'))[0]).catch(() => ({}));
    assert(pv?.BOB_UP === 0 && pv?.SV_ROLLANGLE === 4 && pvBack?.BOB_UP === 0.005 && pvBack?.SV_ROLLANGLE === 2, `bob_up and sv_rollangle reach the game row and go back (${JSON.stringify(pv)} → ${JSON.stringify(pvBack)})`);
    // the gender userinfo: the word reaches the settings and the userinfo line, and male comes back
    await typeCommand('gender female'); await typeCommand('userinfo');
    const gen = await page.evaluate(() => ({ g: window.quake2.settings.gender, line: document.getElementById('status').textContent })).catch(() => ({}));
    await typeCommand('gender male');
    const genBack = await page.evaluate(() => window.quake2.settings.gender).catch(() => null);
    assert(gen.g === 'female' && /· gender "female" ·/.test(gen.line ?? '') && genBack === 'male', `gender reaches the settings and the userinfo (${JSON.stringify(gen)} → ${genBack})`);
    // the msg userinfo: the level reaches the settings, the userinfo line and the player's row, and 1 comes back
    await typeCommand('msg 0'); await typeCommand('userinfo');
    const mlv = await page.evaluate(async () => ({ m: window.quake2.settings.msg, line: document.getElementById('status').textContent, row: (await window.quake2.sql('SELECT msglevel FROM player WHERE id = 1'))[0]?.MSGLEVEL })).catch(() => ({}));
    await typeCommand('msg 1');
    const mlvBack = await page.evaluate(async () => (await window.quake2.sql('SELECT msglevel FROM player WHERE id = 1'))[0]?.MSGLEVEL).catch(() => null);
    assert(mlv.m === 0 && /· msg "0" ·/.test(mlv.line ?? '') && mlv.row === 0 && mlvBack === 1, `msg reaches the settings, the userinfo and the row (${JSON.stringify(mlv)} → ${mlvBack})`);
    // the rate and skin userinfos: the figures reach the settings, the userinfo line and the session's userinfo, and the defaults come back
    await typeCommand('rate 25000'); await typeCommand('skin female/athena'); await typeCommand('userinfo');
    const rs = await page.evaluate(() => ({ rate: window.quake2.settings.rate, skin: window.quake2.settings.skin, line: document.getElementById('status').textContent, kept: window.quake2.session.userinfo[1] })).catch(() => ({}));
    await typeCommand('rate 500000'); await typeCommand('skin male/grunt');
    const rsBack = await page.evaluate(() => ({ rate: window.quake2.settings.rate, skin: window.quake2.settings.skin })).catch(() => ({}));
    assert(rs.rate === 25000 && rs.skin === 'female/athena' && /· rate "25000" · skin "female\/athena"$/.test(rs.line ?? '') && rs.kept?.rate === 25000 && rs.kept?.skin === 'female/athena' && rsBack.rate === 500000 && rsBack.skin === 'male/grunt',
      `rate and skin reach the settings, the userinfo line and the session's userinfo (${JSON.stringify({ ...rs, kept: undefined })}) and the defaults come back (${JSON.stringify(rsBack)})`);
    // gun_z and scr_centertime reach the settings (the gun drawn lower, a centre print's seconds) and the defaults come back
    await typeCommand('gun_z 10'); await typeCommand('scr_centertime 1');
    const gun = await page.evaluate(() => ({ z: window.quake2.settings.gunZ, ct: window.quake2.settings.scrCentertime })).catch(() => ({}));
    await typeCommand('gun_z 0'); await typeCommand('scr_centertime 2.5');
    const gunBack = await page.evaluate(() => ({ z: window.quake2.settings.gunZ, ct: window.quake2.settings.scrCentertime })).catch(() => ({}));
    assert(gun.z === 10 && gun.ct === 1 && gunBack.z === 0 && gunBack.ct === 2.5,
      `gun_z and scr_centertime reach the settings and go back (${JSON.stringify(gun)} → ${JSON.stringify(gunBack)})`);
    // vid_gamma is the brightness (the painter's light scale follows, the control too), vid_fullscreen the page's state (a headless page is not)
    await typeCommand('vid_gamma 1.6');
    const gamma = await page.evaluate(() => ({ setting: window.quake2.settings.brightness, scale: window.quake2.renderer.lightScale, control: document.getElementById('brightness')?.value })).catch(() => ({}));
    await typeCommand('vid_gamma 1.4');
    await typeCommand('vid_fullscreen');
    const fsLine = await status();
    assert(gamma.setting === 1.6 && gamma.scale === 1.6 && gamma.control === '1.6' && /^"vid_fullscreen" is "0"$/.test(fsLine), `vid_gamma 1.6 sets the brightness, the painter's scale and the control (${JSON.stringify(gamma)}); vid_fullscreen shows the page's state ("${fsLine}")`);
    // hostname goes into the serverinfo, sv_gravity onto the game row (the level's gravity), help brings the help computer and putaway takes it away
    // password and spectator_password: the serverinfo's needpass counts them (1 a password, 2 a spectator password), "" clears
    await typeCommand('password secret'); await typeCommand('serverinfo'); const np1 = await status();
    await typeCommand('spectator_password watch'); await typeCommand('serverinfo'); const np3 = await status();
    await typeCommand('password ""'); await typeCommand('spectator_password ""'); await typeCommand('serverinfo'); const np0 = await status();
    assert(/needpass "1"/.test(np1) && /needpass "3"/.test(np3) && /needpass "0"/.test(np0), `password and spectator_password set the serverinfo's needpass (${np1.slice(-14)}, ${np3.slice(-14)}, ${np0.slice(-14)})`);
    await typeCommand('hostname Hal');
    await typeCommand('serverinfo');
    const svHost = await status();
    await typeCommand('sv_gravity 300');
    const grav = await page.evaluate(() => window.quake2.sql('SELECT gravity FROM game').then((r) => r[0].GRAVITY)).catch(() => null);
    await typeCommand('sv_gravity 800');
    await typeCommand('help');
    const helpUp = await page.evaluate(() => window.quake2.screens.help).catch(() => null);
    await typeCommand('putaway');
    const helpDown = await page.evaluate(() => window.quake2.screens.help).catch(() => null);
    await typeCommand('hostname ""');
    assert(/hostname "Hal"/.test(svHost) && grav === 300 && helpUp === true && helpDown === false, `hostname Hal shows in the serverinfo, sv_gravity 300 reaches the game row (${grav}), help brings the help computer (${helpUp}) and putaway takes it away (${helpDown})`);
    // deathmatch, coop and maxclients latch the next game's mode (the settings and the Players select follow, the game running goes on)
    const gameMode = () => page.evaluate(() => ({ coop: window.quake2.settings.coop, dm: window.quake2.settings.deathmatch, players: window.quake2.settings.players, select: document.getElementById('players')?.value, running: window.quake2.session.clients?.length })).catch(() => ({}));
    await typeCommand('deathmatch 1');
    const dmLatched = await gameMode();
    await typeCommand('maxclients 3');
    const dm3 = await gameMode();
    await typeCommand('coop 1');
    const coop3 = await gameMode();
    await typeCommand('maxclients 1');
    const single = await gameMode();
    assert(dmLatched.dm === true && dmLatched.coop === true && /^dm[34]?$/.test(dmLatched.select ?? '') && dmLatched.running === 1 && dm3.select === 'dm3' && dm3.players === 3 && coop3.select === '3' && coop3.dm === false && single.select === '1' && single.coop === false && single.running === 1,
      `deathmatch 1, maxclients 3, coop 1 and maxclients 1 latch the next game's mode on the Players select without starting one (${JSON.stringify({ dmLatched, dm3, coop3, single })})`);
    // writeconfig downloads config.cfg with the keys and the cvars; the settings put back, the file run through the Config
    // control (exec's picker) brings them again
    const [cfgDl] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }).catch(() => null), typeCommand('writeconfig')]);
    const cfgText = cfgDl ? fs.readFileSync(await cfgDl.path(), 'utf8') : '';
    await typeCommand('sensitivity 7'); await typeCommand('name ""');
    const cfgBefore = await page.evaluate(() => ({ sens: window.quake2.settings.sensitivity, name: window.quake2.settings.name })).catch(() => ({}));
    await page.setInputFiles('#cfg-file', { name: 'config.cfg', mimeType: 'text/plain', buffer: Buffer.from(cfgText) });
    let ran = '';
    for (let i = 0; i < 40 && !/config\.cfg: \d+ lines run/.test(ran); i++) { await sleep(250); ran = await status(); }
    const cfgAfter = await page.evaluate(() => ({ sens: window.quake2.settings.sensitivity, name: window.quake2.settings.name, attack: window.quake2.settings.binds.attack.join() })).catch(() => ({}));
    await typeCommand('sensitivity 7'); await typeCommand('name ""');
    assert(cfgDl && cfgDl.suggestedFilename() === 'config.cfg' && /^unbindall$/m.test(cfgText) && /^bind MOUSE1 "\+attack"$/m.test(cfgText) && /^set sensitivity "5"$/m.test(cfgText) && /^set name "Ace"$/m.test(cfgText)
      && cfgBefore.sens === 7 && cfgBefore.name === '' && /config\.cfg: \d+ lines run/.test(ran) && cfgAfter.sens === 5 && cfgAfter.name === 'Ace' && cfgAfter.attack === 'Control,Mouse1',
      `writeconfig writes config.cfg (${cfgText.split('\n').length} lines) and the Config control runs it back: ${ran} (${JSON.stringify(cfgAfter)})`);
    // the autoexec box ticked, the config picked is kept (the file store, under autoexec) and run; it runs again at the
    // next start (checked after the offline reload below), exec autoexec runs it now, unautoexec drops it
    await page.check('#cfg-keep');
    await page.setInputFiles('#cfg-file', { name: 'mine.cfg', mimeType: 'text/plain', buffer: Buffer.from('// mine\nbind k god\nset sensitivity 6\n') });
    let kept = '';
    for (let i = 0; i < 40 && !/mine\.cfg: 2 lines run, kept as autoexec\.cfg/.test(kept); i++) { await sleep(250); kept = await status(); }
    const ax = await page.evaluate(async () => ({ stored: (await window.quake2.fileStore.get('autoexec'))?.name ?? null, line: window.quake2.settings.lines.KeyK ?? null, sens: window.quake2.settings.sensitivity, box: document.getElementById('cfg-keep').checked, ran: window.quake2.autoexec })).catch((e) => ({ error: e.message }));
    await typeCommand('sensitivity 7'); await typeCommand('unbind k');
    await typeCommand('exec autoexec');
    const ax2 = await page.evaluate(() => ({ line: window.quake2.settings.lines.KeyK ?? null, sens: window.quake2.settings.sensitivity, status: document.getElementById('status')?.textContent })).catch((e) => ({ error: e.message }));
    await typeCommand('sensitivity 7'); await typeCommand('unbind k');
    assert(/mine\.cfg: 2 lines run, kept as autoexec\.cfg/.test(kept) && ax.stored === 'mine.cfg' && ax.line === 'god' && ax.sens === 6 && ax.box === true && ax.ran === null
      && ax2.line === 'god' && ax2.sens === 6 && ax2.status === 'execing autoexec.cfg: 2 lines run',
      `the autoexec box keeps the config picked and runs it (${kept}; ${JSON.stringify(ax)}), exec autoexec runs it again (${JSON.stringify(ax2)})`);
    // timescale: the game's clock against the wall's (the tics owed scaled; at most two a frame still, so a slow page
    // cannot reach twice the pace: at 2 the clock runs faster than the wall where the page keeps up, at 0.5 half as fast)
    const clock2 = () => page.evaluate(() => ({ game: window.quake2.session.last.TIME_, wall: performance.now(), paints: window.quake2.paints, scale: window.quake2.timescale })).catch(() => null);
    const measure = async () => { const a = await clock2(); await sleep(2000); const b = await clock2(); return { rate: (b.game - a.game) / ((b.wall - a.wall) / 1000), fps: (b.paints - a.paints) / ((b.wall - a.wall) / 1000), scale: b.scale }; };
    await typeCommand('timescale 2'); await sleep(300);
    const fast = await measure();
    await typeCommand('timescale 0.5'); await sleep(300);
    const slow = await measure();
    await typeCommand('timescale 1'); await sleep(300);
    const normal = await measure();
    assert(fast.scale === 2 && (fast.fps < 20 ? fast.rate <= 2.6 : fast.rate > 1.3 && fast.rate < 2.6) && slow.scale === 0.5 && slow.rate > 0.3 && slow.rate < 0.7 && normal.scale === 1 && normal.rate > 0.6 && normal.rate < 1.3,
      `timescale 2 runs the clock at ${fast.rate.toFixed(2)}× the wall's (${fast.fps.toFixed(0)} fps), 0.5 at ${slow.rate.toFixed(2)}×, 1 at ${normal.rate.toFixed(2)}×`);
    // fixedtime 50: the game's clock steps a tic (0.05 s) an animation frame whatever the wall says; 0 the wall's again. sv_noreload
    // reaches the settings
    await typeCommand('fixedtime 50'); await sleep(300);
    const fa = await clock2(); await sleep(2000); const fb = await clock2();
    const perPaint = (fb.game - fa.game) / Math.max(1, fb.paints - fa.paints);
    const fixedNow = await page.evaluate(() => window.quake2.fixedtime).catch(() => null);
    await typeCommand('fixedtime 0'); await sleep(300);
    const fixedOff = await page.evaluate(() => window.quake2.fixedtime).catch(() => null);
    await typeCommand('sv_noreload 1');
    const nr = await page.evaluate(() => window.quake2.settings.svNoreload).catch(() => null);
    await typeCommand('sv_noreload 0');
    assert(fixedNow === 50 && fb.paints - fa.paints > 2 && perPaint > 0.045 && perPaint < 0.055 && fixedOff === 0 && nr === true,
      `fixedtime 50 steps the clock ${perPaint.toFixed(3)} s a painted frame (${fb.paints - fa.paints} frames), 0 is the wall clock again; sv_noreload 1 reaches the settings (${nr})`);
    // bind and unbind at the console: Quake's words over the keys menu's binds, kept in the settings and read by the input
    await typeCommand('bind j +attack');
    const bj = await page.evaluate(() => ({ attack: window.quake2.settings.binds.attack.join(), stored: JSON.parse(localStorage.getItem('firebird-quake2:settings')).binds.attack.join(), input: window.quake2.input.bound('KeyJ'), status: document.getElementById('status')?.textContent })).catch(() => ({}));
    await typeCommand('unbind j');
    const uj = await page.evaluate(() => ({ attack: window.quake2.settings.binds.attack.join(), input: window.quake2.input.bound('KeyJ') })).catch(() => ({}));
    await typeCommand('bind ctrl +attack'); await typeCommand('bind mouse1 +attack');   // (the defaults back)
    const back = await page.evaluate(() => window.quake2.settings.binds.attack.join()).catch(() => '');
    assert(bj.attack === 'KeyJ' && bj.stored === 'KeyJ' && bj.input === 'attack' && bj.status === '"j" = "+attack"' && uj.attack === '' && uj.input === null && back === 'Control,Mouse1',
      `bind j +attack binds J to attack in the settings and the input, unbind j takes it off, bind ctrl and mouse1 put the defaults back (${JSON.stringify({ bj, uj, back })})`);
    // a key bound to a command line runs it as it goes down: bind k god, then K under the lock switches godmode on (and off again)
    await typeCommand('bind k god');
    const bk = await page.evaluate(() => ({ line: window.quake2.settings.lines.KeyK, stored: JSON.parse(localStorage.getItem('firebird-quake2:settings')).lines.KeyK, status: document.getElementById('status')?.textContent })).catch(() => ({}));
    const godFlag = () => page.evaluate(() => window.quake2.sql('SELECT e.flags FROM player p JOIN ents e ON e.id = p.ent_id WHERE p.id = 1').then((r) => r[0].FLAGS & 16)).catch(() => -1);
    await page.mouse.click(480, 360); await sleep(300);   // (the lock back after the console)
    const g0 = await godFlag();
    await page.keyboard.press('k');
    let g1 = g0;
    for (let i = 0; i < 20 && g1 === g0; i++) { await sleep(200); g1 = await godFlag(); }
    await page.keyboard.press('k');
    let g2 = g1;
    for (let i = 0; i < 20 && g2 === g1; i++) { await sleep(200); g2 = await godFlag(); }
    await typeCommand('unbind k');
    const uk = await page.evaluate(() => window.quake2.settings.lines.KeyK ?? null).catch(() => 'x');
    assert(bk.line === 'god' && bk.stored === 'god' && bk.status === '"k" = "god"' && g0 === 0 && g1 === 16 && g2 === 0 && uk === null,
      `bind k god binds K to the line, kept in the settings; K switches godmode on and K again off; unbind k takes it off (${JSON.stringify({ bk, g0, g1, g2, uk })})`);
    // centerview (default.cfg's END): End levels the view first (the runner's pointer lock swung it to the limit once), the
    // look-down key pitches it down (the mouse under a lock is the runner's to refuse or swing), End levels it again
    const pitchNow = () => page.evaluate(() => window.quake2.session.last.PITCH).catch(() => 99);
    await page.keyboard.press('End');
    let level0 = 99;
    for (let i = 0; i < 20 && Math.abs(level0) > 0.5; i++) { await sleep(150); level0 = await pitchNow(); }
    await page.keyboard.down('PageDown'); await sleep(400); await page.keyboard.up('PageDown');
    let pitched = 0;
    for (let i = 0; i < 20 && !(pitched > 3); i++) { await sleep(150); pitched = await pitchNow(); }
    await page.keyboard.press('End');
    let level = pitched;
    for (let i = 0; i < 20 && Math.abs(level) > 0.5; i++) { await sleep(150); level = await pitchNow(); }
    assert(Math.abs(level0) <= 0.5 && pitched > 3 && Math.abs(level) <= 0.5 && (await page.evaluate(() => window.quake2.settings.lines.End).catch(() => null)) === 'centerview',
      `End levels the view (${level0.toFixed(1)}), PgDn pitches it down (${pitched.toFixed(1)}) and End, bound to centerview by default, levels it again (${level.toFixed(1)})`);
    // `;` and alias at the console: god; noclip runs both, an alias names the line and runs it by name (Cmd_Alias_f)
    const cheats = () => page.evaluate(() => window.quake2.sql('SELECT e.flags, e.movetype FROM player p JOIN ents e ON e.id = p.ent_id WHERE p.id = 1').then((r) => ({ god: (r[0].FLAGS & 16) !== 0, noclip: r[0].MOVETYPE === 2 }))).catch(() => null);
    await typeCommand('alias both "god; noclip"');
    await typeCommand('both');
    let ch1 = null;
    for (let i = 0; i < 20 && !(ch1?.god && ch1?.noclip); i++) { await sleep(250); ch1 = await cheats(); }
    await typeCommand('god; noclip');
    let ch2 = null;
    for (let i = 0; i < 20 && (ch2?.god !== false || ch2?.noclip !== false); i++) { await sleep(250); ch2 = await cheats(); }
    assert(ch1?.god === true && ch1?.noclip === true && ch2?.god === false && ch2?.noclip === false, `an alias of "god; noclip" switches both on, the line typed with ; both off (${JSON.stringify({ ch1, ch2 })})`);
    // the menus from the console (M_Init's menu_* words): menu_options opens the options menu over the game, Escape puts it
    // away; a key bound to one (bind F4 menu_video) opens it as it goes down
    await typeCommand('menu_options');
    const mOpt = await menuId();
    await page.keyboard.press('Escape'); await sleep(300);
    const mClosed = await menuId();
    await typeCommand('bind F4 menu_video');
    await page.mouse.click(480, 360); await sleep(300);
    await page.keyboard.press('F4'); await sleep(400);
    const mVid = await menuId();
    await page.keyboard.press('Escape'); await sleep(300);
    await typeCommand('unbind F4');
    const f4 = await page.evaluate(() => window.quake2.settings.lines.F4 ?? null).catch(() => 'x');
    assert(mOpt === 'options' && mClosed === null && mVid === 'video' && (await menuId()) === null && f4 === null,
      `menu_options at the console opens the options menu, Escape puts it away; F4 bound to menu_video opens the video menu; unbind F4 takes it off (${JSON.stringify({ mOpt, mClosed, mVid, f4 })})`);
    // menu_dmoptions opens the deathmatch options; a row turned writes the dmflags setting and the game row
    await typeCommand('dmflags 0'); await typeCommand('menu_dmoptions'); await sleep(300);
    const mDm = await menuId();
    await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowRight'); await sleep(300);
    const dmSet = await page.evaluate(async () => ({ s: window.quake2.settings.dmflags, row: (await window.quake2.sql('SELECT dmflags d FROM game'))[0]?.D })).catch(() => ({}));
    await page.keyboard.press('Escape'); await sleep(300);   // (one Escape: the menu opened by the word has nothing under it; a second would bring the main menu)
    await typeCommand('dmflags 0');
    assert(mDm === 'dmoptions' && dmSet.s === 4 && dmSet.row === 4 && (await menuId()) === null, `menu_dmoptions opens the deathmatch options, weapons stay turned on sets DF_WEAPONS_STAY in the settings and on the game row (${JSON.stringify(dmSet)})`);
    // menu_startserver opens the start server menu: the rules spin turned to deathmatch latches the next game's mode on the settings
    // and the Players select (the game running goes on), a time limit typed writes the setting and the game row; then single player again
    const ssBefore = await page.evaluate(() => ({ select: document.getElementById('players')?.value, clients: window.quake2.session.clients?.length })).catch(() => ({}));
    await typeCommand('menu_startserver'); await sleep(300);
    const mSs = await menuId();
    await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowRight'); await sleep(200);
    await page.keyboard.press('ArrowDown'); await page.keyboard.press('Backspace'); await page.keyboard.type('5'); await sleep(400);
    const ssSet = await page.evaluate(async () => ({ dm: window.quake2.settings.deathmatch, select: document.getElementById('players')?.value, tl: window.quake2.settings.timelimit,
      row: (await window.quake2.sql('SELECT timelimit t FROM game'))[0]?.T, clients: window.quake2.session.clients?.length })).catch(() => ({}));
    await page.keyboard.press('Escape'); await sleep(300);
    await typeCommand('timelimit 0'); await typeCommand('deathmatch 0'); await typeCommand('coop 0');
    const ssAfter = await page.evaluate(() => ({ select: document.getElementById('players')?.value, tl: window.quake2.settings.timelimit })).catch(() => ({}));
    assert(mSs === 'startserver' && ssSet.dm === true && /^dm[34]?$/.test(ssSet.select ?? '') && ssSet.tl === 5 && ssSet.row === 5 && ssSet.clients === ssBefore.clients && ssAfter.select === ssBefore.select && ssAfter.tl === 0 && (await menuId()) === null,
      `menu_startserver opens the start server menu; rules turned to deathmatch latch the mode on the settings and the Players select, the game running on; time limit 5 typed reaches the settings and the game row (${JSON.stringify({ ssBefore, ssSet, ssAfter })})`);
    // menu_addressbook opens the address book: a code typed in the first field is the setting; menu_joinserver opens the join server
    // menu with it on its first row (the network section below sees a join by code put the relay and the code there by itself)
    await typeCommand('menu_addressbook'); await sleep(300);
    const mAb = await menuId();
    await page.keyboard.type('K9H2'); await sleep(300);
    const abSet = await page.evaluate(() => window.quake2.settings.addressBook?.[0]).catch(() => null);
    await page.keyboard.press('Escape'); await sleep(300);
    await typeCommand('menu_joinserver'); await sleep(300);
    const mJs = await page.evaluate(() => ({ id: window.quake2.menu.current?.id, row: window.quake2.menu.current?.items?.[5]?.name?.(), grayed: window.quake2.menu.current?.items?.[5]?.grayed })).catch(() => ({}));
    await page.keyboard.press('Escape'); await sleep(300);
    await page.evaluate(() => { window.quake2.settings.addressBook = []; });
    assert(mAb === 'addressbook' && abSet === 'K9H2' && mJs.id === 'joinserver' && mJs.row === 'K9H2' && mJs.grayed === false && (await menuId()) === null,
      `menu_addressbook opens the address book, a code typed is the setting; menu_joinserver opens the join server menu with it on its first row (${JSON.stringify({ mAb, abSet, mJs })})`);

    // a recording: `record run` at the console writes the game from then on as a demo (src/record.js: the stats line
    // counts its frames), `stop` downloads it as run.dm2 (parsed here as the page parses the pak's: every block read
    // exactly, a frame a tenth of a second, the map and the blaster named) and puts it in the Demo select, which plays it
    const recState = () => page.evaluate(() => ({ rec: window.quake2?.recorder, list: window.quake2?.recordings(), status: document.getElementById('status')?.textContent,
      options: [...document.querySelectorAll('#demo option')].map((o) => o.value) })).catch(() => ({}));
    await typeCommand('record run');
    await sleep(1500);
    const mid = await recState();
    assert(mid.rec?.name === 'run' && mid.rec.frames > 3 && /recording run: \d+ frames/.test(await stats()), `record run records the game: ${mid.rec?.frames} frames so far, the stats line says so`);
    const [dl2] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }).catch(() => null), typeCommand('stop')]);
    const dm2 = dl2 ? fs.readFileSync(await dl2.path()) : null;
    let parsed = null;
    try { parsed = dm2 ? parseDemo(new Uint8Array(dm2)) : null; } catch (e) { errors.push(`the recording does not parse: ${e.message}`); }
    assert(dl2 && dl2.suggestedFilename() === 'run.dm2' && parsed && parsed.protocol === 34 && parsed.frames.length >= mid.rec.frames && parsed.map === 'maps/demo1.bsp' && parsed.models.includes('models/weapons/v_blast/tris.md2'),
      `stop downloads run.dm2, which reads back whole: ${parsed?.frames.length} frames on ${parsed?.map}, ${parsed?.blocks} blocks (${dm2 ? (dm2.length / 1024).toFixed(0) : '?'} KB)`);
    const after = await recState();
    assert(after.rec === null && after.list?.includes('run') && after.options?.includes('run') && /^Recorded run\.dm2: \d+ frames/.test(after.status ?? ''),
      `the recording ends, is kept by name and listed in the Demo select (${after.status})`);
    // serverrecord (SV_ServerRecord_f): every entity in the level in each frame, not the view's; serverstop writes it as stop does
    await typeCommand('serverrecord srv');
    await sleep(1500);
    const smid = await recState();
    const viewEnts = await page.evaluate(() => window.quake2.frameInfo?.ents ?? 0).catch(() => 0);
    const [dls] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }).catch(() => null), typeCommand('serverstop')]);
    let sparsed = null;
    try { sparsed = dls ? parseDemo(new Uint8Array(fs.readFileSync(await dls.path()))) : null; } catch (e) { errors.push(`the server recording does not parse: ${e.message}`); }
    const sMax = sparsed ? Math.max(...sparsed.frames.map((fr) => fr.ents.size)) : 0;
    const safter = await recState();
    assert(smid.rec?.server === true && smid.rec.maxEnts > viewEnts && dls?.suggestedFilename() === 'srv.dm2' && sparsed?.frames.length > 3 && sMax > 2 && safter.rec === null && safter.list?.includes('srv'),
      `serverrecord srv records every entity in the level (${smid.rec?.maxEnts} a frame against the view's ${viewEnts}; ${sMax} in a frame of the file), serverstop writes srv.dm2 (${sparsed?.frames.length} frames) and keeps it`);
    await page.selectOption('#demo', 'run');
    let rd = {};
    for (let i = 0; i < 240 && !(rd.demo?.name === 'run' && rd.demo.frame > 3); i++) { await sleep(250); rd = await page.evaluate(() => ({ demo: window.quake2?.demo, map: document.getElementById('mapname')?.textContent })).catch(() => ({})); }
    assert(rd.demo?.name === 'run' && rd.demo.frame > 3 && rd.demo.frames === parsed?.frames.length && /demo1 \(demo run\)/.test(rd.map ?? ''), `the select plays the recording over its map: frame ${rd.demo?.frame} of ${rd.demo?.frames}, ${rd.map}`);
    // at its end the pak's next demo plays (the loop's nextserver), as the attract loop went on
    let nd = {};
    for (let i = 0; i < 120 && nd.demo?.name !== 'q2demo1'; i++) { await sleep(250); nd = await page.evaluate(() => ({ demo: window.quake2?.demo })).catch(() => ({})); }
    assert(nd.demo?.name === 'q2demo1', `at the recording's end the pak's demo plays next (${nd.demo?.name})`);
    // the recording is kept across reloads (src/demostore.js: IndexedDB), and a .dm2 file opens from the select's file
    // input, kept under its name and played; `demos` lists them; the reload below finds them again
    const stored = await page.evaluate(() => window.quake2.demoStore.list()).catch(() => null);
    assert(Array.isArray(stored) && stored.includes('run'), `the recording is in the store (${JSON.stringify(stored)})`);
    if (dm2) {
      await page.setInputFiles('#demo-file', { name: 'My Copy.dm2', mimeType: 'application/octet-stream', buffer: dm2 });
      let od = {};
      for (let i = 0; i < 240 && !(od.demo?.name === 'mycopy' && od.demo.frame > 3); i++) { await sleep(250); od = await page.evaluate(() => ({ demo: window.quake2?.demo, list: window.quake2?.recordings(), options: [...document.querySelectorAll('#demo option')].map((o) => o.value) })).catch(() => ({})); }
      assert(od.demo?.name === 'mycopy' && od.demo.frame > 3 && od.list?.includes('mycopy') && od.options?.includes('mycopy'), `a .dm2 file opened from the input plays under its cleaned name and is listed (${JSON.stringify({ demo: od.demo?.name, list: od.list })})`);
    }

    // (the demos end and go on to the pak's now: a game of the page's own under the cinematics below)
    await page.selectOption('#demo', '');
    for (let i = 0; i < 240; i++) { await sleep(250); if (await page.evaluate(() => !window.quake2?.demo && !!window.quake2?.running).catch(() => false)) break; }
    // a cinematic (src/cinematic.js): the demo pak has none, so one made here (twenty frames of 64×48 with a palette and
    // sound) plays through the page's SCR_PlayCinematic: the frames come at fourteen a second with the game stopped, it
    // ends on its own and the game goes on; a second one ends at a key
    const cinFrames = Array.from({ length: 20 }, (_, k) => ({ image: Uint8Array.from({ length: 64 * 48 }, (_, i) => ((i % 64) + k * 5) & 255), palette: k === 0 ? Uint8Array.from({ length: 768 }, (_, i) => (i * 3) & 255) : null, samples: Uint8Array.from({ length: 1600 }, (_, i) => 128 + Math.round(60 * Math.sin(i / 5))) }));
    const cinBytes = Array.from(makeCin({ width: 64, height: 48, frames: cinFrames }));
    await page.evaluate((b) => { window.quake2.cinematicFrom(b, 'test.cin'); }, cinBytes);
    let cs = null;
    for (let i = 0; i < 40 && !(cs && cs.frame >= 3); i++) { await sleep(100); cs = await page.evaluate(() => window.quake2.cinematic).catch(() => null); }
    const cRunning = await page.evaluate(() => window.quake2.running);
    assert(cs && cs.file === 'test.cin' && cs.frame >= 3 && cs.fps === 14 && cRunning === false, `a cinematic plays with the game stopped: frame ${cs?.frame} of twenty at ${cs?.fps} a second`);
    let cEnd = cs;
    for (let i = 0; i < 60 && cEnd; i++) { await sleep(100); cEnd = await page.evaluate(() => window.quake2.cinematic).catch(() => null); }
    const cBack = await page.evaluate(() => window.quake2.running);
    assert(cEnd === null && cBack === true, 'it ends on its own after its twenty frames and the game goes on');
    await page.evaluate((b) => { window.quake2.cinematicFrom(b, 'test2.cin'); }, cinBytes);
    await sleep(300);
    await page.keyboard.press('Space');
    await sleep(200);
    const cKey = await page.evaluate(() => ({ cin: window.quake2.cinematic, running: window.quake2.running }));
    assert(cKey.cin === null && cKey.running === true, 'a key ends a cinematic early, as SCR_FinishCinematic did');

    // the pak's demo from the select: its map loads, the recording plays (the frame count climbs, the stats line says
    // so, no tic runs), a key brings the main menu up over it and it plays on, the select put back to none starts a new game
    const demoState = () => page.evaluate(() => ({ demo: window.quake2?.demo, running: window.quake2?.running, map: document.getElementById('mapname')?.textContent,
      menu: window.quake2?.menu?.current?.id ?? null, options: [...document.querySelectorAll('#demo option')].map((o) => o.value) })).catch(() => ({}));
    const ds0 = await demoState();
    assert(ds0.options?.includes('q2demo1'), `the Demo select lists the pak's demos (${JSON.stringify(ds0.options)})`);
    await page.selectOption('#demo', 'q2demo1');
    let ds = {};
    for (let i = 0; i < 240 && !(ds.demo && ds.demo.frame > 10); i++) { await sleep(250); ds = await demoState(); }
    assert(ds.demo?.name === 'q2demo1' && ds.demo.frame > 10 && ds.demo.frames === 632 && ds.running === true && /demo2 \(demo q2demo1\)/.test(ds.map),
      `the demo plays on its map: frame ${ds.demo?.frame} of ${ds.demo?.frames}, ${ds.map}`);
    assert(/demo q2demo1: frame \d+ of 632/.test(await stats()) && /q2_tic 0 ms/.test(await stats()), `the stats line says so, and no tic runs: ${await stats()}`);
    const dp1 = ds.demo.frame; await sleep(1000); const dp2 = (await demoState()).demo?.frame ?? -1;
    assert(dp2 > dp1 && dp2 - dp1 <= 12, `the recording runs at its own pace (${dp2 - dp1} frames in a second)`);
    await page.keyboard.press('Space'); await sleep(400);
    const overMenu = await demoState();
    assert(overMenu.menu === 'main' && overMenu.demo?.name === 'q2demo1' && overMenu.demo.frame > dp2, `a key brings the main menu up and the demo plays on behind it (frame ${overMenu.demo?.frame})`);
    await page.keyboard.press('Escape'); await sleep(200);
    await page.selectOption('#demo', '');
    let stopped = {};
    for (let i = 0; i < 240 && !(stopped.demo === null && stopped.running === true && /^demo1$/.test(stopped.map ?? '')); i++) { await sleep(250); stopped = await demoState(); }
    assert(stopped.demo === null && stopped.running === true && stopped.map === 'demo1' && stopped.menu === null, `the select put back to none starts a new game on the first map (${JSON.stringify({ demo: stopped.demo, map: stopped.map })})`);
    // timedemo (CL_Timedemo_f): the recording made above (run: a few seconds; the pak's would take minutes at a headless
    // page's rate) played a frame of the recording a painted frame, no pacing, the frames and the seconds reported at its
    // end and a new game started; screenshot (SCR_ScreenShot_f) downloads the view as quake00.png
    const tdFrames = parsed?.frames.length ?? 0;
    await typeCommand('cl_timedemo'); const ctd0 = await status();
    // sv_showclamp 1: the page's own game says its clamps; the main thread held 300 ms makes the next frame owe six tics, four dropped
    await typeCommand('sv_showclamp 1');
    let svc = [];
    for (let i = 0; i < 20 && !svc.some((l) => /^sv lowclamp/.test(l)); i++) {
      await page.evaluate(() => { const t0 = performance.now(); while (performance.now() - t0 < 300) { /* a stall */ } }).catch(() => undefined);
      await sleep(250); svc = await page.evaluate(() => window.quake2.notify.log(40)).catch(() => []);
    }
    await typeCommand('sv_showclamp 0');
    assert(ctd0 === '"cl_timedemo" is "0"' && svc.some((l) => /^sv lowclamp \d+$/.test(l)),
      `cl_timedemo is 0 with no timedemo ("${ctd0}"); sv_showclamp prints the game's clamps (${JSON.stringify(svc.filter((l) => /^sv /.test(l)).slice(-2))})`);
    // link (FS_Link_f): maps/demo4.bsp standing for demo1's, map demo4 plays demo1's geometry under the new name; dropped, demo4 is no map
    await typeCommand('link maps/demo4.bsp maps/demo1.bsp');
    await typeCommand('map demo4');
    let lk = {};
    for (let i = 0; i < 240 && !(lk.map === 'demo4' && lk.running && !lk.demo); i++) { await sleep(250); lk = await attractState(); }
    await typeCommand('link maps/demo4.bsp ""');
    const lkGone = await page.evaluate(() => window.quake2.pak.has('maps/demo4.bsp')).catch(() => null);
    await typeCommand('map demo1');
    for (let i = 0; i < 240 && !((await attractState()).map === 'demo1'); i++) await sleep(250);
    assert(lk.map === 'demo4' && lk.running && lkGone === false, `link maps/demo4.bsp maps/demo1.bsp lets map demo4 play demo1's map (${JSON.stringify(lk)}); dropped, demo4 is gone (${lkGone})`);
    await typeCommand('timedemo run');
    let td = {};
    const tdState = () => page.evaluate(() => ({ done: window.quake2.lastTimedemo, demo: window.quake2.demo?.name ?? null, running: window.quake2.running, map: document.getElementById('mapname')?.textContent })).catch(() => ({}));
    for (let i = 0; i < 8 && !td.map?.includes('timedemo run'); i++) { await sleep(250); td = await tdState(); }
    const tdMap = td.map;
    for (let i = 0; i < 480 && !td.done; i++) { await sleep(250); td = await tdState(); }
    if (!td.done) await page.selectOption('#demo', '');   // (not done: the demo stopped, so the rest of the test goes on)
    for (let i = 0; i < 240 && !(td.demo === null && td.running); i++) { await sleep(250); td = await tdState(); }
    // (the map's name says the timedemo while it plays; a short one can be over between two looks, so its figures name it too)
    assert((/\(timedemo run\)/.test(tdMap ?? '') || td.done?.name === 'run') && td.done && Math.abs(td.done.frames - tdFrames) <= 2 && td.done.seconds > 0 && /^\d+ frames, [\d.]+ seconds: [\d.]+ fps$/.test(td.done.report) && td.demo === null && td.running,
      `timedemo plays the recording as fast as the page paints, a frame of its ${tdFrames} a painted frame, and reports it (${td.done?.report}), the game starting again`);
    const [shot] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }).catch(() => null), typeCommand('screenshot')]);
    const shotBytes = shot ? fs.readFileSync(await shot.path()) : Buffer.alloc(0);
    const shotSize = shotBytes.length > 24 ? `${shotBytes.readUInt32BE(16)}×${shotBytes.readUInt32BE(20)}` : '?';
    assert(shot && shot.suggestedFilename() === 'quake00.png' && shotBytes.subarray(1, 4).toString() === 'PNG' && shotSize === '320×240',
      `screenshot downloads the view as ${shot?.suggestedFilename()} (a PNG of ${shotSize}, ${shotBytes.length} bytes)`);
    // (a game running: the console takes `demos` and `deldemo`; a click during a demo would bring the menu up instead)
    if (dm2) {
      await typeCommand('demos');
      assert(/recorded: mycopy, run/.test(await page.evaluate(() => document.getElementById('status')?.textContent ?? '').catch(() => '')), 'demos lists the recordings kept');
      await typeCommand('deldemo mycopy');
      const dropped = await page.evaluate(async () => ({ list: window.quake2.recordings(), stored: await window.quake2.demoStore.list(), options: [...document.querySelectorAll('#demo option')].map((o) => o.value) })).catch(() => ({}));
      assert(!dropped.list?.includes('mycopy') && !dropped.stored?.includes('mycopy') && !dropped.options?.includes('mycopy') && dropped.stored?.includes('run'), `deldemo drops it from the list, the select and the store, the other staying (${JSON.stringify(dropped)})`);
    }

    // the player's files are kept across reloads too (src/demostore.js's file store): a pak picked from the PAK control
    // (a copy of the demo's under another name) loads and goes into the store with its name, and the game on demo1 with
    // a folder picked for the music (one file, track09.wav made here: demo1's track) keeps the track as it plays
    const pickedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbq2-picked-'));
    const pickedPath = path.join(pickedDir, 'picked.pak');
    fs.copyFileSync(path.join(root, 'public/pak/pak0.pak'), pickedPath);
    await page.setInputFiles('#pakfile', pickedPath);
    const pakState = () => page.evaluate(async () => ({ name: document.getElementById('pakname')?.textContent, picked: window.quake2?.pickedPak, forget: !document.getElementById('pak-forget')?.hidden,
      kept: await window.quake2.fileStore.list(), pak: (await window.quake2.fileStore.get('pak'))?.name ?? null, demo: window.quake2?.demo?.name ?? null, running: window.quake2?.running })).catch((e) => ({ error: e.message }));
    let ps = {};
    for (let i = 0; i < 480 && !(ps.name === 'picked.pak' && ps.pak === 'picked.pak' && ps.demo && ps.picked === 'picked.pak' && ps.forget); i++) { await sleep(250); ps = await pakState(); }   // (the store's put, the page's marker and its button come a moment after the load on a slow runner)
    assert(ps.name === 'picked.pak' && ps.picked === 'picked.pak' && ps.forget && ps.pak === 'picked.pak' && ps.demo === 'q2demo1',
      `a picked pak loads (the attract loop again), is kept under its name and the button to forget it shows (${JSON.stringify(ps)})`);
    await page.selectOption('#map', 'demo1');
    let onDemo1 = {};
    for (let i = 0; i < 240 && !(onDemo1.demo === null && onDemo1.running === true && onDemo1.map === 'demo1'); i++) { await sleep(250); onDemo1 = await attractState(); }
    const wav = (() => {   // half a second of a 440 Hz tone, 8 kHz mono 16-bit: what decodeAudioData takes
      const n = 4000, b = Buffer.alloc(44 + n * 2);
      b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
      b.writeUInt32LE(8000, 24); b.writeUInt32LE(16000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
      for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 8000)), 44 + i * 2);
      return b;
    })();
    const musicDir = path.join(pickedDir, 'music');
    fs.mkdirSync(musicDir);
    fs.writeFileSync(path.join(musicDir, 'track09.wav'), wav);
    await page.evaluate(() => { window.quake2.audio.unlock(); });
    await page.setInputFiles('#musicdir', musicDir);   // (a folder, as the control takes one)
    const musicState = () => page.evaluate(async () => ({ kind: window.quake2?.audio?.music?.kind ?? null, track: window.quake2?.audio?.track, mode: window.quake2?.audio?.musicMode,
      kept: await window.quake2.fileStore.list(), file: (await window.quake2.fileStore.get('music/track09'))?.name ?? null })).catch((e) => ({ error: e.message }));
    let ms = {};
    for (let i = 0; i < 80 && !(ms.kind === 'track' && ms.file); i++) { await sleep(250); ms = await musicState(); }
    assert(onDemo1.map === 'demo1' && ms.kind === 'track' && ms.track === 9 && ms.file === 'track09.wav' && ms.kept?.join() === 'autoexec,music/track09,pak',   // (the autoexec kept above is there too)
      `on demo1 the picked folder's track plays and is kept as it plays (${JSON.stringify(ms)})`);
    await typeCommand('cd_loopcount 99');   // (the half-second track would reach cd_looptrack in two seconds: kept playing for the reload's check below)

    // without a network: the page reloads from the service worker's caches (the page, the build's files, the pak)
    // and the game runs as before; then the network is back
    await page.context().setOffline(true);
    let offReady = false;
    try {
      await page.reload({ waitUntil: 'load' });
      const t1 = Date.now();
      while (Date.now() - t1 < 120_000) { const s = await stats(); if (/q2_tic \d+ ms/.test(s) && !/^0\.0 fps/.test(s)) { offReady = true; break; } await sleep(1000); }
    } catch (e) { errors.push(`offline reload: ${e.message}`); }
    assert(offReady, `offline, the page loads from the caches and the game runs (${await stats()})`);
    assert(engines.has(want), 'on the same engine build');
    await page.context().setOffline(false);
    // the reload found the recording kept before it: listed in the select, and it plays from the store
    if (offReady) {
      const back = await page.evaluate(() => ({ list: window.quake2?.recordings(), options: [...document.querySelectorAll('#demo option')].map((o) => o.value) })).catch(() => ({}));
      assert(back.list?.includes('run') && back.options?.includes('run') && !back.options?.includes('mycopy'), `after the reload the recording kept is listed again, the dropped one not (${JSON.stringify(back)})`);
      await page.selectOption('#demo', 'run');
      let kd = {};
      for (let i = 0; i < 240 && !(kd.demo?.name === 'run' && kd.demo.frame > 3); i++) { await sleep(250); kd = await page.evaluate(() => ({ demo: window.quake2?.demo })).catch(() => ({})); }
      assert(kd.demo?.name === 'run' && kd.demo.frame > 3, `and it plays from the store (frame ${kd.demo?.frames ? kd.demo.frame : '?'} of ${kd.demo?.frames})`);
      await page.selectOption('#demo', '');   // (a game again: the console takes a command; a click during a demo brings the menu up)
      let again = {};
      for (let i = 0; i < 240 && !(again.demo === null && again.running === true); i++) { await sleep(250); again = await page.evaluate(() => ({ demo: window.quake2?.demo, running: window.quake2?.running })).catch(() => ({})); }
      await typeCommand('deldemo run');
      const gone = await page.evaluate(async () => ({ stored: await window.quake2.demoStore.list(), options: [...document.querySelectorAll('#demo option')].map((o) => o.value) })).catch(() => ({}));
      assert(!gone.stored?.includes('run') && !gone.options?.includes('run'), `deldemo drops it after the reload too (${JSON.stringify(gone)})`);
      // the autoexec.cfg kept above ran at this start (K bound to god again, the sensitivity its), the box ticked; unautoexec drops it
      const axBack = await page.evaluate(() => ({ ran: window.quake2.autoexec, line: window.quake2.settings.lines.KeyK ?? null, sens: window.quake2.settings.sensitivity, box: document.getElementById('cfg-keep').checked })).catch((e) => ({ error: e.message }));
      await typeCommand('unautoexec');
      const axGone = await page.evaluate(async () => ({ stored: (await window.quake2.fileStore.get('autoexec'))?.name ?? null, box: document.getElementById('cfg-keep').checked, status: document.getElementById('status')?.textContent })).catch((e) => ({ error: e.message }));
      await typeCommand('sensitivity 7'); await typeCommand('unbind k');
      assert(axBack.ran?.name === 'mine.cfg' && axBack.ran.lines === 2 && axBack.line === 'god' && axBack.sens === 6 && axBack.box === true && axGone.stored === null && axGone.box === false && axGone.status === 'autoexec.cfg dropped',
        `the kept autoexec.cfg ran at the start (${JSON.stringify(axBack)}), and unautoexec drops it (${JSON.stringify(axGone)})`);
      // the reload (offline: no download to be had) loaded the picked pak from the store, and the game on demo1 plays the
      // kept track with no folder picked; the button forgets the pak: the demo's loads now, and the next start downloads it
      const kp = await pakState();
      assert(kp.name === 'picked.pak' && kp.picked === 'picked.pak' && kp.forget && kp.pak === 'picked.pak', `the picked pak was loaded from the store at the start (${JSON.stringify(kp)})`);
      await page.evaluate(() => { window.quake2.audio.unlock(); });
      let km = {};
      for (let i = 0; i < 80 && !(km.kind === 'track'); i++) { await sleep(250); km = await musicState(); }
      assert(km.kind === 'track' && km.track === 9 && km.file === 'track09.wav', `and the kept track plays, no folder picked (${JSON.stringify(km)})`);
      await typeCommand('cd_loopcount 4');
      await page.click('#pak-forget');
      let fp = {};
      for (let i = 0; i < 480 && !(fp.name === 'pak0.pak' && fp.demo); i++) { await sleep(250); fp = await pakState(); }
      assert(fp.name === 'pak0.pak' && fp.picked === null && !fp.forget && fp.pak === null && fp.kept?.join() === 'music/track09', `the button forgets it: the demo's pak loads, the store keeps the track alone (${JSON.stringify(fp)})`);
      // several paks picked together (FS_AddGameDirectory): the copy of the demo's and a pak1.pak with a map of its own, in their names'
      // order, the later over the first: its map in the select and played, pak1.pak the layer over pak0.pak, both kept; the button forgets both
      const base = new Pak(fs.readFileSync(pickedPath).buffer.slice(0));
      const twoDir = path.join(pickedDir, 'two'); fs.mkdirSync(twoDir);
      const pak0Path = path.join(twoDir, 'pak0.pak'), pak1Path = path.join(twoDir, 'pak1.pak');
      fs.copyFileSync(pickedPath, pak0Path);
      fs.writeFileSync(pak1Path, buildPak([{ name: 'maps/demo9.bsp', bytes: base.get('maps/demo2.bsp') }]));
      await page.setInputFiles('#pakfile', [pak1Path, pak0Path]);
      let mp = {};
      for (let i = 0; i < 480 && !(mp.name === 'pak0.pak + pak1.pak' && mp.demo && mp.kept?.includes('pak+1')); i++) { await sleep(250); mp = { ...(await pakState()), maps: await page.evaluate(() => [...document.querySelectorAll('#map option')].map((o) => o.value)).catch(() => []), status: await page.evaluate(() => document.getElementById('status')?.textContent).catch(() => '') }; }
      await page.selectOption('#map', 'demo9');
      let on9 = {};
      for (let i = 0; i < 240 && !(on9.demo === null && on9.running === true && on9.map === 'demo9'); i++) { await sleep(250); on9 = await attractState(); }
      const mpLayers = await page.evaluate(() => ({ layers: window.quake2.pak.layers.map((l) => l.name), own: window.quake2.pak.layers[0]?.pak.has('maps/demo9.bsp'), base: window.quake2.pak.files.has('maps/demo9.bsp') })).catch(() => ({}));
      if (await page.isVisible('#pak-forget')) await page.click('#pak-forget');
      let mf = {};
      for (let i = 0; i < 480 && !(mf.name === 'pak0.pak' && mf.demo); i++) { await sleep(250); mf = await pakState(); }
      assert(mp.name === 'pak0.pak + pak1.pak' && mp.pak === 'pak0.pak' && mp.kept?.includes('pak+1') && mp.maps?.includes('demo9') && mp.maps?.includes('demo1')
        && on9.map === 'demo9' && mpLayers.layers?.join() === 'pak1.pak' && mpLayers.own && !mpLayers.base && !mf.kept?.some((n) => /^pak/.test(n)),
        `several paks load together, the later's map beside the first's (${JSON.stringify({ name: mp.name, maps: mp.maps, kept: mp.kept, status: mp.status })}), pak1's map plays (${on9.map}), pak1.pak over pak0.pak (${JSON.stringify(mpLayers)}), the button forgets both (${JSON.stringify(mf.kept)})`);
      // game (FS_SetGamedir): a game set, the PAK control picks its pak (pak1.pak with demo9) over the demo's pak, kept under the game's
      // name; game "" is the base alone, demo9 gone; the game set again finds its pak kept
      const gameState = () => page.evaluate(async () => ({ game: window.quake2.gameLoaded, name: document.getElementById('pakname')?.textContent, maps: [...document.querySelectorAll('#map option')].map((o) => o.value),
        layers: window.quake2.pak.layers.map((l) => l.name), kept: await window.quake2.fileStore.list(), demo: window.quake2.demo?.name ?? null })).catch(() => ({}));
      await page.evaluate(() => window.quake2.setGame('mymod')).catch(() => undefined);
      await sleep(500);
      let gs0 = {};
      for (let i = 0; i < 480 && !(gs0.demo && gs0.game === null && gs0.name === 'pak0.pak'); i++) { await sleep(250); gs0 = await gameState(); }
      await page.setInputFiles('#pakfile', [pak1Path]);
      let gs1 = {};
      // (usePak names the game before the models are copied, the old demo still playing: the label is the load's end)
      for (let i = 0; i < 480 && !(gs1.game === 'mymod' && gs1.demo && gs1.name === 'pak0.pak · game mymod'); i++) { await sleep(250); gs1 = await gameState(); }
      await page.evaluate(() => window.quake2.setGame('')).catch(() => undefined);
      await sleep(500);
      let gs2 = {};
      for (let i = 0; i < 480 && !(gs2.game === null && gs2.demo && !gs2.maps?.includes('demo9')); i++) { await sleep(250); gs2 = await gameState(); }
      await page.evaluate(() => window.quake2.setGame('mymod')).catch(() => undefined);
      await sleep(500);
      let gs3 = {};
      for (let i = 0; i < 480 && !(gs3.game === 'mymod' && gs3.demo && gs3.name === 'pak0.pak · game mymod'); i++) { await sleep(250); gs3 = await gameState(); }
      await page.evaluate(() => window.quake2.setGame('')).catch(() => undefined);
      await sleep(500);
      await page.evaluate(async () => { for (const n of await window.quake2.fileStore.list()) if (n.startsWith('game:')) await window.quake2.fileStore.remove(n); }).catch(() => undefined);
      let gs4 = {};
      for (let i = 0; i < 480 && !(gs4.game === null && gs4.demo && gs4.name === 'pak0.pak'); i++) { await sleep(250); gs4 = await gameState(); }
      assert(gs1.game === 'mymod' && gs1.name === 'pak0.pak · game mymod' && gs1.maps?.includes('demo9') && gs1.layers?.join() === 'mymod/pak1.pak' && gs1.kept?.includes('game:mymod') && !gs1.kept?.includes('pak')
        && gs2.game === null && !gs2.maps?.includes('demo9') && gs2.kept?.includes('game:mymod') && gs3.game === 'mymod' && gs3.maps?.includes('demo9'),
        `game mymod takes the pak picked as its own over the demo's (${JSON.stringify({ name: gs1.name, layers: gs1.layers, kept: gs1.kept })}), game "" is the base alone (${JSON.stringify(gs2.maps)}), and the game set again finds its pak kept (${JSON.stringify(gs3.layers)})`);
    }
    fs.rmSync(pickedDir, { recursive: true, force: true });
  }

  // two pages over WebRTC: this one hosts, a second joins with the texts passed between them (the offer and
  // the answer, as the players would pass them); the host's game has the guest's player in it, the guest paints
  // the host's frames, and its keys move its player at the host; when it leaves the host plays on
  if (ready && section('net')) {
    const gctx = await browser.newContext({ viewport: { width: 960, height: 720 } });
    const gp = await gctx.newPage();
    gp.on('console', (m) => { if (m.type() === 'error') errors.push('guest: ' + m.text()); });
    gp.on('pageerror', (e) => errors.push(`guest pageerror: ${e.message}`));
    gp.on('response', (r) => { if (r.status() === 404) missing.push(new URL(r.url()).pathname); });
    await gp.goto(base, { waitUntil: 'load' });
    const gstats = () => gp.evaluate(() => document.getElementById('stats')?.textContent ?? '').catch(() => '');
    const t2 = Date.now();
    let gready = false;
    while (Date.now() - t2 < 300_000) { const s = await gstats(); if (/q2_tic \d+ ms/.test(s) && !/^0\.0 fps/.test(s)) { gready = true; break; } await sleep(1000); }
    assert(gready, 'a second page loads, to join from');
    if (gready) {
      const text = (p) => p.evaluate(() => document.getElementById('net-text')?.value ?? '').catch(() => '');
      // through the relay (scripts/signal.mjs, spawned above; rtc_signal on both pages, set in place: both are on the attract
      // loop here, where a key brings the menu up and not the console): Host shows a four-letter code, the guest types it
      // after Join, the answer goes back by itself, and the room is dropped once they are connected; then the host's
      // console clears it (a game runs by then) for the third page's join by text
      // (a line typed at a page's console; the pointer let go while a game runs brings the main menu up, which Escape puts away first)
      const typeOn = async (p, line) => {
        await p.evaluate(() => document.activeElement?.blur?.()).catch(() => undefined);   // (a control with the focus, a box ticked, keeps the keys from the page)
        if (await p.evaluate(() => !!document.pointerLockElement).catch(() => false)) { await p.evaluate(() => document.exitPointerLock?.()); await sleep(400); }
        if (await p.evaluate(() => window.quake2?.menu?.active).catch(() => false)) { await p.keyboard.press('Escape'); await sleep(200); }   // (a menu up takes the keys)
        await p.locator('#screen').click(); await sleep(200);   // (the view, wherever the page is scrolled to: a click elsewhere could land on a control)
        await p.keyboard.press('Backquote'); await sleep(200); await p.keyboard.type(line); await p.keyboard.press('Enter'); await sleep(300);
      };
      assert(relayUp, `the signalling relay runs on port ${RELAY_PORT}`);
      for (const p of [page, gp]) await p.evaluate((url) => { window.quake2.settings.rtcSignal = url; }, `http://localhost:${RELAY_PORT}`);
      const relaySet = await Promise.all([page, gp].map((p) => p.evaluate(() => window.quake2?.settings?.rtcSignal).catch(() => null)));
      assert(relaySet.every((s) => s === `http://localhost:${RELAY_PORT}`), `rtc_signal points both pages at it (${relaySet.join(', ')})`);
      // (Host from the multiplayer menu's start network server, over the attract loop, where the main menu is up already
      // or a key brings it up; its cursor is put on multiplayer, wherever it was left)
      const menuKeys = async (p, ...codes) => { for (const c of codes) { await p.keyboard.press(c); await sleep(150); } };
      const toMultiplayer = async (p) => {
        if (!(await p.evaluate(() => window.quake2?.menu?.active).catch(() => false))) await menuKeys(p, 'Escape');
        await p.evaluate(() => { if (window.quake2.menu.current?.id === 'main') window.quake2.menu.mainCursor = 1; });
        await menuKeys(p, 'Enter');
        return p.evaluate(() => window.quake2?.menu?.current?.id ?? null).catch(() => null);
      };
      assert((await toMultiplayer(page)) === 'multiplayer', 'the main menu over the attract loop opens the multiplayer menu');
      await menuKeys(page, 'ArrowDown', 'Enter');
      let fromMenu = {};   // (the panel shows once the offer is made: the candidates take up to three seconds)
      for (let i = 0; i < 80 && !fromMenu.panel; i++) { await sleep(250); fromMenu = await page.evaluate(() => ({ menu: window.quake2?.menu?.current?.id ?? null, panel: !document.getElementById('net').hidden })).catch(() => ({})); }
      assert(fromMenu.menu === null && fromMenu.panel, `the multiplayer menu's start network server is Host: the menu goes away and the panel shows (${JSON.stringify(fromMenu)})`);
      let offer = '';   // (the code, here; the third page below joins by text)
      for (let i = 0; i < 80 && !/^[A-Z2-9]{4}$/.test(offer); i++) { await sleep(250); offer = await text(page); }
      const hostHelp = await page.evaluate(() => document.getElementById('net-help')?.textContent ?? '').catch(() => '');
      const room = /^[A-Z2-9]{4}$/.test(offer) ? (await fetch(`http://localhost:${RELAY_PORT}/rooms/${offer}`)).status : 0;
      assert(/^[A-Z2-9]{4}$/.test(offer) && hostHelp.includes(`the code ${offer}`) && room === 200, `Host publishes the offer at the relay and shows its code (${offer}; the room there: ${room})`);
      await toMultiplayer(gp);
      await menuKeys(gp, 'Enter');   // (join network server, from the menu too)
      const joinHelp = await gp.evaluate(() => (window.quake2?.menu?.active ? 'menu still up' : document.getElementById('net-help')?.textContent ?? '')).catch(() => '');
      assert(/Type the code/.test(joinHelp), `the menu's join network server is Join, which asks for the code (${joinHelp})`);
      await gp.fill('#net-text', offer.toLowerCase());
      await gp.click('#net-go');
      const answer = '';   // (none to pass by hand: the relay carries it)
      const hstate = () => page.evaluate(() => ({ role: window.quake2?.net?.role, guests: window.quake2?.net?.guests?.map((g) => g.client), clients: window.quake2?.session?.clients?.length,
        coop: window.quake2?.session?.coop, views: window.quake2?.renderer?.views, sent: window.quake2?.net?.guests?.reduce((n, g) => n + g.host.sentFrames, 0) ?? 0 })).catch(() => ({}));
      const gstate = () => gp.evaluate(() => ({ role: window.quake2?.net?.role, frames: window.quake2?.net?.guest?.frames ?? 0, map: window.quake2?.net?.guest?.map?.name,
        w: window.quake2?.renderer?.w, h: window.quake2?.renderer?.h })).catch(() => ({}));
      let hs = {}, gs = {};
      for (let i = 0; i < 240 && !(hs.sent > 20 && gs.frames > 20); i++) { await sleep(250); hs = await hstate(); gs = await gstate(); }
      assert(hs.role === 'host' && hs.guests?.length === 1 && hs.guests[0] === 2 && hs.coop && hs.clients === 2 && hs.views === 1 && hs.sent > 20,
        `connected, the host runs a game with two clients, one view of its own, and sends the guest its frames (${JSON.stringify(hs)})`);
      assert(gs.role === 'guest' && gs.map === 'demo1' && gs.frames > 20 && gs.w === 320 && gs.h === 240,
        `the guest has the host's map and paints the frames it is sent, at the host's view (${JSON.stringify(gs)})`);
      assert(/joined[^:]*: \d+ frames from the host/.test(await gstats()) && /hosting: \d+ frames sent/.test(await stats()), 'both stats lines say so');
      // delta frames: the host sends the joined page deltas against the frame it holds; cl_nodelta 1 at the guest asks for them whole, 0 again
      const deltasAt = () => page.evaluate(() => ({ d: window.quake2.net?.guests?.[0]?.host.deltaFrames ?? -1, n: window.quake2.net?.guests?.[0]?.host.frameNo ?? -1 })).catch(() => ({}));
      const dl0 = await deltasAt(); await sleep(1000); const dl1 = await deltasAt();
      await typeOn(gp, 'cl_nodelta 1'); await sleep(600); const nd0 = await deltasAt(); await sleep(1000); const nd1 = await deltasAt();
      await typeOn(gp, 'cl_nodelta 0'); await sleep(600);
      const gMissed = await gp.evaluate(() => window.quake2.net?.guest?.missedBases ?? -1).catch(() => -1);
      assert(dl1.d - dl0.d > 5 && dl1.d - dl0.d >= (dl1.n - dl0.n) - 2 && nd1.n - nd0.n > 5 && nd1.d === nd0.d && gMissed === 0,
        `the host sends the joined page deltas (${dl1.d - dl0.d} of ${dl1.n - dl0.n} frames in a second), with cl_nodelta 1 whole ones (${nd1.d - nd0.d} deltas of ${nd1.n - nd0.n}), no base missed (${gMissed})`);
      // cl_shownet 2 at the joined page prints each message's size and kind on its scrollback (the host's frames come as "f")
      await typeOn(gp, 'cl_shownet 2'); await sleep(600);
      const shown = await gp.evaluate(() => window.quake2.notify.log(12)).catch(() => []);
      await typeOn(gp, 'cl_shownet 0');
      assert(shown.some((l) => /^\s*\d+:f$/.test(l)), `cl_shownet 2 prints the host's messages' sizes and kinds at the joined page (${JSON.stringify(shown.filter((l) => /:\w+$/.test(l)).slice(-3))})`);
      const gbook = await gp.evaluate(() => window.quake2.settings.addressBook).catch(() => null);
      assert(gbook?.[0] === `http://localhost:${RELAY_PORT} ${offer}` && gbook.length === 1, `the join by code put the relay and the code first in the guest's address book (${JSON.stringify(gbook)})`);
      // the ping: the host measures the guest's round trip a second (a ping, its pong), the guest's score board row and
      // its stats line carry it
      let pinged = {};
      for (let i = 0; i < 40 && !(Number.isInteger(pinged.host) && Number.isInteger(pinged.row)); i++) {
        await sleep(250);
        pinged = { host: await page.evaluate(() => window.quake2.net?.guests?.[0]?.host.ping ?? null).catch(() => null), row: await gp.evaluate(() => window.quake2.net?.guest?.row?.SCORES?.find((s) => s.id === 2)?.ping ?? null).catch(() => null), stats: await gstats() };
      }
      assert(Number.isInteger(pinged.host) && pinged.host >= 0 && pinged.host < 1000 && Number.isInteger(pinged.row) && /ping \d+ ms/.test(pinged.stats),
        `the host measures the guest's round trip (${pinged.host} ms), the guest's score board row carries it (${pinged.row} ms) and its stats line says so`);
      // a guest's own fov: fov 60 at its console goes with its userinfo to the host, onto its row there, whose frame for it is
      // at that fov (test:net holds the frame's shape to it) and keeps coming; fov 90 puts it back
      await typeOn(gp, 'fov 60');
      const framesBefore = (await gstate()).frames;
      let gfov = {};
      for (let i = 0; i < 40 && !(gfov.host === 60 && gfov.frames > framesBefore + 5); i++) {
        await sleep(250);
        gfov = { host: await page.evaluate(() => window.quake2.sql('SELECT fov FROM player WHERE id = 2').then((r) => r[0].FOV)).catch(() => null), frames: (await gstate()).frames, setting: await gp.evaluate(() => window.quake2.settings.fov).catch(() => null) };
      }
      await typeOn(gp, 'fov 90');
      let gfov2 = null;
      for (let i = 0; i < 40 && gfov2 !== 90; i++) { await sleep(250); gfov2 = await page.evaluate(() => window.quake2.sql('SELECT fov FROM player WHERE id = 2').then((r) => r[0].FOV)).catch(() => null); }
      assert(gfov.setting === 60 && gfov.host === 60 && gfov.frames > framesBefore + 5 && gfov2 === 90, `fov 60 at the guest's console is its own: on its row at the host, whose frames keep coming (${JSON.stringify(gfov)}); fov 90 puts it back (${gfov2})`);
      // netgraph 1 at the guest's console: a column a frame from the host along the bottom of its view (the newest a ping
      // column), netgraph 0 stops it; not written to config.cfg
      await typeOn(gp, 'netgraph 1');
      let ng = {};
      for (let i = 0; i < 40 && !(ng.added > 10); i++) { await sleep(250); ng = await gp.evaluate(() => ({ on: window.quake2.settings.netgraph, ...window.quake2.netgraph })).catch(() => ({})); }
      await typeOn(gp, 'netgraph 0');
      const ngOff = await gp.evaluate(() => ({ on: window.quake2.settings.netgraph, added: window.quake2.netgraph.added })).catch(() => ({}));
      await sleep(500);
      const ngAfter = await gp.evaluate(() => window.quake2.netgraph.added).catch(() => -1);
      assert(ng.on === true && ng.added > 10 && ng.last?.colour === 0xd0 && ngOff.on === false && ngAfter === ngOff.added,
        `netgraph 1 on the joined page adds a column a frame (${ng.added}, the last a ping column) and netgraph 0 stops it (${ngOff.added} → ${ngAfter})`);
      // the guest's rate: rate 2000 at its console goes with its userinfo to the host, which holds its frames to it (SV_RateDrop: the
      // frames of the last second under the bytes a second, the rest held and counted); rate 500000 lets them all go again
      await typeOn(gp, 'rate 2000');
      let rt1 = {};
      for (let i = 0; i < 40 && !(rt1.rate === 2000 && rt1.held > 5); i++) { await sleep(250); rt1 = await page.evaluate(() => ({ rate: window.quake2.net?.guests?.[0]?.host.info?.rate, held: window.quake2.net?.guests?.[0]?.host.heldFrames })).catch(() => ({})); }
      await typeOn(gp, 'rate 500000');
      let rt2 = {};
      for (let i = 0; i < 40 && rt2.rate !== 500000; i++) { await sleep(250); rt2 = await page.evaluate(() => ({ rate: window.quake2.net?.guests?.[0]?.host.info?.rate, held: window.quake2.net?.guests?.[0]?.host.heldFrames })).catch(() => ({})); }
      await sleep(1500);
      const rt3 = await page.evaluate(() => ({ held: window.quake2.net?.guests?.[0]?.host.heldFrames, stats: document.getElementById('stats')?.textContent })).catch(() => ({}));
      assert(rt1.rate === 2000 && rt1.held > 5 && rt2.rate === 500000 && rt3.held === rt2.held && /\d+ held/.test(rt3.stats ?? ''),
        `rate 2000 at the guest's console reaches the host, which holds its frames to it (${rt1.held} held); rate 500000 lets them go (${rt2.held} → ${rt3.held}), the host's stats line counts them`);
      // the host's save and load with the guest connected: F6 saves the shared game, F9 loads it; the guest's client is
      // kept and the map sent again, so its frames keep coming (as at a level change)
      await page.evaluate(() => document.activeElement?.blur?.()).catch(() => undefined);
      await page.keyboard.press('F6');
      let hsaved = '';
      for (let i = 0; i < 20 && !/Game saved/.test(hsaved); i++) { await sleep(250); hsaved = await status(); }
      const gf0 = await gp.evaluate(() => window.quake2.net?.guest?.frames ?? 0).catch(() => 0);
      await clearSeen();
      await page.keyboard.press('F9');
      let hloaded = '';
      for (let i = 0; i < 240 && !/Game loaded/.test(hloaded); i++) { await sleep(250); hloaded = await seenStatus(/Game loaded/); }
      let hl = {}, gl = {};
      for (let i = 0; i < 120 && !(hl.clients === 2 && gl.frames > gf0 + 20); i++) { await sleep(250); hl = await hstate(); gl = await gstate(); }
      assert(/Game saved/.test(hsaved) && /Game loaded/.test(hloaded) && hl.role === 'host' && hl.guests?.length === 1 && hl.clients === 2 && gl.role === 'guest' && gl.map === 'demo1' && gl.frames > gf0 + 20,
        `the host's F6 and F9 save and load the shared game with the guest's client kept and its frames coming on (${JSON.stringify({ hsaved, hloaded, hl, gl })})`);
      // the guest's say goes to the host, which prints it for the guest's client on every message line
      await typeOn(gp, 'say hi from the guest');
      let gsaid = null;
      for (let i = 0; i < 20 && gsaid !== 'player 2: hi from the guest'; i++) { await sleep(250); gsaid = await page.evaluate(() => window.quake2.session.last.MSG).catch(() => null); }
      assert(gsaid === 'player 2: hi from the guest', `the guest's say reaches the host's message line by its client's name (${JSON.stringify(gsaid)})`);
      // a game command at the guest's console goes to the host (Cmd_ForwardToServer): god runs for the guest's client, the
      // answer on the guest's message line
      await typeOn(gp, 'god');
      let ggod = null;
      for (let i = 0; i < 20 && !(ggod?.flags & 16); i++) { await sleep(250); ggod = await page.evaluate(() => window.quake2.sql('SELECT e.flags, p.msg FROM player p JOIN ents e ON e.id = p.ent_id WHERE p.id = 2').then((r) => ({ flags: r[0].FLAGS, msg: r[0].MSG }))).catch(() => null); }
      let gmsg = null;
      for (let i = 0; i < 20 && gmsg !== 'godmode ON'; i++) { await sleep(250); gmsg = await gp.evaluate(() => window.quake2.net?.guest?.row?.MSG ?? null).catch(() => null); }
      await typeOn(gp, 'god');   // (off again)
      assert((ggod?.flags & 16) !== 0 && ggod?.msg === 'godmode ON' && gmsg === 'godmode ON', `god at the guest's console runs at the host for the guest's client, the answer on the guest's line (${JSON.stringify({ ggod, gmsg })})`);
      // the host's Players select at deathmatch makes the shared game a deathmatch: a new one with both clients, no
      // monster, the guest's row saying so with the score board's rows; back at one, a coop game again
      await page.selectOption('#players', 'dm');
      const dmState = () => page.evaluate(() => ({ dm: window.quake2.session.deathmatch, coop: window.quake2.session.coop, clients: window.quake2.session.clients?.length, guests: window.quake2.net?.guests?.length })).catch(() => ({}));
      const dmGuest = () => gp.evaluate(() => { const r = window.quake2.net?.guest?.row; return { dm: r?.DEATHMATCH, scores: r?.SCORES?.length, client: r?.CLIENT }; }).catch(() => ({}));
      let dms = {}, dmg = {};
      for (let i = 0; i < 120 && !(dms.dm === true && dms.clients === 2 && dmg.dm === 1 && dmg.scores === 2); i++) { await sleep(250); dms = await dmState(); dmg = await dmGuest(); }
      const dmMonsters = await page.evaluate(() => window.quake2.sql('SELECT COUNT(*) n FROM ents WHERE mtype IS NOT NULL').then((r) => r[0].N)).catch(() => -1);
      assert(dms.dm === true && dms.coop === false && dms.clients === 2 && dms.guests === 1 && dmMonsters === 0,
        `the host's select at deathmatch starts a deathmatch with both clients and no monster (${JSON.stringify(dms)}, ${dmMonsters} monsters)`);
      assert(dmg.dm === 1 && dmg.scores === 2 && dmg.client === 2, `the guest's row says deathmatch and carries the score board's two rows (${JSON.stringify(dmg)})`);
      await page.selectOption('#players', '1');
      for (let i = 0; i < 120 && !(dms.dm === false && dms.coop === true && dms.clients === 2); i++) { await sleep(250); dms = await dmState(); }
      assert(dms.dm === false && dms.coop === true && dms.clients === 2 && dms.guests === 1, `the select back at one, the shared game is coop again with both clients (${JSON.stringify(dms)})`);
      for (let i = 0; i < 40 && (await gp.evaluate(() => window.quake2.net?.guest?.row?.DEATHMATCH).catch(() => 1)) !== 0; i++) await sleep(250);
      // a shared game runs on under the host's menu and its pause key (Quake 2 paused single player alone): the host's
      // frames and the guest's keep coming
      await page.evaluate(() => document.exitPointerLock?.()); await sleep(300);
      if ((await page.evaluate(() => window.quake2.menu.active).catch(() => false)) === false) await page.keyboard.press('Escape');
      await sleep(400);
      const guestFrames = () => gp.evaluate(() => window.quake2.net?.guest?.frames ?? 0).catch(() => 0);
      const sm = await page.evaluate(() => window.quake2.menu.current?.id ?? null).catch(() => null);
      const sh1 = await frames(page), sg1 = await guestFrames();
      await sleep(700);
      const sh2 = await frames(page), sg2 = await guestFrames();
      await page.keyboard.press('Escape'); await sleep(300);
      await page.keyboard.press('KeyP'); await sleep(300);
      const sp = await page.evaluate(() => window.quake2.paused).catch(() => true);
      const sh3 = await frames(page); await sleep(700); const sh4 = await frames(page);
      assert(sm === 'main' && sh2 > sh1 && sg2 > sg1 && sp === false && sh4 > sh3,
        `the host's menu and P do not stop the shared game: ${sh2 - sh1} host tics and ${sg2 - sg1} guest frames under the menu, ${sh4 - sh3} tics after P (paused: ${sp})`);
      // score at the host's console shows the shared game's score board (Cmd_Score_f: a game of more than one client), putaway puts it away
      await typeOn(page, 'score');
      const sc2 = await page.evaluate(() => window.quake2.screens).catch(() => ({}));
      await typeOn(page, 'putaway');
      const sc3 = await page.evaluate(() => window.quake2.screens).catch(() => ({}));
      assert(sc2.scores === true && sc3.scores === false && !sc3.help && !sc3.inventory, `score shows the shared game's score board and putaway puts it away (${JSON.stringify(sc2)} → ${JSON.stringify(sc3)})`);
      // status on the joined page lists the shared game's two clients from its row; serverinfo there says a joined page runs no server
      await typeOn(gp, 'status');
      const gStatus = await gp.evaluate(() => document.getElementById('status')?.textContent ?? '').catch(() => '');
      await typeOn(gp, 'serverinfo');
      const gSv = await gp.evaluate(() => document.getElementById('status')?.textContent ?? '').catch(() => '');
      assert(/^map: demo1 · 2 clients: 1 .+ · 2 .+ ms$/.test(gStatus) && /runs no server of its own/.test(gSv), `status on the joined page lists both clients ("${gStatus}"), serverinfo says it runs no server ("${gSv}")`);
      // playerlist on the joined page lists both clients from its score board rows (their times in the game, pings and scores); cmd god
      // at its console goes to the host as typed, which runs god for the guest's client
      await typeOn(gp, 'playerlist');
      const gpl = await gp.evaluate(() => document.getElementById('status')?.textContent ?? '').catch(() => '');
      const guestGod = async () => page.evaluate(async () => ((await window.quake2.sql('SELECT e.flags FROM player p JOIN ents e ON e.id = p.ent_id WHERE p.id = 2'))[0]?.FLAGS ?? 0) & 16).catch(() => -1);
      const gg0 = await guestGod();
      await typeOn(gp, 'cmd god');
      let gg1 = gg0;
      for (let i = 0; i < 20 && gg1 !== 16; i++) { await sleep(250); gg1 = await guestGod(); }
      await typeOn(gp, 'cmd god');
      let gg2 = gg1;
      for (let i = 0; i < 20 && gg2 !== 0; i++) { await sleep(250); gg2 = await guestGod(); }
      assert(/^\d\d:\d\d +\d+ +\d+ .+ · \d\d:\d\d +\d+ +\d+ .+$/.test(gpl) && gg0 === 0 && gg1 === 16 && gg2 === 0,
        `playerlist on the joined page lists both clients ("${gpl}"); cmd god at its console runs god for its client at the host and again puts it off (${gg0} → ${gg1} → ${gg2})`);
      // skins at the joined page lists both clients' skins from its score board rows (the host's userinfos)
      await typeOn(gp, 'skins');
      const gsk = await gp.evaluate(() => document.getElementById('status')?.textContent ?? '').catch(() => '');
      assert(/^1: .+\\male\/grunt · 2: .+\\male\/grunt$/.test(gsk), `skins at the joined page lists both clients' skins ("${gsk}")`);
      // download at the joined page: a map its pak has is not asked for; a map only the host has comes over the link (the host's pak
      // given a copy of demo2 under another name), kept beside the guest's pak; allow_download 0 at the host refuses
      await typeOn(gp, 'download maps/demo1.bsp'); const dlHas = await gp.evaluate(() => document.getElementById('status')?.textContent ?? '').catch(() => '');
      await page.evaluate(() => window.quake2.pak.addFile('maps/hostonly.bsp', window.quake2.pak.get('maps/demo2.bsp'))).catch(() => undefined);
      await typeOn(gp, 'download maps/hostonly.bsp');
      let dlGot = {};
      // (until the page says so: the map is in the pak before the store's writes and the status line are done)
      for (let i = 0; i < 480 && !(dlGot.has && /^Downloaded /.test(dlGot.line ?? '')); i++) { await sleep(250); dlGot = await gp.evaluate(() => ({ has: window.quake2.pak.has('maps/hostonly.bsp'), size: window.quake2.pak.has('maps/hostonly.bsp') ? window.quake2.pak.get('maps/hostonly.bsp').length : 0, line: document.getElementById('status')?.textContent })).catch(() => ({})); }
      const hostSize = await page.evaluate(() => window.quake2.pak.get('maps/demo2.bsp').length).catch(() => -1);
      await typeOn(page, 'allow_download 0');
      await page.evaluate(() => window.quake2.pak.addFile('maps/hostonly2.bsp', window.quake2.pak.get('maps/demo2.bsp'))).catch(() => undefined);
      await typeOn(gp, 'download maps/hostonly2.bsp');
      let dlNo = '';
      for (let i = 0; i < 40 && !/Couldn't download/.test(dlNo); i++) { await sleep(250); dlNo = await gp.evaluate(() => document.getElementById('status')?.textContent ?? '').catch(() => ''); }
      await typeOn(page, 'allow_download 1');
      // allow_download_maps 0 at the host: a map refused with its own reason while allow_download is on
      await typeOn(page, 'allow_download_maps 0');
      await typeOn(gp, 'download maps/hostonly2.bsp');
      let dlNoMaps = '';
      for (let i = 0; i < 40 && !/Couldn't download/.test(dlNoMaps); i++) { await sleep(250); dlNoMaps = await gp.evaluate(() => document.getElementById('status')?.textContent ?? '').catch(() => ''); }
      await typeOn(page, 'allow_download_maps 1');
      assert(/allow_download_maps 0/.test(dlNoMaps), `allow_download_maps 0 at the host refuses a map ("${dlNoMaps}")`);
      // a download resumed: the first 192 KB of a map kept from a broken download (dlpart:), the rest asked for from there and the file
      // whole, the part dropped once it is
      await page.evaluate(() => window.quake2.pak.addFile('maps/hostonly3.bsp', window.quake2.pak.get('maps/demo2.bsp'))).catch(() => undefined);
      await gp.evaluate(() => window.quake2.fileStore.put('dlpart:maps/hostonly3.bsp', { name: 'maps/hostonly3.bsp', bytes: window.quake2.pak.get('maps/demo2.bsp').slice(0, 192 * 1024) })).catch(() => undefined);
      await typeOn(gp, 'download maps/hostonly3.bsp');
      let dlRes = {};
      for (let i = 0; i < 480 && !(dlRes.has && !dlRes.part && /^Downloaded /.test(dlRes.line ?? '')); i++) { await sleep(250); dlRes = await gp.evaluate(async () => { const q = window.quake2, n = 'maps/hostonly3.bsp', a = q.pak.has(n) ? q.pak.get(n) : null, b = q.pak.get('maps/demo2.bsp');
        return { has: !!a, same: !!a && a.length === b.length && a.every((x, i) => x === b[i]), line: document.getElementById('status')?.textContent, part: !!(await q.fileStore.get('dlpart:' + n)) }; }).catch(() => ({})); }
      await gp.evaluate(() => window.quake2.fileStore.remove('dl:maps/hostonly3.bsp')).catch(() => undefined);
      assert(dlRes.has && dlRes.same && /, resumed at 192 KB\)$/.test(dlRes.line ?? '') && !dlRes.part,
        `a download broken off goes on from the bytes kept and arrives whole (${JSON.stringify(dlRes)})`);
      const dlKept = await gp.evaluate(async () => !!(await window.quake2.fileStore.get('dl:maps/hostonly.bsp'))).catch(() => false);
      await gp.evaluate(() => window.quake2.fileStore.remove('dl:maps/hostonly.bsp')).catch(() => undefined);
      assert(dlHas === 'File already exists.' && dlGot.has && dlGot.size === hostSize && /^Downloaded maps\/hostonly\.bsp/.test(dlGot.line ?? '') && dlKept && /allow_download 0/.test(dlNo),
        `download says a map the pak has exists ("${dlHas}"), brings one only the host has over the link (${dlGot.size} of ${hostSize} bytes, "${dlGot.line}"), keeps it (${dlKept}), and allow_download 0 at the host refuses ("${dlNo}")`);
      // the map's other files (CL_RequestNextDownload): two of demo1's textures and a sky image gone from the joined page's pak come
      // from the host when the map's files are walked, the textures drawn again; download asks for a texture at the console too
      const mfGone = ['textures/e1u1/+0cgrate1_1.wal', 'textures/e1u1/+1cgrate1_1.wal', 'env/unit1_rt.pcx'];
      const mfGot = await gp.evaluate(async (gone) => {
        const q = window.quake2; for (const f of gone) q.pak.files.delete(f);
        const got = await q.fetchMapFiles(); return { got, has: gone.map((f) => q.pak.has(f)), loading: q.loading };
      }, mfGone).catch((e) => ({ error: e.message }));
      await gp.evaluate(() => window.quake2.pak.files.delete('textures/e1u1/metal2_1.wal')).catch(() => undefined);
      await typeOn(gp, 'download textures/e1u1/metal2_1.wal');
      let mfCon = {};
      for (let i = 0; i < 40 && !mfCon.has; i++) { await sleep(250); mfCon = await gp.evaluate(() => ({ has: window.quake2.pak.has('textures/e1u1/metal2_1.wal'), line: document.getElementById('status')?.textContent })).catch(() => ({})); }
      await gp.evaluate(async (gone) => { for (const f of gone) await window.quake2.fileStore.remove(`dl:${f}`); }, [...mfGone, 'textures/e1u1/metal2_1.wal']).catch(() => undefined);
      assert(mfGot.got?.slice().sort().join() === mfGone.slice().sort().join() && mfGot.has?.every(Boolean) && mfGot.loading?.percent === 100 && mfGone.includes(mfGot.loading?.name) && mfCon.has && /^Downloaded textures\/e1u1\/metal2_1\.wal/.test(mfCon.line ?? ''),
        `the map's textures and sky images the joined page lacks come from the host, the loading plaque's bar drawn for each (${JSON.stringify(mfGot)}), and download fetches a texture ("${mfCon.line}")`);
      // the console's download bar (Con_DrawConsole's): the console down at the joined page while a texture comes, the bar its last line,
      // gone from it once the download is done
      await gp.evaluate(() => document.activeElement?.blur?.()).catch(() => undefined);
      if (await gp.evaluate(() => !!document.pointerLockElement).catch(() => false)) { await gp.evaluate(() => document.exitPointerLock?.()); await sleep(400); }
      await gp.locator('#screen').click(); await sleep(200);
      await gp.keyboard.press('Backquote'); await sleep(200);
      const cbar = await gp.evaluate(async () => {
        const q = window.quake2; q.pak.files.delete('textures/e1u1/+0cgrate3_1.wal');
        const open = !document.getElementById('cmdline').hidden;
        await q.fetchMapFiles();
        const after = document.getElementById('conlog').textContent;
        await q.fileStore.remove('dl:textures/e1u1/+0cgrate3_1.wal');
        return { open, bar: q.conBar, after };
      }).catch((e) => ({ error: e.message }));
      await gp.keyboard.press('Escape');
      assert(cbar.open && /^\+0cgrate3_1.*: \[=*O?=*\] 100%$/.test(cbar.bar ?? '') && !/\] \d+%$/.test(cbar.after ?? ''),
        `the console shows the download's bar on its last line while a file comes ("${cbar.bar}") and drops it after (${JSON.stringify(cbar)})`);
      // rcon at the joined page: nothing without rcon_password; with the host's, the line runs at the host's console and its prints come back
      // (status's lines on the guest's scrollback, its sum on the line, "Rcon from client 2" on the host's scrollback); with another, "Bad
      // rcon_password." on the guest's line and "Bad rcon from client 2" at the host
      await typeOn(gp, 'rcon status');
      const rcNo = await gp.evaluate(() => document.getElementById('status')?.textContent ?? '').catch(() => '');
      await typeOn(gp, 'rcon_password secret'); await typeOn(page, 'rcon_password secret');
      await typeOn(gp, 'rcon status');
      let rcOk = {};
      for (let i = 0; i < 40 && !/^map: demo1/.test(rcOk.line ?? ''); i++) { await sleep(250); rcOk = await gp.evaluate(() => ({ line: document.getElementById('status')?.textContent, log: window.quake2.notify.log(6) })).catch(() => ({})); }
      const rcHost = await page.evaluate(() => window.quake2.notify.log(8)).catch(() => []);
      await typeOn(page, 'rcon_password other');
      await typeOn(gp, 'rcon status');
      let rcBad = '';
      for (let i = 0; i < 40 && rcBad !== 'Bad rcon_password.'; i++) { await sleep(250); rcBad = await gp.evaluate(() => document.getElementById('status')?.textContent ?? '').catch(() => ''); }
      const rcHostBad = await page.evaluate(() => window.quake2.notify.log(8)).catch(() => []);
      await typeOn(gp, 'rcon_password ""'); await typeOn(page, 'rcon_password ""');
      // showpackets at the joined page prints each message sent and received ("recv  6504 : f", "send    60 : cmd"); showdrop at the host says each frame
      // held to the guest's rate at 25000 ("client 2: Held frame at N"), at the guest the frames missed before one ("Dropped N frames at T")
      await typeOn(gp, 'showpackets 1'); await sleep(600);
      const spk = await gp.evaluate(() => window.quake2.notify.log(24)).catch(() => []);
      await typeOn(gp, 'showpackets 0');
      await typeOn(page, 'showdrop 1'); await typeOn(gp, 'showdrop 1'); await typeOn(gp, 'rate 2000');
      let sdh = [], sdg = [];
      for (let i = 0; i < 40 && !(sdh.some((l) => /^client 2: Held frame at \d+$/.test(l)) && sdg.some((l) => /^Dropped \d+ frames at \d+$/.test(l))); i++) {
        await sleep(250); sdh = await page.evaluate(() => window.quake2.notify.log(24)).catch(() => []); sdg = await gp.evaluate(() => window.quake2.notify.log(24)).catch(() => []);
      }
      await typeOn(gp, 'rate 500000'); await typeOn(page, 'showdrop 0'); await typeOn(gp, 'showdrop 0');
      assert(spk.some((l) => /^recv +\d+ : f$/.test(l)) && spk.some((l) => /^send +\d+ : cmd$/.test(l)) && sdh.some((l) => /^client 2: Held frame at \d+$/.test(l)) && sdg.some((l) => /^Dropped \d+ frames at \d+$/.test(l)),
        `showpackets at the joined page prints the frames received and the commands sent (${JSON.stringify(spk.filter((l) => /^(send|recv) /.test(l)).slice(-3))}); showdrop says the frames held at the host (${JSON.stringify(sdh.filter((l) => /Held/.test(l)).slice(-1))}) and missed at the guest (${JSON.stringify(sdg.filter((l) => /Dropped/.test(l)).slice(-1))})`);
      assert(rcNo === "You must set 'rcon_password' before issuing an rcon command" && /^map: demo1 · 2 clients/.test(rcOk.line ?? '') && rcOk.log?.includes('num score ping name') && rcHost.includes('Rcon from client 2: status')
        && rcBad === 'Bad rcon_password.' && rcHostBad.includes('Bad rcon from client 2: status'),
        `rcon at the joined page asks for rcon_password first ("${rcNo}"), runs status at the host with it ("${rcOk.line}", the lines on its scrollback, the host's saying ${JSON.stringify(rcHost.filter((l) => /rcon/i.test(l)))}) and is refused with another ("${rcBad}", ${JSON.stringify(rcHostBad.filter((l) => /rcon/i.test(l)))})`);
      const roomAfter = /^[A-Z2-9]{4}$/.test(offer) ? (await fetch(`http://localhost:${RELAY_PORT}/rooms/${offer}`)).status : 0;
      assert(roomAfter === 404, `the room at the relay is dropped once they are connected (${roomAfter})`);
      // sv addip at the host lists a guest's name for the connect's filter, sv listip shows it, sv removeip takes it off
      await typeOn(page, 'sv addip Rimmer'); await typeOn(page, 'sv listip');
      const ipl = await page.evaluate(() => ({ line: document.getElementById('status')?.textContent, list: window.quake2.settings.banList.slice() })).catch(() => ({}));
      await typeOn(page, 'sv removeip rimmer');
      const ipl0 = await page.evaluate(() => window.quake2.settings.banList.length).catch(() => -1);
      assert(ipl.line === 'Filter list: rimmer' && ipl.list?.join() === 'rimmer' && ipl0 === 0, `sv addip lists a name and listip shows it ("${ipl.line}"), removeip takes it off (${ipl0})`);
      // pingservers at the host: an address book entry at the test's relay with no room under it says no game
      const bookWas = await page.evaluate(() => window.quake2.settings.addressBook.slice()).catch(() => []);
      await page.evaluate((port) => { window.quake2.settings.addressBook = [`http://localhost:${port} ZZZZ`]; }, RELAY_PORT).catch(() => undefined);
      await typeOn(page, 'pingservers');
      let pings = {};
      for (let i = 0; i < 20 && !/entr(y|ies) pinged/.test(pings.line ?? ''); i++) { await sleep(250); pings = await page.evaluate(() => ({ line: document.getElementById('status')?.textContent, log: window.quake2.notify.log(4) })).catch(() => ({})); }
      await page.evaluate((b) => { window.quake2.settings.addressBook = b; }, bookWas).catch(() => undefined);
      assert(pings.line === '1 entry pinged: 0 with a host waiting' && pings.log?.some((l) => /ZZZZ: no game \(\d+ ms\)$/.test(l)), `pingservers asks the relay for the address book's room ("${pings.line}", ${JSON.stringify(pings.log?.slice(-1))})`);
      await typeOn(page, 'rtc_signal none');
      const relayOff = await page.evaluate(() => ({ setting: window.quake2.settings.rtcSignal, status: document.getElementById('status')?.textContent })).catch(() => ({}));
      assert(relayOff.setting === '' && /the offer and the answer as texts/.test(relayOff.status ?? ''), `rtc_signal none at the host's console clears it (${JSON.stringify(relayOff)})`);
      // the guest's keys move its player at the host
      const p2 = () => page.evaluate(() => { const c = window.quake2.session.clients[1]; return [c.PX, c.PY]; }).catch(() => [0, 0]);
      const [x0, y0] = await p2();
      await gp.locator('#screen').click();   // (the page scrolled to the texts: the canvas, wherever it is)
      await gp.keyboard.down('w');
      // the guest predicts its own move (src/pmove.js): while walking, its predicted origin runs ahead of the row the
      // host last sent, by at most a few tics' worth
      let ahead = 0, samples = 0, farthest = 0, boxed = 0;
      for (let i = 0; i < 12; i++) {
        await sleep(100);
        const s = await gp.evaluate(() => { const p = window.quake2?.prediction, r = window.quake2?.net?.guest?.row; return p && r && p.x != null ? { d: Math.hypot(p.x - r.PX, p.y - r.PY), pending: p.pending, seq: p.seq, boxes: p.boxes } : null; }).catch(() => null);
        if (!s) continue;
        samples++;
        if (s.d > 0.5) ahead++;
        farthest = Math.max(farthest, s.d);
        boxed = Math.max(boxed, s.boxes ?? 0);
      }
      await gp.keyboard.up('w');
      await sleep(300);
      const [x1, y1] = await p2();
      const moved = Math.hypot(x1 - x0, y1 - y0);
      assert(moved > 50, `the guest's W walks its player at the host (${moved.toFixed(0)} units)`);
      assert(samples > 5 && ahead > 0 && farthest < 120, `the guest's own move is predicted ahead of the host's frames (${ahead} of ${samples} samples ahead, at most ${farthest.toFixed(1)} units)`);
      assert(boxed > 0, `the prediction clips against the box entities the frames carry (${boxed} about the guest)`);
      // cl_showmiss counts the misses (none expected over a loopback: the pmove is the SQL's), cl_predict 0 stops the prediction (no
      // state ahead of the frames, the keys still moving the player at the host), cl_predict 1 starts it again
      await typeOn(gp, 'cl_showmiss 1'); await typeOn(gp, 'cl_predict 0');
      // (the lock: refused when asked right after the console let the pointer go, so the click is tried until the canvas holds it)
      const glocked = () => gp.evaluate(() => document.pointerLockElement === document.getElementById('screen')).catch(() => false);
      for (let i = 0; i < 10 && !(await glocked()); i++) { await gp.locator('#screen').click(); await sleep(500); }
      await gp.keyboard.down('w');
      // (the guest may be dead by now, so its command at the host is the measure, not a distance: the usercmd row's forward)
      let fwdSeen = 0;
      for (let i = 0; i < 16 && fwdSeen !== 1; i++) { await sleep(100); fwdSeen = await page.evaluate(() => window.quake2.sql('SELECT fwd FROM usercmd WHERE client = 2').then((r) => r[0]?.FWD ?? 0)).catch(() => 0); }
      const noPred = await gp.evaluate(() => ({ ...window.quake2.prediction, showmiss: window.quake2.settings.clShowmiss, predict: window.quake2.settings.clPredict })).catch(() => ({}));
      await gp.keyboard.up('w'); await sleep(300);
      await typeOn(gp, 'cl_predict 1'); await typeOn(gp, 'cl_showmiss 0');
      assert(noPred.predict === false && noPred.showmiss === true && noPred.pending === 0 && noPred.x === null && Number.isInteger(noPred.misses) && fwdSeen === 1,
        `cl_predict 0 stops the prediction (${JSON.stringify(noPred)}) while the guest's W still reaches the host as its command (forward ${fwdSeen}); cl_showmiss counts the misses`);
      // a recording on the joined page: record at its console writes the frames the host sends it (the stats line counts
      // them), stop downloads it as a demo, parsed here: its frames, the host's map and the level's name, and it is kept
      // under its name (the brush models in it are those the frames showed, which hang on where the guest walked: counted
      // here, held to in test:record)
      await typeOn(gp, 'record grun');
      let grec = null;
      for (let i = 0; i < 40 && !(grec?.frames > 3); i++) { await sleep(250); grec = await gp.evaluate(() => window.quake2?.recorder).catch(() => null); }
      const gstatsRec = await gstats();
      const [gdl] = await Promise.all([gp.waitForEvent('download', { timeout: 20000 }).catch(() => null), typeOn(gp, 'stop')]);
      const gdm2 = gdl ? fs.readFileSync(await gdl.path()) : null;
      let gparsed = null;
      try { gparsed = gdm2 ? parseDemo(new Uint8Array(gdm2)) : null; } catch (e) { errors.push(`the guest's recording does not parse: ${e.message}`); }
      const gbrushes = gparsed ? new Set(gparsed.frames.flatMap((f) => [...f.ents.values()]).map((s) => gparsed.models[s.modelindex]).filter((n) => n && n[0] === '*')).size : 0;
      const gkept = await gp.evaluate(() => ({ list: window.quake2.recordings(), rec: window.quake2.recorder })).catch(() => ({}));
      assert(grec?.name === 'grun' && grec.frames > 3 && /recording grun: \d+ frames/.test(gstatsRec) && gdl?.suggestedFilename() === 'grun.dm2' && gparsed && gparsed.frames.length >= grec.frames && gparsed.map === 'maps/demo1.bsp' && gparsed.levelname && gkept.list?.includes('grun') && gkept.rec === null,
        `record on the joined page writes the host's frames as a demo: ${grec?.frames} frames so far on the stats line, stop downloads grun.dm2 (${gparsed?.frames.length} frames over ${gparsed?.map} "${gparsed?.levelname}", ${gbrushes} brush models named) and keeps it (${JSON.stringify(gkept.list)})`);
      // the guest ticks spectate: the host puts its client back in as a watcher (no body, noclip); unticked, a player again
      await gp.evaluate(() => document.exitPointerLock?.());
      await sleep(300);
      await gp.check('#net-spectate');
      const c2 = () => page.evaluate(() => window.quake2.sql('SELECT e.solid, e.movetype, e.takedamage, p.spectator FROM player p JOIN ents e ON e.id = p.ent_id WHERE p.id = 2').then((r) => r[0])).catch(() => null);
      let watcher = null;
      for (let i = 0; i < 40 && !watcher; i++) { await sleep(250); const r = await c2(); if (r && r.SPECTATOR === 1 && r.SOLID === 0) watcher = r; }
      assert(watcher && watcher.MOVETYPE === 2 && watcher.TAKEDAMAGE === 0, `spectate ticked on the guest's page makes its client a watcher at the host (${JSON.stringify(watcher)})`);
      // the chase cam: the watcher's attack key (Ctrl) puts its eye behind the host's player, jump lets go (g_chase.c)
      const chaseState = () => page.evaluate(() => window.quake2.sql('SELECT p.chase, e.x, e.y, (SELECT h.x FROM player q JOIN ents h ON h.id = q.ent_id WHERE q.id = 1) hx, (SELECT h.y FROM player q JOIN ents h ON h.id = q.ent_id WHERE q.id = 1) hy FROM player p JOIN ents e ON e.id = p.ent_id WHERE p.id = 2').then((r) => ({ chase: r[0].CHASE, d: Math.hypot(r[0].X - r[0].HX, r[0].Y - r[0].HY) }))).catch(() => null);
      await gp.locator('#screen').click(); await sleep(200);   // (the keys go to the view, not the spectate box ticked above)
      await gp.keyboard.down('ControlLeft'); await sleep(200); await gp.keyboard.up('ControlLeft');   // (held a few frames: the guest sends a command a frame)
      let ch = null;
      for (let i = 0; i < 40 && ch?.chase !== 1; i++) { await sleep(250); ch = await chaseState(); }
      const chasing = ch;
      await gp.keyboard.down('Space'); await sleep(200); await gp.keyboard.up('Space');
      for (let i = 0; i < 40 && ch?.chase !== 0; i++) { await sleep(250); ch = await chaseState(); }
      assert(chasing?.chase === 1 && chasing.d < 40 && ch?.chase === 0, `the watcher's attack key chases the host's player (${chasing?.d.toFixed(0)} units off) and jump lets go (${JSON.stringify({ chasing, after: ch })})`);
      await gp.evaluate(() => document.exitPointerLock?.()); await sleep(300);   // (the click on the view took the pointer: the box needs it back)
      await gp.uncheck('#net-spectate');
      let player2 = null;
      for (let i = 0; i < 40 && !player2; i++) { await sleep(250); const r = await c2(); if (r && r.SPECTATOR === 0 && r.SOLID === 3) player2 = r; }
      assert(player2 && player2.MOVETYPE === 3 && player2.TAKEDAMAGE === 2, `unticked, a player again (${JSON.stringify(player2)})`);
      // maxspectators 0 at the host: the guest ticking spectate is kept a player and told the limit is full (spectator_respawn's)
      await typeOn(page, 'maxspectators 0');
      await gp.evaluate(() => document.exitPointerLock?.()); await sleep(300);
      await gp.check('#net-spectate');
      let msFull = {};
      for (let i = 0; i < 40 && !/Server spectator limit is full\./.test(msFull.line ?? ''); i++) { await sleep(250); msFull = await gp.evaluate(() => ({ line: document.getElementById('status')?.textContent, log: window.quake2.notify.log(4) })).catch(() => ({})); }
      await sleep(500);
      const msRow = await c2();
      await gp.uncheck('#net-spectate'); await typeOn(page, 'maxspectators 4');
      assert(/Server spectator limit is full\./.test(msFull.line ?? '') && msRow?.SPECTATOR === 0 && msRow?.SOLID === 3,
        `maxspectators 0 keeps a guest that ticks spectate a player and tells it ("${msFull.line}", ${JSON.stringify(msRow)})`);
      // the stand-in on the joined page: the host's player put before the guest's eye is on the player model's row without a mesh,
      // which the guest's painter draws as the soldier (res.standIns holds the row), in the first client's uniform (skin 0); the
      // guest's own client has skin 1 at the host
      await page.evaluate(async () => {
        const { db } = window.quake2;
        const [a, b] = (await db.query('SELECT p.id, e.id AS eid, e.x, e.y, e.z, e.yaw FROM player p JOIN ents e ON e.id = p.ent_id ORDER BY p.id')).rows;
        const yr = (b.YAW * Math.PI) / 180;
        await db.exec(`UPDATE ents SET x = ${b.X + Math.cos(yr) * 90}, y = ${b.Y + Math.sin(yr) * 90}, z = ${b.Z}, yaw = ${b.YAW + 180} WHERE id = ${a.EID}; EXECUTE PROCEDURE link_ent(${a.EID})`);
      }).catch(() => undefined);
      let si = {};
      for (let i = 0; i < 40 && !(si.n >= 1); i++) {
        await sleep(250);
        si = await gp.evaluate(() => { const r = window.quake2.res, f = window.quake2.net.guest.frame; const on = (f?.ents ?? []).filter((e) => r?.standIns?.has(e[1])); return { n: on.length, skins: on.map((e) => e[3]) }; }).catch(() => ({}));
      }
      const hostSkins = await page.evaluate(async () => (await window.quake2.db.query('SELECT e.skin FROM player p JOIN ents e ON e.id = p.ent_id ORDER BY p.id')).rows.map((r) => r.SKIN).join()).catch(() => '');
      assert(si.n >= 1 && si.skins?.includes(0) && hostSkins === '0,1', `the joined page draws the host's player as the soldier stand-in in the first client's uniform (${JSON.stringify(si)}; the clients' skins ${hostSkins})`);
      // a third page joins the game running: Host makes another offer while hosting, the third answers it, and the
      // host's game gets a third client (ClientBegin) that the third page drives, each guest sent its own frames
      const tctx = await browser.newContext({ viewport: { width: 960, height: 720 } });
      const tp = await tctx.newPage();
      tp.on('console', (m) => { if (m.type() === 'error') errors.push('third: ' + m.text()); });
      tp.on('pageerror', (e) => errors.push(`third pageerror: ${e.message}`));
      await tp.goto(base, { waitUntil: 'load' });
      const t3 = Date.now();
      let tready = false;
      while (Date.now() - t3 < 300_000) { const s = await tp.evaluate(() => document.getElementById('stats')?.textContent ?? '').catch(() => ''); if (/q2_tic \d+ ms/.test(s) && !/^0\.0 fps/.test(s)) { tready = true; break; } await sleep(1000); }
      assert(tready, 'a third page loads, to join from');
      if (tready) {
        await page.evaluate(() => document.exitPointerLock?.());
        await page.click('#net-host');
        let offer2 = '';
        // (the box held the first guest's answer until the new offer is made)
        for (let i = 0; i < 80 && !(offer2.startsWith('q2net1:') && offer2 !== offer && offer2 !== answer); i++) { await sleep(250); offer2 = await text(page); }
        assert(offer2.startsWith('q2net1:') && offer2 !== offer && offer2 !== answer, 'Host, while hosting, makes another offer for the next player');
        const mid = await hstate();
        assert(mid.role === 'host' && mid.guests?.length === 1 && mid.clients === 2, `and the game with the first guest goes on meanwhile (${JSON.stringify(mid)})`);
        await tp.click('#net-join');
        await tp.fill('#net-text', offer2);
        await tp.click('#net-go');
        let answer2 = '';
        for (let i = 0; i < 80 && !(answer2.startsWith('q2net1:') && answer2 !== offer2); i++) { await sleep(250); answer2 = await text(tp); }
        assert(answer2.startsWith('q2net1:'), 'the third page answers it');
        await page.fill('#net-text', answer2);
        await page.click('#net-go');
        const tstate = () => tp.evaluate(() => ({ role: window.quake2?.net?.role, frames: window.quake2?.net?.guest?.frames ?? 0, map: window.quake2?.net?.guest?.map?.name, client: window.quake2?.net?.guest?.row?.CLIENT })).catch(() => ({}));
        let h3 = {}, ts = {};
        for (let i = 0; i < 240 && !(h3.clients === 3 && ts.frames > 20); i++) { await sleep(250); h3 = await hstate(); ts = await tstate(); }
        assert(h3.role === 'host' && h3.guests?.length === 2 && h3.guests[1] === 3 && h3.clients === 3 && h3.coop && h3.views === 1,
          `the host's game has a third client, the second guest's, put in as it ran (${JSON.stringify(h3)})`);
        assert(ts.role === 'guest' && ts.map === 'demo1' && ts.frames > 20 && ts.client === 3, `the third page has the map as it is and its own frames, its row the third client's (${JSON.stringify(ts)})`);
        const g2f = await gp.evaluate(() => window.quake2?.net?.guest?.frames ?? 0).catch(() => 0);
        await sleep(700);
        const g2f2 = await gp.evaluate(() => window.quake2?.net?.guest?.frames ?? 0).catch(() => 0);
        assert(g2f2 > g2f, `the first guest's frames keep coming (${g2f2 - g2f} in 0.7 s)`);
        assert(/hosting: \d+ frames sent to 2 guests/.test(await stats()), 'the host\'s stats line counts both guests');
        // players at the host's console lists the three clients and what drives each (SV_Status_f)
        await typeOn(page, 'players');
        const plist = await page.evaluate(() => document.getElementById('status')?.textContent ?? '').catch(() => '');
        assert(/^1 player 1 \(this page\) · 2 player 2 \(guest: \d+ frames sent(, \d+ dropped)?(, \d+ held)?(, ping \d+ ms)?\) · 3 player 3 \(guest: \d+ frames sent(, \d+ dropped)?(, \d+ held)?(, ping \d+ ms)?\)$/.test(plist), `players lists the host's page and the two guests with their frames, the frames held to the first's rate earlier, and pings (${plist})`);
        // kick 3 at the host's console drops the third page (SV_Kick_f): its client stands, the first guest plays on, the
        // third page says why and offers a game of its own, every message line says who was kicked
        await typeOn(page, 'kick 3');
        let h4 = await hstate();
        for (let i = 0; i < 40 && h4.guests?.length !== 1; i++) { await sleep(250); h4 = await hstate(); }
        let tk = {}, kickMsg = [], kickSeen = false;   // (the message line holds the print three seconds: read while waiting)
        for (let i = 0; i < 40 && !(tk.role === undefined && /kicked/.test(tk.status ?? '') && kickSeen); i++) {
          await sleep(250);
          tk = await tp.evaluate(() => ({ role: window.quake2?.net?.role, status: document.getElementById('status')?.textContent, state: document.getElementById('net-state')?.textContent, running: window.quake2?.running })).catch(() => ({}));
          if (!kickSeen) { kickMsg = await page.evaluate(() => window.quake2.sql('SELECT msg FROM player ORDER BY id').then((r) => r.map((x) => x.MSG))).catch(() => []); kickSeen = kickMsg.length === 3 && kickMsg.every((m) => m === 'player 3 was kicked'); }
        }
        assert(h4.role === 'host' && h4.guests?.length === 1 && h4.guests[0] === 2 && h4.clients === 3, `kick 3 at the host's console drops the third page: the host keeps the first guest, its game its three clients (${JSON.stringify(h4)})`);
        assert(tk.role === undefined && tk.status === 'You were kicked from the game. Press a key or click the view for a game of your own.' && tk.state === 'kicked' && tk.running === false && kickSeen,
          `the third page says it was kicked and stands for a key, and every client's message line says who (${JSON.stringify({ tk, kickMsg })})`);
        // with a password at the host, the kicked third page's join again is refused (SV_DirectConnect: kicked with the reason before it is
        // in, its client standing as it stood), the host keeping its first guest; the password cleared after
        await tp.keyboard.press('Space');
        for (let i = 0; i < 120 && (await tp.evaluate(() => !!window.quake2?.net || document.getElementById('net-state')?.textContent === 'kicked').catch(() => true)); i++) await sleep(250);
        await page.evaluate(() => document.exitPointerLock?.());
        await typeOn(page, 'password secret');
        const boxBefore = await text(page);   // (the box holds the last answer pasted until the new offer is made)
        await page.click('#net-host');
        let offerP = '';
        for (let i = 0; i < 80 && !(offerP.startsWith('q2net1:') && offerP !== boxBefore && offerP !== offer && offerP !== answer); i++) { await sleep(250); offerP = await text(page); }
        await tp.click('#net-join'); await tp.fill('#net-text', offerP); await tp.click('#net-go');
        let answerP = '';
        for (let i = 0; i < 80 && !(answerP.startsWith('q2net1:') && answerP !== offerP); i++) { await sleep(250); answerP = await text(tp); }
        await page.fill('#net-text', answerP); await page.click('#net-go');
        let refused = {};
        for (let i = 0; i < 120 && refused.state !== 'kicked'; i++) { await sleep(250); refused = await tp.evaluate(() => ({ status: document.getElementById('status')?.textContent, state: document.getElementById('net-state')?.textContent, role: window.quake2?.net?.role })).catch(() => ({})); }
        const hP = await hstate();
        assert(refused.state === 'kicked' && refused.status === 'Password required or incorrect. Press a key or click the view for a game of your own.' && refused.role === undefined && hP.role === 'host' && hP.guests?.length === 1 && hP.clients === 3,
          `a page without the host's password is refused with the reason (${JSON.stringify(refused)}), the host keeping its first guest (${JSON.stringify(hP)})`);
        await typeOn(page, 'password ""');
      }
      await tctx.close();
      // the guest leaves (disconnect at its console, the Leave button's word): the host plays on, its other players standing;
      // the guest's page starts a game of its own
      await typeOn(gp, 'disconnect');
      let left = await hstate();
      for (let i = 0; i < 40 && left.role !== undefined; i++) { await sleep(250); left = await hstate(); }
      assert(left.role === undefined && left.clients === (tready ? 3 : 2), `disconnect at the guest's console leaves, and the host's game goes on with its other players (${JSON.stringify(left)})`);
      // (zombietime: the client the guest left is noted, a zombie for two seconds before another guest may be given it)
      const zLeft = await page.evaluate(() => [...window.quake2.zombies.keys()]).catch(() => []);
      const h1 = await frames(page); await sleep(700); const h2 = await frames(page);
      assert(h2 > h1, `the host's frames keep coming (${h2 - h1} in 0.7 s)`);
      let own = false;
      for (let i = 0; i < 80 && !own; i++) { const g1 = await frames(gp); await sleep(500); own = (await frames(gp)) > g1; }
      assert(own, 'and the guest\'s page plays a game of its own again');
      // reconnect: the host Hosts again through the relay (its offer under the code it had, so the guest finds it), and
      // reconnect at the guest's console joins the game again with the code it joined with the first time (the guest's
      // page is on the attract loop, where a key brings the menu: a game of its own first, for its console)
      await gp.selectOption('#map', 'demo1');
      for (let i = 0; i < 240 && !(await gp.evaluate(() => window.quake2?.running && !window.quake2?.demo).catch(() => false)); i++) await sleep(250);
      await typeOn(page, `rtc_signal http://localhost:${RELAY_PORT}`); await typeOn(gp, `rtc_signal http://localhost:${RELAY_PORT}`);
      await page.evaluate(() => document.exitPointerLock?.()); await sleep(300);
      if (await page.evaluate(() => window.quake2?.menu?.active).catch(() => false)) { await page.keyboard.press('Escape'); await sleep(200); }
      await typeOn(page, 'hostname Hal');   // (the hostname cvar: the map message names the host, the guest's stats line shows it)
      await page.click('#net-host');
      let again = '';
      for (let i = 0; i < 80 && !/^[A-Z2-9]{4}$/.test(again); i++) { await sleep(250); again = await text(page); }
      const lastJoined = await gp.evaluate(() => window.quake2?.net ? 'in a game' : null).catch(() => null);
      await typeOn(gp, 'reconnect');
      let hr = {}, gr = {};
      for (let i = 0; i < 240 && !(hr.guests?.length === 1 && gr.role === 'guest' && gr.frames > 20); i++) { await sleep(250); hr = await hstate(); gr = await gstate(); }
      const rejoinedStats = await gstats();
      const zClient = await page.evaluate(() => window.quake2.net?.guests?.map((g) => g.client) ?? []).catch(() => []);
      assert(zLeft.includes(2) && zClient.join() === '2', `the client the guest left is a zombie for zombietime (${JSON.stringify(zLeft)}), and given to it again past the time (${JSON.stringify(zClient)})`);
      // public 1 at the host (Master_Heartbeat): its game listed at the relay under its code with its serverinfo; heartbeat sends it
      // at once; public 0 takes it off (Master_Shutdown)
      const listing = async () => (await (await fetch(`http://localhost:${RELAY_PORT}/servers`)).json()).servers ?? [];
      await typeOn(page, 'public 1');
      let pub = [];
      for (let i = 0; i < 40 && !pub.some((x) => x.code === offer); i++) { await sleep(250); pub = await listing().catch(() => []); }
      // the public games in the joined page's join server menu: opened, it asks the relay, and the host's game is listed by its name and map
      pingedRooms.add(`/rooms/${offer}`);
      await gp.evaluate(() => window.quake2.menu.joinServer()).catch(() => undefined);
      let pg = [];
      for (let i = 0; i < 40 && !pg.some((x) => x.code === offer); i++) { await sleep(250); pg = await gp.evaluate(() => window.quake2.publicGames).catch(() => []); }
      await gp.evaluate(() => window.quake2.menu.off()).catch(() => undefined);
      const pgMine = pg.find((x) => x.code === offer);
      assert(pgMine?.hostname === 'Hal' && pgMine.mapname === 'demo1' && pgMine.relay === `http://localhost:${RELAY_PORT}` && ['waiting', 'taken', 'none'].includes(pgMine.state),
        `the joined page's join server menu lists the host's public game (${JSON.stringify(pgMine)})`);
      await typeOn(page, 'heartbeat');
      const beatStatus = await page.evaluate(() => document.getElementById('status')?.textContent ?? '').catch(() => '');
      // setmaster (SV_SetMaster_f): the test's relay named as the master, the listing there carries the offers' relay
      await typeOn(page, `setmaster http://localhost:${RELAY_PORT}/`);
      const smLine = await page.evaluate(() => document.getElementById('status')?.textContent ?? '').catch(() => '');
      let smList = [];
      for (let i = 0; i < 20 && !smList.some((x) => x.code === offer && x.info.relay); i++) { await sleep(250); smList = await listing().catch(() => []); }
      const smMine = smList.find((x) => x.code === offer);
      assert(smLine === `Master server at http://localhost:${RELAY_PORT}` && smMine?.info.relay === `http://localhost:${RELAY_PORT}`,
        `setmaster names the relay the listing goes to ("${smLine}"), the listing naming the offers' relay (${JSON.stringify(smMine)})`);
      await typeOn(page, 'public 0');
      let unpub = pub;
      for (let i = 0; i < 40 && unpub.some((x) => x.code === offer); i++) { await sleep(250); unpub = await listing().catch(() => unpub); }
      const mine = pub.find((x) => x.code === offer);
      assert(mine?.info.hostname === 'Hal' && mine.info.mapname === 'demo1' && mine.info.clients === 2 && mine.info.maxclients === 4 && beatStatus === 'Heartbeat sent to the relay' && !unpub.some((x) => x.code === offer),
        `public 1 lists the hosted game at the relay (${JSON.stringify(mine)}), heartbeat sends it ("${beatStatus}"), public 0 takes it off (${unpub.length} listed)`);
      assert(again === offer && lastJoined === null && hr.role === 'host' && hr.guests?.length === 1 && gr.role === 'guest' && gr.frames > 20 && gr.map === 'demo1' && /joined Hal: \d+ frames/.test(rejoinedStats),
        `Host again publishes under the code the host had (${again}), and reconnect at the guest's console joins the game again (${JSON.stringify({ hr, gr })}), its stats line naming the host (${rejoinedStats})`);
      // cl_timeout: the guest hearing nothing from the host that long leaves (CL_CheckTimeout: "Server connection timed out."); its page stands
      // for a key as a kicked one does (the host's frames are dropped at the guest's link here, the host left as it was)
      await typeOn(gp, 'cl_timeout 2');
      await gp.evaluate(() => { window.quake2.net.guest.link.onMessage = () => {}; });
      let tout = {};
      for (let i = 0; i < 60 && tout.state !== 'kicked'; i++) { await sleep(250); tout = await gp.evaluate(() => ({ status: document.getElementById('status')?.textContent, state: document.getElementById('net-state')?.textContent, role: window.quake2?.net?.role })).catch(() => ({})); }
      assert(tout.state === 'kicked' && tout.status === 'Server connection timed out. Press a key or click the view for a game of your own.' && tout.role === undefined,
        `cl_timeout 2: the guest hearing nothing leaves with the reason (${JSON.stringify(tout)})`);
      await gp.keyboard.press('Space');
      for (let i = 0; i < 120 && (await gp.evaluate(() => document.getElementById('net-state')?.textContent === 'kicked').catch(() => true)); i++) await sleep(250);
      await typeOn(gp, 'cl_timeout 120');
      await typeOn(gp, 'disconnect');
      for (let i = 0; i < 40 && (await hstate()).role !== undefined; i++) await sleep(250);
      for (const p of [page, gp]) await p.evaluate(() => { window.quake2.settings.rtcSignal = ''; }).catch(() => undefined);   // (the guest is back on the attract loop: no console there)
      await page.selectOption('#players', '1');
      await sleep(500);
    }
    await gctx.close();
  }

  // a touch screen: the on-screen buttons show, and taps on them and on the view's halves reach the game
  if (ready && section('touch')) {
    const touchCtx = await browser.newContext({ hasTouch: true, viewport: { width: 800, height: 600 } });
    const tp = await touchCtx.newPage();
    tp.on('console', (m) => { if (m.type() === 'error') errors.push('touch: ' + m.text()); });
    tp.on('pageerror', (e) => errors.push(`touch pageerror: ${e.message}`));
    tp.on('response', (r) => { if (r.status() === 404) missing.push(new URL(r.url()).pathname); });
    await tp.goto(base, { waitUntil: 'load' });
    const tstats = () => tp.evaluate(() => document.getElementById('stats')?.textContent ?? '').catch(() => '');
    const t1 = Date.now();
    let tready = false;
    while (Date.now() - t1 < 300_000) { const s = await tstats(); if (/q2_tic \d+ ms/.test(s) && !/^0\.0 fps/.test(s)) { tready = true; break; } await sleep(1000); }
    assert(tready, 'with a touch screen the page loads too');
    if (tready) {
      // (the page opens on the attract loop: the game from the Map select, as above)
      await tp.selectOption('#map', 'demo1');
      let tplaying = false;
      for (let i = 0; i < 240 && !tplaying; i++) { await sleep(250); tplaying = await tp.evaluate(() => !window.quake2?.demo && !!window.quake2?.running && !window.quake2?.menu?.active).catch(() => false); }
      assert(tplaying, 'and the Map select starts the game');
      const shown = await tp.evaluate(() => { const t = document.getElementById('touch'); return !!t && !t.hidden && getComputedStyle(t).display !== 'none'; });
      assert(shown, 'the on-screen buttons show on a touch screen');
      const box = await tp.locator('#screen').boundingBox();
      await tp.touchscreen.tap(box.x + box.width * 0.25, box.y + box.height * 0.5);   // the move half: a tap jumps
      await tp.touchscreen.tap(box.x + box.width * 0.75, box.y + box.height * 0.5);   // the look half: a tap fires
      for (const act of ['jump', 'weapon', 'fire']) await tp.locator(`#touch button[data-act="${act}"]`).tap();
      await sleep(1000);
      assert(/q2_tic \d+ ms/.test(await tstats()), 'the game runs on after the taps');
      await tp.locator('#touch button[data-act="menu"]').tap();
      await sleep(600);
      const m1 = await frames(tp); await sleep(700); const m2 = await frames(tp);
      assert(m1 === m2, 'the menu button opens the menu and the game pauses');
      await tp.locator('#touch button[data-act="menu"]').tap();
      await sleep(600);
      const m3 = await frames(tp); await sleep(700); const m4 = await frames(tp);
      assert(m4 > m3, `and again closes it (${m4 - m3} frames in 0.7 s)`);
    }
    await touchCtx.close();
  }

  // a browser that still has the old service worker (it isolated the page before firebird-wasm
  // 0.8.0): the script at its URL now removes itself, and reloads the page once without it
  if (section('retire')) {
    const ctx = await browser.newContext();
    const sp = await ctx.newPage();
    sp.on('pageerror', (e) => errors.push(`retire pageerror: ${e.message}`));
    await sp.goto(base, { waitUntil: 'domcontentloaded' });
    let loads = 0;
    sp.on('load', () => { loads++; });
    await sp.evaluate(() => navigator.serviceWorker.register('./coi-serviceworker.js'));
    let left = 1;
    for (let i = 0; i < 40 && (left > 0 || loads === 0); i++) {
      await sleep(250);
      left = await sp.evaluate(() => navigator.serviceWorker.getRegistrations().then((r) => r.filter((x) => /coi-serviceworker/.test((x.active ?? x.waiting ?? x.installing)?.scriptURL ?? '')).length)).catch(() => 1);
    }
    assert(left === 0, 'the retired service worker unregisters itself (the caching one stays)');
    assert(loads >= 1, `and reloads the page it held (${loads} reload(s))`);
    await ctx.close();
  }

  // nothing optional is loud: only the music tracks, the favicon, the relay's room pingservers asked for (ZZZZ, none there) and the
  // public game's room the join menu pinged once it was answered may be missing
  const unexpected = missing.filter((p) => !/\/music\/|favicon|^\/rooms\/ZZZZ$/.test(p) && !pingedRooms.has(p));
  assert(unexpected.length === 0, `no unexpected 404s (${missing.length} optional: ${[...new Set(missing)].join(', ') || 'none'})`);
  const loud = errors.filter((e) => !/404 \(Not Found\)/.test(e) && !(/\/music\//.test(e) && /Failed to load resource|ERR_INTERNET_DISCONNECTED|ERR_FAILED/.test(e)));   // (offline, the music is not there)
  assert(loud.length === 0, `no console errors${loud.length ? ':\n  ' + loud.join('\n  ') : ''}`);
} catch (e) {
  console.error('FAIL:', e.message);
  failed++;
} finally {
  if (!process.argv.includes('--keep')) { await browser.close(); server.kill(); relay.kill(); }
}

if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
console.log('all good');
process.exit(0);
