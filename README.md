# 弈道 · 中国象棋联机与监控后端（Cloudflare Workers + SQLite Durable Objects）

基于 Cloudflare Workers 免费版与 SQLite-backed Durable Objects 构建的权威中国象棋联机、棋谱回放、天梯积分与后台监控后端。

## Durable Objects 架构
1. **`XiangqiLobby`**：随机匹配大厅、公开观战房间列表（`/ws/rooms`）与管理员全量房间索引（`/internal/admin-rooms`）。
2. **`XiangqiRoom`**：权威对局房间（WebSocket Hibernation API、局时/步时计钟、Alarm 自动清理、对局结束自动结算 Elo、支持管理员强制关房）。
3. **`XiangqiAdmin`**（`v2` SQLite 迁移）：
   - 零费用访客统计与地理位置聚合（读取 `CF-Connecting-IP` 与 `request.cf`，自动滚动保留 30 天 / 最近 5,000 条）
   - IP 黑名单封禁/解封
   - 8 位短 ID 棋谱回放快照存储（保留 30 天 / 最近 2,000 条）
   - 基于客户端 `token` 的棋手昵称与 K=32 Elo 天梯榜

## 接口列表（通过前端 `/ws/*` 服务绑定转发）
- `GET /ws/rooms`：公开活跃房间列表
- `WS /ws/lobby`、`WS /ws/room/:code`：匹配大厅与对局房间 WebSocket
- `POST /ws/track`：静默访客上报与黑名单校验
- `POST /ws/replay`、`GET /ws/replay/:id`：保存与读取棋谱回放快照
- `GET/POST /ws/profile`、`GET /ws/leaderboard`：棋手昵称、战绩与天梯排行榜
- `POST /ws/admin/login`：管理员密码登录换取 12 小时 HMAC-SHA256 Token
- `GET /ws/admin/overview`、`POST/DELETE /ws/admin/ban`、`POST /ws/admin/room/close`：受保护的后台监控与管理接口

## 部署与管理员密码配置
```bash
npx wrangler deploy
npx wrangler secret put ADMIN_PASSWORD
```
> 严禁将 `ADMIN_PASSWORD` 明文写入仓库，必须通过 Cloudflare Workers Secret 配置。
