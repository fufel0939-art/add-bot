import { SQL, desc, sql } from "drizzle-orm";
import { db } from "@/db";
import { auditLogs, orders, payments, products, stockItems, users } from "@/db/schema";
import { money, plural } from "@/lib/format";
import { ORDER_STATUS, PAY_METHODS } from "@/lib/constants";
import { getSettings, template } from "@/lib/settings";

export { ORDER_STATUS, PAY_METHODS };

export type BotButton = { text: string; data: string };
export type NotifyFn = (chatId: string, text: string, buttons?: BotButton[][]) => Promise<void>;

export const FULFILL: Record<string, { label: string; emoji: string }> = {
  none: { label: "не запрошен", emoji: "🕓" },
  requested: { label: "ждёт выдачи", emoji: "📥" },
  issued: { label: "выдан", emoji: "✅" },
};

async function rawRows<T = Record<string, unknown>>(query: SQL): Promise<T[]> {
  const res = (await db.execute(query)) as unknown as { rows?: T[] } | T[];
  return Array.isArray(res) ? res : (res.rows ?? []);
}

export async function logEvent(actor: string, action: string, entity?: string, meta?: Record<string, unknown>) {
  try {
    await db.insert(auditLogs).values({ actor, action, entity, meta: meta ?? null });
  } catch (err) {
    console.error("[audit] failed", err);
  }
}

export async function orderNumber(): Promise<string> {
  const rows = await db.select({ c: sql<number>`count(*)::int` }).from(orders);
  return `SD-${new Date().getFullYear()}-${String((rows[0]?.c ?? 0) + 1).padStart(4, "0")}`;
}

export async function availableStock(productId: number): Promise<number> {
  const rows = await db
    .select({ c: sql<number>`count(*)::int` })
    .from(stockItems)
    .where(sql`${stockItems.productId} = ${productId} and ${stockItems.status} = 'available'`);
  return rows[0]?.c ?? 0;
}

export async function getOrderWithUser(orderId: number) {
  const [row] = await db
    .select({ order: orders, user: users, product: products })
    .from(orders)
    .leftJoin(users, sql`${users.id} = ${orders.userId}`)
    .leftJoin(products, sql`${products.id} = ${orders.productId}`)
    .where(sql`${orders.id} = ${orderId}`)
    .limit(1);
  return row ?? null;
}

export async function getOrderByPlategaId(plategaId: string) {
  const [row] = await db
    .select({ order: orders, user: users })
    .from(orders)
    .leftJoin(users, sql`${users.id} = ${orders.userId}`)
    .where(sql`${orders.plategaId} = ${plategaId}`)
    .limit(1);
  return row ?? null;
}

/** Оплата подтверждена провайдером или вручную: статус paid, ждём запрос выдачи от покупателя. */
export async function markOrderPaid(
  orderId: number,
  opts: { method?: string; ref?: string; provider?: string; actor?: string; notify?: NotifyFn; silent?: boolean } = {},
): Promise<boolean> {
  const row = await getOrderWithUser(orderId);
  if (!row?.order || !row.user) return false;
  const order = row.order;
  if (["paid", "delivered"].includes(order.status)) return true;
  if (order.status === "refunded") return false;

  const method = opts.method ?? order.paymentMethod ?? "manual";
  await db
    .update(orders)
    .set({
      status: "paid",
      paidAt: new Date(),
      paymentMethod: method,
      paymentRef: opts.ref ?? order.paymentRef,
      provider: opts.provider ?? order.provider,
      fulfillState: "none",
    })
    .where(sql`${orders.id} = ${orderId}`);

  await db.insert(payments).values({
    orderId,
    method,
    provider: opts.provider ?? "platega",
    amountCents: order.totalCents,
    status: "succeeded",
    providerRef: opts.ref ?? null,
  });

  await db
    .update(users)
    .set({
      ordersCount: sql`${users.ordersCount} + 1`,
      totalSpentCents: sql`${users.totalSpentCents} + ${order.totalCents}`,
    })
    .where(sql`${users.id} = ${order.userId}`);

  await logEvent(opts.actor ?? "platega", "order.paid", order.number, { total: order.totalCents, method });

  if (opts.notify && !opts.silent) {
    const cfg = await getSettings();
    await opts.notify(
      row.user.chatId,
      template(cfg.payment_success_message, {
        name: row.user.firstName ?? "друг",
        order: order.number,
        product: order.productName,
        total: money(order.totalCents, order.currency),
        shop: cfg.shop_name,
      }),
      [
        [{ text: "📦 Получить товар", data: `req:${orderId}` }],
        [{ text: "📦 Мои заказы", data: "ord" }],
      ],
    );
    for (const chatId of adminChatIds(cfg)) {
      await opts.notify(
        chatId,
        `💰 <b>Оплачено</b> · ${order.number}\n${order.productName} × ${order.quantity}\n${money(order.totalCents, order.currency)} · ${PAY_METHODS[method]?.label ?? method}`,
      );
    }
  }
  return true;
}

