# 免費部署指南（Vercel + Render + Upstash + Neon）

拓撲：

```
使用者瀏覽器 ── https ──> web（Vercel, *.vercel.app）
            └─ https/wss + session cookie（跨站）──> api+內嵌 Worker（Render 免費 web service, *.onrender.com）
api ──> Redis（Upstash, rediss:// TLS）   api ──> PostgreSQL（Neon, sslmode=require）
api ──> DeepSeek（或任何 OpenAI-compatible）/ Google OAuth / Turnstile / 寄信 API（選配，Brevo/Resend）
```

> 免費額度與休眠策略為 **2026-12-25 查證**：Render 免費 web service 無需信用卡、
> 15 分鐘閒置休眠、喚醒約 1 分鐘、750 小時/月；Neon 免費 Postgres 無需卡；
> Upstash 免費 Redis 無需卡。**部署前請再至各平台官方頁面確認最新額度與休眠策略**，
> 本文件不保證額度不變。

> **production 紅線**：`DATABASE_URL`、`REDIS_URL`、`AI_API_KEY`、`GOOGLE_CLIENT_ID/SECRET`、
> `TURNSTILE_SECRET_KEY` 缺一，api 啟動即 fail-fast 拒絕啟動；
> `ALLOW_DEV_MOCKS` 在 production 必須為 false。沒有 demo 後門。
> **寄信為選配**：完全未設定寄信時可先只用 Google 登入部署（Email 登入端點回 503
> `email_login_disabled`，登入頁只顯示 Google 登入）；但只要設定了任一寄信變數，
> 就必須整組齊全（`MAIL_PROVIDER=brevo|resend` + `MAIL_API_KEY` + `MAIL_FROM`，
> 或 `SMTP_URL` https webhook + `MAIL_FROM`），半套設定同樣 fail-fast。

## 跨站 cookie 取捨（先讀）

規格原定 session cookie `SameSite=Lax/Strict`。但 web（vercel.app）與 api（onrender.com）
是**不同站**，Lax cookie 不會在跨站 fetch/WebSocket 送出，登入會失效。因此：

- 新增環境變數 `COOKIE_SAME_SITE=lax|strict|none`（預設 `lax`）。
- 跨站部署（本指南拓撲）設 `none`，程式**強制加上 Secure**（瀏覽器要求）。
- CSRF 防護不依賴 SameSite：api 對所有非 GET 請求驗 Origin 白名單（只認 `WEB_ORIGIN`），
  Socket 握手同樣驗 Origin；CORS 只回 `WEB_ORIGIN` 且帶 credentials。
- **日後若改同網域子網域**（例如 `chat.example.com` + `api.example.com`），
  請把 `COOKIE_SAME_SITE` 改回 `lax`，並同步更新 `WEB_ORIGIN`、`GOOGLE_REDIRECT_URI`、
  Turnstile 網域與 Vercel 的 `NEXT_PUBLIC_API_URL`。

## 步驟 0：先備齊外部服務與金鑰

| 服務 | 取得什麼 | 備註 |
|---|---|---|
| DeepSeek（或替代 LLM） | `AI_API_KEY` | 預設 `AI_BASE_URL=https://api.deepseek.com`、`AI_MODEL=deepseek-flash`；換供應商改這兩個值 |
| Google Cloud Console | OAuth 用戶端 `GOOGLE_CLIENT_ID/SECRET` | 授權重新導向 URI 先填預計值，api 網址確定後回填（步驟 3） |
| Cloudflare Turnstile | site key + secret key | 網域先加預計的 vercel.app 網域，web 網址確定後回填；localhost 可一併加方便本機測 |
| 寄信服務（**選配**，可之後再補） | `MAIL_PROVIDER=brevo` 或 `resend` + `MAIL_API_KEY` + `MAIL_FROM` | 先只用 Google 登入時整組留空即可。Render 免費層封鎖 outbound SMTP 埠（25/465/587），必須走 https API。**Brevo** 免費可驗證單一寄件信箱當 `MAIL_FROM`，不用自有網域；**Resend** 免費未驗證網域只能寄給自己，寄給他人需自有網域並驗證 DNS。亦可 `MAIL_PROVIDER=webhook` + `SMTP_URL` https webhook（POST JSON `{to,from,subject,text}`） |

金鑰只填進各平台的環境變數設定，**不要寫進 repo、不要貼在聊天室**。

## 步驟 1：Neon（PostgreSQL）

1. 註冊 Neon（免費層無需卡），建立 project，region 選離 Render 服務近的（Render 本指南用 Singapore）。
2. 複製 connection string，確認含 `?sslmode=require`，這就是 `DATABASE_URL`。
3. 不用手動建表：api 啟動時自動 `CREATE TABLE IF NOT EXISTS`（users/rooms/audit_events/magic_tokens）。

## 步驟 2：Upstash（Redis）

1. 註冊 Upstash（免費層無需卡），建立 Redis database，region 選近 Singapore 的。
2. 複製 **Redis 連線字串**（`rediss://default:...@...upstash.io:6379`，TLS），這就是 `REDIS_URL`。
   不要用 REST URL/token，本系統用 ioredis + Pub/Sub + Lua，需要原生 Redis 協定。

