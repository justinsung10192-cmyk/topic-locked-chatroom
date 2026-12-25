import { io, type Socket } from "socket.io-client";
import { API_BASE } from "./api";
import { getFingerprintHash } from "./fingerprint";

/**
 * 建立 socket.io 連線。登入狀態靠 httpOnly cookie（withCredentials），
 * 前端不持有任何 token。裝置特徵雜湊以 auth 欄位附上供風險判斷（僅雜湊）。
 */
export async function createSocket(): Promise<Socket> {
  const fingerprintHash = await getFingerprintHash();
  return io(API_BASE, {
    withCredentials: true,
    transports: ["websocket", "polling"],
    auth: fingerprintHash ? { fingerprintHash } : {},
    reconnectionAttempts: 5,
    timeout: 10000,
  });
}
