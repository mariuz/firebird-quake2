// cl-read.mjs – a demo read as Quake 2's client read it, apart from src/demo.js (which was written with the recorder
// and could share its mistakes). It follows the 3.20 client's code path by path: CL_ReadDemoMessage's blocks,
// CL_ParseServerMessage's messages, CL_ParseServerData, CL_ParseConfigString, CL_ParseBaseline, CL_ParseStartSoundPacket,
// CL_ParseTEnt, CL_ParseMuzzleFlash(2), CL_ParseDownload, CL_ParseFrame with its delta from cl.frames[deltaframe &
// UPDATE_MASK], CL_ParsePlayerstate, CL_ParsePacketEntities over the cl_parse_entities ring (U_REMOVE advancing the old
// list whatever its number) and CL_ParseDelta; the client's Com_Error stops the read (`error`), its Com_Printf is a
// `warning`. `compareDemos` sets what it read beside parseDemo's and lists where they part.
//   import { clRead, compareDemos } from './cl-read.mjs'
//   node scripts/cl-read.mjs some.dm2 [--compare]   (prints the warnings, the error and, with --compare, the differences)

const PROTOCOL_VERSION = 34;
const MAX_MSGLEN = 1400;
const MAX_EDICTS = 1024;
const MAX_CLIENTS = 256;
const MAX_ITEMS = 256;
const MAX_QPATH = 64;
const MAX_CONFIGSTRINGS = 2080;
const UPDATE_BACKUP = 16, UPDATE_MASK = UPDATE_BACKUP - 1;
const MAX_PARSE_ENTITIES = 1024;
const NUMVERTEXNORMALS = 162;
const MAX_CLIENTWEAPONMODELS = 20;
const CS_STATUSBAR = 5, CS_AIRACCEL = 29, CS_MODELS = 32, CS_SOUNDS = 288, CS_PLAYERSKINS = 1312;

// svc_ops_e
const svc = { muzzleflash: 1, muzzleflash2: 2, temp_entity: 3, layout: 4, inventory: 5, nop: 6, disconnect: 7, reconnect: 8, sound: 9, print: 10,
  stufftext: 11, serverdata: 12, configstring: 13, spawnbaseline: 14, centerprint: 15, download: 16, playerinfo: 17, packetentities: 18,
  deltapacketentities: 19, frame: 20 };
// entity_state bits (qcommon.h)
const U_ORIGIN1 = 1 << 0, U_ORIGIN2 = 1 << 1, U_ANGLE2 = 1 << 2, U_ANGLE3 = 1 << 3, U_FRAME8 = 1 << 4, U_EVENT = 1 << 5, U_REMOVE = 1 << 6,
  U_MOREBITS1 = 1 << 7, U_NUMBER16 = 1 << 8, U_ORIGIN3 = 1 << 9, U_ANGLE1 = 1 << 10, U_MODEL = 1 << 11, U_RENDERFX8 = 1 << 12,
  U_EFFECTS8 = 1 << 14, U_MOREBITS2 = 1 << 15, U_SKIN8 = 1 << 16, U_FRAME16 = 1 << 17, U_RENDERFX16 = 1 << 18, U_EFFECTS16 = 1 << 19,
  U_MODEL2 = 1 << 20, U_MODEL3 = 1 << 21, U_MODEL4 = 1 << 22, U_MOREBITS3 = 1 << 23, U_OLDORIGIN = 1 << 24, U_SKIN16 = 1 << 25,
  U_SOUND = 1 << 26, U_SOLID = 1 << 27;
// player_state bits
const PS_M_TYPE = 1 << 0, PS_M_ORIGIN = 1 << 1, PS_M_VELOCITY = 1 << 2, PS_M_TIME = 1 << 3, PS_M_FLAGS = 1 << 4, PS_M_GRAVITY = 1 << 5,
  PS_M_DELTA_ANGLES = 1 << 6, PS_VIEWOFFSET = 1 << 7, PS_VIEWANGLES = 1 << 8, PS_KICKANGLES = 1 << 9, PS_BLEND = 1 << 10, PS_FOV = 1 << 11,
  PS_WEAPONINDEX = 1 << 12, PS_WEAPONFRAME = 1 << 13, PS_RDFLAGS = 1 << 14;
