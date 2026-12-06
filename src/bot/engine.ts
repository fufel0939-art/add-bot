import { desc, sql } from "drizzle-orm";
import { db } from "@/db";
import { orders, products, promos, sessions, users } from "@/db/schema";
import { dateTime, money, plural } from "@/lib/format";
import { PAY_METHODS } from "@/lib/constants";
import {
  availableStock,
  logEvent,
  markOrderPaid,
  orderNumber,
  requestFulfillment,
  type NotifyFn,
} from "@/lib/orders";
import { getSettings, renderDoc, template } from "@/lib/settings";
import {
  EMAIL_RE,
  PLATEGA_LABEL,
  createTransaction,
  fetchTransaction,
  plategaConfig,
} from "@/lib/platega";

export type Button = { text: string; data: string };
export type Reply = { text: string; buttons?: Button[][]; photo?: string | null };
export type Actor = {
  telegramId: string;
  chatId: string;
  username?: string | null;
  firstName?: string | null;
  lastName?: string | null;
};
export type EngineOpts = { notify?: NotifyFn; clientIp?: string };

type SessionData = {
  productId?: number;
  qty?: number;
  promoId?: number | null;
  promoCode?: string | null;
  discountCents?: number;
  orderId?: number;
  method?: string;
};

const esc = (v: string | number | null | undefined) =>
  String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

/* ------------------------------------------------------------------ */
/*  session & user                                                     */
/* ------------------------------------------------------------------ */

export async function ensureUser(actor: Actor) {
  const existing = await db.select().from(users).where(sql`${users.telegramId} = ${actor.telegramId}`).limit(1);
  if (existing[0]) {
    await db
      .update(users)
      .set({
        username: actor.username ?? existing[0].username,
        firstName: actor.firstName ?? existing[0].firstName,
        lastName: actor.lastName ?? existing[0].lastName,
        chatId: actor.chatId,
        lastSeenAt: new Date(),
      })
      .where(sql`${users.id} = ${existing[0].id}`);
    return existing[0];
  }
  const [created] = await db
    .insert(users)
    .values({
      telegramId: actor.telegramId,
      chatId: actor.chatId,
      username: actor.username ?? null,
      firstName: actor.firstName ?? null,
      lastName: actor.lastName ?? null,
    })
    .returning();
  await logEvent("bot", "user.new", created.username ?? created.telegramId);
  return created;
}

async function getSession(userId: number): Promise<{ state: string; data: SessionData }> {
  const rows = await db.select().from(sessions).where(sql`${sessions.userId} = ${userId}`).limit(1);
  if (rows[0]) return { state: rows[0].state, data: (rows[0].data ?? {}) as SessionData };
  await db.insert(sessions).values({ userId, state: "idle", data: {} });
  return { state: "idle", data: {} };
}

async function setSession(userId: number, state: string, data: SessionData = {}) {
  await db
    .insert(sessions)
    .values({ userId, state, data })
    .onConflictDoUpdate({ target: sessions.userId, set: { state, data, updatedAt: new Date() } });
}

export async function clearSession(userId: number) {
  await setSession(userId, "idle", {});
}

const MENU: Button[][] = [
  [
    { text: "🛍 Каталог", data: "cat" },
    { text: "📦 Мои заказы", data: "ord" },
  ],
  [
    { text: "🎟 Промокод", data: "promo" },
    { text: "💳 Оплата и гарантия", data: "info" },
  ],
  [
    { text: "📄 Документы", data: "docs" },
    { text: "🆘 Поддержка", data: "sup" },
  ],
];
const BACK_MENU: Button[][] = [[{ text: "⬅ В меню", data: "menu" }]];

/* ------------------------------------------------------------------ */
/*  screens                                                            */
/* ------------------------------------------------------------------ */

async function catalogScreen(): Promise<Reply> {
  const cfg = await getSettings();
  const items = await db
    .select()
    .from(products)
    .where(sql`${products.isActive} = true`)
    .orderBy(products.sortOrder, products.id)
    .limit(14);

  if (!items.length) return { text: "Витрина пока пуста — товары скоро появятся 🌱", buttons: BACK_MENU };

  const cats = Array.from(new Set(items.map((i) => i.category)));
  const buttons: Button[][] = items.map((p) => [
    { text: `${p.accent} ${p.name} · ${money(p.priceCents, p.currency)}`, data: `p:${p.id}` },
  ]);
  buttons.push([{ text: "⬅ В меню", data: "menu" }]);

  return {
    text: [
      `🛍 <b>Каталог ${esc(cfg.shop_name)}</b>`,
      `<i>${cats.map(esc).join(" · ")}</i>`,
      "",
      ...items.map((p) => {
        const price =
          p.compareAtCents && p.compareAtCents > p.priceCents
            ? `${money(p.priceCents, p.currency)}  <s>${money(p.compareAtCents, p.currency)}</s>`
            : money(p.priceCents, p.currency);
        return `${p.accent} <b>${esc(p.name)}</b> — ${price}`;
      }),
      "",
      "Выдача товара — вручную администратором после оплаты.",
    ].join("\n"),
    buttons,
  };
}

