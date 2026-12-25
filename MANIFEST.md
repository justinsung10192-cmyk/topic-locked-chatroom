# MANIFEST — 主題防離題即時聊天室

狀態圖例：pending / in_progress / done / blocked。證據欄填指令與通過數。

| 批次 | 範圍 | 狀態 | 證據 |
|---|---|---|---|
| B0 | 根目錄骨架、pnpm workspace、docker-compose、.env.example、packages/shared（契約/Zod/env） | done | 檔案已建立，待全域 test 驗證 |
| B1 | 階段2 packages/security（正規化、硬攔截、IP/指紋 HMAC、Lua 限流、Turnstile、Argon2id、CSRF/Origin、脫敏 logger）+ 單元測試 | done | security 83 tests pass |
| B2 | 階段2 packages/moderation（快篩、整體重算純函數、原子踢人 Lua+in-memory）+ 單元測試 | done | moderation 21 tests pass |
| B3 | 階段3 packages/ai-adapter（LLMProvider/DeepSeek、關鍵字生成+降級+快取、30s 雙軌複查、防 injection、熔斷/退避）+ 測試 | done | ai-adapter 31 tests pass |
| B4 | 階段4 apps/api（Fastify+Socket.io、Auth、房間、訊息管線、儀表隔離、health/metrics）+ 整合測試 | done | api 10 integration tests pass |
| B5 | 階段4 apps/worker（30s 排程、分散式鎖、雙軌複查、重算、踢人、閒置清理）+ 測試 | done | worker 7 tests pass |
| B6 | 階段5 apps/web（Next.js 繁中 UI 全流程）+ build + 截圖 | done | web build pass + screenshots docs/screenshots/ (5) |
| B7 | 階段6 README.md、SECURITY.md、全域 typecheck/test/build 驗收 | done | typecheck all pass; total 158 tests pass; README/SECURITY done |

## 驗收紅線（摘要，詳見規格書）
房主零特權（無 kick/ban/updateKeywords/setStrictness 端點，測試證明）；硬違規不廣播；
flagged 照常廣播不模糊；儀表僅自己可見（user:{userId}:meter:{roomId}）；
聊天原文不進 Postgres、Redis 短 TTL、全員離開緩衝後清房但冷卻保留；
IP/指紋 HMAC 雜湊不明文；production 缺密鑰 fail-fast；mock 僅 development。
