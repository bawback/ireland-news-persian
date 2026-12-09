/**
 * Finds published articles whose Persian text says something different from the source
 * (for example a Cabinet "green light" written as «تصویب شد»), and corrects them:
 * new text on the website, a short «اصلاحیه» note at the end of the article, and the
 * already-sent Telegram post edited to the corrected text.
 *
 *   MATCH=شهروندی            text in the Persian title, English source title, slug or source URL
 *   SLUG=...                  or one exact article
 *   DAYS=30                   how far back to look (default 30 with MATCH/SLUG, 7 for a full audit)
 *   APPLY=true                save (otherwise only report)
 *   EDIT_TELEGRAM=true        also edit the channel post (default true)
 *   NOTICE=true               also send a short correction message in the channel, as a reply to the post
 *
 * Without MATCH or SLUG it audits every article of the last DAYS days and fixes only those
 * with a critical meaning error.
 */
import { writeFileSync } from "node:fs";
import { adminDb } from "./lib/db";
import { envBool, envInt } from "./lib/env";
import { extractArticleText } from "./lib/extract";
import { checkFidelity, formatIssues, writeVerified, WRITER_MODEL_IMPORTANT } from "./lib/ai";
import { refreshSite } from "./lib/revalidate";
import { editChannelPost, sendCorrectionNotice } from "./lib/telegram";

async function main() {
  const apply = envBool("APPLY", false);
  const editTelegram = envBool("EDIT_TELEGRAM", true);
  const notice = envBool("NOTICE", false);
  const match = process.env.MATCH?.trim();
  const slug = process.env.SLUG?.trim();
  const days = envInt("DAYS", match || slug ? 30 : 7);
  const db = adminDb();

  let q = db.from("articles").select("*").eq("status", "published");
  if (slug) q = q.eq("slug", slug);
  else q = q.gte("published_at", new Date(Date.now() - days * 24 * 3600_000).toISOString());
  const { data, error } = await q.order("published_at", { ascending: false }).limit(500);
  if (error) throw error;
  const rows = (data ?? []).filter(
    (r) =>
      !match ||
      [r.title_fa, r.source_title, r.slug, r.source_url, r.summary_fa].some((v) => String(v ?? "").toLowerCase().includes(match.toLowerCase())),
  );
  console.log(`${rows.length} published article(s) to check${match ? ` matching «${match}»` : ""}${slug ? ` with slug ${slug}` : ""}, last ${days} days. ${apply ? "APPLY" : "dry run"}\n`);
  writeFileSync("correction-backup.json", JSON.stringify(rows, null, 2));

  const changed: string[] = [];
  let found = 0;
  for (const r of rows) {
    console.log(`• ${r.slug}\n  ${r.title_fa}\n  source: ${r.source_title ?? ""} (${r.source_url})`);
    const text = await extractArticleText(r.source_url);
    if (!text) {
      console.log("  – source text not available; cannot check. Edit it by hand in the admin page.\n");
      continue;
    }
    const source = { title: r.source_title ?? "", text };
    const important = r.importance >= 4 || r.immigrant_relevance >= 3;
    const social = (r.social ?? {}) as Record<string, string | undefined>;
    const current = {
      title_fa: r.title_fa,
      summary_fa: r.summary_fa,
      body_fa: r.body_fa,
      telegram_post: social.telegram ?? "",
      x_post: social.x ?? "",
      instagram_caption: social.instagram ?? "",
      whatsapp_post: social.whatsapp ?? "",
    };
    const before = await checkFidelity(source, current, { important: true });
    if (before.ok) {
      console.log(`  ✓ no critical meaning error found${before.aiChecked ? "" : " (AI check unavailable)"}\n`);
      continue;
    }
    found++;
    const critical = before.issues.filter((i) => i.severity === "critical");
    console.log(`  ✗ meaning errors in the published text:\n${formatIssues(critical)}`);

    const verified = await writeVerified(
      {
        model: WRITER_MODEL_IMPORTANT,
        mode: r.mode === "translation" ? "translation" : "report",
        sourceName: r.source_name,
        title: r.source_title ?? r.title_fa,
        publishedAt: r.published_at,
        text,
        light: r.category === "entertainment",
        fixNotes: critical.map((i) => `${i.field}: «${i.persian_quote}» is wrong. The source says: "${i.source_says}". ${i.problem}`),
      },
      { important },
    );
    if (!verified?.fidelity.ok) {
      console.log("  – the new draft still differs from the source; not saved. Fix it by hand in the admin page.\n");
      if (verified) console.log(formatIssues(verified.fidelity.issues));
      continue;
    }
    const a = verified.article;
    const correction = before.correction_fa || "متن این خبر برای مطابقت دقیق با منبع اصلاح شده است.";
    const body = `${a.body_fa.trim()}\n\nاصلاحیه: ${correction}`;
    console.log(`  after:  ${a.title_fa}\n  correction: ${correction}\n  telegram after:\n${a.telegram_post}\n`);
    if (!apply) continue;

    const { error: e } = await db
      .from("articles")
      .update({
        title_fa: a.title_fa,
        summary_fa: a.summary_fa,
        body_fa: body,
        tags: a.tags,
        social: { ...social, telegram: a.telegram_post, x: a.x_post, instagram: a.instagram_caption, whatsapp: a.whatsapp_post },
        notes_for_editor: [`اصلاح شد: ${correction}`, r.notes_for_editor].filter(Boolean).join("\n"),
      })
      .eq("id", r.id);
    if (e) {
      console.warn("  save failed:", e.message);
      continue;
    }
    console.log("  ✓ website text corrected");
    changed.push(`/news/${r.slug}`, `/category/${r.category}`);
    if (editTelegram && r.telegram_message_id) {
      await editChannelPost(r.telegram_message_id, a.telegram_post, r.slug);
      if (notice) await sendCorrectionNotice(r.telegram_message_id, correction, r.slug);
    } else if (!r.telegram_message_id) console.log("  (never sent to Telegram)");
  }
  console.log(`\n${found} article(s) with meaning errors; ${changed.length / 2} corrected${apply ? "" : " (dry run: nothing saved)"}.`);
  if (changed.length) await refreshSite(changed);
}

main().then(() => process.exit(0)).catch((e) => {
  console.error(e);
  process.exit(1);
});
