import { sql } from "drizzle-orm";
import { db } from "@/db";
import { auditLogs, broadcasts, orders, products, promos, stockItems, users } from "@/db/schema";

function mulberry32(a: number) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rnd = mulberry32(20260214);
const pick = <T,>(arr: T[]): T => arr[Math.floor(rnd() * arr.length)];
const int = (min: number, max: number) => Math.floor(rnd() * (max - min + 1)) + min;
const CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const token = (len: number) => Array.from({ length: len }, () => CHARS[Math.floor(rnd() * CHARS.length)]).join("");
const uuid = () =>
  `${token(8)}-${token(4)}-${token(4)}-${token(4)}-${token(12)}`.toLowerCase();

type CatalogItem = {
  slug: string;
  name: string;
  category: string;
  priceCents: number;
  compareAtCents: number | null;
  accent: string;
  description: string;
  warrantyDays: number;
  stock: number;
  makeCode: () => string;
};

/** Все цены — в пределах лимита платёжного провайдера (10 000 ₽ за транзакцию). */
const CATALOG: CatalogItem[] = [
  {
    slug: "premium-3",
    name: "Telegram Premium · 3 месяца",
    category: "Подписки",
    priceCents: 44900,
    compareAtCents: 54900,
    accent: "⭐",
    warrantyDays: 30,
    stock: 24,
    makeCode: () => `https://t.me/premium?giftcode=${token(14)}`,
    description: "Гифт-ссылка на 3 месяца Premium. Активируется в один тап, регион не важен.",
  },
  {
    slug: "premium-12",
    name: "Telegram Premium · 12 месяцев",
    category: "Подписки",
    priceCents: 999000,
    compareAtCents: 1299000,
    accent: "💎",
    warrantyDays: 60,
    stock: 8,
    makeCode: () => `https://t.me/premium?giftcode=${token(14)}`,
    description: "Годовая гифт-ссылка Premium. Максимальная выгода за месяц в пределах лимита оплаты.",
  },
  {
    slug: "guide-shop",
    name: "Гайд «Магазин в Telegram за 7 дней»",
    category: "Гайды",
    priceCents: 89000,
    compareAtCents: 120000,
    accent: "📘",
    warrantyDays: 0,
    stock: 40,
    makeCode: () => `https://files.shopdeck.app/guide/tg-shop-7d/${token(10).toLowerCase()}`,
    description: "PDF на 84 страницы: ниша, витрина, бот, платежи, трафик + 6 шаблонов объявлений.",
  },
  {
    slug: "keynote-license",
    name: "Лицензия Keynote-бота · 30 дней",
    category: "Лицензии",
    priceCents: 129000,
    compareAtCents: null,
    accent: "🤖",
    warrantyDays: 30,
    stock: 15,
    makeCode: () => `${token(4)}-${token(4)}-${token(4)}-${token(4)}`,
    description: "Ключ активации витрины-бота на 30 дней: до 500 товаров, статистика, ручная выдача.",
  },
  {
    slug: "notion-orders",
    name: "Шаблон Notion «Учёт заказов»",
    category: "Шаблоны",
    priceCents: 59000,
    compareAtCents: 79000,
    accent: "🗂",
    warrantyDays: 0,
    stock: 30,
    makeCode: () => `https://notion.so/templates/shopdeck-orders-${token(8).toLowerCase()}`,
    description: "Дубликат шаблона: заказы, склад кодов, клиенты, воронка и дашборд выручки.",
  },
  {
    slug: "emoji-pack",
    name: "Пак приватных эмодзи-статусов",
    category: "Цифра",
    priceCents: 29000,
    compareAtCents: null,
    accent: "🎭",
    warrantyDays: 14,
    stock: 22,
    makeCode: () => `https://t.me/addemoji/${token(12).toLowerCase()}`,
    description: "48 анимированных эмодзи для статусов Premium. Ссылка-инвайт, действует бессрочно.",
  },
];

