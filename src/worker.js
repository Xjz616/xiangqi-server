/**
 * 弈道 · 中国象棋 Cloudflare Workers + Durable Objects 免费版联机后端
 * 功能：随机匹配大厅（XiangqiLobby）+ 权威对局房间（XiangqiRoom）
 * 支持：WebSocket Hibernation、权威局时/步时计钟（Alarm 超时判负）、快捷短语、活跃观战大厅列表、断线重连、互发悔棋/提和/认输/换边重开
 */

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization"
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

    // Track visit & check IP ban
    if (url.pathname === "/ws/track" && request.method === "POST") {
      let body = {};
      try { body = await request.json(); } catch (_) {}
      const ip = getClientIP(request);
      const geo = getClientGeo(request);
      const adminStub = env.ADMIN.get(env.ADMIN.idFromName("global-admin"));
      return proxyJson(adminStub, "https://admin/internal/track", "POST", {
        ip,
        geo,
        device: String(body.device || "unknown").slice(0, 16),
        mode: String(body.mode || "ai").slice(0, 16)
      });
    }

    // Replay snapshot save & load
    if (url.pathname === "/ws/replay" && request.method === "POST") {
      const rawText = await request.text();
      if (rawText.length > 32768) {
        return jsonResp({ ok: false, error: "棋谱过大" }, 413);
      }
      const adminStub = env.ADMIN.get(env.ADMIN.idFromName("global-admin"));
      return proxyRawJson(adminStub, "https://admin/internal/replay", "POST", rawText);
    }
    const replayMatch = url.pathname.match(/^\/ws\/replay\/([A-Za-z0-9_-]{4,16})$/);
    if (replayMatch && request.method === "GET") {
      const adminStub = env.ADMIN.get(env.ADMIN.idFromName("global-admin"));
      return proxyJson(adminStub, `https://admin/internal/replay/${replayMatch[1]}`, "GET");
    }

    // Player profile & Elo leaderboard
    if (url.pathname === "/ws/profile" && (request.method === "GET" || request.method === "POST")) {
      const adminStub = env.ADMIN.get(env.ADMIN.idFromName("global-admin"));
      if (request.method === "GET") {
        const token = url.searchParams.get("token") || "";
        return proxyJson(adminStub, `https://admin/internal/profile?token=${encodeURIComponent(token)}`, "GET");
      }
      const bodyText = await request.text();
      return proxyRawJson(adminStub, "https://admin/internal/profile", "POST", bodyText);
    }
    if (url.pathname === "/ws/leaderboard" && request.method === "GET") {
      const adminStub = env.ADMIN.get(env.ADMIN.idFromName("global-admin"));
      return proxyJson(adminStub, "https://admin/internal/leaderboard", "GET");
    }

    // Admin login
    if (url.pathname === "/ws/admin/login" && request.method === "POST") {
      if (!env.ADMIN_PASSWORD) {
        return jsonResp({ ok: false, error: "服务端未配置 ADMIN_PASSWORD Secret" }, 503);
      }
      let body = {};
      try { body = await request.json(); } catch (_) {}
      const pwd = String(body.password || "");
      if (!pwd || !timingSafeEqualStr(pwd, String(env.ADMIN_PASSWORD))) {
        return jsonResp({ ok: false, error: "管理员密码错误" }, 401);
      }
      const token = await signAdminToken(String(env.ADMIN_PASSWORD));
      return jsonResp({ ok: true, token, expiresInSec: 12 * 3600 });
    }

    // Protected Admin endpoints
    if (url.pathname.startsWith("/ws/admin/")) {
      if (!env.ADMIN_PASSWORD) {
        return jsonResp({ ok: false, error: "服务端未配置 ADMIN_PASSWORD Secret" }, 503);
      }
      const auth = request.headers.get("Authorization") || "";
      const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      const valid = await verifyAdminToken(bearer, String(env.ADMIN_PASSWORD));
      if (!valid) {
        return jsonResp({ ok: false, error: "未授权或登录已过期" }, 401);
      }

      const adminStub = env.ADMIN.get(env.ADMIN.idFromName("global-admin"));
      if (url.pathname === "/ws/admin/overview" && request.method === "GET") {
        const lobbyStub = env.LOBBY.get(env.LOBBY.idFromName("global-lobby"));
        const [adminResp, lobbyResp] = await Promise.all([
          adminStub.fetch(new Request("https://admin/internal/overview")),
          lobbyStub.fetch(new Request("https://lobby/internal/admin-rooms"))
        ]);
        const adminData = await adminResp.json();
        const lobbyData = await lobbyResp.json();
        return jsonResp({
          ok: true,
          serverNow: Date.now(),
          ...adminData,
          waiting: lobbyData.waiting || 0,
          activeRooms: lobbyData.rooms || []
        });
      }

      if (url.pathname === "/ws/admin/ban" && (request.method === "POST" || request.method === "DELETE")) {
        const bodyText = await request.text();
        let parsed = {};
        try { parsed = JSON.parse(bodyText || "{}"); } catch (_) {}
        if (request.method === "POST" && parsed.roomCode && !parsed.ip) {
          const code = String(parsed.roomCode).toUpperCase();
          const roomStub = env.ROOM.get(env.ROOM.idFromName(code));
          return proxyJson(roomStub, "https://room/internal/force-close", "POST", { reason: "管理员强制关闭房间" });
        }
        return proxyRawJson(adminStub, `https://admin/internal/ban${url.search}`, request.method, bodyText);
      }

      if (url.pathname === "/ws/admin/room/close" && request.method === "POST") {
        let body = {};
        try { body = await request.json(); } catch (_) {}
        const code = String(body.roomCode || "").toUpperCase();
        if (!code) return jsonResp({ ok: false, error: "缺少 roomCode" }, 400);
        const roomStub = env.ROOM.get(env.ROOM.idFromName(code));
        return proxyJson(roomStub, "https://room/internal/force-close", "POST", { reason: "该房间已被管理员关闭" });
      }

      return jsonResp({ ok: false, error: "Not Found" }, 404);
    }

    // WebSocket: Random Matchmaking Lobby (/ws/lobby)
    if (url.pathname === "/ws/lobby") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected WebSocket", { status: 426, headers: CORS_HEADERS });
      }
      if (await isIpBanned(env, getClientIP(request))) {
        return new Response("Forbidden", { status: 403, headers: CORS_HEADERS });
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
      if (await isIpBanned(env, getClientIP(request))) {
        return new Response("Forbidden", { status: 403, headers: CORS_HEADERS });
      }
      const roomCode = roomMatch[1].toUpperCase();
      const id = env.ROOM.idFromName(roomCode);
      const stub = env.ROOM.get(id);
      return stub.fetch(request);
    }

    return new Response("Not Found", { status: 404, headers: CORS_HEADERS });
  }
};

