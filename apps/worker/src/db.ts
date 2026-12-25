/** Worker 精簡 DB：只更新房間 status 與寫稽核摘要（聊天原文永不入庫）。 */
import pg from "pg";
import type { CycleDb } from "./cycle.js";

export class WorkerPgDb implements CycleDb {
  private pool: pg.Pool;
  constructor(databaseUrl: string) {
    this.pool = new pg.Pool({ connectionString: databaseUrl, max: 5 });
  }
  rooms = {
    updateStatus: async (id: string, status: "active" | "closed") => {
      await this.pool.query(`UPDATE rooms SET status=$2 WHERE id=$1`, [id, status]);
    },
  };
  audit = {
    insert: async (rec: { type: string; actorId: string | null; roomId: string | null; summary: string; at: number }) => {
      await this.pool.query(
        `INSERT INTO audit_events (type, actor_id, room_id, summary, at) VALUES ($1,$2,$3,$4,$5)`,
        [rec.type, rec.actorId, rec.roomId, rec.summary.slice(0, 500), rec.at]);
    },
  };
  async close() { await this.pool.end(); }
}