const CUSTOMERS: Array<[string, string, string, string]> = [
  ["771204318", "mvk_orlov", "Максим", "mvk.orlov@gmail.com"],
  ["612994017", "katya.design", "Катя", "katya.design@mail.ru"],
  ["508112344", "sasha_notion", "Саша", "sasha.notion@yandex.ru"],
  ["449002188", "dmitry_smm", "Дмитрий", "d.smm@bk.ru"],
  ["390118274", "lena_shops", "Лена", "lena.shops@gmail.com"],
  ["301884552", "artem_dev", "Артём", "artem.dev@yandex.ru"],
  ["288190043", "nastya_k", "Настя", "nastya.k@mail.ru"],
  ["270094118", "igor_traffic", "Игорь", "igor.traffic@gmail.com"],
  ["255118990", "olga_pm", "Ольга", "olga.pm@yandex.ru"],
  ["231004771", "ruslan_tg", "Руслан", "ruslan.tg@mail.ru"],
  ["199283744", "vika_content", "Вика", "vika.content@gmail.com"],
  ["180029384", "pavel_bots", "Павел", "pavel.bots@yandex.ru"],
  ["170293841", "danil_marketing", "Данил", "danil.m@mail.ru"],
  ["162003918", "sonya_ui", "Соня", "sonya.ui@gmail.com"],
  ["150992833", "nikita_sales", "Никита", "nikita.sales@bk.ru"],
  ["140029384", "alina_hr", "Алина", "alina.hr@yandex.ru"],
];

const STATUS_PLAN: Array<[string, number]> = [
  ["delivered", 62],
  ["paid", 8],
  ["awaiting", 10],
  ["canceled", 8],
  ["refunded", 4],
  ["pending", 8],
];

function rollStatus(): string {
  const total = STATUS_PLAN.reduce((s, [, w]) => s + w, 0);
  let r = rnd() * total;
  for (const [status, weight] of STATUS_PLAN) {
    r -= weight;
    if (r <= 0) return status;
  }
  return "delivered";
}

let started = false;

export async function ensureSeed(): Promise<void> {
  if (started) return;
  started = true;
  try {
    const existing = await db.select({ c: sql<number>`count(*)::int` }).from(products);
    if ((existing[0]?.c ?? 0) > 0) return;
    await seedAll();
    console.log("[shopdeck] demo data seeded");
  } catch (err) {
    console.error("[shopdeck] seed failed:", err);
  }
}