function jsonResp(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS_HEADERS }
  });
}

async function proxyJson(stub, targetUrl, method = "GET", bodyObj = null) {
  const init = { method, headers: { "Content-Type": "application/json" } };
  if (bodyObj !== null && method !== "GET") init.body = JSON.stringify(bodyObj);
  const resp = await stub.fetch(new Request(targetUrl, init));
  const text = await resp.text();
  return new Response(text, {
    status: resp.status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS_HEADERS }
  });
}

async function proxyRawJson(stub, targetUrl, method, rawText) {
  const resp = await stub.fetch(new Request(targetUrl, {
    method,
    headers: { "Content-Type": "application/json" },
    body: rawText
  }));
  const text = await resp.text();
  return new Response(text, {
    status: resp.status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS_HEADERS }
  });
}

function getClientIP(request) {
  const cfIp = request.headers.get("CF-Connecting-IP");
  if (cfIp) return cfIp.trim().slice(0, 64);
  const xff = request.headers.get("X-Forwarded-For");
  if (xff) return xff.split(",")[0].trim().slice(0, 64);
  return "0.0.0.0";
}

function getClientGeo(request) {
  const cf = request.cf || {};
  return {
    country: String(cf.country || "").slice(0, 8),
    region: String(cf.region || "").slice(0, 48),
    city: String(cf.city || "").slice(0, 48),
    lat: typeof cf.latitude === "number" ? cf.latitude : (parseFloat(cf.latitude) || 0),
    lon: typeof cf.longitude === "number" ? cf.longitude : (parseFloat(cf.longitude) || 0),
    asn: cf.asn ? Number(cf.asn) : 0
  };
}