export function adminChatIds(cfg: Record<string, string>): string[] {
  const raw = `${cfg.admin_ids ?? ""} ${process.env.TELEGRAM_ADMIN_ID ?? ""}`;
  return Array.from(new Set(raw.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)));
}

/** Покупатель нажал «Получить товар» — уведомляем админов. */
export async function requestFulfillment(orderId: number, notify?: NotifyFn): Promise<boolean> {
  const row = await getOrderWithUser(orderId);
  if (!row?.order || !row.user) return false;
  if (!["paid", "delivered"].includes(row.order.status)) return false;
  if (row.order.fulfillState !== "none") return true;

  await db
    .update(orders)
    .set({ fulfillState: "requested", requestedAt: new Date() })
    .where(sql`${orders.id} = ${orderId}`);
  await logEvent("bot", "order.requested", row.order.number);

  if (notify) {
    const cfg = await getSettings();
    const stock = row.product ? await availableStock(row.product.id) : 0;
    for (const chatId of adminChatIds(cfg)) {
      await notify(
        chatId,
        [
          `📥 <b>Запрос выдачи</b> · ${row.order.number}`,
          `${row.order.productName} × ${row.order.quantity}`,
          `${money(row.order.totalCents, row.order.currency)} · ${PAY_METHODS[row.order.paymentMethod ?? ""]?.label ?? "—"}`,
          `Покупатель: ${row.user.username ? `@${row.user.username}` : row.user.telegramId} (${row.user.firstName ?? ""})`,
          row.order.email ? `Email: ${row.order.email}` : "",
          row.product ? `На складе свободно: ${stock}` : "",
          "",
          "Откройте /admin → «Очередь выдачи» и выдайте товар.",
        ]
          .filter(Boolean)
          .join("\n"),
      );
    }
  }
  return true;
}

/** Взять следующие свободные позиции со склада под заказ. */
export async function takeFromStock(orderId: number, productId: number, qty: number): Promise<string[]> {
  const rows = await rawRows<{ id: number; code: string }>(sql`
    update ${stockItems}
    set status = 'sold', order_id = ${orderId}, sold_at = now()
    where id in (
      select id from ${stockItems}
      where product_id = ${productId} and status = 'available'
      order by id
      limit ${qty}
      for update skip locked
    )
    returning id, code
  `);
  return rows.map((r) => r.code);
}

/** Админ выдаёт товар вручную: текст/код уходит покупателю. */
export async function issueOrder(
  orderId: number,
  payload: string,
  opts: { actor?: string; notify?: NotifyFn; consumeStock?: boolean } = {},
): Promise<boolean> {
  const row = await getOrderWithUser(orderId);
  if (!row?.order || !row.user) return false;
  const order = row.order;
  if (!["paid", "delivered"].includes(order.status)) return false;

  let finalPayload = payload.trim();
  if (opts.consumeStock && order.productId) {
    const codes = await takeFromStock(orderId, order.productId, order.quantity);
    if (codes.length) finalPayload = codes.join("\n");
  }
  if (!finalPayload) return false;

  const warranty =
    row.product && row.product.warrantyDays > 0
      ? `${row.product.warrantyDays} ${plural(row.product.warrantyDays, ["день", "дня", "дней"])}`
      : "по факту активации";

  const cfg = await getSettings();
  await db
    .update(orders)
    .set({
      status: "delivered",
      fulfillState: "issued",
      deliveryPayload: finalPayload,
      deliveredAt: new Date(),
    })
    .where(sql`${orders.id} = ${orderId}`);

  if (row.product) {
    await db
      .update(products)
      .set({ salesCount: sql`${products.salesCount} + ${order.quantity}` })
      .where(sql`${products.id} = ${row.product.id}`);
  }

  await logEvent(opts.actor ?? "admin", "order.issued", order.number, { by: opts.actor ?? "admin" });

  if (opts.notify) {
    await opts.notify(
      row.user.chatId,
      template(cfg.delivery_message, {
        name: row.user.firstName ?? "друг",
        payload: finalPayload,
        warranty,
        shop: cfg.shop_name,
        support: cfg.support_username ? `@${cfg.support_username.replace("@", "")}` : cfg.support_email,
        order: order.number,
        total: money(order.totalCents, order.currency),
      }),
    );
  }
  return true;
}