async function seedAll() {
  const productRows: Array<CatalogItem & { id: number }> = [];

  for (const item of CATALOG) {
    const [row] = await db
      .insert(products)
      .values({
        slug: item.slug,
        name: item.name,
        category: item.category,
        description: item.description,
        priceCents: item.priceCents,
        compareAtCents: item.compareAtCents,
        accent: item.accent,
        stockMode: "keys",
        warrantyDays: item.warrantyDays,
        sortOrder: productRows.length,
      })
      .returning();
    productRows.push({ ...item, id: row.id });

    const codes = Array.from({ length: item.stock }, () => ({
      productId: row.id,
      code: item.makeCode(),
      status: "available",
    }));
    if (codes.length) await db.insert(stockItems).values(codes);
  }

  const userRows: Array<{ id: number; username: string; firstName: string; email: string }> = [];
  for (const [telegramId, username, firstName, email] of CUSTOMERS) {
    const [row] = await db
      .insert(users)
      .values({ telegramId, chatId: telegramId, username, firstName, email, isSubscribed: rnd() > 0.12 })
      .returning();
    userRows.push({ id: row.id, username, firstName, email });
  }

  const now = Date.now();
  let orderNo = 0;
  const inserts: Array<Record<string, unknown>> = [];

  for (let day = 45; day >= 0; day -= 1) {
    const perDay = day < 3 ? int(2, 5) : day < 14 ? int(1, 4) : int(0, 3);
    for (let i = 0; i < perDay; i += 1) {
      const product = pick(productRows);
      const customer = pick(userRows);
      const qty = rnd() > 0.85 ? 2 : 1;
      const status = day === 0 && rnd() > 0.5 ? "awaiting" : rollStatus();
      const hasDiscount = rnd() > 0.74;
      const subtotal = product.priceCents * qty;
      const discount = hasDiscount ? Math.round(subtotal * 0.1) : 0;
      const createdAt = new Date(now - day * 86400000 - int(0, 20) * 3600000);
      const paid = ["paid", "delivered", "refunded"].includes(status);
      const paidAt = paid ? new Date(createdAt.getTime() + int(2, 25) * 60000) : null;
      orderNo += 1;
      inserts.push({
        number: `SD-${createdAt.getFullYear()}-${String(orderNo).padStart(4, "0")}`,
        userId: customer.id,
        productId: product.id,
        productName: product.name,
        quantity: qty,
        subtotalCents: subtotal,
        discountCents: discount,
        totalCents: subtotal - discount,
        currency: "RUB",
        status,
        fulfillState: status === "delivered" ? "issued" : status === "paid" ? (rnd() > 0.4 ? "requested" : "none") : "none",
        email: customer.email,
        provider: paid || status === "awaiting" ? "platega" : null,
        plategaId: paid || status === "awaiting" ? uuid() : null,
        paymentMethod: paid || status === "awaiting" ? pick(["sbp", "crypto"]) : null,
        paymentRef: paid ? uuid() : null,
        note: status === "refunded" ? "Код не активировался, возврат согласован" : null,
        requestedAt: status === "paid" || status === "delivered" ? new Date((paidAt ?? createdAt).getTime() + 60000) : null,
        createdAt,
        paidAt,
        deliveredAt: status === "delivered" ? new Date((paidAt ?? createdAt).getTime() + int(4, 40) * 60000) : null,
      });
    }
  }

  const created = await db.insert(orders).values(inserts as never).returning();

  for (const order of created) {
    if (order.status !== "delivered" || !order.productId) continue;
    const free = await db
      .select({ id: stockItems.id, code: stockItems.code })
      .from(stockItems)
      .where(sql`${stockItems.productId} = ${order.productId} and ${stockItems.status} = 'available'`)
      .limit(order.quantity);
    if (!free.length) continue;
    for (const item of free) {
      await db
        .update(stockItems)
        .set({ status: "sold", orderId: order.id, soldAt: order.deliveredAt ?? order.createdAt })
        .where(sql`${stockItems.id} = ${item.id}`);
    }
    await db
      .update(orders)
      .set({ deliveryPayload: free.map((f) => f.code).join("\n") })
      .where(sql`${orders.id} = ${order.id}`);
  }

  await db.update(products).set({
    salesCount: sql`(select coalesce(sum(${orders.quantity}), 0)::int from ${orders} where ${orders.productId} = ${products.id} and ${orders.status} in ('paid','delivered'))`,
  });

  for (const customer of userRows) {
    const agg = await db
      .select({
        c: sql<number>`count(*)::int`,
        sum: sql<number>`coalesce(sum(${orders.totalCents}), 0)::int`,
      })
      .from(orders)
      .where(sql`${orders.userId} = ${customer.id} and ${orders.status} in ('paid','delivered')`);
    await db
      .update(users)
      .set({
        ordersCount: agg[0]?.c ?? 0,
        totalSpentCents: agg[0]?.sum ?? 0,
        lastSeenAt: new Date(now - int(0, 20) * 3600000),
      })
      .where(sql`${users.id} = ${customer.id}`);
  }

  await db.insert(promos).values([
    { code: "WELCOME10", discountType: "percent", value: 10, usedCount: 34, isActive: true },
    { code: "START500", discountType: "fixed", value: 50000, usedCount: 11, isActive: true },
    {
      code: "VIP15",
      discountType: "percent",
      value: 15,
      minTotalCents: 100000,
      maxUses: 50,
      usedCount: 18,
      expiresAt: new Date(now + 18 * 86400000),
      isActive: true,
    },
  ]);

  await db.insert(broadcasts).values([
    {
      title: "🔥 Промокод VIP15 до воскресенья",
      message: "🔥 До воскресенья 23:59 МСК промокод <b>VIP15</b> даёт −15% на заказы от 1 000 ₽.",
      audience: "all",
      status: "done",
      total: 16,
      sent: 15,
      failed: 1,
      createdAt: new Date(now - 6 * 86400000),
      finishedAt: new Date(now - 6 * 86400000 + 38000),
    },
    {
      title: "💎 Завезли годовые Premium",
      message: "💎 В наличии 8 годовых гифт-ссылок Premium по 9 990 ₽. Выдача вручную, обычно за 10 минут.",
      audience: "buyers",
      status: "done",
      total: 10,
      sent: 10,
      failed: 0,
      createdAt: new Date(now - 14 * 86400000),
      finishedAt: new Date(now - 14 * 86400000 + 22000),
    },
  ]);

  const logSeed: Array<[string, string, string, Record<string, unknown>]> = [
    ["admin", "settings.update", "platega_merchant_id", { masked: true }],
    ["admin", "stock.import", "premium-3", { added: 24 }],
    ["admin", "promo.create", "VIP15", { value: 15 }],
    ["bot", "order.requested", "SD-2026-0007", {}],
    ["admin", "order.issued", "SD-2026-0007", { by: "admin" }],
    ["platega", "order.paid", "SD-2026-0012", { method: "sbp" }],
    ["admin", "broadcast.send", "VIP15", { sent: 15 }],
  ];
  await db.insert(auditLogs).values(
    logSeed.map(([actor, action, entity, meta], i) => ({
      actor,
      action,
      entity,
      meta,
      createdAt: new Date(now - (logSeed.length - i) * 5400000),
    })),
  );
}
