# How Firebird Quake 2 works

Quake 2 simulated and rendered inside a Firebird 6 database compiled to WebAssembly. The game
state is tables, the game logic is PSQL procedures, a frame is a query, and JavaScript only
parses the pak files, drives the input and paints pixels. This document describes the whole
machine, part by part, with the reasons behind the choices. The companion documents are
[ROADMAP.md](ROADMAP.md) (what is missing) and the repository's [CLAUDE.md](../CLAUDE.md)
(working notes for whoever, human or agent, works on this next).

Everything below refers to the Quake 2 3.14 demo data (`pak0.pak`: maps demo1–demo3, the base
unit's monsters and weapons). A registered `pak0.pak` loads the same way; nothing here knows
the difference except the map list.

## 1. Shape of the system

```
browser                                  Firebird 6 WASM (a Web Worker)
──────────────────────────────           ─────────────────────────────────────────────
src/pak.js    pak, PCX, WAL, colormap    tables: game, player, ents, nodes, leaves, brushes…
src/bsp.js    BSP v38 parser             sql/schema.sql    the tables and indexes
src/md2.js    MD2, SP2                   sql/physics.sql   traces, movement, linking
src/loader.js bulk loads it all  ─────►  sql/game.sql      entities, triggers, items, damage
                                         sql/weapons.sql   the player and the ten weapons
src/main.js   the page: loop, drawing    sql/monsters.sql  AI, pushers, the tic, map init
src/session.js maps, tics, the frame, saves (no DOM)
src/net.js     a game shared over a data channel: host, guest, the texts (no DOM)
src/pmove.js   the player's move and the traces in JS: a guest's prediction, the SQL's twin (no DOM)
src/demo.js    a .dm2 read as the server's messages, played between frames (no DOM)
src/record.js  a game written as a .dm2: the tics' rows as the server's messages (no DOM)
src/netgraph.js  the netgraph cvar's graph: a column a frame from the host, as cl_scrn.c drew them (no DOM)
src/demostore.js  the recordings, the picked pak and a picked folder's tracks kept across reloads in IndexedDB (no DOM)
src/cinematic.js  a .cin read as cl_cin.c read it: the Huffman trees, a frame at a time, its sound (no DOM)
src/lerp.js    the frames between tics: the last two tics' frames moved by the fraction (no DOM)
src/effects.js  explosions, beams, flashes, lights (no DOM)
   each frame:                           sql/render.sql    visibility and the frame
   SELECT * FROM q2_tic(...)      ─────► 20 Hz game logic, returns the player's view of itself
   SELECT * FROM frame_all(...)   ─────► everything to draw, hear and animate this frame
src/renderer.js  8-bit software painter (ref_soft re-done in JS)
src/hud.js       status bar (laid out to the view's width), view weapon frames
src/notify.js    the notify lines at the top of the view and the console's scrollback (no DOM)
src/audio.js     Web Audio spatialisation, looped speakers, music
```

The engine runs in a Worker through `firebird-wasm`; the page talks to it with
`db.query(sql, params, { rowMode: 'array' })`. Each query is a round trip to the worker (about a
millisecond in a browser), which is why the frame is one query and not six.

Which engine: the Worker (`firebird-engine-worker.js`, written by `scripts/build.mjs`) loads
`firebird-wasm`'s threaded build where the page is cross-origin isolated and its build without
threads everywhere else, which needs no `SharedArrayBuffer` and so no COOP/COEP: GitHub Pages
runs that one. The engine line of the page says which (", threads" for the threaded one). A tic
costs the same on both (5 ms idle on demo1, in a headless Chromium). `public/coi-serviceworker.js`
once supplied the headers on Pages; it is now a script that unregisters itself, for the browsers
that registered it. Every reference carries the build's id (`?v=`), so a fresh deploy never meets
a script cached from the last one.

Installed and offline: `public/manifest.webmanifest` (standalone, landscape, the icons `scripts/icon.mjs`
draws from the pak's console font) lets the page install as an app, and `public/sw.js` is a caching service
worker, registered by the page once the game is up. Two caches: `fbq2-build-<id>` (the id written in by
`scripts/build.mjs`) holds the build's files under the URLs the page asks for them by, with their `?v=`,
and `fbq2-data` holds the pak and the music, which a build does not change. The page fills them after its
first load (`offlineReady` in `src/main.js`: the page, its script and stylesheet, the engine Worker and the
glue and `.wasm` of the build it runs, from the browser's cache where they just came from; the pak from the
response it downloaded) and shows "offline ready". The worker serves the pak and the music from the data
cache, a navigation from the network with the cached page as the fallback, and anything else of the origin
from the build cache, each missing one fetched and kept (a 200 only: a track's 404 or a range's 206 is not);
a new build's worker takes over at once and drops the older builds' caches. A browser without service
workers or the Cache API plays as before. The player's own files are not the worker's to fetch, so they are
kept in IndexedDB (`src/demostore.js`, §8): a pak picked from the PAK control, which the next start loads in
place of the demo's download until the button beside the control forgets it, and a picked folder's tracks as
they play. The browser test checks the registration, the caches and the manifest, picks a pak and a music
folder, and reloads the page offline, where both are found again.

## 2. Loading: the pak becomes tables (`src/loader.js`)

`createSchema(db, sql)` executes the six SQL files in order (`SQL_FILES` in loader.js). The WASM
build's `exec` splits on `;`, so procedure bodies are wrapped in `SET TERM ^ ;` and the files are
fed as one script each.

`loadResources(db, pak)` runs once per pak: every `.md2` with its PCX skins, every `.sp2`, the
frame runs (`anims`, from the frame names, with the sequence digit kept for names like `attak1`),
the 64 light styles, the `monster_types` table built from `src/gamedata.js` (and, for a monster whose
model the pak lacks, a model row without a mesh with the frame runs its table gives), and the single `game`,
`player` and `viewcfg` rows.

`loadMap(db, pak, res, name, { skill, newGame, spawnpoint })` parses the BSP (`src/bsp.js`) and
bulk-loads it, then calls `init_map`.

### Bulk loading

Each table is one `INSERT … VALUES (?, …)` run for every row by firebird-wasm's `execBatch`, 8,192
rows a call (`bulkLoad`; the column specs in `TABLES` give the names and which columns may be
NULL). Since firebird-wasm 0.4.1 a batch is one `IBatch` request to the engine for all its rows,
and since 0.4.0 a number crosses in binary where the column is a number, so the engine parses no
text and the BSP's coordinates arrive exactly. A row of `face_verts` costs ~12 µs, mostly the
insert into the primary key. The Outer Base loads in about two and a half seconds in Node,
`init_map` included. `face_verts` (37 k rows, a sixth of that) is read by `frame_faces` alone,
the SQL-projecting renderer mode: `loadMap(…, { faceVerts: false })` leaves it out and keeps the
rows in `res.world`, `ensureFaceVerts(db, res)` loads them later, and the page does exactly that
unless that mode is on (2561 → 2167 ms median, alternating four loads each). The scripts load
everything. The same map loaded again (a restart, `map` of the map that is up, a save of it loaded) keeps its geometry: `res.world`
holds the map's name and its .bsp's fingerprint (`bspPrint`: the length and an FNV-1a over every seventh byte), and when both match
only the entities, the events and the frame's caches are cleared and the spawn runs (`spawnMap`), nothing in the game writing to the
geometry tables; demo2 again in 130 ms against 1001 fresh.

How it got here: row-by-row `exec()` of 90 000 rows took minutes, and the WASM build bound every
parameter as text, so each table had a generated `LOAD_<table>` procedure that parsed one 30 KB
chunk of fixed-width rows in PSQL, one `INSERT` of `CAST(SUBSTRING(:s FROM :p + :o FOR :w))` per
row, `TRIM`/`NULLIF` only on nullable columns (five and a half seconds, then three). 0.4.0's
`execBatch`, a statement execute per row inside the engine, measured 13 % slower than those
procedures, whose `INSERT` is a node of one compiled request; 0.4.1's `IBatch` measured 15 %
faster, and the generated PSQL is gone.

### What the BSP becomes

| table | from the BSP | notes |
|---|---|---|
| `nodes` | NODES + PLANES | the plane copied in; `c0`/`c1` children (negative = leaf), `cc0`/`cc1` the child leaves' contents, so a trace can skip an empty leaf without visiting it |
| `leaves` | LEAVES | cluster, area, bounds, `first_lf`/`num_lf`, `first_lb`/`num_lb` |
| `clusters` | VISIBILITY | each cluster's PVS decompressed to a hex string (`pvs`); a leaf with no cluster has no row, which reads as everything visible. Once per cluster, not on each leaf: the column's 2048-character width tripled the cost of writing a leaf |
| `leaffaces`, `leafbrushes` | the index arrays | |
| `brushes`, `brushsides` | BRUSHES, BRUSHSIDES + PLANES + TEXINFO flags | brush bounds are computed by the loader (union of the leaves that reference the brush, then tightened by its axial sides) |
| `faces` | FACES + PLANES (flipped for `side`) + TEXINFO | the texture's `.wal` name, SURF_* flags, texel vectors, and a bounding sphere (`cx cy cz radius`) |
| `face_verts` | EDGES and SURFEDGES resolved to an ordered vertex list | read only by `frame_faces`; the page loads it on demand |
| `textures` | TEXINFO names | |
| `models` | the world and its `*N` submodels, plus every MD2 and SP2 | `kind` B/M/S, bounds, `headnode`, `radius` |
| `areas`, `areaportals` | AREAS, AREAPORTALS | the portals between areas; `portal_state` (open while a door holds it) and `area_flood` (which areas are connected, `FloodAreaConnections`) are derived at run time |
| `map_ents` | the entity lump | one row per entity with the Quake 2 keys as columns |

Lightmaps are not in SQL: the painter reads them from the parsed BSP (`bsp.lightdata`), collapsed
from RGB to the brightest channel the way `Mod_LoadLighting` did for ref_soft.

### Game state tables

`ents` is the entity table: one wide row (about 120 columns) per edict, with the Quake 2 fields
(origin, angles, velocity, bounds, model, frame, skin, flags, health, movetype, solid, think,
nextthink, targets, pusher state…) plus port-specific ones: `leaf`, `cluster`, `cl2`, `cl3` (the
leaf and the clusters the box touches), `lx ly lz` (where it was last linked), `mkind`/`mradius`
(the model's kind and radius, copied in by `set_model`), `vis_cl`/`vis` and `fl_*`/`faces_lst`
(brush-model visibility caches, section 6). `player` holds the clients, a row each (one in single
player, two in coop; `ent_id` is the client's edict, and the game's routines find the row by it): ammo,
armour, weapons, keys, timers, pitch, punch, step smoothing, the player model's animation (`set_client_frame` is
`G_SetClientFrame`, run at the end of every `player_think`; `wave 0`–`4` at the console is `Cmd_Wave_f`, a gesture's
frames under the wave priority, the word said, `wave_cmd`); `coop_respawn`
is each client's pers as the level began, which a coop respawn puts back; `usercmd` is each client's
command for the tic. `game` is the level: time, tic, skill, counts, the next map, `has_water`, `coop`,
`sight_client` (the client the monsters look for this tic). `sound_events` and `fx_events` are the outgoing queues (section 7).
`clip_planes` and `pushed` are global temporary tables standing in for the C arrays of
`SV_FlyMove` and `SV_Push`.

## 3. Collision (`sql/physics.sql`)

Quake 2 ships no clipnodes: traces test the moving box against the brushes of the leaves the
segment passes, with every split plane pushed out by the box's extents. The port is a direct
translation of `cmodel.c`:

- `rhc(node, p1f, p2f, p1, p2, s1, s2, mins, maxs, extents, mask, ispoint, state…)` is
  `CM_RecursiveHullCheck`. It descends iteratively while the whole segment is on one side of
  the plane (skipping into an empty leaf costs nothing: `cc0`/`cc1` say what the child leaf
  contains), and recurses only at a split, near side first, with the `DIST_EPSILON` overlap.
  The trace state (fraction, hit plane, surface flags, contents, allsolid, startsolid) threads
  through its parameters and return values. The plane distances and the box offset come out of
  the node fetch's select list.
- `clip_leaf` is `CM_ClipBoxToBrush` over the leaf's brushes whose contents match the mask,
  as one cursor over `leafbrushes → brushes → brushsides` that finalises a brush when the next
  one begins. It clips the **whole** segment (`s1`, `s2`), as `CM_TraceToLeaf` does; clipping
  the sub-segment the leaf sees was a real bug (phantom zero-fraction hits).
- `trace_hull(head, origin, mins, maxs, from, to, mask)` runs `rhc` against one model.
- `trace_move(mover, mins, maxs, from, to, mask)` is `SV_Trace`: the world, then every solid
  entity whose box the swept box touches: brush models through their own `headnode` (rotating
  ones traced in their own rotated space, as `CM_TransformedBoxTrace` does, via `angle_matrix`),
  monsters and the player as boxes through a Minkowski slab test (`trace_box`), with
  `CONTENTS_MONSTER` / `CONTENTS_DEADMONSTER` so bullets hit corpses and players walk through them.
- `point_leaf`, `model_point_leaf`, `point_contents` are the tree descents (`CM_PointLeafnum`,
  `SV_PointContents`); `point_contents` also looks inside brush models standing on the point.
- `fly_move` (`SV_FlyMove`, clip planes in the GTT), `walk_move` (the 18-unit step, for the
  player), `move_step` (`SV_movestep` for monsters: step up, trace down, don't enter water),
  `toss_move` (`SV_Physics_Toss`: gravity, bounce, rest), `push_entity`, `clip_velocity`.
- `link_ent` / `link_core` are `SV_LinkEdict`: the origin's leaf and cluster plus the clusters
  of two opposite box corners (`cl2`, `cl3`). An entity that has not moved is not relinked; a
  step that stays in the same leaf keeps its cluster list; a brush model's probe is its box
  centre, not its far-away origin; a model whose probes all fall in solid (a fan's hub) has no
  cluster and is always drawn.

Contents masks are the Quake 2 constants: MASK_PLAYERSOLID 33619971, MASK_MONSTERSOLID 33685507,
MASK_SHOT 100663299, MASK_OPAQUE 25, MASK_WATER 56, MASK_SOLID 3.

## 4. The game (`sql/game.sql`, `sql/weapons.sql`, `sql/monsters.sql`)

`q2_tic(tics, fwd, side, yaw_d, pitch_d, fire, jump, run, imp)` runs one or two 20 Hz tics
(the page catches up by at most two per frame) and returns a row per client, the first first (its
`client` column says which): each player's view of itself: health,
ammo, weapons, position and angles, view height and punch, messages, damage flash values,
level counts, water, powerups, the eye's leaf and cluster. The parameters are the first client's usercmd;
a coop game's second client has its row in `usercmd`, written before the tic. Each tic
(`G_RunFrame`: `ai_set_sight_client` first, then `player_think` for each client in turn):

1. `player_think` – pmove.c: ducking (`PM_CheckDuck`: a box 4 high, the eye at -2, 100 units per
   second; standing up only where the full box fits), friction, acceleration (300/200 units per second,
   no air acceleration), jumping (270), swimming, water transitions and drowning, lava and slime,
   then the move (`walk_move` or `fly_move` in water), the ground probe a quarter unit down
   (`PM_CatagorizePosition`: the move alone finds the floor only by falling onto it), the relink, the
   view's bob (`bobtime`, `bob_z`, `bob_pitch`, `bob_roll` on `player`, read by `view_setup`
   and `q2_tic`; the page sways the gun from `BOBTIME` and `XYSPEED`), the step smoothing, touching
   triggers and items, door and plat trigger fields, megahealth rot, then `player_fire`. A player
   standing still on the ground with no velocity makes no move; the floor is re-checked twice a
   second. The player and entity rows are each written once per tic.
2. `run_pushers` – doors (with teams, and the area portals they target: open on the way up, closed at
   the bottom), rotating doors, plats, buttons, trains and path corners,
   rotating fans, timers, falling `func_object`s; a blocked mover does what g_func.c's `*_blocked` did
   (`mover_blocked`: anything not a monster or the player is blown away; trains hurt every half second): `push_move` is `SV_Push` with the pushed set in the `pushed` GTT, the
   crush and the blocked callbacks; an idle pusher costs nothing.
3. `run_physics` – the thinks that are due (dispatched by name in `run_think`), then
   `SV_Physics_Step`/`Toss` for everything that falls, flies or bounces, then monsters touching
   `trigger_hurt` and `trigger_monsterjump` on maps that have any.

The rest of g_*.c lives here too: `spawn_map_ents(skill, spawnpoint)` is `SpawnEntities` with the
skill spawnflag filter (256/512/1024 keep an entity out of easy/medium/hard, nightmare (3) reading hard's bit;
all three mark a deathmatch-only entity; 4096, not-in-coop, is ignored in single player) and Quake's spawn-point selection (`info_player_start` with the
matching or absent targetname); triggers (once, multiple, relay, always, counter, key, push,
hurt); `use_targets` is the big dispatcher for targets (speaker, explosion, splash, secret, goal,
help, laser, lightramp, changelevel, and the unit's cross-level flags on
`game.serverflags`: `target_crosslevel_trigger` sets them, `target_crosslevel_target` fires when they
are set); items from stimpacks to the power
shield, ammo, keys, timed powerups (g_items.c: `item_pickup` is the pickup functions, `item_touch` is
`Touch_Item`; the power cubes are `SpawnItem`'s, each with a spawnflag bit of its own that `Pickup_Key`
sets in the client's `cube_mask` and counts in `power_cubes`, and `trigger_fire` spends one at a time as
`trigger_key_touch` did); the inventory by itemlist index (`inv_count` reads a count from wherever the game keeps it:
weapon bits, ammo, armour, key bits and the cube count, the `inv_*` columns for powerups and power armour; `inv_select` and
`inv_validate` move `inv_sel`; `use_item` is `Cmd_Use_f` with the use functions; `inv_impulse` takes
impulses 13–21 and 23: invuse, invnext, invprev, the item keys and invdrop (`Cmd_InvDrop_f`: the selected item
through `drop_cmd`); `weaplast_cmd` is `Cmd_WeapLast_f`, impulse 24, over `player.lastweapon`, which every
weapon change sets as `ChangeWeapon` set `pers.lastweapon`; `inventory_list` is the inventory screen's rows);
the ten weapons (p_weapon.c, g_weapon.c:
bullets with the 8192-unit spread, rail, blaster bolts, grenades with the held-grenade timing,
rockets, hyperblaster, BFG with its think); `t_damage`, `t_radius_damage` (to `findradius`'s radius, with `can_damage`'s five lines of sight), armour
(`CheckArmor`, with energy damage less well stopped, power armour), knockback, gibs (g_combat.c,
g_misc.c); the BFG ball's lasers (`bfg_think`), its strike and its final blast a frame later
(`bfg_explode`). Sounds and temp entities
are rows: `snd`, `snd_at` and `fx` insert into `sound_events` / `fx_events`.

Monsters are g_ai.c's state machine over the `monster_types` table (`src/gamedata.js`: model,
health, bounds, speeds, animations, missile frames, sounds). `monster_think` runs at 10 Hz in
sight of the player: `find_target` (PVS, range, in-front, then a visibility trace), `move_to_goal`
/ `new_chase_dir` / `step_direction` for walking and chasing, `check_attack`, `monster_melee`,
`monster_missile`, pain and death with corpses and gibs. Out of the player's PVS a standing
monster thinks at 3 Hz and a patrol strides four times as far at 2.5 Hz, with
`SV_CloseEnough`'s stride-sized path-corner check. Idle and search sounds follow `ai_stand`'s and
`ai_walk`'s 15–30 second timer (`ents.idle_time`). A `combattarget` makes `found_target` send the
monster to that `point_combat` first (`aiflags` 2, `AI_COMBAT_POINT`), and `point_combat_touch`
moves it on, fires the point's pathtarget, or holds it there (`aiflags` 1, `AI_STAND_GROUND`). A
player's bolt, rocket or BFG ball is traced along its flight (`check_dodge`) and the soldiers,
infantry, gunners, iron maidens and medics it would hit duck a quarter of the time (`monster_dodge`, `aiflags` 4); on medium
and hard a soldier often crouches and fires instead (state `attack3`, the `attak3` frames, timed by
`pausetime` as `monsterinfo.pausetime` timed them, `aiflags` 8 holding the SS's burst). `check_attack`
says whether the enemy is in sight (1 attack, 0 seen, 2 not) and notes the sighting (`ls_x/y/z`,
`trail_time`, `search_time`); out of sight, `ai_pursue` steers by `aiflags` 16/32/64 to the last sighting
(detouring by a spot to one side, `aiflags` 128 and `sg_x/y/z`, when the box cannot go straight) and then
the `player_trail` markers that `player_trail_check` drops at 10 Hz for each client (a client's trail is its own, `client` keyed with `seq`, and a monster picks its enemy's) (`move_to_goal` and
`new_chase_dir` take a spot as well as an entity for that). The demo's monsters: soldier (light, shotgun,
machinegun), infantry, gunner, berserker, flyer, parasite, tank. The full game's, as logic: gladiator, iron
maiden (chick), brain, medic, mutant, icarus (hover), technician (floater), barracuda shark (flipper), the
supertank, the hornet (boss2), Jorg and Makron (boss3), the insane marines, the actor (`misc_actor`, who walks his `target_actor` path once used: `actor_use`, `target_actor_touch`). Each is a row like the others
with a frame table of its own (`anims`: the runs of m_*.h, in the model's order), which the loader turns
into a model row without a mesh and its `anims` rows when the pak lacks the MD2 (the demo pak does), so the
logic animates, fires and dies on the right frames and the painter, having no mesh, skips it (but the player
model's row, a client's or a body's, which the soldier stands in for: `src/standin.js` maps `m_player.h`'s runs
onto his, and the actor's own runs onto his for the actor, which the session tells apart by `mtype`, asked once per
entity: `noteStandIns`); a registered pak's MD2 takes over. Their attacks are kinds of `monster_missile`: 1- and 2-damage bolts (hover, floater,
medic), Makron's hyperblaster, the bosses' 6-damage machine guns (`chaingun`), the gladiator's and Makron's
railgun, Jorg's and Makron's BFG; a second ranged attack (`alt_anim`, `alt_frames`, `alt_kind`,
`alt_chance`: the supertank's rockets beside its machine gun, the hornet's, Jorg's BFG) is chosen by its
chance when a missile is due and fires its own kind on its own frames, and Makron picks the BFG, the railgun
or the hyperblaster a third each (`Makron_CheckAttack`). Jorg's death spawns Makron where it fell, unseen for
four seconds (`makron_toss`, as `MakronToss`). The mutant's "missile" is its leap (`mutant_check_jump` in
`check_attack`: past 100 units, one think in ten; `mutant_leap` on the jump frames: 425 forward and 160 up
off the ground with its cry, `aiflags` 4096 while in the air, the landing check holding the frame until it
is down or three seconds pass, the thud; `impact` hurts what a leaping mutant lands on at more than 400 by
40 + 10 × random(), as `mutant_jump_touch` did). The floater's melee is its zap (`floater_zap` in
`monster_melee`: a splash of 32 sparks from its muzzle toward the enemy, 5 + rand() % 6 of energy damage
pulling by 10). The medic raises the dead: `medic_find_dead` (the dead monster within 1024 it can see with
the most health, `medic_FindDeadMonster`) from its stand, walk and run thinks, `medic_take` makes the corpse
its enemy and its own (`aiflags` 8192, `AI_MEDIC`; the think keeps a dead enemy for it), `check_attack`
attacks at once, and `medic_cable` on the `attack2` frames launches the hook, draws the cable (kind 16, the
parasite's beam) to the body while it is within 256, not more than 45° up or down and in a clear line, hits
and heals with their sounds, and at the eighteenth frame `monster_revive` makes the corpse the monster its
spawn made (health, box, solid, counted among the level's monsters again, after the player as `FoundTarget`
sent it); raised, the medic goes back to the fight. The insane marines come in three forms, a type each on the
one model (`insane`, `insane_crawl`, `insane_cross`: `misc_insane`'s spawnflags pick one in `spawn_map_ents`), the
crucified flying in a box 8 deep that never moves and stays on its cross dead; the commander's body is a decoration
on a model row of 24 frames (`DECORATIONS`) that sits up when used.

## 5. Visibility and the frame (`sql/render.sql`)

The renderer is a query because the data it needs is already relational: faces with planes and
spheres, leaves with clusters, clusters with PVS bits.

`view_setup` computes the eye (origin + view offset − step smoothing), the view axes from yaw,
pitch and the death roll, the projection scale, and the eye's leaf (cached on `viewcfg` while the
eye stands still) with its cluster and PVS.

`mark_faces(pvs, cluster, leaf)` is `R_MarkLeaves`, run when the eye's cluster or area changes or a
portal opens or closes: every face of every leaf whose cluster is in the PVS, in an area connected
to the eye's through open portals (`area_flood`), goes into `vis_faces` (`DISTINCT`, Quake's `visframe`),
with its plane and bounding sphere copied in so the frame is a scan of that table alone. A face
whose plane has the cluster's whole bounding box behind it is left out: no eye in the cluster
can ever face it. The PVS's leaves are found by decoding its set bits and looking each visible
cluster up through `leaves_cluster` into a temporary `vis_leaves`; a scan of every leaf testing its
bit in the hex string cost three times as much (~5 µs a leaf). Their faces come in by primary key
from a `DISTINCT` over `leaffaces`, which beat scanning every face with an `IN`. A new cluster
costs ~17 ms (it was ~43). The marking itself is `build_vis_set(pvs, cluster, area, slot, used)`;
`mark_faces` runs it for the view and switches to the slot. The last sixteen marked sets are kept,
each in its own slot of `vis_faces` (primary key `slot, face`; `vis_sets` says which cluster and
area a slot holds and when it was last used), so walking back into a recent cluster is a switch of
`viewcfg.vis_slot` (~0.3 ms); the frame reads `WHERE v.slot = :vslot`, which costs nothing
measurable. A new map or a load (`viewcfg.vis_cluster` reset) drops all the sets. A set is found by
its cluster, its area and the areas its flood joined when it was marked (`area_sig`), so a portal
opening or closing (`flood_areas`) drops none: when the eye's own set was marked for other connections
the view leaves its slot (`viewcfg.vis_slot` NULL), and `mark_faces` finds the set of the new state if
one is kept or marks it. Every closing and opening after a door's first switches (3–7 ms, the world
list), where each used to mark (14–39 ms); the first is marked ahead too (`premark_ahead`, below).