// sound packet bits
const SND_VOLUME = 1 << 0, SND_ATTENUATION = 1 << 1, SND_POS = 1 << 2, SND_ENT = 1 << 3, SND_OFFSET = 1 << 4;

/**
 * CL_ParseTEnt's reads by type (the 3.20 client's temp_event_t 0 to 29): p a position, d a direction byte, b a byte,
 * s a short; any other type is its "bad type".
 */
const TENT = ['pd', 'pd', 'pd', 'pp', 'pd', 'p', 'p', 'p', 'p', 'pd', 'bpdb', 'pp', 'pd', 'pd', 'pd', 'bpdb', 'spp', 'p', 'p', 'spp',
  'p', 'p', 'p', 'pp', 'sppp', 'bpdb', 'pd', 'pp', 'p', 'bpdb'];

class ClientError extends Error {}

/** net_message and the MSG_Read* functions: a read past the end gives -1 and sets badread, as MSG_ReadByte did. */
class Msg {
  constructor(bytes, start, size) { this.b = bytes; this.start = start; this.cursize = size; this.readcount = 0; this.badread = false; }
  over(n) { if (this.readcount + n > this.cursize) { this.readcount += n; this.badread = true; return true; } return false; }
  at(i) { return this.b[this.start + i]; }
  ReadChar() { if (this.over(1)) return -1; const v = this.at(this.readcount++); return v > 127 ? v - 256 : v; }
  ReadByte() { if (this.over(1)) return -1; return this.at(this.readcount++); }
  ReadShort() { if (this.over(2)) return -1; const v = this.at(this.readcount) | (this.at(this.readcount + 1) << 8); this.readcount += 2; return (v << 16) >> 16; }
  ReadLong() { if (this.over(4)) return -1; const r = this.readcount; this.readcount += 4; return this.at(r) | (this.at(r + 1) << 8) | (this.at(r + 2) << 16) | (this.at(r + 3) << 24); }
  ReadString() {
    let s = '';
    for (;;) { const c = this.ReadByte(); if (c === -1 || c === 0) break; s += String.fromCharCode(c); if (s.length >= 2047) break; }
    return s;
  }
  ReadCoord() { return this.ReadShort() * 0.125; }
  ReadPos() { return [this.ReadCoord(), this.ReadCoord(), this.ReadCoord()]; }
  ReadAngle() { return this.ReadChar() * (360 / 256); }
  ReadAngle16() { return this.ReadShort() * (360 / 65536); }
  ReadDir() { const b = this.ReadByte(); if (b >= NUMVERTEXNORMALS) throw new ClientError('MSF_ReadDir: out of range'); return b; }
  ReadData(n) { for (let i = 0; i < n; i++) this.ReadByte(); }
}

const nullState = (number = 0) => ({ number, origin: [0, 0, 0], angles: [0, 0, 0], old_origin: [0, 0, 0], modelindex: 0, modelindex2: 0, modelindex3: 0,
  modelindex4: 0, frame: 0, skinnum: 0, effects: 0, renderfx: 0, solid: 0, sound: 0, event: 0 });
const copyState = (s) => ({ ...s, origin: s.origin.slice(), angles: s.angles.slice(), old_origin: s.old_origin.slice() });
const nullPs = () => ({ pm_type: 0, origin: [0, 0, 0], velocity: [0, 0, 0], pm_time: 0, pm_flags: 0, gravity: 0, delta_angles: [0, 0, 0],
  viewangles: [0, 0, 0], viewoffset: [0, 0, 0], kick_angles: [0, 0, 0], gunangles: [0, 0, 0], gunoffset: [0, 0, 0], gunindex: 0, gunframe: 0,
  blend: [0, 0, 0, 0], fov: 0, rdflags: 0, stats: new Array(32).fill(0) });
const copyPs = (p) => ({ ...p, origin: p.origin.slice(), velocity: p.velocity.slice(), delta_angles: p.delta_angles.slice(), viewangles: p.viewangles.slice(),
  viewoffset: p.viewoffset.slice(), kick_angles: p.kick_angles.slice(), gunangles: p.gunangles.slice(), gunoffset: p.gunoffset.slice(), blend: p.blend.slice(), stats: p.stats.slice() });

