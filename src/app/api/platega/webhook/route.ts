import { sql } from "drizzle-orm";
import { db } from "@/db";
import { orders } from "@/db/schema";
import { botSend } from "@/bot/manager";
import { adminChatIds, getOrderByPlategaId, logEvent, markOrderPaid, type NotifyFn } from "@/lib/orders";
import { parseCallback, plategaConfig, verifyCallbackHeaders } from "@/lib/platega";
import { getSettings } from "@/lib/settings";
import { money } from "@/lib/format";

export const dynamic = "force-dynamic";

const notify: NotifyFn = async (chatId, text, buttons) => {
  await botSend(chatId, text, buttons);
};

/**
 * Callback Platega: POST с заголовками X-MerchantId и X-Secret.
 * Статусы: PENDING | CONFIRMED | EXPIRED | CANCELED | FAILED.
 * Провайдер повторяет запрос до 3 раз с интервалом 5 минут, отвечать нужно быстро.
 */
export async function POST(req: Request) {
  const raw = await req.json().catch(() => null);
  const cfgPay = await plategaConfig();
  const merchantId = req.headers.get("x-merchantid");
  const secret = req.headers.get("x-secret");

  if (!verifyCallbackHeaders(merchantId, secret, cfgPay)) {
    await logEvent("platega", "callback.unauthorized", merchantId ?? "—");
    return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  const cb = parseCallback(raw);
  if (!cb.id) return Response.json({ ok: false, error: "no transaction id" }, { status: 400 });

  const row = await getOrderByPlategaId(cb.id);
  if (!row?.order) {
    await logEvent("platega", "callback.unknown", cb.id, { status: cb.status });
    return Response.json({ ok: true, handled: false });
  }

  const order = row.order;
  const cfg = await getSettings();

  if (cb.status === "CONFIRMED") {
    if (cb.amountCents && Math.abs(cb.amountCents - order.totalCents) > 100) {
      await logEvent("platega", "callback.amount_mismatch", order.number, {
        expected: order.totalCents,
        received: cb.amountCents,
      });
      for (const chatId of adminChatIds(cfg)) {
        await botSend(
          chatId,
          `⚠️ Заказ <b>${order.number}</b>: сумма платежа ${money(cb.amountCents)} не совпадает с ожидаемой ${money(order.totalCents)}. Проверьте вручную.`,
        );
      }
      return Response.json({ ok: true, status: "MISMATCH" });
    }

    if (order.status !== "delivered") {
      await markOrderPaid(order.id, {
        method: order.paymentMethod ?? "sbp",
        ref: cb.id,
        provider: "platega",
        actor: "platega",
        notify,
      });
    }
    await logEvent("platega", "callback.confirmed", order.number, { total: order.totalCents });
    return Response.json({ ok: true, status: "CONFIRMED" });
  }

  if (cb.status === "CANCELED" || cb.status === "EXPIRED" || cb.status === "FAILED") {
    await db
      .update(orders)
      .set({ note: `Платёж ${cb.status}`, status: order.status === "awaiting" ? "canceled" : order.status })
      .where(sql`${orders.id} = ${order.id}`);
    if (row.user) {
      await botSend(
        row.user.chatId,
        `⏱ Оплата по заказу <b>${order.number}</b> не прошла (статус ${cb.status}).\n\nСоздайте заказ заново — товар и цена сохранятся.`,
        [[{ text: "🛍 Каталог", data: "cat" }]],
      );
    }
    await logEvent("platega", `callback.${cb.status.toLowerCase()}`, order.number);
    return Response.json({ ok: true, status: cb.status });
  }

  return Response.json({ ok: true, status: cb.status ?? "PENDING" });
}