async function productScreen(id: number): Promise<Reply> {
  const cfg = await getSettings();
  const pay = await plategaConfig();
  const [p] = await db.select().from(products).where(sql`${products.id} = ${id}`).limit(1);
  if (!p || !p.isActive) return { text: "Товар снят с продажи 😔", buttons: BACK_MENU };

  const stock = p.stockMode === "keys" ? await availableStock(p.id) : null;
  const overLimit = p.priceCents > pay.maxCents;
  const priceLine =
    p.compareAtCents && p.compareAtCents > p.priceCents
      ? `${money(p.priceCents, p.currency)}  <s>${money(p.compareAtCents, p.currency)}</s>  🔥 выгода ${money(p.compareAtCents - p.priceCents, p.currency)}`
      : money(p.priceCents, p.currency);

  const text = [
    `${p.accent} <b>${esc(p.name)}</b>`,
    `🏷 ${esc(p.category)}`,
    "",
    esc(p.description),
    "",
    `💰 Цена: <b>${priceLine}</b>`,
    stock === null
      ? "📦 В наличии: есть"
      : stock > 0
        ? `📦 Осталось: <b>${stock}</b> ${plural(stock, ["позиция", "позиции", "позиций"])}`
        : "📦 Осталось: <b>0</b> — распродали",
    p.warrantyDays > 0 ? `🛡 Гарантия ${p.warrantyDays} ${plural(p.warrantyDays, ["день", "дня", "дней"])}` : "",
    "",
    overLimit
      ? `⚠️ Сумма выше лимита платёжного провайдера (${money(pay.maxCents, p.currency)}). Напишите в поддержку — оформим вручную.`
      : stock === 0
        ? "Оставьте заявку — сообщим, когда появится новая партия."
        : "Оплата через Platega (СБП/QR или криптовалюта). После подтверждения оплаты нажмите «Получить товар» — администратор выдаст его в этот чат.",
  ]
    .filter((l) => l !== "")
    .join("\n");

  if (overLimit || stock === 0) {
    return {
      text,
      buttons: [
        stock === 0 ? [{ text: "🔔 Сообщить о поступлении", data: `restock:${p.id}` }] : [],
        [{ text: "🆘 Поддержка", data: "sup" }, { text: "⬅ Каталог", data: "cat" }],
      ].filter((r) => r.length),
    };
  }

  const maxQty = stock === null ? 1 : Math.min(3, stock);
  const buyRow: Button[] = [];
  for (let q = 1; q <= maxQty; q += 1) {
    if (p.priceCents * q > pay.maxCents) break;
    buyRow.push({
      text: q === 1 ? `Купить 1 · ${money(p.priceCents, p.currency)}` : `${q} шт · ${money(p.priceCents * q, p.currency)}`,
      data: `buy:${p.id}:${q}`,
    });
  }
  if (!buyRow.length) return { text: `${text}\n\n⚠️ Даже одна позиция превышает лимит оплаты.`, buttons: BACK_MENU };

  return {
    text,
    buttons: [buyRow, [{ text: "⬅ Каталог", data: "cat" }, { text: "📄 Документы", data: "docs" }]],
  };
}

async function checkoutScreen(userId: number): Promise<Reply> {
  const cfg = await getSettings();
  const pay = await plategaConfig();
  const s = await getSession(userId);
  if (!s.data.productId) return { text: "Сначала выберите товар 🙂", buttons: [[{ text: "🛍 Каталог", data: "cat" }]] };
  const [p] = await db.select().from(products).where(sql`${products.id} = ${s.data.productId}`).limit(1);
  if (!p) return { text: "Товар не найден 😔", buttons: BACK_MENU };

  const qty = s.data.qty ?? 1;
  const subtotal = p.priceCents * qty;
  const discount = s.data.discountCents ?? 0;
  const total = Math.max(subtotal - discount, 0);
  const methods: Button[] = [];
  if (pay.sbpEnabled) methods.push({ text: "🏦 СБП / QR · 14%", data: "pm:sbp" });
  if (pay.cryptoEnabled) methods.push({ text: "₮ Криптовалюта · 4%", data: "pm:crypto" });
  if (pay.testMode) methods.push({ text: "🧪 Тестовая оплата", data: "pm:test" });

  const overLimit = total > pay.maxCents;

  const rows: Button[][] = [];
  for (let i = 0; i < methods.length; i += 2) rows.push(methods.slice(i, i + 2));
  rows.push([
    { text: s.data.discountCents ? "🎟 Сменить промокод" : "🎟 Промокод", data: "promo" },
    { text: "🗑 Отменить", data: "cancel" },
  ]);

  return {
    text: [
      "🧾 <b>Ваш заказ</b>",
      "",
      `${p.accent} ${esc(p.name)}`,
      `${qty} × ${money(p.priceCents, p.currency)} = ${money(subtotal, p.currency)}`,
      discount > 0 ? `🎟 Промокод <b>${esc(s.data.promoCode ?? "")}</b>: −${money(discount, p.currency)}` : "",
      "",
      `Итого к оплате: <b>${money(total, p.currency)}</b>`,
      overLimit ? `⚠️ Превышен лимит провайдера (${money(pay.maxCents, p.currency)}) — уменьшите количество.` : "",
      "",
      "Комиссия провайдера уже включена в цену. Выберите способ оплаты:",
    ]
      .filter((l) => l !== "")
      .join("\n"),
    buttons: overLimit ? [[{ text: "⬅ Изменить количество", data: `p:${p.id}` }]] : rows,
  };
}

