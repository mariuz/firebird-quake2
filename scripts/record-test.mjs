// record-test.mjs – a game recorded as a demo (src/record.js) and read back (src/demo.js): the header as CL_Record_f
// wrote it (the server data, the map and its checksum, the sky, the status bar, the items), a frame a tenth of a
// second from the tics' rows, every block under MAX_MSGLEN and consumed exactly on the way back, the view as the
// rows had it (at the wire's precision), the entities where the frame had them with their models, frames and
// skins, the brush models by name where they stood, the sounds and the temporary entities of every tic (the tic
// between two frames folded into the next), the prints, the stats, a baseline the first time an entity shows and
// a delta after, an entity gone removed; the writer's encodings; the MD4 of the checksum against the RFC's
// vectors; then DemoPlayer plays the recording over the map and a frame is painted from it.
//   node scripts/record-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FirebirdBrowser, DirectTransport } from 'firebird-wasm/browser';
import { Pak, loadColormap } from '../src/pak.js';
import { createSchema, loadResources, SQL_FILES } from '../src/loader.js';
import { Session } from '../src/session.js';
import { parseDemo, DemoPlayer, CS } from '../src/demo.js';
import { DemoRecorder, VWEP, weapModel, muzzleOf, eventOf, EV, MZ, MZ_SILENCED, Writer, writeDeltaEntity, md4hex, blockChecksum, dirToByte, PROTOCOL, MAX_MSGLEN, STATUSBAR } from '../src/record.js';
import { Renderer, lightPoint, entityFrame } from '../src/renderer.js';
import { Link, Loopback, HostLink, GuestLink } from '../src/net.js';
import { ITEMS } from '../src/gamedata.js';
import { ANORMS } from '../src/md2.js';
import { PLAYER_MODEL, demoModelId } from '../src/standin.js';
import { clRead, compareDemos } from './cl-read.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures++; };
const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;
const nearAngle = (a, b, eps) => { let d = ((a - b) % 360 + 540) % 360 - 180; return Math.abs(d) < eps; };
const ANGLE8 = 360 / 256 / 2 + 1e-6, ANGLE16 = 360 / 65536 / 2 + 1e-6, COORD = 1 / 16 + 1e-6;

// ── the writer and the checksum ──
const enc = (s) => new TextEncoder().encode(s);
check(md4hex(enc('')) === '31d6cfe0d16ae931b73c59d7e0c089c0' && md4hex(enc('abc')) === 'a448017aaf21d8525fc10ae87aa6729d'
  && md4hex(enc('message digest')) === 'd9130a8164549fe818874806e1c7014b' && md4hex(enc('12345678901234567890123456789012345678901234567890123456789012345678901234567890')) === 'e33b4ddc9c38f2199c3e7b164fcc0536',
  'MD4 gives RFC 1320\'s digests ("", "abc", "message digest", the eighty digits)');
check(blockChecksum(enc('abc')) === ((0x7a0148a4 ^ 0x52d821af ^ 0xe80ac15f ^ 0x9d72a67a) | 0), 'Com_BlockChecksum is the four words xored, as an int');
const w = new Writer(4);
w.byte(300).char(-3).short(-2).long(0x01020304).string('hi').coord(12.5).angle(90).angle16(270).dir([0, 0, 1]);
const b = w.bytes;
check(b.length === 1 + 1 + 2 + 4 + 3 + 2 + 1 + 2 + 1 && b[0] === 44 && b[1] === 253 && b[2] === 254 && b[3] === 255 && b[4] === 4 && b[7] === 1 && b[8] === 104 && b[10] === 0
  && b[11] === 100 && b[12] === 0 && b[13] === 64 && (b[14] | (b[15] << 8)) === 49152 && b[16] === dirToByte(0, 0, 1),
  'the writer grows and encodes as MSG_Write* did: a byte wraps, a char and a short are two\'s complement, a coord is eighths, an angle 256ths, an angle16 65536ths, a string ends in NUL');
check(dirToByte(0, 0, 1) < 162 && near(ANORMS[dirToByte(0, 0, 1) * 3 + 2], 1) && dirToByte(0, 0, 0) === 0 && near(ANORMS[dirToByte(1, 0, 0) * 3], 1), 'DirToByte picks the nearest normal of the table, 0 for none');
const dw = new Writer();
const s0 = { number: 300, origin: [1, 2, 3], angles: [0, 90, 0], oldOrigin: [1, 2, 3], modelindex: 5, modelindex2: 0, modelindex3: 0, modelindex4: 0, frame: 7, skin: 0, effects: 0, renderfx: 0, solid: 0, sound: 0, event: 0 };
const nothing = writeDeltaEntity(dw, s0, { ...s0 });
const same = dw.n;
writeDeltaEntity(dw, s0, { ...s0, frame: 8 });
check(nothing === false && same === 0 && dw.n === 5 && dw.bytes[0] === (16 | 128) && dw.bytes[1] === 1 && (dw.bytes[2] | (dw.bytes[3] << 8)) === 300 && dw.bytes[4] === 8,
  'a delta with nothing changed writes nothing; a frame change on entity 300 is U_FRAME8 with U_NUMBER16, the number as a short, then the frame');

// ── a game recorded ──
const sql = Object.fromEntries(SQL_FILES.map((n) => [n, fs.readFileSync(path.join(root, `sql/${n}.sql`), 'utf8')]));
const pak = new Pak(fs.readFileSync(process.env.PAK ?? path.join(root, 'public/pak/pak0.pak')).buffer);
const db = new FirebirdBrowser('memory://quake2', { transport: new DirectTransport() });
await createSchema(db, sql);
const res = await loadResources(db, pak, { width: 320, height: 240 });
const session = new Session(db);
session.use(pak, res);
const setup = await session.startMap('demo1', { newGame: true, skill: 2, seed: 1 });
const q = async (s) => (await db.query(s, [], { rowMode: 'array' })).rows;
const playerEnt = (await q('SELECT ent_id FROM player WHERE id = 1'))[0][0];
const brushNames = new Map(await q("SELECT e.id, m.name FROM ents e JOIN models m ON m.id = e.model_id WHERE m.kind = 'B' AND m.name STARTING WITH '*'"));
const mapBytes = pak.get('maps/demo1.bsp');
const levelname = await session.levelName();
const rec = new DemoRecorder({ map: 'demo1', res, bsp: setup.bsp, mapBytes, setup, playerEnt, brushNames, levelname, fov: 90, netname: 'tester', skin: 'female/athena' });
check(rec.blocks >= 2 && rec.size > 1000 && rec.frames === 0, `the header is written at once: ${rec.blocks} blocks, ${rec.size} bytes, no frame yet`);
// the game: a walk with shots, a turn, a jump (the usercmd as Input.read gives it: tics, fwd, side, yaw, pitch, fire, jump, run, imp)
const cmd = ({ fwd = 0, side = 0, yaw = 0, fire = 0, jump = 0 } = {}) => [1, fwd, side, yaw, 0, fire, jump, 1, 0];
const tics = [];   // [row, frame, brushes] of each tic
for (let i = 0; i < 80; i++) {
  const c = i < 30 ? cmd({ fwd: 1, fire: i % 8 === 0 ? 1 : 0 }) : i < 50 ? cmd({ yaw: 6, fire: i % 10 === 0 ? 1 : 0 }) : cmd({ fwd: 1, jump: i === 52 ? 1 : 0, fire: i % 6 === 0 ? 1 : 0 });
  const row = await session.tic(c);
  const f = await session.frame();
  const brushes = await q("SELECT e.id, e.x, e.y, e.z, e.pitch, e.yaw, e.roll, e.frame, e.effects FROM ents e WHERE e.mkind = 'B'");
  tics.push([row, f, brushes]);
  rec.frame(row, f, i % 3 === 0 ? { brushes } : {});   // (the brush models from the faces' origins as often as from the rows)
}
const written = tics.filter(([r], i) => i === 0 || Math.floor(Math.round(r.TIME_ * 20) / 2) > Math.floor(Math.round(tics[i - 1][0].TIME_ * 20) / 2));
check(rec.frames === written.length && rec.frames >= 39 && rec.frames <= 41, `80 tics make ${rec.frames} frames: one a tenth of a second (every other tic)`);
const bytes = rec.finish();
check(bytes.length === rec.size && new DataView(bytes.buffer, bytes.byteOffset).getInt32(bytes.length - 4, true) === -1, `finish ends the file with -1 (${(bytes.length / 1024).toFixed(1)} KB)`);
check(rec.frame(tics[0][0], tics[0][1]) === false && rec.finish().length === bytes.length, 'finished, the recorder takes nothing more');
check(rec.oversize === 0, `no block passes MAX_MSGLEN (${MAX_MSGLEN})`);
// the blocks themselves
const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
let off = 0, blocks = 0, biggest = 0;
for (;;) { const len = dv.getInt32(off, true); if (len === -1) break; blocks++; biggest = Math.max(biggest, len); off += 4 + len; }
check(blocks === rec.blocks && off === bytes.length - 4 && biggest <= MAX_MSGLEN, `${blocks} blocks, the biggest ${biggest} bytes`);

