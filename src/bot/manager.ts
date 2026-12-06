import { Bot, InlineKeyboard } from "grammy";
import { getSetting } from "@/lib/settings";
import type { NotifyFn } from "@/lib/orders";
import { handleAdmin } from "@/bot/admin";
import { handleData, handleText, type Actor, type Button, type Reply } from "@/bot/engine";

export type BotStatus = {
  running: boolean;
  tokenSet: boolean;
  botUsername: string | null;
  startedAt: number | null;
  lastError: string | null;
  lastSyncAt: number | null;
};

type Manager = {
  bot: Bot | null;
  token: string | null;
  running: boolean;
  botUsername: string | null;
  startedAt: number | null;
  lastError: string | null;
  lastSyncAt: number | null;
  timer: ReturnType<typeof setInterval> | null;
};

const g = globalThis as typeof globalThis & { __shopdeckBot?: Manager };
const mgr: Manager =
  g.__shopdeckBot ??
  { bot: null, token: null, running: false, botUsername: null, startedAt: null, lastError: null, lastSyncAt: null, timer: null };
if (!g.__shopdeckBot) g.__shopdeckBot = mgr;

function keyboard(buttons?: Button[][]) {
  if (!buttons?.length) return undefined;
  const kb = new InlineKeyboard();
  buttons.forEach((row, i) => {
    row.forEach((b) => kb.text(b.text.slice(0, 64), b.data.slice(0, 64)));
    if (i < buttons.length - 1) kb.row();
  });
  return kb;
}

/** Отправка сообщения (и QR-картинки, если есть) через активного бота. */
export async function botSend(chatId: string, text: string, buttons?: Button[][]): Promise<boolean> {
  if (!mgr.bot || !mgr.running || !chatId) return false;
  try {
    await mgr.bot.api.sendMessage(chatId, text.slice(0, 4000), { parse_mode: "HTML", reply_markup: keyboard(buttons) });
    return true;
  } catch (err) {
    console.error("[bot] send failed:", (err as Error).message);
    return false;
  }
}

export async function botSendPhoto(chatId: string, photoUrl: string, caption: string, buttons?: Button[][]): Promise<boolean> {
  if (!mgr.bot || !mgr.running || !chatId || !photoUrl) return false;
  try {
    await mgr.bot.api.sendPhoto(chatId, photoUrl, { caption: caption.slice(0, 1000), parse_mode: "HTML", reply_markup: keyboard(buttons) });
    return true;
  } catch (err) {
    console.error("[bot] photo failed:", (err as Error).message);
    return false;
  }
}

async function deliver(actor: Actor, replies: Reply[], send: (r: Reply, edit: boolean) => Promise<void>) {
  for (const r of replies) await send(r, true);
}

const notify: NotifyFn = async (chatId, text, buttons) => {
  await botSend(chatId, text, buttons);
};

/** Единая точка входа: сначала админ-ветка, затем покупательская. */
export async function routeUpdate(
  actor: Actor,
  input: { text?: string; data?: string; clientIp?: string },
): Promise<Reply[]> {
  const adminReplies = await handleAdmin(actor, input, { notify });
  if (adminReplies) return adminReplies;
  return input.data
    ? await handleData(actor, input.data, { notify, clientIp: input.clientIp })
    : await handleText(actor, input.text ?? "/start", { notify, clientIp: input.clientIp });
}

function toActor(from: { id: number; username?: string; first_name?: string; last_name?: string }): Actor {
  return {
    telegramId: String(from.id),
    chatId: String(from.id),
    username: from.username ?? null,
    firstName: from.first_name ?? null,
    lastName: from.last_name ?? null,
  };
}

async function stop() {
  if (mgr.bot) {
    try {
      await mgr.bot.stop();
    } catch {
      /* noop */
    }
  }
  mgr.bot = null;
  mgr.running = false;
  mgr.startedAt = null;
}

async function start(token: string) {
  const bot = new Bot(token);

  bot.on("message:text", async (ctx) => {
    const actor = toActor(ctx.from);
    try {
      const replies = await routeUpdate(actor, { text: ctx.message.text });
      await deliver(actor, replies, async (r) => {
        if (r.photo) {
          const ok = await botSendPhoto(actor.chatId, r.photo, r.text, r.buttons);
          if (ok) return;
        }
        await ctx.reply(r.text.slice(0, 4000), { parse_mode: "HTML", reply_markup: keyboard(r.buttons) });
      });
    } catch (err) {
      console.error("[bot] handler error:", err);
      await ctx.reply("Что-то пошло не так 🙈 Отправьте /start, чтобы начать заново.").catch(() => undefined);
    }
  });

  bot.on("callback_query:data", async (ctx) => {
    const data = ctx.callbackQuery.data ?? "";
    await ctx.answerCallbackQuery().catch(() => undefined);
    const actor = toActor(ctx.from);
    try {
      const replies = await routeUpdate(actor, { data });
      await deliver(actor, replies, async (r) => {
        try {
          await ctx.editMessageText(r.text.slice(0, 4000), { parse_mode: "HTML", reply_markup: keyboard(r.buttons) });
        } catch {
          await ctx.reply(r.text.slice(0, 4000), { parse_mode: "HTML", reply_markup: keyboard(r.buttons) });
        }
      });
    } catch (err) {
      console.error("[bot] callback error:", err);
    }
  });

  bot.catch((err) => {
    mgr.lastError = String(err.error instanceof Error ? err.error.message : err.error).slice(0, 400);
    console.error("[bot] grammY error:", mgr.lastError);
  });

  mgr.bot = bot;
  mgr.token = token;

  try {
    await bot.init();
    mgr.botUsername = bot.botInfo?.username ?? null;
    mgr.lastError = null;
  } catch (err) {
    mgr.lastError = `getMe: ${(err as Error).message}`.slice(0, 400);
    mgr.bot = null;
    mgr.running = false;
    return;
  }

  mgr.running = true;
  mgr.startedAt = Date.now();
  bot.start().catch((err: Error) => {
    mgr.running = false;
    mgr.startedAt = null;
    mgr.lastError = `polling: ${err.message}`.slice(0, 400);
    console.error("[bot] polling stopped:", err.message);
  });
  console.log(`[bot] polling started for @${mgr.botUsername ?? "?"}`);
}

export function status(): BotStatus {
  return {
    running: mgr.running,
    tokenSet: Boolean(mgr.token),
    botUsername: mgr.botUsername,
    startedAt: mgr.startedAt,
    lastError: mgr.lastError,
    lastSyncAt: mgr.lastSyncAt,
  };
}

export async function syncBot(): Promise<BotStatus> {
  try {
    const token = ((await getSetting("telegram_bot_token")) || process.env.TELEGRAM_BOT_TOKEN || "").trim();
    mgr.lastSyncAt = Date.now();
    if (!token) {
      if (mgr.running || mgr.bot) await stop();
      mgr.token = null;
      return status();
    }
    if (token !== mgr.token || !mgr.running) {
      await stop();
      await start(token);
    }
  } catch (err) {
    mgr.lastError = `sync: ${(err as Error).message}`.slice(0, 400);
  }
  return status();
}

export async function initBot() {
  await syncBot();
  if (!mgr.timer) {
    mgr.timer = setInterval(() => {
      syncBot().catch((e) => console.error("[bot] sync failed", e));
    }, 15000);
    if (typeof mgr.timer === "object" && "unref" in mgr.timer) {
      (mgr.timer as unknown as { unref: () => void }).unref();
    }
  }
}
