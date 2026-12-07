// main.js – boot Firebird in a Worker, load the PAK into it, run the loop.
//
// Per frame the browser does a handful of queries:
//   SELECT * FROM q2_tic(...)         – advance the game by N tics
//   SELECT * FROM frame_all(...)      – the frame: the polygons on screen, the models in view,
//                                       this frame's light animation, what to play, the effects
// and then paints. All game state lives in Firebird tables.

import { FirebirdBrowser } from 'firebird-wasm/browser';
import schemaSql from '../sql/schema.sql';
import physicsSql from '../sql/physics.sql';
import gameSql from '../sql/game.sql';
import weaponsSql from '../sql/weapons.sql';
import monstersSql from '../sql/monsters.sql';
import renderSql from '../sql/render.sql';
import { Pak, loadColormap, loadPcx } from './pak.js';
import { createSchema, loadResources, loadMapModels, setView, missingMapFiles } from './loader.js';
import { HostLink, GuestLink, Peer, SignalClient, isRoomCode, parseAddress, reconnectRefusal, downloadable, downloadRefusal, spectatorRefusal, freeSlot, parseMasters, iceServers, connectRefusal, silentPast } from './net.js';
import { parseDemo, DemoPlayer } from './demo.js';
import { FrameLerp } from './lerp.js';
import { Renderer, lightPoint, dlightAt, entityFrame, vrectSize } from './renderer.js';
import { Effects } from './effects.js';
import { Hud, viewFrameLerp, downloadBar, textBar } from './hud.js';
import { Menu, saveComment, ADDRESS_BOOK } from './menu.js';
import { parseChangeMap } from './levels.js';
import { Session, SLOT_KEY, QUICK_KEY, saveKey } from './session.js';
import { SAVE_VERSION } from './savegame.js';
import { Q2Audio } from './audio.js';
import { WEAPONS, ITEMS, ARMOR_ICONS, TIMER_ICONS } from './gamedata.js';
import { padMenuKeys, padScreens, BUTTON } from './gamepad.js';
import { Input, GAME_KEYS, DEFAULT_BINDS, MOUSE_KEYS, bindKey, boundLine, defaultLines } from './input.js';
import { CREDITS } from './credits.js';
import { Console } from './console.js';
import { Notify, CenterPrint } from './notify.js';
import { Netgraph } from './netgraph.js';
import { DemoRecorder } from './record.js';
import { DemoStore, FileStore } from './demostore.js';
import { ClipMap, pmove, stateFromRow } from './pmove.js';
import { standIn, standInSkin, demoModelId } from './standin.js';
import { CinReader, CinPlayer, CIN_FPS } from './cinematic.js';
import { loadSettings, saveSettings as saveSettingsTo, viewSize, OPTIONS_RESET, VIDEO_RESET } from './settings.js';

const $ = (id) => document.getElementById(id);
const canvas = $('screen');
const statusEl = $('status');
const statsEl = $('stats');
const TIC_MS = 50;
let timescale = 1;   // the timescale cvar: the game's clock against the wall's (Qcommon_Frame scaled the frame's milliseconds); the host's rules a guest
let chat = null;     // the chat prompt (messagemode, messagemode2: Key_Message's key_dest): { team, text } while it is up
let fixedtime = 0, fixedAcc = 0;   // the fixedtime cvar: the game's clock stepped fixedtime ms an animation frame whatever the wall says (Qcommon_Frame's), 0 the wall's; the ms owed not yet run

let db, pak, res, renderer, hud;
// src/session.js: the game without the page (maps, tics, the frame, the unit's levels, the slots);
// `map` and `last` are its map and its last Q2_TIC row, kept here for the drawing
let session = null;
let map = null;          // { name, bsp }
let last = null;         // last Q2_TIC row
let running = false;
let paused = false;
let timeRefreshing = false;   // timerefresh's spin: the loop paints and tics nothing meanwhile
let plaqueDrawn = false;      // whether the last paused paint drew the pause plaque (scr_showpause)
let turtleDrawn = false;      // whether the last frame drew the turtle (scr_showturtle: three slow frames in a row)
let lastDue = 0;              // cl_maxfps: when the last painted frame was due
/** CL_Frame's cl_maxfps: a frame paints only once 1000/cl_maxfps ms have passed since the last painted (0: every animation frame). */
function paintDue(now) {
  const cap = Number(settings.clMaxfps) || 0;
  if (cap <= 0) return true;
  if (now - lastDue < 1000 / cap - 1) return false;
  lastDue = now;
  return true;
}
let rSpeedsAt = 0, rDspeedsAt = 0, aliasStatsAt = 0, surfOutAt = 0;   // when r_speeds last printed the frame's figures (once a second here; R_RenderFrame printed every frame)
let hostSpeedsAt = 0;   // when host_speeds last printed a frame's times (once a second here; Qcommon_Frame printed every frame)
let lastTic = 0;
// src/net.js: a game shared over a data channel. The host runs the game here and sends the guest its frames
// (`host`, a HostLink); the guest paints the host's frames and sends its commands (`guest`, a GuestLink)
// hosting: { role: 'host', guests: [{ client, peer, host }], offer: { peer } | null }, a guest a client of 2 to 4 with its own
// channel and HostLink, and at most one offer out at a time; joined: { role: 'guest', peer, guest }
let net = null;
const netHost = () => net?.role === 'host' && net.guests.length > 0;   // (a guest connected: before that the page plays alone)
const netGuest = () => net?.role === 'guest' && !!net.guest;
const MAX_GUESTS = 3;    // (MAX_PLAYERS less the host, the first client)
/** The highest client number a guest drives (the hosted game has that many clients). */
const hostClients = () => (netHost() ? Math.max(...net.guests.map((g) => g.client)) : 1);
const IDLE_CMD = [1, 0, 0, 0, 0, 0, 0, 1, 0];
// src/demo.js: a demo of the pak playing (the attract mode): the view and the entities are the recording's, the
// faces the SQL's for that view; a key or a click stops it and a new game starts
let demo = null;         // { name, player: DemoPlayer, time, at, frames, cprint, msg }
let cinematic = null;    // src/cinematic.js: { file, player: CinPlayer, frame, finish } while one plays (SCR_PlayCinematic)
// src/record.js: the game being written as a demo (`record <name>` at the console, `stop` or the level's end ends
// it), and the demos recorded this session by name, which the Demo select and `demomap` play like the pak's
let recorder = null;     // { name, rec: DemoRecorder }
const recordings = new Map();   // the bytes of the recordings in hand this session, by name
// src/demostore.js: the recordings kept across reloads (a recording made here, or a .dm2 opened from a file) in
// IndexedDB; `kept` is their names, loaded at the start, their bytes read when one plays
const demoStore = new DemoStore();
const kept = new Set();
// the player's files kept the same way: the pak picked from the file input (`pak`), which the next start loads in
// place of the demo's download until the button beside it forgets it, and a picked folder's tracks as they play
const fileStore = new FileStore();
let pickedPak = null;    // the name of the picked pak in use, kept or just picked; null on the demo's
let mapSetup = null;     // what session.startMap returned for the map in (the sky, the CD track: a recording's configstrings)
/** The view's fov: the setting, a guest's own too (its userinfo carries it, and the host's frame for it is at that fov). */
const viewFov = () => settings.fov;
// src/effects.js: the explosions, beams, tongues and muzzle flashes between frames, and the frame's dynamic lights
const tempEnts = new Effects({ model: (name) => model(name), sprite: (name) => sprite(name) });
// src/settings.js: the defaults, the video modes, and the round trip through localStorage, checked on the way in
const storage = (() => { try { return window.localStorage; } catch { return null; } })();
const settings = loadSettings(storage);
const saveSettings = () => saveSettingsTo(settings, storage);
const viewWidth = () => viewSize(settings)[0];
const viewHeight = () => viewSize(settings)[1];
const audio = new Q2Audio();
audio.onMissing = (file) => soundFromHost(file);   // (a joined page's sound its pak lacks, from the host)
audio.setVolume(settings.sfx / 100);
audio.setMusicVolume(settings.music / 100);
audio.musicMode = settings.musicMode;
audio.loopCount = Number(settings.cdLoopcount) || 4; audio.loopTrack = Number(settings.cdLooptrack) || 0; audio.nocd = !!settings.cdNocd;   // (cd_loopcount, cd_looptrack, cd_nocd)
if (settings.sShow) audio.onStart = (name, l, r) => notify.add(`${String(l).padStart(3)} ${String(r).padStart(3)} ${name}`, gameClock(), { show: false });   // (s_show from the settings)
audio.setMusicStore(fileStore);
for (const ev of ['keydown', 'pointerdown', 'touchstart']) window.addEventListener(ev, () => audio.unlock(), { capture: true });
document.addEventListener('visibilitychange', () => audio.suspend(document.hidden));
const perf = { tic: 0, faces: 0, draw: 0, rows: 0 };
let frameInfo = null;   // the first view's last frame: { ents, dlights, particles, tint } (the cl_add and cl_test cvars read back)

let rconOut = null;   // Com_BeginRedirect: while an rcon line runs at the host's console, its prints and its line are kept for the guest (RD_PACKET)
function setStatus(msg, isError = false) {
  if (rconOut && msg) rconOut.push(msg);
  statusEl.textContent = msg;
  statusEl.classList.toggle('error', isError);
  statusEl.hidden = !msg;
}

// ── input ────────────────────────────────────────────────────────────────
// src/input.js holds the keys, the mouse, the touches and the pad between tics and reads them as the usercmd
const input = new Input({ binds: settings.binds });   // (the keys menu edits settings.binds in place: the Input reads the same object)
input.joystick = settings.inJoystick !== false;   // (in_joystick from the settings: the pads read, or not)
input.mouseOn = settings.inMouse !== false;   // (in_mouse from the settings: the mouse read, or not)
/** The joy_ cvars as the pad reads them (IN_JoyMove's thresholds and sensitivities; Input.joy, gamepad.js's JOY keys). */
const joyFromSettings = (s) => ({ forwardThreshold: s.joyForwardthreshold, sideThreshold: s.joySidethreshold, pitchThreshold: s.joyPitchthreshold, yawThreshold: s.joyYawthreshold,
  forwardSensitivity: s.joyForwardsensitivity, sideSensitivity: s.joySidesensitivity, pitchSensitivity: s.joyPitchsensitivity, yawSensitivity: s.joyYawsensitivity });
input.joy = joyFromSettings(settings);
audio.khz = Number(settings.sKhz) || 44;   // (s_khz from the settings)
audio.mixahead = Number(settings.sMixahead) || 0;   // (s_mixahead: the raw stream's lead)
audio.setTestsound(!!settings.sTestsound);   // (s_testsound: the sine in place of the mix, from the first start)
let anyKey = null;      // a picture screen waiting for a key or a click
// the help computer (F1, or the pad's Back) and the inventory screen (TAB, or the pad's Y), per view: the
// keys are the first player's, the pad is its player's (the second in coop)
const MAX_PLAYERS = 4;       // at this page: the view split in two or four
const perPlayer = (v) => Array.from({ length: MAX_PLAYERS }, () => (typeof v === 'function' ? v() : v));
let showHelp = perPlayer(false);
let showInv = perPlayer(false);
let showScores = perPlayer(false);   // the deathmatch score board (Cmd_Help_f shows it in place of the help computer)
let invItems = perPlayer(() => []);  // the inventory's rows: [itemlist index, count]
let helpSeen = perPlayer(0);         // the help_changed count each player has looked at
/**
 * The help computer (the score board in deathmatch) or the inventory toggled for player `p` (0 or 1), the other screen put
 * away; 'scores' is Cmd_Score_f: the score board toggled in a game of more than one client (coop, deathmatch, a shared game),
 * the other screens put away either way.
 */
function toggleScreen(p, which) {
  const row = netGuest() ? last : (session?.clients[p] ?? last);
  if (which === 'scores') {
    showInv[p] = false; showHelp[p] = false;
    if (row?.DEATHMATCH || netGuest() || netHost() || (session?.clients.length ?? 1) > 1) showScores[p] = !showScores[p];
  }
  else if (which === 'help' && row?.DEATHMATCH) { showScores[p] = !showScores[p]; showInv[p] = false; showHelp[p] = false; }
  else if (which === 'help') { showHelp[p] = !showHelp[p]; showInv[p] = false; showScores[p] = false; if (row) helpSeen[p] = row.HELP_CHANGED ?? 0; }
  else { showInv[p] = !showInv[p]; showHelp[p] = false; showScores[p] = false; }
}
/**
 * The score board's rows: every client's frags, over the network its ping (a guest's come with its row), the level time it came in
 * (`enter_time`, resp.enterframe: the board's and playerlist's time in the game) and whether it watches (3.20's spectator, from its userinfo).
 */
function scoreRows() {
  if (netGuest()) return last?.SCORES ?? [{ id: last?.CLIENT ?? 1, name: last?.NETNAME, score: last?.SCORE ?? 0, ping: 0, time: last?.ENTER_TIME ?? 0, spectator: 0, skin: 'male/grunt' }];
  return session.clients.map((c) => ({ id: c.CLIENT, name: c.NETNAME, score: c.SCORE ?? 0, ping: net?.guests?.find((g) => g.client === c.CLIENT)?.host.ping ?? 0, time: c.ENTER_TIME ?? 0, spectator: session.userinfo[c.CLIENT]?.spectator ? 1 : 0, skin: session.userinfo[c.CLIENT]?.skin ?? 'male/grunt' }));   // (skin: the skin userinfo, skins' and a recording's)
}
/** A joined page's own round trip, as the host measured it and sent it with the score board's rows; null before one came. */
const ownPing = () => (netGuest() ? last?.SCORES?.find((s) => s.id === last.CLIENT)?.ping ?? null : null);
window.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) return;
  if (anyKey && !e.repeat) { e.preventDefault(); const go = anyKey; anyKey = null; go(); return; }
  if (menu.active) { e.preventDefault(); menu.key(e.code, e.key); return; }   // (the key's character too: the player setup's name field types)
  // a demo playing (the attract loop): a key brings the main menu up over it, and it plays on behind (Key_Event
  // with cl.attractloop: M_Menu_Main_f); a game starts from the menu or the page's controls
  if (demo) { if (!e.repeat) { e.preventDefault(); openMenu(() => menu.main()); } return; }
  // default.cfg: F2 the save menu, F3 the load menu, F10 quit; Escape puts the help computer or the
  // inventory away (cmd putaway), else brings up the main menu
  if (chat) { e.preventDefault(); chatKey(e); return; }   // (the chat prompt takes every key, as Key_Message did)
  if (e.code === 'F3') { e.preventDefault(); openMenu(() => menu.loadMenu()); return; }
  if (!running) return;
  if (e.code === 'F2') { e.preventDefault(); openMenu(() => menu.saveMenu()); return; }
  if (e.code === 'F10') { e.preventDefault(); openMenu(() => menu.quitMenu()); return; }
  if (e.code === 'Escape') { e.preventDefault(); escape(); return; }
  if (e.code === 'Backquote') { e.preventDefault(); openConsole(); return; }
  // a key bound to a command line (bind k god, bind t "say hello": settings.lines) runs it at the console as it goes
  // down, as Key_Event put a key's binding into the command buffer; the `+` actions stay the held ones below
  if (runBoundLine(e.code)) { e.preventDefault(); return; }
  // the bound actions (settings.binds, the keys menu): the help computer and the inventory screen are the page's,
  // the rest the movement keys, and the weapon, inventory and item keys as impulses
  const act = input.bound(e.code);
  if (act === 'messagemode') { e.preventDefault(); messageMode(false); return; }   // (default.cfg's t: the chat prompt, the words to every player)
  if (act === 'help') { e.preventDefault(); toggleScreen(0, 'help'); }
  if (act === 'inven') { e.preventDefault(); toggleScreen(0, 'inventory'); }         // inven
  if (act || GAME_KEYS.has(e.code)) e.preventDefault();
  input.key(e.code);
  if (e.code === 'KeyP' || e.code === 'Pause') { if (!netHost() && !netGuest()) paused = !paused; }   // ("Pause command is only valid in single player")
  if (e.code === 'F6') { e.preventDefault(); saveGame(); }
  if (e.code === 'F9') { e.preventDefault(); loadGame(); }
});

/** A key (or a mouse button, a wheel notch) bound to a command line runs it at the console; true when it was. */
function runBoundLine(code) {
  const line = boundLine(settings.lines, code);
  if (!line) return false;
  notify.add(`]${line}`, gameClock(), { show: false });
  con.submit(line).catch((err) => console.error(err));
  return true;
}

