import { telegramNewsText } from "./telegram-format";

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function config() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const channel = process.env.TELEGRAM_CHANNEL_ID;
  const site = process.env.SITE_URL;
  return token && channel && site ? { token, channel, site } : null;
}

async function call(method: string, body: object): Promise<{ ok: boolean; description?: string; result?: { message_id: number } }> {
  const c = config()!;
  const res = await fetch(`https://api.telegram.org/bot${c.token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: c.channel, ...body }),
  });
  return (await res.json()) as { ok: boolean; description?: string; result?: { message_id: number } };
}

/** Replaces the text of an already-sent channel post with the new one. */
export async function editChannelPost(messageId: number, body: string, slug: string): Promise<boolean> {
  const c = config();
  if (!c) {
    console.warn("  Telegram not configured; post not edited.");
    return false;
  }
  const link = `${c.site}/news/${slug}`;
  const json = await call("editMessageText", {
    message_id: messageId,
    text: telegramNewsText(body, link),
    parse_mode: "HTML",
    link_preview_options: { url: link, prefer_large_media: true },
  });
  console.log(json.ok ? `  ✓ Telegram post ${messageId} edited` : `  ✗ Telegram edit failed: ${json.description}`);
  return json.ok;
}

/** Sends a short correction notice in the channel, as a reply to the corrected post. */
export async function sendCorrectionNotice(replyTo: number, correction: string, slug: string): Promise<boolean> {
  const c = config();
  if (!c) return false;
  const link = `${c.site}/news/${slug}`;
  const json = await call("sendMessage", {
    text: `‏✏️ <b>اصلاحیه</b>\n${escapeHtml(correction)}\n\n‏🔗 <a href="${link}">متن اصلاح‌شده خبر</a>`,
    parse_mode: "HTML",
    reply_parameters: { message_id: replyTo, allow_sending_without_reply: true },
    link_preview_options: { is_disabled: true },
  });
  console.log(json.ok ? "  ✓ correction notice sent" : `  ✗ correction notice failed: ${json.description}`);
  return json.ok;
}
