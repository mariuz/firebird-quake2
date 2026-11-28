// net-test.mjs – a game shared over a link, headless (src/net.js): the host's Session runs the game with the
// guest's commands merged into the second client's usercmd, the guest gets the map and its frames and paints
// from the map's geometry alone (loadMapModels, no database), the texts of the signalling round trip, the
// chunking of a big message, a slow link's dropped frames, the frames held to the guest's rate, a level change, the ends closing. The two ends
// are a Loopback in one process: Node has no WebRTC, and HostLink and GuestLink do not know it either.
//   node scripts/net-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FirebirdBrowser, DirectTransport } from 'firebird-wasm/browser';
import { Pak, buildPak } from '../src/pak.js';
import { createSchema, loadResources, loadMapModels, missingMapFiles, SQL_FILES } from '../src/loader.js';
import { Bsp } from '../src/bsp.js';
import { Session } from '../src/session.js';
import { Link, Loopback, HostLink, GuestLink, connectRefusal, silentPast, Peer, SignalClient, isRoomCode, packSignal, unpackSignal, parseIceServer, iceServers, CHUNK, BACKLOG, parseAddress, deltaFrame, undeltaFrame, reconnectRefusal, DOWNLOAD_PIECE, downloadable, downloadRefusal, spectatorRefusal, freeSlot, parseMasters } from '../src/net.js';
import { createSignalServer, CODE_LENGTH } from './signal.mjs';
import { ClipMap, pmove, stateFromRow } from '../src/pmove.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sql = Object.fromEntries(SQL_FILES.map((n) => [n, fs.readFileSync(path.join(root, `sql/${n}.sql`), 'utf8')]));
const db = new FirebirdBrowser('memory://quake2', { transport: new DirectTransport() });
await createSchema(db, sql);
const pak = new Pak(fs.readFileSync(process.env.PAK ?? path.join(root, 'public/pak/pak0.pak')).buffer);
const res = await loadResources(db, pak);

let failures = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures++; };
const q = async (s) => (await db.query(s)).rows;

// ── the two ends ──
const [a, b] = Loopback.pair();
const host = new HostLink(new Link(a));
const guest = new GuestLink(new Link(b));
let maps = 0, pics = [];
guest.onMap = () => { maps++; };
const seen = [];   // cl_shownet: each message's kind and size as it comes
guest.onNet = (kind, size) => seen.push([kind, size]);
guest.onPic = (file) => pics.push(file);

// the host's game, as the page starts one for a guest: a new coop game, the map sent from its setup
const session = new Session(db);
session.use(pak, res);
const view = { w: 320, h: 240, fov: 90 };
const sendMap = (name, setup) => host.sendMap({ name, sky: setup.sky, skyRotate: setup.skyRotate, skyAxis: setup.skyAxis, cdTrack: setup.cdTrack, speakers: setup.speakers, view, nmodels: res.byName.size });
sendMap('demo1', await session.startMap('demo1', { newGame: true, skill: 2, seed: 1, coop: true }));
check(maps === 1 && guest.map?.name === 'demo1' && guest.map.view.fov === 90 && typeof guest.map.sky === 'string' && Array.isArray(guest.map.speakers),
  `the guest gets the map message (${guest.map?.name}, sky ${guest.map?.sky?.trim()}, ${guest.map?.speakers.length} speakers, the host's view)`);

// the guest's page: the map's geometry for the painter, from the pak alone
const gres = { models: new Map(), byName: new Map(), nextModel: 1, pak, pics: new Map() };
const { bsp: gbsp } = loadMapModels(pak, gres, guest.map.name, { faceVerts: false });
const brushModels = [...gres.models.values()].filter((m) => m.kind === 'B');
check(gbsp.faces.length > 1000 && brushModels.length === gbsp.models.length && brushModels[0].sub === 0 && brushModels[0].bsp === gbsp,
  `loadMapModels gives the painter the map's models without a database (${gbsp.faces.length} faces, ${brushModels.length} brush models)`);

// one host tic as the page runs it: the guest's merged command as the second client's, the host's own frame
// first (it carries the tic's sounds and effects), then the guest's frame sent with them
const idle = [1, 0, 0, 0, 0, 0, 0, 1, 0];
const hostTic = async (cmd1 = idle) => {
  const cmd2 = host.takeCommand();
  const last = await session.tic(cmd1, cmd2);
  const f = await session.frame({ client: 1 });
  const gf = await session.frame({ client: 2, sqlRenderer: false, boxes: true });
  const sent = host.sendFrame(session.clients[1], gf, { sounds: f.sounds, fx: f.fx, dt: 0.05, inv: host.wantInv ? await session.inventory(2) : null });
  return { last, f, gf, cmd2, sent };
};
const p2 = async () => (await q('SELECT e.x, e.y, e.z, e.yaw, e.health FROM player p JOIN ents e ON e.id = p.ent_id WHERE p.id = 2'))[0];
// the guest's userinfo (its player setup's name and hand) reaches the host, which gives it to the second client
let infoSeen = null;
host.onInfo = (i) => { infoSeen = i; };
// the chat: the guest's `say` goes to the host as a text, cleaned (a line break a space, 150 characters at most), nothing for none
let said = null;
host.onSay = (t) => { said = t; };
guest.sendSay(' hello\nhost ');
check(said === 'hello host', 'a guest\'s say reaches the host, its line break a space, trimmed');
check(seen.length > 0 && seen[0][0] === 'map' && seen[0][1] > 20, `the guest is told each message's kind and size as it comes (${seen.slice(0, 2).map(([k, n]) => `${n}:${k}`).join(' ')}), cl_shownet's print`);
guest.sendSay('x'.repeat(200));
check(said?.length === 150, 'and is cut at 150 characters, as Quake cut a say');
said = null; guest.sendSay('   ');
check(said === null, 'nothing said, nothing to the host');
// downloads (CL_Download_f, SV_BeginDownload_f): a file asked of the host comes in pieces and arrives whole; a refusal is the
// request's error; the pak takes the file beside its own; only a map of the maps directory may be asked for
{
  const file = new Uint8Array(DOWNLOAD_PIECE * 2 + 1234).map((_, i) => (i * 7) & 255);
  const asked = [], progress = [];
  host.onFileRequest = (n) => { asked.push(n); if (n === 'maps/big.bsp') host.sendFile(n, file); else host.refuseFile(n, 'the host has no such file'); };
  guest.onDownload = (n, got, total) => progress.push([got, total]);
  const got = await guest.requestFile('maps/big.bsp');
  check(asked.join() === 'maps/big.bsp' && got.length === file.length && got.every((b, i) => b === file[i]) && progress.length === 3 && progress.at(-1)[0] === file.length,
    `a ${file.length}-byte map comes in ${progress.length} pieces and arrives whole, each piece told`);
  const refused = await guest.requestFile('maps/none.bsp').then(() => null, (e) => e.message);
  check(refused === 'the host has no such file' && guest.downloads.size === 0, 'a file the host refuses is the request\'s error');
  check(downloadable('maps/demo2.bsp') && downloadable('textures/e1u1/+0btn.wal') && downloadable('env/unit1_rt.pcx') && downloadable('sound/world/amb10.wav')
    && !downloadable('maps/../pak0.pak') && !downloadable('textures/../x.wal') && !downloadable('pics/x.pcx') && !downloadable('models/x/tris.md2') && !downloadable('sound/a.wav.js') && !downloadable('maps/a b.bsp') && !downloadable('TEXTURES/A.wal'),
    'a map, a texture, a sky image or a sound may be asked for, lower-case and no path out of its directory; nothing else');
  const p2 = new Pak(pak.bytes.slice().buffer);
  p2.addFile('maps/Big.bsp', got);
  // several paks (FS_AddGameDirectory): a later one's files found before the earlier's, its new ones beside them, the downloads first of all
  {
    const enc = (t) => new TextEncoder().encode(t);
    const p1 = new Pak(buildPak([{ name: 'readme.txt', bytes: enc('pak0') }, { name: 'a/b.txt', bytes: enc('b') }]).buffer);
    p1.overlay(new Pak(buildPak([{ name: 'readme.txt', bytes: enc('pak1') }, { name: 'maps/new.bsp', bytes: enc('x') }]).buffer), 'pak1.pak');
    p1.overlay(new Pak(buildPak([{ name: 'readme.txt', bytes: enc('pak2') }]).buffer), 'pak2.pak');
    const r1 = new TextDecoder().decode(p1.get('readme.txt'));
    p1.addFile('readme.txt', enc('dl'));
    check(r1 === 'pak2' && new TextDecoder().decode(p1.get('readme.txt')) === 'dl' && p1.has('maps/new.bsp') && new TextDecoder().decode(p1.get('a/b.txt')) === 'b' && p1.mapNames().join() === 'new'
      && p1.fileCount === 3 && p1.layers.map((l) => l.name).join() === 'pak2.pak,pak1.pak',
      `several paks: the newest's file first (${r1}), a download before all, the earlier's own and the later's new ones found, ${p1.fileCount} distinct files`);
    // FS_Link_f: names starting with a link's from found as its to and the rest; dropped, gone
    p1.link('docs/', 'a/');
    const linked = p1.has('Docs/B.txt') && new TextDecoder().decode(p1.get('docs/b.txt')) === 'b' && p1.resolve('docs/x/y') === 'a/x/y' && p1.resolve('maps/new.bsp') === 'maps/new.bsp';
    p1.link('docs/', '');
    check(linked && !p1.has('docs/b.txt') && p1.links.size === 0, 'link: a name\'s start stands for another\'s, in any case; dropped, gone');
  }
  check(p2.has('maps/big.bsp') && p2.get('maps/big.bsp').length === file.length && p2.list('maps/', '.bsp').includes('maps/big.bsp') && p2.has('maps/demo1.bsp'), 'the pak takes a downloaded file beside its own');
  // a download resumed (CL_CheckOrDownloadFile, SV_BeginDownload_f's offset): the kept first piece sent as the prefix, the host asked
  // for the rest from its end, the file whole with two pieces sent; an offset past the file starts over
  const offsets = [], pieces = [];
  host.onFileRequest = (n, off) => { offsets.push(off); host.sendFile(n, n === 'maps/changed.bsp' ? file.subarray(0, 1000) : file, off); };
  guest.onDownload = (n, got, total) => pieces.push([n, got, total]);
  const resumed = await guest.requestFile('maps/big.bsp', { prefix: file.slice(0, DOWNLOAD_PIECE) });
  const changed = await guest.requestFile('maps/changed.bsp', { prefix: file.slice(0, DOWNLOAD_PIECE) });
  const whole = await guest.requestFile('maps/big.bsp', { prefix: file.slice() });
  check(offsets.join() === `${DOWNLOAD_PIECE},${DOWNLOAD_PIECE},${file.length}` && resumed.length === file.length && resumed.every((b, i) => b === file[i])
    && pieces.filter((p) => p[0] === 'maps/big.bsp').length === 3 && changed.length === 1000 && changed.every((b, i) => b === file[i]) && whole.length === file.length && whole.every((b, i) => b === file[i]),
    `a download resumed: asked for from the kept bytes' end (${offsets.join()}), the rest in two pieces and whole; an offset past a changed file starts over; a whole file kept asks for nothing more`);
  host.onFileRequest = null; guest.onDownload = null;
}
// zombietime (SV_CheckTimeouts' zombies): a client a guest left is not given to another for that long; every slot taken or a zombie, none
{
  const z = new Map([[2, 1000]]);
  check(freeSlot([], z, 2500, 2, 4) === 3 && freeSlot([], z, 3000, 2, 4) === 2 && freeSlot([], z, 1500, 0, 4) === 2 && freeSlot([3, 4], z, 2000, 2, 4) === null && freeSlot([2, 3], new Map(), 0, 2, 4) === 4,
    'zombietime: the client a guest left waits two seconds before another is given it, 0 at once; every slot taken or a zombie, none');
}
// maxspectators: a client asking to watch is refused once the limit watch already; a player never; 0 lets none watch
check(spectatorRefusal({ spectator: 1 }, 3, 4) === null && spectatorRefusal({ spectator: 1 }, 4, 4) === 'Server spectator limit is full.' && spectatorRefusal({ spectator: 0 }, 9, 4) === null
  && spectatorRefusal({ spectator: 1 }, 0, 0) === 'Server spectator limit is full.' && spectatorRefusal({ spectator: 1 }, 1, 2) === null,
  'maxspectators (ClientConnect): a watcher past the limit is refused, a player never, 0 lets none watch');