async function ordersScreen(userId: number): Promise<Reply> {
  const rows = await db
    .select()
    .from(orders)
    .where(sql`${orders.userId} = ${userId}`)
    .orderBy(desc(orders.createdAt))
    .limit(7);

  if (!rows.length) {
    return {
      text: "📦 Заказов пока нет.\nЗагляните в каталог — там цифровые товары с ручной выдачей 👇",
      buttons: [[{ text: "🛍 Каталог", data: "cat" }], ...BACK_MENU],
    };
  }

  const emoji: Record<string, string> = {
    pending: "🕓",
    awaiting: "⏳",
    paid: "📥",
    delivered: "✅",
    canceled: "🚫",
    refunded: "↩️",
  };
  const label: Record<string, string> = {
    pending: "создан",
    awaiting: "ждём оплату",
    paid: "оплачен · ждёт выдачи",
    delivered: "выдан",
    canceled: "отменён",
    refunded: "возврат",
  };

  return {
    text: `📦 <b>Мои заказы</b>\n\n${rows
      .map(
        (o) =>
          `${emoji[o.status] ?? "•"} <b>${esc(o.number)}</b> — ${esc(o.productName)}\n     ${money(o.totalCents, o.currency)} · ${label[o.status] ?? o.status} · ${dateTime(o.createdAt)}`,
      )
      .join("\n\n")}`,
    buttons: [
      ...rows.map((o) => [{ text: `${emoji[o.status] ?? "•"} ${o.number}`, data: `o:${o.id}` }]),
      [{ text: "⬅ В меню", data: "menu" }],
    ],
  };
}

async function orderScreen(orderId: number, userId: number): Promise<Reply> {
  const cfg = await getSettings();
  const [o] = await db
    .select()
    .from(orders)
    .where(sql`${orders.id} = ${orderId} and ${orders.userId} = ${userId}`)
    .limit(1);
  if (!o) return { text: "Заказ не найден 😔", buttons: BACK_MENU };

  const lines = [
    `<b>Заказ ${esc(o.number)}</b>`,
    `${esc(o.productName)} · ${o.quantity} шт`,
    `Сумма: <b>${money(o.totalCents, o.currency)}</b>${o.discountCents ? ` (скидка ${money(o.discountCents, o.currency)})` : ""}`,
    o.paymentMethod ? `Оплата: ${PAY_METHODS[o.paymentMethod]?.label ?? o.paymentMethod}` : "",
    `Создан: ${dateTime(o.createdAt)}`,
    "",
  ];
  const buttons: Button[][] = [];

  if (o.status === "awaiting" || o.status === "pending") {
    lines.push("⏳ Оплата не подтверждена.");
    if (o.payUrl) lines.push(`Ссылка на оплату: ${o.payUrl}`);
    lines.push("После оплаты нажмите «Проверить оплату» — статус обновится автоматически.");
    buttons.push(
      [
        { text: "💳 Оплатить снова", data: `pay:${o.id}` },
        { text: "🔄 Проверить оплату", data: `check:${o.id}` },
      ],
      [{ text: "🗑 Отменить заказ", data: `cancelorder:${o.id}` }],
    );
  } else if (o.status === "paid" && o.fulfillState !== "issued") {
    lines.push(
      o.fulfillState === "requested"
        ? `📥 Запрос на выдачу отправлен ${o.requestedAt ? dateTime(o.requestedAt) : ""}. Администратор готовит товар.`
        : "✅ Оплата получена. Нажмите «Получить товар» — администратор увидит запрос и выдаст товар в этот чат.",
    );
    buttons.push(
      ...(o.fulfillState === "requested"
        ? [[{ text: "🔄 Обновить статус", data: `o:${o.id}` }], [{ text: "🆘 Поддержка", data: "sup" }]]
        : [[{ text: "📦 Получить товар", data: `req:${o.id}` }], [{ text: "🆘 Поддержка", data: "sup" }]]),
    );
  } else if (o.status === "delivered") {
    lines.push("✅ Товар выдан:", o.deliveryPayload?.split("\n").map((c) => `<code>${esc(c)}</code>`).join("\n") ?? "");
    if (o.deliveredAt) lines.push(`Дата выдачи: ${dateTime(o.deliveredAt)}`);
    lines.push("", `Гарантия: ${cfg.warranty_default_days} дней. Проблемы? Пишите в поддержку.`);
    buttons.push([{ text: "⬅ К заказам", data: "ord" }]);
  } else {
    if (o.note) lines.push(`Комментарий: ${esc(o.note)}`);
    buttons.push([
      o.productId ? { text: "🔁 Купить снова", data: `p:${o.productId}` } : { text: "🛍 Каталог", data: "cat" },
      { text: "⬅ К заказам", data: "ord" },
    ].filter(Boolean) as Button[]);
  }

  return { text: lines.filter((l) => l !== undefined).join("\n"), buttons };
}

async function docsScreen(): Promise<Reply> {
  return {
    text: [
      "📄 <b>Документы и реквизиты</b>",
      "",
      "Документы всегда доступны в боте — выберите нужный:",
    ].join("\n"),
    buttons: [
      [{ text: "🔒 Политика конфиденциальности", data: "doc:privacy" }],
      [{ text: "📑 Пользовательское соглашение", data: "doc:terms" }],
      [{ text: "💰 Цены и тарифы", data: "doc:prices" }],
      [{ text: "↩️ Гарантия и возврат", data: "doc:refund" }],
      [{ text: "🆘 Контакты поддержки", data: "doc:contacts" }],
      [{ text: "⬅ В меню", data: "menu" }],
    ],
  };
}

