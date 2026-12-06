import { desc, sql } from "drizzle-orm";
import { db } from "@/db";
import { broadcasts, orders, products, promos, stockItems, users } from "@/db/schema";
import { dateTime, money, number, relative } from "@/lib/format";
import { PAY_METHODS } from "@/lib/constants";
import {
  availableStock,
  cancelOrder,
  fulfillmentQueue,
  issueOrder,
  logEvent,
  markOrderPaid,
  refundOrder,
  requestFulfillment,
  statsOverview,
  takeFromStock,
  type NotifyFn,
} from "@/lib/orders";
import { getSettings, saveSettings } from "@/lib/settings";
import { plategaConfig } from "@/lib/platega";
import { clearSession, ensureUser, type Actor, type Reply } from "@/bot/engine";
import { adminSession, setAdminSession } from "@/bot/session";

type Opts = { notify?: NotifyFn };

const mask = (v: string) => (v ? `${v.slice(0, 6)}…${v.slice(-3)} (${v.length} симв.)` : "не задано");

export async function isAdminActor(actor: Actor): Promise<boolean> {
  const cfg = await getSettings();
  const ids = `${cfg.admin_ids} ${process.env.TELEGRAM_ADMIN_ID ?? ""}`.split(/[,\s]+/).map((s) => s.trim());
  if (ids.includes(actor.telegramId)) return true;
  const [u] = await db.select().from(users).where(sql`${users.telegramId} = ${actor.telegramId}`).limit(1);
  return Boolean(u?.isAdmin);
}

const ADMIN_MENU = [
  [
    { text: "📥 Очередь выдачи", data: "ad:queue" },
    { text: "📊 Статистика", data: "ad:stats" },
  ],
  [
    { text: "🧾 Заказы", data: "ad:orders" },
    { text: "📦 Склад", data: "ad:stock" },
  ],
  [
    { text: "🎟 Промокоды", data: "ad:promo" },
    { text: "📣 Рассылка", data: "ad:bcast" },
  ],
  [
    { text: "⚙️ Настройки", data: "ad:settings" },
    { text: "📄 Документы", data: "ad:docs" },
  ],
  [{ text: "🚪 Выйти из админки", data: "ad:exit" }],
];

async function menuReply(): Promise<Reply> {
  const stats = await statsOverview();
  return {
    text: [
      "🛠 <b>Админ-панель</b>",
      "",
      `📥 В очереди на выдачу: <b>${stats.queue}</b>`,
      `⏳ Ждут оплату: <b>${stats.awaiting}</b>`,
      `💰 Сегодня: <b>${money(stats.revenueToday)}</b> · 7 дней: ${money(stats.revenue7)}`,
      `👥 Клиентов: ${number(stats.clients.total)}`,
    ].join("\n"),
    buttons: ADMIN_MENU,
  };
}

/* ------------------------------------------------------------------ */
/*  routing                                                            */
/* ------------------------------------------------------------------ */

