/**
 * Ludo Nova — authoritative game relay + BUILT-IN WEB ADMIN PANEL
 * ----------------------------------------------------------------
 * Free hosting (Render/Glitch/Railway) or local:  npm install && npm start
 *
 *   Game WS:     wss://host/            (same protocol as LAN)
 *   Admin panel: http://host/admin      (login token)
 *   Health:      http://host/health
 *
 * Admin token: env ADMIN_TOKEN (default: ludo-admin-2026)
 *
 * Admin functions (panel + REST):
 *  1 status        2 metrics         3 logs           4 events
 *  5 rooms list    6 room close      7 room start     8 room rematch
 *  9 room end     10 room reset     11 lock rooms    12 config get
 * 13 config set   14 players list   15 player kick   16 player ban
 * 17 ban list     18 unban          19 broadcast     20 room broadcast
 * 21 force turn   22 set dice       23 autoplay      24 three-six rule
 * 25 ai speed     26 ai fill        27 voice relay   28 chat history
 * 29 chat clear   30 mic log        31 friend events  32 clear events
 * 33 maintenance  34 restart        35 shutdown      36 export state
 * 37 top players  38 room detail    39 slow mode     40 allow new games
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 8787;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "ludo-admin-2026";
const STARTED = Date.now();

// ---------------- config (admin editable) ----------------
const config = {
  allowNewRooms: true,
  maxRooms: 50,
  maxPlayersPerRoom: 4,
  lockJoins: false,
  aiFill: true,
  aiSpeedMs: 700,
  autoplayHumans: false,
  threeSix: true,
  voiceRelay: true,
  slowModeMs: 0,
  maintenance: false,
  announcement: "",
};

// ---------------- state ----------------
const rooms = new Map();
const bans = new Set(JSON.parse(readJson("bans.json") || "[]"));
const logs = [];        // ring buffer
const events = [];      // friend / mic / chat events
const chatHistory = [];
const metrics = { msgIn: 0, msgOut: 0, bytesIn: 0, bytesOut: 0, wsConnect: 0, wsClose: 0, started: Date.now() };
let shuttingDown = false;

function readJson(f) { try { return fs.readFileSync(path.join(__dirname, f), "utf8"); } catch (e) { return null; } }
function saveBans() { try { fs.writeFileSync(path.join(__dirname, "bans.json"), JSON.stringify([...bans])); } catch (e) {} }

function log(level, msg) {
  const e = { ts: Date.now(), level, msg };
  logs.push(e);
  if (logs.length > 500) logs.shift();
  console.log(`[${level}] ${msg}`);
}
function pushEvent(type, data) {
  events.push({ ts: Date.now(), type, ...data });
  if (events.length > 300) events.shift();
}

// ---------------- Ludo rules ----------------
const RULES = { RING: 52, RING_LAST: 50, HOME: 57, YARD: -1, TOKENS: 4, PLAYERS: 4 };
const START = [0, 13, 26, 39];
const SAFE = new Set([0, 8, 13, 21, 26, 34, 39, 47]);
const absOf = (seat, rel) => (rel < 0 || rel > RULES.RING_LAST) ? -1 : (START[seat] + rel) % RULES.RING;

function newState(players) {
  return {
    players,
    tokens: Array.from({ length: 4 }, () => [-1, -1, -1, -1]),
    turn: 0, dice: 0, rolled: false, six: 0, winner: -1, event: "", moves: 0, threeSix: config.threeSix,
    forcedDice: null, autoplay: config.autoplayHumans
  };
}

function legalMoves(st) {
  if (st.winner >= 0 || st.dice < 1 || st.dice > 6) return [];
  const seat = st.turn, d = st.dice, out = [];
  for (let t = 0; t < 4; t++) {
    const from = st.tokens[seat][t];
    if (from === RULES.HOME) continue;
    if (from === RULES.YARD) { if (d === 6) out.push({ token: t, from, to: 0, captured: -1, finished: false, released: true }); continue; }
    const to = from + d;
    if (to > RULES.HOME) continue;
    let captured = -1;
    if (to <= RULES.RING_LAST) {
      const abs = absOf(seat, to);
      if (!SAFE.has(abs)) {
        outer: for (let opp = 0; opp < 4; opp++) {
          if (opp === seat) continue;
          for (let ot = 0; ot < 4; ot++) {
            const of = st.tokens[opp][ot];
            if (of >= 0 && of <= RULES.RING_LAST && absOf(opp, of) === abs) { captured = opp; break outer; }
          }
        }
      }
    }
    out.push({ token: t, from, to, captured, finished: to === RULES.HOME, released: false });
  }
  return out;
}

function applyMove(st, m) {
  const seat = st.turn;
  st.tokens[seat][m.token] = m.to;
  st.moves++;
  let extra = false;
  if (m.captured >= 0) {
    for (let ot = 0; ot < 4; ot++) {
      const of = st.tokens[m.captured][ot];
      if (of >= 0 && of <= RULES.RING_LAST && absOf(m.captured, of) === absOf(seat, m.to)) { st.tokens[m.captured][ot] = RULES.YARD; break; }
    }
    st.event = "Capture!"; extra = true;
  }
  if (m.finished) { st.event = "Token home!"; extra = true; }
  if (m.released) st.event = "Token out!";
  if (st.dice === 6) { st.six++; extra = true; } else st.six = 0;
  if (st.threeSix && st.six >= 3) {
    st.event = "Three sixes — turn forfeit!"; st.six = 0; st.dice = 0; st.rolled = false;
    st.turn = (st.turn + 1) % 4; return false;
  }
  if (st.tokens[seat].every(x => x === RULES.HOME)) {
    st.winner = seat; st.event = st.players[seat].name + " wins!"; st.rolled = false; return false;
  }
  if (extra) { st.dice = 0; st.rolled = false; return true; }
  st.dice = 0; st.rolled = false; st.turn = (st.turn + 1) % 4;
  return false;
}

function rollDice(st) {
  st.dice = st.forcedDice != null ? st.forcedDice : (1 + Math.floor(Math.random() * 6));
  st.forcedDice = null;
  st.rolled = true;
  if (st.dice !== 6) st.six = 0;
  if (legalMoves(st).length === 0) {
    st.event = "No move for " + st.dice;
    st.rolled = false; st.dice = 0; st.turn = (st.turn + 1) % 4;
  }
}

function aiScore(st, m) {
  let sc = 0;
  if (m.finished) sc += 100;
  if (m.captured >= 0) sc += 80;
  if (m.released) sc += 60;
  if (m.to >= 51 && m.to <= 56) sc += 25 + (m.to - 51) * 3;
  sc += m.to * 0.6;
  if (m.to <= RULES.RING_LAST) {
    const abs = absOf(st.turn, m.to);
    if (SAFE.has(abs)) sc += 18;
    else {
      for (let opp = 0; opp < 4; opp++) {
        if (opp === st.turn) continue;
        for (let ot = 0; ot < 4; ot++) {
          const of = st.tokens[opp][ot];
          if (of < 0 || of > RULES.RING_LAST) continue;
          const dist = ((abs - absOf(opp, of)) + 52) % 52;
          if (dist >= 1 && dist <= 6) { sc -= 22; break; }
        }
      }
    }
  }
  return sc + Math.random() * 0.4;
}

function chooseAi(st, moves) {
  if (!moves.length) return null;
  let best = moves[0], bs = -Infinity;
  for (const m of moves) { const s = aiScore(st, m); if (s > bs) { bs = s; best = m; } }
  return best;
}

// ---------------- rooms ----------------
function makeRoom(code, hostId, hostName) {
  const room = {
    code, hostId, hostName, clients: new Map(),
    state: null, started: false, aiTimer: null, createdAt: Date.now(),
    lastMsgAt: 0
  };
  rooms.set(code, room);
  log("info", `Room ${code} created by ${hostName}`);
  return room;
}

function broadcast(room, obj) {
  const text = JSON.stringify(obj);
  metrics.msgOut++;
  metrics.bytesOut += text.length;
  for (const c of room.clients.values()) { try { c.ws.send(text); } catch (e) {} }
}

function peersJson(room) {
  const list = [];
  if (room.clients.has(room.hostId)) {
    const h = room.clients.get(room.hostId);
    list.push({ id: room.hostId, name: h.name, host: true });
  }
  for (const [id, c] of room.clients) {
    if (id === room.hostId) continue;
    list.push({ id, name: c.name });
  }
  return list;
}
const broadcastPeers = room => broadcast(room, { t: "peers", list: peersJson(room) });
const broadcastState = room => { if (room.state) broadcast(room, { t: "state", state: room.state }); };

function maybeAi(room) {
  if (room.aiTimer || !room.state) return;
  const step = () => {
    room.aiTimer = null;
    const st = room.state;
    if (!st || st.winner >= 0) return;
    const p = st.players[st.turn];
    if (!p) return;
    if (!p.ai && !st.autoplay) return;
    if (!st.rolled) {
      rollDice(st); broadcastState(room);
      if (!st.rolled) { room.aiTimer = setTimeout(step, Math.max(300, config.aiSpeedMs / 2)); return; }
    }
    const mv = chooseAi(st, legalMoves(st));
    if (!mv) { st.rolled = false; st.dice = 0; st.turn = (st.turn + 1) % 4; broadcastState(room); room.aiTimer = setTimeout(step, config.aiSpeedMs / 2); return; }
    applyMove(st, mv);
    broadcastState(room);
    if (st.winner >= 0) return;
    room.aiTimer = setTimeout(step, config.aiSpeedMs);
  };
  room.aiTimer = setTimeout(step, Math.max(300, config.aiSpeedMs / 2));
}

function seatFor(room, id) {
  if (id === room.hostId) return 0;
  const c = room.clients.get(id);
  return c ? c.seat : -1;
}

function ensureFour(room) {
  const used = new Set(room.state.players.map(p => p.seat));
  if (!config.aiFill) return;
  for (let s = 0; s < 4; s++) {
    if (!used.has(s) && room.state.players.length < 4) {
      room.state.players.push({ id: "ai_" + s + "_" + room.code, name: "CPU " + (s + 1), seat: s, ai: true, local: false, provider: "ai" });
      used.add(s);
    }
  }
}

function startRoomGame(room) {
  // re-elect host if original host disconnected
  if (!room.clients.has(room.hostId)) {
    const first = [...room.clients.values()][0];
    if (first) { room.hostId = first.id; room.hostName = first.name; }
  }
  const humans = [];
  if (room.clients.has(room.hostId)) {
    const h = room.clients.get(room.hostId);
    humans.push({ id: room.hostId, name: h.name, seat: 0, ai: false, local: false, provider: "guest" });
    h.seat = 0;
  }
  for (const [id, c] of room.clients) {
    if (id === room.hostId) continue;
    humans.push({ id, name: c.name, seat: c.seat, ai: false, local: false, provider: "guest" });
  }
  room.state = newState(humans);
  ensureFour(room);
  room.started = true;
  broadcastState(room);
  log("info", `Room ${room.code} game started`);
}

function closeRoom(code, reason) {
  const room = rooms.get(code);
  if (!room) return false;
  if (room.aiTimer) clearTimeout(room.aiTimer);
  try { broadcast(room, { t: "event", text: reason || "Room closed by admin" }); } catch (e) {}
  for (const c of room.clients.values()) { try { c.ws.close(4000, reason || "closed"); } catch (e) {} }
  rooms.delete(code);
  log("warn", `Room ${code} closed: ${reason || "admin"}`);
  return true;
}

// ---------------- HTTP: admin API + panel ----------------
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
  res.end(body);
}
function auth(req) {
  const h = req.headers["x-admin-token"] || "";
  const u = new URL(req.url, "http://x");
  const q = u.searchParams.get("token") || "";
  return h === ADMIN_TOKEN || q === ADMIN_TOKEN;
}
function body(req) {
  return new Promise(resolve => {
    let d = "";
    req.on("data", c => d += c);
    req.on("end", () => { try { resolve(JSON.parse(d || "{}")); } catch (e) { resolve({}); } });
  });
}

const PANEL_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Ludo Nova · Admin</title>
<style>
:root{--bg:#0b0e14;--p1:#ff8a1f;--p2:#ffb347;--card:rgba(255,255,255,.06);--line:rgba(255,255,255,.12);--tx:#f2f4f8;--dim:#9aa3b2;--ok:#4ade80;--bad:#f87171}
*{box-sizing:border-box;margin:0;padding:0}
body{font:14px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:radial-gradient(1200px 600px at 20% -10%,rgba(255,138,31,.18),transparent),var(--bg);color:var(--tx);min-height:100vh}
header{display:flex;align-items:center;gap:14px;padding:14px 20px;border-bottom:1px solid var(--line);background:rgba(255,255,255,.04);position:sticky;top:0;backdrop-filter:blur(10px);z-index:5}
.logo{width:38px;height:38px;border-radius:12px;background:linear-gradient(135deg,var(--p1),var(--p2));display:grid;place-items:center;font-size:19px}
h1{font-size:17px;letter-spacing:1px}
h1 small{display:block;font-size:11px;color:var(--dim);letter-spacing:0}
.spacer{flex:1}
.badge{padding:4px 10px;border-radius:99px;font-size:11px;font-weight:700;border:1px solid var(--line)}
.on{background:rgba(74,222,128,.15);color:var(--ok);border-color:rgba(74,222,128,.4)}
.off{background:rgba(248,113,113,.15);color:var(--bad);border-color:rgba(248,113,113,.4)}
nav{display:flex;gap:8px;padding:12px 20px;flex-wrap:wrap;border-bottom:1px solid var(--line)}
nav button{background:var(--card);border:1px solid var(--line);color:var(--tx);padding:8px 14px;border-radius:10px;cursor:pointer;font-weight:600}
nav button.act{background:linear-gradient(135deg,var(--p1),var(--p2));color:#111;border:none}
main{padding:18px;max-width:1200px;margin:0 auto}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:14px}
.card h3{font-size:12px;color:var(--dim);text-transform:uppercase;letter-spacing:.6px;margin-bottom:6px}
.card .v{font-size:26px;font-weight:800;color:var(--p2)}
table{width:100%;border-collapse:collapse;margin-top:8px;font-size:13px}
th,td{padding:8px 10px;text-align:left;border-bottom:1px solid var(--line)}
th{color:var(--dim);font-size:11px;text-transform:uppercase}
.btn{background:linear-gradient(135deg,var(--p1),var(--p2));border:none;color:#111;padding:7px 12px;border-radius:9px;cursor:pointer;font-weight:700;font-size:12px;margin:2px}
.btn.g{background:rgba(255,255,255,.1);color:var(--tx);border:1px solid var(--line)}
.btn.r{background:linear-gradient(135deg,#f87171,#ef4444);color:#111}
.btn.b{background:linear-gradient(135deg,#60a5fa,#3b82f6);color:#111}
input,select,textarea{background:rgba(0,0,0,.35);border:1px solid var(--line);color:var(--tx);border-radius:9px;padding:8px 10px;font:inherit;width:100%}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:8px 0}
.log{background:rgba(0,0,0,.4);border:1px solid var(--line);border-radius:12px;padding:10px;height:320px;overflow:auto;font:12px/1.6 ui-monospace,Consolas,monospace;white-space:pre-wrap}
.tag{font-size:10px;padding:2px 7px;border-radius:99px;background:rgba(255,138,31,.2);color:var(--p2);border:1px solid rgba(255,138,31,.4)}
.tag.b{background:rgba(96,165,250,.15);color:#93c5fd;border-color:rgba(96,165,250,.4)}
#login{max-width:380px;margin:12vh auto}
.hidden{display:none}
h2{font-size:15px;margin:16px 0 8px;color:var(--p2)}
.toast{position:fixed;bottom:18px;right:18px;background:#111;border:1px solid var(--p1);padding:10px 16px;border-radius:10px;font-weight:600;z-index:99;opacity:0;transition:.3s}
.toast.show{opacity:1}
@media(max-width:700px){.grid{grid-template-columns:1fr 1fr}}
</style></head><body>
<div id="login">
 <div class="card"><h3>Admin Login</h3>
  <div class="row"><input id="tok" type="password" placeholder="ADMIN_TOKEN" value="ludo-admin-2026"/></div>
  <button class="btn" style="width:100%" onclick="setTok()">Sign in</button>
 </div>
</div>
<div id="app" class="hidden">
<header>
 <div class="logo">🎲</div>
 <h1>LUDO NOVA <small>Game Server · Admin Control</small></h1>
 <div class="spacer"></div>
 <span id="stBadge" class="badge off">OFFLINE</span>
 <span id="clock" class="badge">—</span>
 <button class="btn r" onclick="shutdown()">⏻ Shutdown</button>
 <button class="btn b" onclick="restartSrv()">↻ Restart</button>
</header>
<nav id="nav">
 <button class="act" data-t="dash" onclick="tab(this)">Dashboard</button>
 <button data-t="rooms" onclick="tab(this)">Rooms</button>
 <button data-t="players" onclick="tab(this)">Players</button>
 <button data-t="game" onclick="tab(this)">Game Control</button>
 <button data-t="chat" onclick="tab(this)">Chat & Events</button>
 <button data-t="cfg" onclick="tab(this)">Config</button>
 <button data-t="logs" onclick="tab(this)">Logs / Metrics</button>
 <button data-t="maint" onclick="tab(this)">Maintenance</button>
</nav>
<main>
 <section id="dash">
  <div class="grid">
   <div class="card"><h3>Rooms</h3><div class="v" id="sRooms">0</div></div>
   <div class="card"><h3>Connected</h3><div class="v" id="sClients">0</div></div>
   <div class="card"><h3>Games live</h3><div class="v" id="sGames">0</div></div>
   <div class="card"><h3>Uptime</h3><div class="v" id="sUp">0m</div></div>
   <div class="card"><h3>Memory RSS</h3><div class="v" id="sMem">0MB</div></div>
   <div class="card"><h3>Msgs in/out</h3><div class="v" id="sMsg">0/0</div></div>
  </div>
  <h2>Quick actions</h2>
  <div class="row">
   <button class="btn" onclick="broadcastAll()">📣 Broadcast all</button>
   <button class="btn g" onclick="lockRooms(true)">🔒 Lock new rooms</button>
   <button class="btn g" onclick="lockRooms(false)">🔓 Unlock</button>
   <button class="btn b" onclick="refresh()">↻ Refresh</button>
   <button class="btn r" onclick="clearAllRooms()">Force close ALL rooms</button>
  </div>
  <div class="row"><input id="bcast" placeholder="Announcement to every player…"/><button class="btn" onclick="broadcastAll()">Send</button></div>
 </section>

 <section id="rooms" class="hidden">
  <h2>Room management</h2>
  <div class="row"><button class="btn" onclick="refresh()">↻ Refresh</button><button class="btn g" onclick="cfgSet({allowNewRooms:!window._cfg.allowNewRooms})">Toggle allow new rooms</button></div>
  <table id="roomTbl"><thead><tr><th>Room</th><th>Host</th><th>Players</th><th>State</th><th>Turn</th><th>Moves</th><th>Actions</th></tr></thead><tbody></tbody></table>
 </section>

 <section id="players" class="hidden">
  <h2>Player management</h2>
  <div class="row"><input id="banId" placeholder="Player id to ban…"/><button class="btn r" onclick="banPlayer()">Ban</button>
   <input id="kickRoom" placeholder="Room code to kick everyone…"/><button class="btn" onclick="kickRoom()">Kick room</button></div>
  <div id="banList" class="card" style="margin-top:8px"><h3>Banned ids</h3><div id="bans">—</div></div>
  <h2>All connected players</h2>
  <table id="playerTbl"><thead><tr><th>Room</th><th>Id</th><th>Name</th><th>Seat</th><th>Actions</th></tr></thead><tbody></tbody></table>
 </section>

 <section id="game" class="hidden">
  <h2>Game control (per room)</h2>
  <div class="row"><input id="gRoom" placeholder="Room code"/><button class="btn b" onclick="loadRoomDetail()">Load</button></div>
  <div id="gDetail" class="card hidden">
   <div class="row"><button class="btn" onclick="gAct('start')">▶ Start / Restart</button>
    <button class="btn" onclick="gAct('rematch')">🔁 Rematch</button>
    <button class="btn r" onclick="gAct('end')">⏹ End game</button>
    <button class="btn r" onclick="gAct('reset')">🧹 Reset state</button></div>
   <div class="row">
    <select id="gSeat"><option value="0">Seat 0</option><option value="1">Seat 1</option><option value="2">Seat 2</option><option value="3">Seat 3</option></select>
    <button class="btn g" onclick="gAct('forceTurn')">Force turn</button>
    <select id="gDice"><option>1</option><option>2</option><option>3</option><option>4</option><option>5</option><option>6</option></select>
    <button class="btn g" onclick="gAct('setDice')">Set next dice</button>
   </div>
   <div class="row">
    <button class="btn g" onclick="cfgPatch()">Apply rule changes →</button>
    <label><input type="checkbox" id="cThreeSix" onchange="cfgPatch()"> Three-six forfeit</label>
    <label><input type="checkbox" id="cAuto" onchange="cfgPatch()"> Autoplay humans</label>
    <label><input type="checkbox" id="cAiFill" onchange="cfgPatch()"> AI fill empty seats</label>
    <label><input type="checkbox" id="cVoice" onchange="cfgPatch()"> Voice relay</label>
   </div>
   <div class="row">AI speed <input id="cSpeed" type="range" min="250" max="2000" step="50" oninput="cfgPatch()" style="width:220px"/> <span id="cSpeedV"></span>
    Slow mode <input id="cSlow" type="range" min="0" max="5000" step="250" oninput="cfgPatch()" style="width:180px"/> <span id="cSlowV"></span></div>
  </div>
 </section>

 <section id="chat" class="hidden">
  <h2>Chat history</h2>
  <div class="row"><button class="btn g" onclick="loadChats()">↻</button><button class="btn r" onclick="act('chat/clear',{},loadChats)">Clear</button></div>
  <div class="log" id="chatLog"></div>
  <h2>Friend requests · mic · events</h2>
  <div class="row"><button class="btn g" onclick="loadEvents()">↻</button><button class="btn r" onclick="act('events/clear',{},loadEvents)">Clear</button></div>
  <div class="log" id="evLog"></div>
 </section>

 <section id="cfg" class="hidden">
  <h2>Server configuration</h2>
  <div class="card">
   <div class="row"><label style="width:230px">Max rooms</label><input id="cfMaxRooms" type="number"/></div>
   <div class="row"><label style="width:230px">Max players / room</label><input id="cfMaxP" type="number"/></div>
   <div class="row"><label style="width:230px">Admin token (change)</label><input id="cfToken" placeholder="new token — takes effect next start"/></div>
   <div class="row"><label style="width:230px">Allow new rooms</label><input id="cfAllow" type="checkbox"/></div>
   <div class="row"><label style="width:230px">Lock joins (no new players)</label><input id="cfLock" type="checkbox"/></div>
   <div class="row"><button class="btn" onclick="saveCfg()">💾 Save config</button><button class="btn g" onclick="refresh()">Reload</button></div>
  </div>
  <h2>Export</h2>
  <div class="row"><button class="btn b" onclick="exportState()">⬇ Export full state JSON</button></div>
 </section>

 <section id="logs" class="hidden">
  <h2>Live logs</h2>
  <div class="row"><button class="btn g" onclick="loadLogs()">↻</button></div>
  <div class="log" id="logLog"></div>
  <h2>Metrics</h2>
  <div class="grid">
   <div class="card"><h3>WS connect</h3><div class="v" id="mCon">0</div></div>
   <div class="card"><h3>WS close</h3><div class="v" id="mClo">0</div></div>
   <div class="card"><h3>Bytes in</h3><div class="v" id="mBi">0</div></div>
   <div class="card"><h3>Bytes out</h3><div class="v" id="mBo">0</div></div>
  </div>
  <h2>Top players by games</h2>
  <table id="topTbl"><thead><tr><th>Name</th><th>Games</th><th>Wins</th></tr></thead><tbody></tbody></table>
 </section>

 <section id="maint" class="hidden">
  <h2>Maintenance</h2>
  <div class="card">
   <div class="row"><label>Maintenance mode (broadcast banner + block new rooms)</label><input id="mOn" type="checkbox"/></div>
   <div class="row"><input id="mMsg" placeholder="Maintenance message to all players…"/></div>
   <div class="row"><button class="btn" onclick="saveMaint()">Apply</button>
    <button class="btn r" onclick="if(confirm('Stop accepting players?')) lockRooms(true)">Soft stop (lock joins)</button>
    <button class="btn r" onclick="if(confirm('Graceful shutdown — server process will exit?')) shutdown()">Hard shutdown</button></div>
  </div>
 </section>
</main></div>
<div class="toast" id="toast"></div>
<script>
let T=localStorage.getItem('ln_admin_tok')||'';
let window_ = window;
function $(id){return document.getElementById(id)}
function toast(m){const t=$('toast');t.textContent=m;t.classList.add('show');setTimeout(()=>t.classList.remove('show'),2200)}
async function api(p,m='GET',b){
 const r=await fetch('/api/admin/'+p,{method:m,headers:{'Content-Type':'application/json','X-Admin-Token':T},body:b?JSON.stringify(b):undefined});
 if(r.status===401){showLogin();throw new Error('auth')}
 return r.json();
}
function showLogin(){$('login').classList.remove('hidden');$('app').classList.add('hidden')}
function setTok(){T=$('tok').value;localStorage.setItem('ln_admin_tok',T);boot()}
function tab(el){document.querySelectorAll('nav button').forEach(b=>b.classList.remove('act'));el.classList.add('act');
 document.querySelectorAll('main section').forEach(s=>s.classList.add('hidden'));$(el.dataset.t).classList.remove('hidden');
 if(el.dataset.t==='chat'){loadChats();loadEvents()} if(el.dataset.t==='logs'){loadLogs()} if(el.dataset.t==='cfg'){loadCfg()}}
async function refresh(){
 try{
  const s=await api('status');
  if(s.ok===false){showLogin();return}
  $('stBadge').textContent=s.shuttingDown?'SHUTTING':'ONLINE';$('stBadge').className='badge '+(s.shuttingDown?'off':'on');
  $('sRooms').textContent=s.rooms;$('sClients').textContent=s.clients;$('sGames').textContent=s.games;
  $('sUp').textContent=Math.floor(s.uptime/60)+'m';$('sMem').textContent=Math.round(s.rss/1048576)+'MB';
  $('sMsg').textContent=s.msgIn+'/'+s.msgOut;$('clock').textContent=new Date().toLocaleTimeString();
  $('mCon').textContent=s.metrics.wsConnect;$('mClo').textContent=s.metrics.wsClose;
  $('mBi').textContent=(s.metrics.bytesIn/1024|0)+'KB';$('mBo').textContent=(s.metrics.bytesOut/1024|0)+'KB';
  const rl=await api('rooms');
  const tb=$('roomTbl').querySelector('tbody');tb.innerHTML='';
  rl.rooms.forEach(r=>{
   const tr=document.createElement('tr');
   tr.innerHTML='<td><b>'+r.code+'</b></td><td>'+r.host+'</td><td>'+r.players+'/'+r.max+'</td><td>'+(r.started?'LIVE':'lobby')+'</td><td>'+r.turn+'</td><td>'+r.moves+'</td>'+
   '<td><button class="btn" onclick="roomAct(\\''+r.code+'\\',\\'start\\')">Start</button>'+
   '<button class="btn g" onclick="roomAct(\\''+r.code+'\\',\\'rematch\\')">Re</button>'+
   '<button class="btn g" onclick="openGame(\\''+r.code+'\\')">Ctrl</button>'+
   '<button class="btn r" onclick="roomAct(\\''+r.code+'\\',\\'close\\',true)">Close</button></td>';
   tb.appendChild(tr);
  });
  const pl=await api('players');
  const pt=$('playerTbl').querySelector('tbody');pt.innerHTML='';
  pl.players.forEach(p=>{
   const tr=document.createElement('tr');
   tr.innerHTML='<td>'+p.room+'</td><td><span class="tag b">'+p.id.slice(0,10)+'</span></td><td>'+p.name+'</td><td>'+p.seat+'</td>'+
   '<td><button class="btn g" onclick="kickPlayer(\\''+p.room+'\\',\\''+p.id+'\\')">Kick</button>'+
   '<button class="btn r" onclick="banExact(\\''+p.id+'\\')">Ban</button></td>';
   pt.appendChild(tr);
  });
  const bn=await api('bans');$('bans').textContent=(bn.bans||[]).join(', ')||'none';
  const top=await api('top');const tt=$('topTbl').querySelector('tbody');tt.innerHTML='';
  (top.top||[]).forEach(t=>{const tr=document.createElement('tr');tr.innerHTML='<td>'+t.name+'</td><td>'+t.games+'</td><td>'+t.wins+'</td>';tt.appendChild(tr)});
 }catch(e){}
}
async function act(p,b,cb){const r=await api(p,'POST',b||{});toast(r.msg||r.error||'done');refresh();if(cb)cb()}
async function roomAct(code,a,confirmFirst){if(confirmFirst&&!confirm('Close room '+code+'?'))return;
 if(a==='close')act('room/close',{code});else act('room/'+a,{code})}
async function clearAllRooms(){if(!confirm('Close ALL rooms?'))return;act('rooms/close-all')}
async function broadcastAll(){const v=$('bcast').value.trim();if(!v)return;act('broadcast',{text:v});$('bcast').value=''}
async function lockRooms(v){act('config',{lockJoins:v})}
async function kickRoom(){const c=$('kickRoom').value.trim();if(!c)return;act('room/close',{code:c.toUpperCase()})}
async function banPlayer(){const id=$('banId').value.trim();if(!id)return;act('ban',{id})}
async function banExact(id){if(!confirm('Ban '+id+'?'))return;act('ban',{id})}
async function openGame(code){$('gRoom').value=code;document.querySelector('[data-t=game]').click();loadRoomDetail()}
async function loadRoomDetail(){
 const code=$('gRoom').value.trim().toUpperCase();if(!code)return;
 const d=await api('room/detail?code='+code);
 if(d.error){toast(d.error);return}
 $('gDetail').classList.remove('hidden');
 window._room=code;toast('Room '+code+' loaded');
}
function gAct(a){const code=window._room;if(!code)return;act('room/'+a,{code,seat:+$('gSeat').value,dice:+$('gDice').value})}
async function cfgPatch(){
 const b={threeSix:$('cThreeSix').checked,autoplayHumans:$('cAuto').checked,aiFill:$('cAiFill').checked,
  voiceRelay:$('cVoice').checked,aiSpeedMs:+$('cSpeed').value,slowModeMs:+$('cSlow').value};
 const r=await api('config','POST',b);window._cfg=r.config;syncCfg();toast('Config applied');
}
async function loadCfg(){
 const c=await api('config');window._cfg=c;syncCfg();
 $('cfMaxRooms').value=c.maxRooms;$('cfMaxP').value=c.maxPlayersPerRoom;$('cfAllow').checked=c.allowNewRooms;$('cfLock').checked=c.lockJoins;
}
function syncCfg(){const c=window._cfg||{};$('cThreeSix').checked=!!c.threeSix;$('cAuto').checked=!!c.autoplayHumans;
 $('cAiFill').checked=!!c.aiFill;$('cVoice').checked=!!c.voiceRelay;$('cSpeed').value=c.aiSpeedMs||700;$('cSpeedV').textContent=(c.aiSpeedMs||700)+'ms';
 $('cSlow').value=c.slowModeMs||0;$('cSlowV').textContent=(c.slowModeMs||0)+'ms'}
async function saveCfg(){
 const b={maxRooms:+$('cfMaxRooms').value,maxPlayersPerRoom:+$('cfMaxP').value,allowNewRooms:$('cfAllow').checked,lockJoins:$('cfLock').checked};
 const r=await api('config','POST',b);toast('Saved');if($('cfToken').value){toast('Token changes apply on restart');}
 window._cfg=r.config;syncCfg();
}
async function loadLogs(){const l=await api('logs');$('logLog').textContent=(l.logs||[]).map(e=>new Date(e.ts).toLocaleTimeString()+' ['+e.level+'] '+e.msg).join('\\n')||'empty'}
async function loadChats(){const c=await api('chats');$('chatLog').textContent=(c.chats||[]).map(e=>e.at+' '+e.room+' '+e.from+': '+e.text).join('\\n')||'empty'}
async function loadEvents(){const e=await api('events');$('evLog').textContent=(e.events||[]).map(x=>new Date(x.ts).toLocaleTimeString()+' '+x.type+' '+JSON.stringify({from:x.from||x.id,to:x.to||'',name:x.name||'',on:x.on,text:x.text||''})).join('\\n')||'empty'}
async function saveMaint(){act('maintenance',{on:$('mOn').checked,msg:$('mMsg').value})}
async function exportState(){const s=await api('export');const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([JSON.stringify(s,null,2)],{type:'application/json'}));a.download='ludo-nova-state.json';a.click()}
async function shutdown(){if(!confirm('Shutdown server now?'))return;act('shutdown');setTimeout(()=>{$('stBadge').textContent='OFFLINE';$('stBadge').className='badge off'},400)}
async function restartSrv(){if(!confirm('Restart server process?'))return;act('restart')}
setInterval(refresh,3000);
async function boot(){try{const s=await api('status');if(s.ok===false){showLogin();return}$('login').classList.add('hidden');$('app').classList.remove('hidden');loadCfg();refresh()}catch(e){showLogin()}}
boot();
</script></body></html>`;

const stats = new Map(); // "name" -> {games,wins}

function bumpStat(name, won) {
  const s = stats.get(name) || { games: 0, wins: 0 };
  s.games++;
  if (won) s.wins++;
  stats.set(name, s);
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  const p = u.pathname;

  if (p === "/health") { return json(res, 200, { ok: true, rooms: rooms.size, uptime: (Date.now() - STARTED) / 1000 }); }
  if (p === "/" || p === "/index.html") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    return res.end("Ludo Nova server. Admin panel: /admin\n");
  }
  if (p === "/admin" || p === "/admin/" || p === "/panel") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(PANEL_HTML);
  }

  if (!p.startsWith("/api/admin/")) { res.writeHead(404); return res.end(); }
  if (!auth(req)) return json(res, 401, { ok: false, error: "unauthorized" });

  const action = p.slice("/api/admin/".length);
  const q = u.searchParams;

  // 1 status
  if (action === "status" && req.method === "GET") {
    let clients = 0, games = 0;
    for (const r of rooms.values()) { clients += r.clients.size; if (r.started) games++; }
    return json(res, 200, {
      ok: true, shuttingDown, uptime: (Date.now() - STARTED) / 1000,
      rss: process.memoryUsage().rss, rooms: rooms.size, clients, games,
      msgIn: metrics.msgIn, msgOut: metrics.msgOut, metrics, token: "***",
      version: "1.0.0", node: process.version, host: os.hostname()
    });
  }
  // 2 rooms list
  if (action === "rooms" && req.method === "GET") {
    const list = [...rooms.values()].map(r => ({
      code: r.code, host: r.hostName, players: r.clients.size + 1, max: config.maxPlayersPerRoom,
      started: r.started, turn: r.state ? r.state.turn : -1, moves: r.state ? r.state.moves : 0,
      winner: r.state ? r.state.winner : -1, created: r.createdAt, locked: config.lockJoins
    }));
    return json(res, 200, { rooms: list });
  }
  if (action === "room/detail" && req.method === "GET") {
    const r = rooms.get(q.get("code") || "");
    if (!r) return json(res, 404, { error: "room not found" });
    return json(res, 200, { room: { code: r.code, host: r.hostName, started: r.started, state: r.state, clients: [...r.clients.values()].map(c => ({ id: c.id, name: c.name, seat: c.seat })) } });
  }
  // 3-9 room controls
  if (req.method === "POST") {
    const b = await body(req);
    if (action === "room/start") { const r = rooms.get(b.code); if (!r) return json(res, 404, { error: "no room" }); startRoomGame(r); maybeAi(r); return json(res, 200, { msg: "started" }); }
    if (action === "room/rematch") { const r = rooms.get(b.code); if (!r) return json(res, 404, { error: "no room" }); startRoomGame(r); maybeAi(r); return json(res, 200, { msg: "rematch" }); }
    if (action === "room/end") {
      const r = rooms.get(b.code); if (!r || !r.state) return json(res, 404, { error: "no room" });
      r.state.winner = -2; r.state.event = "Game ended by admin"; broadcastState(r);
      if (r.aiTimer) { clearTimeout(r.aiTimer); r.aiTimer = null; }
      return json(res, 200, { msg: "ended" });
    }
    if (action === "room/reset") {
      const r = rooms.get(b.code); if (!r) return json(res, 404, { error: "no room" });
      if (r.aiTimer) { clearTimeout(r.aiTimer); r.aiTimer = null; }
      r.started = false; r.state = null;
      broadcast(r, { t: "event", text: "Room reset by admin" });
      broadcastPeers(r);
      return json(res, 200, { msg: "reset" });
    }
    if (action === "room/close") { return json(res, 200, { msg: closeRoom(b.code, "admin close") ? "closed" : "not found" }); }
    if (action === "rooms/close-all") { [...rooms.keys()].forEach(c => closeRoom(c, "admin close-all")); return json(res, 200, { msg: "all closed" }); }
    if (action === "room/forceTurn") {
      const r = rooms.get(b.code); if (!r || !r.state) return json(res, 404, { error: "no room" });
      r.state.turn = Math.max(0, Math.min(3, b.seat | 0)); r.state.rolled = false; r.state.dice = 0;
      broadcastState(r); return json(res, 200, { msg: "turn forced" });
    }
    if (action === "room/setDice") {
      const r = rooms.get(b.code); if (!r || !r.state) return json(res, 404, { error: "no room" });
      r.state.forcedDice = Math.max(1, Math.min(6, b.dice | 0));
      return json(res, 200, { msg: "next dice = " + r.state.forcedDice });
    }
    // players
    if (action === "kick") {
      const r = rooms.get(b.code); const c = r && r.clients.get(b.id);
      if (c) { try { c.ws.close(4001, "kicked"); } catch (e) {} return json(res, 200, { msg: "kicked" }); }
      return json(res, 404, { error: "player not found" });
    }
    if (action === "ban") { bans.add(b.id); saveBans(); pushEvent("ban", { id: b.id }); log("warn", "BAN " + b.id);
      for (const r of rooms.values()) for (const [id, c] of r.clients) if (id === b.id) { try { c.ws.close(4003, "banned"); } catch (e) {} }
      return json(res, 200, { msg: "banned" }); }
    if (action === "unban") { bans.delete(b.id); saveBans(); return json(res, 200, { msg: "unbanned" }); }
    // broadcast
    if (action === "broadcast") {
      const text = String(b.text || "").slice(0, 300); if (!text) return json(res, 400, { error: "empty" });
      for (const r of rooms.values()) broadcast(r, { t: "chat", from: "📢 ADMIN", text });
      pushEvent("broadcast", { text }); log("info", "Broadcast: " + text);
      return json(res, 200, { msg: "broadcasted" });
    }
    // config
    if (action === "config") {
      const keys = ["allowNewRooms", "maxRooms", "maxPlayersPerRoom", "lockJoins", "aiFill", "aiSpeedMs", "autoplayHumans", "threeSix", "voiceRelay", "slowModeMs"];
      keys.forEach(k => { if (b[k] !== undefined) config[k] = b[k]; });
      for (const r of rooms.values()) if (r.state) r.state.threeSix = config.threeSix;
      log("info", "Config updated " + JSON.stringify(b));
      return json(res, 200, { config });
    }
    if (action === "maintenance") {
      config.maintenance = !!b.on;
      config.allowNewRooms = !b.on;
      if (b.msg) config.announcement = String(b.msg).slice(0, 300);
      for (const r of rooms.values()) broadcast(r, { t: "chat", from: "📢 SERVER", text: b.msg || (b.on ? "Maintenance mode ON" : "Maintenance ended") });
      log("warn", "Maintenance " + (b.on ? "ON" : "OFF"));
      return json(res, 200, { config });
    }
    if (action === "chat/clear") { chatHistory.length = 0; return json(res, 200, { msg: "cleared" }); }
    if (action === "events/clear") { events.length = 0; return json(res, 200, { msg: "cleared" }); }
    if (action === "restart") {
      log("warn", "Admin restart requested");
      res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ msg: "restarting" }));
      setTimeout(() => process.exit(0), 500); return;
    }
    if (action === "shutdown") {
      shuttingDown = true; log("warn", "Admin SHUTDOWN requested");
      res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ msg: "shutting down" }));
      setTimeout(() => {
        for (const r of rooms.values()) { try { broadcast(r, { t: "chat", from: "🛑 SERVER", text: "Server shutting down" }); } catch (e) {} closeRoom(r.code, "shutdown"); }
        try { server.close(); } catch (e) {}
        setTimeout(() => process.exit(0), 800);
      }, 300);
      return;
    }
  }

  // GET simple data
  if (action === "players" && req.method === "GET") {
    const list = [];
    for (const [code, r] of rooms) {
      list.push({ room: code, id: r.hostId, name: r.hostName + " (host)", seat: 0 });
      for (const [id, c] of r.clients) list.push({ room: code, id, name: c.name, seat: c.seat });
    }
    return json(res, 200, { players: list });
  }
  if (action === "bans") return json(res, 200, { bans: [...bans] });
  if (action === "logs") return json(res, 200, { logs: [...logs].slice(-200) });
  if (action === "events") return json(res, 200, { events: [...events].slice(-150) });
  if (action === "chats") return json(res, 200, { chats: chatHistory.slice(-150) });
  if (action === "config" && req.method === "GET") return json(res, 200, config);
  if (action === "top") {
    const top = [...stats.entries()].map(([name, s]) => ({ name, ...s })).sort((a, b) => b.wins - a.wins).slice(0, 10);
    return json(res, 200, { top });
  }
  if (action === "export") {
    const dump = {
      version: 1, ts: Date.now(), config, bans: [...bans], metrics,
      rooms: [...rooms.values()].map(r => ({ code: r.code, host: r.hostName, started: r.started, state: r.state })),
      stats: [...stats.entries()], logs: logs.slice(-100)
    };
    return json(res, 200, dump);
  }

  json(res, 404, { error: "unknown admin action: " + action });
});

// ---------------- WebSocket ----------------
const wss = new WebSocketServer({ server });

wss.on("connection", (ws) => {
  metrics.wsConnect++;
  let room = null, playerId = null;

  ws.on("message", (raw) => {
    metrics.msgIn++; metrics.bytesIn += raw.length;
    let o; try { o = JSON.parse(raw.toString()); } catch (e) { return; }
    const t = o.t;

    if (t === "hello") {
      playerId = String(o.id);
      if (bans.has(playerId)) { try { ws.send(JSON.stringify({ t: "chat", from: "🛑", text: "You are banned" })); ws.close(4003, "banned"); } catch (e) {} return; }
      if (config.lockJoins) { try { ws.send(JSON.stringify({ t: "chat", from: "🔒", text: "Joining locked by admin" })); ws.close(4002, "locked"); } catch (e) {} return; }
      const wantRoom = String(o.room && o.room !== "OPEN" ? o.room : "");
      let code = wantRoom ? wantRoom.toUpperCase().slice(0, 6) : "OPEN"; // default shared lobby
      if (rooms.has(code)) {
        room = rooms.get(code);
        if (room.clients.size + 1 >= config.maxPlayersPerRoom && room.started && !room.clients.has(playerId)) {
          ws.close(4004, "room full"); return;
        }
      } else {
        if (!config.allowNewRooms || rooms.size >= config.maxRooms) {
          try { ws.send(JSON.stringify({ t: "chat", from: "🛑", text: "Server not accepting rooms" })); } catch (e) {}
          ws.close(4005, "no rooms"); return;
        }
        if (!code) code = Math.random().toString(36).slice(2, 6).toUpperCase();
        room = makeRoom(code, playerId, o.name || "Host");
      }
      if (room.clients.has(playerId)) room.clients.delete(playerId);
      let seat = 1; const used = new Set([0, ...[...room.clients.values()].map(c => c.seat)]);
      while (used.has(seat) && seat < 3) seat++;
      room.clients.set(playerId, { ws, name: o.name || "Player", seat: Math.min(seat, 3), id: playerId });
      ws.send(JSON.stringify({ t: "welcome", seat: seatFor(room, playerId), room: room.code, host: room.hostName, hostId: room.hostId }));
      if (config.announcement) ws.send(JSON.stringify({ t: "chat", from: "📢 SERVER", text: config.announcement }));
      broadcastPeers(room);
      if (room.started && room.state) ws.send(JSON.stringify({ t: "state", state: room.state }));
      pushEvent("join", { room: room.code, id: playerId, name: o.name });
      log("info", `${o.name} joined ${room.code} seat ${seatFor(room, playerId)}`);
      return;
    }
    if (!room || !playerId) return;
    const seat = seatFor(room, playerId);

    switch (t) {
      case "start": if (config.maintenance) return; startRoomGame(room); maybeAi(room); break;
      case "roll":
        if (!room.started || !room.state) {
          if (config.maintenance || !config.allowNewRooms) return;
          startRoomGame(room); // auto-start when someone rolls in lobby
        }
        if (room.state.turn !== seat || room.state.rolled || room.state.winner >= 0) return;
        if (config.slowModeMs && Date.now() - room.lastMsgAt < config.slowModeMs) return;
        room.lastMsgAt = Date.now();
        rollDice(room.state); broadcastState(room); maybeAi(room);
        break;
      case "move": {
        if (!room.started || !room.state) return;
        if (room.state.turn !== seat || !room.state.rolled || room.state.winner >= 0) return;
        const mv = legalMoves(room.state).find(m => m.token === o.token);
        if (!mv) return;
        const extra = applyMove(room.state, mv);
        if (room.state.winner >= 0 && room.state.winner < 4) {
          const p = room.state.players[room.state.winner];
          if (p) bumpStat(p.name, true);
        }
        broadcastState(room); maybeAi(room);
        break;
      }
      case "rematch": startRoomGame(room); maybeAi(room); break;
      case "friend_req": case "friend_acc": case "friend_dec": {
        const target = room.clients.get(String(o.to));
        pushEvent(t, { from: playerId, to: o.to, name: o.fromName });
        if (target) try { target.ws.send(JSON.stringify({ t, from: playerId, fromName: o.fromName || "" })); } catch (e) {}
        break;
      }
      case "chat": {
        const from = room.clients.get(playerId)?.name || "?";
        const text = String(o.text || "").slice(0, 300);
        chatHistory.push({ at: new Date().toLocaleTimeString(), room: room.code, from, text });
        if (chatHistory.length > 500) chatHistory.shift();
        broadcast(room, { t: "chat", from, text });
        break;
      }
      case "mic":
        pushEvent("mic", { id: playerId, on: !!o.on });
        broadcast(room, { t: "mic", id: playerId, on: !!o.on });
        break;
      case "audio":
        if (!config.voiceRelay) return;
        broadcast(room, { t: "audio", id: playerId, data: String(o.data || "") });
        break;
    }
  });

  ws.on("close", () => {
    metrics.wsClose++;
    if (room && playerId) {
      room.clients.delete(playerId);
      pushEvent("leave", { room: room.code, id: playerId });
      broadcastPeers(room);
      if (room.clients.size === 0 && rooms.size > 60) closeRoom(room.code, "idle cleanup");
    }
  });
});

server.listen(PORT, () => log("info", `Ludo Nova server on :${PORT} · admin http://localhost:${PORT}/admin · token ${ADMIN_TOKEN === "ludo-admin-2026" ? "(default)" : "(custom)"}`));
process.on("SIGTERM", () => { log("warn", "SIGTERM"); process.exit(0); });