`premark_ahead()` marks before the eye arrives: the page calls it after each frame whose tic, query
and raster left spare time (but not again while the player stands as it stood when a call last found
nothing, save once a second: `session.premark`), and it probes four points (half a second and a second along the
player's velocity, 128 and 256 units along the view) and builds a set for the first whose cluster
and area have none, in a free slot or the one used longest ago that is not the view's (~0.3 ms
when there is nothing to do, a mark's cost when there is). With no cluster ahead to mark, it takes the
eye's area's first shut portal whose opening no kept set of the view's cluster and area covers (none whose
areas reach the portal's other side), opens it in `portal_state`, floods, marks the view's cluster into a
slot, shuts it, floods again and puts the view's slot and world list back: the game's state is as it was,
and the door's first opening is a switch (2.7–4.5 ms on the demo maps, against 16–22). On a 400-tic walk through demo1's first
rooms, 18 clusters crossed, frames over 8 ms went from 19–22 to 9–10 with sixteen slots (with
eight they thrashed: 29 marks for 18 crossings, 15 hitches left). What stays are the corners where
two or three small clusters are crossed within a few tics.

`premark_view` marks the first client's view as the next frame would (`view_setup`, `mark_faces`), at the end of
`init_map` and after a save or a level come back to is read in, all behind the loading plaque, so a map's first frame
switches to a set already built (19–27 ms on the demo maps before, 7–11 after, the rest the world list every moved
view builds).

`frame_all(mode, last_sound, last_fx, want_speakers, client = 1, with_boxes = 0)` returns the frame of the client's view
(`view_setup(client)`: its eye; its own model left out, the other client's in) as kind-tagged rows
(`kind`, `i1..i5`, `d1..d8`, `s`, `lst`):

| kind | rows | contents |
|---|---|---|
| 1 | one per model | `i2` entity (0 = world), `d1..3` origin, `lst` the visible face ids as a `,`-separated list |
| 8 | one per vertex (mode 1 only) | the SQL-projected vertices: face, seq, entity, view-space f/r/u, screen x/y, texel s/t |
| 2 | one per alias model or sprite in view | id, model, frame, skin, effects, origin, angles, alpha, renderfx, kind |
| 3 | one | light styles that animate or that the map has switched, as `style:letter` pairs |
| 4 | one per new sound | id, entity, channel, volume, attenuation, position, name |
| 5 | one per new effect | id, kind, count, from, to |
| 6 | one per posed brush model | id, frame, angles |
| 7 | one (when asked) | the looped speakers that are on |
| 9 | one per looped entity sound | entity, position, name (`s.sound`: missiles, moving movers, the player's hum) |
| 10 | one per box entity about the client (when `with_boxes` = 1) | entity, contents, absolute mins and maxs: what a guest's prediction clips against |

The world's faces are the scan of `vis_faces` with the back-face test and the frustum tests as
expressions, `LIST()`ed into one row. The frustum is four world-space planes (`kx·f ∓ r`,
`ky·f ∓ u`), each a one-sided sphere test that fails at the first plane a face is outside; the
eye's part of every dot product is a constant of the frame. The whole list is kept on `viewcfg`
with the view it was made for and reused while the eye holds still.

Brush models (doors, plats, the fan) are the second pass: for each one in the PVS (decided once
per view cluster and kept on the row), the model is tested against the frustum as a whole, then
its faces at its origin (rotated models skip the per-face tests: the painter clips them), as one
list per model; a model's list is kept on its row with the view stamp and pose it was made for.
Brush models take no area test: a door straddles two areas and was sent to a client in either
(`SV_LinkEdict`'s `areanum2`), and the demo maps' one portal each has its door in it.

Alias models and sprites are one cursor whose `WHERE` holds the frustum tests, the PVS test
(an expression on the eye's leaf row, joined in, over the entity's three cluster columns) and the
area test (the entity's area in the eye's flood), so only the entities drawn reach PSQL.

`frame_faces_fast` and `frame_ents` are thin wrappers over `frame_all` for the scripts and the SQL
console. `frame_faces` is the other renderer mode, selectable on the page: it projects every vertex
in SQL (one cursor over the selected faces' vertices with the rotation, the view transform and the
projection in the select list) and the painter only scan-converts; both modes paint identical
pixels (`node scripts/screenshot.mjs demo1 --compare`), which is the renderer's regression test.
Both select the same faces with the same tests, a brush model's whole-model sphere included
(`R_DrawBrushModel`'s `R_CullBox`; for a rotated one, a sphere about its origin wide enough for any
angle, and no per-face test after it): `frame_faces` once lacked that test and sent all 24 of the fan's
faces from anywhere in its PVS, which no pixel showed. `test:session` compares the two selections,
the world's and the brush models', at the start and by the fan.

## 6. The painter (`src/renderer.js`)

ref_soft in JavaScript: an 8-bit framebuffer of palette indices and a float z-buffer, converted to
RGBA through the palette on `present` (with the damage/powerup/water tint as a palette blend).

- **Surfaces.** `surface()` returns the face's texture tiled under its lightmap through
  `colormap.pcx` (64 shades × 256 colours), built by `buildSurface` the way `R_DrawSurfaceBlock8`
  did: one row of light values interpolated per texel row, stepped along it; the texture column
  wrap is tabled. Surfaces are cached by face, texture (animation frame) and the face's light
  style values and the mip level; the cache clears at 2000 entries and when the brightness setting
  changes. The level is chosen per polygon in `drawSurfacePoly` (`mipLevel`, `D_MipLevelForScale`:
  the nearest vertex's 1/z × `view.scale` × the texinfo's `mipadjust`); a surface at level k is
  `extents >> k` from `tex.mips[k]`, and its `ms` (1/2^k) scales the texels in `fillPolygon`.
- **Texture animation.** A texture's `.wal` names the next picture of its animation (`animname`);
  `animChain` follows them round once, and `surface()` takes the picture at the frame modulo the
  chain's length (`R_TextureAnimation`). The world's frame is the time at 2 Hz; a brush model's is its
  entity's frame, which the server sets and the client cycles by the effects (`entityFrame`,
  `CL_AddPacketEntities`): EF_ANIM01 0/1 and EF_ANIM23 2/3 at 2 Hz (a button at rest and pressed),
  EF_ANIM_ALL every frame at 2 Hz and EF_ANIM_ALLFAST at 10 Hz (the ANIMATED spawnflags). The
  frame query sends a brush model's frame and effects (kind 6) when either asks for something.
- **The underwater view.** At more than 320×240, `beginUnderwater()` draws the frame into a 320×240 warp
  buffer, as `R_RenderFrame` pointed `d_viewbuffer` at `r_warpbuffer`; `warpScreen(time)` is `D_WarpScreen`: the frame (or that buffer, read up to the screen) copied aside and read back
  through the turbulence table (row offsets by column, column offsets by row); `drawFrame` calls it
  after the view weapon when `WATERLEVEL` is 3, before the status bar.
- **Model lighting.** `drawAlias(…, light, { dlight, minlight, glow })` is `R_AliasSetupLighting`: the
  lightmap light (scaled by the brightness) plus the dynamic part, `RF_MINLIGHT` and `RF_GLOW` applied,
  ambient and shade clamped as ref_soft clamped them, the shade by the normal's x.
- **Dynamic lights.** `renderer.dlights` is the frame's lights (`Effects.lights` in `src/effects.js`: muzzle
  flashes from fx 15, projectiles by their effects bits, explosions fading; the frame sends a projectile
  in the PVS whether it is in the frustum or not, so one flying past lights what is in view). `faceDlights` is
  `R_MarkLights` face by face (the plane distance, the reach across the face); a face it returns lights
  for is built by `buildSurface` with `R_AddDynamicLights`'s term added to the samples and is not
  cached. `dlightAt` is `R_LightPoint`'s dynamic part for models and the view weapon.
  `scripts/painter-test.mjs` checks it headless; `scripts/screenshot.mjs --flash` paints frames lit by a
  muzzle flash.
- **Polygons.** `drawFaceList` takes the frame's face rows, transforms the BSP vertices it holds
  (with the brush model's origin and rotation matrix), clips at the near plane in view space and
  scan-converts with `fillPolygon`: 1/z, s/z, t/z affine in screen space, the texel coordinates
  divided out every 16 pixels (`D_DrawSpans16`), the depth test on every pixel. Warping surfaces
  ripple with a sine table and flow; translucent surfaces are drawn last and blended through the
  alpha map; the sky is the `env/` cube map sampled by each pixel's ray, stepped along the span, the
  view's axes first turned back by the map's sky rotation (`skyTurn`, `renderer.skyRotate`/`skyAxis`).
- **Alias models.** `drawAlias` (given `oldFrame` and `backlerp`, each vertex first moved from the old frame's place toward the new one's by the blend, as ref_soft lerped them) transforms, lights (ambient plus Gouraud from the vertex normals)
  and projects each vertex once, then draws the triangles back-face culled, clipping only those
  that cross the near plane; `triangle` is an affine-textured Gouraud triangle with z-test, used
  by sprites too. The view weapon is drawn after clearing the z-buffer, with a closer near plane.
- **Particles and beams** are cl_fx.c's: explosions, blood, blaster sparks, the rail spiral,
  teleport fog, laser beams as particle lines.
- **Explosions** are `CL_AddExplosions`' list in `src/effects.js` (an `Effects`, cl_tent.c's temporary
  entities, which also keeps the beams, the parasite's tongue and the muzzle flashes): the `r_explode` and
  `explode` models and the `s_bfg2` sprite, stepped at 10 frames a second, skins and translucency by frame and
  alpha, drawn fullbright (`drawAlias`'s `fullbright`, `alpha` 1 for 33% and 2 for 66%), and a gunshot's smoke
  and flash (`CL_SmokeAndFlash`: the smoke model translucent over four frames and lit where it hangs, the flash
  model fullbright for a tic, no light); their lights come from the same list in `Effects.lights`. `add` takes
  the frame's effect rows, `lights` gives the frame's dynamic lights and drops what has played out, `draw`
  paints after the entities; the chances come from a `random` a test can give.
- **The effect kinds** (`fx_events.kind`, from the game's `fx(kind, x, y, z, x2, y2, z2, n)` and the demo's
  `TE_` types through `src/demo.js`): 1 gunshot and 11 shotgun pellet (`TE_GUNSHOT`, `TE_SHOTGUN`, the
  direction in x2..z2), 2 a rocket's or any `TE_EXPLOSION1` and 9 a grenade's (`TE_GRENADE_EXPLOSION`; under
  water the game sends the same with `weapons/xpld_wat.wav`, and a grenade in the air sends 2, as
  `Grenade_Explode` chose), 3 blood (n the damage), 4 the rail trail, 5 the teleport fog, 6 the blaster's hit,
  7 a splash (n packs count × 16 + colour: `TE_SPLASH`, and the power screen's and shield's sparks), 8 the
  BFG's blast on a thing it reached (`TE_BFG_EXPLOSION`: the `s_bfg2` sprite alone), 10 sparks (n packs
  count × 256 + colour: `TE_SPARKS`, `TE_LASER_SPARKS` at a BFG laser's end, the demo's screen and shield
  sparks), 12 a BFG laser (`TE_BFG_LASER`, 0.1 s), 13 a `target_laser`'s beam (n its colour bits), 14 a bubble
  trail, 15 a muzzle flash's light (n its radius), 16 a parasite's tongue or a medic's cable (n the monster;
  `TE_PARASITE_ATTACK` and `TE_MEDIC_CABLE_ATTACK` are the same segment beam), 17 an item's
  respawn particles, 18 the BFG's strike (`TE_BFG_BIGEXPLOSION`: particles alone; the ball itself becomes the
  `s_bfg3` sprite for five thinks). The floater's zap is a splash of 32 sparks (7). Not sent by the demo's
  game: `TE_BOSSTPORT`, the mission packs' kinds.
- **2D** (`src/hud.js`): `single_statusbar` from `pics/` (health, ammo, armour flashing with power
  armour, the selected item; the pickup's icon and name, the powerup timer, the help icon), the
  crosshair, centre prints, the help computer and the inventory screen (`CL_DrawInventory`), with
  `ITEMS`, `ITEM_KEYS` and `TIMER_ICONS` from `src/gamedata.js`.

`scripts/raster-bench.mjs` times the painter per stage; `--cold` rebuilds every surface each frame.

## 7. Sound (`src/audio.js`)

`sound_events` rows are played with the Web Audio API, attenuated and panned by Quake 2's rules
(full volume within 80 units, then `attenuation × 0.001` per unit). The map's looped
`target_speaker`s sound from their origins and follow their on/off state from the frame's kind 7 row;
as in 3.14, where a looped speaker is its `s.sound`, they are mixed with the entities' loops below.
The entities' looped sounds (Quake 2's `s.sound`) are worked out each frame from the rows as they
stand, not kept in a column: a bolt's `misc/lasfly.wav`, a rocket's `rockfly`, the BFG ball's
`bfg__l1a` while they fly; a door's, plat's or train's middle sound (`noise2`) while it moves
(`mv_done` set), from a team's master only; and `G_SetClientSound` for the player (lava or slime
fry, the railgun's or BFG's hum, the hyperblaster's or chaingun's firing loop, `player.weapon_sound`).
The page mixes them as `S_AddLoopSounds` did: one looped channel per sound name, every entity with that
sound adding its spatialised left and right at full volume and `ATTN_STATIC`, each side clamped.
The loops fall silent while the game is paused or in a menu (a game shared with guests runs on under both).
Music was CD audio: `public/music/trackNN.ogg|mp3`, or a folder picked on the page, plays each map's
`worldspawn` track; without them a synthesised drone fills in. A picked folder's track is kept as it plays
(`setMusicStore`: the page's file store, under `music/trackNN` with the file's name and bytes) and plays from
there at the next start when no folder is picked: the picked file first, then the kept one, then the site's.

