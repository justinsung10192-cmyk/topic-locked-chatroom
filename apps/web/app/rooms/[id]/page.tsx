"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Socket } from "socket.io-client";
import { EVENTS, LIMITS, type ChatMessage, type MeterUpdate, type RoomSummary } from "@tlc/shared";
import Meter from "../../../components/Meter";
import Turnstile, { turnstileEnabled } from "../../../components/Turnstile";
import { ApiError, getMe, getRoom, isNetworkError, joinRoom } from "../../../lib/api";
import { createSocket } from "../../../lib/socket";

type Phase = "joining" | "needCredentials" | "needLogin" | "joined" | "error";

interface Credentials {
  inviteCode?: string;
  password?: string;
  turnstileToken?: string;
}

function asRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

function pickUntil(raw: unknown): number | null {
  const body = asRecord(raw);
  const err = asRecord(body.error);
  for (const v of [body.until, body.cooldownUntil, err.until, err.cooldownUntil]) {
    if (typeof v === "number" && v > 0) return v > 1e12 ? v : v * 1000;
    if (typeof v === "string" && v) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) return n > 1e12 ? n : n * 1000;
    }
  }
  return null;
}

function ReviewBadge({ message }: { message: ChatMessage }) {
  const status = message.reviewStatus;
  if (status === "pending" || (status === "none" && message.flagged)) {
    return (
      <span className="rounded bg-yellow-500/20 px-1.5 py-0.5 text-[11px] font-medium text-yellow-300">
        待複查
      </span>
    );
  }
  if (status === "confirmed_off_topic") {
    return (
      <span className="rounded bg-red-500/20 px-1.5 py-0.5 text-[11px] font-medium text-red-300">
        確認離題
      </span>
    );
  }
  if (status === "cleared") {
    return (
      <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[11px] font-medium text-emerald-300">
        已平反
      </span>
    );
  }
  return null;
}

