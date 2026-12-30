// حروف الغلابة — realtime room server (Cloudflare Durable Objects).
// Authoritative game state. The answer text NEVER reaches this server:
// the host client keeps it locally. The question text is stripped for
// players always, and for the big-screen display unless the host enabled it.

const ALLOWED_ORIGINS = new Set([
  "https://hrof-alglabh.marwanbarbood.com",
  "https://marwanywr3-lab.github.io",
]);
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const MAX_PLAYERS = 60;
const ROOM_TTL_MS = 12 * 60 * 60 * 1000;
const LETTERS = "ابتثجحخدذرزسشصضطظعغفقكلمنهوي".split("");

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  let allowed = "";
  if (ALLOWED_ORIGINS.has(origin)) allowed = origin;
  else if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) allowed = origin;
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Accept, X-Host-Token, X-Player-Id, X-Player-Token",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (allowed) headers["Access-Control-Allow-Origin"] = allowed;
  return headers;
}
function json(request, data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders(request), "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}
function errorJson(request, status, code, message) {
  return json(request, { ok: false, error: code, message }, status);
}
function randomInt(min, max) {
  const range = max - min + 1;
  const limit = Math.floor(0x100000000 / range) * range;
  const values = new Uint32Array(1);
  do crypto.getRandomValues(values); while (values[0] >= limit);
  return min + (values[0] % range);
}
function randomCode() {
  const bytes = new Uint8Array(5);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}
function randomToken(bytes = 24) {
  const raw = new Uint8Array(bytes);
  crypto.getRandomValues(raw);
  let binary = "";
  for (const b of raw) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function sha256(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text || "")));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function cleanText(value, max) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}
