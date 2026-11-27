/**
 * 弈道 · 中国象棋 Cloudflare Workers + Durable Objects 免费版联机后端
 * 功能：随机匹配大厅（XiangqiLobby）+ 权威对局房间（XiangqiRoom）
 * 支持：WebSocket Hibernation、权威局时/步时计钟（Alarm 超时判负）、快捷短语、活跃观战大厅列表、断线重连、互发悔棋/提和/认输/换边重开
 */

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

const CLOCK_PRESETS = {
  unlimited: { initialMs: 0, stepMs: 0, label: "不限时" },
  "5_30": { initialMs: 5 * 60 * 1000, stepMs: 30 * 1000, label: "5分+30秒" },
  "10_60": { initialMs: 10 * 60 * 1000, stepMs: 60 * 1000, label: "10分+60秒" },
  "20_90": { initialMs: 20 * 60 * 1000, stepMs: 90 * 1000, label: "20分+90秒" }
};

const VALID_PHRASE_IDS = new Set([
  "hello", "nice", "think", "hurry", "slip",
  "danger", "gg", "rematch", "draw_peace", "thanks"
]);

function normalizeClockMode(raw) {
  return raw && Object.prototype.hasOwnProperty.call(CLOCK_PRESETS, raw) ? raw : "10_60";
}

function createClockState(mode = "10_60") {
  const m = normalizeClockMode(mode);
  const preset = CLOCK_PRESETS[m];
  return {
    mode: m,
    initialMs: preset.initialMs,
    stepMs: preset.stepMs,
    redRemainingMs: preset.initialMs,
    blackRemainingMs: preset.initialMs,
    activeSide: 0,
    turnStartedAt: 0,
    running: false
  };
}

function genRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "CF";
  for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

function isClosedSocket(ws) {
  return typeof ws.readyState === "number" && (ws.readyState === 2 || ws.readyState === 3);
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    // Health check endpoint
    if (url.pathname === "/" || url.pathname === "/health") {
      return new Response(
        JSON.stringify({ ok: true, service: "xiangqi-multiplayer", engine: "Cloudflare Workers + Durable Objects" }),
        { headers: { "Content-Type": "application/json", ...CORS_HEADERS } }
      );
    }

    // Public active rooms list for spectator lobby (proxied through /ws/rooms for Pages Service Binding)
    if (url.pathname === "/ws/rooms" && request.method === "GET") {
      const id = env.LOBBY.idFromName("global-lobby");
      const stub = env.LOBBY.get(id);
      const resp = await stub.fetch(new Request("https://lobby/internal/rooms"));
      const text = await resp.text();
      return new Response(text, {
        status: resp.status,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          ...CORS_HEADERS
        }
      });
    }

    // WebSocket: Random Matchmaking Lobby (/ws/lobby)
    if (url.pathname === "/ws/lobby") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected WebSocket", { status: 426, headers: CORS_HEADERS });
      }
      const id = env.LOBBY.idFromName("global-lobby");
      const stub = env.LOBBY.get(id);
      return stub.fetch(request);
    }

    // WebSocket: Specific Game Room (/ws/room/:code)
    const roomMatch = url.pathname.match(/^\/ws\/room\/([A-Za-z0-9_-]{4,16})$/);
    if (roomMatch) {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected WebSocket", { status: 426, headers: CORS_HEADERS });
      }
      const roomCode = roomMatch[1].toUpperCase();
      const id = env.ROOM.idFromName(roomCode);
      const stub = env.ROOM.get(id);
      return stub.fetch(request);
    }

    return new Response("Not Found", { status: 404, headers: CORS_HEADERS });
  }
};