async function docScreen(kind: string): Promise<Reply> {
  const cfg = await getSettings();
  const map: Record<string, string> = {
    privacy: renderDoc(cfg.privacy_policy, cfg),
    terms: renderDoc(cfg.terms, cfg),
    prices: renderDoc(cfg.prices_info, cfg),
    refund: renderDoc(cfg.refund_policy, cfg),
    contacts: [
      "🆘 <b>Контакты поддержки</b>",
      "",
      `Магазин: ${cfg.shop_name}`,
      cfg.support_username ? `Telegram: @${cfg.support_username.replace("@", "")}` : "",
      cfg.support_email ? `Email: ${cfg.support_email}` : "",
      "Часы работы: 9:00–23:00 МСК, среднее время ответа — 15 минут.",
      "",
      "Групп и каналов поддержки нет: все обращения принимаются лично, чтобы данные покупателей не попадали третьим лицам.",
    ]
      .filter(Boolean)
      .join("\n"),
  };
  const text = map[kind] ?? map.contacts;
  return {
    text: esc(text).replace(/&lt;b&gt;/g, "<b>").replace(/&lt;\/b&gt;/g, "</b>").replace(/&lt;code&gt;/g, "<code>").replace(/&lt;\/code&gt;/g, "</code>").slice(0, 4000),
    buttons: [[{ text: "⬅ К документам", data: "docs" }], ...BACK_MENU],
  };
}

async function infoScreen(): Promise<Reply> {
  const cfg = await getSettings();
  const pay = await plategaConfig();
  const methods = [
    pay.sbpEnabled ? `🏦 ${PLATEGA_LABEL.sbp} — комиссия 14%` : "",
    pay.cryptoEnabled ? `₮ ${PLATEGA_LABEL.crypto} — комиссия 4%` : "",
  ].filter(Boolean);

  return {
    text: [
      "💳 <b>Оплата, выдача и гарантия</b>",
      "",
      "<b>Способы оплаты</b> (платёжный провайдер Platega):",
      ...methods,
      "",
      esc(cfg.platega_fee_note),
      `<b>Лимит провайдера:</b> не более ${cfg.max_amount_rub || "10000"} ₽ за одну транзакцию.`,
      "",
      "<b>Как происходит выдача</b>",
      "1. Оплата подтверждается провайдером автоматически.",
      "2. Вы нажимаете «Получить товар» в заказе.",
      "3. Администратор получает запрос и выдаёт товар лично в чат (5–15 минут, 9:00–23:00 МСК).",
      "",
      "<b>Возврат</b>",
      esc(renderDoc(cfg.refund_policy, cfg)),
    ]
      .filter(Boolean)
      .join("\n"),
    buttons: [
      [{ text: "📄 Все документы", data: "docs" }],
      [{ text: "🛍 Каталог", data: "cat" }, { text: "⬅ В меню", data: "menu" }],
    ],
  };
}

async function supportScreen(): Promise<Reply> {
  const cfg = await getSettings();
  return {
    text: [
      "🆘 <b>Поддержка</b>",
      "",
      `Напишите вопрос одним сообщением — он уйдёт администратору ${esc(cfg.shop_name)}.`,
      cfg.support_username ? `Или пишите напрямую: @${cfg.support_username.replace("@", "")}` : "",
      cfg.support_email ? `Email: ${cfg.support_email}` : "",
      "Отвечаем с 9:00 до 23:00 МСК, обычно за 10–15 минут.",
    ]
      .filter(Boolean)
      .join("\n"),
    buttons: [
      [{ text: "✉️ Задать вопрос", data: "supask" }],
      [{ text: "📄 Документы", data: "docs" }, { text: "⬅ В меню", data: "menu" }],
    ],
  };
}

/* ------------------------------------------------------------------ */
/*  entry points                                                       */
/* ------------------------------------------------------------------ */