// ── the menus (src/menu.js): up, the game is paused (M_PushMenu sets "paused" in single player) ──────
let quietUnlock = false;   // the page let the pointer go itself: no menu for that
function openMenu(push) {
  input.clear();
  push();
  if (menu.active && document.pointerLockElement) { quietUnlock = true; document.exitPointerLock?.(); }
}
function escape() {
  if (showHelp[0] || showInv[0] || showScores[0]) { showHelp[0] = false; showInv[0] = false; showScores[0] = false; return; }
  openMenu(() => menu.main());
}
// the browser takes Escape to free the mouse, so the page sees the pointer go instead
document.addEventListener('pointerlockchange', () => {
  if (document.pointerLockElement) return;
  if (quietUnlock) { quietUnlock = false; return; }
  if (demo) { if (!menu.active) openMenu(() => menu.main()); return; }   // (Escape under the lock: a key, and the menu comes up over the demo)
  if (running && !menu.active && !anyKey && cmdline.hidden) escape();
});
const menu = new Menu({
  get hud() { return hud; },
  playing: () => running && !!map && !demo,   // (a demo playing is nobody's game to save)
  newGame: (skill) => {
    settings.skill = skill; $('skill').value = String(skill); saveSettings();
    startMap(session.firstMap(), true).catch((err) => setStatus(err.message, true));
  },
  slots: () => session?.slots() ?? [],
  loadSlot: (i) => loadGame(SLOT_KEY(i)),
  saveSlot: (i) => saveGame(SLOT_KEY(i)),
  downloadSlot: (i) => downloadSlot(i),
  get: (k) => (k === 'fullscreen' ? !!document.fullscreenElement : k === 'players' ? PLAYER_CHOICES.indexOf(playersValue()) : settings[k]),
  set: (k, v) => setSetting(k, v),
  // ControlsResetDefaultsFunc ran default.cfg: the options and the keys go back
  resetDefaults: () => { for (const [k, v] of Object.entries(OPTIONS_RESET)) setSetting(k, v); for (const [a, keys] of Object.entries(DEFAULT_BINDS)) settings.binds[a] = [...keys]; settings.lines = defaultLines(); saveSettings(); },   // (default.cfg began with unbindall: the lines go, but for its own END centerview)
  bind: (action, code) => { bindKey(settings.binds, action, code, settings.lines); saveSettings(); },
  unbind: (action) => { settings.binds[action] = []; saveSettings(); },
  credits: () => CREDITS,
  resetVideo: () => { for (const [k, v] of Object.entries(VIDEO_RESET)) setSetting(k, v); },
  console: () => openConsole(),
  quit: () => quitGame(),
  sound: (name) => audio.playLocal(name),
  // the multiplayer menu's join and start network server: the page's Join and Host
  netHost: () => hostGame(),
  netJoin: () => joinGame(),
  // the start server menu: the pak's maps, the next game's mode (latched, as the console's deathmatch and coop words latch it),
  // and begin, which starts a new game on the map as the Map select does
  maps: () => pak?.mapNames() ?? [],
  gameMode: () => ({ coop: !!settings.coop, deathmatch: !!settings.deathmatch, players: settings.players }),
  setGameMode: (mode) => con.host.setGameMode(mode),
  startServer: (name) => { if (!name || !pak?.has(`maps/${name}.bsp`)) return; settings.map = name; saveSettings(); $('map').value = name; startMap(name, true).catch((err) => setStatus(err.message, true)); },
  // the join server menu and the address book: Join with a text (a code at the relay, or an offer), the book in the settings
  connect: (text) => connectTo(text).catch((err) => netState(err.message, true)),
  addressBook: () => settings.addressBook ?? [],
  publicGames: () => publicList,   // (the join server menu's public games, as last asked for)
  refreshPublic: () => { refreshPublic().catch(() => undefined); },
  setAddressBook: (texts) => { settings.addressBook = texts.slice(0, ADDRESS_BOOK).map((t) => String(t ?? '')); saveSettings(); },
});
/** A setting changed from a menu: through the page's own control where there is one, so both agree. */
function setSetting(k, v) {
  const control = { sfx: ['sfxvol', 'input'], music: ['musicvol', 'input'], musicMode: ['music', 'change'], alwaysRun: ['run', 'change'], renderer: ['renderer', 'change'],
    detail: ['detail', 'change'], brightness: ['brightness', 'change'], players: ['players', 'change'] }[k];
  if (control) {
    const el = $(control[0]);
    el.value = k === 'alwaysRun' ? (v ? '1' : '0') : k === 'players' ? PLAYER_CHOICES[v] ?? '1' : String(v);
    el.dispatchEvent(new Event(control[1]));
  } else if (k === 'fullscreen') {
    if (v && !document.fullscreenElement) canvas.requestFullscreen?.().catch(() => {});
    else if (!v && document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
  } else { settings[k] = v; saveSettings(); }
  if (k === 'name' || k === 'hand' || k === 'gender' || k === 'msg' || k === 'rate' || k === 'skin' || k === 'password') applyUserinfo();
  if (k === 'game' && (v || '') !== gameAsked && lastBase) applyGame().then((said) => setStatus(said)).catch((err) => setStatus(err.message, true));   // (FS_SetGamedir: the paks again, the game's over the base)
  if (k === 'public') heartbeat(true).catch(() => undefined);   // (public 1 lists the game hosted now, 0 takes it off)
  if (k === 'viewsize') applyView().catch((err) => console.warn('viewsize:', err.message));   // (the 3D view's rectangle, the SQL's frustum with it)
  if (k === 'rFullbright' && renderer) { renderer.fullbright = !!v; renderer.surfCache.clear(); }   // (r_fullbright: the surfaces built again at full light, or lit)
  if (k === 'swDrawflat' && renderer) { renderer.drawflat = !!v; renderer.surfCache.clear(); }   // (sw_drawflat: the surfaces built again flat, or textured)
  if (k === 'swClearcolor' && renderer) renderer.clearColor = Number(v) || 0;   // (sw_clearcolor: the next frame's clear)
  if (k === 'swMipcap' && renderer) renderer.mipcap = Number(v) || 0;   // (sw_mipcap, sw_mipscale: the next frame's mip levels; sw_stipplealpha: its translucent surfaces)
  if (k === 'swMipscale' && renderer) renderer.mipscale = Number(v);
  if (k === 'swStipplealpha' && renderer) renderer.stipplealpha = !!v;
  if (k === 'swMaxsurfs' && renderer) { renderer.maxSurfs = Number(v) || 0; renderer.surfCache.clear(); }   // (sw_maxsurfs: the surface cache's size, 0 the painter's own; the cache starts over at it, a full one standing over a still view otherwise)
  if (k === 'cdLoopcount') audio.loopCount = Number(v) || 4;   // (cd_loopcount, cd_looptrack: the music's loop; cd_nocd: none)
  if (k === 'cdLooptrack') audio.loopTrack = Number(v) || 0;
  if (k === 'cdNocd') audio.setNocd(!!v);
  if (k === 'inJoystick') input.joystick = v !== false;   // (in_joystick: the pads read, or not)
  if (k === 'inMouse') input.mouseOn = v !== false;   // (in_mouse: the mouse read, or not)
  if (k === 'clNodelta' && netGuest() && net.guest) net.guest.nodelta = !!v;   // (cl_nodelta: the host asked for whole frames, or deltas again)
  if (k.startsWith('joy')) input.joy = joyFromSettings(settings);   // (the joy_ cvars: the sticks' dead zones and speeds)
  if (k === 'sKhz') audio.khz = Number(v) || 44;   // (s_khz: the rate at the next snd_restart)
  if (k === 'sMixahead') audio.mixahead = Number(v) || 0;   // (s_mixahead: the raw stream's lead)
  if (k === 'sTestsound') audio.setTestsound(!!v);   // (s_testsound: the sine in place of the mix)
  if (k === 'sShow') audio.onStart = v ? (name, l, r) => notify.add(`${String(l).padStart(3)} ${String(r).padStart(3)} ${name}`, gameClock(), { show: false }) : null;   // (s_show: each sound started on the scrollback as S_Update printed a channel)
  // r_novis: the SQL's marking takes every leaf (the kept sets dropped so the next frame marks anew); a guest paints the host's frames as they are
  if (k === 'rNovis' && db && !netGuest()) db.exec(`UPDATE viewcfg SET novis = ${v ? 1 : 0}, vis_cluster = NULL WHERE id = 1`).catch((err) => console.warn('r_novis:', err.message));
  if (k === 'rLockpvs' && db && !netGuest()) db.exec(`UPDATE viewcfg SET lockpvs = ${v ? 1 : 0} WHERE id = 1`).catch((err) => console.warn('r_lockpvs:', err.message));   // (r_lockpvs: the view's cluster held, or marked anew as the eye moves)
  if (k === 'conNotifytime') notify.seconds = Number(v) || 0;   // (con_notifytime: the notify lines' seconds)
  if (k === 'scrCentertime') for (const c of centerPrints) c.seconds = Number(v) || 0;   // (scr_centertime: a centre print's seconds)
  if (k === 'clFootsteps') audio.footsteps = v !== false;   // (cl_footsteps 0: the footsteps dropped)
  // dmflags from the deathmatch options menu, the limits from the start server menu: the next game's, and the game running (as the
  // console's dmflags, fraglimit and timelimit words set the cvars)
  if ((k === 'dmflags' || k === 'fraglimit' || k === 'timelimit') && session) { session.cvars[k] = v; if (map && db && !netGuest()) db.exec(`UPDATE game SET ${k} = ${Number(v) || 0} WHERE id = 1`).catch((err) => console.warn(`${k}:`, err.message)); }
}
/**
 * The player setup's name and hand as this client's userinfo (ClientUserinfoChanged): to the game's first client,
 * or, joined, sent to the host for the guest's client. Given at the start, with every map (the session keeps it)
 * and whenever the setup changes.
 */
function applyUserinfo() {
  // (only a joined page watches: the host's and a local game's clients play)
  const info = { name: settings.name, hand: settings.hand, spectator: netGuest() && $('net-spectate').checked ? 1 : 0, fov: settings.fov, gender: settings.gender, msg: settings.msg, rate: settings.rate, skin: settings.skin, password: settings.password };
  if (netGuest()) { if (net.guest?.open) net.guest.sendInfo(info); return; }
  session?.setUserinfo(1, info).then(clientsChanged).catch((err) => console.warn('userinfo:', err.message));
}
/** The game's clients: [{ n, name, skin, ent }] by client number, from the session's userinfos and the player rows' entities. */
async function gameClients() {
  const ents = new Map((await db.query('SELECT id, ent_id FROM player', [], { rowMode: 'array' })).rows.map(([id, ent]) => [Number(id), ent == null ? null : Number(ent)]));
  return Array.from({ length: session.nclients }, (_, i) => {
    const info = session.userinfo[i + 1] ?? (i ? {} : { name: settings.name, skin: settings.skin });
    return { n: i + 1, name: info.name ?? '', skin: info.skin ?? 'male/grunt', ent: ents.get(i + 1) ?? null };
  });
}
/**
 * A client's userinfo changed, a client joined or a map began: the clients' configstrings to the recording on the host, and to
 * every guest with its own number (as the server sent each client the CS_PLAYERSKINS configstrings), for its recordings.
 */
async function clientsChanged() {
  if (!map || demo || netGuest() || (!recorder && !netHost())) return;
  const list = await gameClients();
  if (recorder) for (const c of list) recorder.rec.clientinfo(c.n, c.name, c.skin, c.ent);
  if (netHost()) for (const g of net.guests) if (g.host.open) g.host.sendClients(g.client, list);
}
/** The console's `spectator`: a joined page watches or plays; none joined, it says so. Returns what it is now, or null. */
function setSpectator(on) {
  if (!netGuest()) return null;
  if (on !== null && on !== undefined) { $('net-spectate').checked = !!on; applyUserinfo(); }
  return $('net-spectate').checked ? 1 : 0;
}
/** Quit: the game ends and the attract loop comes back (Quake 2 quit the program; a page has nowhere to go). */
function quitGame() {
  running = false;
  audio.setSpeakers([]);
  audio.stopLoops();
  attract().catch((err) => setStatus(err.message, true));
}

// ── the console: Quake's commands on a line (backquote opens it, Enter runs, Escape closes) ─────────
// src/notify.js: the game's prints (the first view's row, a new one by its time) drawn at the top of the view for three
// seconds, four at most, as Con_DrawNotify drew them, and kept for the console's scrollback with the lines typed
// and the commands' answers (those two in the scrollback alone)
const notify = new Notify({ seconds: Number(settings.conNotifytime) || 3 });   // (con_notifytime: the notify lines' seconds)
const centerPrints = perPlayer(() => new CenterPrint({ seconds: Number(settings.scrCentertime ?? 2.5) }));
audio.footsteps = settings.clFootsteps !== false;   // (cl_footsteps)   // (scr_centertime: each view's centre print's seconds)
let lastMsgTime = null;
const gameClock = () => last?.TIME_ ?? 0;
// developer 1 (Com_DPrintf's switch): the page's warnings (console.warn's) go to the console's lines and scrollback as well
const warn = console.warn.bind(console);
console.warn = (...args) => { warn(...args); if (settings.developer) notify.add(args.map((a) => (a instanceof Error ? a.message : String(a))).join(' '), gameClock()); };
// logfile 1 (Com_Printf's write to qconsole.log): the scrollback's lines as they come, kept in the file store (so a reload's run
// follows the last), flushed a second after a line and at the page's end; logfile 0 downloads the file and drops it
/**
 * A text kept in the file store as it grows (Com_Printf's qconsole.log, CL_Frame's stats.log): lines added while it is on,
 * flushed a second after a line and at the page's end; on from the last run, its file goes on; stopped, downloaded and dropped.
 */
function keptLog(key) {
  const log = { kept: '', pending: '', timer: 0, on: false };
  const read = async () => { const f = await fileStore.get(key).catch(() => null); return f ? new TextDecoder().decode(f.bytes) : ''; };
  log.flush = async () => {
    log.timer = 0;
    if (!log.pending) return;
    log.kept += log.pending; log.pending = '';
    await fileStore.put(key, { name: key, bytes: new TextEncoder().encode(log.kept) }).catch((err) => warn(`${key}:`, err.message));
  };
  log.add = (line) => { if (!log.on) return; log.pending += `${line}\n`; if (!log.timer) log.timer = setTimeout(log.flush, 1000); };
  log.resume = () => { log.on = true; read().then((text) => { log.kept = text + log.kept; }); };
  log.start = async () => { log.kept = await read(); log.on = true; };   // (on once the file is read: a line added meanwhile would come before its first)
  log.stop = async () => {
    log.on = false;
    if (log.timer) { clearTimeout(log.timer); log.timer = 0; }
    const text = log.kept + log.pending;
    log.kept = ''; log.pending = '';
    await fileStore.remove(key).catch(() => undefined);
    if (!text) return 0;
    downloadText(key, text);
    return text.split('\n').length - 1;
  };
  window.addEventListener('pagehide', () => { if (log.timer) { clearTimeout(log.timer); log.flush(); } });
  return log;
}
const conLog = keptLog('qconsole.log');   // logfile: the scrollback's lines
const statsLog = keptLog('stats.log');    // log_stats: a line a painted frame, "entities,dlights,parts,frame time" as CL_Frame wrote it
notify.onAdd = (line) => conLog.add(line);
if (settings.logfile) conLog.resume();
if (settings.logStats) statsLog.resume();
async function setLogfile(on) {
  if (on) {
    if (settings.logfile) return 'already';
    settings.logfile = true; saveSettings();
    await conLog.start();
    return 'on';
  }
  if (!settings.logfile) return null;
  settings.logfile = false; saveSettings();
  return conLog.stop();
}
async function setLogStats(on) {
  if (on) {
    if (settings.logStats) return 'already';
    settings.logStats = true; saveSettings();
    await statsLog.start();
    if (!statsLog.kept) statsLog.add('entities,dlights,parts,frame time');   // (the file's first line, as CL_Frame wrote it)
    return 'on';
  }
  if (!settings.logStats) return null;
  settings.logStats = false; saveSettings();
  return statsLog.stop();
}
function noteMessage(row) {
  if (!row?.MSG || row.MSG_TIME === lastMsgTime) return;
  lastMsgTime = row.MSG_TIME;
  notify.add(row.MSG, row.TIME_);
}
// src/console.js runs the commands and keeps the history; this is the input element around it, with the scrollback above
const cmdline = $('cmdline');
const conlog = $('conlog');
const con = new Console({
  get db() { return db; }, get pak() { return pak; }, settings, saveSettings,
  setStatus: (msg, isError) => { setStatus(msg, isError); if (msg) notify.add(msg, gameClock(), { show: false }); },
  startMap: (name) => startMap(name, true),
  // map <string> with a spawn point, a picture or a cinematic and what follows (SV_Map_f: a new game, the unit forgotten), gamemap <string>
  // (SV_GameMap_f: the level running kept aside), nextserver (what follows the picture or cinematic playing; null shows it)
  mapString: (target) => { if (!res) return false; changeLevel(target, false).catch((err) => setStatus(err.message, true)); return true; },
  gameMap: (target) => { if (!res) return false; changeLevel(target, true).catch((err) => setStatus(err.message, true)); return true; },
  nextServer: (text) => { if (text != null) nextServer = String(text); return nextServer; },
  setView: (fov) => applyView(fov),
  // (save and load: the quick slot alone, a slot or a save of its own by name, SV_Savegame_f's and SV_Loadgame_f's)
  saveGame: (name) => saveGame(name ? saveKey(name) : QUICK_KEY), loadGame: (name) => loadGame(name ? saveKey(name) : QUICK_KEY, name),
  toggleInventory: () => toggleScreen(0, 'inventory'),
  toggleScores: () => toggleScreen(0, 'scores'),                      // (score: Cmd_Score_f, the score board in a game of more than one client)
  putAway: () => { showHelp[0] = false; showInv[0] = false; showScores[0] = false; },   // (putaway: Cmd_PutAway_f)
  // SV_Serverinfo_f: the game's cvars as the serverinfo (a joined page runs no server); CL_Userinfo_f: this page's userinfo; SV_Status_f: the clients
  serverInfo: async () => {
    if (netGuest() || !db || !map) return null;
    const g = (await db.query('SELECT map_name, deathmatch, coop, dmflags, fraglimit, timelimit, cheats, skill FROM game')).rows[0];
    return g ? { mapname: g.MAP_NAME, deathmatch: g.DEATHMATCH, coop: g.COOP, dmflags: g.DMFLAGS, fraglimit: g.FRAGLIMIT, timelimit: g.TIMELIMIT, cheats: g.CHEATS, skill: g.SKILL, hostname: settings.hostname || 'noname',
      needpass: (settings.password ? 1 : 0) + (settings.spectatorPassword && settings.spectatorPassword !== 'none' ? 2 : 0) } : null;   // (needpass: 1 a password, 2 a spectator password, as SV_StatusString set it)
  },
  userInfo: () => ({ name: settings.name, hand: settings.hand, gender: settings.gender, msg: settings.msg, fov: settings.fov, spectator: netGuest() && $('net-spectate').checked ? 1 : 0, rate: settings.rate, skin: settings.skin }),
  isFullscreen: () => !!document.fullscreenElement,   // (vid_fullscreen: the page's live state; setSetting('fullscreen', …) asks for it)
  // play, stopsound and soundinfo (S_Play, S_StopAllSounds, S_SoundInfo_f): a pak sound at the ear, every sound cut, the mix's figures
  playSound: (name) => { if (!pak?.has(`sound/${name}`)) return false; audio.playLocal(name); return true; },
  stopSounds: () => audio.stopAll(),
  soundInfo: () => audio.info(),
  // the cd word (CD_f): the music played, looped, stopped, paused, resumed, on and off, and its state; the text to say, null for an unknown word
  cd: (word, n) => {
    if (word === 'on') { audio.setEnabled(true); return 'cd on'; }
    if (word === 'off') { audio.setEnabled(false); return 'cd off: no music until cd on'; }
    if (word === 'info') { const i = audio.musicInfo(); return { tracks: i.tracks, state: i.playing ? `Currently ${i.looping ? 'looping' : 'playing'} track ${i.track}` : i.paused ? `Paused ${i.looping ? 'looping' : 'playing'} track ${i.track}` : null, volume: settings.music / 100, enabled: i.enabled }; }
    if (settings.musicMode === 'off') return 'cd: the music is off at the Music control';
    if (word === 'play' || word === 'loop') { if (!Number.isInteger(n) || n < 1 || n > 99) return `cd ${word} <track>: a track number, 1 to 99`; audio.unlock(); audio.playMusic(n, 0, word === 'play' ? 'once' : 'loop'); return `${word === 'play' ? 'playing' : 'looping'} track ${n}`; }
    if (word === 'stop') { audio.stopMusic(); audio.pausedMusic = null; return 'the music stopped'; }
    if (word === 'pause') return audio.pauseMusic() ? 'the music paused' : 'cd pause: nothing is playing';
    if (word === 'resume') return audio.resumeMusic() ? 'the music resumed' : 'cd resume: nothing is paused';
    return null;
  },
  // viewpos: the first view's eye and yaw, from the last tic row (a guest's: the host's frame row)
  viewPos: () => (running && last ? { x: last.PX, y: last.PY, z: last.VIEW_Z, yaw: last.YAW } : null),
  // timerefresh (SCR_TimeRefresh_f): the view spun a full turn in 128 frames, the player's yaw set on its row for each frame's query and
  // put back after, the loop held meanwhile (no tic runs, so nothing in the game changes); `flip` false presents once at the end
  timeRefresh: async (flip = true) => {
    if (!running || demo || netGuest() || !session?.map || !renderer || !last || menu.active || timeRefreshing) return null;
    timeRefreshing = true;
    try {
      const who = '(SELECT p.ent_id FROM player p WHERE p.id = 1)';
      const yaw0 = (await db.query(`SELECT yaw FROM ents WHERE id = ${who}`)).rows[0]?.YAW;
      if (yaw0 == null) return null;
      const start = performance.now();
      for (let i = 0; i < 128; i++) {
        const yaw = i / 128 * 360;
        await db.exec(`UPDATE ents SET yaw = ${yaw} WHERE id = ${who}`);
        const f = await session.frame({ sqlRenderer: settings.renderer === 'sql', client: 1 });
        const L = new FrameLerp(); L.push({ ...last, YAW: yaw }, f);
        const s = L.at(1, {}, true);
        brushFrames = L.frame.brushFrames; brushAngles = s.brushAngles;
        drawFrame(0, s.row, s.faces, s.ents, L.frame.styles, last.TIME_);
        if (flip) renderer.present();
      }
      if (!flip) renderer.present();
      await db.exec(`UPDATE ents SET yaw = ${yaw0} WHERE id = ${who}`);
      const seconds = (performance.now() - start) / 1000;
      return { seconds, fps: 128 / seconds };
    } finally { timeRefreshing = false; lastTic = performance.now(); }
  },
  toggleHelp: () => toggleScreen(0, 'help'),           // (help: Cmd_Help_f, F1's screen)
  // sv_gravity: the game row's gravity (the level's, the worldspawn's again at the next map); a joined page runs no server
  gravity: async () => (netGuest() || !db || !map ? null : (await db.query('SELECT gravity FROM game')).rows[0]?.GRAVITY ?? null),
  setGravity: async (n) => { if (netGuest() || !db || !map) return; await db.exec(`UPDATE game SET gravity = ${Number(n)} WHERE id = 1`); },
  // p_view.c's cvars on the game row the same way (bob_up, bob_pitch, bob_roll, run_pitch, run_roll, sv_rollangle, sv_rollspeed; the console names the column
  // from its own table); a guest's prediction has the host's from the map message, so one changed here reaches it at the next map
  gameCvar: async (col) => (netGuest() || !db || !map || !/^[a-z_]+$/.test(col) ? null : (await db.query(`SELECT ${col} AS v FROM game`)).rows[0]?.V ?? null),
  setGameCvar: async (col, n) => { if (netGuest() || !db || !map || !/^[a-z_]+$/.test(col)) return; await db.exec(`UPDATE game SET ${col} = ${Number(n)} WHERE id = 1`); },
  setGameString: async (col, text) => { if (netGuest() || !db || !map || !/^[a-z_]+$/.test(col)) return; await db.query(`UPDATE game SET ${col} = ? WHERE id = 1`, [String(text ?? '')]); },   // (sv_maplist: a text on the game row)
  // sky (SCR_Sky_f): the sky box of the map running changed and spun, this page's alone; null without a map, false for a sky the pak lacks (the one up stays)
  setSky: (name, rotate = 0, axis = [0, 0, 1]) => {
    if (!renderer || !map) return null;
    const had = { sky: renderer.sky, name: renderer.skyName };
    renderer.setSky(name);
    if (!renderer.sky) { renderer.sky = had.sky; renderer.skyName = had.name; return false; }
    renderer.skyRotate = Number(rotate) || 0; renderer.skyAxis = axis.map((v) => Number(v) || 0);
    return true;
  },
  // deathmatch, coop and maxclients: the next game's mode and clients, latched (the settings and the Players select, no game started)
  setGameMode: ({ coop, deathmatch, players }) => { settings.coop = !!coop; settings.deathmatch = !!deathmatch; settings.players = Math.max(2, Math.min(4, Number(players) || 2)); saveSettings(); $('players').value = playersValue(); },
  // (the rows' time: the whole seconds in the game, playerlist's, from the level clock and the enter time; spectator: a watcher)
  status: () => (running && map ? { map: (netGuest() ? net.guest.map?.name : session?.map?.name) ?? map.name ?? '?', rows: scoreRows().map((s) => ({ num: s.id, score: s.score ?? 0, ping: s.ping ?? 0, name: s.name || `player ${s.id}`, time: Math.max(0, Math.floor(gameClock() - (s.time ?? 0))), spectator: s.spectator ? 1 : 0, skin: s.skin ?? 'male/grunt' })) } : null),
  isRunning: () => running,
  // the deathmatch cvars: the game running takes the new value at once, the next maps through the session
  setCvar: async (name, value) => { session.cvars[name] = value; if (map && !netGuest()) await db.exec(`UPDATE game SET ${name} = ${value} WHERE id = 1`); },
  // the skill (latched: the next map's): the select shows it, nightmare through its hidden option
  setSkill: (n) => { $('skill').value = String(n); },
  playDemo: (name) => playDemo(name),
  timedemo: (name) => playDemo(name, { timedemo: true }),
  screenshot: () => screenshot(),
  say: (text) => sayText(text),
  messageMode: (team) => messageMode(team),              // (messagemode, messagemode2: the chat prompt up; false without a game)
  // toggleconsole and togglechat (Con_ToggleConsole_f, Con_ToggleChat_f): the console up or down (typed at its line, which Enter closed, it comes
  // back up); togglechat clears the notify lines off the view first, as the function did whatever its name
  toggleConsole: (clearNotify = false) => { if (clearNotify) notify.clearNotify(); if (cmdline.hidden) openConsole(); else closeConsole(); return !cmdline.hidden; },
  setImpulse: (n) => { input.impulse = n; },   // (impulse: the next command's, as IN_Impulse set in_impulse; a joined page's goes with its command)
  // in_restart (IN_Restart_f): the keys, the mouse's samples and the pads read anew; the mouse let go and taken again when a game is up
  inRestart: () => {
    input.restart();
    if (document.pointerLockElement) { quietUnlock = true; document.exitPointerLock?.(); }
    if (running && !menu.active && !demo && cmdline.hidden) canvas.requestPointerLock?.()?.catch?.(() => {});
    return true;
  },
  setSetting: (k, v) => setSetting(k, v),   // (the cvars: name, hand, sensitivity, cl_run, m_pitch, crosshair, s_volume, cd_volume)
  download: (name, text) => downloadText(name, text),   // (writeconfig: config.cfg)
  clearLog: () => { notify.clear(); conlog.textContent = ''; conlog.hidden = true; },   // (clear: the scrollback and the notify lines emptied, Con_Clear_f)
  setLogfile: (on) => setLogfile(on),                     // (logfile: the scrollback to qconsole.log in the file store, downloaded with 0)
  setLogStats: (on) => setLogStats(on),                   // (log_stats: a line a frame to stats.log in the file store, downloaded with 0)
  isPaused: () => paused,                                 // (cl_paused: the pause's state)
  isTimedemo: () => !!demo?.timedemo,                     // (cl_timedemo: a timedemo running)
  dumpLog: (name) => { const lines = notify.log(notify.keep); downloadText(`${name}.txt`, lines.join('\n') + '\n'); return lines.length; },   // (condump: the scrollback as <name>.txt, Con_Dump_f)
  print: (text) => { if (rconOut) rconOut.push(text); notify.add(text, gameClock(), { show: false }); },   // (cmdlist: lines into the scrollback alone; an rcon line's for the guest too)
  // version: the page's version and build (scripts/build.mjs stamps them), the engine package's version, and the engine line (Firebird's version, threads or not)
  version: () => `Firebird Quake 2 ${typeof __VERSION__ === 'string' ? __VERSION__ : 'dev'} build ${typeof __BUILD__ === 'string' ? __BUILD__ : 'dev'}, firebird-wasm ${typeof __FBWASM__ === 'string' ? __FBWASM__ : 'dev'}, ${$('engine').textContent}`,   // eslint-disable-line no-undef
  togglePause: () => { if (netHost() || netGuest() || !running) return null; paused = !paused; return paused; },   // (pause: a single-player game running, as CL_Pause_f allowed)
  // path and dir: the pak in use, its files counted and where it came from (the demo's download, or the picked one the browser keeps)
  // (paks: the search path newest first, FS_Path_f's lines: a later pak over the first, each with its own files)
  pakInfo: () => (pak ? { name: pickedPak ?? 'pak0.pak', files: pak.fileCount, from: pickedPak ? 'picked, kept in the browser' : "the demo's, ./pak/pak0.pak",
    paks: [...pak.layers.map((l) => ({ name: l.name, files: l.pak.files.size })), { name: pakBase ?? pickedPak ?? 'pak0.pak', files: pak.files.size }],
    links: [...pak.links].map(([from, to]) => ({ from, to })) } : null),
  // link (FS_Link_f): a name's start standing for another's, kept for the page's life; an empty `to` drops it. False without a pak
  link: (from, to) => { if (!pak) return false; if (to) pakLinks.set(from.toLowerCase(), to.toLowerCase()); else pakLinks.delete(from.toLowerCase()); pak.link(from, to); return true; },
  // modellist: the models loaded (the MD2s and sprites by name, the full game's monsters on a row without a mesh at size 0) with their size in the pak
  modelList: () => (res ? [...res.models.values()].map((m) => ({ name: m.name, size: pak?.files.get(m.name)?.size ?? 0 })) : []),
  // z_stats: the surfaces the painter holds (each its pixels), the sounds decoded (their samples), the pak (one block), the page's heap where
  // the browser tells it (Chromium's performance.memory); the engine's heap lives in its Worker, out of reach
  memStats: () => {
    const rows = [];
    if (renderer) { let b = 0; for (const s of renderer.surfCache.values()) b += s.data?.length ?? 0; rows.push({ what: 'surfaces built (the painter\'s cache)', blocks: renderer.surfCache.size, bytes: b }); }
    rows.push({ what: 'sounds decoded', blocks: audio.buffers.size, bytes: audio.decodedBytes ?? 0 });
    if (pak) rows.push({ what: `the pak (${pak.files.size} files)`, blocks: 1, bytes: pak.bytes?.byteLength ?? pak.buffer?.byteLength ?? 0 });
    const mem = typeof performance !== 'undefined' ? performance.memory : null;
    if (mem?.usedJSHeapSize) rows.push({ what: 'the page\'s heap in use (the engine\'s is its Worker\'s)', blocks: 1, bytes: mem.usedJSHeapSize });
    return rows;
  },
  // imagelist: the pictures in use (P: the hud's, the menus' through its cache), the wall textures the painter has built (W) and the models' skins (M), with their sizes
  imageList: () => {
    const out = [];
    if (hud) {
      for (const [name, p] of [['conchars', hud.conchars], ['backtile', hud.backtile], ['num_minus', hud.numMinus], ['anum_minus', hud.anumMinus], ...hud.nums.map((p, i) => [`num_${i}`, p]), ...hud.anums.map((p, i) => [`anum_${i}`, p]), ...hud.cache]) if (p) out.push({ kind: 'P', w: p.w, h: p.h, name: `pics/${name}.pcx` });
    }
    if (renderer) for (const [name, t] of renderer.textures) if (t) out.push({ kind: 'W', w: t.w, h: t.h, name: `textures/${name}.wal` });
    if (res) for (const m of res.models.values()) if (m.mdl) m.mdl.skins.forEach((sk, i) => out.push({ kind: 'M', w: sk.w, h: sk.h, name: `${m.name}#${i}` }));
    return out;
  },
  // soundlist: the sounds decoded so far with their size in the pak, L on the ones looping now
  soundList: () => [...audio.buffers.keys()].map((name) => ({ name, size: pak?.files.get(`sound/${name}`)?.size ?? 0, loop: audio.loops.has(name) })),
  // a joined page's game commands (god, give, kill…) go to the host, which runs them for this page's client (Cmd_ForwardToServer)
  forward: (cmd, arg) => { if (!netGuest() || !net.guest?.open) return false; net.guest.sendConsole(cmd, arg); return true; },
  // download (CL_Download_f): a map asked of the host by a joined page, kept beside the pak
  heartbeat: () => heartbeat(true),   // (heartbeat: the listing sent now)
  // setmaster (SV_SetMaster_f): the relays the listing goes to, listed now when public; none given, the ones set (null: a word not a URL)
  setMasters: (words) => {
    if (!words.length) return masters.slice();
    const list = parseMasters(words);
    if (!list) return null;
    masters = list; lastBeat = -Infinity;
    heartbeat(true).catch(() => undefined);
    return list;
  },
  downloadFile: (name) => {
    if (!downloadable(name)) return 'bad';
    if (pak?.has(name)) return 'exists';
    if (!netGuest() || !net.guest?.open) return 'guest-only';
    fetchFromHost(name).catch((err) => setStatus(`Couldn't download ${name}: ${err.message}`, true));
    return 'started';
  },
  rcon: (line) => { if (!netGuest() || !net.guest?.open) return false; net.guest.sendRcon(settings.rconPassword, line); return true; },   // (CL_Rcon_f: the line to the host with rcon_password)
  // the timescale cvar: shown (null leaves it), set (a guest's clock is the host's: the host's timescale rules it)
  setTimescale: (n) => { if (n !== null && n !== undefined) { if (netGuest()) return null; timescale = n; lastTic = performance.now(); } return timescale; },
  // the fixedtime cvar: shown (null leaves it), set (a guest's clock is the host's); the ms owed start over with it
  lightLevel: () => (map && last ? Math.round(150 * lightPoint(map.bsp, last.PX, last.PY, last.VIEW_Z) / 255) : null),   // (cl_lightlevel: R_SetLightLevel's 150 at full light)
  setFixedtime: (n) => { if (n !== null && n !== undefined) { if (netGuest()) return null; fixedtime = n; fixedAcc = 0; lastTic = performance.now(); } return fixedtime; },
  execConfig: () => $('cfg-file').click(),              // (exec: the Config control's picker; its file runs through execText)
  execAutoexec: () => execAutoexec(),                    // (exec autoexec: the kept autoexec.cfg run again; null when none is kept)
  dropAutoexec: () => dropAutoexec(),                    // (unautoexec: the kept one dropped; false when none was)
  hasDemo: (name) => recordings.has(name) || kept.has(name) || pak.has(`demos/${name}.dm2`),
  listDemos: () => ({ pak: pakDemos(), kept: [...new Set([...kept, ...recordings.keys()])].sort() }),
  dropDemo: (name) => dropRecording(name),
  record: (name) => startRecording(name),
  serverRecord: (name) => startRecording(name, { server: true }),   // (serverrecord: SV_ServerRecord_f, every entity in the level; 'guest' on a joined page)
  isServerRecording: () => !!recorder?.server,
  stopRecord: () => stopRecording(),
  isRecording: () => !!recorder,
  setSpectator: (on) => setSpectator(on),
  listPlayers: () => listPlayers(),                      // (players: the game's clients and what drives each; 'guest' on a joined page, null without a game)
  connect: (text) => connectTo(text),                    // (connect <code or offer>: Join with it, as the box and Answer would)
  disconnect: () => disconnect(),                        // (disconnect: Leave; true when this page was in a shared game)
  quit: () => { if (!res) return false; quitGame(); return true; },                 // (quit: Com_Quit's, the quit menu's yes: the game ends for the attract loop)
  killServer: () => { if (!res) return false; disconnect(); quitGame(); return true; },   // (killserver: SV_KillServer_f: a hosted game's guests dropped, the game ended)
  vidRestart: () => vidRestart(),                        // (vid_restart: the painter made anew from the settings)
  sndRestart: () => audio.restart(),                     // (snd_restart: the mixer made anew, the sounds decoded again as they play)
  reconnect: () => (lastConnect ? connectTo(lastConnect) : false),   // (reconnect: Join again with what this page last joined with)
  lastConnect: () => lastConnect,
  // pingservers (CL_PingServers_f): each address book entry's relay asked for its room, the rooms' states and the round trips
  pingServers: async () => Promise.all((settings.addressBook ?? []).filter(Boolean).map(async (entry) => {
    const a = parseAddress(entry, settings.rtcSignal);
    if (!a) return { entry, state: 'an offer text' };
    if (!a.relay) return { entry, state: 'no relay' };
    return { entry, ...(await new SignalClient(a.relay).ping(a.code)) };
  })),
  // M_Init's menu_* commands: the menu opens over the view as the key or the menu's item would open it
  openMenu: (name) => {
    const open = { main: () => menu.main(), game: () => menu.game(), loadgame: () => menu.loadMenu(), savegame: () => menu.saveMenu(), options: () => menu.options(), keys: () => menu.keysMenu(),
      video: () => menu.video(), multiplayer: () => menu.multiplayer(), playerconfig: () => menu.playerConfig(), credits: () => menu.credits(), quit: () => menu.quitMenu(), dmoptions: () => menu.dmOptions(),
      startserver: () => menu.startServer(), joinserver: () => menu.joinServer(), addressbook: () => menu.addressBook() }[name];
    if (!open || !res) return false;
    openMenu(open);
    return true;
  },
  kick: (n) => kickGuest(n),                             // (kick <n>: the guest driving client n dropped; its name, or 'none', 'not-hosting')
  // dumpuser <n>: a client's userinfo as the session keeps it (this page's, a guest's from its connect; a pad's player from its row)
  dumpUser: (n) => {
    if (netGuest()) return 'guest';
    if (!map || !session?.clients?.length || demo) return 'none';
    if (n < 1 || n > MAX_PLAYERS) return 'slot';
    const c = session.clients.find((x) => x.CLIENT === n);
    if (!c) return 'inactive';
    const info = session.userinfo[n];
    return info ? { name: info.name, hand: info.hand, gender: info.gender, msg: info.msg, fov: info.fov, spectator: info.spectator, rate: info.rate, skin: info.skin } : { name: c.NETNAME ?? '', hand: c.HAND ?? 0 };
  },
});
/**
 * Con_MessageMode_f and Con_MessageMode2_f: the chat prompt up over the view ("say:" or "say_team:" under the notify lines,
 * the line typed after it), in a game running; the console, if open, goes. True once it is up.
 */
function messageMode(team) {
  if (!running || !map || demo) return false;
  if (!cmdline.hidden) closeConsole();
  input.clear();
  chat = { team: !!team, text: '' };
  return true;
}
/** Key_Message: Enter says the line (say; say_team for messagemode2), Escape drops it, Backspace takes a character off, a printable key types one (MAXCMDLINE). */
function chatKey(e) {
  if (e.code === 'Escape') { chat = null; return; }
  if (e.code === 'Enter' || e.code === 'NumpadEnter') { const text = chat.text.trim(); chat = null; if (text) sayText(text).catch((err) => console.warn('say:', err.message)); return; }
  if (e.code === 'Backspace') { chat.text = chat.text.slice(0, -1); return; }
  if (typeof e.key === 'string' && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && chat.text.length < 255) chat.text += e.key;
}
/** Con_DrawNotify's prompt: "say:" (or "say_team:") at the line under the notify lines, the text's tail that fits, a blinking cursor. */
function drawChat(r, y) {
  const label = chat.team ? 'say_team:' : 'say:', skip = label.length + 1;
  r.drawString(hud.conchars, label, 8, y);
  const cols = (r.w >> 3) - (skip + 1);
  const text = chat.text.length > cols ? chat.text.slice(chat.text.length - cols) : chat.text;
  r.drawString(hud.conchars, text, skip * 8, y);
  r.drawChar(hud.conchars, 10 + ((performance.now() >> 8) & 1), (text.length + skip) * 8, y);
}
let conDrop = null;   // scr_conspeed: the last drop's { ms } (SCR_RunConsole: the console moved to half the screen at scr_conspeed of it a second)
function openConsole(prefill = '') {
  if (document.pointerLockElement) { quietUnlock = true; document.exitPointerLock?.(); }
  input.clear();
  cmdline.hidden = false;
  cmdline.value = prefill;   // ("say " from the chat key: messagemode)
  // the scrollback: the last lines printed, the lines typed and the answers, under the input line (the download's bar last)
  showConlog();
  con.reset();
  cmdline.focus();
  // scr_conspeed: the console drops from above the view to its place, the half screen at the speed's fraction of the screen a second
  const speed = Number(settings.scrConspeed);
  const ms = speed > 0 ? Math.round(500 / speed) : 0;
  conDrop = { ms };
  if (ms > 0) for (const el of [cmdline, conlog]) if (!el.hidden) el.animate?.([{ transform: 'translateY(-120%)' }, { transform: 'none' }], { duration: ms, easing: 'linear' });
}
/**
 * The console's scrollback: the last lines, and while a download is under way Con_DrawConsole's bar on the bottom line (cls.download:
 * the file's name, the bar, the percentage, `downloadBar` in text). `conBarShown` keeps the last bar the console showed.
 */
let dlNow = null, conBarShown = null;
function showConlog() {
  const lines = notify.log(12);
  if (dlNow) { conBarShown = textBar(downloadBar(dlNow.name, dlNow.percent, Math.max(12, (viewWidth() >> 3) - 2))); lines.push(conBarShown); }
  conlog.textContent = lines.join('\n');
  conlog.hidden = !conlog.textContent;
}
function closeConsole() {
  cmdline.hidden = true;
  conlog.hidden = true;
  canvas.focus();
}
/** Cmd_Say_f: the words to every client's message line, by this client's name; a guest's go to the host to say for it. */
async function sayText(text) {
  const t = String(text ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 150);
  if (!t) return;
  if (netGuest()) { net.guest.sendSay(t); return; }
  if (!map || demo) return;
  await session.say(1, t);
}
cmdline.addEventListener('keydown', async (e) => {
  if (e.key === 'Escape' || e.code === 'Backquote') { e.preventDefault(); closeConsole(); return; }
  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); cmdline.value = con.historyStep(e.key === 'ArrowUp' ? -1 : 1); return; }
  if (e.key === 'Tab') { e.preventDefault(); const done = con.complete(cmdline.value); if (done) cmdline.value = done; return; }
  if (e.key !== 'Enter') return;
  e.preventDefault();
  const line = cmdline.value;
  closeConsole();
  if (line.trim()) notify.add(`]${line}`, gameClock(), { show: false });   // (the line echoed into the scrollback, as the console echoed it)
  await con.submit(line);
});

