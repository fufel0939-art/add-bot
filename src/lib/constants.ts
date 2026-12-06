/** Клиент-безопасные справочники (без импорта db/pg). */

export const ORDER_STATUS: Record<string, { label: string; tone: string; emoji: string }> = {
  pending: { label: "Создан", tone: "slate", emoji: "🕓" },
  awaiting: { label: "Ждём оплату", tone: "amber", emoji: "⏳" },
  paid: { label: "Оплачен", tone: "cyan", emoji: "💳" },
  delivered: { label: "Выдан", tone: "lime", emoji: "✅" },
  canceled: { label: "Отменён", tone: "zinc", emoji: "🚫" },
  refunded: { label: "Возврат", tone: "rose", emoji: "↩️" },
};

export const PAY_METHODS: Record<string, { label: string; emoji: string; fee?: string }> = {
  sbp: { label: "СБП · QR (НСПК)", emoji: "🏦", fee: "14%" },
  crypto: { label: "Криптовалюта (USDT)", emoji: "₮", fee: "4%" },
  test: { label: "Тестовая оплата", emoji: "🧪" },
  manual: { label: "Вручную админом", emoji: "🖊" },
};

export const STOCK_STATUS: Record<string, { label: string; tone: string }> = {
  available: { label: "свободен", tone: "lime" },
  sold: { label: "продан", tone: "sky" },
  void: { label: "недействителен", tone: "rose" },
};

/** Лимит платёжного провайдера на одну транзакцию, ₽. */
export const PROVIDER_MAX_RUB = 10000;
export const PROVIDER_MAX_CENTS = PROVIDER_MAX_RUB * 100;
