import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/** Key-value хранилище настроек бота (Platega, тексты, документы, админы). */
export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull().default(""),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const users = pgTable(
  "users",
  {
    id: serial("id").primaryKey(),
    telegramId: text("telegram_id").notNull(),
    chatId: text("chat_id").notNull(),
    username: text("username"),
    firstName: text("first_name"),
    lastName: text("last_name"),
    email: text("email"),
    isBanned: boolean("is_banned").notNull().default(false),
    isSubscribed: boolean("is_subscribed").notNull().default(true),
    isAdmin: boolean("is_admin").notNull().default(false),
    ordersCount: integer("orders_count").notNull().default(0),
    totalSpentCents: integer("total_spent_cents").notNull().default(0),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("users_telegram_id_idx").on(t.telegramId), index("users_created_at_idx").on(t.createdAt)],
);

export const products = pgTable(
  "products",
  {
    id: serial("id").primaryKey(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    category: text("category").notNull().default("Общее"),
    priceCents: integer("price_cents").notNull().default(0),
    compareAtCents: integer("compare_at_cents"),
    currency: text("currency").notNull().default("RUB"),
    /** "keys" — выдача уникальной позиции со склада, "unlimited" — фиксированный текст */
    stockMode: text("stock_mode").notNull().default("keys"),
    unlimitedPayload: text("unlimited_payload"),
    warrantyDays: integer("warranty_days").notNull().default(0),
    isActive: boolean("is_active").notNull().default(true),
    accent: text("accent").notNull().default("📦"),
    sortOrder: integer("sort_order").notNull().default(0),
    salesCount: integer("sales_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("products_slug_idx").on(t.slug), index("products_category_idx").on(t.category)],
);

export const stockItems = pgTable(
  "stock_items",
  {
    id: serial("id").primaryKey(),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    code: text("code").notNull(),
    status: text("status").notNull().default("available"), // available | sold | void
    orderId: integer("order_id"),
    soldAt: timestamp("sold_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("stock_product_status_idx").on(t.productId, t.status), index("stock_order_idx").on(t.orderId)],
);

export const promos = pgTable(
  "promos",
  {
    id: serial("id").primaryKey(),
    code: text("code").notNull(),
    discountType: text("discount_type").notNull().default("percent"),
    value: integer("value").notNull().default(0),
    minTotalCents: integer("min_total_cents").notNull().default(0),
    maxUses: integer("max_uses"),
    usedCount: integer("used_count").notNull().default(0),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("promos_code_idx").on(t.code)],
);

export const orders = pgTable(
  "orders",
  {
    id: serial("id").primaryKey(),
    number: text("number").notNull(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    productId: integer("product_id").references(() => products.id, { onDelete: "set null" }),
    productName: text("product_name").notNull(),
    quantity: integer("quantity").notNull().default(1),
    subtotalCents: integer("subtotal_cents").notNull().default(0),
    discountCents: integer("discount_cents").notNull().default(0),
    totalCents: integer("total_cents").notNull().default(0),
    currency: text("currency").notNull().default("RUB"),
    status: text("status").notNull().default("pending"), // pending | awaiting | paid | delivered | canceled | refunded
    /** none — ждёт запроса, requested — покупатель запросил выдачу, issued — админ выдал */
    fulfillState: text("fulfill_state").notNull().default("none"),
    email: text("email"),
    provider: text("provider"),
    plategaId: text("platega_id"),
    payUrl: text("pay_url"),
    qrUrl: text("qr_url"),
    paymentMethod: text("payment_method"),
    paymentRef: text("payment_ref"),
    promoId: integer("promo_id"),
    deliveryPayload: text("delivery_payload"),
    note: text("note"),
    requestedAt: timestamp("requested_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("orders_number_idx").on(t.number),
    index("orders_user_idx").on(t.userId),
    index("orders_status_idx").on(t.status),
    index("orders_fulfill_idx").on(t.fulfillState),
    index("orders_platega_idx").on(t.plategaId),
    index("orders_created_idx").on(t.createdAt),
  ],
);

export const payments = pgTable(
  "payments",
  {
    id: serial("id").primaryKey(),
    orderId: integer("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    method: text("method").notNull(),
    provider: text("provider"),
    amountCents: integer("amount_cents").notNull().default(0),
    status: text("status").notNull().default("created"), // created | succeeded | failed | refunded
    providerRef: text("provider_ref"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("payments_order_idx").on(t.orderId)],
);

export const sessions = pgTable("sessions", {
  userId: integer("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  state: text("state").notNull().default("idle"),
  data: jsonb("data").notNull().default({}),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const broadcasts = pgTable("broadcasts", {
  id: serial("id").primaryKey(),
  title: text("title").notNull().default("Рассылка"),
  message: text("message").notNull(),
  audience: text("audience").notNull().default("all"),
  status: text("status").notNull().default("queued"),
  total: integer("total").notNull().default(0),
  sent: integer("sent").notNull().default(0),
  failed: integer("failed").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
});

export const auditLogs = pgTable(
  "audit_logs",
  {
    id: serial("id").primaryKey(),
    actor: text("actor").notNull().default("system"),
    action: text("action").notNull(),
    entity: text("entity"),
    meta: jsonb("meta"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("audit_created_idx").on(t.createdAt)],
);

export type Product = typeof products.$inferSelect;
export type Order = typeof orders.$inferSelect;
export type User = typeof users.$inferSelect;
export type StockItem = typeof stockItems.$inferSelect;
export type Promo = typeof promos.$inferSelect;