export async function handleAdmin(
  actor: Actor,
  input: { text?: string; data?: string },
  opts: Opts = {},
): Promise<Reply[] | null> {
  const user = await ensureUser(actor);
  const session = await adminSession(user.id);
  const isData = Boolean(input.data?.startsWith("ad:"));
  const isCmd = input.text === "/admin";
  const inFlow = session.state.startsWith("admin:");

  if (!isData && !isCmd && !inFlow) return null;

  if (!(await isAdminActor(actor))) {
    await clearSession(user.id);
    return isCmd || isData
      ? [{ text: "⛔ У вас нет доступа к админ-панели.\n\nПопросите владельца добавить ваш Telegram ID в настройке <code>admin_ids</code>." }]
      : null;
  }

  if (isCmd) return [await menuReply()];

  /* ------------------------- ввод в состояниях ------------------------- */
  if (input.text && inFlow) {
    const [kind, arg] = session.state.split(":").slice(1) as [string, string | undefined];
    const text = input.text.trim();

    if (kind === "issue") return issueManual(Number(arg), text, actor, opts);
    if (kind === "stock") return importCodes(Number(arg), text);
    if (kind === "promo") return createPromo(text);
    if (kind === "broadcast") return runBroadcastNow(text, opts);
    if (kind === "set") return setSettingNow(arg ?? "", text);
    if (kind === "setdoc") return setDocNow(arg ?? "", text);
  }

  if (!input.data) return null;
  const [action, a, b] = input.data.split(":");
  void b;

  switch (action) {
    /* очередь выдачи */
    case "ad": {
      switch (a) {
        case "menu":
          return [await menuReply()];
        case "queue":
          return [await queueScreen()];
        case "stats":
          return [await statsScreen()];
        case "orders":
          return [await ordersScreen()];
        case "stock":
          return [await stockScreen()];
        case "promo":
          return [await promoScreen()];
        case "bcast":
          await setAdminSession(user.id, "admin:broadcast", {});
            return [
              {
                text: "📣 Пришлите текст рассылки одним сообщением.\n\nПоддерживается HTML Telegram: <b>жирный</b>, <i>курсив</i>, <code>код</code>, <a href=\"…\">ссылка</a>.\nОтправим всем, кто не отписан.",
                buttons: [[{ text: "⬅ Отмена", data: "ad:menu" }]],
              },
            ];
        case "settings":
          return [await settingsScreen()];
        case "docs":
          return [await docsScreen()];
        case "exit": {
          await clearSession(user.id);
          return [{ text: "🚪 Вышли из админ-панели. Это обычный режим покупателя.", buttons: [[{ text: "🏠 Меню магазина", data: "menu" }]] }];
        }
        /* заказы */
        case "q":
          return [await orderCard(Number(b2(input.data)))];
        case "auto":
          return issueFromStock(Number(b2(input.data)), actor, opts);
        case "issue":
          await setAdminSession(user.id, `admin:issue:${b2(input.data)}`, {});
          return [
            {
              text: "✍️ Пришлите одним сообщением то, что получит покупатель (код, ссылка, логин/пароль, инструкция).\n\nМожно несколько строк — каждая станет отдельным блоком.",
              buttons: [[{ text: "⬅ Отмена", data: "ad:queue" }]],
            },
          ];
        case "paid": {
          const id = Number(b2(input.data));
          const ok = await markOrderPaid(id, { method: "manual", actor: `admin:${actor.telegramId}`, notify: opts.notify });
          await requestFulfillment(id, opts.notify).catch(() => undefined);
          return [{ text: ok ? "✅ Оплата подтверждена вручную, покупатель уведомлён." : "🙈 Не получилось подтвердить оплату.", buttons: [[{ text: "📥 Очередь", data: "ad:queue" }], [{ text: "🛠 Меню", data: "ad:menu" }]] }];
        }
        case "refund": {
          const id = Number(b2(input.data));
          const ok = await refundOrder(id, "Возврат оформлен администратором", opts.notify);
          return [{ text: ok ? "↩️ Возврат оформлен, позиции аннулированы." : "🙈 Возврат не выполнен.", buttons: [[{ text: "📥 Очередь", data: "ad:queue" }]] }];
        }
        case "cancel": {
          const ok = await cancelOrder(Number(b2(input.data)), "Отменён администратором");
          return [{ text: ok ? "🚫 Заказ отменён." : "🙈 Нельзя отменить выданный заказ.", buttons: [[{ text: "📥 Очередь", data: "ad:queue" }]] }];
        }
        /* склад */
        case "stockadd":
          await setAdminSession(user.id, `admin:stock:${b2(input.data)}`, {});
          return [
            {
              text: "📦 Пришлите позиции списком — по одной на строку (коды, ссылки, ключи). Дубликаты пропустим.",
              buttons: [[{ text: "⬅ Отмена", data: "ad:stock" }]],
            },
          ];
        /* промокоды */
        case "promonew":
          await setAdminSession(user.id, "admin:promo", {});
          return [
            {
              text: "🎟 Пришлите промокод в формате:\n<code>WELCOME10 10%</code> — скидка процентом\n<code>START500 500р</code> — скидка суммой\n\nНеобязательно: минимальный чек третьей цифрой, например <code>VIP20 20% 1000р</code>.",
              buttons: [[{ text: "⬅ Отмена", data: "ad:promo" }]],
            },
          ];
        case "promodel": {
          await db.delete(promos).where(sql`${promos.id} = ${Number(b2(input.data))}`);
          return [await promoScreen()];
        }
        case "promotoggle": {
          await db.update(promos).set({ isActive: sql`not ${promos.isActive}` }).where(sql`${promos.id} = ${Number(b2(input.data))}`);
          return [await promoScreen()];
        }
        /* настройки */
        case "set": {
          const key = b2(input.data);
          await setAdminSession(user.id, `admin:set:${key}`, {});
          return [
            {
              text: `⚙️ Пришлите новое значение для <code>${key}</code>.\n\n${SETTING_HINTS[key] ?? ""}\nТекущее: <code>${mask(String(await settingValue(key)))}</code>`,
              buttons: [[{ text: "⬅ Отмена", data: "ad:settings" }]],
            },
          ];
        }
        case "toggletest": {
          const cfg = await getSettings();
          await saveSettings({ platega_test_mode: cfg.platega_test_mode === "true" ? "false" : "true" });
          return [await settingsScreen()];
        }
        case "setdoc": {
          const key = b2(input.data);
          await setAdminSession(user.id, `admin:setdoc:${key}`, {});
          return [
            {
              text: `📄 Пришлите новый текст документа «${DOC_TITLES[key] ?? key}» одним сообщением.\n\nДоступны подстановки: {shop}, {support}, {support_email}, {limit}, {date}.`,
              buttons: [[{ text: "⬅ Отмена", data: "ad:docs" }]],
            },
          ];
        }
        case "viewdoc":
          return [await viewDoc(b2(input.data))];
        default:
          return [await menuReply()];
      }
    }
    default:
      return [await menuReply()];
  }
}