// ── read back ──
const demo = parseDemo(bytes);
/**
 * A recording read as Quake 2's client reads it (scripts/cl-read.mjs, CL_ParseServerMessage path by path): no Com_Error,
 * no Com_Printf warning, every frame valid, and what it read the same as parseDemo's, frame by frame.
 */
function asClient(b, d, what) {
  const c = clRead(b);
  const diffs = compareDemos(c, d);
  const said = [c.error, ...c.warnings, ...diffs].filter(Boolean);
  check(!said.length && c.frames.length === d.frames.length && c.ended,
    `${what} reads in Quake 2's client as here: ${c.frames.length} frames, ${c.sounds} sounds, ${c.tents} temp entities${said.length ? `; ${said.slice(0, 4).join('; ')}` : ''}`);
  return c;
}
asClient(bytes, demo, 'the recording');
{
  // the reader itself: the pak's own demo (the 3.14 demo's protocol 31, recorded by id's server) reads clean and as
  // parseDemo reads it; a file cut short stops it; and the frames numbered from 0, as the recorder had them, are
  // caught (the client reads the delta from frame 0 as none: the second frame loses what it carried over)
  const pakDemo = pak.get('demos/q2demo1.dm2');
  const pc = clRead(pakDemo, { protocol: 31 });
  const pdiffs = compareDemos(pc, parseDemo(pakDemo));
  check(pakDemo && !pc.error && !pc.warnings.length && !pdiffs.length && pc.frames.length > 600 && pc.frames.every((f) => f.valid),
    `the pak's own demo reads in the client reader clean and as here: ${pc.frames.length} frames, ${pc.tents} temp entities${pdiffs.length ? `; ${pdiffs[0]}` : ''}`);
  const cut = clRead(bytes.slice(0, bytes.length - 4));
  check(/without its end mark/.test(cut.error ?? ''), `a recording cut short stops the client reader (${cut.error})`);
  class FromZero extends DemoRecorder { serverFrame(row) { return Math.floor(Math.round(row.TIME_ * 20) / 2); } }
  const fz = new FromZero({ map: 'demo1', res, bsp: setup.bsp, mapBytes, setup, playerEnt, brushNames, levelname, fov: 90, netname: 'tester', skin: 'female/athena' });
  tics.forEach(([row, f, brushes], i) => fz.frame(row, f, i % 3 === 0 ? { brushes } : {}));
  const fzb = fz.finish();
  const fzc = clRead(fzb);
  const fzd = compareDemos(fzc, parseDemo(fzb));
  check(fzc.frames[0]?.serverframe === 0 && fzd.some((d) => /only the port has/.test(d)),
    `frames numbered from 0 are caught: ${fzd[0] ?? 'nothing said'}`);
}
check(demo.blocks === blocks && demo.frames.length === rec.frames, `parseDemo reads every block to its last byte: ${demo.frames.length} frames`);
check(demo.protocol === PROTOCOL && demo.attractloop === 1 && demo.playernum === 0 && demo.servercount === 1 && demo.gamedir === '', `svc_serverdata: protocol ${demo.protocol}, an attract loop, player 0`);
check(demo.levelname === levelname && demo.configstrings[CS.NAME] === levelname, `the level is "${demo.levelname}"`);
check(demo.map === 'maps/demo1.bsp' && demo.models[1] === 'maps/demo1.bsp', 'CS_MODELS + 1 is the map');
check(demo.configstrings[CS.MAPCHECKSUM] === String(blockChecksum(mapBytes)) && /^-?\d+$/.test(demo.configstrings[CS.MAPCHECKSUM]), `CS_MAPCHECKSUM is the map file's Com_BlockChecksum (${demo.configstrings[CS.MAPCHECKSUM]})`);
check(demo.configstrings[CS.SKY] === setup.sky && demo.configstrings[CS.CDTRACK] === String(setup.cdTrack) && demo.configstrings[CS.SKYROTATE] === String(setup.skyRotate)
  && demo.configstrings[CS.MAXCLIENTS] === '1' && demo.configstrings[CS.STATUSBAR] === STATUSBAR && demo.configstrings[CS.PLAYERSKINS] === 'tester\\female/athena',
  `the sky (${setup.sky}), the CD track, the status bar layout, one client, the player's skin userinfo after its name`);
const inline = setup.bsp.models.length - 1;
check(demo.models[2] === '*1' && demo.models[inline + 1] === `*${inline}` && !demo.models[inline + 2]?.startsWith('*'), `the map's ${inline} inline models at 2…, as SV_SpawnServer numbered them`);
check(ITEMS.every((it, i) => !it || demo.configstrings[CS.ITEMS + i] === it[0]), 'CS_ITEMS carries every item\'s name');
const namedModels = demo.models.filter((m) => m && m[0] !== '*' && m !== demo.map);
check(namedModels.length > 5 && namedModels.every((m) => pak.has(m) || VWEP.includes(m.slice(1, -4))) && namedModels.includes('models/weapons/v_blast/tris.md2'), `the ${namedModels.length} models named are in the pak (the view weapons' "#" names aside), the blaster in hand among them`);
const namedSounds = demo.sounds.filter(Boolean);
check(namedSounds.length > 3 && namedSounds.every((s) => pak.has(`sound/${s}`)), `so are the ${namedSounds.length} sounds`);
check(demo.images.filter(Boolean).includes('i_health'), `and the images (${demo.images.filter(Boolean).join(', ')})`);
check(demo.frames.every((f, i) => i === 0 || f.serverframe === demo.frames[i - 1].serverframe + 1) && demo.frames.every((f, i) => f.deltaframe === (i ? demo.frames[i - 1].serverframe : -1)),
  'the frames are consecutive, each a delta from the one before, the first from none');
