# 主題防離題即時聊天室（Topic-Locked Chatroom）

每個房間鎖定一個主題：訊息先經後端硬違規攔截（外部連結／聯絡方式引流直接阻擋、不廣播），
再經關鍵字快篩（疑似離題照常廣播並標記待複查），每 30 秒由獨立 Worker 以 AI（預設 DeepSeek，
OpenAI-compatible）雙軌複查（flagged 優先＋最近 N 則上下文），整體重算每位成員的離題分數
（0–100，僅自己可見）；達 100 自動移出並進入房間級冷卻。房主與所有成員平權，無任何管理特權。
聊天原文不進 PostgreSQL，只在 Redis 短 TTL 滑動視窗，全員離開後自動清房。

## 目錄樹

```
topic-locked-chatroom/
├─ apps/
│  ├─ web/        Next.js App Router + TypeScript + Tailwind（繁中 UI）
│  ├─ api/        Fastify + Socket.io（Redis Adapter 可橫向擴充）
│  └─ worker/     30 秒雙軌 AI 複查、重算、原子踢人、閒置清房
├─ packages/
│  ├─ shared/     型別、Zod Schema、事件契約、env 驗證、Redis key 命名空間
│  ├─ security/   正規化、硬攔截、HMAC、Lua 限流、Argon2id、Turnstile、脫敏 logger
│  ├─ moderation/ 關鍵字快篩、整體重算純函數、原子踢人、風險評估
│  └─ ai-adapter/ LLMProvider（DeepSeek 預設）、關鍵字生成＋降級、複查、防 injection
├─ docker-compose.yml   Postgres + Redis（profile full 含 api/worker/web）
├─ .env.example
├─ MANIFEST.md / CONTRACT.md
└─ docs/screenshots/
```

## 資料流

```mermaid
flowchart LR
  U[使用者瀏覽器 Next.js] -->|REST + WSS, session cookie| API[apps/api 無狀態節點 xN]
  API -->|硬違規攔截 / 快篩 flag| API
  API <-->|訊息滑動視窗/成員/冷卻/限流 TTL| R[(Redis)]
  API -->|帳號/房間元資料/稽核摘要| PG[(PostgreSQL)]
  W[apps/worker 每30s 分散式鎖] -->|讀 dirty 房雙軌打包| R
  W -->|OpenAI-compatible| AI[DeepSeek / 其他 LLM]
  W -->|重算/踢人 Pub/Sub| R
  R -->|message:updated 廣播 / meter 僅本人 / kicked| API
```

## 本機一鍵啟動

需求：Node >= 20、pnpm 9（`corepack enable` 或 `npx pnpm@9`）。

```bash
pnpm install
pnpm -r --filter './packages/*' build
cp .env.example .env   # 填 SESSION_SECRET / IP_HMAC_SECRET（>=32 字元）
# 方式 A：不用 Docker（in-memory adapter，僅 development）
ALLOW_DEV_MOCKS=true WORKER_EMBEDDED=true pnpm dev:api     # :4000
pnpm dev:web                                                # :3000
# 方式 B：Docker 基礎設施 + 本機程序
docker compose up -d postgres redis
pnpm dev:api && pnpm dev:worker && pnpm dev:web
# 方式 C：全 Docker
docker compose --profile full up --build
```

開發模式（`NODE_ENV=development` 且 `ALLOW_DEV_MOCKS=true`）：無 AI key 時關鍵字走 TF/分詞降級
（標記 degraded）；無 Turnstile secret 時人機驗證 mock 通過；Magic Link 回傳 `devLink`；
Google 登入走 mock。**production 缺任一必要密鑰（DB/Redis/AI/Google/Turnstile）啟動即 fail-fast；寄信選配，未設定時僅 Google 登入、半套設定 fail-fast。**

測試與建置：

```bash
pnpm -r typecheck
pnpm -r --if-present test     # 單元＋整合（in-memory adapter，不需 Docker）
pnpm build                    # packages + api + worker + web
```

## 環境變數（.env.example）