/** callback data вида ad:action:<id> — достаём последний сегмент */
function b2(data: string) {
  const parts = data.split(":");
  return parts[parts.length - 1];
}

/* ------------------------------------------------------------------ */
/*  screens                                                            */
/* ------------------------------------------------------------------ */

async function queueScreen(): Promise<Reply> {
  const rows = await fulfillmentQueue(12);
  const stats = await statsOverview();
  if (!rows.length) {
    return {
      text: `📥 Очередь пуста 🎉\n\nОплачено и выдано всё. Ждут оплату: ${stats.awaiting}.`,
      buttons: [[{ text: "🛠 Меню", data: "ad:menu" }], [{ text: "🧾 Все заказы", data: "ad:orders" }]],
    };
  }
  const lines = rows.map(({ order, user }) => {
    const flag = order.fulfillState === "requested" ? "📥" : "💰";
    return `${flag} <b>${order.number}</b> — ${order.productName} × ${order.quantity}\n     ${money(order.totalCents, order.currency)} · ${user?.username ? `@${user.username}` : user?.telegramId ?? "?"} · ${relative(order.paidAt ?? order.createdAt)}`;
  });
  return {
    text: `📥 <b>Очередь выдачи</b> (${rows.length})\n\n${lines.join("\n\n")}`,
    buttons: [
      ...rows.map(({ order }) => [
        { text: `${order.fulfillState === "requested" ? "📥" : "💰"} ${order.number}`, data: `ad:q:${order.id}` },
      ]),
      [{ text: "🛠 Меню", data: "ad:menu" }],
    ],
  };
}