## 步驟 3：Render（api + 內嵌 Worker）

1. 註冊 Render（免費 web service 無需信用卡），把本 repo 推上 GitHub 後，
   New → Blueprint，選 repo，Render 會讀根目錄 `render.yaml`。
2. Blueprint 建立時逐一填 `sync: false` 的變數（對照表見下）。
   `SESSION_SECRET`/`IP_HMAC_SECRET` 由 Render 自動產生（generateValue）。
   `WEB_ORIGIN` 先填預計的 web 網址 `https://<專案名>.vercel.app`，步驟 4 後回填確認。
   `GOOGLE_REDIRECT_URI` 填 `https://<api 服務名>.onrender.com/api/auth/google/callback`。
3. 部署完成後先驗 `https://<api>.onrender.com/healthz` 回 `{"ok":true}`，
   `/readyz` 回 store/db 皆 true（第一次開可能在喚醒，等約 1 分鐘）。
4. 回 Google Cloud Console 把實際的 `GOOGLE_REDIRECT_URI` 加進授權重新導向 URI。

`render.yaml` 已處理：free plan、healthCheckPath `/healthz`、`WORKER_EMBEDDED=true`
（免費層單一服務，30 秒複查 Worker 內嵌在 api 程序）、`COOKIE_SAME_SITE=none`、
build 時 `npx --yes pnpm@9.15.0 install --frozen-lockfile --prod=false`（production 環境
pnpm 預設略過 devDependencies，但 build 需要 tsc）後依序 build packages → api。
**不要用 `corepack enable`**：Render build 環境檔案系統唯讀，corepack 寫全域目錄會
EROFS 失敗（2026-12-25 首次部署實測）；`npm install -g` 有同樣風險。pnpm 一律用
`npx --yes pnpm@9.15.0`（對齊 package.json 的 packageManager），每次呼叫都帶版本。
監聽埠讀 Render 注入的 `PORT`，不用自己設。

## 步驟 4：Vercel（web）

1. 在 Vercel import 同一個 GitHub repo，**Root Directory 設 `apps/web`**。
   `apps/web/vercel.json` 已寫好 install/build 指令（回 repo 根目錄裝 pnpm workspace、
   先 build `@tlc/shared` 再 build web；同樣用 `npx --yes pnpm@9.15.0`、不用 corepack，
   install 與 build 各自呼叫，不依賴 PATH 是否保留）；Root Directory 若設成 repo 根目錄，
   該檔不會生效，改在 Dashboard 手填相同指令。
2. 環境變數（Production）：
   - `NEXT_PUBLIC_API_URL=https://<api>.onrender.com`（不加結尾斜線）
   - `NEXT_PUBLIC_TURNSTILE_SITE_KEY=<Turnstile site key>`
   `NEXT_PUBLIC_*` 會進瀏覽器，只能放公開值，絕不放 secret。
3. 部署後拿到正式 web 網址，回頭完成回填：
   - Render 的 `WEB_ORIGIN` 改為實際 `https://<專案>.vercel.app`（不加結尾斜線），重新部署 api。
   - Turnstile 網域清單加入實際 vercel.app 網域。
   - 之後改 `NEXT_PUBLIC_*` 必須重新部署 web 才生效（build 時注入）。

## 環境變數對照表

Render（api）：

| 變數 | 值 | 來源 |
|---|---|---|
| `NODE_ENV` | `production` | render.yaml 已設 |
| `WORKER_EMBEDDED` | `true` | render.yaml 已設 |
| `ALLOW_DEV_MOCKS` | `false` | render.yaml 已設 |
| `COOKIE_SAME_SITE` | `none` | render.yaml 已設（跨站） |
| `WEB_ORIGIN` | `https://<專案>.vercel.app` | 手填，web 上線後回填 |
| `DATABASE_URL` | Neon 連線字串（含 sslmode） | 手填 |
| `REDIS_URL` | Upstash `rediss://...` | 手填 |
| `SESSION_SECRET` / `IP_HMAC_SECRET` | Render 自動產生 | generateValue |
| `AI_BASE_URL` / `AI_MODEL` | `https://api.deepseek.com` / `deepseek-flash` | render.yaml 已設，可改；DeepSeek 官方主機自動送 thinking disabled（只要 JSON 評估，省推理 token） |
| `AI_API_KEY` | LLM 金鑰 | 手填 |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Google OAuth | 手填 |
| `GOOGLE_REDIRECT_URI` | `https://<api>.onrender.com/api/auth/google/callback` | 手填 |
| `TURNSTILE_SECRET_KEY` | Turnstile secret | 手填 |
| `MAIL_PROVIDER` / `MAIL_API_KEY` / `MAIL_FROM` | `brevo` 或 `resend` / 寄信 API 金鑰 / 寄件者 | **選填**：Google-only 部署整組留空；要開 Email 登入才填，且必須整組齊全 |
| `SMTP_URL` | 僅 `MAIL_PROVIDER=webhook` 時填 https webhook | 選填，同上 |
| `TRUSTED_PROXIES` | 留空或 Render 代理網段 | 手填，勿填 `0.0.0.0/0` |