function shuffle(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(0, i);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
async function readJson(request) {
  const text = await request.text();
  if (text.length > 32768) throw Object.assign(new Error("too large"), { status: 413, code: "too_large" });
  if (!text.trim()) return {};
  try { return JSON.parse(text); }
  catch { throw Object.assign(new Error("bad json"), { status: 400, code: "bad_json" }); }
}

// ---- hex board logic (odd rows shifted right by half a cell) ----
function neighbors(idx, n) {
  const r = Math.floor(idx / n), c = idx % n;
  const deltas = r % 2 === 1
    ? [[-1, 0], [1, 0], [0, -1], [1, -1], [0, 1], [1, 1]]
    : [[-1, 0], [1, 0], [-1, -1], [0, -1], [-1, 1], [0, 1]];
  const out = [];
  for (const [dc, dr] of deltas) {
    const cc = c + dc, rr = r + dr;
    if (cc >= 0 && cc < n && rr >= 0 && rr < n) out.push(rr * n + cc);
  }
  return out;
}
// Returns winning path (array of cell indexes) or null.
// horizontal team connects col 0 <-> col n-1; vertical connects row 0 <-> row n-1.
function findWinPath(owners, n, team, horizontal) {
  const starts = [], isGoal = (idx) => horizontal ? idx % n === n - 1 : Math.floor(idx / n) === n - 1;
  for (let i = 0; i < n; i++) {
    const idx = horizontal ? i * n : i;
    if (owners[idx] === team) starts.push(idx);
  }
  const prev = new Map();
  const queue = [];
  for (const s of starts) { prev.set(s, -1); queue.push(s); }
  while (queue.length) {
    const cur = queue.shift();
    if (isGoal(cur)) {
      const path = [];
      let x = cur;
      while (x !== -1) { path.push(x); x = prev.get(x); }
      return path.reverse();
    }
    for (const nb of neighbors(cur, n)) {
      if (owners[nb] === team && !prev.has(nb)) { prev.set(nb, cur); queue.push(nb); }
    }
  }
  return null;
}

function freshGame(settings) {
  return {
    phase: "lobby", // lobby | playing | roundEnd | matchEnd
    round: 0,
    scores: { A: 0, B: 0 },
    horizTeam: "A",
    boardSize: settings.boardSize,
    letters: [],
    owners: [],
    turn: null, // {cell, letter, question, qid, answering, deadline}
    lastResult: null, // {type:'correct'|'wrong'|'roundWin'|'matchWin', team, cell, at, seq}
    winPath: [],
    roundWinner: null,
    matchWinner: null,
    usedQids: [],
    seq: 0,
  };
}
function newBoard(game) {
  const n = game.boardSize;
  game.letters = shuffle(LETTERS).slice(0, n * n);
  game.owners = Array(n * n).fill(null);
  game.turn = null;
  game.winPath = [];
  game.roundWinner = null;
}

function freshRoom(code, hostTokenHash) {
  const now = Date.now();
  const settings = { boardSize: 5, rounds: 3, timerSec: 10, showQ: false, difficulty: "mixed" };
  return {
    code, hostTokenHash, createdAt: now, updatedAt: now, closed: false, version: 1,
    settings,
    teams: { A: { name: "الفريق النعناعي" }, B: { name: "الفريق المرجاني" } },
    players: [],
    game: freshGame(settings),
    snapshots: [],
  };
}

export class HuroofRoom {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.room = null; }
  async load() {
    if (!this.room) this.room = (await this.ctx.storage.get("room")) || null;
    return this.room;
  }
  async save() {
    this.room.updatedAt = Date.now();
    this.room.version = (this.room.version || 0) + 1;
    await this.ctx.storage.put("room", this.room);
    if (this.ctx.storage.setAlarm) {
      try { await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS); } catch {}
    }
    this.broadcast();
  }
  async alarm() {
    const room = await this.load();
    if (!room) return;
    if (Date.now() - room.updatedAt >= ROOM_TTL_MS) {
      for (const ws of this.sockets()) { try { ws.close(1001, "room expired"); } catch {} }
      await this.ctx.storage.deleteAll();
      this.room = null;
    } else if (this.ctx.storage.setAlarm) {
      await this.ctx.storage.setAlarm(room.updatedAt + ROOM_TTL_MS);
    }
  }
  sockets() { try { return this.ctx.getWebSockets ? this.ctx.getWebSockets() : []; } catch { return []; } }
  displayCount() {
    let n = 0;
    for (const ws of this.sockets()) if (this.attachment(ws).role === "display") n++;
    if (n === 0 && this.displaySeen && Date.now() - this.displaySeen < 6000) n = 1; // polling display
    return n;
  }
  attachment(ws) { try { return ws.deserializeAttachment() || {}; } catch { return {}; } }

  // State as seen by a role. Question text: host always; display only if
  // settings.showQ; players NEVER. Answer is never stored server-side.
  viewFor(role) {
    const r = this.room;
    const g = JSON.parse(JSON.stringify(r.game));
    if (g.turn) {
      const canSeeQ = role === "host" || (role === "display" && r.settings.showQ);
      if (!canSeeQ) g.turn.question = "";
    }
    const online = new Set();
    let hosts = 0;
    for (const ws of this.sockets()) {
      const a = this.attachment(ws);
      if (a.role === "player" && a.playerId) online.add(a.playerId);
      if (a.role === "host") hosts++;
    }
    const displays = this.displayCount();
    return {
      code: r.code, version: r.version, closed: r.closed, displays, hosts,
      settings: r.settings, teams: r.teams,
      players: r.players.map((p) => ({ id: p.id, name: p.name, team: p.team, online: online.has(p.id) })),
      game: g,
      serverNow: Date.now(),
    };
  }
  broadcast() {
    for (const ws of this.sockets()) {
      try {
        const a = this.attachment(ws);
        ws.send(JSON.stringify({ type: "state", state: this.viewFor(a.role || "player") }));
      } catch {}
    }
  }

  async isHost(request, body) {
    const token = request.headers.get("X-Host-Token") || body?.hostToken || "";
    if (!token || !this.room) return false;
    return (await sha256(token)) === this.room.hostTokenHash;
  }
  async playerFrom(request, body) {
    const id = request.headers.get("X-Player-Id") || body?.playerId || "";
    const token = request.headers.get("X-Player-Token") || body?.playerToken || "";
    const p = this.room?.players.find((x) => x.id === id);
    if (!p || !token) return null;
    return (await sha256(token)) === p.tokenHash ? p : null;
  }

  snapshot() {
    const r = this.room;
    r.snapshots.push(JSON.parse(JSON.stringify({ game: r.game, settings: r.settings, teams: r.teams })));
    if (r.snapshots.length > 12) r.snapshots.shift();
  }

  // ---- host actions ----
  hostAction(action, body) {
    const r = this.room, g = r.game;
    const fail = (msg) => { throw Object.assign(new Error(msg), { status: 400, code: "bad_action" }); };
    switch (action) {
      case "settings": {
        const s = body.settings || {};
        if ([4, 5, 6].includes(s.boardSize)) { r.settings.boardSize = s.boardSize; if (g.phase === "lobby") g.boardSize = s.boardSize; }
        if ([1, 3, 5].includes(s.rounds)) r.settings.rounds = s.rounds;
        if (Number.isFinite(s.timerSec)) r.settings.timerSec = Math.min(60, Math.max(3, Math.round(s.timerSec)));
        if (typeof s.showQ === "boolean") r.settings.showQ = s.showQ && this.displayCount() > 0; // unavailable without a big screen
        if (["easy", "mixed", "hard"].includes(s.difficulty)) r.settings.difficulty = s.difficulty;
        break;
      }
      case "teams": {
        if (body.A) r.teams.A.name = cleanText(body.A, 24) || r.teams.A.name;
        if (body.B) r.teams.B.name = cleanText(body.B, 24) || r.teams.B.name;
        break;
      }
      case "startMatch": {
        r.snapshots = [];
        Object.assign(g, freshGame(r.settings));
        g.phase = "playing"; g.round = 1;
        g.horizTeam = Math.random() < 0.5 ? "A" : "B";
        newBoard(g);
        g.lastResult = { type: "matchStart", at: Date.now(), seq: ++g.seq };
        break;
      }
      case "pickCell": {
        if (g.phase !== "playing") fail("not playing");
        const cell = body.cell | 0;
        if (cell < 0 || cell >= g.letters.length || g.owners[cell]) fail("bad cell");
        const qid = cleanText(body.qid, 40);
        if (qid && !g.usedQids.includes(qid)) g.usedQids.push(qid);
        g.turn = {
          cell, letter: g.letters[cell],
          question: cleanText(body.question, 300), qid,
          answering: null, deadline: null,
        };
        break;
      }
      case "swapQuestion": {
        if (!g.turn) fail("no turn");
        const qid = cleanText(body.qid, 40);
        if (qid && !g.usedQids.includes(qid)) g.usedQids.push(qid);
        g.turn.question = cleanText(body.question, 300);
        g.turn.qid = qid;
        g.turn.answering = null; g.turn.deadline = null;
        break;
      }
      case "setAnswering": {
        if (!g.turn) fail("no turn");
        g.turn.answering = body.team === "B" ? "B" : body.team === "A" ? "A" : null;
        break;
      }
      case "startTimer": {
        if (!g.turn) fail("no turn");
        g.turn.deadline = Date.now() + r.settings.timerSec * 1000;
        break;
      }
      case "stopTimer": if (g.turn) g.turn.deadline = null; break;
      case "judge": {
        if (!g.turn) fail("no turn");
        const team = body.team === "B" ? "B" : body.team === "A" ? "A" : g.turn.answering;
        if (body.correct && !team) fail("choose the answering team");
        this.snapshot();
        const cell = g.turn.cell;
        if (body.correct) {
          g.owners[cell] = team;
          g.lastResult = { type: "correct", team, cell, at: Date.now(), seq: ++g.seq };
          const path = findWinPath(g.owners, g.boardSize, team, g.horizTeam === team);
          g.turn = null;
          if (path) {
            g.winPath = path;
            g.roundWinner = team;
            g.scores[team]++;
            const need = Math.floor(r.settings.rounds / 2) + 1;
            if (g.scores[team] >= need || g.round >= r.settings.rounds) {
              g.phase = "matchEnd";
              g.matchWinner = g.scores.A === g.scores.B ? team : (g.scores.A > g.scores.B ? "A" : "B");
              g.lastResult = { type: "matchWin", team: g.matchWinner, cell, at: Date.now(), seq: ++g.seq };
            } else {
              g.phase = "roundEnd";
              g.lastResult = { type: "roundWin", team, cell, at: Date.now(), seq: ++g.seq };
            }
          }
        } else {
          // wrong: cell stays open; host may retry, swap question, or skip
          g.lastResult = { type: "wrong", team: team || null, cell, at: Date.now(), seq: ++g.seq };
          g.turn.answering = null; g.turn.deadline = null;
        }
        break;
      }
      case "skipCell": g.turn = null; break;
      case "undo": {
        const snap = r.snapshots.pop();
        if (!snap) fail("nothing to undo");
        r.game = snap.game; r.settings = snap.settings; r.teams = snap.teams;
        break;
      }
      case "nextRound": {
        if (g.phase !== "roundEnd") fail("not round end");
        g.round++;
        g.horizTeam = g.horizTeam === "A" ? "B" : "A";
        g.boardSize = r.settings.boardSize;
        g.phase = "playing";
        newBoard(g);
        g.lastResult = { type: "roundStart", at: Date.now(), seq: ++g.seq };
        break;
      }
      case "endMatch": {
        g.phase = "matchEnd";
        g.matchWinner = g.scores.A === g.scores.B ? (g.roundWinner || "A") : (g.scores.A > g.scores.B ? "A" : "B");
        g.turn = null;
        g.lastResult = { type: "matchWin", team: g.matchWinner, at: Date.now(), seq: ++g.seq };
        break;
      }
      case "toLobby": {
        Object.assign(g, freshGame(r.settings));
        break;
      }
      case "kick": {
        r.players = r.players.filter((p) => p.id !== body.playerId);
        break;
      }
      case "closeRoom": r.closed = true; break;
      default: fail("unknown action");
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean); // rooms/:code/...
    const sub = parts[2] || "";
    try {
      if (sub === "create" && request.method === "POST") {
        if (await this.load()) return errorJson(request, 409, "exists", "الغرفة موجودة");
        const body = await readJson(request);
        const hostToken = randomToken();
        this.room = freshRoom(parts[1], await sha256(hostToken));
        if (body.teams) {
          if (body.teams.A) this.room.teams.A.name = cleanText(body.teams.A, 24) || this.room.teams.A.name;
          if (body.teams.B) this.room.teams.B.name = cleanText(body.teams.B, 24) || this.room.teams.B.name;
        }
        if (body.settings) this.hostAction("settings", { settings: body.settings });
        await this.save();
        return json(request, { ok: true, code: this.room.code, hostToken, state: this.viewFor("host") });
      }

      const room = await this.load();
      if (!room) return errorJson(request, 404, "no_room", "الغرفة غير موجودة");
      if (room.closed && sub !== "state") return errorJson(request, 410, "closed", "الغرفة مقفلة");

      if (sub === "join" && request.method === "POST") {
        const body = await readJson(request);
        const name = cleanText(body.name, 24);
        const team = body.team === "B" ? "B" : "A";
        if (!name) return errorJson(request, 400, "name", "اكتب اسمك");
        if (room.players.length >= MAX_PLAYERS) return errorJson(request, 409, "full", "الغرفة ممتلئة");
        const playerToken = randomToken();
        const player = { id: randomToken(9), name, team, tokenHash: await sha256(playerToken), lastSeen: Date.now() };
        room.players.push(player);
        await this.save();
        return json(request, { ok: true, playerId: player.id, playerToken, state: this.viewFor("player") });
      }

      if (sub === "state" && request.method === "GET") {
        const roleParam = url.searchParams.get("role") || "player";
        let role = "player";
        if (roleParam === "host" && await this.isHost(request, null)) role = "host";
        else if (roleParam === "display") {
          role = "display";
          const wasStale = !this.displaySeen || Date.now() - this.displaySeen >= 6000;
          this.displaySeen = Date.now();
          if (wasStale) this.broadcast();
        }
        return json(request, { ok: true, state: this.viewFor(role) });
      }

      if (sub === "action" && request.method === "POST") {
        const body = await readJson(request);
        const action = String(body.action || "");
        if (action === "setTeam") {
          const player = await this.playerFrom(request, body);
          if (!player) return errorJson(request, 401, "auth", "غير مصرّح");
          player.team = body.team === "B" ? "B" : "A";
          await this.save();
          return json(request, { ok: true, state: this.viewFor("player") });
        }
        // everything else is host-only
        if (!await this.isHost(request, body)) return errorJson(request, 401, "auth", "رابط المقدم غير صحيح");
        this.hostAction(action, body);
        await this.save();
        return json(request, { ok: true, state: this.viewFor("host") });
      }

      if (sub === "ws") {
        if (request.headers.get("Upgrade") !== "websocket") return errorJson(request, 426, "upgrade", "websocket required");
        const roleParam = url.searchParams.get("role") || "player";
        let role = "player", playerId = null;
        if (roleParam === "host") {
          const token = url.searchParams.get("hostToken") || "";
          if ((await sha256(token)) !== room.hostTokenHash) return errorJson(request, 401, "auth", "رابط المقدم غير صحيح");
          role = "host";
        } else if (roleParam === "display") {
          role = "display";
        } else {
          const p = await this.playerFrom(request, {
            playerId: url.searchParams.get("playerId"),
            playerToken: url.searchParams.get("playerToken"),
          });
          if (!p) return errorJson(request, 401, "auth", "غير مصرّح");
          playerId = p.id;
          p.lastSeen = Date.now();
        }
        const pair = new WebSocketPair();
        const [client, server] = Object.values(pair);
        this.ctx.acceptWebSocket(server);
        server.serializeAttachment({ role, playerId });
        server.send(JSON.stringify({ type: "state", state: this.viewFor(role) }));
        return new Response(null, { status: 101, webSocket: client });
      }

      return errorJson(request, 404, "not_found", "غير موجود");
    } catch (e) {
      return errorJson(request, e.status || 500, e.code || "error", e.message || "خطأ");
    }
  }

  async webSocketMessage(ws, message) {
    try {
      const data = JSON.parse(String(message));
      if (data.type === "ping") ws.send(JSON.stringify({ type: "pong", serverNow: Date.now() }));
    } catch {}
  }
  async webSocketClose() { this.broadcast(); }
  async webSocketError() {}
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request) });
    if (url.pathname === "/health" || url.pathname === "/") {
      return json(request, { ok: true, service: "huroof-alghalaba-api", time: Date.now() });
    }
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] === "rooms" && request.method === "POST" && parts.length === 1) {
      // create with a fresh code; retry a few times on collision
      const bodyText = await request.text();
      for (let attempt = 0; attempt < 6; attempt++) {
        const code = randomCode();
        const stub = env.HUROOF_ROOMS.get(env.HUROOF_ROOMS.idFromName(code));
        const res = await stub.fetch(new Request(new URL(`/rooms/${code}/create`, url), {
          method: "POST",
          headers: request.headers,
          body: bodyText,
        }));
        if (res.status !== 409) return res;
      }
      return errorJson(request, 503, "busy", "حاول مرة ثانية");
    }
    if (parts[0] === "rooms" && parts[1]) {
      const code = parts[1].toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
      if (!code) return errorJson(request, 400, "code", "رمز غير صحيح");
      const stub = env.HUROOF_ROOMS.get(env.HUROOF_ROOMS.idFromName(code));
      const target = new URL(url);
      target.pathname = `/rooms/${code}/${parts.slice(2).join("/")}`;
      return stub.fetch(new Request(target, request));
    }
    return errorJson(request, 404, "not_found", "غير موجود");
  },
};