function timingSafeEqualStr(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hmacHex(secret, msg) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(msg));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, "0")).join("");
}

async function signAdminToken(secret) {
  const exp = Date.now() + 12 * 3600 * 1000;
  const payload = String(exp);
  const sig = await hmacHex(secret, payload);
  return `${payload}.${sig}`;
}

async function verifyAdminToken(token, secret) {
  if (!token || !secret) return false;
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  const exp = parseInt(parts[0], 10);
  if (!Number.isFinite(exp) || Date.now() > exp) return false;
  const expected = await hmacHex(secret, parts[0]);
  return timingSafeEqualStr(parts[1], expected);
}

async function isIpBanned(env, ip) {
  if (!env.ADMIN || !ip || ip === "0.0.0.0") return false;
  try {
    const stub = env.ADMIN.get(env.ADMIN.idFromName("global-admin"));
    const resp = await stub.fetch(new Request(`https://admin/internal/is-banned?ip=${encodeURIComponent(ip)}`));
    const data = await resp.json();
    return !!data.banned;
  } catch (_) {
    return false;
  }
}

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
          if (body.delete || empty) {
            this.activeRooms.delete(code);
          } else {
            this.activeRooms.set(code, {
              roomCode: code,
              isPublic: !!body.isPublic,
              clockMode: normalizeClockMode(body.clockMode),
              moveCount: body.moveCount | 0,
              redOnline: !!body.redOnline,
              blackOnline: !!body.blackOnline,
              redName: String(body.redName || "红方").slice(0, 16),
              blackName: String(body.blackName || "黑方").slice(0, 16),
              spectators: body.spectators | 0,
              gameOver: !!body.gameOver,
              createdAt: body.createdAt || now,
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
        .filter(r => r.isPublic)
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

    if (url.pathname === "/internal/admin-rooms") {
      this.pruneRooms(now);
      const rooms = Array.from(this.activeRooms.values())
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 100);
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
      redName: "红方",
      blackName: "黑方",
      createdAt: Date.now(),
      matchSeq: 1,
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
      redName: this.roomState.redName || "红方",
      blackName: this.roomState.blackName || "黑方",
      spectators: p.spectators,
      gameOver: this.roomState.gameOver,
      createdAt: this.roomState.createdAt || Date.now(),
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

  recordMatchElo(winnerSide) {
    if (!this.env || !this.env.ADMIN || !this.roomState.redToken || !this.roomState.blackToken) return;
    if (this.roomState.redToken === this.roomState.blackToken) return;
    if (this.roomState.moves.length < 6) return;
    const matchKey = `${this.roomState.roomCode}:${this.roomState.matchSeq || 1}`;
    const promise = (async () => {
      try {
        const stub = this.env.ADMIN.get(this.env.ADMIN.idFromName("global-admin"));
        await stub.fetch(new Request("https://admin/internal/record-match", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            matchKey,
            redToken: this.roomState.redToken,
            blackToken: this.roomState.blackToken,
            redName: this.roomState.redName || "红方",
            blackName: this.roomState.blackName || "黑方",
            winnerSide
          })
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
        this.recordMatchElo(settled.result.winnerSide);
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

    if (url.pathname === "/internal/force-close" && request.method === "POST") {
      let reason = "该房间已被管理员关闭";
      try {
        const b = await request.json();
        if (b && b.reason) reason = String(b.reason).slice(0, 64);
      } catch (_) {}
      this.broadcast({ type: "room_closed", reason });
      for (const ws of this.ctx.getWebSockets()) {
        try { ws.close(1000, "Admin closed"); } catch (_) {}
      }
      this.reportToLobby(true, { redOnline: false, blackOnline: false, spectators: 0 });
      this.roomState = this.createEmptyState();
      this.stateLoaded = false;
      await this.ctx.storage.deleteAll();
      return new Response(JSON.stringify({ ok: true }), {
        headers: { "Content-Type": "application/json" }
      });
    }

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
    const reqName = String(url.searchParams.get("name") || "").replace(/[\r\n\t<>]/g, "").trim().slice(0, 16);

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

    if (role === 0 && reqName) this.roomState.redName = reqName;
    if (role === 1 && reqName) this.roomState.blackName = reqName;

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

    const playersInfo = { redName: this.roomState.redName || "红方", blackName: this.roomState.blackName || "黑方" };
    server.send(JSON.stringify({
      type: "room_sync",
      role,
      moves: this.roomState.moves,
      gameOver: this.roomState.gameOver,
      result: this.roomState.result,
      presence,
      players: playersInfo,
      clock: this.roomState.clock,
      serverNow: now,
      isPublic: !!this.roomState.isPublic
    }));

    this.broadcast({
      type: "presence",
      presence,
      players: playersInfo,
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
        this.recordMatchElo(settled.result.winnerSide);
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
        this.recordMatchElo(preSettle.result.winnerSide);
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
      this.recordMatchElo(winnerSide);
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
        this.recordMatchElo(-1);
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
      this.recordMatchElo(winner);
      this.reportToLobby(false);
      this.broadcast({ type: "resign", side: att.role }, ws);
    } else if (msg.type === "rematch_req") {
      this.broadcast({ type: "rematch_req", fromSide: att.role }, ws);
    } else if (msg.type === "rematch_res") {
      if (msg.accepted) {
        const tmp = this.roomState.redToken;
        this.roomState.redToken = this.roomState.blackToken;
        this.roomState.blackToken = tmp;
        const tmpName = this.roomState.redName;
        this.roomState.redName = this.roomState.blackName || "红方";
        this.roomState.blackName = tmpName || "黑方";
        this.roomState.matchSeq = (this.roomState.matchSeq || 1) + 1;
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


// =============================================================================
// 3. XiangqiAdmin Durable Object (SQLite: Visits, IP Bans, Replays, Profiles & Elo)
// =============================================================================
function genShortId(len = 8) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  let out = "";
  for (let i = 0; i < len; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

function getDateKey(ts) {
  const d = new Date(ts + 8 * 3600 * 1000); // UTC+8
  return d.toISOString().slice(0, 10);
}

export class XiangqiAdmin {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.schemaReady = false;
    this.lastPruneAt = 0;
  }

  ensureSchema() {
    if (this.schemaReady) return;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS visits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ip TEXT NOT NULL,
        country TEXT DEFAULT '',
        region TEXT DEFAULT '',
        city TEXT DEFAULT '',
        lat REAL DEFAULT 0,
        lon REAL DEFAULT 0,
        asn INTEGER DEFAULT 0,
        device TEXT DEFAULT '',
        mode TEXT DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_visits_created ON visits(created_at DESC);
      CREATE TABLE IF NOT EXISTS daily_stats (
        day TEXT PRIMARY KEY,
        pv INTEGER DEFAULT 0,
        uv INTEGER DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS daily_uv (
        day TEXT NOT NULL,
        ip TEXT NOT NULL,
        PRIMARY KEY (day, ip)
      );
      CREATE TABLE IF NOT EXISTS banned_ips (
        ip TEXT PRIMARY KEY,
        reason TEXT DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS replays (
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_replays_created ON replays(created_at DESC);
      CREATE TABLE IF NOT EXISTS players (
        token TEXT PRIMARY KEY,
        nickname TEXT NOT NULL,
        elo INTEGER DEFAULT 1200,
        wins INTEGER DEFAULT 0,
        draws INTEGER DEFAULT 0,
        losses INTEGER DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS settled_matches (
        match_key TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL
      );
    `);
    this.schemaReady = true;
  }

  pruneIfNeeded(now) {
    if (now - this.lastPruneAt < 5 * 60 * 1000) return;
    this.lastPruneAt = now;
    const cutoff30d = now - 30 * 24 * 3600 * 1000;
    const cutoff7d = now - 7 * 24 * 3600 * 1000;
    const cutoffDay = getDateKey(cutoff30d);
    try {
      this.sql.exec("DELETE FROM visits WHERE created_at < ?", cutoff30d);
      this.sql.exec("DELETE FROM visits WHERE id NOT IN (SELECT id FROM visits ORDER BY id DESC LIMIT 5000)");
      this.sql.exec("DELETE FROM daily_uv WHERE day < ?", cutoffDay);
      this.sql.exec("DELETE FROM replays WHERE created_at < ?", cutoff30d);
      this.sql.exec("DELETE FROM replays WHERE id NOT IN (SELECT id FROM replays ORDER BY created_at DESC LIMIT 2000)");
      this.sql.exec("DELETE FROM settled_matches WHERE created_at < ?", cutoff7d);
    } catch (_) {}
  }

  getOrCreatePlayer(token, fallbackName = "棋友") {
    const cleanTok = String(token || "").trim().slice(0, 64);
    if (!cleanTok) return null;
    const rows = this.sql.exec("SELECT token, nickname, elo, wins, draws, losses FROM players WHERE token = ?", cleanTok).toArray();
    if (rows.length > 0) return rows[0];
    const cleanName = String(fallbackName || "棋友").replace(/[\r\n\t<>]/g, "").trim().slice(0, 16) || "棋友";
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO players (token, nickname, elo, wins, draws, losses, updated_at) VALUES (?, ?, 1200, 0, 0, 0, ?)",
      cleanTok, cleanName, now
    );
    return { token: cleanTok, nickname: cleanName, elo: 1200, wins: 0, draws: 0, losses: 0 };
  }

  async fetch(request) {
    this.ensureSchema();
    const url = new URL(request.url);
    const now = Date.now();
    this.pruneIfNeeded(now);

    if (url.pathname === "/internal/is-banned") {
      const ip = String(url.searchParams.get("ip") || "").trim();
      if (!ip) return new Response(JSON.stringify({ banned: false }), { headers: { "Content-Type": "application/json" } });
      const rows = this.sql.exec("SELECT ip, reason FROM banned_ips WHERE ip = ?", ip).toArray();
      return new Response(JSON.stringify({ banned: rows.length > 0, reason: rows[0]?.reason || "" }), {
        headers: { "Content-Type": "application/json" }
      });
    }

    if (url.pathname === "/internal/track" && request.method === "POST") {
      let body = {};
      try { body = await request.json(); } catch (_) {}
      const ip = String(body.ip || "0.0.0.0").slice(0, 64);
      const geo = body.geo || {};
      const device = String(body.device || "unknown").slice(0, 16);
      const mode = String(body.mode || "ai").slice(0, 16);

      const banRows = this.sql.exec("SELECT reason FROM banned_ips WHERE ip = ?", ip).toArray();
      const banned = banRows.length > 0;

      this.sql.exec(
        "INSERT INTO visits (ip, country, region, city, lat, lon, asn, device, mode, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ip,
        String(geo.country || "").slice(0, 8),
        String(geo.region || "").slice(0, 48),
        String(geo.city || "").slice(0, 48),
        Number(geo.lat) || 0,
        Number(geo.lon) || 0,
        Number(geo.asn) || 0,
        device,
        mode,
        now
      );

      const day = getDateKey(now);
      const uvInserted = this.sql.exec("INSERT OR IGNORE INTO daily_uv (day, ip) VALUES (?, ?)", day, ip);
      const isNewUv = (uvInserted.rowsWritten || 0) > 0 ? 1 : 0;
      this.sql.exec(
        "INSERT INTO daily_stats (day, pv, uv) VALUES (?, 1, ?) ON CONFLICT(day) DO UPDATE SET pv = pv + 1, uv = uv + ?",
        day, isNewUv, isNewUv
      );

      return new Response(JSON.stringify({ ok: true, banned, reason: banRows[0]?.reason || "" }), {
        headers: { "Content-Type": "application/json" }
      });
    }

    if (url.pathname === "/internal/replay" && request.method === "POST") {
      const rawText = await request.text();
      if (!rawText || rawText.length > 32768) {
        return new Response(JSON.stringify({ ok: false, error: "无效或过大的棋谱" }), { status: 400, headers: { "Content-Type": "application/json" } });
      }
      const id = genShortId(8);
      this.sql.exec("INSERT INTO replays (id, data, created_at) VALUES (?, ?, ?)", id, rawText, now);
      return new Response(JSON.stringify({ ok: true, id }), { headers: { "Content-Type": "application/json" } });
    }

    const repMatch = url.pathname.match(/^\/internal\/replay\/([A-Za-z0-9_-]{4,16})$/);
    if (repMatch && request.method === "GET") {
      const rows = this.sql.exec("SELECT data, created_at FROM replays WHERE id = ?", repMatch[1]).toArray();
      if (rows.length === 0) {
        return new Response(JSON.stringify({ ok: false, error: "回放不存在或已过期" }), { status: 404, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true, id: repMatch[1], createdAt: rows[0].created_at, replay: JSON.parse(rows[0].data) }), {
        headers: { "Content-Type": "application/json" }
      });
    }

    if (url.pathname === "/internal/profile" && request.method === "GET") {
      const token = url.searchParams.get("token") || "";
      const p = this.getOrCreatePlayer(token);
      if (!p) return new Response(JSON.stringify({ ok: false, error: "缺少 token" }), { status: 400, headers: { "Content-Type": "application/json" } });
      return new Response(JSON.stringify({ ok: true, profile: { nickname: p.nickname, elo: p.elo, wins: p.wins, draws: p.draws, losses: p.losses } }), {
        headers: { "Content-Type": "application/json" }
      });
    }

    if (url.pathname === "/internal/profile" && request.method === "POST") {
      let body = {};
      try { body = await request.json(); } catch (_) {}
      const token = String(body.token || "").trim().slice(0, 64);
      const nickname = String(body.nickname || "").replace(/[\r\n\t<>]/g, "").trim().slice(0, 16);
      if (!token || !nickname) {
        return new Response(JSON.stringify({ ok: false, error: "昵称或 token 不能为空" }), { status: 400, headers: { "Content-Type": "application/json" } });
      }
      const p = this.getOrCreatePlayer(token, nickname);
      this.sql.exec("UPDATE players SET nickname = ?, updated_at = ? WHERE token = ?", nickname, now, token);
      return new Response(JSON.stringify({ ok: true, profile: { nickname, elo: p.elo, wins: p.wins, draws: p.draws, losses: p.losses } }), {
        headers: { "Content-Type": "application/json" }
      });
    }

    if (url.pathname === "/internal/leaderboard" && request.method === "GET") {
      const rows = this.sql.exec("SELECT nickname, elo, wins, draws, losses FROM players ORDER BY elo DESC, wins DESC LIMIT 30").toArray();
      return new Response(JSON.stringify({ ok: true, leaderboard: rows }), {
        headers: { "Content-Type": "application/json" }
      });
    }

    if (url.pathname === "/internal/record-match" && request.method === "POST") {
      let body = {};
      try { body = await request.json(); } catch (_) {}
      const matchKey = String(body.matchKey || "").trim();
      if (!matchKey) return new Response(JSON.stringify({ ok: false }), { status: 400, headers: { "Content-Type": "application/json" } });
      const ins = this.sql.exec("INSERT OR IGNORE INTO settled_matches (match_key, created_at) VALUES (?, ?)", matchKey, now);
      if ((ins.rowsWritten || 0) === 0) {
        return new Response(JSON.stringify({ ok: true, duplicate: true }), { headers: { "Content-Type": "application/json" } });
      }
      const red = this.getOrCreatePlayer(body.redToken, body.redName || "红方");
      const blk = this.getOrCreatePlayer(body.blackToken, body.blackName || "黑方");
      if (!red || !blk) return new Response(JSON.stringify({ ok: false }), { status: 400, headers: { "Content-Type": "application/json" } });

      const winnerSide = Number(body.winnerSide);
      const sRed = winnerSide === 0 ? 1.0 : (winnerSide === 1 ? 0.0 : 0.5);
      const sBlk = 1.0 - sRed;
      const eRed = 1.0 / (1.0 + Math.pow(10, (blk.elo - red.elo) / 400));
      const eBlk = 1.0 - eRed;
      const K = 32;
      const newRedElo = Math.max(100, Math.round(red.elo + K * (sRed - eRed)));
      const newBlkElo = Math.max(100, Math.round(blk.elo + K * (sBlk - eBlk)));

      this.sql.exec(
        "UPDATE players SET elo = ?, wins = wins + ?, draws = draws + ?, losses = losses + ?, updated_at = ? WHERE token = ?",
        newRedElo, winnerSide === 0 ? 1 : 0, winnerSide === -1 ? 1 : 0, winnerSide === 1 ? 1 : 0, now, red.token
      );
      this.sql.exec(
        "UPDATE players SET elo = ?, wins = wins + ?, draws = draws + ?, losses = losses + ?, updated_at = ? WHERE token = ?",
        newBlkElo, winnerSide === 1 ? 1 : 0, winnerSide === -1 ? 1 : 0, winnerSide === 0 ? 1 : 0, now, blk.token
      );

      return new Response(JSON.stringify({ ok: true, redElo: newRedElo, blackElo: newBlkElo }), {
        headers: { "Content-Type": "application/json" }
      });
    }

    if (url.pathname === "/internal/overview" && request.method === "GET") {
      const day = getDateKey(now);
      const todayRow = this.sql.exec("SELECT pv, uv FROM daily_stats WHERE day = ?", day).toArray()[0] || { pv: 0, uv: 0 };
      const totalRow = this.sql.exec("SELECT COALESCE(SUM(pv), 0) AS pv, COALESCE(SUM(uv), 0) AS uv FROM daily_stats").toArray()[0] || { pv: 0, uv: 0 };
      const recentVisits = this.sql.exec("SELECT ip, country, region, city, lat, lon, asn, device, mode, created_at FROM visits ORDER BY id DESC LIMIT 200").toArray();
      const mapPoints = this.sql.exec(
        "SELECT ip, MAX(country) AS country, MAX(region) AS region, MAX(city) AS city, MAX(lat) AS lat, MAX(lon) AS lon, MAX(device) AS device, COUNT(*) AS count, MAX(created_at) AS lastSeen FROM visits WHERE lat != 0 OR lon != 0 GROUP BY ip ORDER BY lastSeen DESC LIMIT 300"
      ).toArray();
      const bannedIps = this.sql.exec("SELECT ip, reason, created_at FROM banned_ips ORDER BY created_at DESC LIMIT 200").toArray();

      return new Response(JSON.stringify({
        ok: true,
        todayPv: todayRow.pv || 0,
        todayUv: todayRow.uv || 0,
        totalPv: totalRow.pv || 0,
        totalUv: totalRow.uv || 0,
        recentVisits,
        mapPoints,
        bannedIps
      }), { headers: { "Content-Type": "application/json" } });
    }

    if (url.pathname === "/internal/ban") {
      let body = {};
      try { body = await request.json(); } catch (_) {}
      const ip = String(body.ip || url.searchParams.get("ip") || "").trim().slice(0, 64);
      if (!ip) return new Response(JSON.stringify({ ok: false, error: "缺少 IP" }), { status: 400, headers: { "Content-Type": "application/json" } });
      if (request.method === "POST") {
        const reason = String(body.reason || "管理员封禁").slice(0, 64);
        this.sql.exec("INSERT OR REPLACE INTO banned_ips (ip, reason, created_at) VALUES (?, ?, ?)", ip, reason, now);
        return new Response(JSON.stringify({ ok: true, ip, banned: true }), { headers: { "Content-Type": "application/json" } });
      }
      if (request.method === "DELETE") {
        this.sql.exec("DELETE FROM banned_ips WHERE ip = ?", ip);
        return new Response(JSON.stringify({ ok: true, ip, banned: false }), { headers: { "Content-Type": "application/json" } });
      }
    }

    return new Response(JSON.stringify({ ok: false, error: "Not Found" }), { status: 404, headers: { "Content-Type": "application/json" } });
  }
}