export async function handleText(actor: Actor, rawText: string, opts: EngineOpts = {}): Promise<Reply[]> {
  const user = await ensureUser(actor);
  const text = rawText.trim();
  if (user.isBanned) return [{ text: "Доступ к магазину ограничен. Напишите в поддержку, если это ошибка." }];

  const session = await getSession(user.id);

  if (text.startsWith("/")) {
    const cmd = text.split(" ")[0].split("@")[0].toLowerCase();
    await setSession(user.id, "idle", {});
    const cfg = await getSettings();
    const pay = await plategaConfig();
    switch (cmd) {
      case "/start":
        return [
          {
            text: template(cfg.welcome_message, {
              name: esc(user.firstName ?? "друг"),
              shop: esc(cfg.shop_name),
              limit: cfg.max_amount_rub || "10000",
            }),
            buttons: MENU,
          },
        ];
      case "/catalog":
      case "/shop":
        return [await catalogScreen()];
      case "/orders":
      case "/my":
        return [await ordersScreen(user.id)];
      case "/docs":
        return [await docsScreen()];
      case "/help":
      case "/support":
        return [await supportScreen()];
      case "/promo":
        await setSession(user.id, "promo_input", {});
        return [{ text: "🎟 Пришлите промокод одним сообщением (например <code>WELCOME10</code>).", buttons: [[{ text: "⬅ Отмена", data: "menu" }]] }];
      case "/cancel":
        return [{ text: "Действие отменено.", buttons: MENU }];
      default:
        void pay;
        return [
          {
            text: "Не знаю такой команды 🤔\n\n/start — меню\n/catalog — витрина\n/orders — мои заказы\n/docs — документы\n/help — поддержка",
            buttons: MENU,
          },
        ];
    }
  }

  if (session.state === "email_input") return acceptEmail(user.id, text, session.data, opts);
  if (session.state === "promo_input") return applyPromo(user.id, text, session.data);
  if (session.state === "support_input") return submitSupport(actor, user.id, text, opts);

  if (session.state === "checkout" && /^[A-Za-z0-9_-]{3,20}$/.test(text)) {
    const [maybePromo] = await db
      .select()
      .from(promos)
      .where(sql`upper(${promos.code}) = ${text.toUpperCase()}`)
      .limit(1);
    if (maybePromo) return applyPromo(user.id, text, session.data);
  }

  const lower = text.toLowerCase();
  if (lower.includes("каталог") || lower.includes("товар") || lower.includes("купить")) return [await catalogScreen()];
  if (lower.includes("заказ")) return [await ordersScreen(user.id)];
  if (lower.includes("документ") || lower.includes("политик") || lower.includes("соглашен")) return [await docsScreen()];
  if (lower.includes("оплат") || lower.includes("гарант") || lower.includes("возврат")) return [await infoScreen()];
  if (lower.includes("поддерж") || lower.includes("помо")) return [await supportScreen()];

  await setSession(user.id, "idle", {});
  return [{ text: "Я бот магазина: продаю цифровые товары, принимаю оплату и передаю запрос на выдачу администратору.\n\nС чего начнём?", buttons: MENU }];
}

export async function handleData(actor: Actor, data: string, opts: EngineOpts = {}): Promise<Reply[]> {
  const user = await ensureUser(actor);
  if (user.isBanned) return [{ text: "Доступ к магазину ограничен." }];

  const [action, a, b] = data.split(":");
  const session = await getSession(user.id);

  switch (action) {
    case "menu":
      await setSession(user.id, "idle", {});
      return [{ text: "🏠 Главное меню", buttons: MENU }];
    case "cat":
      await setSession(user.id, "idle", {});
      return [await catalogScreen()];
    case "p":
      return [await productScreen(Number(a))];
    case "docs":
      return [await docsScreen()];
    case "doc":
      return [await docScreen(a)];
    case "info":
      return [await infoScreen()];
    case "sup":
      return [await supportScreen()];
    case "supask":
      await setSession(user.id, "support_input", {});
      return [{ text: "✉️ Напишите вопрос одним сообщением — передам администратору." }];
    case "restock": {
      const cfg = await getSettings();
      for (const chatId of adminIds(cfg)) {
        await opts.notify?.(chatId, `🔔 ${esc(user.username ?? user.telegramId)} ждёт поступления товара #${a}`);
      }
      await logEvent("bot", "restock.notify", user.username ?? user.telegramId, { productId: Number(a) });
      return [{ text: "Готово! Сообщим, как только появится новая партия 🙌", buttons: [[{ text: "⬅ Каталог", data: "cat" }]] }];
    }
    case "buy": {
      const productId = Number(a);
      const qty = Math.max(1, Math.min(3, Number(b) || 1));
      const [p] = await db.select().from(products).where(sql`${products.id} = ${productId}`).limit(1);
      if (!p || !p.isActive) return [{ text: "Товар недоступен 😔", buttons: [[{ text: "🛍 Каталог", data: "cat" }]] }];
      if (p.stockMode === "keys" && (await availableStock(productId)) < qty) {
        return [{ text: `Осталось меньше позиций, чем вы запросили. Возьмите 1 шт или оставьте заявку на поступление.`, buttons: [[{ text: `${p.accent} ${p.name}`, data: `p:${productId}` }]] }];
      }
      await setSession(user.id, "checkout", { productId, qty, promoId: null, promoCode: null, discountCents: 0 });
      return [await checkoutScreen(user.id)];
    }
    case "promo":
      await setSession(user.id, "promo_input", session.data);
      return [
        {
          text: "🎟 Пришлите промокод одним сообщением.\nНапример: <code>WELCOME10</code> (−10%).",
          buttons: [[{ text: "⬅ К заказу", data: "back" }], ...BACK_MENU],
        },
      ];
    case "back":
      return [await checkoutScreen(user.id)];
    case "cancel":
      await setSession(user.id, "idle", {});
      return [{ text: "Отменили. Товар никуда не денется 🙂", buttons: MENU }];
    case "pm":
      return startPayment(actor, user.id, a, session.data, opts);
    case "pay":
      return resendPayment(Number(a), user.id);
    case "check":
      return checkPayment(Number(a), user.id, opts);
    case "req":
      return requestItem(Number(a), user.id, opts);
    case "cancelorder": {
      const [o] = await db.select().from(orders).where(sql`${orders.id} = ${Number(a)}`).limit(1);
      if (!o || o.userId !== user.id) return [{ text: "Заказ не найден." }];
      if (["delivered", "paid"].includes(o.status)) return [{ text: "Заказ уже оплачен — для возврата напишите в поддержку 🙏", buttons: [[{ text: "🆘 Поддержка", data: "sup" }]] }];
      await db.update(orders).set({ status: "canceled", note: "Отменён покупателем" }).where(sql`${orders.id} = ${o.id}`);
      await logEvent("bot", "order.canceled", o.number);
      return [{ text: `Заказ ${esc(o.number)} отменён.`, buttons: [[{ text: "🛍 Каталог", data: "cat" }]] }];
    }
    case "ord":
      return [await ordersScreen(user.id)];
    case "o":
      return [await orderScreen(Number(a), user.id)];
    default:
      return [{ text: "Кнопка устарела — обновите меню 🙂", buttons: MENU }];
  }
}