// ── saved games: the game tables and the unit's other levels, gzipped JSON in localStorage (F6 saves, F9 loads) ─────
/** Save with the comment the slot shows: the level's name after "ENTERING " (the autosave) or the time. */
const writeSave = async (key, autosave) => session.writeSave(key, saveComment(await session.levelName(), autosave));
/** A joined game is the host's to save and load. */
function guestNotice() {
  if (!netGuest()) return false;
  setStatus('A joined game is saved and loaded by its host', true);
  setTimeout(() => setStatus(''), 2000);
  return true;
}
async function saveGame(key = QUICK_KEY) {
  if (!running || !map || guestNotice()) return;
  if (last?.DEAD) { setStatus("Can't savegame while dead!", true); setTimeout(() => setStatus(''), 2000); return; }
  try {
    const size = await writeSave(key, false);
    setStatus(`Game saved (${map.name}, ${(size / 1024).toFixed(0)} KB)`);
    setTimeout(() => { if (statusEl.textContent.startsWith('Game saved')) setStatus(''); }, 2000);
  } catch (err) { console.error(err); setStatus(`Save failed: ${err.message}`, true); }
}
async function loadGame(key = QUICK_KEY, name = null) {
  if (guestNotice()) return;
  const save = await session.readSave(key);
  if (!save) { setStatus(name ? `No such savegame: ${name}` : 'No saved game', true); setTimeout(() => setStatus(''), 2000); return; }
  await loadSaved(save);
}
/**
 * The game as a file, and a file as the game: a save file is what a slot stores (src/savestore.js: the header
 * line, the JSON gzipped and base64'd), so a game moves between browsers, which `localStorage` does not.
 * Download writes the game as it stands, named with the map and the time; Load takes a file and plays it. A slot
 * of the load menu is written as it is stored (`d` on it), named with the slot and its map.
 */
async function downloadSave() {
  if (!running || !map || guestNotice()) return;
  if (last?.DEAD) { setStatus("Can't savegame while dead!", true); setTimeout(() => setStatus(''), 2000); return; }
  try {
    const text = await session.packGame(saveComment(await session.levelName(), false));
    const stamp = new Date().toISOString().slice(0, 16).replace('T', '-').replace(':', '');
    downloadText(`${map.name}-${stamp}.q2sav`, text);
    setStatus(`Game saved as a file (${map.name}, ${(text.length / 1024).toFixed(0)} KB)`);
    setTimeout(() => { if (statusEl.textContent.startsWith('Game saved')) setStatus(''); }, 2000);
  } catch (err) { console.error(err); setStatus(`Save failed: ${err.message}`, true); }
}
function downloadSlot(i) {
  if (guestNotice()) return;
  const slot = session.slotText(i);
  if (!slot) { setStatus('No saved game', true); setTimeout(() => setStatus(''), 2000); return; }
  downloadText(`save${i}-${slot.header.map}.q2sav`, slot.text);
  setStatus(`Slot ${i} saved as a file (${slot.header.map}, ${(slot.text.length / 1024).toFixed(0)} KB)`);
  setTimeout(() => { if (statusEl.textContent.startsWith(`Slot ${i} saved`)) setStatus(''); }, 2000);
}
/** A text downloaded under a name. */
const downloadText = (name, text) => downloadBlob(name, new Blob([text], { type: 'text/plain' }));
function downloadBlob(name, blob) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
// SCR_ScreenShot_f: the view as it stands, downloaded as quakeNN.png, the number counting up this session (Quake took the
// first free name in the screenshots directory, which a download cannot ask for)
let shots = 0;
function screenshot() {
  if (!renderer) return;
  const name = `quake${String(shots++).padStart(2, '0')}.png`;
  canvas.toBlob((blob) => {
    if (!blob) { setStatus('screenshot: the view could not be read', true); return; }
    downloadBlob(name, blob);
    setStatus(`Wrote ${name}`);
    notify.add(`Wrote ${name}`, gameClock(), { show: false });
    setTimeout(() => { if (statusEl.textContent === `Wrote ${name}`) setStatus(''); }, 2000);
  }, 'image/png');
}
async function loadSaveFile(file) {
  if (!file || guestNotice()) return;
  const save = await session.unpackText(await file.text());
  if (!save) { setStatus(`${file.name} is not a saved game of this port`, true); return; }
  if (save.version > SAVE_VERSION) { setStatus(`${file.name} is a saved game of a newer version (${save.version}, this is ${SAVE_VERSION})`, true); return; }
  await loadSaved(save);   // (an older version loads: the columns it lacks take their defaults, the ones the schema has lost are dropped and named)
}
async function loadSaved(save) {
  if (!pak.has(`maps/${save.map}.bsp`)) { setStatus(`The saved game is on ${save.map}, which is not in this pak`, true); return; }
  running = false;
  try {
    beginMap();
    setStatus('Loading the saved game…');
    // the map's geometry and models afresh, then the saved rows, then the unit's other levels as the save left them
    const setup = await session.loadSave(save, { skill: settings.skill, faceVerts: settings.renderer === 'sql' });
    // hosting: the guests keep their clients whatever the save had (the game coop again for a save played alone, a
    // client the save lacks put in at the level's spot), and mapLoaded sends each the map as it is, as a level change does
    if (netHost()) await session.ensureClients(net.guests.map((g) => g.client));
    await mapLoaded(setup);
    const loaded = setup.saveNote ? `Game loaded (${setup.saveNote})` : 'Game loaded';
    setStatus(loaded);
    setTimeout(() => { if (statusEl.textContent === loaded) setStatus(''); }, setup.saveNote ? 5000 : 2000);
    lastTic = performance.now();
    running = true;
  } catch (err) { console.error(err); setStatus(`Load failed: ${err.message}`, true); }
}
input.attach(canvas, window, { locked: () => document.pointerLockElement === canvas, settings: () => settings });
input.onCenterView = () => con.run('centerview').catch((err) => console.error(err));   // (+mlook let go with lookspring on, free look off: IN_CenterView)
canvas.addEventListener('pointerdown', () => { if (anyKey) { const go = anyKey; anyKey = null; go(); } else if (demo && !menu.active) openMenu(() => menu.main()); });
// the keys menu waiting for a key takes a mouse button or the wheel too ("press a key or button"), as KeyBindingFunc took K_MOUSE1
canvas.addEventListener('mousedown', (e) => {
  if (menu.active && menu.current?.grab && MOUSE_KEYS[e.button]) { e.preventDefault(); menu.key(MOUSE_KEYS[e.button]); }
  else if (running && !menu.active && !demo && document.pointerLockElement === canvas && MOUSE_KEYS[e.button]) runBoundLine(MOUSE_KEYS[e.button]);   // (a button bound to a line, under the lock)
});
canvas.addEventListener('wheel', (e) => {
  if (menu.active && menu.current?.grab) { e.preventDefault(); menu.key(e.deltaY > 0 ? 'MWheelDown' : 'MWheelUp'); }
  else if (running && !menu.active && !demo && document.pointerLockElement === canvas) runBoundLine(e.deltaY > 0 ? 'MWheelDown' : 'MWheelUp');
}, { passive: false });
canvas.addEventListener('contextmenu', (e) => e.preventDefault());   // (the right button is a key under the lock, and in the keys menu)
canvas.addEventListener('click', () => {
  if (running && !menu.active && !demo && document.pointerLockElement !== canvas) canvas.requestPointerLock?.()?.catch?.(() => {});
});
// on-screen buttons for touch screens (the halves of the view move and look): fire and jump while held, the next
// weapon, the menu. Shown where the browser reports touch points or a coarse pointer.
const touchBar = $('touch');
if (touchBar) {
  if (navigator.maxTouchPoints > 0 || matchMedia('(pointer: coarse)').matches) touchBar.hidden = false;
  for (const b of touchBar.querySelectorAll('button')) {
    const act = b.dataset.act;
    const press = (on) => {
      if (act === 'fire') input.hold('TouchFire', on);
      else if (act === 'jump') input.hold('Space', on);
      else if (on && act === 'weapon') input.impulse = 12;
      else if (on && act === 'menu') { if (anyKey) { const go = anyKey; anyKey = null; go(); } else if (menu.active) menu.key('Escape'); else if (running) escape(); }
    };
    b.addEventListener('pointerdown', (e) => { e.preventDefault(); b.setPointerCapture?.(e.pointerId); press(true); });
    for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) b.addEventListener(ev, () => press(false));
    b.addEventListener('contextmenu', (e) => e.preventDefault());
  }
}

/**
 * One tic's commands from the input: the first player's (the keys, the mouse, the touches, and the pad in
 * single player) and, in coop or deathmatch, the others' (a pad each, in order, or over the network the guest's
 * commands since the last tic); a pad's Start is the page's Escape either way.
 */
function readInput(tics) {
  const local = session.twoPlayers && !net ? session.nclients : 1;   // the players at this page: past the first, a pad each
  const cmd = input.read(tics, settings, { pad: local === 1 });
  if (input.menuPressed) escape();
  // the pad's Y and Back: the inventory and the help computer of the player the pad drives
  const padPlayer = local > 1 ? 1 : 0;
  if (input.padScreens.inventory) toggleScreen(padPlayer, 'inventory');
  if (input.padScreens.help) toggleScreen(padPlayer, 'help');
  if (netHost()) {
    // the guests' clients, each the commands its guest sent; a client whose guest left stands
    const cmds = [cmd];
    for (let c = 2; c <= session.nclients; c++) cmds.push(net.guests.find((g) => g.client === c)?.host.takeCommand() ?? IDLE_CMD);
    return cmds;
  }
  const cmds = [cmd];
  for (let p = 1; p < local; p++) {
    cmds.push(input.readPad(tics, settings, p - 1));
    // the other pads' Start, Y and Back: the menu, and their players' screens
    const pad = p > 1 ? input.pads[p - 1]?.last : null;
    if (pad) {
      if (pad.pressed.has(BUTTON.START)) escape();
      const s = padScreens(pad);
      if (s.inventory) toggleScreen(p, 'inventory');
      if (s.help) toggleScreen(p, 'help');
    }
  }
  return cmds;
}

/**
 * The view's size for the SQL's frustum (viewcfg) and the painter: the whole screen for one player, the
 * screen split along the middle for two at this page (each view half as high; Quake's fov is horizontal, so
 * the same fov), in four for three or four (a quarter each); a game over the network has one view a page, the
 * guest's the size the host's frustum has.
 */
async function applyView(fov = settings.fov) {
  if (netGuest()) {
    const v = net.guest.map?.view;
    if (v && renderer) { renderer.setSize(v.w, v.h, 1); renderer.backtile = hud?.backtile ?? null; renderer.setViewSize(settings.viewsize); }   // (the viewsize's rectangle within the host's frustum)
    applyUserinfo();   // (the fov is the guest's own: the host's frame for it at the fov it paints with)
    return;
  }
  const views = localViews();
  const cols = views > 2 ? 2 : 1, rows = views > 1 ? 2 : 1;
  // the SQL's frustum is the 3D view's rectangle (SCR_CalcVrect: viewsize percent of the view), the painter's the view with the rectangle in it
  const [vw, vh] = vrectSize(Math.floor(viewWidth() / cols), Math.floor(viewHeight() / rows), settings.viewsize);
  await setView(db, vw, vh, fov);
  if (renderer) { renderer.setSize(viewWidth(), viewHeight(), views); renderer.backtile = hud?.backtile ?? null; renderer.setViewSize(settings.viewsize); }
}
/** The views this page paints: one per client of its own game, one when it hosts (the guest paints its own). */
const localViews = () => (session?.twoPlayers && !netHost() ? session.nclients : 1);

