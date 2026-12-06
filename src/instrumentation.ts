export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  try {
    const { ensureSeed } = await import("@/lib/seed");
    await ensureSeed();
  } catch (err) {
    console.error("[shopdeck] seed on boot failed:", err);
  }

  try {
    const { initBot } = await import("@/bot/manager");
    await initBot();
  } catch (err) {
    console.error("[shopdeck] bot init failed:", err);
  }
}