export async function cancelOrder(orderId: number, reason = "Отменён") {
  const [order] = await db.select().from(orders).where(sql`${orders.id} = ${orderId}`).limit(1);
  if (!order || order.status === "delivered") return false;
  await db
    .update(orders)
    .set({ status: "canceled", note: reason, fulfillState: "none" })
    .where(sql`${orders.id} = ${orderId}`);
  await db
    .update(stockItems)
    .set({ status: "available", orderId: null, soldAt: null })
    .where(sql`${stockItems.orderId} = ${orderId}`);
  await logEvent("admin", "order.canceled", order.number, { reason });
  return true;
}

export async function refundOrder(orderId: number, reason: string, notify?: NotifyFn) {
  const row = await getOrderWithUser(orderId);
  if (!row?.order) return false;
  const order = row.order;
  const wasPaid = ["paid", "delivered"].includes(order.status);
  await db
    .update(orders)
    .set({ status: "refunded", note: reason, fulfillState: "none" })
    .where(sql`${orders.id} = ${orderId}`);
  await db.insert(payments).values({
    orderId,
    method: order.paymentMethod ?? "manual",
    provider: order.provider,
    amountCents: -order.totalCents,
    status: "refunded",
  });
  await db
    .update(stockItems)
    .set({ status: "void", orderId: null, soldAt: null })
    .where(sql`${stockItems.orderId} = ${orderId}`);
  if (wasPaid && row.user) {
    await db
      .update(users)
      .set({
        totalSpentCents: sql`greatest(${users.totalSpentCents} - ${order.totalCents}, 0)`,
        ordersCount: sql`greatest(${users.ordersCount} - 1, 0)`,
      })
      .where(sql`${users.id} = ${order.userId}`);
  }
  await logEvent("admin", "order.refunded", order.number, { reason });
  if (notify && row.user) {
    await notify(row.user.chatId, `↩️ По заказу <b>${order.number}</b> оформлен возврат.\nПричина: ${reason}`);
  }
  return true;
}

/** Очередь на выдачу: оплаченные и запрошенные заказы. */
export async function fulfillmentQueue(limit = 12) {
  return db
    .select({ order: orders, user: users, product: products })
    .from(orders)
    .leftJoin(users, sql`${users.id} = ${orders.userId}`)
    .leftJoin(products, sql`${products.id} = ${orders.productId}`)
    .where(sql`${orders.status} in ('paid','delivered') and ${orders.fulfillState} <> 'issued'`)
    .orderBy(sql`case when ${orders.fulfillState} = 'requested' then 0 else 1 end`, desc(orders.paidAt))
    .limit(limit);
}

export async function statsOverview() {
  const [row] = await db
    .select({
      revenueToday: sql<number>`coalesce(sum(${orders.totalCents}) filter (where ${orders.status} in ('paid','delivered') and ${orders.paidAt} > date_trunc('day', now())), 0)::int`,
      revenue7: sql<number>`coalesce(sum(${orders.totalCents}) filter (where ${orders.status} in ('paid','delivered') and ${orders.paidAt} > now() - interval '7 days'), 0)::int`,
      revenue30: sql<number>`coalesce(sum(${orders.totalCents}) filter (where ${orders.status} in ('paid','delivered') and ${orders.paidAt} > now() - interval '30 days'), 0)::int`,
      orders30: sql<number>`count(*) filter (where ${orders.createdAt} > now() - interval '30 days')::int`,
      queue: sql<number>`count(*) filter (where ${orders.status} = 'paid' and ${orders.fulfillState} <> 'issued')::int`,
      awaiting: sql<number>`count(*) filter (where ${orders.status} = 'awaiting')::int`,
      refunds: sql<number>`count(*) filter (where ${orders.status} = 'refunded' and ${orders.createdAt} > now() - interval '30 days')::int`,
    })
    .from(orders);
  const [clients] = await db
    .select({
      total: sql<number>`count(*)::int`,
      fresh7: sql<number>`count(*) filter (where ${users.createdAt} > now() - interval '7 days')::int`,
    })
    .from(users);
  return { ...row, clients };
}
