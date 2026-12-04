# 弈道中国象棋联机后端 · Xiangqi Server

[![Runtime](https://img.shields.io/badge/Runtime-Cloudflare%20Workers-f97316?style=flat&labelColor=24292e)](https://workers.cloudflare.com/)
[![License](https://img.shields.io/badge/License-GPL--3.0-16a34a?style=flat&labelColor=24292e)](./LICENSE)
[![State](https://img.shields.io/badge/State-Durable%20Objects%20(SQLite)-2563eb?style=flat&labelColor=24292e)](https://developers.cloudflare.com/durable-objects/)
[![Protocol](https://img.shields.io/badge/Protocol-WebSocket%20Real--Time-0284c7?style=flat&labelColor=24292e)](https://chinese-chess-8r0.pages.dev/)
[![Proxy](https://img.shields.io/badge/Proxy-Pages%20Service%20Binding-7c3aed?style=flat&labelColor=24292e)](https://github.com/Xjz616/mywebsite-chinese_chess)
[![Auto Cleanup](https://img.shields.io/badge/Auto%20Cleanup-24h%20Idle%20%7C%202h%20Finished-0d9488?style=flat&labelColor=24292e)](https://developers.cloudflare.com/durable-objects/api/alarms/)
[![Frontend](https://img.shields.io/badge/Frontend-Yidao%20Xiangqi%20V11-16a34a?style=flat&labelColor=24292e)](https://chinese-chess-8r0.pages.dev/)

> 弈道中国象棋（Yidao Xiangqi）的实时多人联机与观战后端服务——基于 Cloudflare Workers + SQLite Durable Objects 单文件构建，提供随机匹配、房间约战、令牌断线重连、自动旁观与无人值守状态回收。

**配套前端在线体验**：[https://chinese-chess-8r0.pages.dev/](https://chinese-chess-8r0.pages.dev/) ｜ **中文部署指南**：[DEPLOY_CN.md](./DEPLOY_CN.md)

## 核心特性

- **边缘强一致房间状态**：基于 Cloudflare Workers 与 SQLite 存储的 Durable Objects，每个对局房间独立持久化与串行调度，天然防并发冲突。
- **随机匹配与房间约战**：支持 WebSocket 建连后发起 `join_queue` 实时随机匹配，也支持自定义房间号创建与好友约战。
- **无感断线重连**：通过客户端 `localStorage` 持有的 `redToken` / `blackToken` 席位令牌校验身份，页面刷新或移动网络切换后可立即恢复原席位继续对局。
- **自动只读观战模式**：当第三方进入已满房间、同一席位重复接入或携带 `?spectate=1` 参数访问时，自动切换为只读旁观模式实时同步棋局。
- **定时垃圾回收（Alarm）**：内置 Durable Object `alarm()` 生命周期管理——空闲房间满 **24 小时**、已完赛房间满 **2 小时** 自动清理持久化数据，零人工运维。
- **同源代理与移动端兼容**：配合前端 Cloudflare Pages Functions（`functions/ws/[[path]].js`）的 Service Binding（`XIANGQI_SERVER → xiangqi-server`），客户端全程经前端同源 `/ws/*` 接入，避免直连 `*.workers.dev`，稳定兼容国内移动网络与老版 iOS Safari。

## 通信链路

```text
浏览器客户端 (chinese-chess-8r0.pages.dev)
  └── 同源 WebSocket: wss://chinese-chess-8r0.pages.dev/ws/...
        └── Cloudflare Pages Functions (functions/ws/[[path]].js)
              └── Service Binding: XIANGQI_SERVER → xiangqi-server (Default)
                    └── Cloudflare Workers + Durable Objects (SQLite)
```

## 项目结构

```text
xiangqi-server/
├── src/
│   └── worker.js        # Cloudflare Worker 与 Durable Objects 核心后端逻辑
├── wrangler.toml        # Cloudflare Workers & Durable Objects 配置文件
├── package.json         # 项目依赖与部署脚本
├── DEPLOY_CN.md         # 详细中文部署说明
├── README.md            # 项目说明文档
└── LICENSE              # GNU GPL-3.0 开源协议
```

## 本地开发与部署

### 1. 安装依赖与本地调试

```bash
npm install
npx wrangler dev
```

### 2. 部署到 Cloudflare Workers

```bash
npx wrangler deploy
```

### 3. 绑定前端 Pages Service Binding

在 Cloudflare Dashboard 中打开前端 Pages 项目的 **Settings → Bindings → Add → Service binding**：
- **Variable name**：`XIANGQI_SERVER`
- **Service**：`xiangqi-server`
- **Environment / Entrypoint**：`Default`

保存后重新部署前端，即可通过同源 `/ws/*` 路径无缝连接本服务。更多细节可参考 [DEPLOY_CN.md](./DEPLOY_CN.md)。

## 关联项目与开源协议

- **前端应用与 V11 WASM 引擎**：[Xjz616/mywebsite-chinese_chess](https://github.com/Xjz616/mywebsite-chinese_chess)
- **在线游玩**：[https://chinese-chess-8r0.pages.dev/](https://chinese-chess-8r0.pages.dev/)
- **开源协议**：[GNU General Public License v3.0](./LICENSE)