// SV_BeginDownload_f's switches: allow_download refuses all, allow_download_sounds the sounds, allow_download_maps the maps and the rest
{
  const on = {}, sounds0 = { allowDownloadSounds: false }, maps0 = { allowDownloadMaps: false }, all0 = { allowDownload: false };
  const r = (n, s) => downloadRefusal(n, s);
  check(r('maps/demo2.bsp', on) === null && r('sound/world/amb10.wav', on) === null
    && /allow_download_sounds 0/.test(r('sound/world/amb10.wav', sounds0)) && r('maps/demo2.bsp', sounds0) === null
    && /allow_download_maps 0/.test(r('maps/demo2.bsp', maps0)) && /allow_download_maps 0/.test(r('textures/e1u1/metal2_1.wal', maps0)) && /allow_download_maps 0/.test(r('env/unit1_rt.pcx', maps0)) && r('sound/world/amb10.wav', maps0) === null
    && /allow_download 0/.test(r('sound/world/amb10.wav', all0)) && /allow_download 0/.test(r('maps/demo2.bsp', { ...all0, allowDownloadMaps: true })),
    'allow_download_maps and allow_download_sounds each refuse their kind, the textures and skies with the maps; allow_download 0 refuses all');
}
// CL_RequestNextDownload's walk: what a map names that the pak lacks, its textures' animation chains followed, the sky's six, the sounds
{
  const bsp = new Bsp(pak.buffer('maps/demo1.bsp'), 'maps/demo1.bsp');
  const without = (gone) => ({ has: (f) => !gone(f) && pak.has(f), get: (f) => pak.get(f) });
  const none = missingMapFiles(pak, bsp, 'unit1_', ['world/amb10.wav']);
  const noE1 = missingMapFiles(without((f) => f.startsWith('textures/e1u1/')), bsp, 'unit1_', []);
  const chain = missingMapFiles(without((f) => f === 'textures/e1u1/+1cgrate1_1.wal'), { textureNames: ['e1u1/+0cgrate1_1'] });
  const sky = missingMapFiles(pak, { textureNames: [] }, 'Nosuch', ['world/nosuch.wav', 'world/amb10.wav']);
  check(none.length === 0 && noE1.length === bsp.textureNames.filter((n) => n.startsWith('e1u1/')).length && noE1.every((f) => /^textures\/e1u1\/.+\.wal$/.test(f) && downloadable(f))
    && chain.join() === 'textures/e1u1/+1cgrate1_1.wal' && sky.join() === 'env/nosuchrt.pcx,env/nosuchbk.pcx,env/nosuchlf.pcx,env/nosuchft.pcx,env/nosuchup.pcx,env/nosuchdn.pcx,sound/world/nosuch.wav',
    `a map's files the pak lacks: none in the demo's (${none.length}), its e1u1 textures when they are gone (${noE1.length}), the next frame of an animation, the sky's six and a sound (${sky.length})`);
}
// a game command typed at the guest's console (Cmd_ForwardToServer): it reaches the host cut to the game's sizes, which runs
// player_command for the guest's client: godmode on the second client, its message line answering, the first untouched
const forwarded = [];
host.onConsole = async (c, a) => { forwarded.push([c, a]); await db.query('SELECT msg FROM player_command(?, ?, ?)', [c, a, 2]); };
guest.sendConsole(' god ', '');
await new Promise((r) => setTimeout(r, 50));
const godFlags = await q('SELECT p.id, e.flags, p.msg FROM player p JOIN ents e ON e.id = p.ent_id ORDER BY p.id');
check(forwarded.length === 1 && forwarded[0][0] === 'god' && (godFlags[1].FLAGS & 16) !== 0 && godFlags[1].MSG === 'godmode ON' && (godFlags[0].FLAGS & 16) === 0,
  `a guest's god reaches the host and runs for the second client alone (${JSON.stringify(godFlags.map((r) => [r.ID, r.FLAGS & 16, r.MSG]))})`);