// ── maps ─────────────────────────────────────────────────────────────────
/** Before a map loads: the menus, the help and inventory screens away. */
function beginMap() {
  running = false;
  demo = null;
  chat = null;   // (the chat prompt, if up, goes with the level)
  if (recorder) stopRecording();   // (a recording ends with its level, as the client's did at the disconnect)
  for (const L of lerps) { L.prev = null; L.cur = null; }   // (the frames of the map being left)
  lastPaint = 0;
  notify.clear(); lastMsgTime = null;   // (the prints were the level's; its clock starts over)
  for (const c of centerPrints) c.clear();
  menu.off();
  showHelp = perPlayer(false);
  showInv = perPlayer(false);
  showScores = perPlayer(false);
}
/** A map is in (session.startMap's setup): the renderer and the sound set up from it. */
async function mapLoaded(setup) {
  map = session.map;
  mapSetup = setup;
  await applyView();          // one view or two, as the game (a new one, or a save) has players
  renderer.setResources(res);
  renderer.particles = [];
  tempEnts.clear();
  renderer.setSky(setup.sky);
  renderer.skyRotate = setup.skyRotate;
  renderer.skyAxis = setup.skyAxis;
  audio.setSpeakers(setup.speakers);
  audio.stopLoops();
  audio.playMusic(setup.cdTrack);
  $('mapname').textContent = map.name;
  $('map').value = map.name;
  setup.levelname = await session.levelName();   // (the level's message: a guest's recording writes it as CS_NAME)
  // the guest's page sets itself up from the same (SV_SpawnServer's configstrings, sent at the connect)
  if (netHost()) for (const g of net.guests) g.host.sendMap(mapMessage(setup));
  await clientsChanged();
}
/** The map message a guest sets itself up from (SV_SpawnServer's configstrings): at every map, and at a connect to a game running. */
function mapMessage(setup = mapSetup) {
  return { name: map.name, sky: setup.sky, skyRotate: setup.skyRotate, skyAxis: setup.skyAxis, cdTrack: setup.cdTrack, gravity: setup.gravity, viewCvars: setup.viewCvars,
    speakers: setup.speakers, view: { w: viewWidth(), h: viewHeight(), fov: settings.fov }, nmodels: res.byName.size, levelname: setup.levelname ?? '',
    hostname: settings.hostname || 'noname' };   // (the hostname cvar: the guest's stats line names the host)
}
async function startMap(name, newGame, spawnpoint = null, autosave = true) {
  if (netGuest()) leaveNet();   // a game of this page's own: the joined one is left
  beginMap();
  if (newGame) helpSeen = perPlayer(0);
  setStatus(`Loading ${name} into Firebird…`);
  const t0 = performance.now();
  // the face vertices are only for the SQL-projecting renderer: left out of the load until it is on; a new
  // game has the players the setting says (one, or two to four in coop or deathmatch; with guests connected, as many as
  // they drive, in deathmatch when the select says so and coop otherwise) and the deathmatch cvars, a level change keeps
  // the game's
  const modes = newGame ? { coop: netHost() ? !settings.deathmatch : settings.coop, deathmatch: settings.deathmatch, players: netHost() ? hostClients() : settings.players,
    cvars: { dmflags: settings.dmflags, fraglimit: settings.fraglimit, timelimit: settings.timelimit, cheats: settings.cheats } } : {};
  session.cvars.noareas = settings.mapNoareas ? 1 : 0;   // (map_noareas: taken at each map's load, the collision model's)
  await mapLoaded(await session.startMap(name, { newGame, spawnpoint, skill: settings.skill, faceVerts: settings.renderer === 'sql', noreload: !!settings.svNoreload, ...modes }));   // (sv_noreload: a level come back to spawns fresh)
  console.log(`[firebird-quake2] ${name} loaded in ${(performance.now() - t0).toFixed(0)} ms`);
  setStatus('');
  if (autosave) {
    try { await writeSave(SLOT_KEY(0), true); } catch (err) { console.warn('autosave:', err.message); }
  }
  lastTic = performance.now();
  running = true;
}

// ── the loop ─────────────────────────────────────────────────────────────
function nextFrame() {
  let done = false;
  const go = () => { if (!done) { done = true; frame(); } };
  requestAnimationFrame(go);
  setTimeout(go, 60);
}

// the brush models' frames and angles in the frame being drawn (FRAME_ALL's kind 6)
let brushFrames = new Map();
let brushAngles = new Map();
// src/lerp.js: the last two tics' frames of each view, painted between tics moved by the fraction of the tic gone by
const lerps = perPlayer(() => new FrameLerp());
let lastPaint = 0;
let paints = 0;          // frames painted (the tics are session.frameNo)
let guestGotAt = 0, guestDt = 0.05, guestSentAt = 0;   // a guest: when the host's last frame came and how long it stands for
const netgraph = new Netgraph();   // the netgraph cvar's graph (SCR_DebugGraph): a column a host frame on a joined page
let lastGraphAt = 0;   // timegraph: when the last frame was painted, for its time as a column
let guestLastTic = null;           // the tic of the host's last frame, for the frames that never came between two
// a guest's prediction (src/pmove.js, CL_PredictMovement): the map's clip data, the commands sent and not yet taken by a
// host tic (each numbered), the state run from the last frame's row through them, and the error the last frame corrected
let guestPred = null;   // { cm, seq, cmds: [{ seq, cmd, dt }], st, world, gravity, modelOfFace, error: { dx, dy, dz, at } | null }

async function frame() {
  if (con.pending.length) con.tick().catch((err) => console.error(err));   // (Cbuf_Execute: the lines `wait` held back run at the next frame)
  if (timeRefreshing) { lastTic = performance.now(); nextFrame(); return; }   // (timerefresh holds the game: SCR_TimeRefresh_f ran its frames alone)
  // a demo with the menu over it (the attract loop): the demo plays on behind, the menu drawn over each frame,
  // the pad driving the menu (SCR_UpdateScreen drew the demo's frame, then M_Draw)
  if (demo && running && menu.active && !document.hidden && renderer) {
    try {
      const pad = input.pollPad();
      if (pad) { const mk = padMenuKeys(pad, input.pad.stick); input.pad.stick = mk.stick; for (const key of mk.keys) menu.key(key); }
      if (renderer.views !== 1) renderer.setSize(viewWidth(), viewHeight(), 1);
      await demoFrame(performance.now());
      if (demo && menu.active) { menu.draw(renderer, performance.now()); renderer.present(); }
    } catch (err) { console.error(err); setStatus(`Error: ${err.message}`, true); running = false; }
    nextFrame();
    return;
  }
  // a game shared with guests runs on under the host's menu and pause, and in a hidden tab as far as the browser's timers
  // let it (Quake 2 paused single player alone: SV_Frame ran the game frame unless paused with maxclients 1)
  const shared = netHost();
  if (!running || (!shared && (paused || document.hidden || menu.active))) {
    lastTic = performance.now();
    audio.silenceLoops();
    const pad = input.pollPad();
    if (pad && pad.pressed.size && anyKey) { const go = anyKey; anyKey = null; go(); }
    else if (pad && menu.active) { const mk = padMenuKeys(pad, input.pad.stick); input.pad.stick = mk.stick; for (const key of mk.keys) menu.key(key); }
    else if (pad && paused && pad.pressed.has(BUTTON.START)) paused = false;
    // (the menus and the pause take the whole screen, a split one too: one view, drawn again full size)
    if (renderer && renderer.views !== 1) renderer.setSize(viewWidth(), viewHeight(), 1);
    if (menu.active && renderer && last && !document.hidden) { drawFrame(0, last, null, [], new Float32Array(64), last.TIME_); menu.draw(renderer, performance.now()); renderer.present(); }
    else if (paused && renderer && last) { drawFrame(0, last, null, [], new Float32Array(64), last.TIME_); plaqueDrawn = hud.drawPause(renderer, settings.scrShowpause !== false); renderer.present(); }   // (SCR_DrawPause: the plaque, scr_showpause allowing)
    nextFrame();
    return;
  }
  try {
    const now = performance.now();
    // the tics owed by the wall clock (20 Hz), at most two a frame: a stall is slow motion, never a leap; a frame
    // that owes none paints the last tic's frame again, moved toward the current one (src/lerp.js)
    // (timescale: a tic every TIC_MS / timescale of the wall's; 0.5 is slow motion, 2 twice the pace; fixedtime: the frame owes
    // fixedtime ms whatever the wall says, at most two tics' worth kept, the fraction between tics from what is left)
    let owed, svClamp = null;   // (sv_showclamp: SV_Frame's clamp this frame, said once the frame is known to be this page's own game)
    if (fixedtime > 0) {
      fixedAcc = Math.min(2 * TIC_MS, fixedAcc + fixedtime);
      owed = Math.floor(fixedAcc / TIC_MS);
      fixedAcc -= owed * TIC_MS;
      lastTic = now - fixedAcc / timescale;
    } else {
      owed = Math.floor((now - lastTic) * timescale / TIC_MS);
      if (owed > 2) {
        if (settings.clShowclamp) notify.add(`high clamp ${Math.round((owed - 2) * TIC_MS / timescale)}`, gameClock(), { show: false });   // (cl_showclamp: the wall ahead of the game, the tics past two dropped, as CL_ParseFrame said of its clock)
        svClamp = `sv lowclamp ${Math.round((owed - 2) * TIC_MS / timescale)}`;   // (the game behind the wall past its two tics, the rest dropped)
        owed = 2; lastTic = now - 2 * TIC_MS / timescale;
      } else if (owed === 2) svClamp = 'sv highclamp';   // (a frame running both its tics: the game catching up at its most)
    }

    if (netGuest()) { guestFrame(now); nextFrame(); return; }
    if (demo) { await demoFrame(now); nextFrame(); return; }
    if (svClamp && settings.svShowclamp) notify.add(svClamp, gameClock(), { show: false });
    if (owed === 0) {
      if (lerps[0].frame && settings.renderer !== 'sql' && !document.hidden && paintDue(now)) { paintFrames(now); overlayMenu(); }   // (the SQL-projecting mode paints a tic's frame as it is; cl_maxfps caps the rest)
      nextFrame();
      return;
    }
    const tics = owed;
    if (fixedtime <= 0) lastTic += tics * TIC_MS / timescale;

    let t = performance.now();
    last = await session.tic(...readInput(tics));   // (every client's command: the pads', or the guests')
    // (a new map began loading while the tic ran: this frame is the old map's, and its tables are going)
    if (!running) { nextFrame(); return; }
    for (let p = 0; p < session.clients.length; p++) if (showInv[p]) invItems[p] = await session.inventory(p + 1);
    perf.tic = performance.now() - t;

    if (last.EXIT_KIND === 1 && last.NEXT_MAP) {
      await changeLevel(last.NEXT_MAP);
      nextFrame();
      return;
    }
    if (await session.takeLoadRequest()) openMenu(() => menu.loadMenu());

    t = performance.now();
    // one round trip, decoded (FRAME_ALL in sql/render.sql, decodeFrame in src/session.js); in coop a second
    // for the second player's view (the sounds and effects came with the first: the first player is the
    // listener). The tic's rows say how many clients the game has: a view each; over the network the second
    // view is the guest's, sent to it (the faces as the fast mode lists them: the guest projects them itself).
    const views = netHost() ? 1 : Math.min(MAX_PLAYERS, session.clients.length);
    if (renderer.views !== views) renderer.setSize(viewWidth(), viewHeight(), views);
    const f = await session.frame({ sqlRenderer: settings.renderer === 'sql', client: 1 });
    const more = [];   // the other views' frames, the second client's first (a map that began loading meanwhile ends the frame)
    for (let c = 2; c <= views && running; c++) more.push(await session.frame({ sqlRenderer: settings.renderer === 'sql', client: c }));
    if (netHost()) {
      for (const g of [...net.guests]) {   // (a guest may leave during a query: the list is this frame's)
        const row = session.clients.find((c) => c.CLIENT === g.client);
        if (!row || !running) continue;
        const gf = await session.frame({ sqlRenderer: false, client: g.client, boxes: true });   // (the boxes about it: its prediction clips against them)
        const inv = g.host.wantInv ? await session.inventory(g.client) : null;
        // SV_CheckTimeouts: a guest silent past the timeout cvar is dropped, every message line told ("timed out"), its page told the reason
        if (silentPast(g.host, Number(settings.timeout) || 0)) { timedOut(g); continue; }
        if (g.host.open && last.TIC % 20 === 0) g.host.sendPing();   // (a ping a second: the round trip on the score board, as the server's ping was)
        if (g.host.open) g.host.sendFrame({ ...row, SCORES: scoreRows() }, gf, { sounds: f.sounds, fx: f.fx, dt: tics * 0.05, inv, monsters: session.standInMonsterIds(gf.ents) });
      }
    }
    if (!running) { nextFrame(); return; }
    if (recorder) await recordFrame(last, f);
    const { faces, ents, sounds, fx, loops } = f;
    if (f.speakers) audio.setSpeakersOn(f.speakers);
    perf.faces = performance.now() - t;
    perf.rows = faces.length + more.reduce((n, m) => n + m.faces.length, 0);
    const listener = { x: last.PX, y: last.PY, z: last.VIEW_Z, yaw: last.YAW };
    if (sounds.length) audio.playEvents(sounds, listener);
    audio.setLoops(loops);
    audio.update(listener);
    if (fx.length) tempEnts.add(fx, last.TIME_, renderer);

    // this tic's frames become the current ones (the last tic's the previous), and are painted at the fraction gone by
    lerps[0].push(last, f);
    more.forEach((m, i) => lerps[i + 1].push(session.clients[i + 1] ?? last, m));
    if (!document.hidden && (settings.renderer === 'sql' || paintDue(now))) { paintFrames(now); overlayMenu(); }   // (a shared game's host hidden tics on and paints nothing; cl_maxfps caps the fast mode)
    // the frame's spare time marks the cluster the player is heading into (premark_ahead), so the
    // crossing is a switch of slot and not a hitch; a call that finds nothing to do (0.6 ms in the page, 1.1 threaded)
    // is not made again while the player stands still, but once a second
    if (perf.tic + perf.faces + perf.draw < 30) await session.premark();
  } catch (err) {
    console.error(err);
    setStatus(`Error: ${err.message}`, true);
    running = false;   // the game stops on an error; the loop idles on, so a new map (the select, a load) plays again
  }
  nextFrame();
}

/**
 * Every view painted once from its last two tics' frames (src/lerp.js), moved toward the current one by the
 * fraction of the tic gone by at `now`; the first view's angles take the turn the input holds, not yet sent
 * with a tic, so looking around is immediate. The particles run by the real time since the last paint.
 */
/** A shared game's host in a menu: the menu drawn over the frame just painted (the game goes on behind, as a server's did). */
function overlayMenu() {
  if (menu.active && renderer && netHost()) { menu.draw(renderer, performance.now()); renderer.present(); }
}
function paintFrames(now) {
  const t = performance.now();
  const dt = lastPaint ? Math.min(0.1, Math.max(0, (now - lastPaint) / 1000)) : 0.05;
  lastPaint = now;
  const exact = settings.renderer === 'sql';
  const frac = netGuest() ? (now - guestGotAt) / (guestDt * 1000) : (now - lastTic) * timescale / TIC_MS;
  const f0 = Math.max(0, Math.min(1, frac));
  const cur = lerps[0].cur.row;
  const time = cur.TIME_ - (exact ? 0 : (1 - f0) * 0.05);   // the clock between the two tics
  renderer.runParticles(dt, time);
  const views = renderer.views;
  for (let v = 0; v < views; v++) {
    const L = lerps[v];
    if (!L.frame) continue;
    const predicted = v === 0 && netGuest() ? guestView(now) : null;
    const turn = predicted ? { view: predicted } : v === 0 && !netGuest() ? { yaw: input.mouseYaw, pitch: input.mousePitch } : {};
    const s = L.at(frac, turn, exact);
    brushFrames = L.frame.brushFrames; brushAngles = s.brushAngles;
    drawFrame(v, s.row, s.faces, s.ents, L.frame.styles, time, dt);
  }
  if (views === 3) renderer.clearView(3);   // (the fourth quarter stays black)
  paints++;
  perf.draw = performance.now() - t;
  updateStats();
}

/**
 * A guest's frame: its command goes to the host every frame (the turning keys scaled by the fraction of a tic
 * since the last), and the newest frame the host sent is painted as the page paints its own (the sounds at this
 * player's ear, the effects and particles run here), moved between the host's last two by the time since it came.
 */
function guestFrame(now) {
  const frameTics = guestSentAt ? Math.min(2, (now - guestSentAt) / TIC_MS) : 1;
  guestSentAt = now;
  const [cmd] = readInput(frameTics);
  const g = net?.guest;
  if (!g?.open) return;
  // CL_CheckTimeout: the host silent past cl_timeout, this page leaves ("Server connection timed out.", as the kicked page stands for a key)
  if (silentPast(g, Number(settings.clTimeout) || 0)) { g.kicked = 'Server connection timed out'; g.close(); return; }
  const seq = guestPred ? ++guestPred.seq : undefined;
  g.sendCommand(cmd, { inv: showInv[0], seq });
  if (net?.guest !== g) return;   // (a channel closing under the send closes the link at once, its close handler dropping the game: a kick, the host gone)
  const got = g.take();
  if (!map) return;
  if (got) {
    last = got.row;
    const f = got.frame;
    if (f.speakers) audio.setSpeakersOn(f.speakers);
    const listener = { x: last.PX, y: last.PY, z: last.VIEW_Z, yaw: last.YAW };
    if (f.sounds.length) audio.playEvents(f.sounds, listener);
    audio.setLoops(f.loops);
    audio.update(listener);
    if (f.fx.length) tempEnts.add(f.fx, last.TIME_, renderer);
    if (showInv[0]) invItems[0] = got.inv;
    lerps[0].push(last, f);
    if (recorder) recordFrame(last, f);   // (a recording on a joined page: the host's frames as the client recorded the server's)
    // CL_AddNetgraph: a column a frame (the tics the host skipped between two are the frames dropped, one that came past
    // twice its time is late, the ping the column's height), when the netgraph cvar is on
    if (settings.netgraph) {
      const tics = Math.round(guestDt / 0.05) || 1;
      const dropped = guestLastTic != null && Number.isFinite(last.TIC) ? Math.max(0, last.TIC - guestLastTic - tics) : 0;
      const late = guestGotAt > 0 && now - guestGotAt > 2 * guestDt * 1000 + 50;
      if (late && settings.clShowclamp) notify.add(`low clamp ${Math.round(now - guestGotAt - guestDt * 1000)}`, gameClock(), { show: false });   // (cl_showclamp: a host frame past its time, the guest's clock held back)
      netgraph.frame({ dropped, late, ping: ownPing() ?? 0 });
    }
    guestLastTic = Number.isFinite(last.TIC) ? last.TIC : null;
    guestGotAt = now; guestDt = got.dt || 0.05;
    perf.tic = 0; perf.faces = 0; perf.rows = f.faces.length;
    guestAck(got, now);
  }
  if (seq !== undefined) guestPredict(cmd, frameTics, seq);
  if (lerps[0].frame && paintDue(now)) paintFrames(now);   // (cl_maxfps caps a guest's paints too)
}
/** Input.read's usercmd array as pmove's command. */
const cmdOf = (c) => ({ fwd: c[1], side: c[2], yawd: c[3], pitchd: c[4], jump: c[6], run: c[7] });
/**
 * CL_PredictMovement: a host frame came with the newest command its tic took. The commands up to it are done
 * with; the state is the frame's row run through the ones after it (the host's brush models where the frame
 * has them: the faces' entities and their origins, the angles the frame carries; the box entities about the
 * guest, the monsters and the other clients, as the frame carries them). Where the new state lands away from where the prediction
 * had it, the difference is the prediction error, faded out over the next tenth of a second
 * (CL_CheckPredictionError, V_CalcRefdef's prediction_error) so the correction glides instead of snapping.
 * A dead or frozen player is painted where the host has it.
 */
function guestAck(got, now) {
  const p = guestPred;
  if (!p) return;
  const row = got.row;
  // cl_predict 0: no prediction, the frames painted as they come (CL_PredictMovement's early return); chasing: the view is the host's, PM_FREEZE
  if (!settings.clPredict || row.DEAD || row.INTERMISSION || row.VX == null || row.CHASE) { p.st = null; p.cmds = []; p.error = null; return; }
  const before = p.st ? { x: p.st.x, y: p.st.y, z: p.st.z } : null;
  p.cmds = p.cmds.filter((c) => c.seq > got.ack);
  const solids = [], seen = new Set();
  for (const r of got.frame.faces) {
    if (r.length !== 5 || !r[1] || seen.has(r[1])) continue;
    seen.add(r[1]);
    const mi = p.modelOfFace[r[0]];
    if (mi > 0) solids.push({ model: mi, origin: [r[2], r[3], r[4]], angles: got.frame.brushAngles.get(r[1]) ?? [0, 0, 0] });
  }
  p.world = { solids, boxes: got.frame.boxes ?? [], gravity: p.gravity, view: p.view };
  const st = stateFromRow(row);
  for (const c of p.cmds) pmove(p.cm, st, c.cmd, c.dt, p.world);
  p.st = p.cmds.length ? st : null;
  if (before && p.st) {
    const dx = before.x - st.x, dy = before.y - st.y, dz = before.z - st.z;
    p.error = Math.hypot(dx, dy, dz) < 640 && (dx || dy || dz) ? { dx, dy, dz, at: now } : null;   // (farther is a teleport: no glide)
    if (dx || dy || dz) {
      // CL_CheckPredictionError's count, and with cl_showmiss its line: the frame's tic and the deltas summed in eighths of a unit, as Quake's shorts had them
      p.misses = (p.misses ?? 0) + 1;
      if (settings.clShowmiss) notify.add(`prediction miss on ${row.TIC}: ${Math.round((dx + dy + dz) * 8)}`, gameClock());
    }
  } else p.error = null;
}
/** The command just sent, run ahead on the predicted state (its own turn and its share of a tic). */
function guestPredict(cmd, tics, seq) {
  const p = guestPred;
  if (!p || !settings.clPredict) return;   // (cl_predict 0: the command goes, nothing runs ahead)
  const c = { seq, cmd: cmdOf(cmd), dt: tics * 0.05 };
  p.cmds.push(c);
  if (p.st) pmove(p.cm, p.st, c.cmd, c.dt, p.world ?? { gravity: p.gravity, view: p.view });
  else if (last && !last.DEAD && !last.INTERMISSION && last.VX != null) { p.st = stateFromRow(last); pmove(p.cm, p.st, c.cmd, c.dt, p.world ?? { gravity: p.gravity, view: p.view }); }
}
/** The guest's view now: the predicted state's, with what is left of the last correction's error added back. */
function guestView(now) {
  const p = guestPred;
  if (!p?.st?.view) return null;
  const v = p.st.view;
  if (!p.error) return v;
  const k = Math.max(0, 1 - (now - p.error.at) / 100);
  if (k <= 0) { p.error = null; return v; }
  return { ...v, x: v.x + p.error.dx * k, y: v.y + p.error.dy * k, z: v.z + p.error.dz * k, viewZ: v.viewZ + p.error.dz * k };
}

const sprite = (name) => res.models.get(res.byName.get(name))?.spr;
const model = (name) => res.models.get(res.byName.get(name))?.mdl;

// ── a demo played (src/demo.js): CL_PlayDemo_f's attract loop over the demo's map, loaded as a game's ─────────
// ── recording (src/record.js): the game's frames written as the server's messages, a .dm2 Quake 2 plays ─────
/**
 * CL_Record_f: from here on, each tic's row and frame go to a recorder set up for this map (its checksum, sky and
 * CD track as the server's configstrings, the brush models by name, the recording client's entity). A joined
 * page records the frames the host sends it, as the client recorded the server's: the map message gives the
 * sky, the track and the level's name, the brush models are named by their faces as the frames show them, and
 * its own entity is in no frame (the view's client is left out of its frame), so none is named.
 */
async function startRecording(name, { server = false } = {}) {
  if (recorder || !running || !map || demo) return;
  const guest = netGuest();
  if (server && guest) return 'guest';   // (SV_ServerRecord_f is the server's: a joined page runs none)
  const playerEnt = guest ? 0 : (await db.query('SELECT ent_id FROM player WHERE id = 1')).rows[0]?.ENT_ID ?? 0;
  const brushNames = guest ? new Map() : new Map((await db.query("SELECT e.id, m.name FROM ents e JOIN models m ON m.id = e.model_id WHERE m.kind = 'B' AND m.name STARTING WITH '*'", [], { rowMode: 'array' })).rows);
  const setup = guest ? net.guest.map : mapSetup ?? {};
  // (the game's clients, each with its name, skin and entity, as SV_ServerRecord_f wrote every configstring; a joined
  // page's from the host, with its own number, playernum + 1)
  const gl = guest ? net.guest.clients : await gameClients();
  const clients = gl.length ? Array.from({ length: Math.max(...gl.map((c) => c.n)) }, (_, i) => gl.find((c) => c.n === i + 1) ?? {}) : null;
  const rec = new DemoRecorder({ clients, client: guest ? net.guest.client ?? 1 : 1, map: map.name, res, bsp: map.bsp, mapBytes: pak.get(`maps/${map.name}.bsp`), setup, playerEnt, brushNames,
    levelname: guest ? setup.levelname ?? '' : await session.levelName(), fov: viewFov(), netname: settings.name || 'player', skin: settings.skin,
    // (a body a client left, on the player model: what noteStandIns found no monster, the host's monsters list on a guest)
    isBody: (id) => (netGuest() ? !net.guest.standInMonsters?.has(Number(id)) : session.standInMonsters.get(Number(id)) === false) });
  recorder = { name, rec, server, pe: playerEnt };
  setStatus(`${server ? 'Server recording' : 'Recording'} to ${name}.dm2`);
  setTimeout(() => { if (/^(Server recording|Recording) to/.test(statusEl.textContent)) setStatus(''); }, 2500);
  return 'started';
}
/**
 * One tic to the recorder: the brush models' places go with it (a frame's faces carry them only in the fast mode,
 * which a guest's frames are: there each brush model is named by its faces the first time they show).
 */
