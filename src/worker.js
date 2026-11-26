/**
 * 弈道 · 中国象棋 Cloudflare Workers + Durable Objects 免费版联机后端
 * 功能：随机匹配大厅（XiangqiLobby）+ 权威对局房间（XiangqiRoom）
 * 支持：WebSocket Hibernation（空闲零时长计费）、断线重连、棋谱状态恢复、观战、互发悔棋/提和/认输/换边重开
 */

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

function genRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "CF";
  for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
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
// 1. XiangqiLobby Durable Object (Random Matchmaking Queue)
// =============================================================================
export class XiangqiLobby {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const url = new URL(request.url);
    const token = url.searchParams.get("token") || crypto.randomUUID();

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ token, matched: false, joinedAt: Date.now() });

    return new Response(null, { status: 101, webSocket: client });
  }

  tryMatch() {
    const sockets = this.ctx.getWebSockets();
    const waiting = [];
    for (const ws of sockets) {
      const att = ws.deserializeAttachment() || {};
      if (!att.matched) waiting.push(ws);
    }

    // Pair two players as soon as 2+ are waiting (do NOT prematurely close on server; let iOS Safari receive 'matched' first!)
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
      try { ws1.send(JSON.stringify({ type: "matched", roomCode, preferredSide: redFirst ? 0 : 1 })); } catch (_) {}
      try { ws2.send(JSON.stringify({ type: "matched", roomCode, preferredSide: redFirst ? 1 : 0 })); } catch (_) {}
    }

    // Broadcast remaining queue status
    for (const ws of waiting) {
      try {
        ws.send(JSON.stringify({ type: "queue_status", waiting: waiting.length }));
      } catch (_) {}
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
  }
}