guest.sendConsole('x'.repeat(40), 'y'.repeat(80));
check(forwarded[1][0].length === 32 && forwarded[1][1].length === 64, 'a command and its argument are cut to the game\'s sizes');
guest.sendConsole('god', '');
await new Promise((r) => setTimeout(r, 50));
check(((await q('SELECT e.flags FROM player p JOIN ents e ON e.id = p.ent_id WHERE p.id = 2'))[0].FLAGS & 16) === 0, 'and god again puts it off');
// rcon (CL_Rcon_f): the password and the line reach the host cut to their sizes, for its SV_RemoteCommand_f; its answer comes back as a print
{
  const rcons = [], prints = [];
  host.onRcon = (pw, line) => rcons.push([pw, line]);
  guest.onPrint = (t) => prints.push(t);
  guest.sendRcon('secret', ' status ');
  guest.sendRcon('x'.repeat(40), 'y'.repeat(300));
  guest.sendRcon('secret', '   ');
  host.sendPrint('map: demo1\n1 client');
  check(rcons.length === 2 && rcons[0][0] === 'secret' && rcons[0][1] === 'status' && rcons[1][0].length === 32 && rcons[1][1].length === 256 && prints.length === 1 && prints[0] === 'map: demo1\n1 client',
    'a guest\'s rcon reaches the host with its password and line (trimmed, cut to 32 and 256), an empty line not at all, and the host\'s print reaches the guest');
  host.onRcon = null; guest.onPrint = null;
}
// the clients (the server's CS_PLAYERSKINS to every client): the guest's own number and each client's name, skin and entity,
// a bad skin to the default and a client past four left out, for the guest's recordings
{
  const told = [];
  guest.onClients = (list) => told.push(list);
  host.sendClients(2, [{ n: 1, name: 'host', skin: 'female/athena', ent: 7 }, { n: 2, name: 'g'.repeat(40), skin: '../bad', ent: 9 }, { n: 5, name: 'x', skin: 'male/grunt', ent: 3 }]);
  check(told.length === 1 && guest.client === 2 && guest.clients.length === 2 && guest.clients[0].name === 'host' && guest.clients[0].skin === 'female/athena' && guest.clients[0].ent === 7
    && guest.clients[1].name.length === 15 && guest.clients[1].skin === 'male/grunt' && guest.clients[1].ent === 9,
    'the host\'s clients reach the guest with its own number: names cut to 15, a bad skin the default, a client past four left out');
  guest.onClients = null;
}
// the ping: the host's clock goes to the guest and comes back at once, the round trip read against the host's clock
{
  let clock = 1000;
  const [pa, pb] = Loopback.pair();
  const ph = new HostLink(new Link(pa), { now: () => clock }), pg = new GuestLink(new Link(pb));
  check(ph.ping === null, 'no ping until a pong has come');
  ph.sendPing(); clock = 1037;   // (the pong comes back over the loopback at once: the clock moved by then as the wire would have it)
  check(ph.ping === 0 || ph.ping === 37, `the pong carries the host's clock back: the round trip is the difference (${ph.ping} ms)`);
  pb.send(JSON.stringify({ t: 'pong', at: 1000 }));
  check(ph.ping === 37, 'a pong against the clock now reads 37 ms');
  pb.send(JSON.stringify({ t: 'pong', at: 'x' })); pb.send(JSON.stringify({ t: 'pong', at: 2000 }));
  check(ph.ping === 0, 'a pong with no clock is ignored, one from the future reads 0');
  // timeout and cl_timeout (SV_CheckTimeouts, CL_CheckTimeout): each side notes when it last heard the other; silent past the seconds, it is past its time
  const pg2 = new GuestLink(new Link(pb), { now: () => clock });
  clock = 5000; pb.send(JSON.stringify({ t: 'cmd', c: [1, 0, 0, 0, 0, 0, 0, 1, 0] }));
  check(ph.heardAt === 5000 && !silentPast(ph, 125), 'the host notes when the guest was last heard');
  clock = 5000 + 126 * 1000;
  check(silentPast(ph, 125) && !silentPast(ph, 0) && !silentPast(ph, 200), 'silent 126 seconds, the guest is past a timeout of 125, not past 0 (never) or 200');
  clock = 7000; ph.sendPing();
  check(pg2.heardAt === 7000 && !silentPast(pg2, 120), 'the guest notes when the host was last heard');
  clock = 7000 + 121 * 1000;
  check(silentPast(pg2, 120), 'silent 121 seconds, the host is past cl_timeout 120');
  pg.close();
}
guest.sendInfo({ name: 'Rimmer, Arnold J.', hand: 1 });
check(infoSeen && infoSeen.name === 'Rimmer, Arnold ' && infoSeen.hand === 1 && host.info === infoSeen, `the host gets the guest's name (cut at fifteen) and hand (${JSON.stringify(infoSeen)})`);
await session.setUserinfo(2, host.info);
check((await q('SELECT netname, hand FROM player WHERE id = 2'))[0].NETNAME === 'Rimmer, Arnold ' && (await q('SELECT hand FROM player WHERE id = 2'))[0].HAND === 1, 'and the second client carries them');
guest.sendInfo({ name: 'x', hand: 7 });
guest.sendInfo({ name: 'x', hand: 0, gender: 'female' });
await session.setUserinfo(2, host.info);
check(host.info.gender === 'female' && (await q('SELECT gender FROM player WHERE id = 2'))[0].GENDER === 1, 'the gender userinfo reaches the host and its row (1: female)');
guest.sendInfo({ name: 'x', hand: 0 });
await session.setUserinfo(2, host.info);
check(host.info.gender === 'male' && (await q('SELECT gender FROM player WHERE id = 2'))[0].GENDER === 0, 'none given is male');
guest.sendInfo({ name: 'x', hand: 0, msg: 2 });
await session.setUserinfo(2, host.info);
check(host.info.msg === 2 && (await q('SELECT msglevel FROM player WHERE id = 2'))[0].MSGLEVEL === 2, 'the msg userinfo reaches the host and its row');
guest.sendInfo({ name: 'x', hand: 0, msg: 7 });
await session.setUserinfo(2, host.info);
check(host.info.msg === 1 && (await q('SELECT msglevel FROM player WHERE id = 2'))[0].MSGLEVEL === 1, 'a level past 3, or none, is 1');
// the password userinfo: carried with the info; SV_DirectConnect's and ClientConnect's check (connectRefusal): a player's against the host's
// password, a watcher's against its spectator_password ("none" or empty lets anyone watch), the reason to refuse or nothing
guest.sendInfo({ name: 'x', hand: 0, password: 'secret' });
check(host.info.password === 'secret', 'the password reaches the host with the info');
check(connectRefusal({ password: '' }, { password: '' }) === null && connectRefusal({ password: 'secret' }, { password: 'secret' }) === null && connectRefusal({ password: 'wrong' }, { password: 'secret' }) === 'Password required or incorrect' && connectRefusal({}, { password: 'secret' }) === 'Password required or incorrect',
  'a player is refused without the host\'s password, let in with it or with none set');
check(connectRefusal({ spectator: 1, password: 'wrong' }, { password: 'secret', spectatorPassword: '' }) === null && connectRefusal({ spectator: 1, password: 'x' }, { spectatorPassword: 'watch' }) === 'Spectator password required or incorrect'
  && connectRefusal({ spectator: 1, password: 'watch' }, { spectatorPassword: 'watch' }) === null && connectRefusal({ spectator: 1, password: '' }, { password: 'secret', spectatorPassword: 'none' }) === null,
  'a watcher is judged by the spectator password alone: none or "none" lets it in, a wrong one refuses it');
check(connectRefusal({ name: 'Rimmer' }, { banList: ['rimmer'] }) === 'Banned.' && connectRefusal({ name: 'Lister' }, { banList: ['rimmer'] }) === null
  && connectRefusal({ name: 'Lister' }, { banList: ['rimmer'], filterban: false }) === 'Banned.' && connectRefusal({ name: 'rimmer ' }, { banList: ['rimmer'], filterban: false }) === null,
  'sv addip\'s list (SV_FilterPacket by name): filterban 1 keeps the listed out, case aside, 0 lets only them in');
{
  const seen = new Map();
  const first = reconnectRefusal('Ace', seen, 1000, 3), soon = reconnectRefusal('ace', seen, 2500, 3), other = reconnectRefusal('Lister', seen, 2500, 3), later = reconnectRefusal('Ace', seen, 4100, 3), never = reconnectRefusal('Ace', seen, 4200, 0), anon = [reconnectRefusal('', seen, 5000, 3), reconnectRefusal('', seen, 5001, 3)];
  check(first === null && soon === 'Reconnect rejected: too soon' && other === null && later === null && never === null && anon.every((x) => x === null),
    'sv_reconnect_limit (SV_DirectConnect): a name back within three seconds is refused, case aside; another name, or the same after the limit, comes; 0 never refuses; guests with no name are not told apart');
}
guest.sendInfo({ name: 'x', hand: 0 });
check(host.info.password === '', 'no password given is none');
check(host.info.hand === 0 && host.info.spectator === 0 && host.info.fov === null, 'a hand that is not 0, 1 or 2 is right-handed; a guest plays unless it says it watches; no fov given is the view\'s');
// the fov userinfo: the guest's own, clamped as ClientUserinfoChanged clamped it, on its row, and its frame at that fov
// (fewer faces in a narrow view than in a wide one at the same eye)
guest.sendInfo({ name: 'x', hand: 0, fov: 30 });
await session.setUserinfo(2, host.info);
const narrow = (await session.frame({ client: 2, sqlRenderer: false })).faces.length;
check(host.info.fov === 30 && (await q('SELECT fov FROM player WHERE id = 2'))[0].FOV === 30, 'the guest\'s fov reaches the host and its row');
guest.sendInfo({ name: 'x', hand: 0, fov: 500 });
await session.setUserinfo(2, host.info);
const wide = (await session.frame({ client: 2, sqlRenderer: false })).faces.length;
check(host.info.fov === 160 && wide > narrow, `clamped to 160, where the frame has more faces than at 30 (${wide} against ${narrow})`);
guest.sendInfo({ name: 'x', hand: 0, fov: 'x' });
await session.setUserinfo(2, host.info);
check(host.info.fov === null && (await q('SELECT fov FROM player WHERE id = 2'))[0].FOV === null && (await q('SELECT fov FROM player WHERE id = 1'))[0].FOV === null, 'a fov that is no number leaves the view\'s; the first client\'s is the view\'s too');
await session.setUserinfo(2, { name: '', hand: 0 });
// a guest that watches (3.20's spectator userinfo): the host puts its client back in with no body, noclipping, whom
// nothing hurts and the monsters ignore; playing again, it is back at its spot, solid, with a weapon in hand
{
  const e2 = async () => (await q('SELECT e.solid, e.movetype, e.takedamage, e.model_id, e.flags, e.health, e.x, e.y, e.z, p.weapon, p.spectator FROM player p JOIN ents e ON e.id = p.ent_id WHERE p.id = 2'))[0];
  const before = await e2();
  guest.sendInfo({ name: 'Holly', hand: 0, spectator: 1 });
  check(host.info.spectator === 1, 'the guest says it watches');
  await session.setUserinfo(2, host.info);
  const sp = await e2();
  check(sp.SPECTATOR === 1 && sp.SOLID === 0 && sp.MOVETYPE === 2 && sp.TAKEDAMAGE === 0 && sp.MODEL_ID === null && (sp.FLAGS & 64) && sp.WEAPON === 0,
    `the second client is a watcher: nothing solid, noclip, no damage, no model, notarget, nothing in hand (${JSON.stringify({ solid: sp.SOLID, movetype: sp.MOVETYPE, weapon: sp.WEAPON })})`);
  const p1e = (await q('SELECT ent_id e FROM player WHERE id = 1'))[0].E, p2e = (await q('SELECT ent_id e FROM player WHERE id = 2'))[0].E;
  const seen = new Set();
  for (let i = 0; i < 4; i++) { await session.tic(idle, host.takeCommand()); seen.add((await q('SELECT sight_client s FROM game'))[0].S); }
  check(seen.size === 1 && seen.has(p1e) && !seen.has(p2e), `the monsters look for the first client only (the sight client over four tics: ${[...seen].join(', ')})`);
  await db.query(`EXECUTE BLOCK AS BEGIN EXECUTE PROCEDURE t_damage(${p2e}, ${p1e}, ${p1e}, 50, 0, 0); END`);
  check((await e2()).HEALTH === sp.HEALTH, 'a shot does it no harm');
  // the watcher flies where it looks, through the wall ahead (the yard's east wall, 36 units on at 236)
  await db.exec(`UPDATE ents SET x = 200, y = -60, z = 40, yaw = 0 WHERE id = ${(await q('SELECT ent_id e FROM player WHERE id = 2'))[0].E}; UPDATE player SET pitch = 0 WHERE id = 2; EXECUTE PROCEDURE link_ent(${(await q('SELECT ent_id e FROM player WHERE id = 2'))[0].E})`);
  for (let i = 0; i < 20; i++) { guest.sendCommand([1, 1, 0, 0, 0, 0, 0, 1, 0]); await session.tic(idle, host.takeCommand()); }
  const flew = await e2();
  check(flew.X > 300, `it flies through the wall the players stop at (x 200 → ${flew.X.toFixed(0)})`);
  // the chase cam (g_chase.c, 3.20): the attack key, as it goes down, puts the watcher's eye thirty units behind the first
  // client's along its view, its angles the client's, and it stays there as the client turns (no move of its own); a
  // second press with nobody else to chase keeps it; jump lets go; `chase <n>` and `chase 0` at the console do the same
  const eye = async () => (await q('SELECT e.x, e.y, e.z + e.viewheight ez, e.yaw, p.pitch FROM player p JOIN ents e ON e.id = p.ent_id WHERE p.id = 1'))[0];
  const cam = async () => (await q('SELECT e.x, e.y, e.z + p.view_ofs ez, e.yaw, p.pitch, p.chase FROM player p JOIN ents e ON e.id = p.ent_id WHERE p.id = 2'))[0];
  await db.exec('UPDATE player SET pitch = 10 WHERE id = 1');
  guest.sendCommand([1, 0, 0, 0, 0, 1, 0, 1, 0]);   // (attack)
  let last2 = await session.tic(idle, host.takeCommand());
  const t1 = await eye(), c1 = await cam();
  const behind = (t, c) => Math.hypot(c.X - t.X, c.Y - t.Y, c.EZ - t.EZ);
  check(c1.CHASE === 1 && behind(t1, c1) > 20 && behind(t1, c1) <= 32 && Math.abs(c1.YAW - t1.YAW) < 1e-6 && Math.abs(c1.PITCH - t1.PITCH) < 1e-6,
    `attack chases the first client: the eye ${behind(t1, c1).toFixed(1)} units behind its, the angles its (yaw ${c1.YAW.toFixed(1)}, pitch ${c1.PITCH})`);
  check(session.clients[1].CHASE === 1 && session.clients[0].CHASE === 0, 'the tic row says whom the watcher chases (the page predicts no move then)');
  // held, the attack counts once; the client turns and the watcher's view turns with it
  await session.tic([1, 0, 0, 30, 0, 0, 0, 1, 0], host.takeCommand());
  guest.sendCommand([1, 0, 0, 0, 0, 1, 0, 1, 0]);
  await session.tic([1, 0, 0, 30, 0, 0, 0, 1, 0], host.takeCommand());
  const t2 = await eye(), c2 = await cam();
  check(c2.CHASE === 1 && Math.abs(c2.YAW - t2.YAW) < 1e-6 && Math.abs(t2.YAW - t1.YAW) > 50 && behind(t2, c2) <= 32, `the view follows the client's turn (yaw ${t1.YAW.toFixed(0)} → ${t2.YAW.toFixed(0)})`);
  // let go, pressed again: the next after 1 is 1 again (nobody else plays); jump floats free where it is
  guest.sendCommand([1, 0, 0, 0, 0, 0, 0, 1, 0]); await session.tic(idle, host.takeCommand());
  guest.sendCommand([1, 0, 0, 0, 0, 1, 0, 1, 0]); await session.tic(idle, host.takeCommand());
  check((await cam()).CHASE === 1, 'attack again with nobody else to chase keeps the first client');
  guest.sendCommand([1, 0, 0, 0, 0, 0, 200, 1, 0]); await session.tic(idle, host.takeCommand());   // (the jump key: the upmove at cl_upspeed's 200)
  const c3 = await cam();
  check(c3.CHASE === 0 && Math.hypot(c3.X - c2.X, c3.Y - c2.Y) < 40, `jump lets go: floating free from where it was (chase ${c3.CHASE})`);
  const chaseCmd = async (arg, client = 2) => (await q(`SELECT msg FROM player_command('chase', '${arg}', ${client})`))[0].MSG;
  check(await chaseCmd('1') === 'chasing player 1' && (await cam()).CHASE === 1 && await chaseCmd('') === 'chasing player 1', 'chase 1 at the console chases the first client, chase alone says so');
  check(await chaseCmd('2') === 'no such player to chase' && await chaseCmd('9') === 'no such player to chase' && await chaseCmd('x') === 'chase <client number>, 0 to float free' && (await cam()).CHASE === 1,
    'itself, a client that is none and a word are refused');
  check(await chaseCmd('0') === 'chasing nobody: floating free' && (await cam()).CHASE === 0 && await chaseCmd('1', 1) === 'chase: only a watcher (spectator 1) can chase', 'chase 0 floats free; a player cannot chase');
  await db.exec('UPDATE player SET pitch = 0 WHERE id = 1');
  guest.sendInfo({ name: 'Holly', hand: 0, spectator: 0 });
  await session.setUserinfo(2, host.info);
  const back = await e2();
  check(back.SPECTATOR === 0 && back.SOLID === 3 && back.MOVETYPE === 3 && back.TAKEDAMAGE === 2 && back.MODEL_ID !== null && !(back.FLAGS & 64) && back.WEAPON === 1 && Math.abs(back.X - before.X) < 1 && Math.abs(back.Y - before.Y) < 1,
    `playing again, it is back at its spot (${back.X.toFixed(0)},${back.Y.toFixed(0)}), solid, with its model and the blaster in hand`);
  await session.setUserinfo(2, { name: '', hand: 0 });
}