check(demo.frames.every((f) => f.areabits.length === Math.ceil(setup.bsp.areas.length / 8) && f.areabits.every((v) => v === 255)), 'every area is in the areabits');

// the player state against the rows
let viewOk = true, statsOk = true, gunOk = true, blendOk = true;
for (let i = 0; i < written.length; i++) {
  const [row] = written[i], ps = demo.frames[i].ps;
  if (!(near(ps.origin[0], row.PX, COORD) && near(ps.origin[1], row.PY, COORD) && near(ps.origin[2], row.PZ, COORD) && near(ps.viewoffset[2], row.VIEW_Z - row.PZ, 0.125 + 1e-6)
    && nearAngle(ps.viewangles[0], row.PITCH, ANGLE16) && nearAngle(ps.viewangles[1], row.YAW, ANGLE16) && ps.fov === 90 && ps.pmType === 0)) viewOk = false;
  if (!(ps.stats[1] === row.HEALTH && demo.images[ps.stats[0]] === 'i_health' && ps.stats[12] === row.INV_SEL && (row.INV_SEL ? demo.images[ps.stats[6]] === ITEMS[row.INV_SEL][1] : true))) statsOk = false;
  if (!(demo.models[ps.gunindex] === 'models/weapons/v_blast/tris.md2' && ps.gunframe >= 0)) gunOk = false;
  if (!(ps.rdflags === (row.WATERLEVEL >= 3 ? 1 : 0))) blendOk = false;
}
check(viewOk, 'every frame\'s player state has the row\'s origin (to an eighth), view offset, angles (to a 65536th of a turn), fov and a normal pm_type');
check(statsOk, 'the stats carry the health with its icon, the selected item with its icon');
check(gunOk, 'the gun in hand is the blaster, with a frame');
check(blendOk, 'rdflags say underwater as the row did');
const turned = written.findIndex(([r], i) => i && !near(r.YAW, written[i - 1][0].YAW, 1));
check(turned > 0 && nearAngle(demo.frames[turned].ps.viewangles[1], written[turned][0].YAW, ANGLE16) && !near(demo.frames[turned].ps.viewangles[1], demo.frames[turned - 1].ps.viewangles[1], 1),
  `the turn shows in the view angles (frame ${turned}: ${demo.frames[turned - 1].ps.viewangles[1].toFixed(1)} → ${demo.frames[turned].ps.viewangles[1].toFixed(1)})`);
const gunStepped = demo.frames.some((f, i) => i && f.ps.gunframe !== demo.frames[i - 1].ps.gunframe);
check(gunStepped, 'the gun\'s frame steps through its runs as the shots go');
const lagged = demo.frames.slice(turned, turned + 5).some((f) => Math.abs(f.ps.gunAngles[1]) > 0.5);
check(lagged, 'the gun lags behind the turn (SV_CalcGunOffset\'s gun angles)');

// the entities against the frames: the player is 1, the models where the rows had them, the brush models by name
const self = 1;
let entsOk = true, missing = 0, extra = 0, total = 0;
for (let i = 0; i < written.length; i++) {
  const [row, f, brushes] = written[i], fr = demo.frames[i];
  const me = fr.ents.get(self);
  if (!me || !near(me.origin[0], row.PX, COORD) || !near(me.origin[1], row.PY, COORD) || !nearAngle(me.angles[1], row.YAW, ANGLE8)) entsOk = false;
  const byId = new Map();
  for (const [n, s] of fr.ents) if (n !== self && demo.models[s.modelindex] && demo.models[s.modelindex][0] !== '*') byId.set(n, s);
  for (const e of f.ents) {
    total++;
    const name = res.models.get(e[1]).name;
    const hit = [...byId.values()].find((s) => demo.models[s.modelindex] === name && near(s.origin[0], e[4], COORD) && near(s.origin[1], e[5], COORD) && near(s.origin[2], e[6], COORD));
    if (!hit) { missing++; continue; }
    if (hit.frame !== e[2] || hit.skin !== e[3] || !nearAngle(hit.angles[1], e[8], ANGLE8) || !nearAngle(hit.angles[0], e[7], ANGLE8) || (hit.effects >>> 0) !== (e[10] >>> 0)) entsOk = false;
    byId.delete([...byId.entries()].find(([, s]) => s === hit)[0]);
  }
  extra += byId.size;
  // the brush models of the frame (those whose faces show, or the rows given) stand where the game has them
  for (const [n, s] of fr.ents) {
    const name = demo.models[s.modelindex];
    if (!name || name[0] !== '*') continue;
    const id = [...brushNames].find(([, nm]) => nm === name)?.[0];
    const b = brushes.find((r) => r[0] === id);
    if (!b || !near(s.origin[0], b[1], COORD) || !near(s.origin[1], b[2], COORD) || !near(s.origin[2], b[3], COORD) || s.frame !== b[7]) entsOk = false;
  }
}
check(entsOk && missing === 0 && extra === 0, `every model of every frame is an entity of the recording with its model, frame, skin, angles and effects, and nothing more (${total} rows; ${missing} missing, ${extra} extra), the player's entity 1 at the row's origin, the brush models where the game had them`);
const brushCount = new Set([...demo.frames.flatMap((f) => [...f.ents.values()])].map((s) => demo.models[s.modelindex]).filter((n) => n && n[0] === '*')).size;
check(brushCount > 0, `${brushCount} brush models appear by their inline names`);
// a baseline the first time, a delta after: the baselines are many, the frames small
check(demo.baselines.size >= 20 && [...demo.baselines.keys()].every((n) => n >= 1 && n < 1024), `${demo.baselines.size} baselines, numbered under 1024`);
const sizes = [];
off = 0; for (;;) { const len = dv.getInt32(off, true); if (len === -1) break; sizes.push(len); off += 4 + len; }
const tail = sizes.slice(-10);
check(Math.max(...tail) < 600, `the later frames are deltas: the last ten blocks are ${Math.min(...tail)}–${Math.max(...tail)} bytes`);
// the sounds and the effects: every tic's, the tic between two frames folded into the next
// (the player's shots are muzzle flashes and its steps and landings its entity's events, below: the sounds are the rest)
const ownShot = (s, row) => s[2] === playerEnt && s[3] === 1 && muzzleOf(s[4], row.WEAPON) >= 0;
const ownEvent = (s) => (s[2] === playerEnt && eventOf(s[4], true)) || eventOf(s[4], false);
const allSounds = tics.flatMap(([row, f]) => f.sounds.filter((s) => !ownShot(s, row) && !ownEvent(s))), allFx = tics.flatMap(([, f]) => f.fx);
const shots = tics.flatMap(([row, f]) => f.sounds.filter((s) => ownShot(s, row)).map((s) => [s, row]));
const steps = tics.flatMap(([, f]) => f.sounds.filter((s) => s[2] === playerEnt && eventOf(s[4], true) === EV.FOOTSTEP));
const gotSounds = demo.frames.flatMap((f) => f.sounds), gotFx = demo.frames.flatMap((f) => f.fx);
const kinds = (k) => allFx.filter((e) => [13, 15, 17].includes(e[1]) === k);
check(allSounds.length > 5 && gotSounds.length === allSounds.length && allSounds.every((s, i) => demo.sounds[gotSounds[i].num] === s[4] && near(gotSounds[i].vol, Math.round(s[5] * 255) / 255) && near(gotSounds[i].attn, Math.round(s[6] * 64) / 64)
  && near(gotSounds[i].pos[0], s[7], COORD) && gotSounds[i].chan === (s[3] & 7)),
  `every sound of the ${tics.length} tics is in the recording in order, with its name, volume, attenuation, channel and position (${allSounds.length})`);