// =============================================================================
// 1. XiangqiLobby Durable Object (Random Matchmaking + Volatile Spectator Index)
// =============================================================================
export class XiangqiLobby {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.activeRooms = new Map(); // Volatile in-memory index (0 SQLite writes)
  }

  pruneRooms(now) {
    for (const [code, info] of this.activeRooms.entries()) {
      const age = now - (info.updatedAt || 0);
      if (age > 15 * 60 * 1000 || (info.gameOver && age > 3 * 60 * 1000)) {
        this.activeRooms.delete(code);
      }
    }
  }

  countWaitingSockets(excludeWs = null) {
    let waiting = 0;
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excludeWs || isClosedSocket(ws)) continue;
      const att = ws.deserializeAttachment() || {};
      if (!att.matched) waiting++;
    }
    return waiting;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const now = Date.now();

    if (url.pathname === "/internal/room-update" && request.method === "POST") {
      try {
        const body = await request.json();
        const code = String(body.roomCode || "").toUpperCase();
        if (code) {
          const empty = !body.redOnline && !body.blackOnline && (body.spectators || 0) === 0;
          if (body.delete || !body.isPublic || empty) {
            this.activeRooms.delete(code);
          } else {
            this.activeRooms.set(code, {
              roomCode: code,
              clockMode: normalizeClockMode(body.clockMode),
              moveCount: body.moveCount | 0,
              redOnline: !!body.redOnline,
              blackOnline: !!body.blackOnline,
              spectators: body.spectators | 0,
              gameOver: !!body.gameOver,
              updatedAt: now
            });
          }
        }
      } catch (_) {}
      return new Response(JSON.stringify({ ok: true }), {
        headers: { "Content-Type": "application/json" }
      });
    }

    if (url.pathname === "/internal/rooms") {
      this.pruneRooms(now);
      const rooms = Array.from(this.activeRooms.values())
        .sort((a, b) => {
          if (a.gameOver !== b.gameOver) return a.gameOver ? 1 : -1;
          const aBoth = a.redOnline && a.blackOnline ? 1 : 0;
          const bBoth = b.redOnline && b.blackOnline ? 1 : 0;
          if (aBoth !== bBoth) return bBoth - aBoth;
          if (a.spectators !== b.spectators) return b.spectators - a.spectators;
          if (a.moveCount !== b.moveCount) return b.moveCount - a.moveCount;
          return b.updatedAt - a.updatedAt;
        })
        .slice(0, 30);

      return new Response(
        JSON.stringify({
          ok: true,
          serverNow: now,
          waiting: this.countWaitingSockets(),
          rooms
        }),
        { headers: { "Content-Type": "application/json" } }
      );
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const token = url.searchParams.get("token") || crypto.randomUUID();
    const clockMode = normalizeClockMode(url.searchParams.get("clock"));

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ token, matched: false, clockMode, joinedAt: now });

    return new Response(null, { status: 101, webSocket: client });
  }

  tryMatch(excludeWs = null) {
    const sockets = this.ctx.getWebSockets();
    const buckets = new Map();
    for (const ws of sockets) {
      if (ws === excludeWs || isClosedSocket(ws)) continue;
      const att = ws.deserializeAttachment() || {};
      if (!att.matched) {
        const mode = normalizeClockMode(att.clockMode);
        if (!buckets.has(mode)) buckets.set(mode, []);
        buckets.get(mode).push(ws);
      }
    }

    // Pair players inside each clockMode bucket (never server-close right after matched for iOS 15 Safari!)
    for (const [mode, waiting] of buckets.entries()) {
      while (waiting.length >= 2) {
        const ws1 = waiting.shift();
        const ws2 = waiting.shift();
        const att1 = ws1.deserializeAttachment() || {};
        const att2 = ws2.deserializeAttachment() || {};
        att1.matched = true;
        att2.matched = true;
        ws1.serializeAttachment(att1);
        ws2.serializeAttachment(att2);

        const roomCode = genRoomCode();
        const redFirst = Math.random() < 0.5;
        try { ws1.send(JSON.stringify({ type: "matched", roomCode, preferredSide: redFirst ? 0 : 1, clockMode: mode })); } catch (_) {}
        try { ws2.send(JSON.stringify({ type: "matched", roomCode, preferredSide: redFirst ? 1 : 0, clockMode: mode })); } catch (_) {}
      }
    }

    // Broadcast remaining queue status per bucket
    let totalWaiting = 0;
    for (const waiting of buckets.values()) totalWaiting += waiting.length;
    for (const [mode, waiting] of buckets.entries()) {
      for (const ws of waiting) {
        try {
          ws.send(JSON.stringify({
            type: "queue_status",
            waiting: waiting.length,
            totalWaiting,
            clockMode: mode
          }));
        } catch (_) {}
      }
    }
  }

  async webSocketMessage(ws, message) {
    try {
      const msg = JSON.parse(message);
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "join_queue") {
        this.tryMatch();
      } else if (msg.type === "ping") {
        ws.send(JSON.stringify({ type: "pong" }));
      }
    } catch (_) {}
  }

  async webSocketClose(ws) {
    try { ws.close(); } catch (_) {}
    this.tryMatch(ws);
  }

  async webSocketError(ws) {
    try { ws.close(); } catch (_) {}
    this.tryMatch(ws);
  }
}

