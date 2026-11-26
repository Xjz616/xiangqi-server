# 弈道 · 中国象棋 Cloudflare 免费联机后端部署指南

本压缩包包含完整的 **Cloudflare Workers + Durable Objects（免费 SQLite 套餐）** 联机后端以及已适配该后端的单文件前端网页 `public/index.html`。

## 架构特点（100% 跑在 Cloudflare 免费额度内）
- **随机匹配大厅（`XiangqiLobby`）**：点击「⚡ 随机匹配」，两人同时在线即自动配对开房并随机分配红黑先后手。
- **权威对局房间（`XiangqiRoom`）**：基于 Cloudflare WebSocket Hibernation API，空闲不消耗时长额度；支持**断线自动重连恢复棋局**、**第三人打开链接观战**、**互发悔棋/提和/认输/换边再来一局**。
- **双模式无缝兼容**：前端同时保留 **Cloudflare 稳定服务器联机** 与 **免后端 P2P 好友直连**，以及 **V6 WASM·SCReLU64 AI 人机对弈**。

---

## 第一步：部署免费 Cloudflare Worker 后端（约 2 分钟）

1. 解压本压缩包，在终端进入 `xiangqi-cf-multiplayer` 目录。
2. 安装并登录 Cloudflare 官方命令行工具 Wrangler（需本地有 Node.js）：
   ```bash
   npm install -g wrangler
   wrangler login
   ```
3. 一键部署 Worker 与 Durable Objects：
   ```bash
   wrangler deploy
   ```
4. 部署成功后，终端会输出你的免费 Worker 地址，例如：
   ```text
   https://xiangqi-multiplayer.<你的子域名>.workers.dev
   ```
   浏览器打开该地址看到 `{"ok":true,"service":"xiangqi-multiplayer",...}` 即表示后端运行正常。

---

## 第二步：更新你的 Cloudflare Pages 前端

1. 打开 `public/index.html`，搜索 `DEFAULT_CF_WORKER_URL`，把里面的空字符串改成你刚才部署的 Worker 地址（**或者直接不改代码，上传后在网页的「好友联机 → 联机服务器」输入框里粘贴保存即可**）：
   ```js
   const DEFAULT_CF_WORKER_URL = "https://xiangqi-multiplayer.<你的子域名>.workers.dev";
   ```
2. 将 `public/index.html` 覆盖上传到你的 Cloudflare Pages 项目（`https://chinese-chess-8r0.pages.dev/`）。

## 第三步：开始联机对战
- **随机匹配**：切换到「🌐 联机对战」，点击「⚡ 随机匹配对手」，系统自动配对开战。
- **好友约战 / 观战**：点击「✦ 创建房间」，复制邀请链接发给好友；第 3 位访客打开同一链接将自动进入**观战模式**。
- **断线重连**：刷新页面或网络闪断后，只要保留房间链接，系统会自动凭本地 `token` 恢复您的红/黑方身份与完整棋谱。