export default function RoomPage() {
  const params = useParams<{ id: string }>();
  const roomId = decodeURIComponent(params.id ?? "");
  const router = useRouter();

  const [phase, setPhase] = useState<Phase>("joining");
  const [phaseMessage, setPhaseMessage] = useState<string | null>(null);
  const [room, setRoom] = useState<RoomSummary | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [meter, setMeter] = useState<MeterUpdate | null>(null);
  const [memberCount, setMemberCount] = useState<number | null>(null);
  const [myId, setMyId] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [roomClosed, setRoomClosed] = useState(false);
  const [blockedNotice, setBlockedNotice] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);

  const [inviteInput, setInviteInput] = useState("");
  const [passwordInput, setPasswordInput] = useState("");
  const [turnstileToken, setTurnstileToken] = useState<string | undefined>(undefined);
  const [joinSubmitting, setJoinSubmitting] = useState(false);

  const socketRef = useRef<Socket | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);
  const initialCredsRef = useRef<Credentials>({});

  const upsertMessage = useCallback((msg: ChatMessage) => {
    if (!msg || typeof msg.id !== "string") return;
    setMessages((prev) => {
      const idx = prev.findIndex((m) => m.id === msg.id);
      const next = idx >= 0 ? prev.map((m, i) => (i === idx ? { ...m, ...msg } : m)) : [...prev, msg];
      return next.sort((a, b) => a.at - b.at);
    });
  }, []);

  const goCooldown = useCallback(
    (until: number | null) => {
      socketRef.current?.disconnect();
      router.push(until ? `/cooldown?until=${until}` : "/cooldown");
    },
    [router],
  );

  const connect = useCallback(async () => {
    const socket = await createSocket();
    socketRef.current = socket;

    socket.on("connect", () => {
      setConnected(true);
      socket.emit(EVENTS.joinRoom, { roomId }, (ack: unknown) => {
        const body = asRecord(ack);
        const err = asRecord(body.error);
        const code = typeof err.code === "string" ? err.code : typeof body.code === "string" ? body.code : null;
        if (code === "COOLDOWN" || body.ok === false) {
          const until = pickUntil(ack);
          if (code === "COOLDOWN" || until) {
            goCooldown(until);
            return;
          }
          if (typeof err.message === "string") setToast(err.message);
        }
        const history = body.messages ?? body.history;
        if (Array.isArray(history)) {
          history.forEach((m) => upsertMessage(m as ChatMessage));
        }
        if (body.room && typeof body.room === "object") setRoom(body.room as RoomSummary);
        if (typeof body.memberCount === "number") setMemberCount(body.memberCount);
        if (body.meter && typeof body.meter === "object") setMeter(body.meter as MeterUpdate);
      });
    });
    socket.on("disconnect", () => setConnected(false));
    socket.on("connect_error", (err: Error) => {
      setConnected(false);
      if (/unauthor|auth|login/i.test(err.message)) setPhase("needLogin");
      else setToast("即時連線失敗，正在嘗試重連…");
    });

    socket.on(EVENTS.messageNew, (msg: ChatMessage) => upsertMessage(msg));
    socket.on(EVENTS.messageUpdated, (msg: ChatMessage) => upsertMessage(msg));
    socket.on(EVENTS.messageBlocked, () => {
      // 僅自己收到；不顯示偵測細節，只給通用提示。
      setBlockedNotice("你的訊息已被攔截：內容包含不允許的項目（例如連結或聯絡方式），未送出給其他人。");
    });
    socket.on(EVENTS.meterUpdate, (update: MeterUpdate) => {
      if (update && (!update.roomId || update.roomId === roomId)) setMeter(update);
    });
    socket.on(EVENTS.roomMembers, (raw: unknown) => {
      if (typeof raw === "number") setMemberCount(raw);
      else {
        const body = asRecord(raw);
        if (typeof body.memberCount === "number") setMemberCount(body.memberCount);
        else if (typeof body.count === "number") setMemberCount(body.count);
        else if (Array.isArray(body.members)) setMemberCount(body.members.length);
      }
    });
    socket.on(EVENTS.kicked, (raw: unknown) => goCooldown(pickUntil(raw)));
    socket.on(EVENTS.roomClosed, () => {
      setRoomClosed(true);
      setToast("這個房間已關閉。");
    });
    socket.on(EVENTS.error, (raw: unknown) => {
      const body = asRecord(raw);
      const err = asRecord(body.error);
      const code = typeof err.code === "string" ? err.code : typeof body.code === "string" ? body.code : null;
      if (code === "COOLDOWN") {
        goCooldown(pickUntil(raw));
        return;
      }
      const message =
        (typeof err.message === "string" && err.message) ||
        (typeof body.message === "string" && body.message) ||
        "發生錯誤，請稍後再試";
      setToast(message);
    });
  }, [roomId, upsertMessage, goCooldown]);

  const attemptJoin = useCallback(
    async (creds: Credentials, fromForm: boolean) => {
      setPhase("joining");
      setPhaseMessage(null);
      try {
        const me = await getMe().catch(() => null);
        if (me) setMyId(me.id);
        await joinRoom(roomId, creds);
      } catch (e) {
        if (e instanceof ApiError) {
          if (e.status === 401) {
            setPhase("needLogin");
            return;
          }
          if (e.code === "COOLDOWN" || e.until) {
            goCooldown(e.until);
            return;
          }
          if (isNetworkError(e)) {
            setPhase("error");
            setPhaseMessage("無法連線到伺服器，請確認 API 已啟動後再試。");
            return;
          }
          if (e.status === 404) {
            setPhase("error");
            setPhaseMessage("找不到這個房間，可能已被關閉或 ID 不正確。");
            return;
          }
          // 其餘（403/400 等）視為需要邀請碼/密碼
          setPhase("needCredentials");
          setPhaseMessage(fromForm ? e.message : null);
          return;
        }
        setPhase("error");
        setPhaseMessage("加入房間失敗，請稍後再試。");
        return;
      }
      setPhase("joined");
      getRoom(roomId)
        .then((r) => {
          if (r) {
            setRoom(r);
            if (typeof r.memberCount === "number") setMemberCount(r.memberCount);
          }
        })
        .catch(() => {
          /* 房間資訊拿不到不影響聊天 */
        });
      await connect();
    },
    [roomId, connect, goCooldown],
  );

  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    const inviteFromQuery = query.get("invite") ?? "";
    let invite = inviteFromQuery;
    let password = "";
    try {
      if (!invite) invite = sessionStorage.getItem(`tlc:invite:${roomId}`) ?? "";
      password = sessionStorage.getItem(`tlc:pw:${roomId}`) ?? "";
      if (password) sessionStorage.removeItem(`tlc:pw:${roomId}`);
    } catch {
      /* 忽略 */
    }
    if (invite) setInviteInput(invite);
    const creds: Credentials = {
      ...(invite ? { inviteCode: invite } : {}),
      ...(password ? { password } : {}),
    };
    initialCredsRef.current = creds;
    void attemptJoin(creds, false);
    return () => {
      socketRef.current?.disconnect();
      socketRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomId]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 5000);
    return () => clearTimeout(t);
  }, [toast]);

  const submitCredentials = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (turnstileEnabled && !turnstileToken) {
      setPhaseMessage("請先完成人機驗證");
      return;
    }
    setJoinSubmitting(true);
    await attemptJoin(
      {
        ...(inviteInput.trim() ? { inviteCode: inviteInput.trim() } : {}),
        ...(passwordInput ? { password: passwordInput } : {}),
        ...(turnstileToken ? { turnstileToken } : {}),
      },
      true,
    );
    setJoinSubmitting(false);
  };

  const send = () => {
    const text = input.trim();
    const socket = socketRef.current;
    if (!text || !socket || roomClosed || sending) return;
    setSending(true);
    setBlockedNotice(null);
    socket.timeout(8000).emit(
      EVENTS.sendMessage,
      { roomId, text },
      (err: Error | null, ack: unknown) => {
        setSending(false);
        if (err) {
          setToast("訊息送出逾時，請確認連線後再試。");
          return;
        }
        const body = asRecord(ack);
        const ackErr = asRecord(body.error);
        if (body.ok === false || ackErr.code) {
          const code = typeof ackErr.code === "string" ? ackErr.code : null;
          if (code === "COOLDOWN") {
            goCooldown(pickUntil(ack));
            return;
          }
          if (code === "HARD_VIOLATION") {
            setBlockedNotice("你的訊息已被攔截：內容包含不允許的項目（例如連結或聯絡方式），未送出給其他人。");
            setInput("");
            return;
          }
          setToast(typeof ackErr.message === "string" ? ackErr.message : "訊息送出失敗");
          return;
        }
        setInput("");
      },
    );
  };

  if (phase === "joining") {
    return <p className="text-sm text-slate-400" role="status">正在加入房間…</p>;
  }

  if (phase === "needLogin") {
    return (
      <div className="mx-auto w-full max-w-md rounded-2xl border border-line bg-panel p-6 text-center">
        <h1 className="text-lg font-bold text-white">需要先登入</h1>
        <p className="mt-2 text-sm text-slate-400">登入後才能加入房間聊天。</p>
        <Link
          href="/login"
          className="mt-5 inline-block rounded-lg bg-accent px-5 py-2.5 font-semibold text-slate-950 hover:brightness-110"
        >
          前往登入
        </Link>
      </div>
    );
  }

  if (phase === "error") {
    return (
      <div className="mx-auto w-full max-w-md rounded-2xl border border-red-500/40 bg-red-500/10 p-6 text-center" role="alert">
        <h1 className="text-lg font-bold text-red-100">無法加入房間</h1>
        <p className="mt-2 text-sm text-red-100/80">{phaseMessage}</p>
        <div className="mt-5 flex flex-wrap justify-center gap-2">
          <button
            type="button"
            onClick={() => void attemptJoin(initialCredsRef.current, false)}
            className="rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-slate-950 hover:brightness-110"
          >
            重試
          </button>
          <Link href="/" className="rounded-lg border border-line px-4 py-2 text-sm text-slate-200 hover:bg-panel2">
            回到大廳
          </Link>
        </div>
      </div>
    );
  }

  if (phase === "needCredentials") {
    return (
      <div className="mx-auto w-full max-w-md">
        <h1 className="text-xl font-bold text-white">這是私人房間</h1>
        <p className="mt-2 break-all text-sm text-slate-400">房間 ID：{roomId}</p>
        <form onSubmit={submitCredentials} className="mt-5 space-y-4 rounded-2xl border border-line bg-panel p-5">
          <label className="block">
            <span className="mb-1 block text-sm text-slate-300">邀請碼</span>
            <input
              value={inviteInput}
              onChange={(e) => setInviteInput(e.target.value)}
              autoComplete="off"
              placeholder="輸入邀請碼"
              className="w-full rounded-lg border border-line bg-ink px-3 py-2.5 text-white outline-none focus:border-accent"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-sm text-slate-300">或房間密碼</span>
            <input
              type="password"
              value={passwordInput}
              onChange={(e) => setPasswordInput(e.target.value)}
              autoComplete="off"
              placeholder="輸入房間密碼（若有設定）"
              className="w-full rounded-lg border border-line bg-ink px-3 py-2.5 text-white outline-none focus:border-accent"
            />
          </label>
          <Turnstile onToken={setTurnstileToken} />
          {phaseMessage && (
            <p className="text-sm text-red-300" role="alert">
              {phaseMessage}
            </p>
          )}
          <button
            type="submit"
            disabled={joinSubmitting}
            className="w-full rounded-lg bg-accent px-4 py-2.5 font-semibold text-slate-950 hover:brightness-110 disabled:opacity-50"
          >
            {joinSubmitting ? "加入中…" : "加入房間"}
          </button>
          <Link href="/" className="block text-center text-sm text-slate-400 hover:text-slate-200">
            回到大廳
          </Link>
        </form>
      </div>
    );
  }

  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
      <section className="min-w-0 rounded-2xl border border-line bg-panel">
        <header className="border-b border-line px-4 py-3">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <h1 className="min-w-0 break-words text-lg font-bold text-white">
              {room?.topic ?? "聊天室"}
            </h1>
            {room && (
              <span
                className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                  room.visibility === "public"
                    ? "bg-emerald-500/15 text-emerald-300"
                    : "bg-violet-500/15 text-violet-300"
                }`}
              >
                {room.visibility === "public" ? "公開" : "私人"}
              </span>
            )}
            <span className="ml-auto flex items-center gap-2 text-xs text-slate-400">
              <span
                aria-hidden
                className={`inline-block h-2 w-2 rounded-full ${connected ? "bg-emerald-400" : "bg-red-400"}`}
              />
              {connected ? "已連線" : "連線中…"}
              {memberCount !== null && <span>· {memberCount} 人在房內</span>}
            </span>
          </div>
          {room?.description && (
            <p className="mt-1 break-words text-sm text-slate-400">{room.description}</p>
          )}
        </header>

        {/* 手機版儀表：上方摺疊區 */}
        <details className="border-b border-line px-4 py-2 lg:hidden">
          <summary className="cursor-pointer text-sm text-slate-300">
            我的離題指數：{meter ? Math.round(meter.score) : "—"} / 100（點開看儀表板）
          </summary>
          <div className="py-3">
            <Meter meter={meter} />
          </div>
        </details>

        <div
          ref={scrollRef}
          className="chat-scroll h-[52vh] space-y-3 overflow-y-auto px-4 py-4 lg:h-[60vh]"
          aria-live="polite"
          aria-label="訊息列表"
        >
          {messages.length === 0 && (
            <p className="pt-8 text-center text-sm text-slate-500">
              還沒有訊息，圍繞主題說第一句話吧。
            </p>
          )}
          {messages.map((msg) => {
            const mine = myId !== null && msg.userId === myId;
            return (
              <article key={msg.id} className={`flex ${mine ? "justify-end" : "justify-start"}`}>
                <div
                  className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 sm:max-w-[75%] ${
                    mine ? "rounded-br-md bg-sky-600/25" : "rounded-bl-md bg-panel2"
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="text-xs font-semibold text-slate-200">{msg.displayName}</span>
                    <time className="text-[11px] text-slate-500">
                      {new Date(msg.at).toLocaleTimeString("zh-TW", {
                        timeZone: "Asia/Taipei",
                        hour12: false,
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </time>
                    <ReviewBadge message={msg} />
                  </div>
                  <p className="mt-1 whitespace-pre-wrap break-words text-sm leading-relaxed text-slate-100">
                    {msg.text}
                  </p>
                </div>
              </article>
            );
          })}
        </div>

        {blockedNotice && (
          <div className="mx-4 mb-3 rounded-lg border border-red-500/50 bg-red-500/15 px-3 py-2 text-sm text-red-200" role="alert">
            {blockedNotice}
            <button
              type="button"
              onClick={() => setBlockedNotice(null)}
              className="ml-3 text-xs text-red-300 underline"
            >
              知道了
            </button>
          </div>
        )}
        {toast && (
          <div className="mx-4 mb-3 rounded-lg border border-line bg-panel2 px-3 py-2 text-sm text-slate-200" role="status">
            {toast}
          </div>
        )}
        {roomClosed && (
          <div className="mx-4 mb-3 rounded-lg border border-yellow-500/40 bg-yellow-500/10 px-3 py-2 text-sm text-yellow-200" role="alert">
            這個房間已關閉，無法再送出訊息。
            <Link href="/" className="ml-2 font-semibold underline">
              回到大廳
            </Link>
          </div>
        )}

        <form
          className="flex items-end gap-2 border-t border-line px-4 py-3"
          onSubmit={(ev) => {
            ev.preventDefault();
            send();
          }}
        >
          <label className="min-w-0 flex-1">
            <span className="sr-only">輸入訊息</span>
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={() => {
                composingRef.current = false;
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !composingRef.current) {
                  e.preventDefault();
                  send();
                }
              }}
              rows={2}
              maxLength={LIMITS.messageMax}
              disabled={roomClosed}
              placeholder={roomClosed ? "房間已關閉" : "圍繞主題聊聊…（Enter 送出，Shift+Enter 換行）"}
              className="w-full resize-none rounded-xl border border-line bg-ink px-3 py-2.5 text-sm text-white outline-none focus:border-accent disabled:opacity-50"
            />
          </label>
          <div className="flex shrink-0 flex-col items-end gap-1">
            <button
              type="submit"
              disabled={sending || roomClosed || !input.trim()}
              className="rounded-xl bg-accent px-4 py-2.5 text-sm font-semibold text-slate-950 hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {sending ? "送出中" : "送出"}
            </button>
            <span className="text-[11px] text-slate-500">
              {input.length}/{LIMITS.messageMax}
            </span>
          </div>
        </form>
      </section>

      <aside className="hidden lg:block">
        <Meter meter={meter} />
        <p className="mt-3 px-1 text-xs leading-relaxed text-slate-500">
          指數只計算你自己的發言，別人看不到你的分數，你也看不到別人的。
          離題訊息經複查確認後會計分；聊回主題、連續切題可以把分數降下來。
        </p>
      </aside>
    </div>
  );
}
