"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { getMe, logout, type MeUser } from "../lib/api";

export default function Nav() {
  const pathname = usePathname();
  const router = useRouter();
  const [user, setUser] = useState<MeUser | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let alive = true;
    getMe()
      .then((u) => {
        if (alive) setUser(u);
      })
      .catch(() => {
        if (alive) setUser(null);
      })
      .finally(() => {
        if (alive) setLoaded(true);
      });
    return () => {
      alive = false;
    };
  }, [pathname]);

  const linkCls = (href: string) =>
    `rounded-lg px-3 py-1.5 text-sm transition-colors ${
      pathname === href ? "bg-panel2 text-white" : "text-slate-300 hover:bg-panel2 hover:text-white"
    }`;

  return (
    <header className="sticky top-0 z-20 border-b border-line bg-ink/90 backdrop-blur">
      <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center gap-x-2 gap-y-2 px-4 py-3">
        <Link href="/" className="mr-2 flex items-center gap-2 font-bold text-white">
          <span aria-hidden className="inline-block h-2.5 w-2.5 rounded-full bg-accent" />
          主題鎖定聊天室
        </Link>
        <nav aria-label="主要導覽" className="flex flex-wrap items-center gap-1">
          <Link href="/" className={linkCls("/")}>
            大廳
          </Link>
          <Link href="/rooms/new" className={linkCls("/rooms/new")}>
            建立房間
          </Link>
        </nav>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {!loaded ? (
            <span className="text-sm text-slate-500">載入中…</span>
          ) : user ? (
            <>
              <span className="max-w-[10rem] truncate text-sm text-slate-300" title={user.displayName}>
                {user.displayName}
              </span>
              <button
                type="button"
                className="rounded-lg border border-line px-3 py-1.5 text-sm text-slate-200 hover:bg-panel2"
                onClick={async () => {
                  try {
                    await logout();
                  } catch {
                    /* 登出失敗仍回到未登入畫面 */
                  }
                  setUser(null);
                  router.push("/");
                  router.refresh();
                }}
              >
                登出
              </button>
            </>
          ) : (
            <Link
              href="/login"
              className="rounded-lg bg-accent px-3 py-1.5 text-sm font-semibold text-slate-950 hover:brightness-110"
            >
              登入
            </Link>
          )}
        </div>
      </div>
    </header>
  );
}