// =============================================================================
// 2. XiangqiRoom Durable Object (Authoritative Room + Clocks + Chat + Spectators)
// =============================================================================
export class XiangqiRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.stateLoaded = false;
    this.roomState = this.createEmptyState();
  }

  createEmptyState() {
    return {
      roomCode: "",
      isPublic: true,
      redToken: null,
      blackToken: null,
      moves: [],     // Array of { from, to }
      gameOver: false,
      result: null,  // { winnerSide, title, reason, timeoutSide? }
      clock: createClockState("10_60")
    };
  }

  async ensureLoaded() {
    if (this.stateLoaded) return;
    const saved = await this.ctx.storage.get("roomState");
    if (saved) {
      this.roomState = Object.assign(this.createEmptyState(), saved);
      if (!saved.clock) {
        this.roomState.clock = createClockState("unlimited");
      } else {
        this.roomState.clock = Object.assign(createClockState(saved.clock.mode), saved.clock);
      }
    }
    this.stateLoaded = true;
  }

  isTimedMode() {
    return !!(this.roomState.clock && this.roomState.clock.initialMs > 0);
  }

  settleClock(now, applyDeduction = false) {
    const c = this.roomState.clock;
    if (!this.isTimedMode() || !c.running || this.roomState.gameOver) {
      return { timedOut: false };
    }
    const side = c.activeSide;
    const elapsed = Math.max(0, now - (c.turnStartedAt || now));
    const remTotal = side === 0 ? c.redRemainingMs : c.blackRemainingMs;
    const stepExceeded = c.stepMs > 0 && elapsed >= c.stepMs;
    const totalExceeded = elapsed >= remTotal;

    if (stepExceeded || totalExceeded) {
      if (totalExceeded) {
        if (side === 0) c.redRemainingMs = 0;
        else c.blackRemainingMs = 0;
      } else {
        const deduct = Math.min(remTotal, c.stepMs);
        if (side === 0) c.redRemainingMs = Math.max(0, remTotal - deduct);
        else c.blackRemainingMs = Math.max(0, remTotal - deduct);
      }
      c.running = false;
      this.roomState.gameOver = true;
      const winner = side ^ 1;
      const sideLabel = side === 0 ? "红方" : "黑方";
      const totalReason = totalExceeded && (!stepExceeded || remTotal <= c.stepMs);
      this.roomState.result = {
        winnerSide: winner,
        title: winner === 0 ? "红方获胜" : "黑方获胜",
        reason: `${sideLabel}${totalReason ? "局时用尽" : "步时超时"}判负！`,
        timeoutSide: side
      };
      return { timedOut: true, result: this.roomState.result };
    }

    if (applyDeduction) {
      const nextRem = Math.max(0, remTotal - elapsed);
      if (side === 0) c.redRemainingMs = nextRem;
      else c.blackRemainingMs = nextRem;
      c.activeSide = side ^ 1;
      c.turnStartedAt = now;
    }
    return { timedOut: false };
  }

  async scheduleCleanup() {
    const c = this.roomState.clock;
    if (c && c.running && !this.roomState.gameOver && this.isTimedMode()) {
      const remTotal = c.activeSide === 0 ? c.redRemainingMs : c.blackRemainingMs;
      const waitMs = c.stepMs > 0 ? Math.min(remTotal, c.stepMs) : remTotal;
      const fireAt = (c.turnStartedAt || Date.now()) + Math.max(200, waitMs) + 350;
      await this.ctx.storage.setAlarm(fireAt);
      return;
    }
    // 棋局进行中保留 24 小时无操作自动清理；已结束棋局 2 小时后自动清理
    const ttlMs = this.roomState.gameOver ? (2 * 60 * 60 * 1000) : (24 * 60 * 60 * 1000);
    await this.ctx.storage.setAlarm(Date.now() + ttlMs);
  }

  async saveState() {
    await this.ctx.storage.put("roomState", this.roomState);
    await this.scheduleCleanup();
  }

  reportToLobby(forceDelete = false, presenceOverride = null) {
    if (!this.env || !this.env.LOBBY || !this.roomState.roomCode) return;
    const p = presenceOverride || this.countConnectedPlayers();
    const payload = {
      roomCode: this.roomState.roomCode,
      isPublic: !!this.roomState.isPublic,
      clockMode: this.roomState.clock ? this.roomState.clock.mode : "10_60",
      moveCount: this.roomState.moves.length,
      redOnline: p.redOnline,
      blackOnline: p.blackOnline,
      spectators: p.spectators,
      gameOver: this.roomState.gameOver,
      delete: !!forceDelete
    };
    const promise = (async () => {
      try {
        const id = this.env.LOBBY.idFromName("global-lobby");
        const stub = this.env.LOBBY.get(id);
        await stub.fetch(new Request("https://lobby/internal/room-update", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        }));
      } catch (_) {}
    })();
    if (typeof this.ctx.waitUntil === "function") {
      this.ctx.waitUntil(promise);
    }
  }

  async alarm() {
    await this.ensureLoaded();
    const now = Date.now();
    if (this.roomState.clock && this.roomState.clock.running && !this.roomState.gameOver && this.isTimedMode()) {
      const settled = this.settleClock(now, false);
      if (settled.timedOut) {
        await this.saveState();
        this.broadcast({
          type: "game_over",
          result: settled.result,
          clock: this.roomState.clock,
          serverNow: now
        });
        this.reportToLobby(false);
        return;
      }
      await this.scheduleCleanup();
      return;
    }

    // 若仍有玩家或观众在线，则顺延清理时间；否则彻底清空该房间全部持久化数据
    if (this.ctx.getWebSockets().length > 0) {
      await this.scheduleCleanup();
      return;
    }
    this.reportToLobby(true, { redOnline: false, blackOnline: false, spectators: 0 });
    this.roomState = this.createEmptyState();
    this.stateLoaded = false;
    await this.ctx.storage.deleteAll();
  }

  broadcast(payload, excludeWs = null) {
    const str = JSON.stringify(payload);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excludeWs || isClosedSocket(ws)) continue;
      try { ws.send(str); } catch (_) {}
    }
  }

  countConnectedPlayers(excludeWs = null) {
    let redOnline = false, blackOnline = false, spectators = 0;
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excludeWs || isClosedSocket(ws)) continue;
      const att = ws.deserializeAttachment() || {};
      if (att.role === 0) redOnline = true;
      else if (att.role === 1) blackOnline = true;
      else spectators++;
    }
    return { redOnline, blackOnline, spectators };
  }

  async fetch(request) {
    await this.ensureLoaded();
    const url = new URL(request.url);
    const now = Date.now();

    const roomMatch = url.pathname.match(/^\/ws\/room\/([A-Za-z0-9_-]{4,16})$/);
    if (roomMatch && !this.roomState.roomCode) {
      this.roomState.roomCode = roomMatch[1].toUpperCase();
    }

    // Initialize clock & visibility only when room is brand new (both seats unbound)
    const isFreshRoom = !this.roomState.redToken && !this.roomState.blackToken && this.roomState.moves.length === 0;
    if (isFreshRoom) {
      const reqClock = url.searchParams.get("clock");
      if (reqClock) this.roomState.clock = createClockState(reqClock);
      const reqPublic = url.searchParams.get("public");
      if (reqPublic === "0") this.roomState.isPublic = false;
      else if (reqPublic === "1") this.roomState.isPublic = true;
    }

    const token = url.searchParams.get("token") || crypto.randomUUID();
    const pref = parseInt(url.searchParams.get("side") ?? "-1", 10); // 0=Red, 1=Black, -1=auto
    const forceSpectate = url.searchParams.get("spectate") === "1";

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // Check if an ongoing clock already timed out before this join
    const preSettle = this.settleClock(now, false);
    if (preSettle.timedOut) {
      this.broadcast({
        type: "game_over",
        result: preSettle.result,
        clock: this.roomState.clock,
        serverNow: now
      });
    }

    // Check who is currently online BEFORE assigning role
    const currentPresence = this.countConnectedPlayers();

    let role = -1;
    if (!forceSpectate) {
      if (this.roomState.redToken === token) {
        role = currentPresence.redOnline ? -1 : 0;
      } else if (this.roomState.blackToken === token) {
        role = currentPresence.blackOnline ? -1 : 1;
      } else if (pref === 0 && !this.roomState.redToken) {
        this.roomState.redToken = token;
        role = 0;
      } else if (pref === 1 && !this.roomState.blackToken) {
        this.roomState.blackToken = token;
        role = 1;
      } else if (!this.roomState.redToken) {
        this.roomState.redToken = token;
        role = 0;
      } else if (!this.roomState.blackToken) {
        this.roomState.blackToken = token;
        role = 1;
      }
    }

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ token, role, lastChatAt: 0 });

    const presence = this.countConnectedPlayers();

    // Start clock as soon as both players are seated & online
    if (presence.redOnline && presence.blackOnline && !this.roomState.gameOver && this.isTimedMode() && !this.roomState.clock.running) {
      this.roomState.clock.running = true;
      this.roomState.clock.activeSide = this.roomState.moves.length & 1;
      this.roomState.clock.turnStartedAt = now;
    }

    await this.saveState();
    this.reportToLobby(false, presence);

    server.send(JSON.stringify({
      type: "room_sync",
      role,
      moves: this.roomState.moves,
      gameOver: this.roomState.gameOver,
      result: this.roomState.result,
      presence,
      clock: this.roomState.clock,
      serverNow: now,
      isPublic: !!this.roomState.isPublic
    }));

    this.broadcast({
      type: "presence",
      presence,
      clock: this.roomState.clock,
      serverNow: now
    }, server);

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    await this.ensureLoaded();
    const att = ws.deserializeAttachment() || {};
    let msg;
    try { msg = JSON.parse(raw); } catch (_) { return; }
    if (!msg || typeof msg !== "object") return;
    const now = Date.now();

    if (msg.type === "ping") {
      ws.send(JSON.stringify({ type: "pong", serverNow: now }));
      return;
    }

    if (msg.type === "claim_timeout") {
      const settled = this.settleClock(now, false);
      if (settled.timedOut) {
        await this.saveState();
        this.broadcast({
          type: "game_over",
          result: settled.result,
          clock: this.roomState.clock,
          serverNow: now
        });
        this.reportToLobby(false);
      } else {
        ws.send(JSON.stringify({ type: "clock_sync", clock: this.roomState.clock, serverNow: now }));
      }
      return;
    }

    // Spectators cannot send game-mutating or player-chat messages
    if (att.role !== 0 && att.role !== 1) return;

    if (msg.type === "chat") {
      const phraseId = String(msg.phraseId || "");
      if (!VALID_PHRASE_IDS.has(phraseId)) return;
      if (now - (att.lastChatAt || 0) < 2500) return;
      att.lastChatAt = now;
      ws.serializeAttachment(att);
      this.broadcast({ type: "chat", fromSide: att.role, phraseId, ts: now }, ws);
      return;
    }

    if (msg.type === "move") {
      if (this.roomState.gameOver) return;
      const preSettle = this.settleClock(now, false);
      if (preSettle.timedOut) {
        await this.saveState();
        this.broadcast({
          type: "game_over",
          result: preSettle.result,
          clock: this.roomState.clock,
          serverNow: now
        });
        this.reportToLobby(false);
        return;
      }

      const expectedTurn = this.roomState.moves.length & 1; // 0=Red, 1=Black
      if (att.role !== expectedTurn) return;
      const from = msg.from | 0, to = msg.to | 0;
      if (from < 0 || from >= 90 || to < 0 || to >= 90 || from === to) return;

      this.roomState.moves.push({ from, to });
      this.settleClock(now, true);
      await this.saveState();
      if ((this.roomState.moves.length & 1) === 0) {
        this.reportToLobby(false);
      }

      this.broadcast({
        type: "move",
        from,
        to,
        side: att.role,
        clock: this.roomState.clock,
        serverNow: now
      }, ws);

      try {
        ws.send(JSON.stringify({
          type: "clock_sync",
          clock: this.roomState.clock,
          serverNow: now
        }));
      } catch (_) {}
    } else if (msg.type === "game_end") {
      if (this.roomState.gameOver) return;
      const winnerSide = msg.winnerSide | 0;
      if (winnerSide !== -1 && winnerSide !== 0 && winnerSide !== 1) return;
      const title = String(msg.title || "").slice(0, 32);
      const reason = String(msg.reason || "").slice(0, 80);
      if (!title) return;
      this.roomState.gameOver = true;
      this.roomState.result = { winnerSide, title, reason };
      if (this.roomState.clock) this.roomState.clock.running = false;
      await this.saveState();
      this.reportToLobby(false);
    } else if (msg.type === "undo_req") {
      const plies = Math.max(1, Math.min(2, msg.plies | 0));
      if (this.roomState.moves.length < plies) return;
      this.broadcast({ type: "undo_req", plies, fromSide: att.role }, ws);
    } else if (msg.type === "undo_res") {
      if (msg.accepted) {
        const plies = Math.max(1, Math.min(2, msg.plies | 0));
        for (let i = 0; i < plies && this.roomState.moves.length > 0; i++) {
          this.roomState.moves.pop();
        }
        this.roomState.gameOver = false;
        this.roomState.result = null;
        const p = this.countConnectedPlayers();
        if (this.roomState.clock) {
          this.roomState.clock.activeSide = this.roomState.moves.length & 1;
          if (this.isTimedMode() && p.redOnline && p.blackOnline) {
            this.roomState.clock.running = true;
            this.roomState.clock.turnStartedAt = now;
          }
        }
        await this.saveState();
        this.reportToLobby(false, p);
      }
      this.broadcast({
        type: "undo_res",
        accepted: !!msg.accepted,
        plies: msg.plies | 0,
        clock: this.roomState.clock,
        serverNow: now
      });
    } else if (msg.type === "draw_offer") {
      this.broadcast({ type: "draw_offer", fromSide: att.role }, ws);
    } else if (msg.type === "draw_res") {
      if (msg.accepted) {
        this.roomState.gameOver = true;
        this.roomState.result = { winnerSide: -1, title: "双方和棋", reason: "双方协议和棋。" };
        if (this.roomState.clock) this.roomState.clock.running = false;
        await this.saveState();
        this.reportToLobby(false);
      }
      this.broadcast({ type: "draw_res", accepted: !!msg.accepted });
    } else if (msg.type === "resign") {
      if (this.roomState.gameOver) return;
      const winner = att.role ^ 1;
      this.roomState.gameOver = true;
      this.roomState.result = {
        winnerSide: winner,
        title: winner === 0 ? "红方获胜" : "黑方获胜",
        reason: (att.role === 0 ? "红方" : "黑方") + "主动认输！"
      };
      if (this.roomState.clock) this.roomState.clock.running = false;
      await this.saveState();
      this.reportToLobby(false);
      this.broadcast({ type: "resign", side: att.role }, ws);
    } else if (msg.type === "rematch_req") {
      this.broadcast({ type: "rematch_req", fromSide: att.role }, ws);
    } else if (msg.type === "rematch_res") {
      if (msg.accepted) {
        const tmp = this.roomState.redToken;
        this.roomState.redToken = this.roomState.blackToken;
        this.roomState.blackToken = tmp;
        this.roomState.moves = [];
        this.roomState.gameOver = false;
        this.roomState.result = null;
        const prevMode = this.roomState.clock ? this.roomState.clock.mode : "10_60";
        this.roomState.clock = createClockState(prevMode);

        // Update websocket attachments BEFORE counting presence
        for (const sock of this.ctx.getWebSockets()) {
          if (isClosedSocket(sock)) continue;
          const sa = sock.deserializeAttachment() || {};
          if (sa.token === this.roomState.redToken) sa.role = 0;
          else if (sa.token === this.roomState.blackToken) sa.role = 1;
          else sa.role = -1;
          sock.serializeAttachment(sa);
        }

        const presence = this.countConnectedPlayers();
        if (presence.redOnline && presence.blackOnline && this.isTimedMode()) {
          this.roomState.clock.running = true;
          this.roomState.clock.activeSide = 0;
          this.roomState.clock.turnStartedAt = now;
        }
        await this.saveState();
        this.reportToLobby(false, presence);

        for (const sock of this.ctx.getWebSockets()) {
          if (isClosedSocket(sock)) continue;
          const sa = sock.deserializeAttachment() || {};
          try {
            sock.send(JSON.stringify({
              type: "room_sync",
              role: sa.role,
              moves: [],
              gameOver: false,
              result: null,
              presence,
              clock: this.roomState.clock,
              serverNow: now,
              isPublic: !!this.roomState.isPublic,
              rematchStarted: true
            }));
          } catch (_) {}
        }
      } else {
        this.broadcast({ type: "rematch_res", accepted: false }, ws);
      }
    }
  }

  async webSocketClose(ws) {
    try { ws.close(); } catch (_) {}
    const presence = this.countConnectedPlayers(ws);
    this.broadcast({
      type: "presence",
      presence,
      clock: this.roomState.clock,
      serverNow: Date.now()
    }, ws);
    await this.scheduleCleanup();
    this.reportToLobby(false, presence);
  }

  async webSocketError(ws) {
    try { ws.close(); } catch (_) {}
    const presence = this.countConnectedPlayers(ws);
    this.broadcast({
      type: "presence",
      presence,
      clock: this.roomState.clock,
      serverNow: Date.now()
    }, ws);
    await this.scheduleCleanup();
    this.reportToLobby(false, presence);
  }
}
