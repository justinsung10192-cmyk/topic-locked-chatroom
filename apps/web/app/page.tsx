"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import type { RoomSummary } from "@tlc/shared";
import { API_BASE, getMe, isNetworkError, listRooms, type MeUser } from "../lib/api";

type LoadState =
  | { kind: "loading" }
  | { kind: "ready"; rooms: RoomSummary[]; user: MeUser | null }
  | { kind: "offline" }
  | { kind: "error"; message: string };

export default function LobbyPage() {
  const router = useRouter();
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [privateRoomId, setPrivateRoomId] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [privatePassword, setPrivatePassword] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setState({ kind: "loading" });
    try {
      const [rooms, user] = await Promise.all([listRooms(), getMe().catch(() => null)]);
      setState({ kind: "ready", rooms, user });
    } catch (e) {
      if (isNetworkError(e)) setState({ kind: "offline" });
      else setState({ kind: "error", message: e instanceof Error ? e.message : "載入失敗" });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const enterPrivate = (ev: React.FormEvent) => {
    ev.preventDefault();
    const id = privateRoomId.trim();
    if (!id) {
      setFormError("請輸入房間 ID");
      return;
    }
    if (!inviteCode.trim() && !privatePassword) {
      setFormError("請輸入邀請碼或房間密碼");
      return;
    }
    // 密碼不放 URL，暫存 sessionStorage 供房間頁使用一次後清除。
    if (privatePassword) {
      try {
        sessionStorage.setItem(`tlc:pw:${id}`, privatePassword);
      } catch {
        /* 忽略 */
      }
    }
    const q = inviteCode.trim() ? `?invite=${encodeURIComponent(inviteCode.trim())}` : "";
    router.push(`/rooms/${encodeURIComponent(id)}${q}`);
  };

  return (
    <div className="space-y-8">
      <section>
        <h1 className="text-2xl font-bold text-white sm:text-3xl">公開大廳</h1>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-slate-400">
          每個房間鎖定一個主題。進房後請圍繞主題聊天：離題會被標記並計入你自己的離題指數，
          聊回主題可以降分；貼連結、聯絡方式等內容會被直接攔截。
        </p>
        {state.kind === "ready" && !state.user && (
          <p className="mt-4 rounded-xl border border-line bg-panel px-4 py-3 text-sm text-slate-300">
            你尚未登入。登入後才能建立房間與加入聊天。
            <Link href="/login" className="ml-2 font-semibold text-accent hover:underline">
              前往登入
            </Link>
          </p>
        )}
      </section>

      {state.kind === "loading" && (
        <p className="text-sm text-slate-400" role="status">
          正在載入房間列表…
        </p>
      )}

      {state.kind === "offline" && (
        <section className="rounded-2xl border border-yellow-500/40 bg-yellow-500/10 p-5" role="alert">
          <h2 className="font-semibold text-yellow-200">目前連不上伺服器</h2>
          <p className="mt-2 text-sm leading-relaxed text-yellow-100/80">
            後端 API（{API_BASE}）尚未啟動或無法連線，所以房間列表暫時載不出來。畫面其他功能仍可瀏覽。
          </p>
          <p className="mt-2 text-sm text-yellow-100/80">
            本機開發請先在專案根目錄啟動 API：
            <code className="mx-1 rounded bg-black/40 px-1.5 py-0.5 font-mono text-xs">pnpm dev:api</code>
            ，再重新整理本頁。
          </p>
          <button
            type="button"
            onClick={() => void load()}
            className="mt-4 rounded-lg bg-yellow-400 px-4 py-2 text-sm font-semibold text-slate-950 hover:brightness-110"
          >
            重新載入
          </button>
        </section>
      )}

      {state.kind === "error" && (
        <section className="rounded-2xl border border-red-500/40 bg-red-500/10 p-5" role="alert">
          <h2 className="font-semibold text-red-200">載入失敗</h2>
          <p className="mt-1 text-sm text-red-100/80">{state.message}</p>
          <button
            type="button"
            onClick={() => void load()}
            className="mt-4 rounded-lg border border-red-400/50 px-4 py-2 text-sm text-red-100 hover:bg-red-500/20"
          >
            重試
          </button>
        </section>
      )}

      {state.kind === "ready" && (
        <section aria-label="公開房間列表">
          {state.rooms.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-line bg-panel p-8 text-center">
              <p className="text-slate-300">目前還沒有公開房間。</p>
              <Link
                href="/rooms/new"
                className="mt-4 inline-block rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-slate-950 hover:brightness-110"
              >
                建立第一個房間
              </Link>
            </div>
          ) : (
            <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {state.rooms.map((room) => (
                <li key={room.id} className="flex flex-col rounded-2xl border border-line bg-panel p-5">
                  <div className="flex items-start justify-between gap-2">
                    <h2 className="min-w-0 break-words font-semibold text-white">{room.topic}</h2>
                    <span
                      className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                        room.visibility === "public"
                          ? "bg-emerald-500/15 text-emerald-300"
                          : "bg-violet-500/15 text-violet-300"
                      }`}
                    >
                      {room.visibility === "public" ? "公開" : "私人"}
                    </span>
                  </div>
                  <p className="mt-2 line-clamp-3 flex-1 break-words text-sm leading-relaxed text-slate-400">
                    {room.description || "（無主題說明）"}
                  </p>
                  <div className="mt-4 flex items-center justify-between gap-2">
                    <span className="text-xs text-slate-500">目前 {room.memberCount} 人在房內</span>
                    <Link
                      href={`/rooms/${encodeURIComponent(room.id)}`}
                      className="rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-slate-950 hover:brightness-110"
                    >
                      進入
                    </Link>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      <section aria-label="私人房間入口" className="rounded-2xl border border-line bg-panel p-5">
        <h2 className="font-semibold text-white">加入私人房間</h2>
        <p className="mt-1 text-sm text-slate-400">輸入房主給你的房間 ID 與邀請碼（或房間密碼）即可進入。</p>
        <form onSubmit={enterPrivate} className="mt-4 grid gap-3 sm:grid-cols-3">
          <label className="block">
            <span className="mb-1 block text-xs text-slate-400">房間 ID</span>
            <input
              value={privateRoomId}
              onChange={(e) => setPrivateRoomId(e.target.value)}
              placeholder="例如 room_abc123"
              autoComplete="off"
              className="w-full rounded-lg border border-line bg-ink px-3 py-2 text-sm text-white outline-none focus:border-accent"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs text-slate-400">邀請碼</span>
            <input
              value={inviteCode}
              onChange={(e) => setInviteCode(e.target.value)}
              placeholder="邀請碼"
              autoComplete="off"
              className="w-full rounded-lg border border-line bg-ink px-3 py-2 text-sm text-white outline-none focus:border-accent"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs text-slate-400">或房間密碼</span>
            <input
              type="password"
              value={privatePassword}
              onChange={(e) => setPrivatePassword(e.target.value)}
              placeholder="房間密碼（若有設定）"
              autoComplete="off"
              className="w-full rounded-lg border border-line bg-ink px-3 py-2 text-sm text-white outline-none focus:border-accent"
            />
          </label>
          {formError && (
            <p className="text-sm text-red-300 sm:col-span-3" role="alert">
              {formError}
            </p>
          )}
          <div className="sm:col-span-3">
            <button
              type="submit"
              className="rounded-lg border border-accent px-4 py-2 text-sm font-semibold text-accent hover:bg-accent/10"
            >
              進入私人房間
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