/**
 * The demo as the client reads it: { error, warnings, protocol, servercount, attractloop, gamedir, playernum, levelname,
 * configstrings, clientinfo, baselines, frames: [{ serverframe, deltaframe, valid, ps, ents: Map(number → state),
 * models: Map(number → { model, skin, client }) as CL_AddPacketEntities draws each (a client's from its clientinfo) }],
 * sounds, tents, blocks }. `error` is the Com_Error that stopped it (null when it read to the end); `protocol` the version
 * the client is (34, the released game's; the demo pak's own demo is 31, the 3.14 demo's).
 */
export function clRead(buffer, { protocol = PROTOCOL_VERSION } = {}) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const cl = { error: null, warnings: [], protocol: 0, servercount: 0, attractloop: 0, gamedir: '', playernum: 0, levelname: '',
    configstrings: new Array(MAX_CONFIGSTRINGS).fill(''), clientinfo: [], baselines: new Map(), frames: [], sounds: 0, sexed: [], tents: 0, blocks: 0, ended: false };
  const warn = (s) => cl.warnings.push(`block ${cl.blocks}: ${s}`);
  let serverdata = false;
  const frames = new Array(UPDATE_BACKUP).fill(null).map(() => ({ valid: false, serverframe: 0, parse_entities: 0, num_entities: 0, ps: nullPs() }));
  const parseEntities = new Array(MAX_PARSE_ENTITIES).fill(null);
  let parseCount = 0;
  const unnamed = new Set();   // (the clients and models warned of once)
  const baseline = (n) => cl.baselines.get(n) ?? nullState(n);

  function parseEntityBits(m) {
    let total = m.ReadByte();
    if (total & U_MOREBITS1) total |= m.ReadByte() << 8;
    if (total & U_MOREBITS2) total |= m.ReadByte() << 16;
    if (total & U_MOREBITS3) total |= m.ReadByte() << 24;
    const number = total & U_NUMBER16 ? m.ReadShort() : m.ReadByte();
    return { bits: total, number };
  }
  function parseDelta(m, from, number, bits) {
    const to = copyState(from);
    to.old_origin = from.origin.slice();
    to.number = number;
    if (bits & U_MODEL) to.modelindex = m.ReadByte();
    if (bits & U_MODEL2) to.modelindex2 = m.ReadByte();
    if (bits & U_MODEL3) to.modelindex3 = m.ReadByte();
    if (bits & U_MODEL4) to.modelindex4 = m.ReadByte();
    if (bits & U_FRAME8) to.frame = m.ReadByte();
    if (bits & U_FRAME16) to.frame = m.ReadShort();
    if ((bits & U_SKIN8) && (bits & U_SKIN16)) to.skinnum = m.ReadLong();
    else if (bits & U_SKIN8) to.skinnum = m.ReadByte();
    else if (bits & U_SKIN16) to.skinnum = m.ReadShort();
    if ((bits & (U_EFFECTS8 | U_EFFECTS16)) === (U_EFFECTS8 | U_EFFECTS16)) to.effects = m.ReadLong();
    else if (bits & U_EFFECTS8) to.effects = m.ReadByte();
    else if (bits & U_EFFECTS16) to.effects = m.ReadShort();
    if ((bits & (U_RENDERFX8 | U_RENDERFX16)) === (U_RENDERFX8 | U_RENDERFX16)) to.renderfx = m.ReadLong();
    else if (bits & U_RENDERFX8) to.renderfx = m.ReadByte();
    else if (bits & U_RENDERFX16) to.renderfx = m.ReadShort();
    if (bits & U_ORIGIN1) to.origin[0] = m.ReadCoord();
    if (bits & U_ORIGIN2) to.origin[1] = m.ReadCoord();
    if (bits & U_ORIGIN3) to.origin[2] = m.ReadCoord();
    if (bits & U_ANGLE1) to.angles[0] = m.ReadAngle();
    if (bits & U_ANGLE2) to.angles[1] = m.ReadAngle();
    if (bits & U_ANGLE3) to.angles[2] = m.ReadAngle();
    if (bits & U_OLDORIGIN) to.old_origin = m.ReadPos();
    if (bits & U_SOUND) to.sound = m.ReadByte();
    to.event = bits & U_EVENT ? m.ReadByte() : 0;
    if (bits & U_SOLID) to.solid = m.ReadShort();
    return to;
  }
  function parsePlayerstate(m, oldframe) {
    const st = oldframe ? copyPs(oldframe.ps) : nullPs();
    const flags = m.ReadShort();
    if (flags & PS_M_TYPE) st.pm_type = m.ReadByte();
    if (flags & PS_M_ORIGIN) st.origin = [m.ReadShort(), m.ReadShort(), m.ReadShort()];
    if (flags & PS_M_VELOCITY) st.velocity = [m.ReadShort(), m.ReadShort(), m.ReadShort()];
    if (flags & PS_M_TIME) st.pm_time = m.ReadByte();
    if (flags & PS_M_FLAGS) st.pm_flags = m.ReadByte();
    if (flags & PS_M_GRAVITY) st.gravity = m.ReadShort();
    if (flags & PS_M_DELTA_ANGLES) st.delta_angles = [m.ReadShort(), m.ReadShort(), m.ReadShort()];
    if (flags & PS_VIEWOFFSET) st.viewoffset = [m.ReadChar() * 0.25, m.ReadChar() * 0.25, m.ReadChar() * 0.25];
    if (flags & PS_VIEWANGLES) st.viewangles = [m.ReadAngle16(), m.ReadAngle16(), m.ReadAngle16()];
    if (flags & PS_KICKANGLES) st.kick_angles = [m.ReadChar() * 0.25, m.ReadChar() * 0.25, m.ReadChar() * 0.25];
    if (flags & PS_WEAPONINDEX) st.gunindex = m.ReadByte();
    if (flags & PS_WEAPONFRAME) {
      st.gunframe = m.ReadByte();
      st.gunoffset = [m.ReadChar() * 0.25, m.ReadChar() * 0.25, m.ReadChar() * 0.25];
      st.gunangles = [m.ReadChar() * 0.25, m.ReadChar() * 0.25, m.ReadChar() * 0.25];
    }
    if (flags & PS_BLEND) st.blend = [m.ReadByte() / 255, m.ReadByte() / 255, m.ReadByte() / 255, m.ReadByte() / 255];
    if (flags & PS_FOV) st.fov = m.ReadByte();
    if (flags & PS_RDFLAGS) st.rdflags = m.ReadByte();
    const statbits = m.ReadLong();
    for (let i = 0; i < 32; i++) if (statbits & (1 << i)) st.stats[i] = m.ReadShort();
    return st;
  }
  function parsePacketEntities(m, oldframe, newframe) {
    newframe.parse_entities = parseCount;
    newframe.num_entities = 0;
    let oldindex = 0, oldnum = 99999, oldstate = null;
    const next = () => {
      if (!oldframe || oldindex >= oldframe.num_entities) { oldnum = 99999; oldstate = null; return; }
      oldstate = parseEntities[(oldframe.parse_entities + oldindex) & (MAX_PARSE_ENTITIES - 1)];
      oldnum = oldstate.number;
    };
    const deltaEntity = (num, from, bits) => {
      parseEntities[parseCount & (MAX_PARSE_ENTITIES - 1)] = parseDelta(m, from, num, bits);
      parseCount++;
      newframe.num_entities++;
    };
    next();
    let last = 0;
    for (;;) {
      const { bits, number: newnum } = parseEntityBits(m);
      if (newnum >= MAX_EDICTS) throw new ClientError(`CL_ParsePacketEntities: bad number:${newnum}`);
      if (m.readcount > m.cursize) throw new ClientError('CL_ParsePacketEntities: end of message');
      if (!newnum) break;
      if (newnum <= last) warn(`frame ${newframe.serverframe}: entity ${newnum} after ${last} (the client reads them in increasing order)`);
      last = newnum;
      while (oldnum < newnum) { deltaEntity(oldnum, oldstate, 0); oldindex++; next(); }
      if (bits & U_REMOVE) {
        if (oldnum !== newnum) warn(`U_REMOVE: oldnum != newnum (frame ${newframe.serverframe}, entity ${newnum}, old ${oldnum})`);
        oldindex++; next();
        continue;
      }
      if (oldnum === newnum) { deltaEntity(newnum, oldstate, bits); oldindex++; next(); continue; }
      if (oldnum > newnum) { deltaEntity(newnum, baseline(newnum), bits); continue; }
    }
    while (oldnum !== 99999) { deltaEntity(oldnum, oldstate, 0); oldindex++; next(); }
  }
  /** CL_LoadClientinfo's reading of a CS_PLAYERSKINS string: name, then model/skin after the backslash. */
  function clientinfo(i) {
    const s = cl.configstrings[CS_PLAYERSKINS + i];
    if (!s) return;
    const bs = s.indexOf('\\');
    const name = bs >= 0 ? s.slice(0, bs) : s;
    const rest = bs >= 0 ? s.slice(bs + 1) : '';
    let slash = rest.indexOf('/');
    if (slash < 0) slash = rest.indexOf('\\');
    const model = slash >= 0 ? rest.slice(0, slash) : '', skin = slash >= 0 ? rest.slice(slash + 1) : '';
    if (bs < 0 || !model || !skin) warn(`client ${i}: "${s}" is not name\\model/skin (the client gives it male/grunt)`);
    cl.clientinfo[i] = { name, model: model || 'male', skin: skin || 'grunt' };
  }

  function parseServerMessage(m) {
    for (;;) {
      if (m.readcount > m.cursize) throw new ClientError('CL_ParseServerMessage: Bad server message');
      const cmd = m.ReadByte();
      if (cmd === -1) break;
      if (!serverdata && cmd !== svc.serverdata && cmd !== svc.nop) warn(`message ${cmd} before the serverdata (CL_ClearState clears it)`);
      switch (cmd) {
        case svc.nop: break;
        case svc.disconnect: throw new ClientError('Server disconnected');
        case svc.reconnect: warn('Server disconnected, reconnecting'); break;
        case svc.print: m.ReadByte(); m.ReadString(); break;
        case svc.centerprint: m.ReadString(); break;
        case svc.stufftext: m.ReadString(); break;
        case svc.serverdata: {
          // CL_ParseServerData (after CL_ClearState: the configstrings, the baselines and the frames cleared)
          cl.configstrings.fill(''); cl.baselines.clear(); cl.clientinfo = [];
          for (const f of frames) { f.valid = false; f.serverframe = 0; }
          cl.protocol = m.ReadLong();
          if (cl.protocol !== protocol) throw new ClientError(`Server returned version ${cl.protocol}, not ${protocol}`);
          cl.servercount = m.ReadLong(); cl.attractloop = m.ReadByte(); cl.gamedir = m.ReadString(); cl.playernum = m.ReadShort(); cl.levelname = m.ReadString();
          if (cl.playernum < -1 || cl.playernum >= MAX_CLIENTS) throw new ClientError(`playernum ${cl.playernum}`);
          serverdata = true;
          break;
        }
        case svc.configstring: {
          const i = m.ReadShort();
          if (i < 0 || i >= MAX_CONFIGSTRINGS) throw new ClientError('configstring > MAX_CONFIGSTRINGS');
          const s = m.ReadString();
          // (strcpy into cl.configstrings[i], MAX_QPATH a slot: a longer one runs into the next, which only the status bar may)
          // (the server writes the status bar from CS_STATUSBAR on, its tail in the slots after: each of those has the room to CS_AIRACCEL)
          const room = i >= CS_STATUSBAR && i < CS_AIRACCEL ? (CS_AIRACCEL - i) * MAX_QPATH : MAX_QPATH;
          if (s.length >= room) warn(`configstring ${i} of ${s.length} characters overruns its slot`);
          cl.configstrings[i] = s;
          if (i >= CS_PLAYERSKINS && i < CS_PLAYERSKINS + MAX_CLIENTS) clientinfo(i - CS_PLAYERSKINS);
          break;
        }
        case svc.sound: {
          const flags = m.ReadByte();
          const num = m.ReadByte();
          if (flags & SND_VOLUME) m.ReadByte();
          if (flags & SND_ATTENUATION) m.ReadByte();
          if (flags & SND_OFFSET) m.ReadByte();
          let ent = 0;
          if (flags & SND_ENT) { const channel = m.ReadShort(); ent = channel >> 3; if (ent > MAX_EDICTS) throw new ClientError(`CL_ParseStartSoundPacket: ent = ${ent}`); }
          if (flags & SND_POS) m.ReadPos();
          const name = cl.configstrings[CS_SOUNDS + num];
          if (!name) warn(`sound ${num} has no configstring (the client drops it)`);
          // (S_StartSound: a "*" sound by the entity's client, S_RegisterSexedSound: CS_PLAYERSKINS + number - 1's model,
          // #players/<model>/<name>, the male's player/male/<name> where that file is missing)
          if (name && name[0] === '*') {
            if (ent < 1 || ent > MAX_CLIENTS) warn(`sound ${name} on entity ${ent}, no client's: the client reads another configstring for its model`);
            const ci = ent >= 1 && ent <= MAX_CLIENTS ? cl.configstrings[CS_PLAYERSKINS + ent - 1] : '';
            const model = ci.includes('\\') ? ci.slice(ci.indexOf('\\') + 1).split(/[/\\]/)[0] : '';
            cl.sexed.push({ ent, sound: name, file: `players/${model || 'male'}/${name.slice(1)}` });
          }
          cl.sounds++;
          break;
        }
        case svc.spawnbaseline: {
          const { bits, number } = parseEntityBits(m);
          if (number < 0 || number >= MAX_EDICTS) throw new ClientError(`baseline of entity ${number}`);
          cl.baselines.set(number, parseDelta(m, nullState(), number, bits));
          break;
        }
        case svc.temp_entity: {
          const type = m.ReadByte();
          const how = TENT[type];
          if (how === undefined) throw new ClientError('CL_ParseTEnt: bad type');
          for (const c of how) { if (c === 'p') m.ReadPos(); else if (c === 'd') m.ReadDir(); else if (c === 'b') m.ReadByte(); else m.ReadShort(); }
          cl.tents++;
          break;
        }
        case svc.muzzleflash: case svc.muzzleflash2: {
          const i = m.ReadShort();
          if (i < 1 || i >= MAX_EDICTS) throw new ClientError(`CL_ParseMuzzleFlash${cmd === svc.muzzleflash2 ? '2' : ''}: bad entity`);
          m.ReadByte();
          break;
        }
        case svc.layout: m.ReadString(); break;
        case svc.inventory: for (let i = 0; i < MAX_ITEMS; i++) m.ReadShort(); break;
        case svc.download: { const size = m.ReadShort(); m.ReadByte(); if (size > 0) m.ReadData(size); break; }
        case svc.frame: {
          // CL_ParseFrame
          const frame = { serverframe: m.ReadLong(), deltaframe: m.ReadLong(), valid: false, parse_entities: 0, num_entities: 0, ps: null };
          m.ReadByte();   // surpressCount
          let old = null;
          if (frame.deltaframe <= 0) frame.valid = true;
          else {
            old = frames[frame.deltaframe & UPDATE_MASK];
            if (!old.valid) warn(`Delta from invalid frame (not supposed to happen!). (frame ${frame.serverframe} from ${frame.deltaframe})`);
            if (old.serverframe !== frame.deltaframe) warn(`Delta frame too old. (frame ${frame.serverframe} from ${frame.deltaframe})`);
            else if (parseCount - old.parse_entities > MAX_PARSE_ENTITIES - 128) warn(`Delta parse_entities too old. (frame ${frame.serverframe})`);
            else frame.valid = true;
          }
          const len = m.ReadByte();
          m.ReadData(len);
          if (m.ReadByte() !== svc.playerinfo) throw new ClientError('CL_ParseFrame: not playerinfo');
          frame.ps = parsePlayerstate(m, old);
          if (m.ReadByte() !== svc.packetentities) throw new ClientError('CL_ParseFrame: not packetentities');
          parsePacketEntities(m, old, frame);
          frames[frame.serverframe & UPDATE_MASK] = frame;
          const ents = new Map();
          for (let k = 0; k < frame.num_entities; k++) { const s = parseEntities[(frame.parse_entities + k) & (MAX_PARSE_ENTITIES - 1)]; ents.set(s.number, s); }
          // CL_AddPacketEntities' model and skin for each: modelindex 255 a client's (skinnum & 0xff) clientinfo, the
          // baseclientinfo's (male/grunt) where that client has none; any other its CS_MODELS string, nothing drawn if empty
          const models = new Map();
          for (const [num, s] of ents) {
            if (!s.modelindex) continue;
            if (s.modelindex === 255) {
              const ci = cl.clientinfo[s.skinnum & 0xff];
              if (!ci && !unnamed.has(s.skinnum & 0xff)) { unnamed.add(s.skinnum & 0xff); warn(`entity ${num} is client ${s.skinnum & 0xff}'s, which has no CS_PLAYERSKINS: drawn as male/grunt`); }
              // (modelindex2 255: the weapon in its hand, cl_weaponmodels at skinnum's second byte, the first past
              // MAX_CLIENTWEAPONMODELS or beyond the list, from the client's model's directory)
              let w = null;
              if (s.modelindex2 === 255) {
                const list = ['weapon.md2', ...cl.configstrings.slice(CS_MODELS + 1, CS_MODELS + 256).filter((n) => n[0] === '#').map((n) => n.slice(1))];
                let i = (s.skinnum >> 8) & 0xff;
                if (i >= Math.min(MAX_CLIENTWEAPONMODELS, list.length)) { if (i) warn(`entity ${num}'s weapon ${i} is past the view weapons (${list.length}): weapon.md2`); i = 0; }
                w = `players/${ci?.model ?? 'male'}/${list[i]}`;
              }
              models.set(num, { model: `players/${ci?.model ?? 'male'}/tris.md2`, skin: `players/${ci?.model ?? 'male'}/${ci?.skin ?? 'grunt'}.pcx`, client: s.skinnum & 0xff, weapon: w });
            } else {
              const name = cl.configstrings[CS_MODELS + s.modelindex];
              if (!name && !unnamed.has(-s.modelindex)) { unnamed.add(-s.modelindex); warn(`entity ${num} is on model ${s.modelindex}, which has no configstring: not drawn`); }
              if (name) models.set(num, { model: name, skin: null, client: -1 });
            }
          }
          cl.frames.push({ serverframe: frame.serverframe, deltaframe: frame.deltaframe, valid: frame.valid, ps: frame.ps, ents, models });
          if (!frame.valid) warn(`frame ${frame.serverframe} is not valid: the client draws nothing of it`);
          break;
        }
        case svc.playerinfo: case svc.packetentities: case svc.deltapacketentities: throw new ClientError('Out of place frame data');
        default: throw new ClientError('CL_ParseServerMessage: Illegible server message');
      }
      if (m.badread) throw new ClientError(`message ${cmd} read past the end of its block`);
    }
  }

  // CL_ReadDemoMessage: a block's length, -1 at the end, and the block
  let off = 0;
  try {
    for (;;) {
      if (off + 4 > bytes.length) throw new ClientError('Demo file ended without its end mark');
      const len = dv.getInt32(off, true);
      off += 4;
      if (len === -1) { cl.ended = true; break; }
      if (len > MAX_MSGLEN) throw new ClientError('Demo message > MAX_MSGLEN');
      if (len < 0 || off + len > bytes.length) throw new ClientError('Demo file truncated');
      cl.blocks++;
      parseServerMessage(new Msg(bytes, off, len));
      off += len;
    }
    if (off !== bytes.length) warn(`${bytes.length - off} bytes after the end mark`);
    if (!serverdata) throw new ClientError('no serverdata');
  } catch (err) {
    if (!(err instanceof ClientError)) throw err;
    cl.error = `block ${cl.blocks}: ${err.message}`;
  }
  return cl;
}