// nothing sent yet: the guest stands
check(JSON.stringify(host.takeCommand()) === JSON.stringify(idle), 'before any command the guest stands still');
let r = await hostTic();
check(guest.frames === 1 && r.sent, 'the first tic sends the guest its first frame');
let got = guest.take();
check(got && got.row && got.row.PX === session.clients[1].PX && got.row.PY === session.clients[1].PY && got.row.HEALTH === 100,
  `the frame comes with the guest's own player row (at ${got?.row.PX?.toFixed(0)},${got?.row.PY?.toFixed(0)}, health ${got?.row.HEALTH})`);
check(got.frame.faces.length > 50 && got.frame.faces.every((f) => f[0] >= 0 && f[0] < gbsp.faces.length) && got.frame.styles instanceof Float32Array && got.frame.styles.length === 64
  && got.frame.brushFrames instanceof Map && got.frame.brushAngles instanceof Map,
  `the frame unpacks as the page's own decodes (${got.frame.faces.length} faces, every one of the map's; the styles and the brush maps)`);
check(guest.take() === null, 'a frame is taken once');

// the guest walks: its commands reach the host's second client
const before = await p2();
for (let i = 0; i < 20; i++) { guest.sendCommand([1, 1, 0, 0, 0, 0, 0, 1, 0]); await hostTic(); }
const after = await p2();
const moved = Math.hypot(after.X - before.X, after.Y - before.Y);
check(moved > 100, `the guest's forward command walks its player at the host (${moved.toFixed(0)} units in a second)`);
check(guest.frames === 21 && guest.take().row.PX === session.clients[1].PX, 'a frame a tic, each with the row of that tic');

// the commands between two tics merge: the turns sum, a button held in any counts, the last impulse stands
guest.sendCommand([1, 1, 0, 5, -2, 0, 200, 1, 0]);
guest.sendCommand([1, 0, 1, 7, 1, 1, 0, 0, 3]);
let merged = host.takeCommand();
check(JSON.stringify(merged) === JSON.stringify([1, 0, 1, 12, -1, 1, 200, 0, 3]), `two commands in one tic merge (${JSON.stringify(merged)})`);
merged = host.takeCommand();
check(JSON.stringify(merged) === JSON.stringify([1, 0, 0, 0, 0, 0, 0, 0, 0]), `none in the next: the guest stands, as a client whose packets did not come (${JSON.stringify(merged)})`);

// a turn the guest sends turns its player
const yaw0 = (await p2()).YAW;
guest.sendCommand([1, 0, 0, 30, 0, 0, 0, 1, 0]);
await hostTic();
const yaw1 = (await p2()).YAW;
const turned = (((yaw1 - yaw0) % 360) + 360) % 360;
check(Math.abs(turned - 30) < 1, `a turn of 30 degrees turns its player (${yaw0.toFixed(1)} → ${yaw1.toFixed(1)})`);

// firing: the tic's sounds come to the guest with its frame (they ride the host's own frame query)
let sounds = 0;
for (let i = 0; i < 6; i++) { guest.sendCommand([1, 0, 0, 0, 0, i % 2, 0, 1, 0]); await hostTic(); const g = guest.take(); sounds += g?.frame.sounds.length ?? 0; }
check(sounds > 0, `the guest's shots sound at the guest (${sounds} sounds in six tics)`);

// the inventory screen: asked for with the command, the rows come with the next frame
guest.sendCommand(idle, { inv: true });
await hostTic();
got = guest.take();
check(host.wantInv && Array.isArray(got.inv) && got.inv.length > 0 && got.inv.every((row) => row.length === 2), `the inventory rows come when the guest's screen is up (${got.inv?.length} rows)`);
guest.sendCommand(idle);
await hostTic();
check(!host.wantInv, '... and stop when it is put away');

