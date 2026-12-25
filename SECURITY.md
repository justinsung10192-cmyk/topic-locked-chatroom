# SECURITY.md

## 設計原則
Security by Design：所有判定在後端、AI 只輸出結構化評估值（踢人由確定性程式碼執行）、
最小資料留存（聊天原文不落地）、房主零特權、儀表僅本人可見、production 缺密鑰 fail-fast。

## 已實作防護
- **硬違規攔截**（離題判斷前）：URL/短網址/IPv4/混淆拆字（`[dot]`、`(點)`、空白拆字、全形、零寬）、
  台灣聯絡方式（平台詞＋ID/引流意圖評分，單純討論不誤殺）、手機（含中文數字/+886/拆字）、
  Email（含 `[at]`/`(小老鼠)` 變形）。正規化 NFKC＋去零寬/控制字元＋重複符號壓縮，線性掃描、
  輸入截斷，無 ReDoS（100k 字元實測毫秒級，有效能測試）。
- **雙層離題引擎**：關鍵字快篩 flagged 照常廣播不模糊；30 秒 Worker 雙軌 AI 複查
  （flagged 優先＋滑動視窗上下文），翻案 cleared／漏網 confirmed_off_topic 廣播更新；
  整體重算純函數（嚴重度＋連續切題獎勵＋時間衰減＋硬違規權重），>=100 原子踢人（Redis Lua）＋冷卻。
- **Prompt Injection**：聊天內容視為不可信資料，JSON 包裝＋隨機 nonce delimiter＋嚴格 system prompt；
  AI 回傳 Zod 驗證、幻覺 ID 丟棄、severity clamp、白名單欄位；AI 不能呼叫踢人或寫 DB；
  系統提示詞與 AI 原始錯誤不回前端。逾時/併發上限/指數退避/熔斷器齊備，WS 主執行緒不等 AI。
- **身分與防繞過**：Email Magic Link（token 存雜湊）＋Google OAuth Adapter；session cookie
  HttpOnly/Secure(production)/SameSite 由 `COOKIE_SAME_SITE` 決定（預設 Lax；跨站部署 none 並強制 Secure，CSRF 由 Origin 白名單把關）；REST 與 Socket 握手全驗證；Origin/CSRF/CORS 白名單；
  trust proxy 白名單（未受信任來源的 X-Forwarded-For 一律忽略）；IP 與裝置指紋皆 HMAC-SHA256
  雜湊＋TTL，不明文落地、不回前端、不進 log。多維風險（userId+ipHash+fingerprint）：
  共享 IP（校園/宿舍/CGNAT）單獨命中只升級 Turnstile 人機驗證、不直接封鎖，避免誤傷。
- **房間**：私人房邀請碼 `crypto.randomBytes` 高熵、存雜湊；房間密碼 Argon2id；驗證端點嚴格限流。
  房主零特權：後端不存在 kick/ban/updateKeywords/setStrictness/解封/禁言端點（整合測試證明 404），
  `createdBy` 僅供限流與稽核。
- **防惡意建房**：帳號每小時/每日、ipHash、同時活躍房、冷卻中禁建、全域活躍房與單房人數上限；
  Turnstile 後端 server-to-server 驗證；主題驗證/相似主題快取/AI 配額熔斷；閒置房自動回收。
- **資料留存**：聊天原文僅 Redis 短 TTL 滑動視窗；全員離開緩衝（預設 45 秒）後關房清空訊息與
  關鍵字快取；冷卻/風險/安全事件計數以 TTL 獨立保留。PostgreSQL 僅帳號、房間元資料、稽核摘要，
  全程參數化查詢。
- **Web 安全**：CSP（frame-ancestors 'none'、connect-src 白名單）、HSTS、nosniff、
  Referrer-Policy: no-referrer；React 轉義、禁止 dangerouslySetInnerHTML；JSON/Socket payload 上限；
  Redis key 嚴格命名空間消毒；IDOR 防護（儀表走私有頻道 `user:{userId}:meter:{roomId}`，
  REST/公開廣播不含他人分數，整合測試證明）。
- **日誌與秘密**：脫敏 logger（聊天原文/明文 IP/Cookie/Token/API Key 永不輸出）；
  `.env.example` 零真實金鑰；啟動 Zod 驗證 env；mock 僅 development＋ALLOW_DEV_MOCKS。

## 隱私與技術邊界（誠實揭露）
- **VPN/代理與高隱私瀏覽器無法 100% 絕對辨識**：IP 雜湊＋指紋＋帳號多維關聯只能提高繞過成本，
  無法保證攔截所有換 IP/換裝置/換帳號的蓄意繞過；冷卻設計為限時懲戒而非永久封鎖。
- 裝置指紋僅用非侵入式特徵（語系/時區/螢幕/並發數等）前端雜湊後送出，後端再 HMAC；
  不做 canvas 指紋、不跨站追蹤，僅用於冷卻與風險關聯，TTL 過期即刪。
- 共享 IP 環境（CGNAT/校園）可能觸發人機驗證升級，這是刻意的防誤傷取捨。
- AI 複查會把最近 N 則訊息送至所設定的 LLM 供應商（預設 DeepSeek）；部署者應評估供應商
  資料政策，或改用自架 OpenAI-compatible 端點。訊息送出前不含 IP/指紋/Email。

## 已知風險 / 待強化（上線前建議）
1. **寄信 Adapter（選配）**：`MAIL_PROVIDER=brevo|resend` 走官方 https API（金鑰只放 header、永不 log、
   錯誤訊息不含金鑰與登入連結、10 秒逾時）；`webhook` 模式 `SMTP_URL` 為 https 時 POST JSON。
   `smtp://` 不實際寄出（雲端免費層封 outbound SMTP 埠）。完全未設定寄信時 Email 登入停用
   （端點回 503 `email_login_disabled`、不建 token），僅 Google 登入；半套寄信設定 production fail-fast，
   避免假裝有寄信。正式部署建議驗證寄件網域 SPF/DKIM。
2. **Redis JSON read-modify-write 非原子**：訊息/成員以 JSON 字串存取，高併發同房可能遺失更新；
   大規模上線前改 Lua 腳本或 list/hash 結構。
3. **Session 為簽章 cookie、無伺服器端撤銷**：logout 只清 cookie；需要即時撤銷時改伺服器端 session 表。
   跨 site 部署設 `COOKIE_SAME_SITE=none`（強制 Secure）；同網域子網域應改回 lax，見 DEPLOY.md。
4. **私人房憑證**目前「邀請碼或密碼任一正確即可入」；若產品要求兩者皆需，調整 join 邏輯。
5. 限流/上限數字（建房 5/hr 等）為自訂預設，依實際流量調整。
6. Docker 映像與 Postgres/Redis 真實連線未在本機驗證（開發環境無 Docker），
   整合測試以 in-memory adapter 覆蓋同一介面；部署前請以 docker compose 實跑一次。
7. 真實金鑰（DeepSeek/Google/Turnstile/寄信 API）未驗證：AI 關鍵字/複查品質、各家
   `response_format: json_object` 相容性、OAuth 流程需以真實憑證測試。
8. 建議上線前：滲透測試、依賴漏洞掃描（pnpm audit）、Redis/Postgres 備份與 TLS、
   監控告警（/metrics 已提供攔截數/AI 失敗率/佇列長度）。

## 回報漏洞
請私下聯絡部署者，勿公開揭露未修復漏洞；回報時請勿附上他人聊天原文或個資。