const ownSounds = allSounds.filter((s) => s[2] === playerEnt);
check(ownSounds.length > 0 && gotSounds.filter((s) => s.ent === self).length === ownSounds.length, `the player's own sounds name entity 1 (${ownSounds.length})`);
// the player's shots: svc_muzzleflash on entity 1 with the blaster's MZ_ number, one a shot, in order; no shot's sound
const flashes = demo.frames.flatMap((f) => f.flashes);
check(shots.length > 3 && flashes.length === shots.length && flashes.every((m, i) => !m.monster && m.ent === self && m.weapon === (muzzleOf(shots[i][0][4], shots[i][1].WEAPON) | (shots[i][0][5] < 0.5 ? MZ_SILENCED : 0)))
  && flashes.every((m) => m.weapon === MZ.BLASTER) && !demo.sounds.includes('weapons/blastf1a.wav'),
  `the player's ${shots.length} shots are muzzle flashes on entity 1 (MZ_BLASTER), not sounds (CL_ParseMuzzleFlash plays and lights them)`);
// its footsteps: EV_FOOTSTEP on entity 1 in the frame they fall in (one an entity a frame, as the server sent them), none a sound
const stepFrames = demo.frames.filter((f) => f.ents.get(self)?.event === EV.FOOTSTEP).length;
check(steps.length > 0 && stepFrames > 0 && stepFrames <= steps.length && !demo.sounds.some((n) => /^player\/step/.test(n)),
  `the player's ${steps.length} footsteps are EV_FOOTSTEP on entity 1 in ${stepFrames} frames, not sounds`);
