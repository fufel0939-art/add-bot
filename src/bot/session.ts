import { sql } from "drizzle-orm";
import { db } from "@/db";
import { sessions } from "@/db/schema";

export type SessionState = { state: string; data: Record<string, unknown> };

export async function getSession(userId: number): Promise<SessionState> {
  const rows = await db.select().from(sessions).where(sql`${sessions.userId} = ${userId}`).limit(1);
  if (rows[0]) return { state: rows[0].state, data: (rows[0].data ?? {}) as Record<string, unknown> };
  await db.insert(sessions).values({ userId, state: "idle", data: {} });
  return { state: "idle", data: {} };
}

export async function setSession(userId: number, state: string, data: Record<string, unknown> = {}): Promise<void> {
  await db
    .insert(sessions)
    .values({ userId, state, data })
    .onConflictDoUpdate({ target: sessions.userId, set: { state, data, updatedAt: new Date() } });
}

/** Алиасы для админ-ветки бота: та же таблица состояний. */
export const adminSession = getSession;
export const setAdminSession = setSession;
