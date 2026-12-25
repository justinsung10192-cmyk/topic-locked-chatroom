"use client";

import type { MeterUpdate } from "@tlc/shared";

/** 分數顏色分段：綠 <40、黃 40-69、橘 70-89、紅 >=90 */
function scoreColor(score: number): string {
  if (score >= 90) return "#f87171";
  if (score >= 70) return "#fb923c";
  if (score >= 40) return "#facc15";
  return "#4ade80";
}

function scoreLabel(score: number): string {
  if (score >= 90) return "危險，接近上限";
  if (score >= 70) return "偏高，請回到主題";
  if (score >= 40) return "注意，開始偏離";
  return "良好，切題中";
}

function TrendChart({ trend }: { trend: MeterUpdate["trend"] }) {
  const w = 260;
  const h = 56;
  const pad = 4;
  if (trend.length < 2) {
    return (
      <p className="text-xs text-slate-500">趨勢資料累積中，聊幾句後會出現走勢圖。</p>
    );
  }
  const minAt = trend[0].at;
  const maxAt = trend[trend.length - 1].at;
  const span = Math.max(1, maxAt - minAt);
  const points = trend
    .map((p) => {
      const x = pad + ((p.at - minAt) / span) * (w - pad * 2);
      const y = h - pad - (Math.min(100, Math.max(0, p.score)) / 100) * (h - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  const last = trend[trend.length - 1];
  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      className="h-14 w-full"
      role="img"
      aria-label={`離題分數趨勢，最新 ${Math.round(last.score)} 分`}
      preserveAspectRatio="none"
    >
      <line x1={pad} y1={h - pad - 0.4 * (h - pad * 2)} x2={w - pad} y2={h - pad - 0.4 * (h - pad * 2)} stroke="#334155" strokeDasharray="3 3" />
      <line x1={pad} y1={h - pad - 0.7 * (h - pad * 2)} x2={w - pad} y2={h - pad - 0.7 * (h - pad * 2)} stroke="#334155" strokeDasharray="3 3" />
      <polyline points={points} fill="none" stroke={scoreColor(last.score)} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

/**
 * 離題儀表板（僅本人可見，後端只送本人頻道）。
 * 指針半圓儀表 + 分段進度條 + 趨勢小圖 + 最近重算時間。
 */
export default function Meter({ meter }: { meter: MeterUpdate | null }) {
  const score = meter ? Math.min(100, Math.max(0, meter.score)) : 0;
  const color = scoreColor(score);
  // 指針角度：-90deg（0 分，左）到 +90deg（100 分，右）
  const angle = -90 + (score / 100) * 180;
  const rad = (angle * Math.PI) / 180;
  const cx = 80;
  const cy = 78;
  const needleLen = 58;
  const nx = cx + needleLen * Math.sin(rad);
  const ny = cy - needleLen * Math.cos(rad);

  return (
    <section aria-label="我的離題儀表板" className="rounded-2xl border border-line bg-panel p-4">
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold text-slate-200">我的離題指數</h2>
        <span className="text-[11px] text-slate-500">僅自己看得到</span>
      </div>

      <div className="mt-1 flex items-center gap-3">
        <svg viewBox="0 0 160 92" className="h-20 w-36 shrink-0" role="img" aria-label={`離題指數 ${Math.round(score)} 分`}>
          <path d="M 16 78 A 64 64 0 0 1 144 78" fill="none" stroke="#1e293b" strokeWidth="10" strokeLinecap="round" />
          <path
            d="M 16 78 A 64 64 0 0 1 144 78"
            fill="none"
            stroke={color}
            strokeWidth="10"
            strokeLinecap="round"
            strokeDasharray={`${(score / 100) * 201} 201`}
          />
          <line x1={cx} y1={cy} x2={nx} y2={ny} stroke="#e2e8f0" strokeWidth="2.5" strokeLinecap="round" />
          <circle cx={cx} cy={cy} r="4" fill="#e2e8f0" />
          <text x="14" y="92" fontSize="9" fill="#64748b">0</text>
          <text x="138" y="92" fontSize="9" fill="#64748b">100</text>
        </svg>
        <div className="min-w-0">
          <p className="text-3xl font-bold leading-none" style={{ color }}>
            {meter ? Math.round(score) : "—"}
            <span className="ml-1 text-sm font-normal text-slate-400">/ 100</span>
          </p>
          <p className="mt-1 text-xs text-slate-300">{meter ? scoreLabel(score) : "等待伺服器計算"}</p>
          {meter?.provisional && (
            <p className="mt-1 inline-block rounded bg-yellow-500/15 px-1.5 py-0.5 text-[11px] text-yellow-300">
              待複查校準
            </p>
          )}
        </div>
      </div>

      <div
        className="mt-2 h-2.5 w-full overflow-hidden rounded-full bg-slate-800"
        role="progressbar"
        aria-valuenow={Math.round(score)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label="離題指數進度條"
      >
        <div className="h-full rounded-full transition-all duration-500" style={{ width: `${score}%`, backgroundColor: color }} />
      </div>
      <div className="mt-1 flex justify-between text-[10px] text-slate-500">
        <span>切題</span>
        <span>注意 40</span>
        <span>偏高 70</span>
        <span>上限 100</span>
      </div>

      <div className="mt-3">
        <TrendChart trend={meter?.trend ?? []} />
      </div>

      <p className="mt-2 text-[11px] text-slate-500">
        {meter
          ? `最近重算：${new Date(meter.lastRecalculatedAt).toLocaleTimeString("zh-TW", { timeZone: "Asia/Taipei", hour12: false })}`
          : "尚未收到重算結果"}
      </p>
    </section>
  );
}