// =============================================================================
// 2. XiangqiRoom Durable Object (Authoritative Room + Reconnect + Spectators)
// =============================================================================
export class XiangqiRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.stateLoaded = false;
    this.roomState = {
      redToken: null,
      blackToken: null,
      moves: [],     // Array of { from, to }
      gameOver: false,
      result: null   // { winnerSide, title, reason }
    };
  }

  async ensureLoaded() {
    if (this.stateLoaded) return;
    const saved = await this.ctx.storage.get("roomState");
    if (saved) this.roomState = saved;
    this.stateLoaded = true;
  }

  async scheduleCleanup() {
    // 棋局进行中保留 24 小时无操作自动清理；已结束棋局 2 小时后自动清理
    const ttlMs = this.roomState.gameOver ? (2 * 60 * 60 * 1000) : (24 * 60 * 60 * 1000);
    await this.ctx.storage.setAlarm(Date.now() + ttlMs);
  }

  async saveState() {
    await this.ctx.storage.put("roomState", this.roomState);
    await this.scheduleCleanup();
  }

  async alarm() {
    // 若仍有玩家或观众在线，则顺延清理时间；否则彻底清空该房间全部持久化数据
    if (this.ctx.getWebSockets().length > 0) {
      await this.scheduleCleanup();
      return;
    }
    this.roomState = { redToken: null, blackToken: null, moves: [], gameOver: false, result: null };
    this.stateLoaded = false;
    await this.ctx.storage.deleteAll();
  }

  broadcast(payload, excludeWs = null) {
    const str = JSON.stringify(payload);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excludeWs) continue;
      try { ws.send(str); } catch (_) {}
    }
  }

  countConnectedPlayers() {
    let redOnline = false, blackOnline = false, spectators = 0;
    for (const ws of this.ctx.getWebSockets()) {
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
    const token = url.searchParams.get("token") || crypto.randomUUID();
    const pref = parseInt(url.searchParams.get("side") ?? "-1", 10); // 0=Red, 1=Black, -1=auto
    const forceSpectate = url.searchParams.get("spectate") === "1";

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // Check who is currently online BEFORE assigning role
    const currentPresence = this.countConnectedPlayers();

    // Assign role:
    // - Explicit spectate=1 -> Spectator (-1)
    // - Matching redToken/blackToken AND that seat is offline -> Reconnect as Red(0)/Black(1)
    // - Matching token while seat is ALREADY online in another tab -> Spectator (-1)
    // - Empty seat -> take Red/Black
    // - Both seats already bound to other tokens -> Spectator (-1)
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

    await this.saveState();

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ token, role });

    const presence = this.countConnectedPlayers();

    // Send full room snapshot immediately (enables instant reconnect & spectating!)
    server.send(JSON.stringify({
      type: "room_sync",
      role,
      moves: this.roomState.moves,
      gameOver: this.roomState.gameOver,
      result: this.roomState.result,
      presence
    }));

    // Notify others of presence update
    this.broadcast({ type: "presence", presence }, server);

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    await this.ensureLoaded();
    const att = ws.deserializeAttachment() || {};
    let msg;
    try { msg = JSON.parse(raw); } catch (_) { return; }
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "ping") {
      ws.send(JSON.stringify({ type: "pong" }));
      return;
    }

    // Spectators cannot send game-mutating messages
    if (att.role !== 0 && att.role !== 1) return;

    if (msg.type === "move") {
      if (this.roomState.gameOver) return;
      const expectedTurn = this.roomState.moves.length & 1; // 0=Red, 1=Black
      if (att.role !== expectedTurn) return;
      const from = msg.from | 0, to = msg.to | 0;
      if (from < 0 || from >= 90 || to < 0 || to >= 90 || from === to) return;

      this.roomState.moves.push({ from, to });
      await this.saveState();
      this.broadcast({ type: "move", from, to, side: att.role }, ws);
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
        await this.saveState();
      }
      this.broadcast({ type: "undo_res", accepted: !!msg.accepted, plies: msg.plies | 0 }, ws);
    } else if (msg.type === "draw_offer") {
      this.broadcast({ type: "draw_offer", fromSide: att.role }, ws);
    } else if (msg.type === "draw_res") {
      if (msg.accepted) {
        this.roomState.gameOver = true;
        this.roomState.result = { winnerSide: -1, title: "双方和棋", reason: "双方协议和棋。" };
        await this.saveState();
      }
      this.broadcast({ type: "draw_res", accepted: !!msg.accepted }, ws);
    } else if (msg.type === "resign") {
      const winner = att.role ^ 1;
      this.roomState.gameOver = true;
      this.roomState.result = {
        winnerSide: winner,
        title: winner === 0 ? "红方获胜" : "黑方获胜",
        reason: (att.role === 0 ? "红方" : "黑方") + "主动认输！"
      };
      await this.saveState();
      this.broadcast({ type: "resign", side: att.role }, ws);
    } else if (msg.type === "rematch_req") {
      this.broadcast({ type: "rematch_req", fromSide: att.role }, ws);
    } else if (msg.type === "rematch_res") {
      if (msg.accepted) {
        // Swap Red and Black tokens!
        const tmp = this.roomState.redToken;
        this.roomState.redToken = this.roomState.blackToken;
        this.roomState.blackToken = tmp;
        this.roomState.moves = [];
        this.roomState.gameOver = false;
        this.roomState.result = null;
        await this.saveState();

        // Update websocket attachments and broadcast fresh roles
        for (const sock of this.ctx.getWebSockets()) {
          const sa = sock.deserializeAttachment() || {};
          if (sa.token === this.roomState.redToken) sa.role = 0;
          else if (sa.token === this.roomState.blackToken) sa.role = 1;
          else sa.role = -1;
          sock.serializeAttachment(sa);
          sock.send(JSON.stringify({
            type: "room_sync",
            role: sa.role,
            moves: [],
            gameOver: false,
            result: null,
            presence: this.countConnectedPlayers(),
            rematchStarted: true
          }));
        }
      } else {
        this.broadcast({ type: "rematch_res", accepted: false }, ws);
      }
    }
  }

  async webSocketClose(ws) {
    try { ws.close(); } catch (_) {}
    const presence = this.countConnectedPlayers();
    this.broadcast({ type: "presence", presence }, ws);
    await this.scheduleCleanup();
  }
}
