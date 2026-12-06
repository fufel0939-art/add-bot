import { PROVIDER_MAX_CENTS } from "@/lib/constants";
import { getSettings } from "@/lib/settings";

/**
 * Platega (platega.io) — приём СБП/QR и криптоплатежей.
 * POST {base}/transaction/process   — создание транзакции (заголовки X-MerchantId, X-Secret)
 * GET  {base}/transaction/{id}      — статус транзакции
 * Callback: POST на наш /api/platega/webhook со статусами PENDING|CONFIRMED|EXPIRED|CANCELED|FAILED
 */

export const PLATEGA_METHOD: Record<string, number> = { sbp: 2, crypto: 13 };
export const PLATEGA_LABEL: Record<string, string> = { sbp: "СБП / QR (НСПК)", crypto: "Криптовалюта (USDT)" };

export type PlategaConfig = {
  baseUrl: string;
  merchantId: string;
  secret: string;
  configured: boolean;
  testMode: boolean;
  sbpEnabled: boolean;
  cryptoEnabled: boolean;
  maxCents: number;
};

export async function plategaConfig(): Promise<PlategaConfig> {
  const cfg = await getSettings();
  const merchantId = (cfg.platega_merchant_id || process.env.PLATEGA_MERCHANT_ID || "").trim();
  const secret = (cfg.platega_secret || process.env.PLATEGA_SECRET || "").trim();
  const maxRub = Number(cfg.max_amount_rub || 10000);
  return {
    baseUrl: (cfg.platega_base_url || "https://app.platega.io").replace(/\/$/, ""),
    merchantId,
    secret,
    configured: Boolean(merchantId && secret),
    testMode: cfg.platega_test_mode !== "false",
    sbpEnabled: cfg.platega_sbp_enabled !== "false",
    cryptoEnabled: cfg.platega_crypto_enabled !== "false",
    maxCents: Math.min(Number.isFinite(maxRub) && maxRub > 0 ? maxRub * 100 : PROVIDER_MAX_CENTS, PROVIDER_MAX_CENTS),
  };
}

export type CreateTxParams = {
  amountCents: number;
  currency?: string;
  description: string;
  email: string;
  userId: string;
  userName?: string;
  clientIp?: string;
  method: "sbp" | "crypto";
  payload: string;
  returnUrl?: string;
};

export type CreateTxResult =
  | { ok: true; transactionId: string; url: string; qr: string | null; status: string; expiresIn: string | null }
  | { ok: false; error: string };

async function post(path: string, body: unknown, cfg: PlategaConfig): Promise<{ status: number; json: any }> {
  const res = await fetch(`${cfg.baseUrl}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-MerchantId": cfg.merchantId,
      "X-Secret": cfg.secret,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

export async function createTransaction(p: CreateTxParams): Promise<CreateTxResult> {
  const cfg = await plategaConfig();
  if (!cfg.configured) return { ok: false, error: "Platega не настроена: укажите Merchant ID и Secret" };
  if (p.amountCents > cfg.maxCents)
    return { ok: false, error: `Сумма превышает лимит провайдера (${cfg.maxCents / 100} ₽)` };
  if (p.amountCents < 10000) return { ok: false, error: "Минимальная сумма платежа — 100 ₽" };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(p.email)) return { ok: false, error: "Некорректный email" };

  const fallback = p.returnUrl || "https://t.me/";
  const body = {
    paymentMethod: PLATEGA_METHOD[p.method],
    paymentDetails: { amount: Math.round(p.amountCents) / 100, currency: p.currency ?? "RUB" },
    description: p.description.slice(0, 200),
    return: fallback,
    failedUrl: fallback,
    payload: p.payload,
    metadata: {
      userId: p.userId,
      userName: p.userName ?? "",
      clientIp: p.clientIp ?? "",
      user_email: p.email,
      email: p.email,
    },
  };

  try {
    const { status, json } = await post("/transaction/process", body, cfg);
    if (status >= 400 || !json) {
      const msg = json?.message ?? json?.error ?? json?.raw ?? `HTTP ${status}`;
      return { ok: false, error: String(msg).slice(0, 240) };
    }
    const transactionId = String(json.transactionId ?? json.id ?? "");
    const url = String(json.redirect ?? json.url ?? "");
    if (!transactionId || !url) return { ok: false, error: "Провайдер не вернул ссылку на оплату" };
    let qr: string | null = typeof json.qr === "string" && json.qr ? json.qr : null;
    if (!qr) {
      const detail = await fetchTransaction(transactionId);
      if (detail.ok && detail.qr) qr = detail.qr;
    }
    return { ok: true, transactionId, url, qr, status: String(json.status ?? "PENDING"), expiresIn: json.expiresIn ?? null };
  } catch (err) {
    return { ok: false, error: `Нет связи с Platega: ${(err as Error).message}`.slice(0, 240) };
  }
}

export type TxStatus =
  | { ok: true; status: "PENDING" | "CONFIRMED" | "EXPIRED" | "CANCELED" | "FAILED" | string; amount: number | null; qr: string | null }
  | { ok: false; error: string };

export async function fetchTransaction(id: string): Promise<TxStatus> {
  const cfg = await plategaConfig();
  if (!cfg.configured || !id) return { ok: false, error: "Platega не настроена" };
  try {
    const res = await fetch(`${cfg.baseUrl}/transaction/${encodeURIComponent(id)}`, {
      headers: { "X-MerchantId": cfg.merchantId, "X-Secret": cfg.secret },
      signal: AbortSignal.timeout(15000),
    });
    const json: any = await res.json().catch(() => null);
    if (!res.ok || !json) return { ok: false, error: `HTTP ${res.status}` };
    return {
      ok: true,
      status: String(json.status ?? "PENDING").toUpperCase(),
      amount: json?.paymentDetails?.amount ?? null,
      qr: typeof json.qr === "string" && json.qr ? json.qr : null,
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export function verifyCallbackHeaders(merchantId: string | null, secret: string | null, cfg: PlategaConfig) {
  if (!cfg.configured) return false;
  return merchantId === cfg.merchantId && secret === cfg.secret;
}

export function parseCallback(body: unknown): {
  id: string | null;
  status: string | null;
  amountCents: number | null;
  payload: string | null;
} {
  const b = (body ?? {}) as Record<string, any>;
  const rawAmount = b?.paymentDetails?.amount ?? b?.amount ?? null;
  return {
    id: String(b.id ?? b.transactionId ?? "") || null,
    status: String(b.status ?? b.paymentStatus ?? "").toUpperCase() || null,
    amountCents: typeof rawAmount === "number" ? Math.round(rawAmount * 100) : null,
    payload: b.payload != null ? String(b.payload) : null,
  };
}

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
