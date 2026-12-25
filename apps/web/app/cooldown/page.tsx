"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

function formatRemaining(ms: number): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  if (m >= 60) {
    const h = Math.floor(m / 60);
    return `${h} 小時 ${m % 60} 分 ${s} 秒`;
  }
  return `${m} 分 ${String(s).padStart(2, "0")} 秒`;
}

/** 冷卻頁：只顯示倒數，不揭露任何偵測細節。query: until（epoch 毫秒） */
export default function CooldownPage() {
  const [until, setUntil] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const raw = new URLSearchParams(window.location.search).get("until");
    const n = raw ? Number(raw) : NaN;
    setUntil(Number.isFinite(n) && n > 0 ? (n > 1e12 ? n : n * 1000) : null);
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, []);

  const remaining = until !== null ? until - now : null;
  const done = remaining !== null && remaining <= 0;

  return (
    <div className="mx-auto w-full max-w-md">
      <section className="rounded-2xl border border-line bg-panel p-6 text-center">
        <h1 className="text-xl font-bold text-white">{done ? "冷卻結束" : "暫時休息一下"}</h1>
        <p className="mt-3 text-sm leading-relaxed text-slate-400">
          {done
            ? "你可以回到大廳，重新加入房間聊天了。記得圍繞主題發言。"
            : "你目前無法進入該房間。冷卻結束後即可重新加入；回到主題聊天能讓離題指數降下來。"}
        </p>

        {!done && (
          <p className="mt-5 text-3xl font-bold tabular-nums text-white" role="timer" aria-live="off">
            {remaining !== null ? formatRemaining(remaining) : "—"}
          </p>
        )}
        {until !== null && !done && (
          <p className="mt-2 text-xs text-slate-500">
            可重新加入時間：
            {new Date(until).toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false })}
          </p>
        )}

        <Link
          href="/"
          className={`mt-6 inline-block rounded-lg px-5 py-2.5 font-semibold ${
            done
              ? "bg-accent text-slate-950 hover:brightness-110"
              : "border border-line text-slate-200 hover:bg-panel2"
          }`}
        >
          回到大廳
        </Link>
      </section>
    </div>
  );
}