export function adminIds(cfg: Record<string, string>): string[] {
  const raw = `${cfg.admin_ids ?? ""} ${process.env.TELEGRAM_ADMIN_ID ?? ""}`;
  return Array.from(new Set(raw.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)));
}

/* ------------------------------------------------------------------ */
/*  payment & fulfillment                                              */
/* ------------------------------------------------------------------ */

async function acceptEmail(userId: number, raw: string, data: SessionData, opts: EngineOpts): Promise<Reply[]> {
  const email = raw.trim().toLowerCase();
  if (!EMAIL_RE.test(email)) {
    return [
      {
        text: "🙈 Не похоже на email. Пришлите адрес в формате <code>имя@домен.ru</code> — он нужен платёжной системе для чека.",
        buttons: [[{ text: "⬅ Отмена", data: "cancel" }]],
      },
    ];
  }
  await db.update(users).set({ email }).where(sql`${users.id} = ${userId}`);
  await setSession(userId, "checkout", data);
  return [await checkoutScreen(userId)];
}

async function startPayment(actor: Actor, userId: number, method: string, data: SessionData, opts: EngineOpts): Promise<Reply[]> {
  const cfg = await getSettings();
  const pay = await plategaConfig();
  if (!data.productId) return [{ text: "Сначала выберите товар 🙂", buttons: [[{ text: "🛍 Каталог", data: "cat" }]] }];
  const [p] = await db.select().from(products).where(sql`${products.id} = ${data.productId}`).limit(1);
  if (!p) return [{ text: "Товар не найден.", buttons: BACK_MENU }];

  const qty = data.qty ?? 1;
  if (p.stockMode === "keys" && (await availableStock(p.id)) < qty)
    return [{ text: "Пока вы выбирали, позиции закончились 😢", buttons: [[{ text: "🛍 Каталог", data: "cat" }]] }];

  const subtotal = p.priceCents * qty;
  const total = Math.max(subtotal - (data.discountCents ?? 0), 0);
  if (total > pay.maxCents)
    return [{ text: `⚠️ Сумма ${money(total)} превышает лимит провайдера (${money(pay.maxCents)}). Уменьшите количество.`, buttons: [[{ text: "⬅ К товару", data: `p:${p.id}` }]] }];

  const [user] = await db.select().from(users).where(sql`${users.id} = ${userId}`).limit(1);
  if (method !== "test" && !user?.email) {
    await setSession(userId, "email_input", data);
    const cfg2 = await getSettings();
    return [{ text: cfg2.email_prompt, buttons: [[{ text: "⬅ Отмена", data: "cancel" }]] }];
  }

  const number = await orderNumber();
  const isTest = method === "test";

  const [order] = await db
    .insert(orders)
    .values({
      number,
      userId,
      productId: p.id,
      productName: p.name,
      quantity: qty,
      subtotalCents: subtotal,
      discountCents: data.discountCents ?? 0,
      totalCents: total,
      currency: p.currency,
      status: "awaiting",
      paymentMethod: isTest ? "test" : method,
      provider: isTest ? "test" : "platega",
      email: user?.email ?? null,
      promoId: data.promoId ?? null,
      note: isTest ? "Тестовый режим оплаты" : null,
    })
    .returning();

  if (data.promoId) await db.update(promos).set({ usedCount: sql`${promos.usedCount} + 1` }).where(sql`${promos.id} = ${data.promoId}`);
  await logEvent("bot", "order.create", number, { total, method });
  await setSession(userId, "pay", { orderId: order.id, productId: p.id, qty, method });

  if (isTest) {
    await markOrderPaid(order.id, { method: "test", ref: `TEST-${order.id}`, provider: "test", actor: "bot", notify: opts.notify, silent: true });
    return [
      {
        text: template(cfg.payment_success_message, {
          name: user?.firstName ?? "друг",
          order: number,
          product: p.name,
          total: money(total, p.currency),
          shop: cfg.shop_name,
        }) + "\n\n🧪 Это тестовый режим: реальная транзакция не создавалась.",
        buttons: [
          [{ text: "📦 Получить товар", data: `req:${order.id}` }],
          [{ text: "📦 Мои заказы", data: "ord" }],
        ],
      },
    ];
  }

  if (!pay.configured) {
    return [
      {
        text: "⚠️ Приём платежей ещё не подключён: администратор не указал Merchant ID и Secret Platega.\n\nНапишите в поддержку — заказ оформим вручную.",
        buttons: [[{ text: "🆘 Поддержка", data: "sup" }]],
      },
    ];
  }

  const tx = await createTransaction({
    amountCents: total,
    currency: p.currency,
    description: `Заказ ${number}: ${p.name} × ${qty}`,
    email: user?.email ?? "",
    userId: actor.telegramId,
    userName: actor.username ? `@${actor.username}` : actor.firstName ?? "",
    clientIp: opts.clientIp ?? "",
    method: method as "sbp" | "crypto",
    payload: `order:${order.id}`,
    returnUrl: cfg.public_url || undefined,
  });

  if (!tx.ok) {
    await db.update(orders).set({ note: `Ошибка оплаты: ${tx.error}` }).where(sql`${orders.id} = ${order.id}`);
    for (const chatId of adminIds(cfg)) await opts.notify?.(chatId, `⚠️ Platega отклонила транзакцию по заказу ${number}: ${tx.error}`);
    return [
      {
        text: `🙈 Не удалось создать платёж: ${esc(tx.error)}\n\nЗаказ <b>${number}</b> сохранён. Попробуйте ещё раз или напишите в поддержку.`,
        buttons: [[{ text: "🔄 Повторить", data: `pm:${method}` }], [{ text: "🆘 Поддержка", data: "sup" }]],
      },
    ];
  }

  await db
    .update(orders)
    .set({ plategaId: tx.transactionId, payUrl: tx.url, qrUrl: tx.qr })
    .where(sql`${orders.id} = ${order.id}`);

  for (const chatId of adminIds(cfg)) {
    await opts.notify?.(
      chatId,
      `🧾 Новый заказ <b>${number}</b>\n${esc(p.name)} × ${qty} · ${money(total, p.currency)}\n${PAY_METHODS[method]?.label ?? method} · tx ${tx.transactionId}\nСтатус: ожидает оплаты`,
    );
  }

  return [
    {
      text: [
        `🧾 <b>Заказ ${esc(number)}</b> создан`,
        `${esc(p.name)} × ${qty}`,
        `К оплате: <b>${money(total, p.currency)}</b>`,
        "",
        `${PAY_METHODS[method]?.emoji ?? "💳"} ${esc(PLATEGA_LABEL[method] ?? method)}`,
        tx.expiresIn ? `⏱ Ссылка действительна: ${tx.expiresIn}` : "",
        "",
        "👉 Оплатите по ссылке ниже (или отсканируйте QR из банковского приложения).",
        tx.url,
        "",
        "После оплаты статус подтвердится автоматически. Если не обновился — нажмите «Проверить оплату».",
      ]
        .filter(Boolean)
        .join("\n"),
      photo: tx.qr,
      buttons: [
        [{ text: "🔄 Проверить оплату", data: `check:${order.id}` }],
        [
          { text: "📦 Мои заказы", data: "ord" },
          { text: "🗑 Отменить", data: `cancelorder:${order.id}` },
        ],
      ],
    },
  ];
}