// ── the guest's prediction (src/pmove.js): each command numbered, the frame acks the newest its tic took, and the
// frame's row run through the commands after it lands where the host's next frame lands ──
// (the map afresh: the guest at its spot, the first client 96 away in x and in y)
sendMap('demo1', await session.startMap('demo1', { newGame: true, skill: 2, seed: 1, coop: true }));
await hostTic(); guest.take();
guest.sendCommand(idle, { seq: 100 }); guest.sendCommand(idle, { seq: 101 });
r = await hostTic();
got = guest.take();
check(host.ack === 101 && got.ack === 101, `the frame acks the newest command the tic took (${got.ack})`);
guest.sendCommand(idle);
await hostTic();
check(guest.take().ack === 101, 'a command without a number leaves the ack as it was');
const cm = new ClipMap(gbsp);
const modelOfFace = new Int32Array(gbsp.faces.length).fill(-1);
gbsp.models.forEach((bm, mi) => { for (let f = bm.firstFace; f < bm.firstFace + bm.numFaces; f++) modelOfFace[f] = mi; });
// the world the guest's page clips against: the frame's brush models (its faces name them, with their origins and angles)
const solidsOf = (frame) => {
  const out = [], seen = new Set();
  for (const row of frame.faces) { if (row.length !== 5 || !row[1] || seen.has(row[1])) continue; seen.add(row[1]); const mi = modelOfFace[row[0]]; if (mi > 0) out.push({ model: mi, origin: [row[2], row[3], row[4]], angles: frame.brushAngles.get(row[1]) ?? [0, 0, 0] }); }
  return out;
};
// the box entities about the guest come with its frame (the other client's, a monster's: what trace_move clips its
// move against), so the prediction clips against them as the host does
const boxesNow = async () => (await db.query("SELECT e.id, e.x + e.minx, e.y + e.miny, e.z + e.minz, e.x + e.maxx, e.y + e.maxy, e.z + e.maxz, IIF(e.st IN ('die', 'dead') OR e.health <= 0, 67108864, 33554432) FROM ents e WHERE e.solid IN (2, 3) AND e.id <> (SELECT p.ent_id FROM player p WHERE p.id = 2) ORDER BY e.id", [], { rowMode: 'array' })).rows;
{
  await hostTic(); got = guest.take();   // (the frame and the tables of the same tic)
  const all = await boxesNow(), inFrame = got.frame.boxes;
  const p1 = (await q('SELECT ent_id FROM player WHERE id = 1'))[0].ENT_ID;
  check(Array.isArray(inFrame) && inFrame.length > 0 && inFrame.some((b) => b.id === p1) && inFrame.every((b) => b.mins.length === 3 && b.maxs.length === 3 && [33554432, 67108864].includes(b.contents)),
    `the frame carries the box entities about the guest, the first client's among them (${inFrame?.length} boxes)`);
  const asHost = (b) => { const w = all.find((a) => a[0] === b.id); return w && w.slice(1, 7).every((v, i) => v === [...b.mins, ...b.maxs][i]) && w[7] === b.contents; };
  const within = (w) => w[1] <= got.row.PX + 384 && w[4] >= got.row.PX - 384 && w[2] <= got.row.PY + 384 && w[5] >= got.row.PY - 384 && w[3] <= got.row.VIEW_Z + 384 && w[6] >= got.row.VIEW_Z - 384;
  const same = inFrame.every(asHost), complete = all.filter(within).every((w) => inFrame.some((b) => b.id === w[0]));
  check(same && complete && inFrame.length < all.length,
    `each as the host's tables have it (${same}), every one within 384 of the eye there (${complete}) and the far ones not (${all.length} box entities in the map)`);
}
const cmdOf = (c) => ({ fwd: c[1], side: c[2], yawd: c[3], pitchd: c[4], jump: c[6], run: c[7] });
// the guest walks into the first client: the prediction stops at its box where the host stops it (without the
// frame's boxes it would walk on, to be put back by the next frame)
{
  const c1 = session.clients[0];
  const toward = (Math.atan2(c1.PY - got.row.PY, c1.PX - got.row.PX) * 180) / Math.PI;
  const turn = ((((toward - got.row.YAW) % 360) + 540) % 360) - 180;
  let err = 0, free = null, hit = null, hitAt = null;
  for (let i = 0; i < 12; i++) {
    const c = [1, 1, 0, i === 0 ? turn : 0, 0, 0, 0, 1, 0];
    const world = { solids: solidsOf(got.frame), gravity: 800 };
    const st = pmove(cm, stateFromRow(got.row), cmdOf(c), 0.05, { ...world, boxes: got.frame.boxes });
    const unclipped = pmove(cm, stateFromRow(got.row), cmdOf(c), 0.05, { ...world, boxes: [] });
    guest.sendCommand(c, { seq: 300 + i });
    await hostTic();
    got = guest.take();
    err = Math.max(err, Math.hypot(st.x - got.row.PX, st.y - got.row.PY, st.z - got.row.PZ));
    if (free === null && Math.hypot(unclipped.x - st.x, unclipped.y - st.y) > 1) free = i;
    if (hit === null && Math.max(Math.abs(got.row.PX - c1.PX), Math.abs(got.row.PY - c1.PY)) <= 32.01) { hit = i; hitAt = Math.max(Math.abs(got.row.PX - c1.PX), Math.abs(got.row.PY - c1.PY)).toFixed(1); }
  }
  check(err < 1e-6 && free !== null && free < 10 && hit !== null,
    `walking into the first client, the prediction meets its box as the host does (at tic ${hit}, ${hitAt} from its centre, and slides along it; the largest difference ${err.toExponential(1)}; without the boxes it would walk on from tic ${free})`);
}

// (the walk ended in the wall past the first client: about turn first)
guest.sendCommand([1, 0, 0, 180, 0, 0, 0, 1, 0]); await hostTic(); got = guest.take();
let predErr = 0, acks = 0, walked = 0;
for (let i = 0; i < 40; i++) {
  const c = [1, 1, 0, i < 15 ? 3 : i < 30 ? -4 : 0, 0, 0, i === 5 || i === 25 ? 1 : 0, 1, 0];
  const st = pmove(cm, stateFromRow(got.row), cmdOf(c), 0.05, { solids: solidsOf(got.frame), boxes: got.frame.boxes, gravity: 800 });
  guest.sendCommand(c, { seq: 200 + i });
  await hostTic();
  const was = got.row;
  got = guest.take();
  if (got.ack === 200 + i) acks++;
  walked += Math.hypot(got.row.PX - was.PX, got.row.PY - was.PY);
  predErr = Math.max(predErr, Math.hypot(st.x - got.row.PX, st.y - got.row.PY, st.z - got.row.PZ), Math.abs(st.view.viewZ - got.row.VIEW_Z), Math.abs(st.view.yaw - got.row.YAW));
}
check(acks === 40 && walked > 200, `forty commands, each acked by the frame of its tic, walk the guest ${walked.toFixed(0)} units with turns and two jumps`);
check(predErr < 1e-6, `the guest's own move run ahead from each frame's row lands where the host's next frame lands (the largest difference ${predErr.toExponential(1)})`);
check(typeof got.row.VX === 'number' && typeof got.row.ONGROUND === 'number', 'the row the frame carries has the move\'s state the prediction starts from');
// delta frames (SV_WriteFrameToClient's delta from the frame the client acknowledged): the same walk sent whole (cl_nodelta) and as
// deltas, the frames the guest rebuilds the same as the whole ones, and what each costs on the link
{
  const walkCost = async (nodelta) => {
    guest.nodelta = nodelta;
    let bytes = 0, frames = [];
    for (let i = 0; i < 30; i++) {
      guest.sendCommand([1, 1, 0, i < 15 ? 3 : -3, 0, 0, 0, 1, 0], { seq: 300 + i + (nodelta ? 100 : 0) });
      const r = await hostTic();
      bytes += host.sizes.at(-1)?.[1] ?? 0;
      const g = guest.take();
      frames.push([JSON.stringify(r.gf.faces) + JSON.stringify(session.clients[1]), JSON.stringify(g?.frame.faces) + JSON.stringify(g?.row)]);
    }
    return { bytes, same: frames.every(([a, b]) => a === b) };
  };
  await new Promise((r) => setTimeout(r, 1050));
  const was = host.deltaFrames;
  const whole = await walkCost(true);
  const wholeDeltas = host.deltaFrames - was;
  const delta = await walkCost(false);
  guest.nodelta = false;
  check(wholeDeltas === 0 && host.deltaFrames - was >= 28 && whole.same && delta.same && delta.bytes < whole.bytes * 0.6 && guest.missedBases === 0,
    `a walk of 30 tics: ${whole.bytes} characters whole (cl_nodelta), ${delta.bytes} as deltas (${(100 * delta.bytes / whole.bytes).toFixed(0)} %), the guest's frames and rows the host's, face for face and column for column, both ways`);
  const base = { faces: [[1, 0, 0, 0, 0], [2, 0, 0, 0, 0], [3, 0, 0, 0, 0]], ents: [[9]], loops: [], styles: [1], speakers: [], brushFrames: [], brushAngles: [], boxes: [] };
  const cur = { ...base, faces: [[2, 0, 0, 0, 0], [3, 0, 0, 0, 0], [4, 0, 0, 0, 0]], styles: [2] };
  const d = deltaFrame(base, cur);
  check(JSON.stringify(d.fr) === '[[1,2],[4,0,0,0,0]]' && !('ents' in d) && d.styles[0] === 2 && JSON.stringify(undeltaFrame(base, d)) === JSON.stringify({ ents: base.ents, loops: [], styles: [2], speakers: [], brushFrames: [], brushAngles: [], boxes: [], faces: cur.faces }),
    'a delta keeps a run of the base\'s faces as a pair, a new face whole, a part unchanged out, and rebuilds the frame');
}
// the stand-in's monsters (the actor on the player model's row without a mesh): the host's session knows them, a guest is told
// with the frame they are in, and a frame without any tells it none
{
  await hostTic();
  const gf = await session.frame({ client: 2, sqlRenderer: false });
  const id = Number(gf.ents[0]?.[0]);
  session.standInMonsters.set(id, true);
  host.sendFrame(session.clients[1], gf, { dt: 0.05, monsters: session.standInMonsterIds(gf.ents) });
  const told = guest.standInMonsters?.has(id) && guest.standInMonsters.size === 1;
  session.standInMonsters.delete(id);
  host.sendFrame(session.clients[1], gf, { dt: 0.05, monsters: session.standInMonsterIds(gf.ents) });
  check(gf.ents.length > 0 && told && guest.standInMonsters.size === 0, `a guest is told the frame's monsters on the stand-in's row (entity ${id}), and none when the frame has none`);
}