## 8. The page (`src/main.js`, `src/session.js`, `public/`)

What the server did in single player is `src/session.js`, a `Session` with no DOM: a map started
(`startMap`, which returns the sky, the CD track and the looped speakers for the page to set up) or a
level of the unit come back to as it was left (`coop: true` puts a second client in), a tic run (`tic`, the
usercmd in, a coop game's second as a second argument; `last` is the first client's row, `clients` every
client's), the frame read in one
round trip and decoded (`frame`, `decodeFrame`: the faces, the entities, the light styles, the sounds and
effects not yet played, the brush models' frames and angles, the looped speakers every tenth frame; `client`
picks whose view; its arguments bound as parameters, so the text is the same every frame and the engine's
statement cache keeps it compiled, where the growing sound and effect ids written into the text made a new
statement on a third of a fight's frames, ~0.3 ms in Node and 0.4–0.6 in the browser), a
level left (`leave`, which keeps the clients' health and flags for the next level as `SaveClientData` did, then
keeps the level or, at a unit's end, forgets the unit), and the slots written, read,
listed and loaded against a storage object. `src/main.js` holds one and does what only a page can: the
canvas, the sound, the status line, the keys and the menus' host. `scripts/session-test.mjs` drives a
`Session` headless through the same calls.

A coop game (the Players select, or the game menu's players spin, for the next new game; a save remembers)
is two to four clients on one page (`init_map`'s `nclients`, the second on at the map's `info_player_coop`
in order; `settings.players`, `Session.players`): the keys, the mouse and the touches are the first player's
command, a gamepad each the others' in the order the browser lists them (`Input.read(…, { pad: false })` and
`Input.readPad(tics, settings, index)`), all sent with the tic (`Session.tic(cmd, …cmds)`, a usercmd row per
client); the frame is asked for once per client (`frame({ client })`), the sounds and effects with the first
(the first player is the listener), and the painter draws each view into a screen split along the middle for
two, or in quarters for three or four (`Renderer.setSize(w, h, views)`, `present(…, view)`; the SQL's
`viewcfg` is the one view's size, the fov being horizontal; 640×480 gives four views of 320×240, and in a
narrower one the status bar's parts flow into rows from the bottom up, `Hud.layout`, so none leaves the view,
and a centre print's long line wraps at its spaces; the help computer, the inventory and the score board
lay themselves out to it too, their panel scaled to the view behind, `Renderer.drawPicScaled`, and the text to its
columns: the help's messages wrapped and its counts a line each, the inventory's lines as many as the height
holds and cut to the width, the score board one column of two lines a client). The menus and the pause take the whole screen again. The
help computer and the inventory screen are per view: F1 and Tab are the first player's, a pad's Back and Y
its player's (`Input.padScreens`, `padScreens`), its d-pad the inventory's keys (`padImpulse`: invnext,
invprev, invuse), its Start the menu; the particles are run once a frame and drawn in every view.

A deathmatch (the Players select's third choice, or the players spin; `init_map(…, 0, 1)`, which sets
`game.deathmatch` and clears coop, as the cvars did) is two clients against each other. The spawn keeps
out `NOT_DEATHMATCH` entities instead of the skill's and every monster, and `dmflags` leaves out the
health, the armour, the powerups or the ammo as g_local.h's bits say; each client starts afresh
(`init_client_persistant`) at a deathmatch spot (`dm_spawn_point`: `SelectRandomDeathmatchSpawnPoint`'s
one at random of all but the two nearest a living client, or `SelectFarthestDeathmatchSpawnPoint`'s with
`DF_SPAWN_FARTHEST`; `select_spawn_point` picks that or the coop spot), and `respawn` brings a dead one back
the same way, its weapon tossed where it died (`toss_client_weapon`, and with `DF_QUAD_DROP` a quad with more
than a second left beside it, to go when it would have run out; `drop_item` is `Drop_Item`). A map's item taken is hidden
(`set_respawn`: no model, not solid, a think) and `item_respawn` brings it back after `respawn_delay`'s
seconds with the sound and the particles (fx 17), the mega health through `mega_think`; `item_pickup`
has the deathmatch rules (weapons stay, a new one raised only over the blaster, instant items, no powerup
limit) and `player_fire` spends no ammo with `DF_INFINITE_AMMO`; `god`, `notarget`, `noclip` and `give` are
refused in a deathmatch unless `game.cheats` is on (`cheats 1` at the console, a deathmatch cvar like
`dmflags`), as `CheatsOk` refused them. The frags are `client_obituary`'s on
`player.score`, in the tic's row (`score`, with `deathmatch`) for the status bar's top right and the score
board (`Hud.drawScores`, F1 in place of the help computer and at the intermission); `changelevel` kills the
client at an exit unless `DF_ALLOW_EXIT`, `check_dm_rules` (each tic, exiting at once outside a deathmatch)
ends the level at the frag or time limit through `end_dm_level` and the intermission. The cvars `dmflags`,
`fraglimit` and `timelimit` are console commands the session gives each map load (`Session.cvars`) and
the page keeps in its settings.

A game over the network (`src/net.js`) is a coop game, or a deathmatch when the host's Players select says so
(`startMap`'s modes: the select's deathmatch, coop otherwise, the clients as many as the guests drive), whose
other clients, one to three, are on other pages.
The host's page is the server, as sv_main.c was: its `Session` runs the game with a client per guest and
itself, and each tic a guest's client's usercmd is what its `HostLink.takeCommand` merges from the commands
the guest sent since the last tic (the turns summed, a button pressed in any held, the latest movement and run,
the last impulse; none, the guest stands, as a client whose packets did not come stood; a guest sends one every
animation frame, so only a paused, hidden or menu-bound page is silent). Each guest has a channel, a `Peer` and
a `HostLink` of its own (`net.guests` in `src/main.js`, each with its client number, the lowest of 2 to 4 no
guest holds: a guest that left leaves its client standing for the next); the first guest's connect starts a
new game, a later one joins the game running (`Session.addClient`: ClientConnect and ClientBegin, the row
with fresh pers and the entity at the level's coop spot, or a deathmatch spot, by `client_begin`; the game has that many clients
from then on, the next level too), and is sent the map as it is; a save the host loads keeps the guests'
clients whatever it had (`Session.ensureClients`: the game coop again for a save played alone, a client the
save lacks put in by `addClient`), each guest sent the map as it is. Host, while hosting, makes an offer for the
next player (one offer out at a time); `kick <n>` at the host's console drops a guest (a `kick` message
first, so its page says why). After the tic the host asks the frame once for itself and once per
guest in the fast mode and sends each its frame (`sendFrame`: the faces as `[face, entity, origin]`,
the entities, the loops, the styles, the brush models' frames and angles, the guest's own `Q2_TIC` row, the
tic's sounds and effects, which came with the host's own frame query, and the inventory rows when the
guest's screen is up, and the score board's rows with each client's ping), dropping it when the channel has
more than 256 KB queued; once a second a `ping` carrying the host's clock goes too, which the guest's link
answers with a `pong` at once, the round trip read back against the clock (`HostLink.ping`: the score
board's "Ping:", `players`' listing, the joined page's stats line). The guest's page
(`GuestLink`) sends its userinfo (the player setup's name and hand, its gender and message level, whether it only watches, its fov, its rate and its skin, an `info` message) at the connect, then
`Input.read`'s command each of its own tics, and paints the newest frame it holds
exactly as the page paints its own (`drawFrame`), the sounds at its own ear, the effects and particles run
there; it loads the pak as every page does and, at each map message (sent from `mapLoaded`: the name, the
sky and its rotation, the CD track, the looped speakers, the host's view size; the fov is the guest's own,
`player.fov` from its userinfo, which `view_setup` makes its frame at, as the fov userinfo did), the map's
geometry for the painter alone (`loadMapModels`, the BSP and its brush
models into `res` with no database), so it runs no game logic and its own Firebird stands idle. A picture
at a unit's end is sent too. The wire is JSON in chunks of 16,000 characters over one ordered data channel
(`Link`), a frame of demo1 being 10–30 KB; the two sides know nothing of WebRTC and the network test runs
them over `Loopback.pair()` in one process. `Peer` holds the `RTCPeerConnection`: the host makes an offer,
gathers its candidates (at most three seconds for the ICE servers: a STUN server always, and the server the
`rtc_ice` setting names after it, `parseIceServer` and `iceServers` in `src/net.js`, a TURN relay with its
user and password for the networks a STUN cannot cross, two symmetric NATs never meeting without one; one
machine or one network needs none) and shows the description as a text, or, with a relay set (`rtc_signal`:
`scripts/signal.mjs`, a small HTTP server of the player's own holding an offer and its answer under a
four-letter room code for ten minutes), publishes it there and shows the code, waiting for the answer by
itself (`SignalClient`: publish, offer, answer, waitAnswer polling every second, drop); the guest types the
code after Join and its answer goes back the same way. The host keeps its code for the session (`hostCode`:
Host again publishes under it, `POST /rooms/<code>`), so a guest's `reconnect` at the console finds the
new offer under the code it joined with; `connect <code or offer>` is Join with the text, `disconnect` the
Leave button (`CL_Connect_f`, `CL_Reconnect_f`, `CL_Disconnect_f`; `connectTo`, `disconnect` and
`lastConnect` in `src/main.js`); `pingservers` is `CL_PingServers_f` over the address book, a LAN's broadcast having no browser
counterpart: each entry, a relay and a code or a code at the page's relay (`parseAddress`), is asked of its relay
(`SignalClient.ping`), a line each in the scrollback with the room's state, a host waiting, joined already, no game or the relay
silent, and the round trip, the sum on the line); `public` and `heartbeat` are `Master_Heartbeat` and `SV_Heartbeat_f` at the relay:
with `public 1` a host's serverinfo (hostname, map, clients, maxclients, needpass, the mode) is listed under its code (`POST /servers/<code>`,
`SignalClient.announce`; the relay keeps the known keys alone and sweeps a listing past its time), sent again every 300 seconds and at
once by `heartbeat`, and taken off at `public 0` or Leave (`Master_Shutdown`, `withdraw`); `GET /servers` is the list, newest first;
`setmaster <url> …` (`SV_SetMaster_f`) names the relays the listing goes to, rtc_signal's when none are, each listing carrying the offers'
relay (`relay`) so a game listed at another can be joined; the join server menu lists the masters' public games under the address
book (`refreshPublic`, each pinged at its room's relay), one whose host waits joined by Enter. By text (`packSignal`: the description gzipped and
base64'd, some six hundred characters) the guest answers it the same way and the host accepts the answer;
either way `ready` resolves with the Link when the channel opens. The guest predicts its own move, as `CL_PredictMovement` did with the client's pmove:
`src/pmove.js` is the JS twin of `player_think`'s movement and of the traces in `sql/physics.sql` (`ClipMap`
holds the BSP's collision data with the loader's brush bounds; `trace` is `SV_Trace` over the world, the
brush models given and the box entities given; `pmove` the duck, the jump, friction, the acceleration on
the ground, in the air and in water, gravity, noclip, the step-slide move, the ground under the box, the
step smoothing and the bob), held to the SQL's numbers tic by tic by `test:predict`. Each command the guest
sends carries a sequence number and each frame the newest its tic took (`ack`); at a frame the guest runs
the row's state (the tic row carries the velocity, the ground flag, the step, the jump key, noclip and the
bob's pitch for it) through the commands past the ack, and each command it sends through the state at
once, the brush models where the frame's faces have them; the painter takes the predicted eye and angles
(`FrameLerp.at`'s `view`) with the frame's entities lerped as before. A correction that lands away from
the prediction fades over the next tenth of a second (`prediction_error`); a teleport snaps. `cl_predict 0`
at the console stops the prediction (`CL_PredictMovement`'s early return: the commands go, nothing runs
ahead, the host's frames are painted as they come), and `cl_showmiss 1` prints each miss as
`CL_CheckPredictionError` printed it ("prediction miss on <tic>: <the deltas summed in eighths>"), the
misses counted on the page's `prediction` debug object; neither archived, as Quake's were not. The box
entities about the guest (the monsters, the other clients, the barrels: within 384 of its eye, with the
contents `trace_move` gives them, its own missiles left out) come with its frame (`frame_all`'s kind 10,
asked for with `with_boxes`; `Session.frame`'s `boxes`), so the prediction clips against them as the host
does and a guest stops at a monster where the host stops it. When a guest leaves, the host's game goes on with its client standing (the next guest, or a
gamepad once the last is gone, moves it again); when the host leaves, the guest's page says so and starts a
game of its own on a key.

A demo of the pak (`src/demo.js`; the Demo select, or `demomap <name>` at the console) plays as the attract
loop played it; `timedemo <name>` plays it a frame of the recording a painted frame, no pacing, and reports the
frames and the seconds at its end as `CL_DemoCompleted` did. `parseDemo` reads the `.dm2` up front as `CL_ParseServerMessage` read the server's stream: a
block an int32 length and its messages, the server data, the configstrings (the models, sounds, images and
light styles by index), the spawn baselines, then a frame a block (`svc_frame`: the player state as
`CL_ParsePlayerstate` delta-read it from the frame it names, the packet entities as `CL_ParseDelta` read
each against its last state or baseline), with the sounds, temporary entities, muzzle flashes and prints
that came before it; a block not consumed to its last byte is an error, which is how the protocol (31, the
3.14 demo's) is known to be read right. `DemoPlayer.at(t)` gives the view (origin, view offset, angles with
the kick, the gun, the blend, the stats) and the entities lerped between the frame at `t` and the next
(`CL_AddPacketEntities`: an entity in both moves, one just come snaps), the brush models apart by name, the
looped sounds, the light styles from the configstrings, and the events of every frame reached since the
last call, once; `soundRows` makes the sounds the page's rows (a sound without a position plays where its
entity is; a brush model's, loop or one-shot, from the middle of its bounds, as `CL_GetEntitySoundOrigin` placed it, `DemoPlayer.soundOrigin` with the map's `brushBounds`) and a flash its weapon's sound and light. The page loads the demo's map as for a new game and
`Session.demoBegin` hides the game's own alias models and sprites (the recording brings its own); each
display frame `Session.demoFrame` moves the player's entity and row to the recording's view (the eye the
frustum and PVS take) and each brush model to where the demo has it (written only when it moved), and asks
`frame_all` as for the page's own game: the walls are the database's, everything else the recording's, and
no tic runs. `demoRow` makes the player state the page's `Q2_TIC` row (the stats as the status bar reads
them, the gun model, frame and angles the server sent, the blend), so `drawFrame` paints it unchanged. The
page opens on the attract loop as Quake 2 did (`attract`: the pak's first demo with the main menu over it;
a pak without demos starts a game), and comes back to it after a game's end or the menu's quit. A key, a
click or the pad while a demo plays brings the main menu up (`Key_Event` with `cl.attractloop`), the demo
playing on behind it (the loop runs the demo's frame and draws the menu over it); the save menu is not to
be had; the demo's end plays the pak's next (`nextDemo`, the loop's `nextserver`), the menu staying if it
was up; a new game from the menu, the Map select, the console or a load, or the Demo select put back to
none, ends the demo.

A game is recorded the other way round (`src/record.js`; `record <name>` and `stop` at the console, as
`CL_Record_f` and `CL_Stop_f`; a level change stops it; `serverrecord <name>` and `serverstop` as `SV_ServerRecord_f` and
`SV_ServerStop_f` write the same file with every alias model and sprite in the level in each frame, whatever the view sees,
`Session.levelEnts`, but the recording client's own, which is its view; a joined page runs no server and is told so). `DemoRecorder` writes the header `CL_Record_f` wrote
(`svc_serverdata` with protocol 34, the released Quake 2's; the configstrings: the level's name, the CD track,
the sky, `g_spawn.c`'s status bar layout, one client, `CS_MAPCHECKSUM` as `Com_BlockChecksum` of the .bsp (an
MD4, `qcommon/md4.c`), which the client checks against the map it loads, the map at `CS_MODELS + 1` and its
inline models after it as `SV_SpawnServer` numbered them, the items' names, the player's skin; then
"precache"), and from then on a block a server frame, a tenth of a second (the tic between folds its sounds and
effects into the next): the tic's sounds (`svc_sound` at their position, naming the entity), temporary entities
(`svc_temp_entity`: the port's kinds back to `TE_` types, a direction as the nearest normal of the table), prints
and centerprints, a configstring the first time a model, sound or image is used (as `SV_FindIndex` broadcast
one), a baseline the first time an entity shows, then `svc_frame` (numbered from 1: the client reads a delta from
frame 0 or less as none, and Quake 2's server never sent a frame 0) with the player state as a delta from the
last frame's, the first from a zeroed one as the server's was (`SV_WritePlayerstateToClient`: the view, the gun with the bob and the lag `SV_CalcGunOffset` gave
it, the blend, the stats `G_SetStats` set) and the entities as `MSG_WriteDeltaEntity` wrote them against the
last frame or the baseline, in number order, one gone `U_REMOVE`d, one unchanged left out (the client carries
it over). The entities are the frame's rows: the player is 1 (the first client's edict), the models and sprites
and the brush models (by their inline names, from the table's rows) take compact numbers as they first show,
a looped sound's carrier out of view is a model-less entity with the sound. A block stays under `MAX_MSGLEN`
(1400 bytes, the client's demo buffer): an entity that does not fit a frame stands as it was, or waits for the
next. A joined page records the frames the host sends it the same way, as the client recorded the server's
messages: the recorder is set up from the map message (the sky, the track, the level's name), each brush model
is named by its faces the first time they show (`modelOfFace`, kept for the prediction), and the guest's own
entity is in no frame (the view's client is left out of its frame), so the player is entity 1 from the row
alone; the recording ends with `stop`, a map change, the host leaving or the page leaving the game.
The file downloads as `<name>.dm2` and goes into the Demo select (`demomap <name>` too): the page plays
its own recordings as the pak's, and Quake 2 plays them with the same pak (a model, sound or image past the
protocol's 255 is dropped; an explosion's sound plays twice there, once as the game's sound and once as the
client's for the temporary entity). The recordings are kept across reloads (`src/demostore.js`: a `.dm2` by
name in IndexedDB, which takes the bytes as they are where localStorage's quota would not; a browser without
it keeps them for the page): the select lists the kept names at the start, after the pak's, and reads one's
bytes when it plays; a `.dm2` opened from the file input beside the select (one made here and downloaded, or
Quake 2's own) is parsed, kept under its name cleaned as `record` cleans one, and played; `demos` at the
console lists the pak's and the kept, `deldemo <name>` drops a kept one from the select and the store.
The same database keeps the player's files in a second object store (`FileStore`, `files`; both stores are
a `KeptStore` over the one database, version 2): the pak picked from the PAK control under `pak`, with its
name and bytes, a picked music folder's tracks under `music/trackNN` as they play, and the config picked
with the Config control's autoexec box ticked under `autoexec`, which `runAutoexec` runs through the console
once a start, after the attract loop is up, as Quake ran `autoexec.cfg` (`exec autoexec` runs it again,
`unautoexec` or the box unticked drops it).

Boot opens `memory://quake2` through the Worker, loads the pak (the pak kept from an earlier pick, else the
fetched demo), creates the schema and resources, and starts the map. A picked pak is kept as it is picked and
loaded at the next start in its place (`useKeptPak`; one that fails to load is forgotten and the demo's
downloads), and the "demo pak" button beside the control, shown while a picked pak is in use, forgets it and
loads the demo's now (`forgetPak`). Settings (map, skill, detail: 160×120, 320×240 or 640×480,
brightness, renderer mode, sound, music, the binds, the player setup, the ICE server) persist in `localStorage`. Input (`src/input.js`, an `Input`
the page attaches to the canvas and reads each tic as the usercmd, the page keeping the keys that
are its own): WASD/arrows, or whatever the keys menu bound (`settings.binds`), mouse look under pointer lock; on a touch screen the view's left half moves and its right half looks, a tap
fires, and on-screen buttons (shown where the browser reports touch points) fire and jump while
held, change weapon and open the menu; a gamepad (`src/gamepad.js`, the Gamepad API's standard
mapping, polled each frame) moves with the left stick, looks with the right at the keyboard's
turning speed scaled by the mouse sensitivity, fires with RT, jumps with A, crouches with B, changes
weapon with the bumpers, opens the menu with Start and drives it with the d-pad, A and B; `default.cfg`'s weapon keys (1–5 blaster to chaingun, 6 grenade launcher, 7 rocket
launcher, 8 hyperblaster, 9 railgun, 0 BFG10K, `G` hand grenades) sent as impulses that are the weapons
in item order (1 blaster … 6 hand grenades … 11 BFG10K), `/` or the wheel down for the next weapon with ammo
(12) and the wheel up for the previous (22, `weapprev`), `P` pauses; everything (99) is the console's `give all`. On touch screens the halves of the
screen move and look.

Leaving a level: `changelevel` keeps the `target_changelevel`'s map string as written in `game.next_map`.
A string with `*` (a unit's end) starts the intermission: `begin_intermission` moves the player to an
`info_player_intermission` with its angles and no view height, and `q2_tic` then holds the world still
until fire or jump after five seconds; any other string sets `exit_kind` at once. The page reads the
string the way `SV_Map` did (`src/levels.js`: `map$spawnpoint`, a leading `*`, `a+b` chains, `.pcx`
pictures shown in their own palette, `.cin` cinematics played from `video/` when the pak has them:
`src/cinematic.js` reads the file as `cl_cin.c` did, the Huffman tree per previous byte from the 256 rows of
counts, a frame a command with its palette, its compressed picture and its fourteenth of a second of raw
sound, and `playCinematic` draws the frames at fourteen a second with the game stopped, queues the sound
as raw samples and ends at the file's end or a key) and loads the next map behind the
loading plaque. `F1` toggles the help computer (`HelpComputer`): skill, level name, the two
`target_help` messages and the counts; it is also drawn at the intermission.

The console: the backquote opens a command line over the view. A line's commands part at `;` outside
quotes (`splitLine`, as `Cbuf_ExecuteText` parted them), `alias <name> <line>` names a line that runs by its
name (`Cmd_Alias_f`, sixteen deep at most, the aliases lasting the session as Quake's did), and `wait` holds
the rest of a line to the next frame (`Console.tick` from the page's frame). `map <string>` (`SV_Map_f`: a new game on the map, the
unit's levels forgotten; the string as `target_changelevel` writes one, `src/levels.js`: a `$` spawn point, a `.pcx` picture or a
`.cin` cinematic with `+` what follows, the page's `changeLevel` without the keep), `gamemap <string>` (`SV_GameMap_f`: the level
running kept aside with the unit's flags as an exit keeps it, `*` wiping the unit, then the string's way), `nextserver` (what follows
the picture or the cinematic playing, held as `SV_Map` set the cvar; shown and set at the console), `save` and `load` (alone the quick slot, F6's and F9's; with a name as `SV_Savegame_f` and
`SV_Loadgame_f` took one, `saveKey`: save0 to save15 the menus' slots, any other name, letters, digits and _, fifteen at most, a save
of its own beside them; "current" refused, a name not saved "No such savegame"), `fov`,
`seed` and `skill` are the page's (`skill 0`–`3`: the next map's skill, 3 the nightmare the menus stop short
of, latched as the cvar was: "skill will be changed for next game."), as are the settings as cvars (`name`,
`hand`, `sensitivity`, `cl_run`, `m_pitch`, `crosshair`, `s_volume`, `cd_volume`, the mouse look's `freelook`,
`lookspring`, `lookstrafe`, `m_forward` and `m_side` (`CL_MouseMove` in `Input.mouse`: the mouse's horizontal a turn,
or a sidestep with `+strafe` held or lookstrafe on under `+mlook`, `m_side` in `cl_sidespeed`'s 200 a tic; its
vertical a look with `+mlook` held or free look on, else a walk, `m_forward` in `cl_forwardspeed`'s 200; free look
is on by default here, as the mouse always looked, off in Quake; the options menu has the three boxes; `m_forward`
and `m_side` not archived, as Quake's were not), `cl_shownet` (`CL_ParseServerMessage`'s prints on a joined page: 1 each message's size, 2 its size and kind, "f" the host's
frames, on the scrollback as each comes, `GuestLink.onNet`), `cl_nodelta` (the frames asked for whole: the host otherwise sends
each as the delta from the newest frame the guest holds, `deltaFrame` and `deltaRow` in `src/net.js`, numbered frames, the ack in
the guest's commands, the last 32 kept at each end; a third of the bytes on a walk; not archived), `showpackets` (`Netchan_Transmit`'s and `Netchan_Process`'s prints at either
end of a shared game: each message sent or received with its size and kind, "send  1234 : f", `onPacket` on `HostLink` and `GuestLink`, the
host's lines naming the client), `showdrop` (`Netchan_Process`'s "Dropped %i packets at %i": at the host each frame dropped, the channel
behind, or held to the guest's rate, with its tic, `HostLink.onDrop`; at a joined page the frames missed before one, counted by the tics
between its tic and the last's past the tics it ran, `GuestLink.onDrop`; neither archived), `cl_showclamp` (`CL_ParseFrame`'s "high clamp" and "low clamp": the
wall ahead of the game past the two tics a frame runs, the rest dropped, and a host's frame past its time at a joined page; neither
archived), and `netgraph`, cl_scrn.c's
debug graph along the bottom of a joined page's view, a column a frame from the host, `src/netgraph.js`, not
archived, with `timegraph` (a frame's time as a column each painted frame, `cls.frametime` × 300 in colour 0, as `SCR_DebugGraph`
took it), `debuggraph` (the band drawn whatever it holds) and `graphheight`, `graphscale` and `graphshift` (the band's height, each
column's scale and lift, as `SCR_DrawDebugGraph` laid it out), the names as cl_scrn.c registered the cvars, without the `scr_`;
none archived: shown alone, set with a word through the page's `setSetting` so its controls, the menus and the
userinfo follow; `cvarlist`, the line summing the values and the scrollback a line each with `Cvar_List_f`'s flag column, "*" archived,
"U" the userinfo, "S" the serverinfo, "L" latched, `cvarFlags`, and the count; `set <cvar> <value> [u | s | a]` as config.cfg sets one,
`a` archiving the cvar for config.cfg from then on, `settings.cvarArchive`, `u` and `s` naming the userinfo and the serverinfo, whose
members are fixed here: on another cvar the value is set and the flag said to be left out), `writeconfig` (the binds and the cvars as `config.cfg`, downloaded, as
`Key_WriteBindings` and `Cvar_WriteVariables` wrote them) and `exec` (the Config control's picker; the file
runs line by line through `Console.execText`; `exec autoexec` the kept autoexec.cfg, `unautoexec` dropping
it), and `bind`, `unbind`, `unbindall` and
`bindlist` over the keys menu's binds (`bind k +attack`: the key by the name the menu shows, `keyCode` being
`Key_StringToKeynum`, the action by bindnames' command, `actionOfCommand`; `bind k` shows `"k" = "+attack"`
as `Key_Bind_f` did) and over the keys bound to command lines (`bind k god`, `bind t "say hello"`: any other
line goes into `settings.lines` by `bindLine`, the key leaving its action, and runs through `Console.submit`
when the key, a mouse button or a wheel notch goes down, `runBoundLine` in `src/main.js`, as `Key_Event` put a
key's binding into the command buffer; the `+` actions stay the held ones; `unbind`, `unbindall`, `bindlist`,
`writeconfig` and the keys menu's reset cover the lines, and a key the menu binds to an action loses its
line), `clear` (`Con_Clear_f`: the scrollback and the notify lines emptied, the page's `clearLog`) and
`condump <name>` (`Con_Dump_f`: the scrollback downloaded as `<name>.txt`, the lines typed and the answers in
it, `dumpLog`; the name as typed with a path's characters and a `.txt` taken off), `developer` (`Com_DPrintf`'s switch: with it the
page's warnings, `console.warn`'s, go to the console's lines and scrollback as well; not archived, as Quake's was not) and `logfile`
(`Com_Printf`'s write to `qconsole.log`: with `logfile 1` the scrollback's lines go to the file as they come, `Notify.onAdd`, kept in the
page's file store a second after a line and at the page's end, so a reload's run follows the last; `logfile 0` downloads the file and
drops it, `setLogfile`; Quake left it in the game directory), `log_stats` (`CL_Frame`'s: with `log_stats 1` a line a painted frame,
"entities,dlights,parts,frame time" after that header, goes to `stats.log` the same way, `keptLog` serving both; `log_stats 0`
downloads it), `echo` (`Cmd_Echo_f`: its words
printed as typed), `cmdlist` (`Cmd_List_f`: every command on a line of the scrollback, the page's `print`, and how
many), `version` (the page's version and build, which `scripts/build.mjs` stamps into the bundle, the engine
package's version and the engine line: Firebird's version, threads or not), `quit` (`Com_Quit`: the game ends for the attract loop,
as the quit menu's yes does; the page stays), `killserver` (`SV_KillServer_f`: a hosted game's guests dropped, then the same,
"Server was killed"), `vid_restart` (`VID_Restart_f`: the painter made anew from the settings, `makeRenderer`, the map's geometry given
again, its sky, its spin, the backtile and the view's rectangle put back) and `snd_restart` (`CL_Snd_Restart_f`: the mixer's context closed and made
anew, `Q2Audio.restart`, the decoded sounds forgotten and decoded again as they play, the music played again), `path` (`FS_Path_f`: the pak in use, its files
counted and where it came from, `pakInfo`; several paks picked together, pak1.pak and on over pak0.pak as `FS_AddGameDirectory` searched
them, `Pak.overlay`, a line each on the scrollback newest first; `game <name>`, `FS_SetGamedir`, puts the paks kept for that mod,
`game:<name>` in the file store, over them all, the PAK control picking the game's paks while one is set, `applyGame` loading them again; `link <from> <to>`, `FS_Link_f`, makes names
starting with `from` come from `to` and the rest, `Pak.link`, listed by `path`), `dir <wildcard>` (`FS_Dir_f`: the pak's files the wildcard names, `*.*` without one,
`*` and `?` within a directory as the file system's glob had them, `dirList`; on the scrollback by their names under "Directory
of"), `modellist`, `imagelist` and `soundlist` (`Mod_Modellist_f`, `R_ImageList_f`, `S_SoundList_f`: the models with their size in
the pak, the pictures, wall textures and skins with their kind and size, the sounds decoded with L on the ones looping, a line
each on the scrollback as those laid them out and the totals; the page's `modelList`, `imageList`, `soundList`), `cl_paused` (the pause's state as `CL_Frame` set the cvar: shown, never set), `cl_timedemo` (1 while a timedemo runs, as
`CL_Timedemo_f` set it: shown, never set, `isTimedemo`), `sv_showclamp` (`SV_Frame`'s clamps at a page running the game: "sv lowclamp"
with the milliseconds dropped when the game is behind the wall past its two tics, "sv highclamp" when a frame runs both its tics to
catch up; not archived), `pause` (`CL_Pause_f`: a single-player
game running pauses or goes on, `togglePause`; a shared game or none, "Pause command is only valid in single
player"), `score` (`Cmd_Score_f`: the score board toggled in a game of more than one client, coop, deathmatch or
shared, the inventory and the help put away; nothing in single player, `toggleScores`) and `putaway`
(`Cmd_PutAway_f`: the help computer, the inventory and the score board put away, `putAway`), `viewsize` (`SCR_CalcVrect`'s
cvar, 40 to 100, archived: the painter draws the 3D view in a rectangle that share of the view, the width a multiple of 8 and
the height of 2, centred, `Renderer.setViewSize`, with `pics/backtile.pcx` tiled around it as `Draw_TileClear` tiled it and
the status bar, the notify lines and the menus where they were; the projection's centre and scale are the rectangle's, every
span, triangle and particle clips to it, the SQL-projecting mode's points move with it, and the SQL's frustum, `viewcfg`, is
the rectangle's size), `sizeup` and `sizedown` (`SCR_SizeUp_f`, `SCR_SizeDown_f`: ten up or down; `=` and `-` by default,
default.cfg's, as lines beside END's centerview), ref_soft's switches, none archived as Quake's were not: `r_fullbright`
(`Renderer.fullbright`: every surface built at full light, `R_BuildLightMap`'s, no lightmap and no dynamic light, the
surface cache cleared with the switch; every model at light 255 as `RF_FULLBRIGHT` has it), `r_drawentities` (0: the
brush models' faces, the models, the sprites and the view weapon left out, `R_DrawEntitiesOnList` and `R_DrawViewModel`
skipped) and `r_drawworld` (0: the world's faces left out), `cl_add_entities`, `cl_add_particles`, `cl_add_lights` and `cl_add_blend`
(`V_RenderView`'s switches: 0 leaves the entities, with the brush models and the view weapon as `r_numentities` 0 did, the particles,
the dynamic lights or the palette blend out of a frame), `cl_testentities`, `cl_testlights`, `cl_testparticles` and `cl_testblend`
(`V_TestEntities`, `V_TestLights`, `V_TestParticles` and `V_TestBlend`: 32 models of the first model with a mesh, there being no
player model in the demo pak, and 32 lights of 200 units in four columns 64 apart from 128 on, 4096 particles a quarter unit on in
an 8 by 8 spread, and a blend of 1, 0.5, 0.25 at half, about the eye each frame; `drawFrame`'s `testEntities`, `testLights`,
`testParticles`; none of the eight archived), `r_lerpmodels` (0: no pose blended, `backlerp` 0),
`r_novis` (`viewcfg.novis`: `build_vis_set` marks every leaf, the PVS and the area portals ignored as `R_MarkLeaves` did
with it, the kept sets dropped with the switch; a guest paints the host's frames as they are) and `r_speeds` (the
frame's figures on the console's line once a second, "ms, wpoly, epoly" as `R_RenderFrame` printed them every frame), `r_lockpvs`
(ref_soft's: `viewcfg.lockpvs`, `mark_faces` keeps the cluster marked wherever the eye has gone, so the leaves stay as they were
locked while the view moves on; off, marked anew) and `r_dspeeds` (ref_soft's: the painter's times in detail on the line once a
second, the world's faces, the models and the sprites, the temporary entities and the particles, and the rest, as `R_RenderFrame`
printed its "ms"s under it),
`sw_drawflat` (`D_DrawflatSurfaces`: every face built in a flat colour of its own, no texture and no light, `Renderer.drawflat`, the
surface cache cleared with the switch), `sw_waterwarp` (0: the view under water drawn as above it, `D_WarpScreen` skipped) and
`sw_clearcolor` (the palette index the view is cleared to before a frame, `Renderer.clearColor`: 0 here, where Quake's was 2; none of
the three archived), `sw_mipcap` and `sw_mipscale` (`D_MipLevelForScale`'s `d_minmip` and `d_scalemip`: the least mip level, 0 to 3,
and the thresholds 1, 0.4 and 0.2 scaled, `mipLevel(scale, mipscale, mipcap)`; neither archived) and `sw_stipplealpha` (translucent
surfaces drawn stippled in place of the blend through the alpha map, `stippleKeep`: three pixels in four at 66% and one in four at
33%, as `R_DrawSpanlet66Stipple` and `R_DrawSpanlet33Stipple` kept them, the parity turned each frame; the models' blend stays, as
ref_soft's did; archived as Quake's was), `sw_aliasstats` (`R_PrintAliasStats`, once a second here: the polygon models drawn in the
frame and their triangles, `Renderer.aliasDrawn` and `aliasTris`, counted from `beginFrame`), `sw_reportsurfout` ("Short %d surfaces": the
surfaces built after the painter's cache overflowed and was cleared in the frame, `surfShort`, as `r_outofsurfaces` counted the ones past
`r_surfaces`; printed once a second when any) and `sw_maxsurfs` (the surface cache's size, `Renderer.maxSurfs`, 0 the painter's own 2000 as
Quake's 0 was its 768; none of the three archived; there is no edge table here, so `sw_reportedgeout` and `sw_maxedges` have no meaning),
`z_stats` (`Z_Stats_f`'s "%i bytes in %i blocks": what the page holds, a line each in the scrollback and the sum on the line, `memStats`: the
surfaces built with their pixels, the sounds decoded with their samples, the pak, and the page's heap in use where the browser tells it;
the engine's heap lives in its Worker, out of the page's reach), `cd_loopcount`, `cd_looptrack` and `cd_nocd` (`CDAudio_Update`'s loop: a map's track plays over again at its end
until it has played `cd_loopcount` times, 4, then `cd_looptrack`, 11, over and over, `Q2Audio.playMusic`'s `onended`; the drone stands
in for a track with no file as one endless track; `cd_nocd 1` plays no music, archived as Quake's was), `cd` (`CD_f`'s words over the
music: `cd play <n>` a track once and `cd loop <n>` over and over, whatever `cd_loopcount` says, `cd stop`, `cd pause` and `cd resume`
from where it was, `Q2Audio.pauseMusic` and `resumeMusic`, `cd off` and `cd on`, `setEnabled`, and `cd info` printing the tracks, what
plays or is paused and how, and the volume as it did, `musicInfo`), `s_khz` (`S_Init`'s rate: 11 or 22 asks the next `snd_restart`'s context for 11025 or 22050, 44 leaves the browser's own, the default here; archived),
`s_mixahead` (`S_Update`'s lead: how far past the clock the mixer painted, 0.2 for a DMA; here how far ahead of the clock the raw stream's samples,
a cinematic's, are queued when they start or have fallen behind, `Q2Audio.mixahead`, 0.05: a frame's worth; archived as Quake's was), `s_testsound`
(`S_TransferPaintBuffer`'s fixed sine in place of the mix: an oscillator at 0.1 radians a sample of the mixer's rate, 20000 of 32768, into the
output with the sounds' gain muted while it plays and back at the volume after, `setTestsound`; not archived), `s_show` (`S_Update`'s print of the channels playing, here a line a
sound started on the scrollback, "left right name" with the volumes 0 to 255, `Q2Audio.onStart`; not archived), `m_filter`
(`CL_MouseMove`'s: each mouse sample averaged with the one before, `Input.mouse`, archived), `in_joystick` (`IN_Frame`'s: 0 leaves the pads unread, `Input.joystick`; archived as Quake's was, 1 here where Quake's was 0), `in_mouse` (`IN_StartupMouse`'s: 0 leaves the mouse unread, its samples dropped, `Input.mouseOn`; archived),
`in_restart` (`IN_Restart_f`: the keys, the mouse's samples and the pads read anew, a press counting again, `Input.restart`; the mouse let
go and taken again when a game is up, `inRestart`), `impulse` (`IN_Impulse`: the number is the next command's impulse, the weapons 1 to 11
by number, the inventory's 12 to 15 and the items' 16 to 23 as the keys and the pad send them, `setImpulse`; a joined page's goes with its
command), the `joy_*` cvars
(`IN_JoyMove`'s: `joy_forwardthreshold`, `joy_sidethreshold`, `joy_pitchthreshold` and `joy_yawthreshold` each stick axis's dead zone, of its
throw, 0.15; `joy_forwardsensitivity`, `joy_sidesensitivity`, `joy_pitchsensitivity` and `joy_yawsensitivity` each axis's speed, with Quake's
signs, -1 forward, side and yaw and 1 pitch giving the move and the turn as the standard mapping points them, clamped to full throw;
`gamepad.js`'s `JOY` and `readPad`'s third argument, `Input.joy` from the settings; none archived, as Quake's were not; no up axis, A and B
being the jump and the crouch, so `joy_upthreshold` and `joy_upsensitivity` have no meaning here and are left out) and `host_speeds` (a frame's
times on the console's line once a second as `Qcommon_Frame` printed "all, sv, gm, cl, rf": the whole, the server frame outside
the game, none here where the SQL tic is the game, the game, the client outside the painter, the frame query, and the painter),
`timeout` and `cl_timeout` (`SV_CheckTimeouts` and `CL_CheckTimeout`: each link notes when it last heard the other, `heardAt`,
`silentPast` in `src/net.js`; the host drops a guest silent past `timeout` seconds, 125, "<name> timed out" on every message
line and "Connection timed out" at its page, and a guest leaves a host silent past `cl_timeout`, 120, "Server connection timed
out.", its page standing for a key as a kicked one does; 0 never, neither archived),
`m_yaw` (the turn a mouse count, 0.022 as Quake had it, `Input.mouse`'s), `cl_gun` (0: no view weapon, as `CL_AddViewWeapon`
had it), `cl_stereo` and `cl_stereo_separation` (`V_RenderView`'s two eyes: the 3D view drawn once an eye, half the separation to
each side along the view's right, presented as a red-cyan anaglyph, `anaglyph` in src/renderer.js, the 2D over both; the separation
archived), `paused` (`sv_paused`: shown, 1 pausing and 0 going on as `pause` does, single player alone) and `con_notifytime` (the notify lines' seconds, 3, `Notify.seconds`), none archived as Quake's were not,
`cl_yawspeed`, `cl_pitchspeed`, `cl_anglespeedkey`, `cl_forwardspeed`, `cl_sidespeed` and `cl_upspeed` (`CL_AdjustAngles` and `CL_BaseMove`'s
speeds, Quake's defaults 140 and 150 degrees a second, 1.5 with `+speed` held, 200 units a second: `Input.read` turns and looks
the keys and the right stick by them a tic and scales the walk and the sidestep in the full speed's 200, the command's fraction
kept within 1, and makes the upmove ±`cl_upspeed` for `+moveup` and `+movedown`, which the move reads as the jump key from 10 up
and the duck below 0 and adds to the wish in water and, as a share of 200, in noclip; none archived, as Quake's were not),
`cl_lightlevel` (`R_SetLightLevel`'s: the light at the eye, 150 at full light, from the lightmap under it, `lightLevel`; shown, never set),
`gun_x`, `gun_y` and `gun_z` (`SV_CalcGunOffset`'s development tools, 0: the view weapon drawn moved along the view's right,
forward and down, `drawFrame`'s) `scr_conspeed` (`SCR_RunConsole`: the console drops from above the view to its place over half the screen at the speed's
fraction of the screen a second, 500 / speed ms, 3 by default, 0 at once; the page's input line and scrollback animated, `conDrop`;
it goes up at once on Escape or Enter, the focus going back to the view; not archived) and `scr_centertime` (`SCR_DrawCenterString`: a centre print drawn 2.5 seconds from when it came,
`CenterPrint` in `src/notify.js`, a view each, whatever the row carries it for: the SQL keeps it three seconds, a demo's frames
as written; none archived, as Quake's were not), `cl_footsteps` (0: no footstep played, `Q2Audio.footsteps`; the footsteps
are `G_SetClientEvent`'s `EV_FOOTSTEP` in `player_think`, a `player/step1-4.wav` on the body channel each time the bob cycle's
next step turns its whole number running past 225 units a second, as `CL_EntityEvent` played it; a demo's entity events, the
footsteps, the landings, the falls, an item respawning and a teleport, play through `DemoPlayer.soundRows` the same way),
`scr_showpause` (`SCR_DrawPause`: the pause plaque, `pics/pause.pcx` centred a little under the middle, `Hud.drawPause`; 0 draws
none), `scr_showturtle` (`SCR_DrawNet`'s turtle, `pics/turtle.pcx` at the view's corner from the third frame in a row that took a
tenth of a second or more, `Hud.drawTurtle`, 0 by default) and `cl_maxfps` (`CL_Frame`'s cap: a frame paints once 1000/cl_maxfps ms
have passed since the last painted, `paintDue`, 90 as Quake had it, 0 every animation frame; the tics run as the wall clock owes
them either way, and the SQL-projecting mode paints a tic's frame as it is); none archived, as Quake's were not,
`vid_gamma` (the video menu's brightness as a cvar, the control's tenths from 1 to 1.8, a number between snapped and
clamped to them, archived: the painter's light scale and the control follow through `setSetting`) and `vid_fullscreen` (the page's live fullscreen state shown, `isFullscreen`; 0 or 1 asks the page
for it or leaves it, as the video menu's box does), `vid_mode` and `vid_ref` (`VID_MenuInit`'s cvars: the mode as the Detail select has
it, 0 160×120, 1 320×240, 2 640×480, and the refresh as the renderer mode, `soft` the painter with SQL picking the faces and `sql` the
projector; a change goes through the page's control and restarts the painter as `VID_CheckChanges` did; both archived, in config.cfg
as Quake's were), `help` (`Cmd_Help_f`: the help computer, or the score board in deathmatch, as
F1 brings it, `toggleHelp`), `sv_gravity` (the game row's gravity for the game running, `gravity` and `setGravity`; a new map
takes its worldspawn's again, and a joined page runs no server), `bob_up`, `bob_pitch`, `bob_roll`, `run_pitch`, `run_roll`, `sv_rollangle` and
`sv_rollspeed` (p_view.c's cvars on the game row the same way, `gameCvar` and `setGameCvar`, Quake's defaults: `player_think` bobs
the eye, the pitch and the roll by the first three a unit of speed, adds the velocity along the view's forward and right times
`run_pitch` and `run_roll`, `SV_CalcViewOffset`, and rolls the player's model by `SV_CalcRoll` times four, `sv_rollangle` full at
a sideways `sv_rollspeed`, what the other players and a recording see; `src/pmove.js` has the same from the map message, so a
guest's prediction bobs by the host's, one changed at the host's console reaching it at the next map), `sv_maxvelocity`
(`SV_CheckVelocity`: a tossed thing's or a falling monster's speed held within it, 2000, in `toss_move` and the monsters' step),
`sv_airaccelerate` (pmove's air acceleration: 0, `PM_Accelerate` at 1 in the air, a little control as Quake had it; on,
`PM_AirAccelerate` with the wish speed capped at 30 and the acceleration 10 over the whole of it, a strafe jump; `player_think` and
`src/pmove.js` alike, a guest's from the map message) and `g_select_empty` (`Use_Weapon` takes a weapon with no ammo for it and the
cycle visits it), all three on the game row as the bob's, and `flood_msgs`, `flood_persecond` and `flood_waitdelay` with them
(`Cmd_Say_f`'s flood protection in `client_say`: more than `flood_msgs` says in `flood_persecond` seconds, and the sayer alone is
told "Flood protection:  You can't talk for N seconds." and, saying again, for how many more; the last ten says' times on the
player row, `flood_when`, ten characters each, and `flood_locktill`; `flood_msgs 0` no protection; 4, 4 and 10 as Quake's);
`dumpuser <n>` (`SV_DumpUser_f`: a client's userinfo in the scrollback as `Info_Print` laid it out, each key on twenty characters
and its value after, the line summing it: this page's, a guest's from its connect, a pad's player's name and hand from its row,
`dumpUser`; a joined page is sent to the host, a client not in the game "is not active"); `weapnext` and `weapprev` (`Cmd_WeapNext_f`, `Cmd_WeapPrev_f` as words, the
impulses 12 and 22), `sv_maplist` (a text on the game row, `setGameString`: the deathmatch rotation `end_dm_level` follows
through `maplist_next`, the map after the one running in the list, round again from the end, a map not in it going where the
exit leads), `sv_reconnect_limit` (`SV_DirectConnect`'s: a guest whose name connected less than that many seconds ago is refused at its
connect, "Reconnect rejected: too soon", `reconnectRefusal`, the names' times kept across Host and Leave; 3, 0 never; archived), `sv_noreload` (3.20's: with it a level of the unit come back to spawns fresh, what was left in it unread, as a coop
game wants its monsters back; `Session.startMap`'s `noreload`, the kept level staying aside; not archived) and `sky <name> [rotate] [axis x y z]` (`SCR_Sky_f`: the sky box of the map running changed and spun, `setSky`, this
page's alone; one the pak lacks is refused and the one up stays) and `hostname` (the host's name, archived as Quake's was,
"noname" when empty: the serverinfo's, and the map message carries it so a joined page's stats line names the host),
`password` and `spectator_password` (the network game's: a guest's info carries its `password`, and the host judges it as
`SV_DirectConnect` and `ClientConnect` did, `connectRefusal` in `src/net.js`: a player's against the host's `password`, a
watcher's against its `spectator_password`, empty or "none" asking nothing; a guest refused is kicked with the reason before it
is in, "Password required or incorrect"; the serverinfo's `needpass` counts the two; neither archived), `maxspectators` (3.20's: a guest asking to watch while that many
others already do is refused at its connect, "Server spectator limit is full.", and a joined one ticking spectate is kept a player
and told, `spectatorRefusal`; 4, archived, in the serverinfo), `zombietime` (`SV_CheckTimeouts`' zombies: the client a guest left is
not given to another for that many seconds, `freeSlot`, and a guest finding every client taken or a zombie is told "Server is full."; 2,
not archived), `map_noareas` (`CM_AreasConnected`'s switch: `flood_areas` puts every area in one flood while `game.map_noareas` is 1, written
at each map's load from the setting; not archived), `sv addip`, `sv removeip`,
`sv listip` and `sv writeip` (g_svcmds.c's `ServerCommand`: a list of guest names, `settings.banList`, which `connectRefusal` checks at
the connect as `SV_FilterPacket` checked addresses, a page having none of its own; a listed guest is kicked with "Banned.";
`writeip` downloads listip.cfg, the lines that make the list again) and `filterban` (1 the listed kept out, 0 only they let in;
archived), `download` and `allow_download` (`CL_Download_f`, `SV_BeginDownload_f` and `SV_NextDownload_f`: a joined page whose pak lacks
the host's map asks for it at the map message, or `download maps/<name>.bsp` asks at the console; the host sends it in pieces of 192 KB
over the link, `HostLink.sendFile`, and the guest puts them together, `GuestLink.requestFile`, keeps the file in its file store as
`dl:<name>` and adds it beside the pak, `Pak.addFile`, where `has`, `get` and `list` find it; only a map, a wall texture, a sky image or a sound may be
asked for; after the map come its other files, `missingMapFiles`: its wall textures with their animation chains, the sky's six images and
the speakers' sounds, each the pak lacks asked for in turn with the loading plaque and Con_DrawConsole's download bar drawn as the pieces come
(`hud.drawLoading`, `downloadBar`; the console's last line too while it is down, `textBar`), and a sound the frames name later at its first play (`Q2Audio.onMissing`); the
models stay the guest's pak's, a frame naming them by number; `allow_download 0` at the host refuses, at a guest it asks for nothing, and 3.20's `allow_download_maps 0` and `allow_download_sounds 0`
refuse their kind with it on, the textures and skies going with the maps, `downloadRefusal`; a download broken off keeps its bytes as
`dlpart:<name>` and the next request goes on from their end, `CL_CheckOrDownloadFile`'s resume; archived), `rcon` and `rcon_password`
(`CL_Rcon_f` and `SV_RemoteCommand_f`: a joined page's `rcon <line>` goes to the host with its `rcon_password`, `GuestLink.sendRcon`; the
host's `Rcon_Validate` is its own `rcon_password`, none set taking none, and the line runs at its console with the prints and the status
line kept meanwhile, `Com_BeginRedirect` as `rconOut`, and sent back as a `print` message onto the guest's scrollback and line; a wrong
password answers "Bad rcon_password." and the host's scrollback says "Bad rcon from client N", a right one "Rcon from client N"; no
password set, or no game joined (there is no `rcon_address`), the page says so; the cvar not archived, as neither of Quake's was),
`deathmatch`, `coop` and `maxclients` (the Players select's words, latched as Quake latched them: the next game's mode and
clients go to the settings and the select through `setGameMode`, "will be changed for next game." said, the game running
going on; the page's coop is more than one client at it, deathmatch them against each other, `maxclients 1` single player),
`serverinfo` (`SV_Serverinfo_f`: the game's cvars, `mapname`, `deathmatch`, `coop`, `dmflags`, `fraglimit`, `timelimit`,
`cheats` and `skill`, as `Info_Print` listed them, the host's `serverInfo`; a joined page runs no server of its own),
`userinfo` (`CL_Userinfo_f`: this page's `name`, `hand`, `gender`, `msg`, `fov`, `spectator`, `rate` and `skin`, `userInfo`) and `status` (`SV_Status_f`:
the map and the clients with their frags, pings and names, a line each in the scrollback and the sum on the line,
`status` over the score board's rows, a joined page's from its row), `playerlist` (3.20's `Cmd_PlayerList_f`: each client's minutes and
seconds in the game, ping, score and name, "(spectator)" for a watcher, a line each in the scrollback and the sum on the line; the time
from the level clock and the client's `enter_time`, `resp.enterframe`, set at the level's start and by `client_begin` for a client into the
game running, in the tic row as `ENTER_TIME` and in the score board's rows, so the board's "Time" is each client's own), `cmd`
(`Cmd_ForwardToServer_f`: the words after it go to the host as typed on a joined page, `forward`, and run here on a page of its own), `timedemo` (above) and
`screenshot` (the view downloaded as `quakeNN.png`, as
`SCR_ScreenShot_f` wrote `quakeNN.pcx`), `viewpos` (`V_Viewpos_f`: the eye's position and the yaw as whole numbers, `viewPos`), `timerefresh`
(`SCR_TimeRefresh_f`: the view spun a full turn in 128 frames, the player's yaw set on its row for each frame's query and put back,
the loop held meanwhile, the seconds and the frames a second said; an argument presents once at the end, `timeRefresh`), `play <sound> …`
(`S_Play`: each word a pak sound played at the ear, `.wav` added to one without a dot, `playSound`), `stopsound` (`S_StopAllSounds`:
every one-shot and loop cut, `Q2Audio.stopAll`; the next frame's rows start the loops again) and `soundinfo` (`S_SoundInfo_f`: the mix's
rate, stereo, the sounds decoded, the ones playing and looping, a line each on the scrollback and the sum on the line, `Q2Audio.info`;
"sound system not started" before the first click or key makes the context), `messagemode` and `messagemode2` (`Con_MessageMode_f`, `Con_MessageMode2_f`: the chat prompt up over the view as `Key_Message`
had it, "say:" or "say_team:" drawn under the notify lines with the line typed after it and a blinking cursor, `drawChat`; every
key goes to it, Enter saying the line, Escape dropping it, Backspace taking a character off; T's action by default, so `bind y
messagemode2` does; the page's `messageMode`, a game running), `toggleconsole` and `togglechat` (`Con_ToggleConsole_f` and
`Con_ToggleChat_f`: the console up or down, `toggleConsole`; typed at its line, which Enter closed, it comes back up; `togglechat` clears
the notify lines off the view first, `Notify.clearNotify`, as the function did whatever its name), `skins` (`CL_Skins_f`: each client's
number, name and skin as its userinfo has them, "name\model/skin" as the player skin configstrings were, a line each in the scrollback
and the sum on the line; the score board's rows carry the skin, so a joined page lists them too), `say` and `say_team` (`Cmd_Say_f`: the words on every client's message
line as "name: text", `client_say`; a guest's go to the host as a `say` message, which says them for the
guest's client); the rest go to `player_command(cmd, arg)` (on a joined page to the host as a `con` message,
`GuestLink.sendConsole` and `HostLink.onConsole`, which runs `player_command` for the guest's client, as
`Cmd_ForwardToServer` sent what the client did not know; the answer comes back on the guest's line)
(g_cmds.c: `god`, `notarget`, `noclip`, `give`, `kill`), which answers on the message line. `players` lists
the game's clients as `SV_Status_f` did (the number, the name, and what drives each: this page, a guest with
the frames sent to it and dropped and whether it watches, a pad, or nothing: standing; `listPlayers` in
`src/main.js`), `kick <n>` drops the guest driving client `n` as `SV_Kick_f` did (`kickGuest`: a `kick`
message with the reason, which the guest's page shows in place of "The host left", then the channel closed
and the client left standing; "<name> was kicked" on every message line, `sprint(NULL, …)`). A print has a level
(`sprint`'s third argument: `PRINT_LOW` 0 for the "No shells for shotgun" prints, `PRINT_MEDIUM` 1 the obituaries', `PRINT_HIGH` 2 the rest,
`PRINT_CHAT` 3 the chat) and a client whose `msg` userinfo (`player.msglevel`, 1 by default as Quake's cvar) is above it gets nothing,
as `SV_ClientPrintf` dropped it. The message line is
console.c's notify (`src/notify.js`): each print of the first view's row (the tic row's `MSG`, a new one by its
`MSG_TIME`) is kept with the game's clock, the view draws the last four not yet three seconds old at the top
as `Con_DrawNotify` did, and the backquote console shows the last twelve lines printed under its input line,
the lines typed (echoed as `]line`) and the commands' answers among them. Noclip is movetype 2: `player_think` moves the
player where the view points without tracing and skips the touches, as `ClientThink` did.

The menus (`src/menu.js`) are menu.c on qmenu.c: a stack of menus, each a draw and a key function; list
menus are frameworks of actions, sliders, spin controls and separators laid out as qmenu laid them out
(labels right-aligned before the column, values after it, the blinking cursor between), drawn into the
frame after ref_soft's stippled fade. While one is up `frame()` repaints the last view under it and runs
no tics. The page's `host` object gives the menus what they act on: new games, the save slots
(`firebird-quake2:save:save0` … `save14` in `localStorage`, each with Quake 2's comment; `d` on a slot of
the load menu is this port's own, the slot written as a file through the host's `downloadSlot`, the menu
staying up and its status bar offering it), and the settings, which go through the page's own controls so
both agree. The game menu's `credits` scrolls
menu.c's `idcredits` (`src/credits.js`) up the screen as `M_Credits_MenuDraw` did: a line every ten
pixels rising a pixel every 40 ms, the `+` lines in the highlighted font, round again once the last is off
the top, Escape to leave. The console's `menu_main`, `menu_game`, `menu_loadgame`, `menu_savegame`,
`menu_options`, `menu_keys`, `menu_video`, `menu_multiplayer`, `menu_playerconfig`, `menu_credits`, `menu_quit`,
`menu_dmoptions`, `menu_startserver`, `menu_joinserver` and `menu_addressbook` open the menus as `M_Init` registered them (the host's `openMenu`), so a key bound to one opens
it. The multiplayer menu's `deathmatch options` is `M_Menu_DMOptions_f`: the dmflags as thirteen yes/no rows (the "no" flags
inverted, as `DMOptions_MenuInit` showed them; no teamplay row, there being no model or skin teams here), each turn writing the
page's `dmflags` setting as `DMFlagCallback` wrote the cvar, the next game's and the game running's, the status bar saying the
value. Its `start server` is `M_Menu_StartServer_f` as `StartServer_MenuInit` laid it out: the initial map (the pak's maps by name,
in place of `maps.lst`), the rules (single player, cooperative, deathmatch: the page's mode, latched for the next game as the
`coop` and `deathmatch` words latch it), the time limit and the frag limit (numbers-only fields writing the settings and the game
row at every key, as the console's words do), the max players (two to four at this page), the hostname, the deathmatch flags
(greyed outside a deathmatch, as `RulesChangeFunc` greyed them) and `begin`, which starts a new game on the map as the Map select
does (`StartServerActionFunc` ran `map`); a field's text is the menu's own until it goes, as `menufield_s`'s buffer was. Its
`join server` is `M_Menu_JoinServer_f` as `JoinServer_MenuInit` laid it out: `address book` first, then (in place of the server
search, there being no LAN here) the relay (the `rtcSignal` setting typed, the console's `rtc_signal`) and the host's code at it,
or its offer text, `connect` joining with it as Join and Answer would (the host's `connect`: the menu goes and the panel shows
the answer or waits for the host), and under "connect to..." the address book's entries as the found servers were listed, each
joining with its code (a relay named in it, "http://host:8787 K9H2", set first), "<no server>" greyed while the book is empty;
the rows read the book live, so the address book's edits show on return. `address book` is `M_Menu_AddressBook_f`: nine text
fields (`adr0` to `adr8`, sixty characters, thirty shown) kept in the page's settings (`addressBook`) as the cvars were archived,
each key writing the setting; a page that joins by code puts the relay and the code first in the book by itself
(`rememberAddress`), once, the last entry off past nine. The options menu's `customize controls` is `M_Menu_Keys_f`: a row nine pixels
high for each of the twenty-six bindable actions (`ACTIONS` in `src/input.js`, menu.c's `bindnames` less
centre view, "drop item" (`invdrop`, BACKSPACE by default) and "mouse look" among them (`+mlook`, `\` by default: held, the mouse
looks with free look off, `CL_MouseMove`'s switch; let go with lookspring on, the view levelled, `IN_MLookUp`) (`centerview` is a game word, END's by default as a command line, `DEFAULT_LINES`), with sidestep (`+strafe`, ALT: held, the turning keys step sideways) and keyboard look (`+klook`, INS: held, the walking keys look up and down) as `CL_BaseMove` read them, plus the previous weapon, `weapprev`, the chat key, `messagemode` (`t`: the console with `say ` on its line), and the silencer and the power shield, default.cfg's
`s` and `p`, which are the page's back and pause: `l` and `h` here) with its keys named as `Key_KeynumToString` named them
(`keyName`: letters and digits as themselves, `UPARROW`, `CTRL`, `PGDN`, `MOUSE1`, `MWHEELUP`…, "or" between two, `???` for
none); Enter waits for a key (the cursor an `=`, the status bar asking) and the next key, mouse button or wheel notch pressed binds it
(`bindKey`: the key leaves whatever it was bound to, an action keeps two and a third makes both go first,
as `KeyBindingFunc` unbound them), Escape and the backquote cancel, Backspace and Delete unbind. The binds
are `settings.binds` (action → key codes, the two shifts, controls and alts one key each, the mouse buttons
`Mouse1`–`Mouse3` and the wheel `MWheelUp`/`MWheelDown` keys too, pressed under the lock and the wheel let go
at once), checked on the
way in from storage like every setting, and the `Input` reads the same object each tic (`read` asks
whether any key bound to an action is down; a one-shot action's impulse comes from `key`); the options'
reset defaults puts them back as `exec default.cfg` did. The weapon and item keys stay fixed, as Quake's
menu did not list them, the silencer's and the power shield's aside (they had to move). The multiplayer menu's `join network server` and `start network server` are
the page's Join and Host (the host's `netJoin` and `netHost`: the menu goes away and the panel shows under the
view, as `M_Menu_JoinServer_f` and `M_Menu_StartServer_f` opened theirs; greyed on a page with none), and its
`player setup` is `M_Menu_PlayerConfig_f`: a text field for the name (`menufield_s` as `Field_Draw`
and `Field_Key` had it: the box of frame pieces, the blinking cursor, the printable keys and Backspace,
fifteen characters) and a spin for the handedness (right, left, center); the model and skin boxes wait on a
pak with the player model. Both are settings (`name`, `hand`) and this client's userinfo
(`Session.setUserinfo`, `ClientUserinfoChanged`): the session keeps it and writes `player.netname` and
`player.hand` after every map load and loaded game (the player table is made anew by `init_map` and by a save),
and at once to a game running (`spectator`, 3.20's, through `client_spectator`: the client back in at its spot as a watcher with no body, noclipping, unhurt and unhunted, or as a player again; a watcher's attack key chases the next client playing and jump lets go, 3.20's `g_chase.c` as `chase_next` and `update_chase_cam` in game.sql, the eye thirty units behind the chased client's along its view, the angles its, no move of its own; `chase <n>` at the console does it by hand; `player.chase` says whom, in the tic row as `CHASE`); a guest sends its own to the host (`GuestLink.sendInfo`, an `info` message, at
the connect and on every change), which gives it to the second client. The `rate` userinfo (`settings.rate`, the bytes a second, 1000 to 1000000 as
`SV_UserinfoChanged` clamped Quake's 100 to 25000: a frame here is the face list, kilobytes, twenty a second, so 500000 by default) is the guest's
link's: `HostLink.sendFrame` holds a frame when the frames of the last second sum past it (`SV_RateDrop`, `heldFrames` as its `surpressCount`;
`players` and the stats line count them), and the player setup's connection speed spin picks it from `rate_tbl`'s figures twenty times Quake's
(`RATE_TBL`, "User defined" for any other); the `skin` userinfo (`settings.skin`, model/skin, male/grunt) is kept with the info and written to a
recording's `CS_PLAYERSKINS` after the name, the model waiting on a pak that has it (the setup's model and skin boxes show it, greyed). A coop game's or a
deathmatch's recording on the host names every client, as `SV_ServerRecord_f` wrote every configstring: `CS_MAXCLIENTS` the game's clients and
`CS_PLAYERSKINS + n` each one's name and skin from the session's userinfos (`DemoRecorder`'s `clients`; an empty name the game's "player N"; a client's
entity's skin is its number less one, which Quake 2's client looks up there), and a client joining or changing its userinfo while it records gets its
configstring then (`DemoRecorder.clientinfo`, which raises maxclients to it). The host sends every guest the clients too (a `cl` message: each
client's number, name, skin and entity id, with the guest's own number, as the server gave every client the `CS_PLAYERSKINS` configstrings; at each map,
at a join and at every userinfo change, `clientsChanged`), so a joined page's recording names them as well and is its own client's: playernum its number
less one. In a recording of several clients each client's entity is numbered as its client (Quake 2's edicts 1 to maxclients: the view's playernum + 1,
another client's by its entity id), the rest from five on. Every client's entity is on modelindex 255 with skinnum its client number
less one (`PutClientInServer`), which Quake 2's client draws with the model and skin of that client's `CS_PLAYERSKINS` entry
(`CL_AddPacketEntities`; male/grunt for a client without one), so the names and skins written there are what it draws; the
recorder's own model indices stop at 254 for it. `DemoPlayer` draws 255 the same way (`clientModel`, following the configstrings
as the frames reach them): `players/<model>/tris.md2`, or the male's where the page has no such model (`CL_LoadClientinfo`'s
fallback), which here is the player model's row without a mesh and its stand-in, the skin the client number as the game's own row
had it. A body a client left keeps its client's skin (`CopyToBodyQue` copied the state) and is written on 255 the same
way (`isBody`: an entity on the player model that is no monster); the actor on that model keeps the model's own index.
The weapon in a client's hand is `modelindex2` 255 with skinnum's second byte its weapmodel (`ChangeWeapon`, `weapModel`;
none once dead), picking among the view weapons the recorder names after the inline models (`#w_blaster.md2` to
`#w_bfg.md2`, after `weapon.md2` in the client's list); `DemoPlayer.clientWeapon` draws it when the page has the model,
which the demo pak never does. A client's own sounds (the game's `player/male/` or `player/female/` by gender) are written
as Quake's `*` names, which Quake 2's client plays by the sounding entity's `CS_PLAYERSKINS` model (`S_RegisterSexedSound`)
and `DemoPlayer.sexedSound` the same, the page's audio falling back to the male's. A client's shot is `svc_muzzleflash`
(`muzzleOf`: the weapon's sound on CHAN_WEAPON as its MZ_ number, `MZ_SILENCED` for a quiet one), which Quake 2's client
plays and lights; its footsteps, landings and teleports, and an item's respawn, are the entity's event in the frame they
fall in (`eventOf`, `EV_FOOTSTEP` ... `EV_PLAYER_TELEPORT`), a sound only where the frame leaves the entity out. The name is the obituaries'
(`client_obituary`) and the score board's (`Q2_TIC`'s `netname`, "player N" without one); the hand turns the
muzzle (`muzzle`, `P_ProjectSource`: the right distance negated for a left-hander, zero for a centre-hander)
and the gun drawn (`drawAlias`'s `mirror` for hand 1, as ref_soft negated `aliasxscale` for `RF_WEAPONMODEL`;
no gun at all for hand 2, as `R_DrawAliasModel` returned). `scripts/menu-test.mjs` drives the menus headless.

Saved games (`src/savegame.js`): `F6` reads the game tables (`game`, `player`, `ents`,
`lightstyles`, `player_trail`) as rows, with the column names from the result's field list and the
model ids' names, and the unit's other levels as they were left (`exportLevel`'s objects, `savedLevels`
gets them back), and keeps them in `localStorage` as `src/savestore.js` packs them: a header line
(the map, the comment, the version) and the JSON gzipped and base64'd, a tenth of the JSON, so the
fifteen slots fit the origin's quota (a plain JSON save from before still reads). The same text is a save
file: the page's Download writes the game as `<map>-<time>.q2sav` (`Session.packGame`, no slot), `d` on a
slot of the load menu writes that slot as it is stored (`Session.slotText`, `save<n>-<map>.q2sav`), and its
Load takes a file (`Session.unpackText`: the save, or null for anything else; the page refuses a newer
`SAVE_VERSION`, an older one loads) into the same load as a slot's, so a game moves between browsers. `F9` reloads the map, empties the four tables, inserts the
saved rows with model ids remapped by name, restarts `ent_seq` above the highest id and resets the
frame's caches. The columns come from the save: one the schema gained since takes its default, one the
schema has lost is dropped (`insertRows` asks the table for its columns) and named in the note `importSave`
returns and the page shows with "Game loaded" (`saveNote`); `SAVE_VERSION` is bumped only when a column's
meaning changed. The per-frame cache columns of `ents` are not saved. Each table's rows go in as one
`execBatch`, and a `DOUBLE PRECISION` column gets the saved double bit for bit: since firebird-wasm
0.4.0 a number is bound in binary. (Before, every parameter was text, Firebird's text-to-double
conversion was off by an ulp for one value in six, and doubles went over as
`CAST(? AS DOUBLE PRECISION) * POWER(2e0, ?)` from an integer mantissa and an exponent.)

The loop: each animation frame computes the tics the wall clock owes (20 Hz; at most two, a stall being
slow motion rather than a leap; `timescale` at the console scales the clock, as the cvar scaled
`Qcommon_Frame`'s milliseconds: a tic every `TIC_MS / timescale`, the fraction between tics and a demo's
clock with it, a guest's clock being the host's; `fixedtime` steps the clock a fixed number of milliseconds an animation frame
whatever the wall says, as `Qcommon_Frame`'s `fixedtime` did, at most two tics' worth kept so past 100 it runs as 100, the
fraction between tics from what is left, a demo's clock with it; 0 the wall's, neither archived), runs `q2_tic` for them, then one `frame_all` per view, splits its rows by
kind, plays sounds and effects, and paints; a frame that owes no tic paints again. Every paint goes through
`src/lerp.js` (`FrameLerp`, one per view, holding the last two tics' frames): the frame shown is the last
tic's moved toward the current one by the fraction of the tic gone by, as the Quake 2 client drew the
server's frames (`CL_AddPacketEntities` by `cl.lerpfrac`, `CL_CalcViewValues` the view's origin): the eye
between its two origins, each alias model and sprite between its two poses (one just come, or moved 512
units, snaps), the brush models' face rows with their origins and angles between the two (the doors,
platforms and fans move smoothly), each model's pose between the frame it left and the one it is in (the
animations step at 10 Hz and the client blended each step over its tenth of a second: `FrameLerp` keeps
each entity's frame, the one before and the tic the change came in, and the row carries the old frame and
the blend, `backlerp`, 1 as the change comes and 0 a tenth of a second on; `drawAlias` lerps the vertices by
it, the view weapon's frames the same way through `viewFrameLerp`), the particles run by the real time since the last paint; the view's
angles are the current tic's plus the turn the input holds and has not yet sent with a tic (the mouse's
delta), so looking around never waits for a tic, as the client's own `cl.viewangles` did not. The
SQL-projecting renderer mode cannot move its faces, projected at the tic's eye, so it paints a tic's frame
as it is, once a tic. A guest's page does the same with the host's last two frames by the time since the
last came. A hidden tab pauses the loop (`document.hidden`), as do the menus and `P`; a game shared with
guests runs on under all three, as Quake 2 paused single player alone (`SV_Frame` ran the game frame unless
paused with `maxclients 1`): the host's menu is drawn over the frame just painted, a hidden host's tab tics
without painting as far as the browser's timers allow, `P` does nothing on a host with guests or on a guest,
and a guest's connecting lifts a pause. The stats line shows the costs of the tic,
the frame query and the raster. The SQL console runs any statement against the live game database.

## 9. Testing and measuring (`scripts/`)

| script | purpose |
|---|---|
| `sql-check.mjs` | compiles the six SQL files against the engine (run first after any SQL edit) |
| `sql-smoke.mjs [map]` | end-to-end in Node: load, tics, movement, weapons, doors, all referenced sounds exist |
| `monsters-test.mjs [MONSTER=a,b]` | every monster: spawned, sees the player, attacks, dies, is counted; the full game's on their frame tables alone (the runs the table gives, every animation named in it, no mesh for the painter), their second ranged attack chosen and fired, Makron's three, Makron rising from Jorg; the insane marines never attacking; the iron maiden and the medic ducking; the floater's zap; the mutant choosing its leap from 220 away, taking off, landing with its thud and hurting a body it lands on; a medic taking a shot soldier's corpse, cabling it and standing it up again; each hurt on hard (the cry and the flinch) and in nightmare (the cry alone) |
| `walkthrough-test.mjs` | every trigger the player can walk into on the three maps fires, and its movers move |
| `entities-test.mjs` | the full game's entities the demo lacks, added to demo1's lump: secret doors, the earthquake, the elevator, the viper and its bomb, the ships, the string display and the clock, the decorations, a turret, target_spawner |
| `save-test.mjs` | save, play on, load: every entity, mover and light style back as it was; the game keeps running with fresh ids |
| `input-test.mjs` | the page's input read as Quake's usercmd (`src/input.js`): keys, Shift and the Run setting, the impulses once per press, the mouse, drags and taps on the view's halves, the on-screen buttons; and the gamepad's reading (`src/gamepad.js`): dead zones, the run at the stick's edge, a press counted once, the weapon impulses, the menu driven by d-pad, stick, A and B |
| `hud-test.mjs` | the status bar (`src/hud.js`) laid out to a view's width against a renderer that records what is drawn: at 320 and wider `single_statusbar`'s one layout, centred (the health, ammo, armour and item icons at 50, 150, 250 and 296 along the bottom; the pickup, the help icon at 148 and the timer at 262 above); at 240, 160 and 80 the parts in rows from the bottom up, as many a row as fit, the pickup line and the help icon after the rest, every picture and character inside the view and none over another; the crosshair centred, the frags at the top right, the health red when low or just hit; a centre print's lines centred at 320 and wrapped at their spaces at 160; the help computer, the inventory and the score board as they were at 320 and, at 160×120, the panel scaled to half behind, the text inside and clear of itself (the messages wrapped, the counts a line each, the inventory's lines cut and as many as fit, the score board's clients two lines each, one column) |
| `console-test.mjs` | the console line headless (`src/console.js`): `map`, `fov`, `seed`, `skill` (shown, set for the next game, clamped to 0..3), `save`, `load`, `inven` reach the page's host, the rest reach `player_command`, the history steps and forgets as `Key_Console`'s did, Tab completes; `demos` listing the pak's and the kept recordings, `deldemo` dropping one (the name cleaned), one not kept refused; `bind`, `unbind`, `unbindall` and `bindlist` over the binds, a key or a command the page has not refused; `clear` and `condump` (the name cleaned, none refused); the notify lines (`src/notify.js`) held to their seconds, count and order, the scrollback |
| `session-test.mjs` | the game as the page plays it, without the page (`src/session.js`): a map started, tics, the frame decoded (the sounds each once, the speakers every tenth frame, both renderer modes the same world faces), a slot saved, listed and loaded back exactly, levels left and come back to as left, a save carrying them, a unit's end and a new game forgetting them, the death screen's load request taken once, no storage no saves |
| `golden-test.mjs` | the painter's look: the twelve docs screenshots (three maps, four shots each) rendered again by `screenshot.mjs` and compared to `docs/` pixel for pixel, with the count and the box of what differs; the painter is deterministic, so a difference is a change, regenerated with the shots when it is meant |
| `coop-test.mjs` | a coop game headless, through a `Session`: two clients, the second at its `info_player_coop`; each one's usercmd, row from the tic, view and inventory; the sight client alternating and passing over notarget; a monster hunting the sight client and, that one dead, the other; a death that ends nothing, the respawn a second later at the spot with the level-start pers and the body left (and gibbed); a weapon and a key that stay for the other client; the obituaries, with the players' names once set and the rows carrying the names and hands; the muzzle 8 to the right, the left or the centre by the hand; a centerprint to one client; a save and a level change (there and back) with both; single player with one row; with `DF_NO_FRIENDLY_FIRE` a client's hit on the other doing nothing, the world's hurting, and without it the hit hurting |
| `dm-test.mjs` | a deathmatch headless, through a `Session`: two clients at the map's deathmatch spots, no monsters, the deathmatch-only items; a taken item gone 30 s, back with its sound and particles, a new weapon raised only over the blaster; weapons that stay and one held left; a kill's frag, the tossed weapon, the respawn afresh at a spot by button or forced, a suicide's and the world's cost; an exit that kills, or ends the level when allowed; the frag and time limits, the same level flag, the intermission's button; a level change and a save keeping the mode; no health, armour or ammo spawned, infinite ammo, no falling damage, instant items, spawn farthest; the mega health's wait; coop and single player as they were; with `DF_QUAD_DROP` the quad tossed with the weapon, apart, to go at its time, and not without the flag |
| `demo-test.mjs` | the pak's demo read and played headless (`src/demo.js`): every block of `q2demo1.dm2` consumed exactly, the server data, the configstrings' models and sounds all in the pak, the frames in order a tenth of a second apart, the player state and the entities; the view and an entity halfway between two frames, the events of the frames reached given once, the brush models apart, the light styles, the end; a sound placed at its entity, a muzzle flash's sound and light, the monsters' flash sounds; a `Session`'s demo frame: the map's own models hidden, the player's row at the view, the faces from the SQL, a brush model moved where the demo has it and not written again; a frame painted from the faces, the entities and the gun |
| `record-test.mjs` | a game recorded as a demo (`src/record.js`) and read back: the writer's encodings, the MD4 against RFC 1320, `Com_BlockChecksum`; eighty tics of demo1 make a frame a tenth of a second, the header (the protocol, the level, the map and its checksum, the sky, the status bar, the inline models numbered as the server's, the items, the models, sounds and images named all in the pak), every block under `MAX_MSGLEN` and consumed exactly, the player state as the rows had it (origin, view offset, angles, fov, stats, the gun's frame and its lag), every model of every frame an entity with its model, frame, skin, angles and effects and nothing more, the brush models by name where the game had them, the baselines, the later blocks small, every sound and temporary entity in order with the tic between folded in, the prints; with 100-byte blocks the entities that do not fit wait and a killed monster is removed; then `DemoPlayer` plays it over the map and a frame is painted |
| `lerp-test.mjs` | the frames between tics (`src/lerp.js`): the eye and the entities halfway between two tics' frames, angles the short way round, a newcomer, a teleport and another model snapping, the brush models' face rows and angles moved, the input's turn added to the current angles, the fraction clamped, the SQL-projecting mode exact, a frame step blending from the old frame over a tenth of a second (1 → 0.5 → 0, not for a newcomer, another model or the exact mode); then two tics of walking on demo1 and the frame halfway between them, and a turn showing at once |
| `predict-test.mjs` | the player's move in JS (`src/pmove.js`) against the SQL's, tic by tic over two hundred tics on demo1 (walking, turning, a jump, a crouch, strafing, a stop, stairs, a wall): each tic from the SQL's row, the origin, the eye with the step and the bob, the angles, the velocity, the ground flag, the duck and the water level the same to the number; the traces against `trace_move` (a box down, a point, a box in the floor, a long one to a wall with its side's flags, a monster's box in the way), `ClipVelocity`, a point in the pool against `point_contents` and its water level; run free from the first row alone, no drift; the row's state read back; noclip |
| `cinematic-test.mjs` | a cinematic (`src/cinematic.js`) made and read back: the Huffman trees as `Huff1TableInit` built them (the two smallest counts joined, the lowest index on a tie, a row with one count or none the leaf 255), the decoder on a hand-packed bit stream, the encoder against the decoder for every byte after every byte and for noise, a flat picture compressing small, a whole .cin read frame by frame (the header, the palettes, the pictures and the sound exactly, the end marker), a file that is none refused, the player's clock at fourteen a second |
| `net-test.mjs` | a game shared over a link (`src/net.js`), the two ends a loopback in one process: the host's `Session` with two clients, the map message and the guest's geometry from the pak alone, the guest's userinfo (its name cut at fifteen, its hand checked) reaching the second client, a frame a tic with the guest's own row and every face the map's, the guest's forward command walking its player at the host, two commands in a tic merged (turns summed, buttons held, the last impulse) and none standing, a turn turning it, the shots' sounds arriving, the inventory rows on request, a 48 KB message in four chunks, a frame dropped on a slow link, frames held to the guest's rate userinfo, a level change's map and frames, a picture, the signalling texts packed and unpacked, rubbish refused, one end's close closing the other; the commands numbered and the frame's ack, forty tics of the guest's move predicted from each frame's row exactly; a second guest into the game running (`Session.addClient`: its row and entity with fresh pers at a spot of its own, no second entity when added again, the map as it is, a tic with both guests, each its own row and frame, the third client walked by its guest while the other stands, a level change keeping three, the second guest leaving and the game going on with its client standing) |
| `audio-test.mjs` | the sound mix (`src/audio.js`) against a Web Audio that records: `S_Spatialize`'s fall-off (full within 80 units, ATTN_NORM silent from 1080, ATTN_IDLE twice as fast, ATTN_NONE everywhere) and pan (0.8 to the side, the listener's yaw), a one-shot per event cut by the next on its entity's channel but not on CHAN_AUTO, out of range or missing from the pak skipped, each sound decoded once, the loops summed per name at ATTN_STATIC with each side clamped, silent when unlisted and the channel kept, the speakers on and off with the frame, the page hidden and back, and the music: off, the drone, a track file from a picked folder, the volume |
| `effects-test.mjs` | the temporary entities (`src/effects.js`): each effect row's particles and what it keeps, the explosions' frames, skins, translucency and fading light, the blaster hit turned to its direction, a gunshot's smoke and flash (four frames lit, one tic fullbright, no light), the sparks' packed count and colour, the BFG's strike (particles) and blast (the sprite), a muzzle flash lighting its frame only, the `EF_` lights, beams lasting 0.1 and 0.12 s, a parasite's tongue (one per parasite, a segment every 30 units, 0.2 s), an explosion painting a real frame; then the game's side on demo1: a rocket and a grenade into the water (the water's sound, the pictures as they were), a grenade in the air (a rocket's explosion) and on the ground (a grenade's), sixty-four bullets into a wall and their ricochets, a BFG shot's lasers ending in sparks, its strike, the ball as the `s_bfg3` sprite stepping its five frames |
| `settings-test.mjs` | the page's settings (`src/settings.js`): the defaults, the round trip through storage, and each stored value checked against what it can be (a bad one back to its default, a full storage harmless; the name fifteen printable characters at most, the hand 0 to 2) |
| `replay-test.mjs` | the same seed and the same 120 tics of input give the same game twice (every entity, the game row, the sounds), another seed another game, and a game loaded from a save goes on exactly as the saved one did |
| `screenshot.mjs [map] [prefix] [--at=x,y,z,yaw] [--sql] [--compare]` | headless frames to PNG; `--compare` asserts both renderer modes paint identical pixels |
| `browser-test.mjs [--coi]` | the page itself in a headless Chromium (Playwright), served without COOP/COEP as Pages serves it: not isolated, no service worker, the build without threads (with `--coi`: isolated, the threaded build); the pak downloads, Firebird runs in its worker, frames come, keys move, `F6`/`F9` save and load, Escape pauses; `record run` at the console records the game (the stats line counts its frames) and `stop` downloads `run.dm2`, parsed as the page parses the pak's demo and played back from the Demo select; a cinematic the test makes plays through the page with the game stopped, ends on its own and at a key; a second page joins the first's game over WebRTC with the offer and answer texts passed between them, paints the frames it is sent at the host's view, its W walks its player at the host, and leaves; the retired service worker removes itself; no console errors, no 404 but the music and the favicon. CI runs it; `CHROME=` points it at a Chromium already installed |
| `perf-guard.mjs [--record]` | the figures held in CI: demo1's load, an idle and a walking tic, the frame query and the raster, each measured and taken in units of a calibration run just before and after on the same machine (50,000 primary-key fetches of the engine for the SQL figures, a fixed loop over a frame's buffer for the raster), compared with `docs/perf-baseline.json`; a figure past the baseline's units by the file's margin (twice) fails; `--record` writes the baseline from the run (a change that is meant to cost more records it again in the same commit) |
| `bench.mjs`, `tic-bench.mjs`, `raster-bench.mjs`, `call-counts.mjs`, `ab-bench.mjs` | where the time goes (section 10) |
| `probe.mjs`, `inspect.mjs` | traces around a point; what is in the pak |
| `fetch-pak.mjs`, `build.mjs` | the demo download; the esbuild bundle and dev server (the build's id into the page's references and the service worker) |
| `icon.mjs` | the manifest's icons: "Q2" in the pak's console font, the page's colours, 192 and 512 pixels |

CI (`.github/workflows/pages.yml`) runs every test above, the docs screenshots compared pixel for
pixel and the performance guard among them, on every push, and deploys the bundle to GitHub Pages.

## 10. Performance: what the engine costs and what that led to

Measured in `firebird-wasm` 0.3.0 under Node (Chrome is similar; its worker round trip adds about
a millisecond per query):

| operation | cost |
|---|---|
| a PSQL statement | ~1.2 µs |
| a SELECT by primary key | ~5.5 µs |
| opening a FOR SELECT cursor | ~10 µs |
| EXECUTE PROCEDURE, 36 parameters / 3 parameters | ~18 µs / ~3 µs |
| one level of a tree descent (fetch + branch) | ~16 µs |
| an UPDATE of a wide row (`ents`) / a narrow one | ~35 µs / ~15 µs |
| a row returned from a selectable procedure | ~6 µs, whatever its width |
| `LIST()` | ~1 µs per element; a BLOB comes back to JS as a string |
| a function taking a 2 KB VARCHAR | ~10–45 µs (the copy, then the parsing) |
| a row of a scan with ~50 arithmetic operations in the WHERE | ~2 µs |

Rules that fell out of those numbers, each of which bought a measurable slice (the README's
"Firebird lessons" tells the story; `git log` has the measurements per step):

1. **Count calls before timing bodies.** `scripts/call-counts.mjs` instruments every hot routine
   with a counter. A 17 ms-per-tic bug (barrels and monsters placed exactly on the floor whose
   first trace started in solid, so they "fell" every tic) was invisible to per-procedure timing.
2. **A function in a `WHERE` clause runs three times** (index probe, predicate, fetch); **a
   function nested in a condition's expression** (`IF (BIN_AND(f(x), 56) <> 0)`) **runs twice.**
   Call it into a variable first.
3. **Write a row once.** The think time rides with the frame write; the step's position write
   carries the link position; the player's tic writes `player` and `ents` once each.
4. **Rows out are the cost of a result**, not columns: id sets travel as `LIST()` strings,
   heterogeneous results as kind-tagged rows, and a frame is one round trip.
5. **Arithmetic belongs in the select list; derived tables are inlined**, so never rely on one to
   compute an expression once.
6. **Keep what does not change**: the marked faces, the world's face list while the view holds,
   the eye's leaf, a brush model's PVS decision per view cluster and its face list per view stamp,
   the cluster list of an entity that stayed in its leaf.
7. **Prune before you loop**: empty leaves skipped from the parent node, a whole brush model
   against the frustum before its faces, the PVS test as a cursor expression so only drawn
   entities reach PSQL.
8. **What nobody sees can think slowly** (3 Hz standing, 2.5 Hz patrolling out of the PVS).

Measured and rejected: a brush grid instead of the tree (derived tables re-evaluate), a
leaf-planes table for a cheap "still in this leaf" test (0.8 s of load for a 1.8× cheaper lookup),
a leaf-level frustum cull before the faces (row fetches cost more than the faces skipped), a cone
test before the planes (the square root costs more than it saves), an expression index on a
coarse x sector for the solid-entity scan (no measurable gain), a narrow think-schedule table
(the wide-row penalty is only ~20 µs). Two more for the trace, measured on the 2,643 traces of 300
real tics on the Outer Base, replayed through the old and the new SQL in turn: CM_BoxTrace's
`checkcount` (a brush lying in several leaves clipped once per trace, through a temporary table)
came out 8 % slower, because a real trace reaches 1.4 leaves and 13.7 brush sides on average and
the repeats it saved were about one side; and a cache of where a trace's walk may start (the
deepest node holding a 64-unit cell grown by 64) skipped 0.9 of a trace's 23 levels, because the
places where things move lie across the tree's top planes. A trace's time is the walk (0.76 of
its 0.87 ms with the clipping taken out): 6.6 `rhc` calls and 23 levels.

Where it stands (Node, Outer Base, hard skill, 31 monsters, 14 patrolling; timings vary between
machines by more than any one step: the sandbox this was last measured in gives 4.7 ms idle and
11.5 ms walking now, and 4.9 / 9.5 ms for the SQL these figures were taken with, the difference
being the scripted walk running since `cl_run`):

| | at the start | now |
|---|---|---|
| idle tic, median of 200 | ~40 ms | 3.4 ms |
| walking tic | ~45 ms | 6.2 ms |
| frame query, turning / view held | ~18 ms (six queries) | 1.9 / 1.6 ms |
| raster, warm / every surface rebuilt | 3.2 / 30 ms | 2.0 / 8 ms |

What is left: a step's three-call box trace (~0.5 ms) and relink, the ~660 front-facing faces of a
cluster in the frame's scan (~1.3 ms), and the per-cluster-change re-mark. Each is at the floor of
the engine's per-row or per-level cost; going further means fewer rows (coarser culling that this
engine's row fetches make unprofitable) or a different representation.