async function recordFrame(row, f) {
  const r = recorder;
  try {
    if (netGuest()) {
      const mof = guestPred?.modelOfFace;
      if (mof) for (const face of f.faces) if (face.length === 5 && face[1] && !r.rec.brushNames.has(face[1]) && mof[face[0]] > 0) r.rec.brushNames.set(face[1], `*${mof[face[0]]}`);
      r.rec.frame(row, f);
      return;
    }
    if (r.server) { const ents = await session.levelEnts(r.pe); await session.noteStandIns(ents); r.maxEnts = Math.max(r.maxEnts ?? 0, ents.length); f = { ...f, ents }; }   // (serverrecord: every entity in the level)
    if (!r.rec.due(row)) { r.rec.frame(row, f); return; }
    const brushes = (await db.query('SELECT e.id, e.x, e.y, e.z, e.pitch, e.yaw, e.roll, e.frame, e.effects FROM ents e WHERE e.mkind = \'B\'', [], { rowMode: 'array' })).rows;
    // (each client's weapon and whether it is dead: the weapon in its hand, modelindex2)
    const weapons = new Map((await db.query('SELECT p.ent_id, p.weapon, e.deadflag FROM player p JOIN ents e ON e.id = p.ent_id', [], { rowMode: 'array' })).rows.map(([id, w, d]) => [id, [w, d > 0]]));
    if (recorder === r) r.rec.frame(row, f, { brushes, weapons });
  } catch (err) { console.error(err); setStatus(`Recording failed: ${err.message}`, true); recorder = null; }
}
/** CL_Stop_f: the file downloads as <name>.dm2 and stays in the Demo select for this session. */
function stopRecording() {
  const r = recorder;
  if (!r) return;
  recorder = null;
  const bytes = r.rec.finish();
  keepRecording(r.name, bytes);
  try {
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: `${r.name}.dm2` });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  } catch (err) { console.error(err); }
  const left = r.rec.dropped ? `, ${r.rec.dropped} entities left out of a full block` : '';
  setStatus(`Recorded ${r.name}.dm2: ${r.rec.frames} frames (${(bytes.length / 1024).toFixed(0)} KB)${left}`);
  setTimeout(() => { if (statusEl.textContent.startsWith('Recorded ')) setStatus(''); }, 3000);
}

/**
 * A recording is in hand (just made, or opened from a file): into the Demo select, and kept across reloads where
 * there is an IndexedDB (src/demostore.js), the same name replacing the earlier one.
 */
function keepRecording(name, bytes) {
  recordings.set(name, bytes);
  kept.add(name);
  if (![...$('demo').options].some((o) => o.value === name)) { $('demo').append(new Option(`${name} (recorded)`, name)); $('demo').parentElement.hidden = false; }
  demoStore.put(name, bytes).catch((err) => console.warn('the recording is not kept:', err.message));
}
/** A recording dropped (`deldemo <name>`): from the select, this session and the store; the pak's demos stay. */
async function dropRecording(name) {
  if (!recordings.has(name) && !kept.has(name)) return false;
  recordings.delete(name);
  kept.delete(name);
  await demoStore.remove(name).catch((err) => console.warn('demostore:', err.message));
  if (!pak.has(`demos/${name}.dm2`)) { [...$('demo').options].find((o) => o.value === name)?.remove(); if (demo?.name === name) $('demo').value = ''; }
  return true;
}
/** A .dm2 opened from a file: read as the pak's are, kept under the file's name (cleaned as `record` cleans one), and played. */
async function openDemoFile(file) {
  if (!file) return;
  const name = file.name.toLowerCase().replace(/\.dm2$/, '').replace(/[^a-z0-9_-]/g, '') || 'demo';
  const bytes = new Uint8Array(await file.arrayBuffer());
  const parsed = parseDemo(bytes);   // (throws on anything that is not a demo)
  if (!parsed.frames.length) throw new Error(`${file.name} has no frames`);
  keepRecording(name, bytes);
  await playDemo(name);
}
/** The pak's demos (demos/*.dm2) by name: the demo pak's q2demo1, the full game's three. */
const pakDemos = () => pak.list('demos/', '.dm2').map((n) => n.slice(6, -4));
/** A demo's bytes: one in hand by that name, else one kept from an earlier load (read now), else the pak's. */
async function demoBytes(name) {
  if (recordings.has(name)) return recordings.get(name);
  if (kept.has(name)) {
    const bytes = await demoStore.get(name).catch((err) => { console.warn('demostore:', err.message); return null; });
    if (bytes) { recordings.set(name, bytes); return bytes; }
  }
  return pak.has(`demos/${name}.dm2`) ? pak.get(`demos/${name}.dm2`) : null;
}
/**
 * Play `demos/<name>.dm2`: its map loaded as for a new game, the game's own models hidden, then the recording's
 * frames. `withMenu` brings the main menu up over it (the attract loop at the start, and the menu kept across the
 * loop's next demo). A key, a click or the pad brings the menu up; the demo's end plays the pak's next.
 */
