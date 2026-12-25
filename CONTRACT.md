# 跨套件契約（所有批次必須遵守，勿自行更改介面）

套件名：`@tlc/shared`、`@tlc/security`、`@tlc/moderation`、`@tlc/ai-adapter`。
全部 ESM（`"type":"module"`）、TypeScript strict、Node >=20。
每套件 `package.json`：`main/types/exports` 指向 `dist/`，scripts：`build`(tsc)、`typecheck`(tsc --noEmit)、`test`(vitest run)。
tsconfig 繼承根目錄 `tsconfig.base.json`，`module/moduleResolution: NodeNext`，import 相對路徑須帶 `.js` 副檔名。
測試用 vitest，放在各套件 `test/` 目錄。版本統一：typescript ^5.7、vitest ^2.1、zod ^3.24、tsx ^4.19。

## @tlc/shared 匯出（已由協調者建立，勿改）
型別：`Visibility, ReviewStatus, KeywordSet, RoomSummary, ChatMessage, MeterUpdate,
HardViolationKind, HardViolation, ScreenResult, ReviewedMessage, ScoreBreakdown`
Zod：`createRoomInput, joinRoomInput, sendMessageInput, emailAuthInput, keywordSetSchema, envSchema, parseEnv()`
常數：`LIMITS, EVENTS, ERROR_CODES, REDIS_KEYS`（key 前綴函數）、`meterChannel(userId, roomId)`

## @tlc/security 必須匯出
- `normalizeText(input: string): { text: string; compact: string }`（NFKC、去零寬/控制、全半形、重複符號壓縮；compact=去空白符號的還原形）
- `detectHardViolation(raw: string): HardViolation | null`（URL/短網址/IP/混淆拆字/聯絡方式+意圖/手機/中文數字/+886/Email 變形/引流組合；減誤傷評分）
- `hashIp(ip: string, secret: string): string`、`hashFingerprint(fp: string, secret: string): string`（HMAC-SHA256 hex）
- `extractClientIp(headers, remoteAddress, trustedProxies: string[]): string`
- `createRateLimiter(redis | null)`：`check(key, limit, windowSec): Promise<{allowed, remaining, retryAfterSec}>`；有 redis 用 Lua 滑動視窗，null 用 in-memory（僅 dev/test）。匯出 `RATE_LIMIT_LUA`、`KICK_LUA` 不在此（moderation）。
- `hashPassword(pw): Promise<string>`、`verifyPassword(hash, pw): Promise<boolean>`（Argon2id，@node-rs/argon2）
- `generateInviteCode(): { code: string; codeHash: string }`、`hashInviteCode(code): string`（crypto.randomBytes，存 SHA-256 雜湊）
- `verifyTurnstile(token, secret, remoteIp?, fetchFn?): Promise<boolean>`；`createTurnstileVerifier(env)` 回傳 `(token, ip?) => Promise<boolean>`，development 且未設 secret 時 mock 通過，production 缺 secret 拋錯。
- `isOriginAllowed(origin, allowedOrigins): boolean`、`securityHeaders(): Record<string,string>`（CSP/HSTS/nosniff/frame-ancestors/Referrer-Policy）
- `createLogger(name): {info,warn,error,debug}` 脫敏：遞迴遮罩 ip/password/cookie/token/apiKey/authorization/content/text 等鍵，永不印聊天原文。

## @tlc/moderation 必須匯出
- `screenMessage(text: string, kw: KeywordSet): ScreenResult`（正規化後關鍵字快篩；回傳 suspectedOffTopic、matchedOn、matchedOff、provisionalSeverity 0-100）
- `recomputeScore(input: { messages: ReviewedMessage[]; hardViolations: {at:number; kind:string}[]; now: number; config?: Partial<ScoreConfig> }): ScoreBreakdown` 純函數：滑動視窗嚴重度加權 + 連續切題獎勵（降分）+ 時間衰減 + 硬違規權重，clamp 0-100。
- `DEFAULT_SCORE_CONFIG: ScoreConfig`
- `createKickGuard(redis | null)`：`tryKick(roomId, userId, cooldownSec): Promise<boolean>`（Lua 原子，null 時 in-memory 原子）、`isCoolingDown(roomId, userId): Promise<{cooling:boolean; until:number|null}>`、`setCooldown(...)`。匯出 `KICK_LUA`。
- `assessRisk(input:{userCooldown:boolean; ipCooldown:boolean; fingerprintCooldown:boolean; sharedIpSignal?:boolean}): {action:'allow'|'challenge'|'block'; score:number}`（共享 IP 不得單獨 block）

## @tlc/ai-adapter 必須匯出
- `interface LLMProvider { chat(req:{system:string; user:string; timeoutMs?:number}): Promise<string> }`
- `createOpenAICompatibleProvider(opts:{baseUrl,apiKey,model,fetchFn?,timeoutMs?,maxConcurrency?}): LLMProvider`（逾時、併發上限、指數退避重試 429/5xx、熔斷器）
- `class CircuitBreaker`（closed/open/half-open，可注入 now）
- `generateKeywords(provider|null, topic, description, cache?): Promise<KeywordSet & {degraded:boolean}>`（防 injection 包裝、Zod 驗證、數量/長度限制、去重、相似主題快取 key=正規化主題雜湊；provider null/失敗 → TF/分詞降級 degraded:true，永不回裸房）
- `reviewRoom(provider, input:{topic,description,scopeSummary,keywords,messages:{id,userId,text,flagged,at}[]}): Promise<{messageId,severity,verdict:'on_topic'|'off_topic'}[]>`（nonce delimiter、JSON 包裝、Zod 驗證、幻覺 ID 丟棄、clamp；失敗回 [] fail-safe）
- `fallbackKeywords(topic, description): KeywordSet`

## apps/api
Fastify + Socket.io（REDIS_URL 存在時掛 @socket.io/redis-adapter）。
Store 抽象：Redis 實作 + Memory 實作（dev/test）；DB 抽象：pg 參數化 + Memory（dev/test）。
REST：POST /api/auth/email/request、/api/auth/email/verify、GET /api/auth/google、GET /api/auth/google/callback、POST /api/auth/logout、GET /api/me、GET /api/rooms、POST /api/rooms、POST /api/rooms/:id/join、GET /api/rooms/:id、GET /healthz、GET /readyz、GET /metrics。**禁止**任何房主管理端點。
Socket 事件見 shared EVENTS。儀表只送 `meterChannel(userId, roomId)`。
匯出 `buildApp(envOverrides?)` 供整合測試（不 listen），`src/index.ts` 才 listen。
Worker 透過 Redis Pub/Sub 頻道 `tlc:worker-events` 通知 api 廣播；無 Redis（dev 單機）時 api 內建同程序排程可選（env WORKER_EMBEDDED=true），但 apps/worker 仍須獨立可跑。

## apps/worker
`runReviewCycle(deps)` 可單元測試；`src/index.ts` 每 REVIEW_INTERVAL_MS（預設 30000）以分散式鎖（Redis SET NX PX / in-memory）掃活躍房、雙軌複查、重算、原子踢人、發 Pub/Sub、閒置清房。

## apps/web
Next.js App Router，`NEXT_PUBLIC_API_URL` 指向 api。繁中 UI。禁止 dangerouslySetInnerHTML。