async function resendPayment(orderId: number, userId: number): Promise<Reply[]> {
  const [o] = await db.select().from(orders).where(sql`${orders.id} = ${orderId} and ${orders.userId} = ${userId}`).limit(1);
  if (!o) return [{ text: "Заказ не найден.", buttons: BACK_MENU }];
  if (o.status !== "awaiting") return [await orderScreen(orderId, userId)];
  if (!o.payUrl) return [{ text: "Ссылка на оплату не сохранилась. Создайте заказ заново, пожалуйста.", buttons: [[{ text: "🛍 Каталог", data: "cat" }]] }];
  return [
    {
      text: `💳 Оплата по заказу <b>${esc(o.number)}</b>\nСумма: <b>${money(o.totalCents, o.currency)}</b>\n\n${o.payUrl}`,
      photo: o.qrUrl,
      buttons: [
        [{ text: "🔄 Проверить оплату", data: `check:${o.id}` }],
        [{ text: "🗑 Отменить заказ", data: `cancelorder:${o.id}` }],
      ],
    },
  ];
}

async function checkPayment(orderId: number, userId: number, opts: EngineOpts): Promise<Reply[]> {
  const [o] = await db.select().from(orders).where(sql`${orders.id} = ${orderId} and ${orders.userId} = ${userId}`).limit(1);
  if (!o) return [{ text: "Заказ не найден.", buttons: BACK_MENU }];
  if (o.status !== "awaiting") return [await orderScreen(orderId, userId)];
  if (!o.plategaId) return [{ text: "Транзакция не создана — попробуйте оплатить заново.", buttons: [[{ text: "💳 Оплатить снова", data: `pay:${o.id}` }]] }];

  const tx = await fetchTransaction(o.plategaId);
  if (!tx.ok) return [{ text: `🙈 Не получилось проверить статус: ${esc(tx.error)}. Попробуйте через минуту.`, buttons: [[{ text: "🔄 Проверить ещё раз", data: `check:${o.id}` }]] }];

  if (tx.status === "CONFIRMED") {
    await markOrderPaid(o.id, { method: o.paymentMethod ?? "sbp", ref: o.plategaId, provider: "platega", actor: "bot", notify: opts.notify, silent: true });
    const cfg = await getSettings();
    return [
      {
        text: template(cfg.payment_success_message, {
          name: "",
          order: o.number,
          product: o.productName,
          total: money(o.totalCents, o.currency),
          shop: cfg.shop_name,
        }),
        buttons: [[{ text: "📦 Получить товар", data: `req:${o.id}` }], [{ text: "📦 Мои заказы", data: "ord" }]],
      },
    ];
  }
  if (tx.status === "EXPIRED" || tx.status === "CANCELED" || tx.status === "FAILED") {
    await db.update(orders).set({ note: `Платёж ${tx.status}` }).where(sql`${orders.id} = ${o.id}`);
    return [
      { text: `⏱ Платёж не прошёл (статус ${tx.status}). Создайте оплату заново — цена и товар сохранятся.`, buttons: [[{ text: "🛍 Каталог", data: "cat" }], [{ text: "🆘 Поддержка", data: "sup" }]] },
    ];
  }
  return [
    {
      text: "⏳ Оплата ещё не подтверждена провайдером.\n\nОбычно подтверждение приходит за 1–3 минуты. Как только деньги зачислены — нажмите кнопку ещё раз.",
      buttons: [[{ text: "🔄 Проверить оплату", data: `check:${o.id}` }], [{ text: "💳 Ссылка на оплату", data: `pay:${o.id}` }]],
    },
  ];
}