const te = kinds(false);
const normN = (k, n) => (k === 10 && n === 0 ? (6 << 8) | 0xe0 : n);
check(te.length > 3 && gotFx.length === te.length && te.every((e, i) => gotFx[i][1] === e[1] && near(gotFx[i][2], e[2], COORD) && near(gotFx[i][3], e[3], COORD) && near(gotFx[i][4], e[4], COORD) && gotFx[i][8] === normN(e[1], e[8])),
  `every temporary entity the client knows is in the recording as its kind, where it was (${te.length}: ${[...new Set(te.map((e) => e[1]))].join(', ')}${kinds(true).length ? `; ${kinds(true).length} of the port's own kinds left out` : ''})`);
const bolt = te.find((e) => e[1] === 6);
if (bolt) { const g = gotFx[te.indexOf(bolt)]; check(near(g[5] * g[5] + g[6] * g[6] + g[7] * g[7], 1, 1e-3), 'a blaster hit\'s direction comes back as a normal of the table'); }
const foldFrame = demo.frames.findIndex((f, i) => i && f.sounds.length >= 2);
check(foldFrame > 0 || allSounds.length < 2, 'the sounds of the tic between two frames come with the next frame');
// the prints
const msgs = []; for (const [r] of tics) if (r.MSG && r.MSG !== msgs.at(-1)) msgs.push(r.MSG);
const gotPrints = demo.frames.flatMap((f) => f.prints);
check(gotPrints.length === msgs.length && msgs.every((m, i) => gotPrints[i][0] === 2 && gotPrints[i][1] === m + '\n'), `the messages are svc_print at PRINT_HIGH, each once (${msgs.length}: ${msgs.map((m) => JSON.stringify(m)).join(', ') || 'none'})`);

// ── an entity gone: a monster killed is removed from the frames; a block too full waits (the map started again:
// the start has seven models in view, and a 100-byte block holds the player state and one or two of them) ──
const walk2 = cmd({ fwd: 1 });
await session.startMap('demo1', { newGame: true, skill: 2, seed: 1 });
const before = (await q("SELECT COUNT(*) FROM ents WHERE classname STARTING WITH 'monster_' AND health > 0"))[0][0];
await db.exec('UPDATE ents SET health = 1 WHERE classname STARTING WITH \'monster_\'');
const rec2 = new DemoRecorder({ map: 'demo1', res, bsp: setup.bsp, mapBytes, setup, playerEnt, brushNames, levelname, blockMax: 100 });
let killedAt = -1, seen = new Set();
for (let i = 0; i < 60; i++) {
  const row = await session.tic(i < 10 ? walk2 : cmd({ fire: 1, yaw: i % 2 ? 4 : -4 }));
  const f = await session.frame();
  for (const e of f.ents) seen.add(e[0]);
  rec2.frame(row, f);
  const alive = (await q("SELECT COUNT(*) FROM ents WHERE classname STARTING WITH 'monster_' AND health > 0"))[0][0];
  if (killedAt < 0 && alive < before) killedAt = rec2.frames;
}
const b2 = rec2.finish();
const d2 = parseDemo(b2);
asClient(b2, d2, 'the second recording');
check(d2.frames.length === rec2.frames && d2.blocks === rec2.blocks, `a recording with 100-byte blocks reads back whole (${d2.blocks} blocks, ${d2.frames.length} frames)`);
check(rec2.dropped > 0 && rec2.oversize === 1, `the entities that did not fit a block waited for the next (${rec2.dropped} times); the one block over the limit is the status bar's configstring, longer than that by itself`);
const seenBack = new Set([...d2.frames.flatMap((f) => [...f.ents.keys()])]);
check(seenBack.size >= 8, `and every one came in a later frame (${seenBack.size} entities over ${d2.frames.length} frames)`);
const removed = d2.frames.some((f, i) => i && [...d2.frames[i - 1].ents.keys()].some((n) => !f.ents.has(n)));
check(removed, 'an entity gone from the frame is removed from the recording (U_REMOVE)');

// ── a joined page's recording: the frames the host sends it (HostLink → GuestLink, as the page gets them), the brush
// models named by their faces, its own entity in no frame; the view and the level's name as the host's rows and map
// message had them ──
{
  const [la, lb] = Loopback.pair();
  const host = new HostLink(new Link(la)), guest = new GuestLink(new Link(lb));
  const modelOfFace = new Int32Array(setup.bsp.faces.length).fill(-1);
  setup.bsp.models.forEach((bm, mi) => { for (let fi = bm.firstFace; fi < bm.firstFace + bm.numFaces; fi++) modelOfFace[fi] = mi; });
  await session.startMap('demo1', { newGame: true, skill: 2, seed: 1 });
  const grec = new DemoRecorder({ map: 'demo1', res, bsp: setup.bsp, mapBytes, setup: { sky: setup.sky, skyRotate: setup.skyRotate, skyAxis: setup.skyAxis, cdTrack: setup.cdTrack }, playerEnt: 0, levelname, fov: 90, netname: 'guest' });
  const rows = [], brushSeen = new Set();
  for (let i = 0; i < 40; i++) {
    const row = await session.tic(cmd({ fwd: 1, fire: i % 8 === 0 ? 1 : 0, yaw: i > 20 ? 4 : 0 }));
    const f = await session.frame({ client: 1, sqlRenderer: false, boxes: true });
    host.sendFrame(row, f, { sounds: f.sounds, fx: f.fx, dt: 0.05 });
    const got = guest.take();
    for (const face of got.frame.faces) if (face.length === 5 && face[1] && !grec.brushNames.has(face[1]) && modelOfFace[face[0]] > 0) { grec.brushNames.set(face[1], `*${modelOfFace[face[0]]}`); brushSeen.add(face[1]); }
    grec.frame(got.row, got.frame);
    rows.push(got.row);
  }
  const gbytes = grec.finish();
  const gdemo = parseDemo(gbytes);
  asClient(gbytes, gdemo, 'a guest\'s recording from the host\'s frames');
  const gwritten = rows.filter((r, i) => i === 0 || Math.floor(Math.round(r.TIME_ * 20) / 2) > Math.floor(Math.round(rows[i - 1].TIME_ * 20) / 2));
  check(gdemo.frames.length === grec.frames && grec.frames === gwritten.length && grec.frames >= 19 && grec.oversize === 0,
    `a guest's recording from the host's frames reads back whole: ${gdemo.frames.length} frames of 40 tics, every block under the limit`);
  check(gdemo.levelname === levelname && gdemo.configstrings[CS.SKY] === setup.sky && gdemo.configstrings[CS.CDTRACK] === String(setup.cdTrack) && gdemo.configstrings[CS.PLAYERSKINS] === 'guest\\male/grunt' && gdemo.configstrings[CS.MAPCHECKSUM] === String(blockChecksum(mapBytes)),
    'its header has the level\'s name and the sky from the map message, the guest\'s name, the map\'s checksum');
  const gview = gwritten.every((r, i) => near(gdemo.frames[i].ps.origin[0], r.PX, COORD) && near(gdemo.frames[i].ps.origin[1], r.PY, COORD) && nearAngle(gdemo.frames[i].ps.viewangles[1], r.YAW, ANGLE16) && gdemo.frames[i].ps.stats[1] === r.HEALTH);
  check(gview, 'every frame\'s player state is the row the host sent: the origin, the yaw, the health');
  const gbrush = new Set([...gdemo.frames.flatMap((f) => [...f.ents.values()])].map((s) => gdemo.models[s.modelindex]).filter((n) => n && n[0] === '*'));
  check(gbrush.size > 0 && gbrush.size === brushSeen.size && [...gbrush].every((n) => [...grec.brushNames.values()].includes(n)), `the brush models the frames showed are in it by their inline names, named by their faces (${gbrush.size})`);
  const gmodels = new Set([...gdemo.frames.flatMap((f) => [...f.ents.values()])].map((s) => gdemo.models[s.modelindex]).filter((n) => n && n[0] !== '*'));
  check(gmodels.size > 0 && [...gmodels].every((n) => pak.has(n)) && gdemo.frames.every((f) => f.ents.get(1) && !near(f.ents.get(1).origin[0], 0) && f.sounds.every((s) => s.ent !== 1 || gdemo.sounds[s.num])),
    `the models the host's frames carried are entities of the recording (${gmodels.size} models), the player entity 1 at the row's origin`);
  const gsounds = gdemo.frames.flatMap((f) => f.sounds);
  check(gsounds.length > 2 && gsounds.some((s) => gdemo.sounds[s.num] === 'weapons/blastf1a.wav'), `the sounds the frames carried are in it, the blaster's shots among them (${gsounds.length})`);
}

// ── played back: DemoPlayer over the map, a frame painted ──
const player = new DemoPlayer(demo, { modelId: (n) => res.byName.get(n) });
check(near(player.duration, (demo.frames.length - 1) * 0.1), `the recording lasts ${player.duration.toFixed(1)} s`);
let st = player.at(0);
check(near(st.view.x, written[0][0].PX, COORD) && near(st.view.viewZ, written[0][0].VIEW_Z, 0.125 + COORD) && st.ents.length > 0 && st.ents.every((e) => res.models.has(e[1])),
  `at 0 the view is the first row's, with ${st.ents.length} entities the painter knows`);
const mid = player.at(0.05);
check(near(mid.view.x, (written[0][0].PX + written[1][0].PX) / 2, COORD) && mid.frac === 0.5, 'halfway to the second frame the view is halfway between the rows');
st = player.at(player.duration);
check(st.events.sounds.length + player.at(0).events.sounds.length >= 0 && player.finished, 'played to the end');
const session2 = new Session(db);
session2.use(pak, res);
await session2.startMap('demo1', { newGame: true, skill: 2, seed: 1 });
await session2.demoBegin();
st = (new DemoPlayer(demo, { modelId: (n) => res.byName.get(n) })).at(1.0);
const frame = await session2.demoFrame(st.view, st.brushes);
const cm = loadColormap(pak);
const stubCanvas = { width: 320, height: 240, getContext: () => ({ createImageData: (wd, h) => ({ width: wd, height: h, data: new Uint8ClampedArray(wd * h * 4) }), putImageData() {} }) };
const r = new Renderer(stubCanvas, { palette: cm.palette, colormap: cm.colormap, alphamap: cm.alphamap, pak });
r.setSize(320, 240);
r.setResources(res);
const v = st.view;
r.beginFrame({ x: v.x, y: v.y, z: v.viewZ, yaw: v.yaw, pitch: v.pitch, roll: v.roll, fov: 90 });
const frames = new Map();
for (const [id, [fr, eff]] of frame.brushFrames) frames.set(id, entityFrame(fr, eff, 0));
r.drawFaceList(frame.faces, st.lights, 0, frames, frame.brushAngles);
let drawn = 0;
for (const e of st.ents) { const m = res.models.get(e[1]); if (e[12] === 'M' && m.mdl) { r.drawAlias(m.mdl, e[2], e[3], [e[4], e[5], e[6]], [e[7], e[8], e[9]], lightPoint(setup.bsp, e[4], e[5], e[6]), { time: 0 }); drawn++; } }
check(frame.faces.length > 50 && new Set(r.fb).size > 16 && drawn > 0, `a second later the recording paints over the map: ${frame.faces.length} faces, ${drawn} models`);

// a model the pak lacks (a coop game's other client, on the player model's row without a mesh) is recorded by its name, as Quake
// recorded players/male/tris.md2, and played back onto the same row, which the painter's stand-in draws: its frame and skin kept
{
  const pm = res.placeholders?.get(PLAYER_MODEL);
  const rec3 = new DemoRecorder({ map: 'demo1', res, bsp: setup.bsp, mapBytes, setup, playerEnt, brushNames, levelname });
  const other = Number((await q("SELECT MAX(id) FROM ents"))[0][0]) + 1000;
  for (let i = 0; i < 6; i++) {
    const row = await session.tic(cmd());
    const f = await session.frame();
    f.ents.push([other, pm, 40 + (i % 6), 1, row.PX + 64, row.PY, row.PZ, 0, 180, 0, 0, 0, 'M', 0]);
    rec3.frame(row, f);
  }
  const b3 = rec3.finish();
  const d3 = parseDemo(b3);
  asClient(b3, d3, 'a recording with a client on the placeholder row');
  const mi = d3.models.indexOf(PLAYER_MODEL);
  const recorded = d3.frames.some((fr) => [...fr.ents.values()].some((s) => s.modelindex === mi && s.skin === 1));
  const p3 = new DemoPlayer(d3, { modelId: (nm) => demoModelId(res, nm) });
  const st3 = p3.at(d3.frames.at(-1).time);
  const back = st3.ents.find((e) => e[1] === pm);
  check(pm != null && mi > 0 && recorded && back && back[3] === 1 && back[2] >= 40 && back[2] < 46,
    `a client on the player model's row without a mesh is recorded by its model's name (CS_MODELS ${mi}) and played back on that row, its run frame and skin kept (${JSON.stringify(back?.slice(1, 4))})`);
}

// a coop game's recording names every client (SV_ServerRecord_f wrote every configstring): maxclients the game's clients,
// CS_PLAYERSKINS + n each one's name and skin (an empty name the game's "player N"), and a client joining while it records
// (a guest connecting to the host) comes in with its configstring and raises maxclients
{
  const rec4 = new DemoRecorder({ map: 'demo1', res, bsp: setup.bsp, mapBytes, setup, playerEnt, brushNames, levelname,
    clients: [{ name: 'host', skin: 'female/athena' }, { name: '', skin: '' }] });
  for (let i = 0; i < 6; i++) {
    if (i === 3) rec4.clientinfo(3, 'joiner', 'male/cipher');
    const row = await session.tic(cmd());
    rec4.frame(row, await session.frame());
  }
  const b4 = rec4.finish();
  const d4 = parseDemo(b4);
  asClient(b4, d4, 'a coop recording');
  const cs = (n) => d4.configstrings[CS.PLAYERSKINS + n];
  check(d4.configstrings[CS.MAXCLIENTS] === '3' && cs(0) === 'host\\female/athena' && cs(1) === 'player 2\\male/grunt' && cs(2) === 'joiner\\male/cipher' && !cs(3) && rec4.oversize === 0,
    `a coop recording has every client in its configstrings: maxclients ${d4.configstrings[CS.MAXCLIENTS]}, ${[0, 1, 2].map(cs).join(', ')}`);
}

// a guest's recording (client 2, the host's clients sent it): playernum its number less one, its own entity 2, the host's
// entity 1 by its id, every other entity past the clients' numbers, and every client's configstring; played back, the
// view is entity 2 and the host's entity is drawn. The clients' entities are on modelindex 255 with skinnum their client
// number less one (PutClientInServer), which Quake 2 draws with that client's CS_PLAYERSKINS model and skin; a body a
// client left keeps its client's state (CopyToBodyQue), on 255 with that client's skinnum, and the actor on the same
// model keeps the model's own index
{
  const pm = res.placeholders?.get(PLAYER_MODEL);
  const hostEnt = Number((await q("SELECT MAX(id) FROM ents"))[0][0]) + 2000;
  const rec5 = new DemoRecorder({ map: 'demo1', res, bsp: setup.bsp, mapBytes, setup, playerEnt: 0, brushNames, levelname, client: 2,
    clients: [{ name: 'host', skin: 'female/athena', ent: hostEnt }, { name: 'guest', skin: 'male/grunt', ent: hostEnt + 1 }],
    isBody: (id) => id === hostEnt + 5 });
  const rows5 = [];
  for (let i = 0; i < 6; i++) {
    const row = await session.tic(cmd());
    const f = await session.frame();
    f.ents.push([hostEnt, pm, 40, 0, row.PX + 64, row.PY, row.PZ, 0, 180, 0, 0, 0, 'M', 0]);
    f.ents.push([hostEnt + 5, pm, 0, 0, row.PX - 64, row.PY, row.PZ, 0, 0, 0, 0, 0, 'M', 0]);   // (the host's body, its skin the host's number)
    f.ents.push([hostEnt + 6, pm, 3, 0, row.PX, row.PY + 64, row.PZ, 0, 0, 0, 0, 0, 'M', 0]);   // (the actor on the player model: no body)
    if (rec5.frame(row, f)) rows5.push(row);
  }
  const b5 = rec5.finish();
  const d5 = parseDemo(b5);
  asClient(b5, d5, 'a guest\'s coop recording');
  const mi = d5.models.indexOf(PLAYER_MODEL);
  const last = d5.frames.at(-1), row5 = rows5.at(-1);
  const others = [...new Set(d5.frames.flatMap((fr) => [...fr.ents.keys()]))].filter((n) => n !== 1 && n !== 2);
  const body = others.map((n) => last.ents.get(n)).find((s) => s && near(s.origin[0], row5.PX - 64, COORD));
  const actor = others.map((n) => last.ents.get(n)).find((s) => s && near(s.origin[1], row5.PY + 64, COORD));
  check(d5.playernum === 1 && d5.configstrings[CS.MAXCLIENTS] === '2' && d5.configstrings[CS.PLAYERSKINS] === 'host\\female/athena' && d5.configstrings[CS.PLAYERSKINS + 1] === 'guest\\male/grunt'
    && last.ents.get(1)?.modelindex === 255 && last.ents.get(1)?.skin === 0 && last.ents.get(1)?.frame === 40 && last.ents.get(2)?.modelindex === 255 && (last.ents.get(2)?.skin & 0xff) === 1 && last.ents.get(2).skin >> 8 === weapModel(row5.WEAPON) && weapModel(row5.WEAPON) > 0
    && last.ents.get(1).modelindex2 === 255 && last.ents.get(2).modelindex2 === 255
    && near(last.ents.get(2)?.origin[0], row5.PX, COORD) && others.length > 0 && others.every((n) => n > 4) && mi > 0 && mi < 255 && body?.modelindex === 255 && body.skin === 0 && actor?.modelindex === mi && actor.frame === 3,
    `a guest's recording is client 2's: playernum ${d5.playernum}, the host's entity 1 and its own 2 on modelindex 255 with skinnum 0 and 1, the host's body on 255 with the host's, the actor on the player model's own index (${mi}), the rest from ${Math.min(...others)}, both clients named`);
  // as Quake 2's client draws them: the host's entity and its body with the female model and the athena skin its
  // configstring names, the guest's own with the male's (left out of the view, RF_VIEWERMODEL), the actor with the
  // model its index names
  const cl5 = clRead(b5), fl = cl5.frames.at(-1);
  const bodyNum = [...last.ents].find(([, s]) => s === body)?.[0], actorNum = [...last.ents].find(([, s]) => s === actor)?.[0];
  check(fl.models.get(1)?.model === 'players/female/tris.md2' && fl.models.get(1)?.skin === 'players/female/athena.pcx' && fl.models.get(2)?.model === PLAYER_MODEL
    && fl.models.get(bodyNum)?.skin === 'players/female/athena.pcx' && fl.models.get(actorNum)?.model === PLAYER_MODEL && fl.models.get(actorNum)?.skin === null,
    `Quake 2's client draws the host's entity and its body from its CS_PLAYERSKINS (${JSON.stringify(fl.models.get(bodyNum))}), the actor from its model's index`);
  // played back here: the host's on the player model's row (the page has no female model: CL_LoadClientinfo's male),
  // its skin the client number, as the game's own row had it; the body as it was
  const p5 = new DemoPlayer(d5, { modelId: (nm) => demoModelId(res, nm) });
  const st5 = p5.at(last.time);
  const host5 = st5.ents.find((e) => e[0] === 1);
  check(st5.ents.filter((e) => e[1] === pm).length === 3 && host5?.[1] === pm && host5[3] === 0 && host5[2] === 40 && !st5.ents.some((e) => e[0] === 2) && near(st5.view.x, row5.PX, COORD),
    `played back, the view is the guest's entity, the host's (${JSON.stringify(host5?.slice(1, 4))}), its body and the actor drawn`);
}

// a client joining while it records is drawn from its configstring as it comes: before its CS_PLAYERSKINS a client with
// none (the male's), after it the model it names; a client on an index past the configstrings' (none named) the male's
{
  const pm = res.placeholders?.get(PLAYER_MODEL);
  const hostEnt = Number((await q("SELECT MAX(id) FROM ents"))[0][0]) + 3000;
  const rec6 = new DemoRecorder({ map: 'demo1', res, bsp: setup.bsp, mapBytes, setup, playerEnt, brushNames, levelname,
    clients: [{ name: 'host', skin: 'male/grunt', ent: playerEnt }, { name: 'second', skin: 'cyborg/oni911', ent: hostEnt }] });
  // (the second client holds the machinegun, the third the railgun until it dies at the sixth tic: the weapon in each
  // hand as the host's player rows say, and none on a dead client)
  for (let i = 0; i < 8; i++) {
    if (i === 4) rec6.clientinfo(3, 'third', 'female/jezebel', hostEnt + 1);
    const row = await session.tic(cmd());
    const f = await session.frame();
    f.ents.push([hostEnt, pm, 0, 1, row.PX + 64, row.PY, row.PZ, 0, 180, 0, 0, 0, 'M', 0]);
    if (i >= 4) f.ents.push([hostEnt + 1, pm, 0, 2, row.PX + 96, row.PY, row.PZ, 0, 180, 0, 0, 0, 'M', 0]);
    // (the clients' own sounds as the game names them by gender, and the actor's, no client's, on the same names)
    // (the shots, steps and teleports of the clients, and an item respawning: muzzle flashes and entity events below)
    if (i === 6) {
      f.sounds.push([9101, 0, hostEnt, 1, 'weapons/machgf3b.wav', 1, 1, row.PX + 64, row.PY, row.PZ]);       // (the second's machinegun)
      f.sounds.push([9102, 0, hostEnt + 1, 1, 'weapons/railgf1a.wav', 0.2, 1, row.PX + 96, row.PY, row.PZ]);  // (the third's, silenced)
      f.sounds.push([9103, 0, hostEnt, 0, 'misc/tele1.wav', 1, 1, row.PX + 64, row.PY, row.PZ]);
      f.fx.push([9104, 5, row.PX + 64, row.PY, row.PZ + 1, 0, 0, 0, 0]);                                    // (its splash: the event's)
      f.fx.push([9105, 5, row.PX + 640, row.PY, row.PZ, 0, 0, 0, 0]);                                       // (a teleporter's far off: stays)
      f.sounds.push([9106, 0, hostEnt + 1, 3, 'player/step2.wav', 1, 1, row.PX + 96, row.PY, row.PZ]);
      f.sounds.push([9107, 0, hostEnt + 77, 3, 'player/step3.wav', 1, 1, row.PX, row.PY, row.PZ]);         // (no client's: a sound)
      f.sounds.push([9108, 0, hostEnt + 78, 2, 'items/respawn1.wav', 1, 2, row.PX + 300, row.PY, row.PZ]);  // (an item out of view: a sound)
    }
    if (i === 5) {
      f.sounds.push([9001, 0, playerEnt, 2, 'player/male/jump1.wav', 1, 1, row.PX, row.PY, row.PZ]);
      f.sounds.push([9002, 0, hostEnt, 2, 'player/male/pain50_1.wav', 1, 1, row.PX + 64, row.PY, row.PZ]);
      f.sounds.push([9003, 0, hostEnt + 1, 2, 'player/female/death2.wav', 1, 1, row.PX + 96, row.PY, row.PZ]);
      f.sounds.push([9004, 0, hostEnt + 40, 2, 'player/male/pain100_1.wav', 1, 1, row.PX, row.PY + 64, row.PZ]);
    }
    rec6.frame(row, f, { weapons: new Map([[hostEnt, [i === 6 ? 16 : 8, false]], [hostEnt + 1, [512, i >= 7]]]) });
  }
  const b6 = rec6.finish();
  const d6 = parseDemo(b6);
  asClient(b6, d6, 'a coop recording a client joins');
  const cl6 = clRead(b6), fl = cl6.frames.at(-1);
  const on255 = d6.frames.every((fr) => [...fr.ents].every(([n, s]) => (n <= 3) === (s.modelindex === 255)));
  check(on255 && fl.models.get(2)?.model === 'players/cyborg/tris.md2' && fl.models.get(3)?.model === 'players/female/tris.md2' && fl.models.get(3)?.skin === 'players/female/jezebel.pcx'
    && d6.models.indexOf(PLAYER_MODEL) < 0,
    `the clients' entities (1 to 3) and only theirs are on 255, drawn as cyborg and female as their configstrings say, the player model never named: ${fl.models.get(2)?.model}, ${fl.models.get(3)?.model}`);
  const p6 = new DemoPlayer(d6, { modelId: (nm) => demoModelId(res, nm) });
  const st6 = p6.at(d6.frames.at(-1).time);
  check(st6.ents.filter((e) => e[1] === pm).map((e) => e[3]).sort().join() === '1,2' && st6.ents.length === p6.at(d6.frames.at(-1).time).ents.length,
    `played back on the player model's row with their client numbers as skins, no weapon drawn where the page has none (${st6.ents.filter((e) => e[1] === pm).map((e) => `${e[0]}:${e[3]}`)})`);
  // the shots: the second client's chaingun (its weapon then) MZ_CHAINGUN1 on entity 2, the third's silenced railgun
  // MZ_RAILGUN | MZ_SILENCED on 3, no sound of them; its teleport EV_PLAYER_TELEPORT on 2 and its splash the event's (the
  // far teleporter's stays a temp entity); the third's footstep EV_FOOTSTEP on 3; a step on no client's entity and an
  // item's respawn out of view stay sounds
  const snd6 = (nm) => d6.configstrings.slice(CS.SOUNDS, CS.SOUNDS + 256).includes(nm);
  const fl6 = d6.frames.flatMap((f) => f.flashes);
  const evFrame = d6.frames.find((f) => f.ents.get(2)?.event);
  const tents = d6.frames.flatMap((f) => f.fx).filter((e) => e[1] === 5);
  check(fl6.length === 2 && fl6.some((m) => m.ent === 2 && m.weapon === MZ.CHAINGUN1) && fl6.some((m) => m.ent === 3 && m.weapon === (MZ.RAILGUN | MZ_SILENCED))
    && !snd6('weapons/machgf3b.wav') && !snd6('weapons/railgf1a.wav'),
    `the clients' shots are muzzle flashes: ${fl6.map((m) => `${m.ent}: ${m.weapon}`).join(', ')}`);
  check(evFrame?.ents.get(2).event === EV.PLAYER_TELEPORT && evFrame.ents.get(3)?.event === EV.FOOTSTEP && tents.length === 1 && Math.abs(tents[0][2] - (evFrame.ents.get(1).origin[0] + 640)) < 1
    && snd6('player/step3.wav') && snd6('items/respawn1.wav') && !snd6('misc/tele1.wav') && !snd6('player/step2.wav') && !d6.frames.some((f, i) => i && f !== evFrame && f.ents.get(2)?.event),
    `the second's teleport and the third's step are their entities' events (${evFrame?.ents.get(2).event}, ${evFrame?.ents.get(3)?.event}), once; the far splash, a step on no client and an item out of view as before`);
  // played back: the flashes as their sounds (the machinegun's one of five, the silenced quiet) and their lights, the
  // events as CL_EntityEvent played them (the teleport's sound and splash, the step)
  const p6e = new DemoPlayer(d6, { modelId: (nm) => demoModelId(res, nm) });
  const ix = d6.frames.indexOf(evFrame);
  p6e.at(d6.frames[ix - 1].time);
  const st6e = p6e.at(evFrame.time);
  const sr = p6e.soundRows(st6e.events, st6e.frame, st6e.view, () => 0.5);
  const names = sr.rows.map((r) => r[4]);
  check(names.includes('weapons/machgf3b.wav') && sr.rows.some((r) => r[4] === 'weapons/railgf1a.wav' && r[5] === 0.2) && names.includes('misc/tele1.wav') && names.some((n) => /^player\/step/.test(n))
    && sr.fx.filter((e) => e[1] === 15).length === 2 && sr.fx.some((e) => e[1] === 5),
    `played back: ${names.join(', ')}; ${sr.fx.length} effects (the muzzles' lights, the teleport's splash)`);
  // the weapons: the view weapons named after the inline models in WEAP_'s order, the second client's machinegun
  // (weapmodel 4) in its hand, the third's railgun (10) until it died, then none; Quake 2's client draws the cyborg's
  // w_machinegun.md2; here, a page with players/male/w_machinegun.md2 draws it on the second client's frame and place
  const hashes = d6.models.filter((n) => n && n[0] === '#');
  const sec = d6.frames.at(-1).ents.get(2), third = d6.frames.at(-1).ents.get(3), thirdBefore = d6.frames.find((fr) => fr.ents.get(3))?.ents.get(3);
  check(hashes.join() === VWEP.map((w) => `#${w}.md2`).join() && hashes.length === 11 && sec?.modelindex2 === 255 && sec.skin >> 8 === 4
    && thirdBefore?.modelindex2 === 255 && thirdBefore.skin >> 8 === 10 && third?.modelindex2 === 0,
    `the view weapons are named (${hashes[0]} to ${hashes.at(-1)}), the second client's machinegun in its hand (${sec?.skin >> 8}), the third's railgun (${thirdBefore?.skin >> 8}) until it died (modelindex2 ${third?.modelindex2})`);
  check(fl.models.get(2)?.weapon === 'players/cyborg/w_machinegun.md2' && fl.models.get(3)?.weapon === null && cl6.frames.some((fr) => fr.models.get(3)?.weapon === 'players/female/w_railgun.md2'),
    `Quake 2's client draws the weapons from the clients' directories: ${fl.models.get(2)?.weapon}, ${cl6.frames.find((fr) => fr.models.get(3)?.weapon)?.models.get(3).weapon}`);
  // the sounds: a client's own as "*" names, which Quake 2's client resolves by the entity's model (S_RegisterSexedSound:
  // the host's jump the male's, the cyborg's pain from players/cyborg, the female's death from players/female), the
  // actor's kept as named; played back here by the client's model too, the page's audio falling back to the male's
  const snd = (nm) => d6.configstrings.slice(CS.SOUNDS, CS.SOUNDS + 256).includes(nm);
  const sx = (ent) => cl6.sexed.find((e) => e.ent === ent)?.file;
  check(snd('*jump1.wav') && snd('*pain50_1.wav') && snd('*death2.wav') && snd('player/male/pain100_1.wav') && !snd('player/male/jump1.wav')
    && sx(1) === 'players/male/jump1.wav' && sx(2) === 'players/cyborg/pain50_1.wav' && sx(3) === 'players/female/death2.wav' && cl6.sexed.length === 3,
    `a client's own sounds are "*" names, the actor's as named; Quake 2's client plays ${cl6.sexed.map((e) => `${e.ent}: ${e.file}`).join(', ')}`);
  const p6s = new DemoPlayer(d6, { modelId: (nm) => demoModelId(res, nm) });
  const evs = { sounds: [], fx: [], prints: [], centerprints: [], flashes: [], configs: [], entityEvents: [] };
  for (const fr of d6.frames) { p6s.at(fr.time); evs.sounds.push(...fr.sounds); }
  const rows6 = p6s.soundRows(evs, d6.frames.at(-1), p6s.at(d6.frames.at(-1).time).view, () => 0).rows.map((r) => r[4]);
  const fall = p6s.soundRows({ ...evs, sounds: [], entityEvents: [{ ent: 3, event: 4, state: d6.frames.at(-1).ents.get(3) }] }, d6.frames.at(-1), p6s.at(d6.frames.at(-1).time).view, () => 0).rows[0]?.[4];
  check(['player/male/jump1.wav', 'player/cyborg/pain50_1.wav', 'player/female/death2.wav', 'player/male/pain100_1.wav'].every((nm) => rows6.includes(nm)) && fall === 'player/female/fall2.wav',
    `played back here by each client's model (${rows6.filter((nm) => /^player\/(male|cyborg|female)\/(jump|pain|death)/.test(nm)).join(', ')}), the third's fall too (${fall})`);
  const gunId = 9999;
  const p6g = new DemoPlayer(d6, { modelId: (nm) => (nm === 'players/male/w_machinegun.md2' ? gunId : demoModelId(res, nm)) });
  const stg = p6g.at(d6.frames.at(-1).time);
  const gun = stg.ents.find((e) => e[1] === gunId), body2 = stg.ents.find((e) => e[0] === 2 && e[1] === pm);
  check(gun && body2 && gun[0] === 2 && gun[3] === 0 && gun[2] === body2[2] && gun[4] === body2[4] && stg.ents.filter((e) => e[1] === gunId).length === 1,
    `a page that has the weapon's model draws it in the second client's hand (the male's for the cyborg, CL_LoadClientinfo's fallback), on its frame and place; none for the dead third`);
  // a recorder's own models stop at 254 (255 is the clients' mark): the 255th model name gets no index
  const rec7 = new DemoRecorder({ map: 'demo1', res, bsp: setup.bsp, mapBytes, setup, playerEnt, brushNames, levelname });
  let lastIndex = 0, refused = 0;
  for (let i = 0; i < 300; i++) { const k = rec7.model(`models/test/${i}.md2`); if (k) lastIndex = k; else refused++; }
  check(lastIndex === 254 && refused > 0, `the recorder's model indices stop at ${lastIndex}, leaving 255 to the clients`);
}

await db.close();
console.log(failures ? `${failures} FAILED` : 'all good');
process.exit(failures ? 1 : 0);