async function orderCard(orderId: number): Promise<Reply> {
  const [row] = await db
    .select({ order: orders, user: users, product: products })
    .from(orders)
    .leftJoin(users, sql`${users.id} = ${orders.userId}`)
    .leftJoin(products, sql`${products.id} = ${orders.productId}`)
    .where(sql`${orders.id} = ${orderId}`)
    .limit(1);
  if (!row?.order) return { text: "Заказ не найден.", buttons: [[{ text: "⬅ Очередь", data: "ad:queue" }]] };
  const { order, user, product } = row;
  const stock = product ? await availableStock(product.id) : 0;

  const text = [
    `🧾 <b>${order.number}</b>`,
    `${order.productName} × ${order.quantity}`,
    `Сумма: <b>${money(order.totalCents, order.currency)}</b>${order.discountCents ? ` (скидка ${money(order.discountCents, order.currency)})` : ""}`,
    `Статус: <b>${order.status}</b> · выдача: <b>${order.fulfillState}</b>`,
    `Оплата: ${PAY_METHODS[order.paymentMethod ?? ""]?.label ?? order.paymentMethod ?? "—"}${order.paymentRef ? ` · ${order.paymentRef}` : ""}`,
    order.plategaId ? `Platega tx: <code>${order.plategaId}</code>` : "",
    "",
    "👤 Покупатель",
    `${user?.firstName ?? ""} ${user?.lastName ?? ""}`.trim() || "—",
    user?.username ? `@${user.username}` : "",
    `id: ${user?.telegramId ?? "—"} · chat: ${user?.chatId ?? "—"}`,
    order.email ? `email: ${order.email}` : user?.email ? `email: ${user.email}` : "",
    `заказов: ${user?.ordersCount ?? 0} · потратил: ${money(user?.totalSpentCents ?? 0, order.currency)}`,
    "",
    product ? `📦 Свободно на складе: ${stock}` : "",
    order.requestedAt ? `📥 Запрос выдачи: ${dateTime(order.requestedAt)}` : "",
    order.deliveryPayload ? `✅ Выдано:\n<code>${order.deliveryPayload.split("\n").join("</code>\n<code>")}</code>` : "",
    order.note ? `Заметка: ${order.note}` : "",
  ]
    .filter((l) => l !== "")
    .join("\n");

  const buttons: Array<Array<{ text: string; data: string }>> = [];
  if (order.status === "awaiting" || order.status === "pending") {
    buttons.push([{ text: "💳 Подтвердить оплату вручную", data: `ad:paid:${order.id}` }]);
    buttons.push([{ text: "🚫 Отменить заказ", data: `ad:cancel:${order.id}` }]);
  }
  if (order.status === "paid") {
    if (product?.stockMode === "keys" && stock >= order.quantity)
      buttons.push([{ text: `📦 Выдать из склада (${stock} своб.)`, data: `ad:auto:${order.id}` }]);
    buttons.push([{ text: "✍️ Выдать вручную", data: `ad:issue:${order.id}` }]);
    buttons.push([
      { text: "↩️ Возврат", data: `ad:refund:${order.id}` },
      { text: "⬅ Очередь", data: "ad:queue" },
    ]);
  }
  if (order.status === "delivered") {
    buttons.push([{ text: "✍️ Выдать повторно", data: `ad:issue:${order.id}` }]);
    buttons.push([
      { text: "↩️ Возврат", data: `ad:refund:${order.id}` },
      { text: "⬅ Очередь", data: "ad:queue" },
    ]);
  }
  if (!buttons.length) buttons.push([{ text: "⬅ Очередь", data: "ad:queue" }]);
  buttons.push([{ text: "🛠 Меню", data: "ad:menu" }]);

  return { text, buttons };
}

async function statsScreen(): Promise<Reply> {
  const s = await statsOverview();
  const [stock] = await db
    .select({
      total: sql<number>`count(*)::int`,
      free: sql<number>`count(*) filter (where ${stockItems.status} = 'available')::int`,
    })
    .from(stockItems);
  const top = await db
    .select({ name: orders.productName, sum: sql<number>`coalesce(sum(${orders.totalCents}),0)::int`, qty: sql<number>`coalesce(sum(${orders.quantity}),0)::int` })
    .from(orders)
    .where(sql`${orders.status} in ('paid','delivered') and ${orders.paidAt} > now() - interval '30 days'`)
    .groupBy(orders.productName)
    .orderBy(desc(sql`2`))
    .limit(5);

  return {
    text: [
      "📊 <b>Статистика</b>",
      "",
      `💰 Сегодня: <b>${money(s.revenueToday)}</b>`,
      `💰 7 дней: <b>${money(s.revenue7)}</b>`,
      `💰 30 дней: <b>${money(s.revenue30)}</b>`,
      `🧾 Заказов за 30 дней: ${s.orders30}`,
      `📥 В очереди выдачи: ${s.queue}`,
      `⏳ Ждут оплату: ${s.awaiting}`,
      `↩️ Возвратов за 30 дней: ${s.refunds}`,
      `👥 Клиентов: ${s.clients.total} (+${s.clients.fresh7} за 7 дней)`,
      `📦 Позиций на складе: ${stock?.free ?? 0} свободно из ${stock?.total ?? 0}`,
      "",
      top.length ? "<b>Топ за 30 дней</b>" : "",
      ...top.map((t, i) => `${i + 1}. ${t.name} — ${money(t.sum)} (${t.qty} шт)`),
    ]
      .filter((l) => l !== "")
      .join("\n"),
    buttons: [[{ text: "🛠 Меню", data: "ad:menu" }], [{ text: "📥 Очередь", data: "ad:queue" }]],
  };
}