async function requestItem(orderId: number, userId: number, opts: EngineOpts): Promise<Reply[]> {
  const cfg = await getSettings();
  const [o] = await db.select().from(orders).where(sql`${orders.id} = ${orderId} and ${orders.userId} = ${userId}`).limit(1);
  if (!o) return [{ text: "Заказ не найден.", buttons: BACK_MENU }];
  if (o.status === "delivered" || o.fulfillState === "issued") return [await orderScreen(orderId, userId)];
  if (o.status !== "paid") return [{ text: "Сначала нужно подтвердить оплату 🙂", buttons: [[{ text: "🔄 Проверить оплату", data: `check:${o.id}` }]] }];

  await requestFulfillment(orderId, opts.notify);
  return [
    {
      text: template(cfg.fulfillment_request_message, { order: o.number, product: o.productName }),
      buttons: [
        [{ text: "🔄 Обновить статус", data: `o:${o.id}` }],
        [{ text: "🆘 Поддержка", data: "sup" }, { text: "⬅ В меню", data: "menu" }],
      ],
    },
  ];
}

async function applyPromo(userId: number, codeRaw: string, data: SessionData): Promise<Reply[]> {
  const code = codeRaw.trim().toUpperCase();
  if (!data.productId) {
    const [promo] = await db.select().from(promos).where(sql`upper(${promos.code}) = ${code}`).limit(1);
    await setSession(userId, "idle", {});
    const ok = promo && promo.isActive && (!promo.expiresAt || promo.expiresAt.getTime() > Date.now());
    return [
      {
        text: ok
          ? `🎟 Промокод <b>${esc(code)}</b> активен! Примените его при оформлении заказа.`
          : `Промокод <b>${esc(code)}</b> не найден или уже не действует.`,
        buttons: [[{ text: "🛍 Каталог", data: "cat" }], ...BACK_MENU],
      },
    ];
  }

  const [p] = await db.select().from(products).where(sql`${products.id} = ${data.productId}`).limit(1);
  if (!p) return [{ text: "Товар не найден.", buttons: BACK_MENU }];
  const subtotal = p.priceCents * (data.qty ?? 1);
  const [promo] = await db.select().from(promos).where(sql`upper(${promos.code}) = ${code}`).limit(1);

  const problem = !promo
    ? "не найден"
    : !promo.isActive
      ? "отключён"
      : promo.expiresAt && promo.expiresAt.getTime() < Date.now()
        ? "истёк"
        : promo.maxUses !== null && promo.usedCount >= promo.maxUses
          ? "исчерпан"
          : subtotal < promo.minTotalCents
            ? `работает от ${money(promo.minTotalCents, p.currency)} в заказе`
            : null;

  if (!promo || problem) {
    await setSession(userId, "checkout", { ...data, promoId: null, promoCode: null, discountCents: 0 });
    return [{ text: `🎟 Промокод <b>${esc(code)}</b> ${problem}.`, buttons: [[{ text: "⬅ К заказу", data: "back" }]] }];
  }

  const discount = promo.discountType === "percent" ? Math.round((subtotal * promo.value) / 100) : Math.min(promo.value, subtotal);
  await setSession(userId, "checkout", { ...data, promoId: promo.id, promoCode: promo.code, discountCents: discount });
  await logEvent("bot", "promo.applied", promo.code, { userId, subtotal });
  return [await checkoutScreen(userId)];
}

async function submitSupport(actor: Actor, userId: number, text: string, opts: EngineOpts): Promise<Reply[]> {
  const cfg = await getSettings();
  const who = actor.username ? `@${actor.username}` : `id ${actor.telegramId}`;
  await setSession(userId, "idle", {});
  for (const chatId of adminIds(cfg)) {
    await opts.notify?.(chatId, `🆘 Вопрос от ${esc(who)} (${esc(actor.firstName ?? "")}):\n\n${esc(text)}`);
  }
  await logEvent("bot", "support.ticket", who, { text: text.slice(0, 140) });
  return [
    {
      text: `📨 Передал вопрос администратору.\nОтветим сюда в течение 10–15 минут (9:00–23:00 МСК).\n\nСрочно? ${cfg.support_username ? `@${cfg.support_username.replace("@", "")}` : cfg.support_email}`,
      buttons: MENU,
    },
  ];
}