必填：`SESSION_SECRET`、`IP_HMAC_SECRET`（>=32 字元）。
production 另必填：`DATABASE_URL`、`REDIS_URL`、`AI_API_KEY`、`GOOGLE_CLIENT_ID/SECRET`、
`TURNSTILE_SECRET_KEY`。寄信為**選配**：完全未設定時先只用 Google 登入（Email 登入端點回 503、
登入頁只顯示 Google）；只要設定任一寄信變數就必須整組齊全
（`MAIL_PROVIDER=brevo|resend` + `MAIL_API_KEY` + `MAIL_FROM`，或 `SMTP_URL` https webhook + `MAIL_FROM`；
雲端免費層常封 SMTP 埠，勿用 smtp://），半套設定 fail-fast。
常用：`WEB_ORIGIN`、`TRUSTED_PROXIES`（逗號分隔 IP/CIDR，未列者 X-Forwarded-For 一律忽略）、
`AI_BASE_URL`（預設 `https://api.deepseek.com`）、`AI_MODEL`（預設 `deepseek-flash`）、`COOLDOWN_MINUTES`（預設 30）、
`REVIEW_INTERVAL_MS`（預設 30000）、`REVIEW_WINDOW_MESSAGES`（預設 40）、
`ROOM_IDLE_CLOSE_SEC`（預設 45）、`MAX_ROOM_MEMBERS`、`MAX_ACTIVE_ROOMS`、`COOKIE_SAME_SITE`（預設 lax，跨站 none）、
前端 `NEXT_PUBLIC_API_URL`、`NEXT_PUBLIC_TURNSTILE_SITE_KEY`。

## 免費部署拆分（部署前請確認各平台最新免費額度與休眠策略）

> 以下僅為拆分方式建議，**未寫死任何免費額度數字**；各平台額度、休眠、綁卡要求經常變動，
> 部署前請至官方頁面確認最新免費額度與休眠策略。

- **web**：Vercel（Next.js 原生支援），設 `NEXT_PUBLIC_API_URL` 指向 api 公開網址。
- **api + worker**：任一可跑 Node 長駐程序與 WebSocket 的免費/低成本平台（如 Render、Railway、
  Fly.io、Koyeb 等的免費或試用層；注意免費層休眠會中斷 WebSocket 與 30 秒排程，
  worker 建議與 api 同平台或以 `WORKER_EMBEDDED=true` 內嵌於單一 api 實例）。
- **Redis**：Upstash 等託管 Redis 免費層（需支援 Pub/Sub 與 Lua；注意連線數與指令數額度）。
- **PostgreSQL**：Neon / Supabase 等託管 Postgres 免費層（僅存帳號/房間元資料/稽核摘要，量小）。
- **AI**：DeepSeek API（付費但低價）或任何 OpenAI-compatible 免費/自架端點，改 `AI_BASE_URL/MODEL/KEY` 即可。
- **Turnstile**：Cloudflare Turnstile 免費；**Email（選配）**：Brevo（可驗證單一寄件信箱）或 Resend（寄給他人需自有網域）的免費 https API，`MAIL_PROVIDER` 切換；未設定時先只用 Google 登入。

跨網域部署注意：web 與 api 不同 site 時設 `COOKIE_SAME_SITE=none`（程式強制 Secure；
預設 `lax` 適用同站/同網域子網域）；`WEB_ORIGIN` 必須設為 web 的公開 origin（CORS/Origin 白名單）。
實際免費部署（Vercel + Render + Upstash + Neon）逐步清單見 [DEPLOY.md](DEPLOY.md)，
含 `render.yaml` Blueprint 與 `apps/web/vercel.json`。

## 橫向擴展

api 為無狀態節點：多開 api 實例＋`REDIS_URL` 即自動掛 Socket.io Redis Adapter；
worker 可多開，靠 Redis 分散式鎖避免同房重複複查；限流/冷卻/踢人皆 Redis Lua 原子操作。
瓶頸依序通常是 AI 複查額度（以 dirty 房掃描＋快取＋熔斷保護）、Redis 指令數、單房熱點。

## 已知限制

見 `SECURITY.md`（含 VPN/CGNAT 辨識邊界、寄信 Adapter、Redis read-modify-write 等）。
