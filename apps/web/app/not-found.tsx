import Link from "next/link";

export default function NotFound() {
  return (
    <div className="mx-auto w-full max-w-md rounded-2xl border border-line bg-panel p-6 text-center">
      <h1 className="text-lg font-bold text-white">找不到這個頁面</h1>
      <p className="mt-2 text-sm text-slate-400">連結可能已失效，或房間已被關閉。</p>
      <Link
        href="/"
        className="mt-5 inline-block rounded-lg bg-accent px-5 py-2.5 font-semibold text-slate-950 hover:brightness-110"
      >
        回到大廳
      </Link>
    </div>
  );
}