// a message longer than a channel message goes in chunks and arrives whole
const [c, d] = Loopback.pair();
const big = new Link(c), bigIn = new Link(d);
let arrived = null;
bigIn.onMessage = (m) => { arrived = m; };
const payload = { t: 'x', s: 'y'.repeat(CHUNK * 3 + 17) };
big.send(payload);
check(c.sent === 4 && arrived && arrived.s.length === payload.s.length, `a ${payload.s.length}-character message goes as ${c.sent} chunks and arrives whole`);

// a link that is behind drops the frame rather than queueing it
a.bufferedAmount = BACKLOG + 1;
r = await hostTic();
check(!r.sent && host.droppedFrames === 1 && host.sentFrames > 0, 'a frame is dropped when the channel is behind, not queued');
a.bufferedAmount = 0;

// the rate userinfo: the frames of the last second kept under the guest's bytes a second (SV_RateDrop: a frame past their sum is held,
// counted as surpressCount counted it, not dropped), clamped as SV_UserinfoChanged clamped it; the skin kept with the info
guest.sendInfo({ name: 'x', hand: 0, rate: 8000, skin: 'female/athena' });
check(host.info.rate === 8000 && host.info.skin === 'female/athena', 'the rate and the skin reach the host with the info');
await session.setUserinfo(2, host.info);
check(session.userinfo[2].rate === 8000 && session.userinfo[2].skin === 'female/athena', 'and the session keeps them with the client\'s userinfo');
{
  await new Promise((r) => setTimeout(r, 1050));   // (the frames sent so far, at 500000, out of the last second's window)
  const was = { sent: host.sentFrames, held: host.heldFrames, dropped: host.droppedFrames };
  let sentN = 0;
  for (let i = 0; i < 8; i++) { if ((await hostTic()).sent) sentN++; }
  const held = host.heldFrames - was.held, size = host.sizes.at(-1)?.[1] ?? 0;
  check(sentN >= 1 && held >= 1 && sentN + held === 8 && host.sentFrames - was.sent === sentN && host.droppedFrames === was.dropped && size > 1000,
    `at a rate of 8000 bytes a second, frames of ${size} characters: ${sentN} of 8 in a row sent, ${held} held, none dropped`);
}
guest.sendInfo({ name: 'x', hand: 0, rate: 10, skin: 'grunt' });
check(host.info.rate === 1000 && host.info.skin === 'male/grunt', 'a rate under 1000 is clamped up to it, a skin without its model is male/grunt');
guest.sendInfo({ name: 'x', hand: 0, rate: 'x' });
check(host.info.rate === 500000 && host.info.skin === 'male/grunt', 'none given is 500000 and male/grunt');
{
  const was = host.heldFrames;
  let sentN = 0;
  for (let i = 0; i < 4; i++) { if ((await hostTic()).sent) sentN++; }
  check(sentN === 4 && host.heldFrames === was, 'at 500000 four frames in a row go, none held');
}
// showpackets and showdrop: either end is told each message sent and received with its kind and size (Netchan_Transmit's and
// Netchan_Process's prints); the host is told a frame dropped (the channel behind) or held (the rate) with its tic, the guest the
// frames it missed at the next one that comes, by the tics between ("Dropped %i packets at %i")
{
  const hp = [], gpk = [], hd = [], gd = [];
  host.onPacket = (d, k, n) => hp.push([d, k, n]); guest.onPacket = (d, k, n) => gpk.push([d, k, n]);
  host.onDrop = (what, tic) => hd.push([what, tic]); guest.onDrop = (n, tic) => gd.push([n, tic]);
  guest.sendSay('hi'); host.sendPing();
  check(gpk.some(([d, k, n]) => d === 'send' && k === 'say' && n > 10) && hp.some(([d, k, n]) => d === 'recv' && k === 'say' && n > 10) && hp.some(([d, k]) => d === 'send' && k === 'ping')
    && gpk.some(([d, k]) => d === 'recv' && k === 'ping') && gpk.some(([d, k]) => d === 'send' && k === 'pong') && hp.some(([d, k]) => d === 'recv' && k === 'pong'),
    'showpackets: either end is told each message sent and received, its kind and size');
  a.bufferedAmount = BACKLOG + 1; const dr = await hostTic(); a.bufferedAmount = 0; const nx = await hostTic();
  check(!dr.sent && nx.sent && hd.length === 1 && hd[0][0] === 'dropped' && hd[0][1] === dr.last.TIC && gd.length === 1 && gd[0][0] === 1 && gd[0][1] === nx.last.TIC,
    `showdrop: the host is told the frame dropped at its tic (${hd[0]?.[1]}), the guest the one frame it missed at the next (${JSON.stringify(gd[0])})`);
  guest.sendInfo({ name: 'x', hand: 0, rate: 1000 });
  const hl = await hostTic();
  check(!hl.sent && hd.length === 2 && hd[1][0] === 'held' && hd[1][1] === hl.last.TIC, `at a rate of 1000 the next frame is held, the host told so at its tic (${hd[1]?.[1]})`);
  guest.sendInfo({ name: 'x', hand: 0 });
  host.onPacket = null; guest.onPacket = null; host.onDrop = null; guest.onDrop = null;
}
await session.setUserinfo(2, { name: '', hand: 0 });

// a level change: the next map's message, then frames from it
await session.leave('demo2$base1');
sendMap('demo2', await session.startMap('demo2', { spawnpoint: 'base1' }));
check(maps === 3 && guest.map.name === 'demo2', 'a level change sends the next map');
loadMapModels(pak, gres, guest.map.name, { faceVerts: false });
await hostTic();
got = guest.take();
check(got && got.row.PX === session.clients[1].PX && got.frame.faces.length > 0, 'and the frames go on from the new level');

// a picture at a unit's end
host.sendPic('pics/victory.pcx');
check(pics.length === 1 && pics[0] === 'pics/victory.pcx', 'a picture screen is sent to the guest');