async function ordersScreen(): Promise<Reply> {
  const rows = await db
    .select({ order: orders, user: users })
    .from(orders)
    .leftJoin(users, sql`${users.id} = ${orders.userId}`)
    .orderBy(desc(orders.createdAt))
    .limit(10);
  if (!rows.length) return { text: "Заказов пока нет.", buttons: [[{ text: "🛠 Меню", data: "ad:menu" }]] };
  return {
    text: `🧾 <b>Последние заказы</b>\n\n${rows
      .map(({ order, user }) => `${order.status === "delivered" ? "✅" : order.status === "paid" ? "📥" : order.status === "awaiting" ? "⏳" : "•"} <b>${order.number}</b> · ${order.productName}\n     ${money(order.totalCents, order.currency)} · ${order.status}/${order.fulfillState} · ${user?.username ? `@${user.username}` : user?.telegramId ?? ""} · ${relative(order.createdAt)}`)
      .join("\n\n")}`,
    buttons: [
      ...rows.map(({ order }) => [{ text: `${order.number} · ${order.status}`, data: `ad:q:${order.id}` }]),
      [{ text: "🛠 Меню", data: "ad:menu" }],
    ],
  };
}

async function stockScreen(): Promise<Reply> {
  const rows = await db
    .select({
      p: products,
      free: sql<number>`(select count(*)::int from ${stockItems} where ${stockItems.productId} = ${products.id} and ${stockItems.status} = 'available')`,
      total: sql<number>`(select count(*)::int from ${stockItems} where ${stockItems.productId} = ${products.id})`,
      sold: sql<number>`(select count(*)::int from ${stockItems} where ${stockItems.productId} = ${products.id} and ${stockItems.status} = 'sold')`,
    })
    .from(products)
    .orderBy(products.sortOrder);
  const cfg = await getSettings();
  const low = Number(cfg.low_stock_threshold || 5);
  return {
    text: `📦 <b>Склад</b>\n\n${rows
      .map((r) => `${r.free === 0 ? "🔴" : r.free <= low ? "🟠" : "🟢"} ${r.p.accent} ${r.p.name}\n     свободно ${r.free} · продано ${r.sold} · всего ${r.total} ${r.p.stockMode === "unlimited" ? "(без лимита)" : ""}`)
      .join("\n\n")}`,
    buttons: [
      ...rows
        .filter((r) => r.p.stockMode === "keys")
        .map((r) => [{ text: `➕ Загрузить: ${r.p.name.slice(0, 26)}`, data: `ad:stockadd:${r.p.id}` }]),
      [{ text: "🛠 Меню", data: "ad:menu" }],
    ],
  };
}

async function promoScreen(): Promise<Reply> {
  const rows = await db.select().from(promos).orderBy(desc(promos.createdAt)).limit(10);
  return {
    text: rows.length
      ? `🎟 <b>Промокоды</b>\n\n${rows
          .map((p) => `<code>${p.code}</code> — ${p.discountType === "percent" ? `${p.value}%` : money(p.value)} · активаций ${p.usedCount}${p.maxUses ? `/${p.maxUses}` : ""} · ${p.isActive ? "🟢 активен" : "⚪ выключен"}${p.expiresAt && p.expiresAt.getTime() < Date.now() ? " · истёк" : ""}`)
          .join("\n")}`
      : "🎟 Промокодов пока нет.",
    buttons: [
      ...rows.map((p) => [
        { text: `${p.isActive ? "⚪" : "🟢"} ${p.code}`, data: `ad:promotoggle:${p.id}` },
        { text: `🗑 ${p.code}`, data: `ad:promodel:${p.id}` },
      ]),
      [{ text: "➕ Создать промокод", data: "ad:promonew" }],
      [{ text: "🛠 Меню", data: "ad:menu" }],
    ],
  };
}

