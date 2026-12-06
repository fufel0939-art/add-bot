import { Bot, Mail, MessageCircle, ShieldCheck } from "lucide-react";
import { db } from "@/db";
import { sql } from "drizzle-orm";
import { products } from "@/db/schema";
import { ensureSeed } from "@/lib/seed";
import { getSettings, renderDoc } from "@/lib/settings";
import { status as botStatus } from "@/bot/manager";
import { money } from "@/lib/format";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Документы и контакты",
  description:
    "Политика конфиденциальности, пользовательское соглашение, цены и тарифы, контакты поддержки. Продажи ведутся только в Telegram-боте.",
};

/**
 * Служебная страница сервиса: здесь постоянно доступны документы,
 * которых требует платёжный провайдер (Platega) для согласования проекта.
 * Витрины и корзины тут нет — магазин живёт внутри Telegram-бота.
 */
export default async function DocumentsPage() {
  await ensureSeed();
  const cfg = await getSettings();
  const bot = botStatus();
  const catalog = await db.select().from(products).where(sql`${products.isActive} = true`).orderBy(products.sortOrder);

  const docs: Array<[string, string]> = [
    ["Политика конфиденциальности", renderDoc(cfg.privacy_policy, cfg)],
    ["Пользовательское соглашение", renderDoc(cfg.terms, cfg)],
    ["Цены и тарифы", renderDoc(cfg.prices_info, cfg)],
    ["Гарантия и возврат", renderDoc(cfg.refund_policy, cfg)],
  ];

  return (
    <main className="min-h-screen bg-ink-950">
      <div className="grid-bg pointer-events-none fixed inset-0 opacity-60" />
      <div className="relative mx-auto max-w-3xl px-6 py-14">
        <header className="panel p-6">
          <p className="eyebrow">Сервисная страница</p>
          <h1 className="h-display mt-2 text-[clamp(1.6rem,4vw,2.2rem)] leading-tight text-chalk">{cfg.shop_name}</h1>
          <p className="mt-3 text-[13.5px] leading-relaxed text-fog">
            Продажи ведутся только в Telegram-боте: каталог, оплата и выдача товара происходят в чате. Эта страница
            нужна, чтобы документы и контакты сервиса были постоянно доступны покупателям и платёжному провайдеру.
          </p>

          <div className="mt-5 grid gap-2.5 sm:grid-cols-2">
            <div className="flex items-start gap-2.5 rounded-lg border border-line-soft bg-ink-900 p-3">
              <Bot size={16} className="mt-0.5 shrink-0 text-volt" />
              <div className="min-w-0">
                <p className="text-[11px] uppercase tracking-[0.14em] text-fog-dim">Бот</p>
                <p className="truncate font-mono text-[12.5px] text-chalk">
                  {bot.botUsername ? `@${bot.botUsername}` : cfg.telegram_bot_token ? "токен сохранён, подключение…" : "подключается"}
                </p>
              </div>
            </div>
            <div className="flex items-start gap-2.5 rounded-lg border border-line-soft bg-ink-900 p-3">
              <MessageCircle size={16} className="mt-0.5 shrink-0 text-volt" />
              <div className="min-w-0">
                <p className="text-[11px] uppercase tracking-[0.14em] text-fog-dim">Поддержка в Telegram</p>
                <p className="truncate font-mono text-[12.5px] text-chalk">
                  {cfg.support_username ? `@${cfg.support_username.replace("@", "")}` : "уточняется"}
                </p>
              </div>
            </div>
            <div className="flex items-start gap-2.5 rounded-lg border border-line-soft bg-ink-900 p-3">
              <Mail size={16} className="mt-0.5 shrink-0 text-volt" />
              <div className="min-w-0">
                <p className="text-[11px] uppercase tracking-[0.14em] text-fog-dim">Email поддержки</p>
                <p className="truncate font-mono text-[12.5px] text-chalk">{cfg.support_email || "—"}</p>
              </div>
            </div>
            <div className="flex items-start gap-2.5 rounded-lg border border-line-soft bg-ink-900 p-3">
              <ShieldCheck size={16} className="mt-0.5 shrink-0 text-volt" />
              <div className="min-w-0">
                <p className="text-[11px] uppercase tracking-[0.14em] text-fog-dim">Приём платежей</p>
                <p className="truncate font-mono text-[12.5px] text-chalk">
                  Platega · СБП/QR 14% · крипта 4% · лимит {cfg.max_amount_rub} ₽
                </p>
              </div>
            </div>
          </div>
        </header>

        <section className="panel mt-4 p-6">
          <h2 className="h-display text-[15px] text-chalk">Актуальные цены</h2>
          <p className="mt-1.5 text-[12.5px] leading-relaxed text-fog">
            Цены действительны на дату редакции документа и могут меняться; актуальная стоимость всегда показана в
            карточке товара в боте. Комиссия платёжного провайдера уже включена в цену.
          </p>
          <ul className="mt-4 divide-y divide-line-soft">
            {catalog.map((p) => (
              <li key={p.id} className="flex items-center justify-between gap-4 py-2.5">
                <span className="min-w-0">
                  <span className="mr-2">{p.accent}</span>
                  <span className="text-[13px] font-semibold text-chalk">{p.name}</span>
                  <span className="ml-2 text-[11.5px] text-fog-dim">{p.category}</span>
                </span>
                <span className="shrink-0 font-mono text-[13px] font-bold text-volt">{money(p.priceCents, p.currency)}</span>
              </li>
            ))}
          </ul>
        </section>

        {docs.map(([title, text]) => (
          <section key={title} className="panel mt-4 p-6">
            <h2 className="h-display text-[15px] text-chalk">{title}</h2>
            <pre className="mt-3 whitespace-pre-wrap font-sans text-[12.5px] leading-relaxed text-fog">{text}</pre>
          </section>
        ))}

        <footer className="mt-8 pb-6 text-center text-[11.5px] leading-relaxed text-fog-dim">
          © {new Date().getFullYear()} {cfg.shop_name}. Платежи принимает Platega (СБП/НСПК, криптовалюта).
          <br />
          Актуальные цены и наличие — в каталоге бота. Документы обновляются на этой странице и в боте.
        </footer>
      </div>
    </main>
  );
}