const DEMO_FRAME = 0.1;   // a recording's frames are a tenth of a second apart (the server's 10 Hz)
let lastTimedemo = null;  // { name, frames, seconds, report }: the last timedemo's figures
/** The demo played, with the main menu over it (the attract loop), or as a timedemo (CL_Timedemo_f: a frame a painted frame, the figures at the end). */
async function playDemo(name, { withMenu = false, timedemo = false } = {}) {
  const bytes = await demoBytes(name);
  if (!bytes) { setStatus(`no demo "${name}" in this pak`, true); setTimeout(() => setStatus(''), 2500); return; }
  const parsed = parseDemo(bytes);
  const mapName = parsed.map.replace(/^maps\//, '').replace(/\.bsp$/, '');
  if (!parsed.frames.length || !pak.has(`maps/${mapName}.bsp`)) { setStatus(`the demo's map ${mapName} is not in this pak`, true); return; }
  if (net) leaveNet();   // a demo plays on a page alone
  if (document.pointerLockElement) { quietUnlock = true; document.exitPointerLock?.(); }   // the mouse is free: nothing to look with
  beginMap();
  setStatus(`Loading ${mapName} for the demo…`);
  await mapLoaded(await session.startMap(mapName, { newGame: true, skill: settings.skill, faceVerts: settings.renderer === 'sql', coop: false, deathmatch: false }));
  await session.demoBegin();
  // (a brush model's sounds come from its box's middle, as the client placed them: the map's bounds for its '*N')
  const player = new DemoPlayer(parsed, { modelId: (n) => demoModelId(res, n), brushBounds: (n) => map.bsp.models[Number(n.slice(1))] ?? null });
  demo = { name, player, time: 0, at: performance.now(), frames: parsed.frames.length, cprint: null, msg: null, timedemo: timedemo ? { start: performance.now(), frames: 0 } : null };
  $('mapname').textContent = `${mapName} (${timedemo ? 'timedemo' : 'demo'} ${name})`;
  if ([...$('demo').options].some((o) => o.value === name)) $('demo').value = name;
  setStatus('');
  running = true;
  if (withMenu) openMenu(() => menu.main());
}
/**
 * The attract loop (CL_Disconnect's "d1": the demos one after another with the main menu over them, where Quake 2
 * started and went back to after a game): the pak's first demo with the main menu; a pak without demos starts a game.
 */
async function attract() {
  const demos = pakDemos();
  if (!demos.length) return startMap(session.firstMap(), true);
  await playDemo(demos[0], { withMenu: true });
}
/** A demo's end: the pak's next (the loop's "nextserver": d1, d2, d3, round again), the menu staying up if it was. */
function nextDemo() {
  const d = demo, demos = pakDemos();
  if (!d || !demos.length) return;
  const next = demos[(demos.indexOf(d.name) + 1) % demos.length];
  playDemo(next, { withMenu: menu.active }).catch((err) => setStatus(err.message, true));
}
/** A timedemo's end (CL_DemoCompleted): the frames painted and the seconds they took reported, a new game as after a demo stopped. */
function timedemoDone(d) {
  const seconds = (performance.now() - d.timedemo.start) / 1000;
  const report = `${d.timedemo.frames} frames, ${seconds.toFixed(1)} seconds: ${(d.timedemo.frames / Math.max(seconds, 1e-3)).toFixed(1)} fps`;
  lastTimedemo = { name: d.name, frames: d.timedemo.frames, seconds, report };
  demo = null;
  $('demo').value = '';
  startMap(session.firstMap(), true).then(() => { setStatus(report); notify.add(report, gameClock(), { show: false }); }).catch((err) => setStatus(err.message, true));
}
/** The Demo select put back to none: the demo gives way to a new game. */
function stopDemo() {
  if (!demo) return;
  demo = null;
  $('demo').value = '';
  startMap(session.firstMap(), true).catch((err) => setStatus(err.message, true));
}
/**
 * One display frame of the demo: the clock moves by the real time (at most a fifth of a second: a hidden tab
 * does not skip ahead), the view and the entities are the recording's at that time, the faces come from the SQL
 * for that view (session.demoFrame), the frames reached since the last call play their sounds, effects and prints.
 */
async function demoFrame(now) {
  const d = demo;
  // a timedemo steps a frame of the recording a painted frame, whatever the wall clock says (CL_Timedemo_f's cl.time)
  const dt = d.timedemo ? (d.timedemo.frames ? DEMO_FRAME : 0) : fixedtime > 0 ? fixedtime / 1000 : Math.min(0.2, Math.max(0, now - d.at) / 1000) * timescale;   // (timescale and fixedtime: the demo's clock too)
  d.at = now;
  d.time += dt;
  if (d.timedemo) d.timedemo.frames++;
  const st = d.player.at(d.time);
  // the end: the last frame reached and the clock past it (the fraction past the last frame is 0, never 1: the old
  // test stood on the last frame for ever, and the attract loop never went on to the next demo)
  if (d.player.finished && d.time >= d.player.duration) { if (d.timedemo) timedemoDone(d); else nextDemo(); return; }
  const pad = input.pollPad();
  if (pad && pad.pressed.size && !menu.active) { openMenu(() => menu.main()); return; }
  let t = performance.now();
  const f = await session.demoFrame(st.view, st.brushes);
  if (demo !== d) return;   // (stopped while the query ran: this frame is nobody's)
  perf.tic = 0;
  perf.faces = performance.now() - t;
  perf.rows = f.faces.length;
  last = demoRow(st);
  const listener = { x: last.PX, y: last.PY, z: last.VIEW_Z, yaw: last.YAW };
  const { rows, fx } = d.player.soundRows(st.events, st.frame, st.view, undefined, settings.clFootsteps !== false);   // (the entities' events among them: a footstep, cl_footsteps allowing)
  if (rows.length) audio.playEvents(rows, listener);
  audio.setLoops(st.loops);
  audio.update(listener);
  const effects = [...st.events.fx, ...fx];
  if (effects.length) tempEnts.add(effects, d.time, renderer);
  t = performance.now();
  renderer.runParticles(dt, d.time);
  brushFrames = f.brushFrames; brushAngles = f.brushAngles;
  drawFrame(0, last, f.faces, st.ents, st.lights, d.time, dt);
  perf.draw = performance.now() - t;
  updateStats();
}
/**
 * The demo's player state as the page's Q2_TIC row: the view, the stats the status bar reads (STAT_HEALTH, STAT_AMMO,
 * STAT_ARMOR with its icon, the selected and the picked-up item by their icons, the timer, the help icon), the gun in
 * hand with its frame and angles as the server sent them, the blend, and the prints of the frames reached.
 */
function demoRow(st) {
  const d = demo, v = st.view, s = v.stats, dm = d.player.demo;
  const image = (i) => (i > 0 ? dm.images[i] ?? '' : '');
  const itemByIcon = (icon) => (icon ? Math.max(0, ITEMS.findIndex((it) => it && it[1] === icon)) : 0);
  const gunName = v.gunindex > 0 ? dm.models[v.gunindex] ?? '' : '';
  const weapon = Number(Object.keys(WEAPONS).find((k) => WEAPONS[k].view === gunName) ?? 0);
  const armorIcon = image(s[4]);
  // the prints: a centerprint for scr_centertime seconds (2.5, the row's; drawFrame's clock agrees), a console print at the top for 3 s (con_notifytime)
  for (const cp of st.events.centerprints) d.cprint = { text: cp.replace(/\n+$/, ''), until: d.time + Number(settings.scrCentertime ?? 2.5) };
  for (const [level, text] of st.events.prints) if (level >= 1) d.msg = { text: text.replace(/\n+$/, ''), until: d.time + 3 };
  const row = {
    CLIENT: 1, TIME_: d.time, PX: v.x, PY: v.y, PZ: v.z, VIEW_Z: v.viewZ, YAW: v.yaw, PITCH: v.pitch, ROLL: v.roll,
    HEALTH: s[1], ARMOR: ARMOR_ICONS.includes(armorIcon) ? s[5] : 0, ARMOR_TYPE: Math.max(0, ARMOR_ICONS.indexOf(armorIcon)),
    POWER_ARMOR: armorIcon === 'i_powershield' ? 1 : 0, CELLS: armorIcon === 'i_powershield' ? s[5] : 0,
    WEAPON: weapon, GUN_MODEL: gunName, GUNFRAME: v.gunframe, GUN_OLDFRAME: v.gunOldframe, GUN_BACKLERP: v.gunBacklerp, GUN_ANGLES: st.ps.gunAngles, BLEND: v.blend,
    INV_SEL: itemByIcon(image(s[6])), PICKUP_ITEM: itemByIcon(image(s[7])),
    TIMER_ICON: Math.max(0, TIMER_ICONS.indexOf(image(s[9]))), TIMER: s[10], HELP_CHANGED: s[11] ? 1 : 0,
    DMG_TIME: s[15] & 1 ? d.time : -10, BONUS_TIME: -10, DMG_TAKE: 0, DMG_SAVE: 0,
    WATERLEVEL: v.rdflags & 1 ? 3 : 0, WATERTYPE: 0, INTERMISSION: st.ps.pmType === 4 ? 1 : 0, DEAD: 0, DEATHMATCH: 0,
    CPRINT: d.cprint && d.cprint.until > d.time ? d.cprint.text : null, MSG: d.msg && d.msg.until > d.time ? d.msg.text : null, MSG_TIME: d.msg?.until ?? 0,
    BOBTIME: 0, XYSPEED: 0, DUCKED: 0, DEMO: 1,
  };
  if (weapon && WEAPONS[weapon].ammo) row[WEAPONS[weapon].ammo.toUpperCase()] = s[3];
  return row;
}

// ── leaving a level: what the server did with the map string (SV_Map; src/levels.js) ─────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let nextServer = '';   // the nextserver cvar: what follows the picture or the cinematic playing (a map string's "+" part), read and set at the console
/**
 * SV_Map's work with a map string (src/levels.js): a picture or a cinematic, then what follows it (the nextserver cvar
 * holds it meanwhile, as SV_Map set it), the next map, or the end. `keep` is SV_GameMap_f's way (an exit's, the gamemap
 * word's): the level running kept aside with the unit's flags (session.leave, the players carried); without it (the map
 * word's, SV_Map_f) the string starts a new game, the unit's levels forgotten.
 */
async function changeLevel(target, keep = true) {
  const kept = keep && running && map;
  const c = kept ? await session.leave(target) : parseChangeMap(target);
  const after = () => { const next = nextServer || c.then; nextServer = ''; return next ? changeLevel(next, keep) : endGame(); };
  if (c.kind === 'pic' && pak.has(`pics/${c.map}`)) {
    if (netHost()) for (const g of net.guests) g.host.sendPic(`pics/${c.map}`);
    nextServer = c.then ?? '';
    await showPicture(`pics/${c.map}`);
    return after();
  }
  if (c.kind === 'cinematic' && pak.has(`video/${c.map}`)) {
    if (netHost()) for (const g of net.guests) g.host.sendCin(`video/${c.map}`);
    nextServer = c.then ?? '';
    await playCinematic(`video/${c.map}`);
    return after();
  }
  if (c.kind !== 'map') return after();   // a cinematic the pak lacks, a demo: not played
  if (!pak.has(`maps/${c.map}.bsp`)) {
    setStatus(`${c.map} is not in this pak`);
    await sleep(2500);
    return endGame();
  }
  drawLoadingPlaque();   // (SCR_DrawLoading: the plaque over the last frame while the next level loads)
  await startMap(c.map, !kept, c.spawn);
}

/** A full-screen picture with its own palette (the ss_pic server state), until a key after a second. */
async function showPicture(file) {
  running = false;
  setStatus('');
  const p = loadPcx(pak.get(file));
  renderer.drawPicFull(p);
  renderer.present(null, p.palette);
  await new Promise((resolve) => setTimeout(() => { anyKey = resolve; }, 1000));
}

/**
 * SCR_PlayCinematic: the file's frames at fourteen a second in their own palette, its sound as raw samples, until
 * the end or a key, a click or the pad (SCR_FinishCinematic); no game runs meanwhile (the cinematic server state).
 * A frame the page was too slow for is read for its sound and not drawn. The host's guest plays its own copy
 * (sendCin) and stops when the next map comes.
 */
async function playCinematic(file) {
  return playCinematicFrom(pak.get(file), file);
}
async function playCinematicFrom(bytes, file) {
  running = false;
  setStatus('');
  let reader;
  try { reader = new CinReader(bytes); } catch (err) { console.warn(`[firebird-quake2] ${file}: ${err.message}`); return; }
  const player = new CinPlayer(reader);
  const t0 = performance.now();
  let lastFrame = -1;
  await new Promise((resolve) => {
    let done = false;
    const finish = () => { if (done) return; done = true; anyKey = null; cinematic = null; audio.stopRaw(); resolve(); };
    cinematic = { file, player, frame: -1, finish };
    anyKey = finish;
    const step = () => {
      if (done) return;
      const i = player.frameIndex((performance.now() - t0) / 1000);
      let f = null;
      for (let k = lastFrame + 1; k <= i; k++) {
        const g = player.frameAt(k);
        if (!g) break;
        audio.playRaw(g.samples, reader.rate, reader.sampleWidth, reader.channels);
        f = g; lastFrame = k;
      }
      if (player.finished && i > lastFrame) { finish(); return; }
      if (f) { renderer.drawPicFull({ w: reader.width, h: reader.height, data: f.image }); renderer.present(null, f.palette); cinematic.frame = lastFrame; }
      requestAnimationFrame(step);
    };
    step();
  });
}

/** The game is over (the demo's last exit, a guest's host gone): the attract loop, as Quake 2 went back to it. */
async function endGame() {
  await attract();
}

/**
 * One view painted: `which` is 0 for the top (or whole) screen, 1 for a split screen's bottom; `last` the
 * client's Q2_TIC row the view belongs to (the page's `last` for the first player).
 */
/** The view's forward, right and up as AngleVectors gave them (cl.v_forward, v_right, v_up), for the test rings. */
function viewAxes(view) {
  const yaw = (view.yaw * Math.PI) / 180, pitch = (view.pitch * Math.PI) / 180;
  const sy = Math.sin(yaw), cy = Math.cos(yaw), sp = Math.sin(pitch), cp = Math.cos(pitch);
  return { fwd: [cp * cy, cp * sy, -sp], right: [sy, -cy, 0], up: [sp * cy, sp * sy, cp] };
}
const at = (view, a, f, r, u = 0) => [view.x + a.fwd[0] * f + a.right[0] * r + a.up[0] * u, view.y + a.fwd[1] * f + a.right[1] * r + a.up[1] * u, view.z + a.fwd[2] * f + a.right[2] * r + a.up[2] * u];
/** V_TestEntities: 32 models in four columns 64 apart, 128 on, in place of the player model (the first model with a mesh here). */
function testEntities(view, axes) {
  const model = [...res.models.values()].find((m) => m.kind === 'M' && m.mdl);
  if (!model) return [];
  const rows = [];
  for (let i = 0; i < 32; i++) {
    const [x, y, z] = at(view, axes, 64 * Math.floor(i / 4) + 128, 64 * ((i % 4) - 1.5));
    rows.push([0, model.id, 0, 0, x, y, z, 0, 0, 0, 0, 0, 'M', 0, 0, 0]);
  }
  return rows;
}
/** V_TestLights: 32 lights laid out as the entities, each 200 units (the colours are the 8-bit painter's one). */
function testLights(view, axes) {
  const lights = [];
  for (let i = 0; i < 32; i++) { const [x, y, z] = at(view, axes, 64 * Math.floor(i / 4) + 128, 64 * ((i % 4) - 1.5)); lights.push({ x, y, z, r: 200, c: 1 }); }
  return lights;
}
/** V_TestParticles: MAX_PARTICLES (4096) particles a quarter unit on along the view, in an 8 by 8 spread of 4 units, colour 8. */
function testParticles(view, axes) {
  const ps = [];
  for (let i = 0; i < 4096; i++) { const [x, y, z] = at(view, axes, i * 0.25, 4 * ((i & 7) - 3.5), 4 * (((i >> 3) & 7) - 3.5)); ps.push({ x, y, z, vx: 0, vy: 0, vz: 0, color: 8, die: Infinity, type: 'still' }); }
  return ps;
}
function drawFrame(which, last, faces, ents, styles, time, dt = 0.05) {
  const r = renderer;
  const view = { x: last.PX, y: last.PY, z: last.VIEW_Z, yaw: last.YAW, pitch: last.PITCH, roll: last.ROLL ?? (last.DEAD ? 40 : 0), fov: viewFov() };
  // V_RenderView's tests and switches: cl_testentities, cl_testlights and cl_testparticles add their rings about the eye (V_TestEntities,
  // V_TestLights, V_TestParticles), cl_testblend a blend; cl_add_entities 0 leaves the entities out (the brush models and the view
  // weapon with them, as r_numentities 0 did), cl_add_lights 0 the dynamic lights, cl_add_particles 0 the particles, cl_add_blend 0 the blend
  const axes = viewAxes(view);
  if (settings.clTestentities) ents = ents.concat(testEntities(view, axes));
  r.dlights = settings.clAddLights === false ? [] : tempEnts.lights(ents, time).concat(settings.clTestlights ? testLights(view, axes) : []);
  const drawEnts = settings.rDrawentities && settings.clAddEntities !== false;
  // RDF_UNDERWATER: the eye in water, slime or lava draws the view into the 320×240 warp buffer and warps it up
  const underwater = last.WATERLEVEL >= 3 && !last.INTERMISSION && settings.swWaterwarp !== false;   // (sw_waterwarp 0: the view under water drawn as above it)
  // cl_stereo (V_RenderView's two eyes): the 3D view drawn once for each eye, moved half cl_stereo_separation along the view's right, the
  // left eye's kept for present to put its red under the right eye's green and blue; the 2D over both, once
  let particles = r.particles;
  const draw3D = (view) => {
  if (underwater) r.beginUnderwater();
  r.beginFrame(view);
  const tWorld = performance.now();
  if (faces && (settings.rDrawworld || drawEnts)) {
    const frames = new Map();
    for (const [id, [f, eff]] of brushFrames) frames.set(id, entityFrame(f, eff, time));
    // r_drawworld 0 leaves the world's faces out, r_drawentities 0 the brush models' (the SQL-projecting rows name the entity last)
    const rows = settings.rDrawworld && drawEnts ? faces
      : faces.filter((row) => ((settings.renderer === 'sql' ? row[9] : row[1]) ? drawEnts : settings.rDrawworld));
    if (settings.renderer === 'sql') r.drawFaces(rows, styles, time, frames);
    else r.drawFaceList(rows, styles, time, frames, brushAngles);
  }
  perf.world = performance.now() - tWorld;   // (r_dspeeds: the world's faces)
  const tEnts = performance.now();
  const bsp = map.bsp;
  perf.ents = ents.length;
  for (const e of drawEnts ? ents : []) {   // (r_drawentities 0: R_DrawEntitiesOnList skipped; cl_add_entities 0: none to list)
    const [, mid, frame, skin, x, y, z, pitch, yaw, roll, effects, alpha, kindRaw] = e;
    const kind = String(kindRaw).trim();
    // (a model the pak lacks has a row and no mesh: the player model's stand-in draws in its place, src/standin.js; the rest are skipped)
    const sub = res.models.has(mid) ? null : kind === 'M' ? standIn(res, mid) : null;
    const m = res.models.get(mid) ?? (sub ? { mdl: sub.mdl } : null);
    if (!m) continue;
    if (kind === 'M') {
      // R_LightPoint at the origin, with the dynamic lights (a projectile's own light makes it bright); items glow
      const light = lightPoint(bsp, x, y, z);
      const spin = effects & 1 ? (time * 100) % 360 : 0;   // EF_ROTATE items spin
      // (a row that carries the frame it left and the blend toward this one, from the lerp or the demo: the pose between)
      // (the actor by his own runs, a client or a body by the player's: the session knows which, a guest is told by its host)
      const monster = demo ? false : netGuest() ? net.guest.standInMonsters?.has(Number(e[0])) : session.standInMonsters.get(Number(e[0]));   // (a demo's numbers are not the game's ids: its clients by the player's runs)
      const subFrame = sub && (monster ? sub.monsterFrame : sub.frame);
      r.drawAlias(m.mdl, sub ? subFrame(frame) : frame, sub ? standInSkin(skin, frame, !!monster) : skin, [x, y, z], [pitch, yaw + spin, roll], light,
        { time, alpha: alpha === 1, dlight: dlightAt(r.dlights, x, y, z), glow: (e[13] & 4) !== 0, oldFrame: sub && e[14] != null ? subFrame(e[14]) : e[14], backlerp: settings.rLerpmodels ? e[15] ?? 0 : 0 });   // (r_lerpmodels 0: no blend)
      if (effects & 8) r.particles.push({ x, y, z, vx: 0, vy: 0, vz: 0, color: 0xe0 + (Math.random() * 4 | 0), die: time + 0.05, type: 'still' });   // the blaster bolt's glow
      if (effects & 16) r.spawnParticles('gunshot', x, y, z, 2, [0, 0, 0], 0xe0 + 8);   // rocket smoke
    } else if (kind === 'S') {
      r.drawSprite(m.spr, Math.floor(time * 10) % Math.max(1, m.spr.frames.length), [x, y, z], 255, effects & 128 ? true : false);
    }
  }
  // the temporary entities: beams, the parasite's tongue, the explosions (src/effects.js); the particles were
  // run once for the frame
  perf.epoly = performance.now() - tEnts;   // (r_dspeeds: the models and the sprites)
  const tFx = performance.now();
  tempEnts.draw(r, bsp, time);
  particles = settings.clAddParticles === false ? [] : settings.clTestparticles ? r.particles.concat(testParticles(view, axes)) : r.particles;   // (cl_add_particles 0: none; cl_testparticles: the ring too)
  if (particles !== r.particles) { const own = r.particles; r.particles = particles; r.drawParticles(); r.particles = own; } else r.drawParticles();
  perf.fx = performance.now() - tFx;   // (r_dspeeds: the temporary entities and the particles)
  // the weapon in hand (depth hack: drawn over everything near); none at the intermission
  // (a demo's row names the gun model, its frame and its angles as the server sent them: ps.gunindex, gunframe, gunangles)
  // (the hand: a left-hander's gun is drawn mirrored, a centre-hander's not at all, as ref_soft and ref_gl had hand 1 and 2)
  const wp = WEAPONS[last.WEAPON];
  const gunName = last.GUN_MODEL ?? wp?.view;
  if (!last.DEAD && !last.INTERMISSION && gunName && last.HAND !== 2 && drawEnts && settings.clGun !== false) {   // (r_drawentities 0, cl_add_entities 0 and cl_gun 0: no view weapon, as CL_AddViewWeapon had them)
    const vm = res.models.get(res.byName.get(gunName));
    if (vm) {
      // SV_CalcGunOffset: the gun sways with the walk cycle and lags behind turns of the view (the delta over a
      // tenth of a second, at most 45 degrees); it sits at the eye, which already carries the view's bob
      const bt = (last.BOBTIME ?? 0) * (last.DUCKED ? 4 : 1), bfs = Math.abs(Math.sin(bt * Math.PI)), xys = last.XYSPEED ?? 0;
      let gr = xys * bfs * 0.005, gy = xys * bfs * 0.01;
      if (Math.floor(bt) & 1) { gr = -gr; gy = -gy; }
      let gp = xys * bfs * 0.005;
      if (last.GUN_ANGLES) [gp, gy, gr] = last.GUN_ANGLES;
      else if (gunPrev[which]) {
        const lag = (a, b) => { let d = a - b; if (d > 180) d -= 360; if (d < -180) d += 360; d *= 0.1 / Math.max(dt, 0.05); return Math.max(-45, Math.min(45, d)); };
        const dy = lag(gunPrev[which].yaw, last.YAW);
        gr += 0.1 * dy; gy += 0.2 * dy; gp += 0.2 * lag(gunPrev[which].pitch, last.PITCH);
      }
      gunPrev[which] = { yaw: last.YAW, pitch: last.PITCH };
      // the gun: RF_MINLIGHT, lit from the eye (CL_AddViewWeapon)
      const light = lightPoint(bsp, last.PX, last.PY, last.VIEW_Z);
      r.zb.fill(0, 0, r.w * r.h);
      // its frame with the one it stepped from and the blend (CL_AddViewWeapon's backlerp): the demo's as the server sent them
      const [gframe, gold, gbl] = last.GUNFRAME != null ? [last.GUNFRAME, last.GUN_OLDFRAME ?? last.GUNFRAME, last.GUN_BACKLERP ?? 0] : viewFrameLerp(vm.mdl, last, time);
      // gun_x, gun_y and gun_z (SV_CalcGunOffset's development tools): the gun moved along the view's right, forward and down
      const gx = Number(settings.gunX) || 0, gyo = Number(settings.gunY) || 0, gz = Number(settings.gunZ) || 0;
      const { fwd: vf, right: vr, up: vu } = r.view;
      const org = [last.PX, last.PY, last.VIEW_Z];
      if (gx || gyo || gz) for (let i = 0; i < 3; i++) org[i] += vf[i] * gyo + vr[i] * gx - vu[i] * gz;
      r.drawAlias(vm.mdl, gframe, 0, org, [-(last.PITCH + gp), last.YAW + gy, (last.ROLL ?? 0) + gr], light,
        { near: 1, time, minlight: true, dlight: dlightAt(r.dlights, last.PX, last.PY, last.VIEW_Z), mirror: last.HAND === 1, oldFrame: gold, backlerp: settings.rLerpmodels ? gbl : 0 });
    }
  }
  // ... warped (D_WarpScreen) onto the screen; the status bar is drawn over that
  if (underwater) r.warpScreen(time);
  };
  const stereo = !!settings.clStereo && which === 0 && r.views === 1;
  let eye3D = null;
  if (stereo) {
    const half = (Number(settings.clStereoSeparation) || 0) / 2, yr = (view.yaw * Math.PI) / 180;
    const eye = (s) => ({ ...view, x: view.x + Math.sin(yr) * s, y: view.y - Math.cos(yr) * s });   // (along the view's right, beginFrame's)
    draw3D(eye(half));
    r.stereoLeft = r.fb.slice();
    draw3D(eye(-half));
    eye3D = r.fb.slice();
  } else { if (which === 0) r.stereoLeft = null; draw3D(view); }

  // 2D: the status bar (with the help icon blinking while there is news on the help computer; at the
  // intermission too, as SCR_DrawStats drew it over the frozen view with no layout in single player), and this
  // player's help computer or inventory when it is up
  last.HELP_ICON = (last.HELP_CHANGED ?? 0) > helpSeen[which] && Math.floor(time * 10) & 8;
  last.FOV = viewFov();
  last.CROSSHAIR = settings.crosshair;
  hud.draw(r, last, time);
  // the deathmatch score board: asked for (F1, Back), and at the intermission for everyone (MoveClientToIntermission)
  if (showScores[which] || (last.DEATHMATCH && last.INTERMISSION)) hud.drawScores(r, scoreRows(), last.CLIENT, time);
  else if (showHelp[which]) hud.drawHelp(r, last);
  else if (showInv[which] && !last.DEAD) hud.drawInventory(r, invItems[which], last.INV_SEL, performance.now() / 1000);
  // SCR_DrawCenterString: the row's centre print, for scr_centertime seconds from when it came (the clock in src/notify.js)
  centerPrints[which].see(last.CPRINT ?? null, time);
  const cprint = centerPrints[which].text(time);
  if (cprint) hud.drawCenter(r, cprint, Math.floor(r.h * 0.3));
  // Con_DrawNotify for the first view: the last prints at the top, a line each, three seconds; another view its one line
  if (which === 0) {
    noteMessage(last);
    const lines = notify.lines(last.TIME_);
    lines.forEach((s, i) => r.drawString(hud.conchars, s, 8, 8 + i * 8));
    if (chat) drawChat(r, 8 + lines.length * 8);   // (the chat prompt under them, as Con_DrawNotify drew it)
  }
  else if (last.MSG) r.drawString(hud.conchars, last.MSG, 8, 8);
  if (last.DEAD) hud.drawCenter(r, session.twoPlayers || net ? 'You died\n\npress fire or jump' : 'You died\n\npress fire', Math.min(60, r.h >> 2));
  if (which === 0) {
    // SCR_DebugGraph for timegraph (a frame's time as a column, cls.frametime × 300, colour 0); SCR_DrawDebugGraph's band along the bottom
    // of the view with debuggraph, timegraph or a joined page's netgraph, laid out by graphheight, graphscale and graphshift
    if (settings.timegraph) { const nowG = performance.now(); if (lastGraphAt) netgraph.add(Math.min(1000, nowG - lastGraphAt) / 1000 * 300, 0); lastGraphAt = nowG; } else lastGraphAt = 0;
    if ((settings.netgraph && netGuest()) || settings.debuggraph || settings.timegraph) {
      const scale = Number(settings.graphscale);
      netgraph.draw(r, { height: Number(settings.graphheight) || 32, scale: Number.isFinite(scale) ? scale : 1, shift: Number(settings.graphshift) || 0 });
    }
  }
  // the palette blend: damage, bonus, powerups, water (a demo's row carries the server's ps.blend as it was)
  let tint = null;
  const since = time - last.DMG_TIME;
  if (last.BLEND) tint = last.BLEND[3] > 0 ? [last.BLEND[0] * 255, last.BLEND[1] * 255, last.BLEND[2] * 255, last.BLEND[3]] : null;
  else if (since >= 0 && since < 0.5 && (last.DMG_TAKE || last.DMG_SAVE)) {
    const a = Math.min(0.6, (last.DMG_TAKE * 0.03 + last.DMG_SAVE * 0.01) * (1 - since / 0.5) + 0.1);
    tint = [255, 0, 0, a];
  } else if (time - last.BONUS_TIME >= 0 && time - last.BONUS_TIME < 0.4) tint = [215, 186, 69, 0.25 * (1 - (time - last.BONUS_TIME) / 0.4)];
  else if (last.QUAD) tint = [0, 0, 255, 0.2];
  else if (last.INVINCIBLE) tint = [255, 255, 0, 0.3];
  else if (last.ENVIRO) tint = [0, 255, 0, 0.2];
  else if (last.WATERLEVEL >= 3) tint = last.WATERTYPE & 8 ? [255, 80, 0, 0.6] : last.WATERTYPE & 16 ? [0, 25, 5, 0.6] : [0, 40, 100, 0.4];
  if (settings.clTestblend) tint = [255, 128, 64, 0.5];   // (V_TestBlend: 1, 0.5, 0.25 at half)
  if (settings.clAddBlend === false) tint = null;          // (cl_add_blend 0: no blend)
  if (which === 0) frameInfo = { ents: drawEnts ? ents.length : 0, dlights: r.dlights.length, particles: particles.length, tint };
  if (which === 0 && settings.logStats) statsLog.add(`${frameInfo.ents},${frameInfo.dlights},${frameInfo.particles},${Math.round(perf.draw)}`);   // (log_stats: CL_Frame's line a frame, the painter's last time)
  // SCR_DrawNet's turtle at the view's corner once three frames in a row took a tenth of a second or more (scr_showturtle), the first view's
  if (which === 0) turtleDrawn = hud.drawTurtle(r, dt, !!settings.scrShowturtle, r.vr.x, r.vr.y);
  // (cl_stereo: what the 2D drew over the right eye's view goes over the left eye's too, so the status bar and the prints are grey, not cyan)
  if (eye3D) { const L = r.stereoLeft, fb = r.fb; for (let i = 0; i < fb.length; i++) if (fb[i] !== eye3D[i]) L[i] = fb[i]; }
  r.present(tint, null, which);
}
const gunPrev = perPlayer(null);     // each view's angles of the last frame (the gun's lag)

let fpsT = performance.now(), fpsN = 0, fps = 0;
function updateStats() {
  fpsN++;
  const now = performance.now();
  if (now - fpsT > 500) { fps = (fpsN * 1000) / (now - fpsT); fpsT = now; fpsN = 0; }
  const sum = (k) => net.guests.reduce((n, g) => n + g.host[k], 0);
  const link = netGuest() ? ` · joined${net.guest.map?.hostname ? ` ${net.guest.map.hostname}` : ''}: ${net.guest.frames} frames from the host${ownPing() != null ? `, ping ${ownPing()} ms` : ''}`
    : netHost() ? ` · hosting: ${sum('sentFrames')} frames sent${net.guests.length > 1 ? ` to ${net.guests.length} guests` : ''}${sum('droppedFrames') ? `, ${sum('droppedFrames')} dropped` : ''}${sum('heldFrames') ? `, ${sum('heldFrames')} held` : ''}`
    : demo ? ` · demo ${demo.name}: frame ${demo.player.played + 1} of ${demo.frames}` : '';
  const rec = recorder ? ` · recording ${recorder.name}: ${recorder.rec.frames} frames (${(recorder.rec.size / 1024).toFixed(0)} KB)` : '';
  statsEl.textContent = `${fps.toFixed(1)} fps · q2_tic ${perf.tic.toFixed(0)} ms · frame queries ${perf.faces.toFixed(0)} ms (${perf.rows} rows) · raster ${perf.draw.toFixed(0)} ms · ${renderer.particles.length} particles${link}${rec}`;
  // r_speeds: the frame's figures on the console's line, as R_RenderFrame printed "ms, wpoly, epoly" (once a second here, not every frame)
  if (settings.rSpeeds && performance.now() - rSpeedsAt > 1000) {
    rSpeedsAt = performance.now();
    notify.add(`${(perf.faces + perf.draw).toFixed(0)} ms, ${perf.rows} wpoly ${perf.ents ?? 0} epoly (q2_tic ${perf.tic.toFixed(0)} ms)`, gameClock());
  }
  // r_dspeeds: the painter's times in detail (once a second here), as R_RenderFrame printed its "ms"s under it: the world's faces, the
  // models and the sprites, the temporary entities and the particles, the rest (the view weapon, the status bar, the present)
  if (settings.rDspeeds && performance.now() - rDspeedsAt > 1000) {
    rDspeedsAt = performance.now();
    const w = perf.world ?? 0, e = perf.epoly ?? 0, f = perf.fx ?? 0;
    notify.add(`${w.toFixed(1)} ms world, ${e.toFixed(1)} ms ents, ${f.toFixed(1)} ms fx, ${Math.max(0, perf.draw - w - e - f).toFixed(1)} ms rest`, gameClock());
  }
  // sw_aliasstats (R_PrintAliasStats, once a second here): the polygon models drawn, and their triangles; sw_reportsurfout ("Short %d surfaces"):
  // the surfaces built after the painter's cache overflowed in the frame, when any did
  if (settings.swAliasstats && performance.now() - aliasStatsAt > 1000) {
    aliasStatsAt = performance.now();
    notify.add(`${String(renderer.aliasDrawn).padStart(3)} polygon models drawn, ${renderer.aliasTris} triangles`, gameClock());
  }
  if (settings.swReportsurfout && renderer.surfShort > 0 && performance.now() - surfOutAt > 1000) {
    surfOutAt = performance.now();
    notify.add(`Short ${renderer.surfShort} surfaces`, gameClock());
  }
  // host_speeds: a frame's times as Qcommon_Frame printed "all, sv, gm, cl, rf" (once a second here): the whole, the server frame outside
  // the game (none: the SQL tic is the game), the game (the tic), the client outside the painter (the frame query), the painter
  if (settings.hostSpeeds && performance.now() - hostSpeedsAt > 1000) {
    hostSpeedsAt = performance.now();
    const p3 = (n) => String(Math.round(n)).padStart(3);
    notify.add(`all:${p3(perf.tic + perf.faces + perf.draw)} sv:${p3(0)} gm:${p3(perf.tic)} cl:${p3(perf.faces)} rf:${p3(perf.draw)}`, gameClock());
  }
}

// ── a game over the network (src/net.js): this page hosts one, or joins one ───────────────────────
// The offer and the answer are texts the players pass each other (Pages is static: there is no signalling
// server); the texts are the session descriptions with their candidates, gzipped and base64'd. With a relay of
// the player's own set (rtc_signal at the console: scripts/signal.mjs), the host publishes its offer there and
// shows a four-letter code, the guest types the code, and the answer goes back the same way.
const netEl = { panel: $('net'), help: $('net-help'), text: $('net-text'), go: $('net-go'), state: $('net-state') };
let netStage = null;   // 'offer' (hosting: the guest's answer goes in the box), 'code' (hosting through the relay), 'join' (the host's offer or code does)
let hostCode = null;   // the code this page published its offers under at the relay: kept for the session, so Host again keeps it and a guest's reconnect finds it
/**
 * Master_Heartbeat and Master_Shutdown: while this page hosts through the relay with public 1, its serverinfo is listed at the relay under
 * its code, sent again every HEARTBEAT_SECONDS (300, as Quake's) or at once when `force` (heartbeat, a new map, a guest in or out); off
 * (public 0, Leave), the listing is taken off. Returns 'sent', 'not public', 'not hosting' or the relay's error.
 */
const HEARTBEAT_SECONDS = 300;
let lastBeat = -Infinity, beatListed = null, lastBeatInfo = null;   // (beatListed: the relays and the code listed, to take off)
let masters = [];   // SV_SetMaster_f's: the relays the listing goes to (none set: rtc_signal's, the offers' own)
async function withdrawListing() {
  if (!beatListed) return;
  const was = beatListed; beatListed = null;
  await Promise.all(was.relays.map((r) => new SignalClient(r).withdraw(was.code)));
}
/**
 * CL_PingServers_f's masters' answer: the public games listed at the masters (setmaster's, else rtc_signal's relay), each pinged at
 * the relay its room is at, kept for the join server menu: [{ code, relay, hostname, mapname, clients, maxclients, state }].
 */
let publicList = [];
async function refreshPublic() {
  const from = masters.length ? masters : settings.rtcSignal ? [String(settings.rtcSignal).replace(/\/+$/, '')] : [];
  const seen = new Set(), out = [];
  for (const r of from) {
    const list = await new SignalClient(r).servers().catch(() => []);
    for (const s of list) {
      const relay = s.info?.relay ?? r, key = `${relay} ${s.code}`;
      if (seen.has(key) || s.code === hostCode && net?.role === 'host') continue;   // (this page's own game left out)
      seen.add(key);
      out.push({ code: s.code, relay, hostname: s.info?.hostname ?? 'noname', mapname: s.info?.mapname ?? '?', clients: s.info?.clients ?? 0, maxclients: s.info?.maxclients ?? 4 });
    }
  }
  const rows = out.slice(0, 8);
  await Promise.all(rows.map(async (g) => { g.state = (await new SignalClient(g.relay).ping(g.code)).state; }));
  publicList = rows;
  return rows;
}
async function heartbeat(force = false) {
  const relay = signalRelay();
  if (!settings.public || net?.role !== 'host' || !hostCode || !relay) {
    await withdrawListing();
    return !settings.public ? 'not public' : 'not hosting';
  }
  if (!force && performance.now() - lastBeat < HEARTBEAT_SECONDS * 1000) return 'sent';
  lastBeat = performance.now();
  const si = (await con.host.serverInfo().catch(() => null)) ?? {};
  // (relay: where the code's room is, so a listing at another master can be joined)
  const info = { hostname: settings.hostname || 'noname', mapname: si.mapname ?? map?.name ?? '', clients: 1 + (net?.guests?.length ?? 0), maxclients: MAX_PLAYERS,
    needpass: si.needpass ?? 0, deathmatch: si.deathmatch ?? 0, coop: si.coop ?? 0, relay: relay.base };
  const to = masters.length ? masters : [relay.base];
  if (beatListed && (beatListed.code !== hostCode || beatListed.relays.some((r) => !to.includes(r)))) await withdrawListing();   // (a master no longer named: its listing off)
  const sent = await Promise.all(to.map((r) => new SignalClient(r).announce(hostCode, info).then(() => null, (err) => `${r}: ${err.message}`)));
  const failed = sent.filter(Boolean);
  beatListed = { relays: to.filter((r, i) => !sent[i]), code: hostCode }; lastBeatInfo = info;
  if (!beatListed.relays.length) beatListed = null;
  return failed.length === to.length ? failed.join('; ') : 'sent';
}
setInterval(() => { if (settings.public || beatListed) heartbeat().catch(() => undefined); }, 10000);   // (the heartbeat's clock: due every 300 s, a public 0 taken off within ten)
let lastConnect = '';  // what this page last joined with (a code or an offer text): reconnect at the console joins it again
const signalRelay = () => (settings.rtcSignal ? new SignalClient(settings.rtcSignal) : null);
/** The address book (the menu's, in the settings): an entry joined by code goes first, once, the last one off past nine. */
function rememberAddress(entry) {
  const book = (settings.addressBook ?? []).filter((e) => e && e !== entry);
  settings.addressBook = [entry, ...book].slice(0, ADDRESS_BOOK);
  saveSettings();
}
function netState(msg, error = false) {
  netEl.state.textContent = msg;
  netEl.state.classList.toggle('error', error);
}
function netPanel(help, text, go) {
  netEl.panel.hidden = false;
  netEl.help.textContent = help;
  netEl.text.value = text;
  netEl.go.textContent = go;
  netEl.go.hidden = !go;
  netEl.panel.scrollIntoView?.({ block: 'nearest' });   // (from the menu, the view is at the top and the panel below the controls)
  if (text) { netEl.text.focus(); netEl.text.select(); }
}
/**
 * Host: the offer is made, shown to be copied; the guest's answer comes back into the box. Hosting already, with
 * a guest or two connected, Host makes an offer for the next one (up to three guests: four clients), the game
 * going on; an offer not yet answered is replaced.
 */
async function hostGame() {
  if (!res) return;
  if (net?.role !== 'host') leaveNet();
  if (net && net.guests.length >= MAX_GUESTS) { netState(`hosting: ${MAX_GUESTS} guests is the most`, true); return; }
  try {
    netState('making the offer…');
    net?.offer?.peer.close();
    const peer = new Peer({ iceServers: iceServers(settings.rtcIce) });
    if (net) net.offer = { peer }; else net = { role: 'host', guests: [], offer: { peer } };
    const offer = await peer.offer();
    if (net?.offer?.peer !== peer) return;
    const relay = signalRelay();
    if (relay) {
      // through the relay: the offer under a code the host tells the other player; the answer comes back by itself
      netState('publishing the offer at the relay…');
      const code = await relay.publish(offer, hostCode);   // (under the code this page had, so a guest's reconnect finds it)
      if (net?.offer?.peer !== peer) { relay.drop(code); return; }
      net.offer.code = code;
      hostCode = code;
      if (settings.public) heartbeat(true).catch(() => undefined);   // (public 1: the game listed at the relay as it is hosted)
      netStage = 'code';
      netPanel(`Tell the ${net.guests.length ? 'next' : 'other'} player the code ${code} (they type it after Join); the game starts when their answer comes.`, code, null);
      netState(`code ${code}: waiting for the answer${net.guests.length ? ` (${guestsState()})` : ''}`);
      const answer = await relay.waitAnswer(code, { stopped: () => net?.offer?.peer !== peer });
      if (net?.offer?.peer !== peer) return;
      relay.drop(code);
      if (!answer) throw new Error(`no answer came for the code ${code}: Host again`);
      await hostAccept(peer, answer);
      return;
    }
    netStage = 'offer';
    netPanel(`Send this offer to the ${net.guests.length ? 'next' : 'other'} player (copy it), then paste their answer here and press Connect.`, offer, 'Connect');
    netState(`offer made: waiting for the answer${net.guests.length ? ` (${guestsState()})` : ''}`);
  } catch (err) { console.error(err); netState(err.message, true); if (net?.role === 'host' && !net.guests.length) leaveNet(); else if (net) { net.offer?.peer.close(); net.offer = null; } }
}
/** Host: the guest's answer accepted; the guest's client put into a new game, or into the game running. */
const lastConnects = new Map();   // sv_reconnect_limit: each guest name's last connect (ms), SV_DirectConnect's lastconnect
async function hostAccept(peer, text) {
  netState('connecting…');
  await peer.accept(text);
  const link = await peer.ready;
  if (net?.offer?.peer !== peer) return;
  net.offer = null;
  netStage = null;
  const g = { client: freeClient(), peer, host: new HostLink(link) };
  net.guests.push(g);
  // (SV_DirectConnect: every slot taken or a zombie still, "Server is full.")
  if (g.client == null) { g.refused = true; g.host.sendKick('Server is full.'); setTimeout(() => guestLeft(g), 300); netState('a guest was refused: every client is taken or a zombie still', true); return; }
  paused = false;   // (a shared game does not pause)
  g.host.onClose = () => guestLeft(g);
  // the guest's name and hand are its client's (ClientUserinfoChanged), now and with every map
  g.host.onInfo = (info) => {
    if (!net?.guests.includes(g)) return;
    // SV_DirectConnect and ClientConnect: a guest without the host's password (a watcher without the spectator password) is refused, told why
    if (g.refused) return;
    // (sv_reconnect_limit: the connect, a guest's first userinfo, not a later change; the names' times kept across Host and Leave)
    // (maxspectators: the other clients watching now; a guest past the limit is refused at its connect, and a joined one asking to watch
    // later is kept a player and told, spectator_respawn's)
    const watching = Object.entries(session.userinfo).filter(([c, i]) => Number(c) !== g.client && i?.spectator).length;
    const full = spectatorRefusal(info, watching, settings.maxspectators ?? 4);
    if (full && g.joined) { info = { ...info, spectator: 0 }; if (g.host.open) g.host.sendPrint(full); }
    const why = connectRefusal(info, settings) ?? (g.joined ? null : full ?? reconnectRefusal(info.name, lastConnects, performance.now(), Number(settings.svReconnectLimit) || 0));
    if (why) {
      // (the channel closes a moment after the reason is sent, so the guest's page reads it before the close; a kick's does the same)
      g.refused = true;
      if (g.host.open) g.host.sendKick(why);
      setTimeout(() => guestLeft(g), 300);
      return;
    }
    g.joined = true;
    session.setUserinfo(g.client, info).then(clientsChanged).catch((err) => console.warn('userinfo:', err.message));
  };
  g.host.onSay = (text) => { if (net?.guests.includes(g) && map && !demo) session.say(g.client, text).catch((err) => console.warn('say:', err.message)); };
  // the guest's game commands run here for its client (the answer goes to its message line, as player_command prints it)
  g.host.onConsole = (cmd, arg) => { if (net?.guests.includes(g) && map && !demo && running) db.query('SELECT msg FROM player_command(?, ?, ?)', [cmd, arg, g.client]).catch((err) => console.warn('a guest\'s command:', err.message)); };
  // SV_RemoteCommand_f: the guest's rcon line runs at this console when its password is rcon_password's (Rcon_Validate: none set, none
  // taken), the prints and the line kept for it meanwhile (Com_BeginRedirect) and sent back; a bad one is told so, and this console says
  // "Bad rcon from" as the server's did
  // SV_BeginDownload_f: a map the guest's pak lacks, sent in pieces when allow_download lets it and the pak has it
  g.host.onFileRequest = (name, offset) => {
    if (!net?.guests.includes(g) || !g.host.open) return;
    if (!downloadable(name) || !pak?.has(name)) { g.host.refuseFile(name, downloadRefusal(name, settings) ?? 'the host has no such file'); return; }
    const no = downloadRefusal(name, settings);
    if (no) { g.host.refuseFile(name, no); return; }
    g.host.sendFile(name, pak.get(name), offset);
  };
  g.host.onRcon = async (pw, line) => {
    if (!net?.guests.includes(g)) return;
    const ok = !!settings.rconPassword && pw === settings.rconPassword;
    notify.add(`${ok ? 'Rcon' : 'Bad rcon'} from client ${g.client}: ${line}`, gameClock(), { show: false });
    if (!ok) { if (g.host.open) g.host.sendPrint('Bad rcon_password.'); return; }
    const out = []; rconOut = out;
    try { await con.run(line); } catch (err) { out.push(`${line}: ${err.message}`); } finally { if (rconOut === out) rconOut = null; }
    if (g.host.open) g.host.sendPrint(out.join('\n'));
  };
  // showpackets and showdrop at the host: each message to or from the guest ("send  1234 : f client 2", as Netchan_Transmit printed "send %4i : …"),
  // and each frame dropped (the channel behind) or held (the guest's rate) with its tic, on the scrollback
  g.host.onPacket = (dir, kind, size) => { if (settings.showpackets) notify.add(`${dir} ${String(size).padStart(5)} : ${kind} client ${g.client}`, gameClock(), { show: false }); };
  g.host.onDrop = (what, tic) => { if (settings.showdrop) notify.add(`client ${g.client}: ${what === 'held' ? 'Held' : 'Dropped'} frame at ${tic}`, gameClock(), { show: false }); };
  netEl.panel.hidden = true;
  canvas.scrollIntoView?.({ block: 'start' });   // (the page scrolled to the texts; the game is up here)
  netState(`hosting: ${guestsState()}`);
  // the first guest: a new game with two clients, the guest getting the map from mapLoaded; another, into the
  // game running (ClientBegin: its client put in at the level's spot), with the map as it is
  if (net.guests.length === 1 || !map || !session.twoPlayers) await startMap(session.firstMap(), true);
  else {
    await session.addClient(g.client);
    if (g.host.open) g.host.sendMap(mapMessage());
    await clientsChanged();
  }
}
const guestsState = () => `${net.guests.length} guest${net.guests.length === 1 ? '' : 's'} connected`;
/** A guest's client number: the lowest of 2 to 4 no guest drives (a guest that left leaves its client to the next). */
// (zombietime: a guest's client that left stays a zombie that long before a new guest is given it, SV_CheckTimeouts' cs_zombie)
const zombies = new Map();   // client → when its guest left (ms)
const freeClient = () => freeSlot(net.guests.map((g) => g.client).filter((c) => c != null), zombies, performance.now(), settings.zombietime ?? 2, MAX_PLAYERS);
/**
 * SV_Status_f's list: the game's clients, each with its number, its name and what drives it (this page, a guest with the
 * frames sent, dropped and held and whether it watches, a pad, or nothing: standing); 'guest' on a joined page, null with no game.
 */
function listPlayers() {
  if (netGuest()) return 'guest';
  if (!map || !session?.clients?.length || demo) return null;
  const local = session.twoPlayers && !net ? session.nclients : 1;
  return session.clients.map((c) => {
    const g = net?.guests?.find((x) => x.client === c.CLIENT);
    const kind = c.CLIENT === 1 ? 'page' : g ? 'guest' : c.CLIENT <= local ? 'pad' : 'standing';
    return { num: c.CLIENT, name: c.NETNAME || `player ${c.CLIENT}`, kind, sent: g?.host.sentFrames ?? 0, dropped: g?.host.droppedFrames ?? 0, held: g?.host.heldFrames ?? 0, spectator: !!g?.host.info?.spectator, ping: g?.host.ping ?? null };
  });
}
/**
 * SV_Kick_f: the guest driving client `n` is told and dropped (its client stands, as one that left), and every client's
 * message line says who was kicked; the name kicked, or 'none' (no guest drives that client), 'not-hosting'.
 */
function kickGuest(n) {
  if (!netHost()) return 'not-hosting';
  const g = net.guests.find((x) => x.client === n);
  if (!g) return 'none';
  const name = session.clients.find((c) => c.CLIENT === n)?.NETNAME || `player ${n}`;
  if (g.host.open) g.host.sendKick('You were kicked from the game');
  setTimeout(() => guestLeft(g), 300);   // (the reason first, the close a moment after: the guest's page reads it)
  if (map && running) db.query('EXECUTE PROCEDURE sprint(NULL, ?)', [`${name} was kicked`]).catch((err) => console.warn('kick:', err.message));   // (SV_BroadcastPrintf)
  return name;
}
/** SV_CheckTimeouts' drop: the guest told why, every message line told who, then its channel closed (its client stands, as a kicked guest's). */
function timedOut(g) {
  if (g.refused) return;
  g.refused = true;
  const name = session.clients.find((c) => c.CLIENT === g.client)?.NETNAME || `player ${g.client}`;
  if (g.host.open) g.host.sendKick('Connection timed out');
  setTimeout(() => guestLeft(g), 300);
  if (map && running) db.query('EXECUTE PROCEDURE sprint(NULL, ?)', [`${name} timed out`]).catch((err) => console.warn('timeout:', err.message));
}
/** A guest leaves: its client stands (the next guest, or a pad, drives it); the last one gone, the page plays alone. */
function guestLeft(g) {
  if (net?.role !== 'host' || !net.guests.includes(g)) return;
  net.guests.splice(net.guests.indexOf(g), 1);
  g.host.close(); g.peer.close();
  delete session.userinfo[g.client];   // (the guest's name and hand leave with it)
  if (g.client != null) zombies.set(g.client, performance.now());   // (its slot a zombie for zombietime)
  if (net.guests.length || net.offer) netState(`a guest left: ${guestsState()}`);
  else { netState('the guest left'); net = null; netStage = null; netEl.panel.hidden = true; }
}
/** Guest: the host's offer goes in the box; the answer is made, shown to be copied back. */
function joinGame() {
  if (!res) return;
  leaveNet();
  netStage = 'join';
  netPanel(signalRelay() ? 'Type the code the host gave you (or paste an offer) and press Answer.' : 'Paste the host\'s offer here and press Answer; send the answer back to the host.', '', 'Answer');
  netState(signalRelay() ? 'waiting for the host\'s code' : 'waiting for the host\'s offer');
  netEl.text.focus();
}
/** The box's text is used: the answer accepted by a host, the offer (or the code at the relay) answered by a guest. */
async function netGo() {
  const text = netEl.text.value;
  try {
    if (netStage === 'offer' && net?.role === 'host' && net.offer) {
      await hostAccept(net.offer.peer, text);
    } else if (netStage === 'join') {
      const relay = signalRelay();
      const code = isRoomCode(text) ? text.trim().toUpperCase() : null;
      if (code && !relay) { netState('a code needs the relay: rtc_signal <url> at the console', true); return; }
      if (text.trim()) lastConnect = code ?? text.trim();
      if (code) rememberAddress(`${settings.rtcSignal} ${code}`);   // (the address book keeps the relay and the code, as it kept servers)
      let offerText = text;
      if (code) { netState(`fetching the offer for ${code}…`); offerText = await relay.offer(code); }
      if (netStage !== 'join') return;
      netState('answering…');
      const peer = new Peer({ iceServers: iceServers(settings.rtcIce) });
      net = { role: 'guest', peer, guest: null };
      const answer = await peer.answer(offerText);
      if (net?.peer !== peer) return;
      if (code) {
        await relay.answer(code, answer);
        if (net?.peer !== peer) return;
        netPanel('The answer went to the host through the relay. The game starts when the host connects.', '', null);
      } else netPanel('Send this answer back to the host. The game starts when the host connects.', answer, null);
      netState('answered: waiting for the host');
      const link = await peer.ready;
      if (net?.peer !== peer) return;
      running = false;   // this page's own game stands; the host's frames are what is painted
      audio.stopLoops();
      net.guest = new GuestLink(link);
      // cl_shownet (CL_ParseServerMessage's prints): 1 the message's size alone, 2 "size:kind", on the scrollback as each comes
      net.guest.nodelta = !!settings.clNodelta;   // (cl_nodelta: every frame asked for whole)
      net.guest.onNet = (kind, size) => { const n = Number(settings.clShownet) || 0; if (n) notify.add(n >= 2 ? `${String(size).padStart(5)}:${kind}` : String(size), gameClock(), { show: false }); };
      applyUserinfo();   // (the userinfo goes with the connect, as the client's did)
      // (the host's clients: a recording on this page names them, and numbers its own entity as its client)
      net.guest.onClients = (list) => { if (recorder) for (const c of list) recorder.rec.clientinfo(c.n, c.name, c.skin, c.ent); };
      net.guest.onMap = (m) => guestMap(m).catch((err) => { console.error(err); setStatus(err.message, true); });
      net.guest.onPic = (file) => { if (pak.has(file)) { running = false; const p = loadPcx(pak.get(file)); renderer.drawPicFull(p); renderer.present(null, p.palette); } };
      net.guest.onCin = (file) => { if (pak.has(file) && !cinematic) playCinematic(file).catch((err) => console.error(err)); };
      // a print from the host's console (an rcon line's answer): its lines on the scrollback, the last on the line, as Com_Printf put them on the console
      // showpackets and showdrop at a joined page: each message to or from the host, and the frames missed before one ("Dropped %i packets at %i")
      net.guest.onPacket = (dir, kind, size) => { if (settings.showpackets) notify.add(`${dir} ${String(size).padStart(5)} : ${kind}`, gameClock(), { show: false }); };
      net.guest.onDrop = (n, tic) => { if (settings.showdrop) notify.add(`Dropped ${n} frames at ${tic}`, gameClock(), { show: false }); };
      net.guest.onPrint = (text) => { const lines = text.split('\n').filter((l) => l); for (const l of lines) notify.add(l, gameClock(), { show: false }); setStatus(lines.at(-1) ?? '', /^Bad rcon_password/.test(text)); };
      net.guest.onClose = () => {
        if (!netGuest()) return;
        const why = net.guest.kicked ? `${net.guest.kicked}.` : 'The host left.';   // (SV_Kick_f told this page before the channel closed)
        if (recorder) stopRecording(); net = null; running = false;
        netState(why === 'The host left.' ? 'the host left' : 'kicked');
        setStatus(`${why} Press a key or click the view for a game of your own.`);
        anyKey = () => { setStatus(''); endGame(); };
      };
      netEl.panel.hidden = true;
      canvas.scrollIntoView?.({ block: 'start' });
      netState('joined: waiting for the map');
      setStatus('Connected: waiting for the host\'s map…');
    }
  } catch (err) { console.error(err); netState(err.message, true); }
}
/**
 * SCR_DrawLoading over the last frame (the loop paints nothing while a map loads, so it stays): the plaque, and with a download (`dl`:
 * { name, percent }, cls.downloadname and cls.downloadpercent) the bar under it. `loadingDrawn` keeps what was drawn last.
 */
let loadingDrawn = null;
function drawLoadingPlaque(dl = null) {
  if (!renderer || !hud) return;
  hud.drawLoading(renderer, dl);
  renderer.present();
  loadingDrawn = dl ? { ...dl } : { name: null, percent: null };
}
const dlShow = new Map();   // the downloads under way: name → how their pieces show ({ status, plaque })
/** CL_ParseDownload's progress: the status line's count, the plaque's bar, as the download asked. */
function downloadPiece(n, got, total, bytes) {
  const how = dlShow.get(n);
  if (!how) return;
  // (the bytes in so far kept, the .tmp file CL_ParseDownload wrote to: a link lost now leaves them for the next try; every 768 KB, not
  // every piece, since each save copies all that came, which for a 2 MB map piece by piece was 11 MB of writes)
  if (bytes && got < total && got - (how.saved ?? 0) >= 768 * 1024) { how.saved = got; fileStore.put(`dlpart:${n}`, { name: n, bytes: bytes.slice(0, got) }).catch(() => undefined); }
  dlNow = { name: n, percent: total > 0 ? Math.floor((got * 100) / total) : 100 };
  if (!cmdline.hidden) showConlog();   // (the console's bar, Con_DrawConsole's, for any download while the console is down)
  if (how.status) setStatus(`Downloading ${n}: ${Math.round(got / 1024)} of ${Math.round(total / 1024)} KB`);
  if (how.plaque) drawLoadingPlaque({ name: n, percent: total > 0 ? Math.floor((got * 100) / total) : 100 });
}
/**
 * CL_Download_f and CL_ParseDownload: a file asked of the host and kept in the file store beside the pak (dl:<name>), a kept one
 * taken from there; the status line counts the bytes as they come. Resolves once the pak has it.
 */
async function fetchFromHost(name, { quiet = false, plaque = false } = {}) {
  const kept = await fileStore.get(`dl:${name}`).catch(() => null);
  if (kept?.bytes) { pak.addFile(name, kept.bytes); return 'kept'; }
  if (!netGuest() || !net.guest?.open) throw new Error('not joined to a game');
  // (CL_CheckOrDownloadFile: a download broken off before, its bytes kept as they came, goes on from where they end)
  const part = await fileStore.get(`dlpart:${name}`).catch(() => null);
  const prefix = part?.bytes?.length ? part.bytes : null;
  dlShow.set(name, { status: !quiet, plaque });
  net.guest.onDownload = downloadPiece;
  if (plaque) drawLoadingPlaque({ name, percent: 0 });
  if (prefix && !quiet) setStatus(`Resuming ${name} at ${Math.round(prefix.length / 1024)} KB`);
  let bytes;
  try { bytes = await net.guest.requestFile(name, { prefix }); } finally {
    dlShow.delete(name);
    if (!dlShow.size) { dlNow = null; if (!cmdline.hidden) showConlog(); }   // (the last download done: the bar leaves the console)
  }
  pak.addFile(name, bytes);
  await fileStore.put(`dl:${name}`, { name, bytes }).catch((err) => console.warn('download:', err.message));
  await fileStore.remove(`dlpart:${name}`).catch(() => undefined);
  if (!quiet) setStatus(`Downloaded ${name} (${Math.round(bytes.length / 1024)} KB${prefix ? `, resumed at ${Math.round(prefix.length / 1024)} KB` : ''})`);
  return 'downloaded';
}
/**
 * CL_RequestNextDownload after the map: each texture, sky image and speaker sound the map names that this pak lacks, asked of the
 * host one after another (kept ones from the file store), walked again for the animation frames the new textures name. A file the
 * host refuses is drawn or heard as missing; the map loads either way. Returns the files that came.
 */
async function fetchMapFiles(bsp, m, { plaque = true } = {}) {
  const got = [], failed = new Set();
  const sounds = (m.speakers ?? []).map((r) => r?.[4]).filter(Boolean);
  for (let round = 0; round < 8; round++) {
    const need = missingMapFiles(pak, bsp, m.sky, sounds).filter((f) => downloadable(f) && !failed.has(f));
    if (!need.length) break;
    for (const [i, f] of need.entries()) {
      if (!netGuest()) return got;
      setStatus(`Downloading ${f} (${i + 1} of ${need.length})…`);
      try { await fetchFromHost(f, { quiet: true, plaque }); got.push(f); } catch (err) { failed.add(f); console.warn(`download ${f}:`, err.message); }
    }
  }
  if (failed.size) console.warn(`[firebird-quake2] ${failed.size} of the map's files did not come from the host: they draw or play as missing`);
  return got;
}
/** A joined page's sound its pak lacks (S_RegisterSound at the first play), asked of the host quietly when allow_download lets it. */
function soundFromHost(file) {
  if (!netGuest() || !net.guest?.open || settings.allowDownload === false || !downloadable(file)) return null;
  return fetchFromHost(file, { quiet: true }).then(() => true, () => false);
}
/** The guest's page takes the host's map: its geometry for the painter, the sky, the music, the view. */
async function guestMap(m) {
  if (!netGuest()) return;
  if (cinematic) cinematic.finish();   // (the host's next map ends the guest's cinematic, however far it got)
  beginMap();
  // (a map this pak lacks: kept from an earlier download, else asked of the host when allow_download lets this page, CL_RequestNextDownload's)
  if (!pak.has(`maps/${m.name}.bsp`) && settings.allowDownload !== false && downloadable(`maps/${m.name}.bsp`)) {
    try { await fetchFromHost(`maps/${m.name}.bsp`, { plaque: true }); } catch (err) { setStatus(`Couldn't download maps/${m.name}.bsp: ${err.message}`, true); return; }
    if (!netGuest()) return;
  }
  if (!pak.has(`maps/${m.name}.bsp`)) { setStatus(`${m.name} is not in this pak`, true); return; }
  if (m.nmodels !== res.byName.size) console.warn(`[firebird-quake2] the host's pak has ${m.nmodels} models, this one ${res.byName.size}: the models may not match`);
  setStatus(`Loading ${m.name} for the host's game…`);
  const { bsp } = loadMapModels(pak, res, m.name, { faceVerts: false });
  if (settings.allowDownload !== false && net.guest?.open) {
    const got = await fetchMapFiles(bsp, m);
    if (!netGuest()) return;
    for (const f of got) if (f.startsWith('textures/')) renderer.textures.delete(f.slice(9, -4));   // (one drawn as missing before is drawn again)
  }
  map = { name: m.name, bsp };
  // the prediction's clip data for this map, and which brush model each face belongs to (the frame names the faces)
  const modelOfFace = new Int32Array(bsp.faces.length).fill(-1);
  bsp.models.forEach((bm, mi) => { for (let f = bm.firstFace; f < bm.firstFace + bm.numFaces; f++) modelOfFace[f] = mi; });
  guestPred = { cm: new ClipMap(bsp), seq: guestPred?.seq ?? 0, cmds: [], st: null, world: null, gravity: Number(m.gravity) || 800, view: m.viewCvars && typeof m.viewCvars === 'object' ? m.viewCvars : undefined, modelOfFace, error: null };
  await applyView();
  renderer.setResources(res);
  renderer.particles = [];
  tempEnts.clear();
  renderer.setSky(m.sky);
  renderer.skyRotate = m.skyRotate;
  renderer.skyAxis = m.skyAxis;
  audio.setSpeakers(m.speakers);
  audio.stopLoops();
  audio.playMusic(m.cdTrack);
  $('mapname').textContent = `${m.name} (joined)`;
  setStatus('');
  lastTic = performance.now();
  running = true;
}
/** The connection is dropped, whichever side this page was; a game of its own goes on or starts. */
function leaveNet() {
  const was = net;
  net = null;
  if (beatListed) withdrawListing().catch(() => undefined);   // (Master_Shutdown: the listing taken off with the game)
  netStage = null;
  guestPred = null;
  netEl.panel.hidden = true;
  if (!was) return;
  if (was.guest && recorder) stopRecording();   // (a guest's recording ends with the connection, as the client's did at the disconnect)
  for (const g of was.guests ?? []) { g.host.close(); g.peer.close(); delete session.userinfo[g.client]; }   // (the guests' names and hands leave with them)
  was.offer?.peer.close();
  was.guest?.close();
  was.peer?.close();
  netState('');
  if (was.guest) { running = false; map = session.map; }
}
$('net-host').addEventListener('click', () => hostGame());
$('net-join').addEventListener('click', () => joinGame());
$('net-leave').addEventListener('click', () => disconnect());
/** CL_Disconnect_f, the Leave button: the connection dropped, whichever side this page was; a guest starts a game of its own. True when there was one. */
function disconnect() {
  const was = !!net;
  const guest = netGuest();
  leaveNet();
  if (guest) endGame();
  return was;
}
/** CL_Connect_f: Join with the text given (a code at the relay, or an offer text), as the box and Answer would take it. */
async function connectTo(text) {
  if (!res) return false;
  joinGame();
  netEl.text.value = String(text ?? '').trim();
  await netGo();
  return true;
}
netEl.go.addEventListener('click', () => netGo());
$('net-copy').addEventListener('click', () => { netEl.text.select(); navigator.clipboard?.writeText(netEl.text.value).catch(() => {}); });
$('net-spectate').addEventListener('change', () => applyUserinfo());   // (a joined page: the host puts its client in as a watcher, or a player again)

// ── SQL console ─────────────────────────────────────────────────────────
async function runConsole() {
  const sqlText = $('sql').value.trim();
  if (!sqlText || !db) return;
  const out = $('sql-out');
  const t0 = performance.now();
  try {
    const r = /^\s*(select|with|execute\s+block)/i.test(sqlText)
      ? await db.query(sqlText, [], { rowMode: 'object' })
      : { rows: [], exec: await db.exec(sqlText) };
    const ms = (performance.now() - t0).toFixed(1);
    if (!r.rows.length) { out.textContent = `OK (${ms} ms)`; return; }
    const cols = Object.keys(r.rows[0]);
    const lines = [cols.join('\t'), ...r.rows.slice(0, 200).map((row) => cols.map((c) => fmt(row[c])).join('\t'))];
    out.textContent = `${r.rows.length} row(s), ${ms} ms\n${lines.join('\n')}`;
  } catch (err) {
    out.textContent = err.message;
  }
}
const fmt = (v) => (typeof v === 'number' && !Number.isInteger(v) ? v.toFixed(2) : String(v));
$('run-sql').addEventListener('click', runConsole);
$('sql').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) runConsole(); });
for (const b of document.querySelectorAll('[data-sql]')) b.addEventListener('click', () => { $('sql').value = b.dataset.sql; runConsole(); });