const SETTING_HINTS: Record<string, string> = {
  platega_merchant_id: "Merchant ID из личного кабинета Platega.",
  platega_secret: "Секретный ключ API Platega (X-Secret).",
  admin_ids: "Telegram ID админов через запятую. Им приходят уведомления и доступен /admin.",
  support_username: "Username поддержки без @ (требование банка: не группа).",
  support_email: "Почта поддержки — указывается в документах и чеках.",
  max_amount_rub: "Лимит провайдера на транзакцию, ₽ (по умолчанию 10000).",
  public_url: "Публичный URL сервиса для редиректа после оплаты (можно оставить пустым).",
  shop_name: "Название магазина, как его видит покупатель.",
};

const DOC_KEYS = ["privacy_policy", "terms", "prices_info", "refund_policy"];
const DOC_TITLES: Record<string, string> = {
  privacy_policy: "Политика конфиденциальности",
  terms: "Пользовательское соглашение",
  prices_info: "Цены и тарифы",
  refund_policy: "Гарантия и возврат",
};

async function settingValue(key: string) {
  const cfg = await getSettings();
  return cfg[key] ?? "";
}

async function settingsScreen(): Promise<Reply> {
  const cfg = await getSettings();
  const pay = await plategaConfig();
  const lines = [
    "⚙️ <b>Настройки</b>",
    "",
    `🏪 Магазин: <b>${cfg.shop_name}</b>`,
    `🆘 Поддержка: ${cfg.support_username ? `@${cfg.support_username}` : "—"} · ${cfg.support_email || "—"}`,
    `💳 Platega: ${pay.configured ? "✅ подключена" : "❌ не настроена"}`,
    `     Merchant ID: ${mask(cfg.platega_merchant_id)}`,
    `     Secret: ${cfg.platega_secret ? "задан" : "не задан"}`,
    `     СБП/QR: ${pay.sbpEnabled ? "вкл (14%)" : "выкл"} · Крипта: ${pay.cryptoEnabled ? "вкл (4%)" : "выкл"}`,
    `     Лимит: ${cfg.max_amount_rub} ₽ · Тестовый режим: ${pay.testMode ? "🧪 вкл" : "выкл"}`,
    `👮 Админы: ${cfg.admin_ids || process.env.TELEGRAM_ADMIN_ID || "не заданы"}`,
    `🌐 public_url: ${cfg.public_url || "—"}`,
  ];
  return {
    text: lines.join("\n"),
    buttons: [
      [
        { text: "🔑 Merchant ID", data: "ad:set:platega_merchant_id" },
        { text: "🔐 Secret", data: "ad:set:platega_secret" },
      ],
      [
        { text: pay.testMode ? "🧪 Выключить тест-режим" : "🧪 Включить тест-режим", data: "ad:toggletest" },
        { text: "💵 Лимит ₽", data: "ad:set:max_amount_rub" },
      ],
      [
        { text: "👮 admin_ids", data: "ad:set:admin_ids" },
        { text: "🆘 Поддержка", data: "ad:set:support_username" },
      ],
      [
        { text: "📮 Email поддержки", data: "ad:set:support_email" },
        { text: "🌐 public_url", data: "ad:set:public_url" },
      ],
      [{ text: "🛠 Меню", data: "ad:menu" }],
    ],
  };
}

async function docsScreen(): Promise<Reply> {
  return {
    text: [
      "📄 <b>Документы</b>",
      "",
      "Банк требует, чтобы документы были постоянно доступны покупателю — они выведены кнопками в меню бота («📄 Документы»).",
      "Здесь можно посмотреть и заменить текст.",
    ].join("\n"),
    buttons: [
      ...DOC_KEYS.map((key) => [
        { text: `👁 ${DOC_TITLES[key]}`, data: `ad:viewdoc:${key}` },
        { text: `✍️ Изменить`, data: `ad:setdoc:${key}` },
      ]),
      [{ text: "🛠 Меню", data: "ad:menu" }],
    ],
  };
}

async function viewDoc(key: string): Promise<Reply> {
  const cfg = await getSettings();
  const text = cfg[key] ?? "";
  return {
    text: `<b>${DOC_TITLES[key] ?? key}</b>\n\n${text.slice(0, 3500)}`,
    buttons: [
      [{ text: "✍️ Заменить текст", data: `ad:setdoc:${key}` }],
      [{ text: "⬅ К документам", data: "ad:docs" }],
    ],
  };
}

