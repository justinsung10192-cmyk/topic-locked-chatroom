"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { createRoomInput, LIMITS } from "@tlc/shared";
import Turnstile, { turnstileEnabled } from "../../../components/Turnstile";
import { ApiError, createRoom, isNetworkError } from "../../../lib/api";

interface Created {
  roomId: string;
  inviteCode: string | null;
  topic: string;
}

export default function NewRoomPage() {
  const router = useRouter();
  const [topic, setTopic] = useState("");
  const [description, setDescription] = useState("");
  const [visibility, setVisibility] = useState<"public" | "private">("public");
  const [password, setPassword] = useState("");
  const [turnstileToken, setTurnstileToken] = useState<string | undefined>(undefined);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needLogin, setNeedLogin] = useState(false);
  const [created, setCreated] = useState<Created | null>(null);
  const [copied, setCopied] = useState(false);

  const submit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setError(null);
    setNeedLogin(false);
    if (turnstileEnabled && !turnstileToken) {
      setError("請先完成人機驗證");
      return;
    }
    const payload = {
      topic: topic.trim(),
      description: description.trim(),
      visibility,
      ...(visibility === "private" && password ? { password } : {}),
      ...(turnstileToken ? { turnstileToken } : {}),
    };
    const parsed = createRoomInput.safeParse(payload);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const field = issue?.path.join(".");
      setError(
        field === "topic"
          ? `主題名稱需 ${LIMITS.topicMin}–${LIMITS.topicMax} 個字`
          : field === "password"
            ? `房間密碼需 ${LIMITS.roomPasswordMin}–${LIMITS.roomPasswordMax} 個字`
            : field === "description"
              ? `主題說明最多 ${LIMITS.descriptionMax} 個字`
              : "輸入格式不正確，請檢查後再試",
      );
      return;
    }
    setSubmitting(true);
    try {
      const { room, inviteCode } = await createRoom(parsed.data);
      if (inviteCode) {
        // 暫存供進入房間時 join 使用；邀請碼本身只在下方顯示這一次。
        try {
          sessionStorage.setItem(`tlc:invite:${room.id}`, inviteCode);
        } catch {
          /* 忽略 */
        }
        setCreated({ roomId: room.id, inviteCode, topic: room.topic });
      } else {
        router.push(`/rooms/${encodeURIComponent(room.id)}`);
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setNeedLogin(true);
        setError("建立房間需要先登入。");
      } else {
        setError(
          isNetworkError(e)
            ? "無法連線到伺服器，請確認 API 已啟動後再試。"
            : e instanceof Error
              ? e.message
              : "建立失敗，請稍後再試",
        );
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (created) {
    return (
      <div className="mx-auto w-full max-w-lg">
        <section className="rounded-2xl border border-emerald-500/40 bg-panel p-6">
          <h1 className="text-xl font-bold text-white">私人房間已建立</h1>
          <p className="mt-2 text-sm text-slate-300">
            主題：<span className="font-semibold text-white">{created.topic}</span>
          </p>
          <p className="mt-1 break-all text-sm text-slate-400">房間 ID：{created.roomId}</p>
          <div className="mt-4 rounded-xl border border-yellow-500/40 bg-yellow-500/10 p-4">
            <p className="text-sm font-semibold text-yellow-200">邀請碼（僅顯示這一次，請立刻保存）</p>
            <p className="mt-2 break-all font-mono text-lg tracking-wide text-white">{created.inviteCode}</p>
            <p className="mt-2 text-xs leading-relaxed text-yellow-100/70">
              離開本頁後無法再查看邀請碼。把房間 ID 與邀請碼給想邀請的人，對方即可從大廳的私人房間入口加入。
            </p>
            <button
              type="button"
              className="mt-3 rounded-lg border border-yellow-400/60 px-3 py-1.5 text-sm text-yellow-100 hover:bg-yellow-500/20"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(created.inviteCode ?? "");
                  setCopied(true);
                } catch {
                  setCopied(false);
                }
              }}
            >
              {copied ? "已複製" : "複製邀請碼"}
            </button>
          </div>
          <button
            type="button"
            onClick={() => router.push(`/rooms/${encodeURIComponent(created.roomId)}`)}
            className="mt-5 w-full rounded-lg bg-accent px-4 py-2.5 font-semibold text-slate-950 hover:brightness-110"
          >
            進入房間
          </button>
        </section>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-lg">
      <h1 className="text-2xl font-bold text-white">建立房間</h1>
      <p className="mt-2 text-sm leading-relaxed text-slate-400">
        房間一旦建立，主題就鎖定了：所有人（包含建立者）都必須圍繞主題聊天，沒有房主特權。
        主題寫得越具體，離題判斷越準確。
      </p>

      <form onSubmit={submit} className="mt-6 space-y-5 rounded-2xl border border-line bg-panel p-5">
        <label className="block">
          <span className="mb-1 flex justify-between text-sm text-slate-300">
            主題名稱
            <span className="text-xs text-slate-500">
              {topic.trim().length}/{LIMITS.topicMax}
            </span>
          </span>
          <input
            value={topic}
            onChange={(e) => setTopic(e.target.value)}
            maxLength={LIMITS.topicMax}
            placeholder="例如：2026 年台灣職棒季後賽預測"
            required
            className="w-full rounded-lg border border-line bg-ink px-3 py-2.5 text-white outline-none focus:border-accent"
          />
        </label>

        <label className="block">
          <span className="mb-1 flex justify-between text-sm text-slate-300">
            主題說明
            <span className="text-xs text-slate-500">
              {description.trim().length}/{LIMITS.descriptionMax}
            </span>
          </span>
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            maxLength={LIMITS.descriptionMax}
            rows={4}
            placeholder="說明這個房間可以聊什麼、範圍到哪裡。寫得越清楚，越不容易誤判離題。"
            className="w-full resize-y rounded-lg border border-line bg-ink px-3 py-2.5 text-white outline-none focus:border-accent"
          />
        </label>

        <fieldset>
          <legend className="mb-2 text-sm text-slate-300">公開程度</legend>
          <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="公開程度">
            {(
              [
                { value: "public", label: "公開房間", hint: "出現在大廳，任何人可進" },
                { value: "private", label: "私人房間", hint: "憑邀請碼或密碼進入" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={visibility === opt.value}
                onClick={() => setVisibility(opt.value)}
                className={`rounded-xl border px-3 py-3 text-left transition-colors ${
                  visibility === opt.value
                    ? "border-accent bg-accent/10 text-white"
                    : "border-line bg-ink text-slate-300 hover:border-slate-500"
                }`}
              >
                <span className="block text-sm font-semibold">{opt.label}</span>
                <span className="mt-0.5 block text-xs text-slate-400">{opt.hint}</span>
              </button>
            ))}
          </div>
        </fieldset>

        {visibility === "private" && (
          <label className="block">
            <span className="mb-1 block text-sm text-slate-300">
              房間密碼（選填，{LIMITS.roomPasswordMin}–{LIMITS.roomPasswordMax} 個字）
            </span>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              maxLength={LIMITS.roomPasswordMax}
              autoComplete="new-password"
              placeholder="不設定則只能用邀請碼進入"
              className="w-full rounded-lg border border-line bg-ink px-3 py-2.5 text-white outline-none focus:border-accent"
            />
          </label>
        )}

        <Turnstile onToken={setTurnstileToken} />

        {error && (
          <p className="text-sm text-red-300" role="alert">
            {error}
            {needLogin && (
              <Link href="/login" className="ml-2 font-semibold text-accent hover:underline">
                前往登入
              </Link>
            )}
          </p>
        )}

        <button
          type="submit"
          disabled={submitting}
          className="w-full rounded-lg bg-accent px-4 py-2.5 font-semibold text-slate-950 hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {submitting ? "建立中…" : "建立房間"}
        </button>
      </form>
    </div>
  );
}