Vercel（web）：`NEXT_PUBLIC_API_URL`、`NEXT_PUBLIC_TURNSTILE_SITE_KEY`（見步驟 4）。

`TRUSTED_PROXIES` 說明：未設時 `X-Forwarded-For` 一律忽略，client IP 會是 Render 代理 IP，
IP 風險關聯（換帳號繞冷卻）退化為以帳號+裝置指紋為主，不會誤傷。確認 Render 代理網段後再填，
**不要為了方便填 `0.0.0.0/0`**，那等於允許任何人偽造 IP 繞過冷卻與限流。

## 部署後驗證清單

1. `GET https://<api>.onrender.com/healthz` → 200 `{"ok":true}`（休眠喚醒約 1 分鐘）。
2. `GET /readyz` → store/db 皆 true。
3. CORS 允許：從 web 網址開瀏覽器操作，登入後 `/api/me` 成功（cookie 跨站有送出）。
4. CORS/Origin 拒絕：用 curl 帶假 Origin 打非 GET 端點應回 403：
   `curl -i -X POST https://<api>.onrender.com/api/rooms -H 'Origin: https://evil.example' -H 'content-type: application/json' -d '{}'`
5. 登入：Google 登入完整走一遍。未設定寄信時登入頁應只顯示 Google 登入（「目前僅支援 Google 登入」），
   `GET /api/auth/methods` 回 `{"emailLoginEnabled":false}`；已設定寄信時再驗 Email Magic Link 真的收到信、點連結回 web 且已登入。
6. 建房：Turnstile 出現且通過、建公開房成功、關鍵字有生成（非 degraded）。
7. 聊天：兩帳號進同一房，訊息即時互通（WebSocket）；貼外部連結被硬攔截不廣播；
   離題訊息出現警告徽章，約 30 秒後複查更新狀態。
8. 儀表隔離：每人只看到自己的離題分數，公開列表與他人畫面不出現分數。
9. 私人房：邀請碼/密碼正確可入、錯誤被拒、連續猜測觸發 429。

## 之後補上寄信（開啟 Email 登入）

1. 選一家寄信服務（Brevo 可驗證單一寄件信箱；Resend 寄給他人需自有網域），取得 API key。
2. 在 Render 環境變數整組填入 `MAIL_PROVIDER=brevo|resend`、`MAIL_API_KEY`、`MAIL_FROM`
   （或 webhook 模式的 `SMTP_URL` https + `MAIL_FROM`）。**整組一起填**：半套設定會 fail-fast 拒絕啟動。
3. 重新部署 api（改環境變數後 Manual Deploy），驗 `GET /api/auth/methods` 回
   `{"emailLoginEnabled":true}`，登入頁出現 Email 表單，再實際寄一封 Magic Link 驗收。
4. 要再關閉 Email 登入：把寄信變數整組清空後重新部署即可（不要只清一半）。

## 免費層注意事項

- **Render 休眠**：15 分鐘無流量休眠，喚醒約 1 分鐘；休眠期間 WebSocket 斷線、
  30 秒複查排程停擺，喚醒後自動恢復。聊天室閒置時房間會依 `ROOM_IDLE_CLOSE_SEC` 清房，
  休眠不影響冷卻紀錄（在 Redis，有 TTL）。
- **750 小時/月**：單一免費服務全月常開約 720 小時，接近上限；不要再開第二個免費服務共用額度。
- **Upstash/Neon 免費額度**（指令數、儲存、運算時數）部署前確認；本系統聊天原文只進 Redis
  短 TTL、Postgres 只存帳號/房間元資料/稽核摘要，用量小，但限流與複查會持續用 Redis 指令。
- **AI 費用**：DeepSeek 為付費低價（非免費），複查只掃有新訊息的房、建房關鍵字有快取，
  但仍建議在供應商後台設用量警示。
- 免費層不適合正式營運 SLA；要穩定常開就升級 Render 付費層或改同網域子網域部署
  （同時把 `COOKIE_SAME_SITE` 改回 `lax`）。

## 回滾

- **Render**：Dashboard → 服務 → Deploys，選前一個成功部署 Rollback；
  或 `git revert` 後 push 觸發重新部署。環境變數改錯時改回原值再 Manual Deploy。
- **Vercel**：Deployments → 前一個部署 → Promote to Production。
- **資料**：Postgres 只有帳號/房間元資料/稽核摘要，回滾程式不需資料遷移；
  Redis 訊息為短 TTL 暫存，清空只影響進行中房間的上下文，不影響帳號與冷卻以外的長期資料。
- 換 `SESSION_SECRET` 會讓所有登入失效（全員重新登入）；換 `IP_HMAC_SECRET`
  會讓既有 IP/指紋雜湊對不上（冷卻關聯重置），非必要不要換。