/* ------------------------------------------------------------------ */
/*  actions                                                            */
/* ------------------------------------------------------------------ */

async function issueManual(orderId: number, payload: string, actor: Actor, opts: Opts): Promise<Reply[]> {
  const [me] = await db.select().from(users).where(sql`${users.telegramId} = ${actor.telegramId}`).limit(1);
  if (me) await setAdminSession(me.id, "admin:idle", {});
  const ok = await issueOrder(orderId, payload, { actor: `admin:${actor.telegramId}`, notify: opts.notify });
  if (!ok) return [{ text: "🙈 Не удалось выдать: заказ не найден или ещё не оплачен.", buttons: [[{ text: "⬅ Очередь", data: "ad:queue" }]] }];
  return [{ text: `✅ Товар по заказу отправлен покупателю.\n\n${payload.slice(0, 300)}`, buttons: [[{ text: "📥 Очередь", data: "ad:queue" }], [{ text: "🛠 Меню", data: "ad:menu" }]] }];
}

async function issueFromStock(orderId: number, actor: Actor, opts: Opts): Promise<Reply[]> {
  const [order] = await db.select().from(orders).where(sql`${orders.id} = ${orderId}`).limit(1);
  if (!order?.productId) return [{ text: "У заказа нет товара — выдайте вручную.", buttons: [[{ text: "✍️ Выдать вручную", data: `ad:issue:${orderId}` }]] }];
  const codes = await takeFromStock(orderId, order.productId, order.quantity);
  if (!codes.length)
    return [
      { text: "🔴 На складе нет свободных позиций. Загрузите коды или выдайте вручную.", buttons: [[{ text: "📦 Склад", data: "ad:stock" }], [{ text: "✍️ Выдать вручную", data: `ad:issue:${orderId}` }]] },
    ];
  const ok = await issueOrder(orderId, codes.join("\n"), { actor: `admin:${actor.telegramId}`, notify: opts.notify });
  return ok
    ? [{ text: `✅ Выдано из склада (${codes.length} поз.) — покупатель получил товар.`, buttons: [[{ text: "📥 Очередь", data: "ad:queue" }]] }]
    : [{ text: "🙈 Не получилось выдать.", buttons: [[{ text: "⬅ Очередь", data: "ad:queue" }]] }];
}

async function importCodes(productId: number, raw: string): Promise<Reply[]> {
  const codes = raw.split(/\r?\n|;/).map((c) => c.trim()).filter(Boolean);
  if (!codes.length) return [{ text: "Список пуст.", buttons: [[{ text: "⬅ Склад", data: "ad:stock" }]] }];
  const existing = await db.select({ code: stockItems.code }).from(stockItems).where(sql`${stockItems.productId} = ${productId}`);
  const seen = new Set(existing.map((e) => e.code));
  const fresh = codes.filter((c) => !seen.has(c));
  if (!fresh.length) return [{ text: "Все позиции уже на складе — дубликаты пропущены.", buttons: [[{ text: "⬅ Склад", data: "ad:stock" }]] }];
  await db.insert(stockItems).values(fresh.map((code) => ({ productId, code, status: "available" })));
  await logEvent("admin", "stock.import", String(productId), { added: fresh.length });
  return [
    {
      text: `📦 Загружено ${fresh.length} ${fresh.length === 1 ? "позиция" : "позиций"}${codes.length - fresh.length ? `, пропущено дублей: ${codes.length - fresh.length}` : ""}.`,
      buttons: [[{ text: "⬅ Склад", data: "ad:stock" }], [{ text: "🛠 Меню", data: "ad:menu" }]],
    },
  ];
}