// ── boot ────────────────────────────────────────────────────────────────
async function openDatabase() {
  // No cross-origin isolation needed: without it (GitHub Pages sends no
  // COOP/COEP) the Worker loads firebird-wasm's build without threads; a page
  // served with the headers gets the threaded build. See scripts/build.mjs.
  setStatus('Starting Firebird 6 (WebAssembly)…');
  const instance = new FirebirdBrowser('memory://quake2', {
    // ?v= the build's id (scripts/build.mjs): a new deploy's Worker, never a cached one.
    // eslint-disable-next-line no-undef
    worker: new Worker(new URL(`./firebird-engine-worker.js?v=${typeof __BUILD__ === 'string' ? __BUILD__ : ''}`, import.meta.url)),
    multiTab: 'allow-unsafe',
    autoPersist: false,
  });
  const v = await instance.query("SELECT rdb$get_context('SYSTEM', 'ENGINE_VERSION') AS v FROM rdb$database");
  $('engine').textContent = `Firebird ${v.rows[0].V}${window.crossOriginIsolated ? ', threads' : ''}`;
  setStatus('Creating the Quake 2 schema (PSQL)…');
  await createSchema(instance, { schema: schemaSql, physics: physicsSql, game: gameSql, weapons: weaponsSql, monsters: monstersSql, render: renderSql });
  return instance;
}

