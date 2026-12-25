"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import Turnstile, { turnstileEnabled } from "../../components/Turnstile";
import { API_BASE, getAuthMethods, getMe, isNetworkError, requestEmailLink, type MeUser } from "../../lib/api";

export default function LoginPage() {
  const [email, setEmail] = useState("");
  const [turnstileToken, setTurnstileToken] = useState<string | undefined>(undefined);
  const [submitting, setSubmitting] = useState(false);
  const [sent, setSent] = useState(false);
  const [devLink, setDevLink] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [user, setUser] = useState<MeUser | null>(null);
  // null=查詢中；false=後端未設定寄信，只顯示 Google 登入。查詢失敗時保守顯示 Google。
  const [emailEnabled, setEmailEnabled] = useState<boolean | null>(null);

  useEffect(() => {
    getMe()
      .then(setUser)
      .catch(() => setUser(null));
    getAuthMethods()
      .then((m) => setEmailEnabled(m.emailLoginEnabled))
      .catch(() => setEmailEnabled(false));
  }, []);

  const submit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setError(null);
    setDevLink(null);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setError("請輸入有效的 Email 地址");
      return;
    }
    if (turnstileEnabled && !turnstileToken) {
      setError("請先完成人機驗證");
      return;
    }
    setSubmitting(true);
    try {
      const result = await requestEmailLink(email.trim(), turnstileToken);
      setSent(true);
      setDevLink(result.devLink);
    } catch (e) {
      setError(
        isNetworkError(e)
          ? `無法連線到伺服器（${API_BASE}），請確認 API 已啟動後再試。`
          : e instanceof Error
            ? e.message
            : "寄送失敗，請稍後再試",
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="mx-auto w-full max-w-md">
      <h1 className="text-2xl font-bold text-white">登入</h1>
      <p className="mt-2 text-sm text-slate-400">
        {emailEnabled ? "不用記密碼：用 Email 登入連結或 Google 帳號即可。" : "不用記密碼：用 Google 帳號即可登入。"}
      </p>

      {user ? (
        <section className="mt-6 rounded-2xl border border-line bg-panel p-5">
          <p className="text-sm text-slate-300">
            你已以 <span className="font-semibold text-white">{user.displayName}</span> 登入。
          </p>
          <Link
            href="/"
            className="mt-4 inline-block rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-slate-950 hover:brightness-110"
          >
            回到大廳
          </Link>
        </section>
      ) : (
        <section className="mt-6 rounded-2xl border border-line bg-panel p-5">
          {emailEnabled === null ? (
            <p className="text-sm text-slate-400">載入登入方式…</p>
          ) : emailEnabled ? (
            <>
          <form onSubmit={submit} className="space-y-4">
            <label className="block">
              <span className="mb-1 block text-sm text-slate-300">Email</span>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                autoComplete="email"
                required
                className="w-full rounded-lg border border-line bg-ink px-3 py-2.5 text-white outline-none focus:border-accent"
              />
            </label>
            <Turnstile onToken={setTurnstileToken} />
            {error && (
              <p className="text-sm text-red-300" role="alert">
                {error}
              </p>
            )}
            {sent && (
              <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-200" role="status">
                <p>登入連結已寄出，請到信箱點開連結完成登入（連結有時效，請盡快使用）。</p>
                {devLink && (
                  <p className="mt-2 break-all">
                    開發模式連結：
                    <a href={devLink} className="ml-1 font-medium text-accent underline">
                      點此直接登入
                    </a>
                  </p>
                )}
              </div>
            )}
            <button
              type="submit"
              disabled={submitting}
              className="w-full rounded-lg bg-accent px-4 py-2.5 font-semibold text-slate-950 hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitting ? "寄送中…" : "寄送登入連結"}
            </button>
          </form>

          <div className="my-5 flex items-center gap-3 text-xs text-slate-500" aria-hidden>
            <span className="h-px flex-1 bg-line" />
            或
            <span className="h-px flex-1 bg-line" />
          </div>
            </>
          ) : (
            <p className="mb-5 text-sm text-slate-400">目前僅支援 Google 登入</p>
          )}

          <a
            href={`${API_BASE}/api/auth/google`}
            className="block w-full rounded-lg border border-line bg-panel2 px-4 py-2.5 text-center font-medium text-white hover:border-accent"
          >
            使用 Google 登入
          </a>
        </section>
      )}
    </div>
  );
}