async function createPromo(raw: string): Promise<Reply[]> {
  const parts = raw.split(/\s+/).filter(Boolean);
  if (parts.length < 2) return [{ text: "Формат: <code>КОД 10%</code> или <code>КОД 500р</code>", buttons: [[{ text: "⬅ Промокоды", data: "ad:promo" }]] }];
  const code = parts[0].toUpperCase().replace(/[^A-Z0-9_-]/g, "");
  const valueRaw = parts[1].toLowerCase();
  const isPercent = valueRaw.includes("%");
  const value = Number(valueRaw.replace(/[^0-9.]/g, ""));
  const minRaw = parts[2]?.toLowerCase().replace(/[^0-9.]/g, "") ?? "";
  if (!code || !Number.isFinite(value) || value <= 0)
    return [{ text: "Не разобрал формат 🙈 Пример: <code>WELCOME10 10%</code>", buttons: [[{ text: "⬅ Промокоды", data: "ad:promo" }]] }];
  await db.insert(promos).values({
    code,
    discountType: isPercent ? "percent" : "fixed",
    value: isPercent ? Math.min(Math.round(value), 90) : Math.round(value * 100),
    minTotalCents: minRaw ? Math.round(Number(minRaw) * 100) : 0,
    isActive: true,
  });
  await logEvent("admin", "promo.create", code);
  return [
    {
      text: `🎟 Промокод <code>${code}</code> создан: ${isPercent ? `−${value}%` : `−${money(Math.round(value * 100))}`}${minRaw ? ` от ${minRaw} ₽` : ""}.`,
      buttons: [[{ text: "⬅ Промокоды", data: "ad:promo" }], [{ text: "🛠 Меню", data: "ad:menu" }]],
    },
  ];
}

async function setSettingNow(key: string, value: string): Promise<Reply[]> {
  if (!SETTING_HINTS[key] && !DOC_KEYS.includes(key)) return [{ text: "Неизвестный параметр.", buttons: [[{ text: "⬅ Настройки", data: "ad:settings" }]] }];
  await saveSettings({ [key]: value.trim() });
  await logEvent("admin", "settings.update", key);
  if (key === "platega_merchant_id" || key === "platega_secret" || key === "platega_test_mode") {
    const pay = await plategaConfig();
    return [
      {
        text: `✅ Сохранено. Platega: ${pay.configured ? "подключена" : "не настроена"} · тест-режим: ${pay.testMode ? "вкл" : "выкл"}.`,
        buttons: [[{ text: "⬅ Настройки", data: "ad:settings" }], [{ text: "🛠 Меню", data: "ad:menu" }]],
      },
    ];
  }
  return [{ text: `✅ Значение <code>${key}</code> обновлено.`, buttons: [[{ text: "⬅ Настройки", data: "ad:settings" }]] }];
}

async function setDocNow(key: string, text: string): Promise<Reply[]> {
  if (!DOC_KEYS.includes(key)) return [{ text: "Неизвестный документ.", buttons: [[{ text: "⬅ Документы", data: "ad:docs" }]] }];
  await saveSettings({ [key]: text });
  await logEvent("admin", "docs.update", key);
  return [
    { text: `📄 «${DOC_TITLES[key]}» обновлён и уже доступен покупателям по кнопке «Документы».`, buttons: [[{ text: "⬅ Документы", data: "ad:docs" }], [{ text: "🛠 Меню", data: "ad:menu" }]] },
  ];
}

async function runBroadcastNow(message: string, opts: Opts): Promise<Reply[]> {
  const rows = await db.select().from(users).where(sql`${users.isSubscribed} = true and ${users.isBanned} = false`);
  const [bc] = await db
    .insert(broadcasts)
    .values({ title: message.slice(0, 60), message, audience: "all", status: "running", total: rows.length })
    .returning();

  let sent = 0;
  let failed = 0;
  for (const u of rows) {
    const ok = await opts.notify?.(u.chatId, message).then(() => true).catch(() => false);
    if (ok) sent += 1;
    else failed += 1;
    await new Promise((r) => setTimeout(r, 45));
  }
  await db.update(broadcasts).set({ sent, failed, status: sent ? "done" : "failed", finishedAt: new Date() }).where(sql`${broadcasts.id} = ${bc.id}`);
  await logEvent("admin", "broadcast.send", bc.title, { sent, failed });

  return [
    {
      text: failed === rows.length && rows.length > 0
        ? `🙈 Рассылка не ушла: бот не может отправлять сообщения (${failed} ошибок). Проверьте токен.`
        : `📣 Рассылка завершена: доставлено ${sent}, ошибок ${failed}.`,
      buttons: [[{ text: "🛠 Меню", data: "ad:menu" }]],
    },
  ];
}