/** The painter made from the pak and the settings (R_Init); vid_restart makes it again, the map's sky and the view's rectangle put back. */
function makeRenderer() {
  const cm = loadColormap(pak);
  renderer = new Renderer(canvas, { palette: cm.palette, colormap: cm.colormap, alphamap: cm.alphamap, pak });
  renderer.fullbright = !!settings.rFullbright;   // (r_fullbright as the settings have it)
  renderer.drawflat = !!settings.swDrawflat; renderer.clearColor = Number(settings.swClearcolor) || 0;   // (sw_drawflat, sw_clearcolor)
  renderer.mipcap = Number(settings.swMipcap) || 0; renderer.mipscale = Number(settings.swMipscale); renderer.stipplealpha = !!settings.swStipplealpha; renderer.maxSurfs = Number(settings.swMaxsurfs) || 0;   // (sw_mipcap, sw_mipscale, sw_stipplealpha)
  renderer.setSize(viewWidth(), viewHeight());
  renderer.lightScale = settings.brightness;
}
/** VID_Restart_f: the painter made anew from the settings, the sky, its spin, the backtile and the view's rectangle as they were. True once remade. */
function vidRestart() {
  if (!renderer || !pak) return false;
  const old = renderer;
  makeRenderer();
  if (res) renderer.setResources(res);   // (the map's geometry, as mapLoaded gives it)
  if (old.skyName) renderer.setSky(old.skyName);
  renderer.skyRotate = old.skyRotate; renderer.skyAxis = old.skyAxis;
  renderer.backtile = hud?.backtile ?? null;
  renderer.setSize(old.screenW ?? viewWidth(), old.screenH ?? viewHeight(), old.views ?? 1);
  renderer.setViewSize(settings.viewsize);
  for (const L of lerps) { L.prev = null; L.cur = null; }   // (the frames held were the old painter's)
  return true;
}
/** The base pak's own name when later paks are over it (FS_Path_f's last line). */
let pakBase = null;
const pakLinks = new Map();   // FS_Link_f's links, the page's for its life (Quake's were the run's): put on every pak loaded
let lastBase = null;   // the base paks as last loaded ({ buffer, label, more }): a game's paks go over them, `game` loads them again
let gameLoaded = null; // the game (mod) whose paks are over the base now, or null
let gameAsked = null;  // the game cvar as the paks were last loaded with it (a config's `set game` of the same changes nothing)
/** FS_SetGamedir's directory: the paks kept for game `name` (game:<name>, game:<name>+1…), in their order, as { buffer, name }. */
async function gamePaks(name) {
  if (!name) return [];
  const out = [];
  for (let i = 0; i < 10; i++) {
    const f = await fileStore.get(i ? `game:${name}+${i}` : `game:${name}`).catch(() => null);
    if (!f) break;
    out.push({ buffer: f.bytes.buffer.slice(f.bytes.byteOffset, f.bytes.byteOffset + f.bytes.byteLength), name: `${name}/${f.name}` });
  }
  return out;
}
async function forgetGamePaks(name) {
  const names = await fileStore.list().catch(() => []);
  for (const n of names) if (n === `game:${name}` || n.startsWith(`game:${name}+`)) await fileStore.remove(n).catch(() => undefined);
}
/** The game cvar taken: the base paks loaded again with the game's over them (FS_SetGamedir, at once here). Says what it did. */
async function applyGame() {
  if (!lastBase || !db) return 'no pak loaded yet';
  const name = settings.game || '';
  const mods = await gamePaks(name);
  await usePak(lastBase.buffer, lastBase.label, lastBase.more);
  if (!name) return 'the base game alone';
  return mods.length ? `game ${name}: ${mods.length} pak${mods.length === 1 ? '' : 's'} over the base` : `game ${name}: no paks kept for it yet; pick them with the PAK control`;
}
async function usePak(buffer, label, more = []) {
  running = false;
  lastBase = { buffer, label, more };
  pak = new Pak(buffer);
  for (const [f, t] of pakLinks) pak.link(f, t);
  // (FS_AddGameDirectory: pak1.pak and on over pak0.pak, the later's files found first; then the game's, FS_SetGamedir's, over all)
  pakBase = more.length ? label : null;
  for (const m of more) pak.overlay(new Pak(m.buffer), m.name);
  if (more.length) label = [label, ...more.map((m) => m.name)].join(' + ');
  const mods = await gamePaks(settings.game);
  if (mods.length) pakBase = pakBase ?? label;
  for (const m of mods) pak.overlay(new Pak(m.buffer), m.name);
  gameLoaded = mods.length ? settings.game : null;
  gameAsked = settings.game || '';
  if (mods.length) label = `${label} · game ${settings.game}`;
  const maps = pak.mapNames();
  if (!maps.length) throw new Error(`${label} has no maps`);
  setStatus(`Copying ${label} models into Firebird…`);
  res = await loadResources(db, pak, { width: viewWidth(), height: viewHeight(), fov: settings.fov });
  session.use(pak, res);
  makeRenderer();
  hud = new Hud(pak);
  audio.setPak(pak);
  $('map').innerHTML = maps.map((m) => `<option>${m}</option>`).join('');
  const demos = pakDemos();
  $('demo').innerHTML = ['<option value="">—</option>', ...demos.map((m) => `<option>${m}</option>`)].join('');
  // the recordings kept from earlier loads (src/demostore.js), listed after the pak's; their bytes come when one plays
  kept.clear();
  for (const name of await demoStore.list().catch((err) => { console.warn('demostore:', err.message); return []; })) {
    if (recordings.has(name) || pak.has(`demos/${name}.dm2`)) { kept.add(name); continue; }
    kept.add(name);
    $('demo').append(new Option(`${name} (recorded)`, name));
  }
  for (const name of recordings.keys()) if (!demos.includes(name)) $('demo').append(new Option(`${name} (recorded)`, name));
  $('demo').parentElement.hidden = false;
  $('pakname').textContent = label;
  // the attract loop: the pak's demo with the main menu over it, as Quake 2 opened (a new game from the menu, the
  // Map select or the console starts playing); the Map select shows the game's first map meanwhile
  const first = maps.includes(settings.map) ? settings.map : maps.includes('demo1') ? 'demo1' : maps.includes('base1') ? 'base1' : maps[0];
  if (!demos.length) await startMap(first, true);
  else { await attract(); $('map').value = first; }
  await runAutoexec();   // (once a start: the kept autoexec.cfg, as Quake ran it once the game was up)
}

async function boot() {
  try {
    db = await openDatabase();
    session = new Session(db, storage);
    applyUserinfo();   // the player setup's name and hand: this client's userinfo for every game the session starts
    window.quake2 = { db, session, audio, menu, input, get pak() { return pak; }, get res() { return res; }, zombies, fetchMapFiles: () => (map && net?.guest?.map ? fetchMapFiles(map.bsp, net.guest.map) : Promise.resolve([])), settings, notify, get renderer() { return renderer; }, get net() { return net; }, get running() { return running; }, get paused() { return paused; }, get conDrop() { return conDrop; },
      get screens() { return { help: showHelp[0], inventory: showInv[0], scores: showScores[0] }; },
      get demo() { return demo ? { name: demo.name, time: demo.time, frame: demo.player.played, frames: demo.frames, timedemo: demo.timedemo ? { ...demo.timedemo } : null } : null; }, get paints() { return paints; }, get plaque() { return plaqueDrawn; }, get loading() { return loadingDrawn; }, get conBar() { return conBarShown; }, get heartbeat() { return { listed: beatListed ? { ...beatListed } : null, info: lastBeatInfo, masters: masters.slice() }; }, get publicGames() { return publicList.map((g) => ({ ...g })); }, get gameLoaded() { return gameLoaded; }, setGame: (n) => setSetting('game', n), get turtle() { return { drawn: turtleDrawn, slow: hud?.slow ?? 0 }; },
      get lastTimedemo() { return lastTimedemo; }, get timescale() { return timescale; }, get fixedtime() { return fixedtime; }, get chat() { return chat ? { ...chat } : null; }, get frameInfo() { return frameInfo; }, get nextServer() { return nextServer; },
      get logfile() { return { on: !!settings.logfile, kept: conLog.kept.length, pending: conLog.pending.length }; }, get logStats() { return { on: !!settings.logStats, kept: statsLog.kept.length, pending: statsLog.pending.length }; },
      get recorder() { return recorder ? { name: recorder.name, frames: recorder.rec.frames, size: recorder.rec.size, dropped: recorder.rec.dropped, server: !!recorder.server, maxEnts: recorder.maxEnts ?? 0 } : null; },
      recordings: (name) => (name ? recordings.get(name) ?? null : [...new Set([...recordings.keys(), ...kept])].sort()),
      demoStore, fileStore, get pickedPak() { return pickedPak; }, get autoexec() { return autoexec ? { ...autoexec } : null; },
      get netgraph() { return { added: netgraph.added, last: netgraph.added ? { value: netgraph.values[(netgraph.current + netgraph.n - 1) % netgraph.n], colour: netgraph.colours[(netgraph.current + netgraph.n - 1) % netgraph.n] } : null }; },
      get cinematic() { return cinematic ? { file: cinematic.file, frame: cinematic.frame, fps: CIN_FPS } : null; },
      // (the browser test's: a cinematic from bytes it made, the game going on after as it was)
      cinematicFrom: async (bytes, name = 'test') => { const was = running; await playCinematicFrom(Uint8Array.from(bytes), name); running = was; lastTic = performance.now(); },
      get prediction() { const p = guestPred; return p ? { seq: p.seq, pending: p.cmds.length, x: p.st?.x ?? null, y: p.st?.y ?? null, z: p.st?.z ?? null, error: p.error ? Math.hypot(p.error.dx, p.error.dy, p.error.dz) : 0, boxes: p.world?.boxes.length ?? 0, misses: p.misses ?? 0 } : null; },
      sql: (q, p) => db.query(q, p).then((r) => r.rows) };
    syncAutoexecBox().catch(() => undefined);
    const forCache = (await useKeptPak()) ? null : await downloadPak();
    nextFrame();
    offlineReady(forCache).catch((err) => console.warn('offline cache:', err.message));
  } catch (err) {
    console.error(err);
    setStatus(err.message, true);
  }
}

/** The demo's pak from the site (or the data cache): loaded; the response's clone, for the data cache. */
async function downloadPak() {
  setStatus('Downloading pak0.pak (the Quake 2 demo, 50 MB)…');
  const resp = await fetch(new URL('./pak/pak0.pak', location.href));
  if (!resp.ok) throw new Error(`could not fetch pak0.pak (${resp.status}); pick a PAK file instead`);
  const forCache = resp.clone();   // (the download goes into the data cache too, for the loads without a network)
  await usePak(await resp.arrayBuffer(), 'pak0.pak');
  return forCache;
}

/** The pak picked at an earlier load, kept in the file store: loaded if there is one (true). One that fails to load is forgotten. */
async function useKeptPak() {
  const f = await fileStore.get('pak').catch((err) => { console.warn('the kept pak:', err.message); return null; });
  if (!f) return false;
  // (the later paks picked with it, kept as pak+1, pak+2…, over it in that order)
  const more = [];
  for (let i = 1; i < 10; i++) { const m = await fileStore.get(`pak+${i}`).catch(() => null); if (!m) break; more.push(m); }
  const ab = (x) => x.bytes.buffer.slice(x.bytes.byteOffset, x.bytes.byteOffset + x.bytes.byteLength);
  const name = [f.name, ...more.map((m) => m.name)].join(' + ');
  setStatus(`Loading ${name}, the pak picked before…`);
  try {
    await usePak(ab(f), f.name, more.map((m) => ({ buffer: ab(m), name: m.name })));
  } catch (err) {
    console.warn(`the kept pak ${name} does not load (${err.message}); forgotten`);
    await forgetKeptPaks();
    return false;
  }
  showPickedPak(name);
  return true;
}
/** The kept paks dropped from the store: the base and the later ones. */
async function forgetKeptPaks() {
  const names = await fileStore.list().catch(() => []);
  for (const n of names) if (n === 'pak' || /^pak\+\d+$/.test(n)) await fileStore.remove(n).catch(() => undefined);
}

/** The PAK controls say a picked pak is in use (the button to forget it shows), or the demo's. */
function showPickedPak(name) {
  pickedPak = name;
  $('pak-forget').hidden = !name;
}

/** Forget the picked pak: dropped from the store, and the demo's pak loads now. */
async function forgetPak() {
  await forgetKeptPaks();
  showPickedPak(null);
  await downloadPak();
}

// ── installable and offline: the service worker (public/sw.js) and the caches it serves from ─────────────
/**
 * Once the game is up, everything this load used goes into the caches the service worker serves from: the build's
 * files (the page, its script and stylesheet, the engine Worker, the glue and the .wasm of the engine build this
 * page runs, each by the URL it was asked for, with its ?v=) into this build's cache, from the browser's cache
 * where they just came from, and the pak as it was downloaded into the data cache, which outlives the builds. The
 * next load, with or without a network, comes from there, and the manifest lets the page install as an app. A
 * browser without service workers or the Cache API (an insecure origin, a file: URL) plays as before.
 */
async function offlineReady(pakResponse) {
  if (!('serviceWorker' in navigator) || !('caches' in window)) return;
  const v = typeof __BUILD__ === 'string' ? __BUILD__ : '';   // eslint-disable-line no-undef
  await navigator.serviceWorker.register(new URL('./sw.js', location.href));
  const engine = window.crossOriginIsolated ? 'firebird-embedded' : 'firebird-embedded-st';
  const files = ['./', `./main.js?v=${v}`, `./style.css?v=${v}`, `./firebird-engine-worker.js?v=${v}`, `./${engine}.js?v=${v}`, `./${engine}.wasm?v=${v}`,
    './manifest.webmanifest', './icon-192.png', './icon-512.png'];
  const build = await caches.open(`fbq2-build-${v}`);
  await build.addAll(files.map((f) => new URL(f, location.href).href));
  if (pakResponse) await (await caches.open('fbq2-data')).put(pakResponse.url, pakResponse);
  $('offline').hidden = false;
}

$('pakfile').addEventListener('change', async (e) => {
  // (several picked together: in their names' order, pak0.pak first, each later one over the ones before, FS_AddGameDirectory's)
  const picked = [...e.target.files].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })).slice(0, 10);
  e.target.value = '';   // (the same file again is a change again)
  if (!picked.length || !db) return;
  // (a game set: the paks picked are that game's, kept under its name and loaded over the base, which stays)
  if (settings.game) {
    try {
      const buffers = await Promise.all(picked.map((f) => f.arrayBuffer()));
      await forgetGamePaks(settings.game);
      for (const [i, f] of picked.entries()) await fileStore.put(i ? `game:${settings.game}+${i}` : `game:${settings.game}`, { name: f.name, bytes: new Uint8Array(buffers[i]) });
      setStatus(await applyGame());
    } catch (err) { setStatus(err.message, true); }
    return;
  }
  try {
    const buffers = await Promise.all(picked.map((f) => f.arrayBuffer()));
    await usePak(buffers[0], picked[0].name, picked.slice(1).map((f, i) => ({ buffer: buffers[i + 1], name: f.name })));
    // kept for the next start (src/demostore.js): the first as pak, the later ones as pak+1…; a browser without the store plays them for the page
    showPickedPak(picked.map((f) => f.name).join(' + '));
    await forgetKeptPaks();
    picked.forEach((f, i) => fileStore.put(i ? `pak+${i}` : 'pak', { name: f.name, bytes: new Uint8Array(buffers[i]) }).catch((err) => console.warn('the pak is not kept:', err.message)));
  } catch (err) { setStatus(err.message, true); }
});
$('pak-forget').addEventListener('click', () => forgetPak().catch((err) => setStatus(err.message, true)));
$('map').addEventListener('change', (e) => { settings.map = e.target.value; saveSettings(); startMap(e.target.value, true).catch((err) => setStatus(err.message, true)); });
$('save-download').addEventListener('click', () => downloadSave());
// the Config control: writeconfig's config.cfg downloaded, and a cfg file run line by line through the console (exec)
$('cfg-download').addEventListener('click', () => con.submit('writeconfig'));
$('cfg-file').addEventListener('change', async (e) => {
  const f = e.target.files?.[0];
  e.target.value = '';   // (the same file again is a change again)
  if (!f) { syncAutoexecBox().catch(() => undefined); return; }   // (the picker cancelled: the box says what is kept)
  try {
    const text = await f.text();
    const n = await con.execText(text);
    // the box ticked: the file is kept as autoexec.cfg, run at every start (the pak's and the tracks' store, under `autoexec`)
    let kept = '';
    if ($('cfg-keep').checked) {
      await fileStore.put('autoexec', { name: f.name, bytes: new TextEncoder().encode(text) });
      kept = ', kept as autoexec.cfg';
    }
    setStatus(`${f.name}: ${n} line${n === 1 ? '' : 's'} run${kept}`);
    setTimeout(() => { if (statusEl.textContent.startsWith(`${f.name}:`)) setStatus(''); }, 2500);
  } catch (err) { console.error(err); setStatus(`${f.name}: ${err.message}`, true); }
});
// the autoexec box: ticked, the next config picked is kept and run at every start (ticked with none kept, the picker
// opens); unticked, the kept one is dropped
$('cfg-keep').addEventListener('change', async (e) => {
  if (e.target.checked) { if (!(await fileStore.get('autoexec').catch(() => null))) $('cfg-file').click(); return; }
  if (await dropAutoexec()) { setStatus('autoexec.cfg dropped'); setTimeout(() => { if (statusEl.textContent === 'autoexec.cfg dropped') setStatus(''); }, 2500); }
});
let autoexec = null;   // the autoexec.cfg run at this start: { name, lines }
/** The box ticked when an autoexec.cfg is kept. */
async function syncAutoexecBox() { $('cfg-keep').checked = !!(await fileStore.get('autoexec').catch(() => null)); }
/** The kept autoexec.cfg run through the console (exec autoexec): the lines run, or null when none is kept. */
async function execAutoexec() {
  const f = await fileStore.get('autoexec').catch((err) => { console.warn('autoexec:', err.message); return null; });
  if (!f) return null;
  return con.execText(new TextDecoder().decode(f.bytes));
}
/** Cmd_Exec_f's autoexec.cfg: the kept config run once at the start, after the attract loop is up (as Quake ran it after config.cfg). */
async function runAutoexec() {
  if (autoexec) return;
  const f = await fileStore.get('autoexec').catch(() => null);
  if (!f) return;
  try {
    const n = await con.execText(new TextDecoder().decode(f.bytes));
    autoexec = { name: f.name, lines: n };
    setStatus(`execing ${f.name}: ${n} line${n === 1 ? '' : 's'} run`);
    setTimeout(() => { if (statusEl.textContent.startsWith('execing ')) setStatus(''); }, 2500);
  } catch (err) { console.error(err); setStatus(`${f.name}: ${err.message}`, true); }
}
/** The kept autoexec.cfg dropped (unautoexec, the box unticked): true when there was one. */
async function dropAutoexec() {
  const had = !!(await fileStore.get('autoexec').catch(() => null));
  if (had) await fileStore.remove('autoexec').catch((err) => console.warn('autoexec:', err.message));
  $('cfg-keep').checked = false;
  return had;
}
$('save-file').addEventListener('change', async (e) => {
  const f = e.target.files?.[0];
  e.target.value = '';   // (the same file again is a change again)
  try { await loadSaveFile(f); } catch (err) { console.error(err); setStatus(`Load failed: ${err.message}`, true); }
});
$('demo').addEventListener('change', (e) => { if (e.target.value) playDemo(e.target.value).catch((err) => setStatus(err.message, true)); else if (demo) stopDemo(); });
$('demo-file').addEventListener('change', async (e) => {
  const f = e.target.files?.[0];
  e.target.value = '';   // (the same file again is a change again)
  if (!res) return;
  try { await openDemoFile(f); } catch (err) { console.error(err); setStatus(`${f?.name ?? 'the file'} is not a demo: ${err.message}`, true); }
});
$('detail').value = settings.detail;
$('detail').addEventListener('change', async (e) => {
  settings.detail = e.target.value; saveSettings();
  await applyView();
});
// the players: one, two to four in coop, or two to four in deathmatch; a change starts a new game with that many (the
// game cannot gain one midway). The select's values, in the game menu's spin's order.
const PLAYER_CHOICES = ['1', '2', '3', '4', 'dm', 'dm3', 'dm4'];
const playersValue = () => (settings.deathmatch ? (settings.players > 2 ? `dm${settings.players}` : 'dm') : settings.coop ? String(settings.players) : '1');
$('players').value = playersValue();
$('players').addEventListener('change', (e) => {
  const v = e.target.value;
  const coop = v !== '1', deathmatch = v.startsWith('dm'), players = coop ? Math.max(2, Math.min(4, Number(v.replace('dm', '')) || 2)) : settings.players;
  if (coop === settings.coop && deathmatch === settings.deathmatch && players === settings.players) return;
  settings.coop = coop; settings.deathmatch = deathmatch; settings.players = players; saveSettings();
  if (map) startMap(map.name, true).catch((err) => setStatus(err.message, true));
});
$('renderer').value = settings.renderer;
$('renderer').addEventListener('change', (e) => { settings.renderer = e.target.value; saveSettings(); });
$('brightness').value = String(settings.brightness);
$('run').value = settings.alwaysRun ? '1' : '0';
$('run').addEventListener('change', (e) => { settings.alwaysRun = e.target.value === '1'; saveSettings(); });
$('brightness').addEventListener('change', (e) => { settings.brightness = Number(e.target.value); saveSettings(); if (renderer) { renderer.lightScale = settings.brightness; renderer.surfCache.clear(); } });
$('skill').value = String(settings.skill);
$('skill').addEventListener('change', (e) => { settings.skill = Number(e.target.value); saveSettings(); });
$('sfxvol').value = settings.sfx;
$('sfxvol').addEventListener('input', () => { settings.sfx = Number($('sfxvol').value); saveSettings(); audio.unlock(); audio.setVolume(settings.sfx / 100); });
$('music').value = settings.musicMode;
$('music').addEventListener('change', (e) => { settings.musicMode = e.target.value; saveSettings(); audio.unlock(); audio.setMusicMode(settings.musicMode); });
$('musicvol').value = settings.music;
$('musicvol').addEventListener('input', () => { settings.music = Number($('musicvol').value); saveSettings(); audio.setMusicVolume(settings.music / 100); });
$('musicdir').addEventListener('change', (e) => { audio.unlock(); audio.setMusicFiles([...e.target.files]); });

boot();
