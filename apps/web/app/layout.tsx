import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import Nav from "../components/Nav";
import "./globals.css";

export const metadata: Metadata = {
  title: "主題鎖定聊天室",
  description: "每個房間鎖定一個主題，離題會被標記與計分，聊回主題就能降分。",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="zh-Hant-TW">
      <body className="min-h-screen bg-ink font-sans text-slate-100 antialiased">
        <Nav />
        <main className="mx-auto w-full max-w-6xl px-4 py-6">{children}</main>
        <footer className="mx-auto w-full max-w-6xl px-4 pb-8 pt-2 text-xs text-slate-500">
          請圍繞房間主題聊天。離題訊息會被標記並計入你的離題指數；連結與聯絡方式等硬違規會直接攔截。
        </footer>
      </body>
    </html>
  );
}