const angleNear = (a, b, tol) => { const d = ((a - b) % 360 + 540) % 360 - 180; return Math.abs(d) <= tol; };
const near = (a, b, tol) => Math.abs(a - b) <= tol;

/**
 * Where what the client read (`cl`, clRead's) parts from parseDemo's (`port`): the header, the configstrings, the frames
 * one by one (their validity, the entities by number and each one's model, frame, skin, effects, renderfx, origin and
 * angles, the player state's origin, view angles, view offset, gun, fov and stats). At most `max` differences listed.
 */
export function compareDemos(cl, port, max = 20) {
  const out = [];
  const add = (s) => { if (out.length < max) out.push(s); };
  if (cl.error) add(`the client stops: ${cl.error}`);
  if (cl.protocol !== port.protocol || cl.playernum !== port.playernum || cl.levelname !== port.levelname) add('serverdata differs');
  for (let i = 0; i < port.configstrings.length; i++) if ((cl.configstrings[i] ?? '') !== (port.configstrings[i] ?? '')) add(`configstring ${i}: ${JSON.stringify(cl.configstrings[i])} against ${JSON.stringify(port.configstrings[i])}`);
  if (cl.frames.length !== port.frames.length) add(`${cl.frames.length} frames against ${port.frames.length}`);
  const n = Math.min(cl.frames.length, port.frames.length);
  for (let i = 0; i < n; i++) {
    const a = cl.frames[i], b = port.frames[i];
    const at = `frame ${a.serverframe}`;
    if (!a.valid) add(`${at}: not valid for the client`);
    if (a.serverframe !== b.serverframe) add(`${at}: the port read frame ${b.serverframe}`);
    const keys = new Set([...a.ents.keys(), ...b.ents.keys()]);
    for (const k of keys) {
      const s = a.ents.get(k), t = b.ents.get(k);
      if (!s || !t) { add(`${at}: entity ${k} ${s ? 'only the client has' : 'only the port has'}`); continue; }
      const what = [];
      if (s.modelindex !== t.modelindex) what.push(`model ${s.modelindex}/${t.modelindex}`);
      if (s.frame !== t.frame) what.push(`frame ${s.frame}/${t.frame}`);
      if (s.skinnum !== t.skin) what.push(`skin ${s.skinnum}/${t.skin}`);
      if ((s.effects >>> 0) !== (t.effects >>> 0)) what.push(`effects ${s.effects}/${t.effects}`);
      if ((s.renderfx >>> 0) !== (t.renderfx >>> 0)) what.push(`renderfx ${s.renderfx}/${t.renderfx}`);
      if (s.origin.some((v, j) => !near(v, t.origin[j], 1e-9))) what.push(`origin ${s.origin}/${t.origin}`);
      if (s.angles.some((v, j) => !angleNear(v, t.angles[j], 1e-6))) what.push(`angles ${s.angles}/${t.angles}`);
      if (what.length) add(`${at}: entity ${k}: ${what.join(', ')} (client/port)`);
    }
    const p = a.ps, q = b.ps;
    const what = [];
    if (p.origin.some((v, j) => !near(v * 0.125, q.origin[j], 1e-9))) what.push('origin');
    if (p.viewangles.some((v, j) => !angleNear(v, q.viewangles[j], 1e-6))) what.push('viewangles');
    if (p.viewoffset.some((v, j) => !near(v, q.viewoffset[j], 1e-9))) what.push('viewoffset');
    if (p.gunindex !== q.gunindex || p.gunframe !== q.gunframe) what.push('gun');
    if (p.fov !== q.fov) what.push(`fov ${p.fov}/${q.fov}`);
    if (p.rdflags !== q.rdflags) what.push(`rdflags ${p.rdflags}/${q.rdflags}`);
    if (p.pm_type !== q.pmType) what.push(`pm_type ${p.pm_type}/${q.pmType}`);
    if (p.stats.some((v, j) => v !== (q.stats?.[j] ?? 0))) what.push('stats');
    if (what.length) add(`${at}: player state ${what.join(', ')}`);
  }
  return out;
}

// from the command line: read a file and print what the client says
if (import.meta.url === `file://${process.argv[1]}`) {
  const fs = await import('node:fs');
  const file = process.argv[2];
  const bytes = fs.readFileSync(file);
  const cl = clRead(bytes);
  console.log(`${file}: protocol ${cl.protocol}, playernum ${cl.playernum}, ${cl.blocks} blocks, ${cl.frames.length} frames (${cl.frames.filter((f) => !f.valid).length} not valid), ${cl.sounds} sounds, ${cl.tents} temp entities`);
  for (const w of cl.warnings.slice(0, 40)) console.log(`warning: ${w}`);
  if (cl.error) console.log(`error: ${cl.error}`);
  if (process.argv.includes('--compare')) {
    const { parseDemo } = await import('../src/demo.js');
    for (const d of compareDemos(cl, parseDemo(bytes), 40)) console.log(`differs: ${d}`);
  }
}
