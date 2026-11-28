# xiangqi-server · 弈道中国象棋联机后端

运行在 **Cloudflare Workers（免费版）+ SQLite Durable Objects** 上的权威实时象棋联机服务端，为「弈道 · 中国象棋」提供毫秒级 WebSocket 匹配、权威对局房间、服务端计钟与实时观战大厅。

- **配套前端仓库**：[Xjz616/mywebsite-chinese_chess](https://github.com/Xjz616/mywebsite-chinese_chess)
- **线上前端地址**：[https://chinese-chess-8r0.pages.dev/](https://chinese-chess-8r0.pages.dev/)

---

## 核心架构与特性

### 1. 双 Durable Object 架构（零额外数据库费用）
- **`XiangqiLobby`（全局随机匹配大厅）**：
  - 维护在线随机匹配队列，自动配对红黑双方并分配唯一 6 位 `CFxxxx` 房间号；
  - 在内存中维护活跃公开房间索引（0 SQLite 写入开销），为 `/ws/rooms` 提供低延迟观战列表。
- **`XiangqiRoom`（权威对局房间）**：
  - 基于 **WebSocket Hibernation API** 实现，空闲休眠期间不消耗计费时长；
  - **SQLite 持久化状态 + Alarm 自动清理**：未结束棋局无操作 24 小时自动清理，已结束棋局 2 小时自动清理；
  - **权威局时 / 步时计钟**：服务端记录每步时间戳，结合 Durable Object `alarm()` 实现断线/挂机自动超时判负；
  - **断线重连与只读观战**：基于客户端 `token` 识别原棋手席位恢复对局；非原棋手或同席位多开自动进入只读观战模式并同步实时观战人数；
  - **完整对局协议**：支持走棋广播、悔棋申请/应答、提和/同意、认输、换边重开及 10 组预设快捷聊天短语。

### 2. 同域服务绑定转发（国内移动端友好）
前端通过 Cloudflare Pages Functions 的 Service Binding（`XIANGQI_SERVER`）将 `/ws/*` 透明转发至本 Worker，避免客户端直连 `*.workers.dev` 域名受阻，同时兼容 iOS 15 Safari 匹配握手。

---

## 接口路由

| 路径 | 协议 / 方法 | 说明 |
| :--- | :---: | :--- |
| `/` 或 `/health` | `GET` | 健康检查，返回服务状态 JSON |
| `/ws/rooms` | `GET` | 获取当前活跃对局房间列表（含观战人数、计钟模式） |
| `/ws/lobby` | `WebSocket` | 接入随机匹配大厅 |
| `/ws/room/:code` | `WebSocket` | 加入指定房间对弈、重连或观战 |

### 支持计钟预设（`CLOCK_PRESETS`）
- `unlimited`：不限时
- `5_30`：5 分钟局时 + 30 秒步时
- `10_60`：10 分钟局时 + 60 秒步时（默认）
- `20_90`：20 分钟局时 + 90 秒步时

---

## 目录结构

```text
xiangqi-server/
├── src/
│   └── worker.js       # Workers 入口 + XiangqiLobby & XiangqiRoom Durable Objects
├── wrangler.toml       # Durable Objects 绑定与 SQLite v1 迁移配置
├── package.json        # Wrangler dev/deploy 脚本
├── DEPLOY_CN.md        # 中文部署与 Pages 服务绑定指南
└── README.md
```

---

## 本地开发与部署

```bash
# 本地启动开发服务器
npm run dev

# 部署至 Cloudflare Workers 免费版
npm run deploy
```

> 部署完成后，请在前端 Cloudflare Pages 项目的 **Service bindings** 中添加 `XIANGQI_SERVER -> xiangqi-multiplayer`，即可通过前端同域 `/ws/*` 路径直接连通本服务。详细步骤见 [DEPLOY_CN.md](DEPLOY_CN.md)。