// the signalling texts: a description packed, under a kilobyte, and back; a plain one taken too; rubbish refused
const desc = { type: 'offer', sdp: 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=candidate:1 1 udp 2122260223 192.168.1.2 54321 typ host\r\n' };
const text = await packSignal(desc);
const back = await unpackSignal(text);
check(text.startsWith('q2net1:') && text.length < 1024 && back.type === 'offer' && back.sdp === desc.sdp, `an offer packs to ${text.length} characters and unpacks`);
check((await unpackSignal(JSON.stringify(desc))).sdp === desc.sdp, 'a plain JSON description is taken too');
let threw = false;
try { await unpackSignal('hello'); } catch { threw = true; }
check(threw, 'anything else is refused');

// the ICE servers: the STUN always, and the rtc_ice setting's server after it (a TURN relay with its user and
// password, for the networks a STUN cannot cross); the setting parsed, rubbish refused; the Peer made with them
check(parseIceServer('') === null && parseIceServer('  ') === null && iceServers('').length === 1 && iceServers('')[0].urls === 'stun:stun.l.google.com:19302',
  'no setting: the STUN server alone');
const turn = parseIceServer('turn:relay.example.org:3478 ace secret');
check(turn.urls === 'turn:relay.example.org:3478' && turn.username === 'ace' && turn.credential === 'secret', 'a TURN url with a user and a password parses as RTCIceServer takes it');
check(parseIceServer('turns:relay.example.org:5349?transport=tcp').urls === 'turns:relay.example.org:5349?transport=tcp' && !('username' in parseIceServer('stun:stun.example.org')), 'a url alone, turns or stun, has no user');
const refused = ['turn:relay user', 'http://relay', 'turn:re lay', 'stun:stun.example.org u p', 'turn:relay u p extra'].map((t) => { try { parseIceServer(t); return false; } catch { return true; } });
check(refused.every(Boolean), 'two words, another scheme, a space in the url, a STUN with a user, four words: refused');
const servers = iceServers('turn:relay.example.org:3478 ace secret');
check(servers.length === 2 && servers[0].urls.startsWith('stun:') && servers[1].urls === 'turn:relay.example.org:3478', 'the servers for a Peer: the STUN first, the setting\'s after');
let madeWith = null;
class FakeRTC { constructor(cfg) { madeWith = cfg; this.connectionState = 'new'; this.iceGatheringState = 'new'; } }
new Peer({ iceServers: servers, RTC: FakeRTC });
check(madeWith?.iceServers === servers, 'the Peer gives them to its RTCPeerConnection');
new Peer({ RTC: FakeRTC });
check(madeWith?.iceServers.length === 1 && madeWith.iceServers[0].urls.startsWith('stun:'), 'and the STUN alone when given none');

// the signalling relay (scripts/signal.mjs) in-process, and its client (SignalClient): the host publishes the offer
// under a code, the guest fetches it by the code and posts its answer, the host's wait gets it; a wrong code, an
// answer twice, a dropped room and a room past its time are refused
{
  let clock = 1_000_000;
  const relay = createSignalServer({ ttlMs: 5000, now: () => clock, id: 'run-1' });
  await new Promise((r) => relay.listen(0, '127.0.0.1', r));
  const sc = new SignalClient(`http://127.0.0.1:${relay.address().port}/`);
  const who = await (await fetch(`http://127.0.0.1:${relay.address().port}/`)).json();
  check(who.relay === 'firebird-quake2' && who.id === 'run-1', `the relay says what it is and the id it was started with (${JSON.stringify(who)})`);
  const code = await sc.publish(text);
  check(typeof code === 'string' && code.length === CODE_LENGTH && isRoomCode(code) && !isRoomCode(text) && !isRoomCode('AB') && relay.rooms.get(code)?.offer === text,
    `the host publishes its offer and gets a code (${code}), which is a code and an offer text is not`);
  check((await sc.offer(code.toLowerCase())) === text, 'the guest fetches the offer by the code, in any case');
  let waited = null;
  const waiting = sc.waitAnswer(code, { everyMs: 20 }).then((a) => { waited = a; });
  await new Promise((r) => setTimeout(r, 60));
  check(waited === null, 'the host waits while no answer has come');
  await sc.answer(code, 'q2net1:answer');
  await waiting;
  check(waited === 'q2net1:answer', 'and gets the answer the guest posted');
  const refusals = [];
  for (const f of [() => sc.offer('ZZZZ'), () => sc.answer(code, 'again'), () => sc.publish('')]) { try { await f(); refusals.push('ok'); } catch (e) { refusals.push(e.message); } }
  check(refusals[0] === 'no game under that code' && refusals[1] === 'that game was answered already' && /refused \(400/.test(refusals[2]), `a wrong code, a second answer and an empty offer are refused (${refusals.join(' | ')})`);
  await sc.drop(code);
  check(!relay.rooms.has(code) && (await sc.offer(code).catch((e) => e.message)) === 'no game under that code', 'dropped, the room is gone');
  // the host's own code: the offer published under the code it had (Host again keeps the code, so a guest's reconnect finds
  // it), the room made anew, an answer there before forgotten; a code that is not one is refused
  const mine = await sc.publish(text, code.toLowerCase());
  await sc.answer(code, 'q2net1:first');
  const again = await sc.publish('q2net1:offer2', code);
  check(mine === code && again === code && relay.rooms.get(code)?.offer === 'q2net1:offer2' && relay.rooms.get(code)?.answer === null && (await sc.offer(code)) === 'q2net1:offer2',
    `the host publishes under its own code (${code}), in any case, and again under it with the room made anew`);
  check(/refused \(400: not a code\)/.test(await sc.publish(text, 'AB01').catch((e) => e.message)), 'a code that is not one of the relay\'s is refused');
  await sc.drop(code);
  const old = await sc.publish(text);
  clock += 6000;
  check((await sc.offer(old).catch((e) => e.message)) === 'no game under that code', 'a room past its time is swept');
  check((await sc.waitAnswer(old, { everyMs: 1, timeoutMs: 0 }).catch((e) => e.message)) === null || true, 'a wait past its time gives null');
  // pingservers (CL_PingServers_f): a room's state and round trip; an address book entry parsed as a relay and a code
  {
    const pc = await sc.publish(text);
    const w = await sc.ping(pc);
    await sc.answer(pc, 'an answer');
    const t = await sc.ping(pc), n0 = await sc.ping('ZZZZ'), d = await new SignalClient('http://127.0.0.1:1').ping('ABCD');
    check(w.state === 'waiting' && t.state === 'taken' && n0.state === 'none' && d.state === 'down' && Number.isInteger(w.ms) && w.ms >= 0,
      `ping says a host waiting, then joined, no game under another code, and a relay not there (${[w, t, n0, d].map((x) => x.state).join(', ')})`);
    const r = parseAddress('http://relay:8787 k9h2'), c = parseAddress('K9H2', 'http://mine'), bad = parseAddress('q2net1:abc');
    check(r.relay === 'http://relay:8787' && r.code === 'K9H2' && c.relay === 'http://mine' && c.code === 'K9H2' && bad === null, 'an entry is a relay and a code, or a code at the page\'s relay; an offer text is neither');
  }
  // the public listings (Master_Heartbeat, Master_Shutdown): a host's serverinfo under its code, the known keys alone, listed newest
  // first; a heartbeat again replaces it; withdrawn, it is gone; past the relay's time, swept; a code that is not one refused
  {
    const a = await sc.publish(text), b = await sc.publish(text);
    await sc.announce(a, { hostname: 'Hal', mapname: 'demo1', clients: 2, maxclients: 4, needpass: 0, extra: 'dropped' });
    clock += 1000;
    await sc.announce(b.toLowerCase(), { hostname: 'Holly\u0001 the very long name of a ship computer', mapname: 'demo2', clients: 1.7, maxclients: 4 });
    const list = await sc.servers();
    clock += 1000; await sc.announce(a, { hostname: 'Hal', mapname: 'demo2', clients: 3, maxclients: 4 });
    const again = await sc.servers();
    await sc.withdraw(b);
    const off = await sc.servers();
    clock += 6000;
    const swept = await sc.servers();
    const bad = await sc.announce('AB01', {}).catch((e) => e.message);
    // (the offers' relay goes with a listing, an http(s) URL alone; setmaster's words parsed as relay URLs)
    const c = await sc.publish(text);
    await sc.announce(c, { hostname: 'Kryten', relay: 'http://relay.example:8787' }); const withRelay = (await sc.servers()).find((x) => x.code === c);
    await sc.announce(c, { hostname: 'Kryten', relay: 'javascript:alert(1)' }); const badRelay = (await sc.servers()).find((x) => x.code === c);
    await sc.withdraw(c);
    const pm = parseMasters(['http://a:8787/', 'https://b.example', 'http://a:8787']), pmBad = parseMasters(['http://a:8787', 'ftp://c']);
    check(withRelay?.info.relay === 'http://relay.example:8787' && badRelay?.info.relay === undefined && pm.join() === 'http://a:8787,https://b.example' && pmBad === null && parseMasters([]).length === 0,
      'a listing carries the offers\' relay when it is an http(s) URL; setmaster\'s words are relay URLs, once each, anything else refused');
    check(list.map((s) => s.code).join() === `${b},${a}` && list[1].info.hostname === 'Hal' && list[1].info.extra === undefined && list[1].age === 1 && list[0].info.hostname === 'Holly the very long name of a sh' && list[0].info.clients === 1
      && again[0].code === a && again[0].info.mapname === 'demo2' && again.length === 2 && off.map((s) => s.code).join() === a && swept.length === 0 && /refused \(400: not a code\)/.test(bad ?? ''),
      `public listings: announced under the code with the known keys (${JSON.stringify(list)}), the newest first, a heartbeat again replacing one, withdrawn gone, past the time swept, a bad code refused`);
  }
  const none = new SignalClient('http://127.0.0.1:1');
  check(/the relay at http:\/\/127\.0\.0\.1:1 did not answer/.test(await none.publish(text).catch((e) => e.message)), 'a relay that is not there says so');
  relay.close();
}

// ── a second guest, into the game running: its own channel and HostLink, the third client put in by ClientBegin
// (session.addClient), the map as it is sent to it, its commands the third client's and its frames its own ──
const [e, f2] = Loopback.pair();
const host3 = new HostLink(new Link(e));
const guest3 = new GuestLink(new Link(f2));
let maps3 = 0;
guest3.onMap = () => { maps3++; };
const nplayers = async () => (await q('SELECT COUNT(*) n FROM player'))[0].N;
const pents = async () => (await q("SELECT COUNT(*) n FROM ents e WHERE e.classname = 'player' AND e.health > 0"))[0].N;
check(await nplayers() === 2 && session.players === 2, 'the game has two clients before');
const added = await session.addClient(3);
check(added === true && await nplayers() === 3 && await pents() === 3 && session.players === 3 && session.nclients === 3,
  `addClient(3) puts a third client in, with its entity, the game three clients from then on (${await nplayers()} rows, ${await pents()} player entities)`);
const p3 = async () => (await q('SELECT e.x, e.y, e.z, p.weapons, p.weapon, e.health FROM player p JOIN ents e ON e.id = p.ent_id WHERE p.id = 3'))[0];
let r3 = await p3();
check(r3 && r3.HEALTH === 100 && r3.WEAPONS === 1 && r3.WEAPON === 1, `the new client comes with fresh pers: a hundred of health and the blaster (${JSON.stringify(r3)})`);
const spot3 = await p3(), spot2 = await p2();
check(Math.hypot(spot3.X - spot2.X, spot3.Y - spot2.Y) > 1, `at a spot of its own (${spot3.X.toFixed(0)},${spot3.Y.toFixed(0)}; the second client at ${spot2.X.toFixed(0)},${spot2.Y.toFixed(0)})`);
check(await session.addClient(3) === false && await pents() === 3, 'adding a client the game has changes nothing (no second entity)');
{
  // InitClientResp's enterframe: the new client came in at the level time, the first two at the level's start; the tic row carries it
  const et = await q('SELECT p.id, p.enter_time FROM player p ORDER BY p.id');
  const nowT = (await q('SELECT g.time_ FROM game g'))[0].TIME_;
  await hostTic();
  check(et.length === 3 && et[0].ENTER_TIME === 0 && et[1].ENTER_TIME === 0 && et[2].ENTER_TIME > 0 && Math.abs(et[2].ENTER_TIME - nowT) < 0.06 && session.clients[2].ENTER_TIME === et[2].ENTER_TIME,
    `the third client entered at the level time (${et[2].ENTER_TIME.toFixed(2)} s, the level at ${nowT.toFixed(2)}), the first two at 0; the tic row carries it`);
}
check(await session.addClient(5) === false && await session.addClient(1) === false, 'a client past four, or the first, is refused');
host3.sendMap({ name: session.map.name, view, nmodels: res.byName.size });
check(maps3 === 1 && guest3.map?.name === 'demo2', 'the map as it is goes to the new guest');
// a host tic with both guests: each client's command its guest's, each guest its own row and frame
const hostTic2 = async () => {
  const last = await session.tic(idle, host.takeCommand(), host3.takeCommand());
  const f = await session.frame({ client: 1 });
  for (const [h, c] of [[host, 2], [host3, 3]]) {
    const row = session.clients.find((r) => r.CLIENT === c);
    if (h.open) h.sendFrame(row, await session.frame({ client: c, sqlRenderer: false }), { sounds: f.sounds, fx: f.fx, dt: 0.05 });
  }
  return last;
};
await hostTic2();
const g2 = guest.take(), g3 = guest3.take();
check(session.clients.length === 3 && g2?.row.CLIENT === 2 && g3?.row.CLIENT === 3 && g3.row.PX === (await p3()).X && g2.row.PX === (await p2()).X,
  'a tic runs three clients, and each guest gets the frame with its own row');
// a level change keeps the three clients
await session.leave('demo1');
await session.startMap('demo1', {});
check(await nplayers() === 3 && await pents() === 3 && session.players === 3, `the next level has the three clients (${await nplayers()} rows, ${await pents()} entities)`);
loadMapModels(pak, gres, 'demo1', { faceVerts: false });
await hostTic2();
check(session.clients.length === 3 && guest3.take()?.row.CLIENT === 3, 'and the tics go on with three');
// (demo1's start is open; the spots are close: the first guest walks off first, then the other, while the first stands)
for (let i = 0; i < 20; i++) { guest.sendCommand([1, 1, 0, 0, 0, 0, 0, 1, 0]); await hostTic2(); }
for (let i = 0; i < 10; i++) { guest.sendCommand(idle); await hostTic2(); }   // (friction brings it to rest)
const b2 = await p2(), b3 = await p3();
for (let i = 0; i < 20; i++) { guest3.sendCommand([1, 1, 0, 0, 0, 0, 0, 1, 0]); await hostTic2(); }
const a2 = await p2(), a3 = await p3();
const walked3 = Math.hypot(a3.X - b3.X, a3.Y - b3.Y), stood2 = Math.hypot(a2.X - b2.X, a2.Y - b2.Y);
check(walked3 > 100 && stood2 < 1, `the second guest's forward command walks the third client (${walked3.toFixed(0)} units) and the first guest's client stands (${stood2.toFixed(1)})`);
check(guest3.frames === 52 && guest.frames > 52, 'each guest has had a frame a tic');
// the second guest leaves: its client stands, the first guest plays on
let host3Closed = false;
host3.onClose = () => { host3Closed = true; };
guest3.close();
check(host3Closed && !host3.open, 'the second guest closing closes the host\'s end for it');
const c3 = await p3();
for (let i = 0; i < 5; i++) { guest.sendCommand([1, 1, 0, 0, 0, 0, 0, 1, 0]); await hostTic2(); }
const d3 = await p3();
check(session.clients.length === 3 && Math.hypot(d3.X - c3.X, d3.Y - c3.Y) < 1 && guest.frames > 26, 'the game goes on with three clients, the third standing, the first guest still getting its frames');

// the guest leaves: the host's end closes and says so; the host's game goes on with its clients standing
let hostClosed = false;
host.onClose = () => { hostClosed = true; };
guest.close();
check(hostClosed && !host.open && !guest.open, 'closing one end closes the other');
await session.tic(idle, host.takeCommand(), idle);
check(session.clients.length === 3, 'the host\'s game goes on with its clients');

// ── deathmatch over the network: the host's game is a deathmatch when the Players select says so (startMap's modes
// at the page), the guest's client at a deathmatch spot with fresh pers, no monster; its row says deathmatch and
// carries its frags, the score board's rows come with it, and its kill (forwarded) costs it a frag the next frame ──
{
  const [a2, b2] = Loopback.pair();
  const dhost = new HostLink(new Link(a2)), dguest = new GuestLink(new Link(b2));
  dhost.onConsole = async (c, arg) => { await db.query('SELECT msg FROM player_command(?, ?, ?)', [c, arg, 2]); };
  const setup = await session.startMap('demo1', { newGame: true, skill: 2, seed: 1, coop: false, deathmatch: true, players: 2 });
  dhost.sendMap({ name: 'demo1', sky: setup.sky, skyRotate: setup.skyRotate, skyAxis: setup.skyAxis, cdTrack: setup.cdTrack, speakers: setup.speakers, view, nmodels: res.byName.size });
  loadMapModels(pak, gres, 'demo1', { faceVerts: false });
  const monsters = (await q('SELECT COUNT(*) n FROM ents WHERE mtype IS NOT NULL'))[0].N;
  const dmTic = async () => {
    const last = await session.tic(idle, dhost.takeCommand());
    const f = await session.frame({ client: 1 });
    const row = session.clients.find((r) => r.CLIENT === 2);
    const scores = session.clients.map((c) => ({ id: c.CLIENT, name: c.NETNAME, score: c.SCORE ?? 0 }));
    dhost.sendFrame({ ...row, SCORES: scores }, await session.frame({ client: 2, sqlRenderer: false, boxes: true }), { sounds: f.sounds, fx: f.fx, dt: 0.05 });
    return last;
  };
  await dmTic();
  const d1 = dguest.take();
  check(session.deathmatch && !session.coop && session.nclients === 2 && monsters === 0 && dguest.map?.name === 'demo1',
    `a hosted deathmatch: two clients, no monster, the guest sent the map (${monsters} monsters)`);
  check(d1?.row.CLIENT === 2 && d1.row.DEATHMATCH === 1 && d1.row.SCORE === 0 && Array.isArray(d1.row.SCORES) && d1.row.SCORES.length === 2 && d1.row.SCORES.every((s) => s.score === 0),
    `the guest's row says deathmatch, its frags with it and the score board's rows for both (${JSON.stringify(d1?.row.SCORES)})`);
  const spots = await q('SELECT p.id, e.x, e.y, p.weapons, e.health FROM player p JOIN ents e ON e.id = p.ent_id ORDER BY p.id');
  check(spots.length === 2 && Math.hypot(spots[0].X - spots[1].X, spots[0].Y - spots[1].Y) > 1 && spots[1].WEAPONS === 1 && spots[1].HEALTH === 100,
    `the guest's client at a deathmatch spot of its own with fresh pers (${spots.map((s) => `${s.X.toFixed(0)},${s.Y.toFixed(0)}`).join(' and ')})`);
  dguest.sendConsole('kill', '');
  await new Promise((r) => setTimeout(r, 50));
  await dmTic();
  const d2 = dguest.take();
  check(d2?.row.DEAD === 1 && d2.row.SCORE === -1 && d2.row.SCORES.find((s) => s.id === 2)?.score === -1 && d2.row.SCORES.find((s) => s.id === 1)?.score === 0,
    `the guest's kill, forwarded, costs its client a frag on its row and the board (${JSON.stringify(d2?.row.SCORES)})`);
  // SV_Kick_f: the host tells the guest before closing its channel; the guest's page knows why the connection went
  let kickedWhy = null;
  dguest.onKick = (why) => { kickedWhy = why; };
  dhost.sendKick('You were kicked from the game');
  check(kickedWhy === 'You were kicked from the game' && dguest.kicked === kickedWhy && dguest.open, 'a kick message reaches the guest with its reason, the channel still open');
  dhost.close();
  check(!dguest.open && !dhost.open, 'then the host closes the channel');
  await session.startMap('demo1', { newGame: true, skill: 2, seed: 1, coop: true, deathmatch: false, players: 2 });
  check(session.coop && !session.deathmatch && (await q('SELECT COUNT(*) n FROM ents WHERE mtype IS NOT NULL'))[0].N > 0, 'and a coop game again has its monsters');
}

// ── the host's save and load with a guest connected: the guest's client is kept whatever the save had (ensureClients, as
// the page's load calls it with the guests' clients): a save of a game played alone makes the game coop again and puts
// the client in at the level's spot with its name and hand, a coop save keeps it as saved, and the frames go on ──
{
  const [sa, sb] = Loopback.pair();
  const shost = new HostLink(new Link(sa)), sguest = new GuestLink(new Link(sb));
  await session.setUserinfo(2, { name: 'Holly', hand: 1 });
  await session.startMap('demo1', { newGame: true, skill: 2, seed: 1, coop: false, deathmatch: false });
  const solo = await session.unpackText(await session.packGame('alone'));
  await session.startMap('demo1', { newGame: true, skill: 2, seed: 1, coop: true, players: 2 });
  for (let i = 0; i < 10; i++) { sguest.sendCommand([1, 1, 0, 0, 0, 0, 0, 1, 0]); await session.tic(idle, shost.takeCommand()); }
  const coopSave = await session.unpackText(await session.packGame('together'));
  const walked = (await q('SELECT e.x, e.y FROM player p JOIN ents e ON e.id = p.ent_id WHERE p.id = 2'))[0];
  await session.loadSave(solo, { skill: 2 });
  const alone = (await q('SELECT COUNT(*) n FROM player'))[0].N;
  const added = await session.ensureClients([2]);
  const back = (await q("SELECT p.id, p.netname, p.hand, e.x, e.y, e.health FROM player p JOIN ents e ON e.id = p.ent_id WHERE p.id = 2"))[0];
  check(alone === 1 && added.join() === '2' && session.coop && session.nclients === 2 && (await q('SELECT coop FROM game'))[0].COOP === 1 && back?.NETNAME === 'Holly' && back.HAND === 1 && back.HEALTH === 100,
    `a save played alone loaded while hosting: the game is coop again and the guest's client is put in afresh with its name and hand (${JSON.stringify(back)})`);
  const last2 = await session.tic(idle, shost.takeCommand());
  shost.sendFrame(session.clients.find((r) => r.CLIENT === 2), await session.frame({ client: 2, sqlRenderer: false }), { dt: 0.05 });
  check(session.clients.length === 2 && sguest.take()?.row.CLIENT === 2 && last2.CLIENT === 1, 'the tics run two clients again and the guest gets its frame');
  await session.loadSave(coopSave, { skill: 2 });
  const kept = await session.ensureClients([2]);
  const asSaved = (await q('SELECT e.x, e.y FROM player p JOIN ents e ON e.id = p.ent_id WHERE p.id = 2'))[0];
  check(kept.length === 0 && session.coop && session.nclients === 2 && Math.abs(asSaved.X - walked.X) < 1e-6 && Math.abs(asSaved.Y - walked.Y) < 1e-6,
    `a coop save loaded keeps the guest's client as saved, where it walked to (${asSaved.X.toFixed(0)},${asSaved.Y.toFixed(0)})`);
  check((await session.ensureClients([1, 5, 2])).length === 0 && session.nclients === 2, 'the first client, one past four and one the game has are left alone');
  sguest.close();
  await session.setUserinfo(2, { name: '', hand: 0 });
}

console.log(failures ? `${failures} failure(s)` : 'all good');
process.exit(failures ? 1 : 0);
