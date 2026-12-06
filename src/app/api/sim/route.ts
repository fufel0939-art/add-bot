import { sql } from "drizzle-orm";
import { db } from "@/db";
import { sessions, users } from "@/db/schema";
import { routeUpdate } from "@/bot/manager";
import type { Actor } from "@/bot/engine";

export const dynamic = "force-dynamic";

/**
 * Служебный API для прогона сценариев бота без Telegram (отладка и приёмка).
 * Доступ — по заголовку x-sim-token (SIM_TOKEN, по умолчанию "shopdeck-sim").
 */
const PERSONAS: Record<string, Actor> = {
  guest: { telegramId: "900000001", chatId: "900000001", username: "mira_test", firstName: "Мира" },
  buyer: { telegramId: "771204318", chatId: "771204318", username: "mvk_orlov", firstName: "Максим" },
  admin: {
    telegramId: process.env.TELEGRAM_ADMIN_ID || "111111111",
    chatId: process.env.TELEGRAM_ADMIN_ID || "111111111",
    username: "shop_owner",
    firstName: "Владелец",
  },
};

export async function POST(req: Request) {
  const token = req.headers.get("x-sim-token") ?? "";
  const expected = process.env.SIM_TOKEN || "shopdeck-sim";
  if (token !== expected) return Response.json({ error: "unauthorized" }, { status: 401 });

  const body = (await req.json().catch(() => ({}))) as {
    text?: string;
    data?: string;
    persona?: string;
    reset?: boolean;
  };

  const actor = PERSONAS[body.persona ?? "guest"] ?? PERSONAS.guest;

  if (body.persona === "admin") {
    const [u] = await db.select().from(users).where(sql`${users.telegramId} = ${actor.telegramId}`).limit(1);
    if (u) await db.update(users).set({ isAdmin: true }).where(sql`${users.id} = ${u.id}`);
  }

  if (body.reset) {
    const [u] = await db.select().from(users).where(sql`${users.telegramId} = ${actor.telegramId}`).limit(1);
    if (u) await db.delete(sessions).where(sql`${sessions.userId} = ${u.id}`);
  }

  const replies = await routeUpdate(actor, { text: body.text, data: body.data });
  return Response.json({ ok: true, persona: body.persona ?? "guest", replies });
}
