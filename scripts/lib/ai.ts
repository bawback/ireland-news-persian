import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { CATEGORIES } from "../../src/lib/categories";
import { applyWordFixes, findMixedWords, fixPersian } from "./fa-fixes";
import { describeStageIssues, findStageUpgrades, STAGE_RULES } from "./fidelity";

const client = new Anthropic(); // reads ANTHROPIC_API_KEY

/**
 * Writer models. Defaults are chosen to keep costs very low while there is no income:
 *  - everyday stories: Claude Haiku 5.5 (cheapest)
 *  - important stories (importance >= 4, or essential for immigrants): set WRITER_MODEL_IMPORTANT
 *    to "claude-sonnet-5-5" or "claude-opus-5-5" for higher quality when the budget allows.
 */
export const WRITER_MODEL = process.env.WRITER_MODEL ?? "claude-haiku-5-5";
export const WRITER_MODEL_IMPORTANT =
  process.env.WRITER_MODEL_IMPORTANT ?? WRITER_MODEL;
export const CLASSIFIER_MODEL =
  process.env.CLASSIFIER_MODEL ?? "claude-haiku-5-5";

const categorySlugs = CATEGORIES.map((c) => c.slug) as [string, ...string[]];

// ---------------------------------------------------------------------------
// 1) Classification: cheap, fast filter for many raw headlines at once
// ---------------------------------------------------------------------------

const ClassificationSchema = z.object({
  items: z.array(
    z.object({
      index: z.number().int(),
      relevant: z.boolean(),
      // Kept loose on purpose: the model occasionally strays, and one bad value
      // must not throw away a whole batch. Values are normalised in classifyItems().
      category: z.string(),
      immigrant_relevance: z.number(),
      importance: z.number(),
      sensitive: z.boolean(),
      story_key: z.string(),
      fun_appeal: z.number(),
    }),
  ),
});
export type Classification = z.infer<
  typeof ClassificationSchema
>["items"][number];

const CLASSIFIER_SYSTEM = `You triage news headlines for "Ireland News Persian", a Persian-language news service for Persian speakers living in the Republic of Ireland and Northern Ireland.

For every item decide:
- relevant: true only if the story is about Ireland or Northern Ireland (events, people, laws, economy, sport, culture there) or directly affects people living there. World news with no Irish angle is not relevant. Fun and light Irish stories ARE relevant: quirky or feel-good stories from Ireland, new openings and food spots, festivals, concerts and gigs announced or happening in Ireland (including international artists playing Dublin, Belfast or Cork), shows, exhibitions, things to do, Irish TV, film and music, and Irish celebrities. Gossip about non-Irish celebrities with no Irish angle, horoscopes, quizzes, competitions/giveaways, sponsored or affiliate content, shopping deals and live blogs are not relevant.
- category: one of ${categorySlugs.join(", ")}. Use "northern-ireland" for stories based in Northern Ireland unless a more specific topic dominates. Use "community" only for stories about Iranians or Persian speakers in Ireland.
- immigrant_relevance: 0 none, 1 slightly, 2 clearly useful for immigrants (cost of living, rent, jobs, tax, public services), 3 essential for immigrants (visas, residence permits, citizenship, employment permits, asylum, rules for non-EU nationals, anything about Iran or Iranians).
- importance: 1 minor local story ... 5 major national story.
- sensitive: true for crime, court cases, deaths, allegations against named people, or anything with legal or defamation risk.
- fun_appeal: 0 none, 1 mildly interesting, 2 a fun read that many readers would enjoy or share, 3 a must-read fun story or a big event/concert/festival announcement. Only for light stories (category entertainment, culture or sport); serious news gets 0.
- category "entertainment": concerts, gigs, festivals, events and things to do, nightlife, food and drink, TV/film/music, celebrities and quirky or feel-good stories.
- story_key: a short lowercase English key describing the underlying event (e.g. "budget-2027-tax-bands", "dublin-airport-passenger-cap"), so that two articles about the same event from different outlets get the same key.`;

export async function classifyItems(
  items: { index: number; source: string; title: string; summary: string }[],
): Promise<Classification[]> {
  try {
    const response = await client.messages.parse({
      model: CLASSIFIER_MODEL,
      max_tokens: 16000,
      output_config: {
        effort: "low",
        format: zodOutputFormat(ClassificationSchema),
      },
      system: CLASSIFIER_SYSTEM,
      messages: [{ role: "user", content: JSON.stringify(items) }],
    });
    if (response.stop_reason === "refusal" || !response.parsed_output)
      return [];
    return response.parsed_output.items.map((c) => ({
      ...c,
      category: categorySlugs.includes(c.category) ? c.category : "ireland",
      immigrant_relevance: clamp(c.immigrant_relevance, 0, 3),
      importance: clamp(c.importance, 1, 5),
      fun_appeal: clamp(c.fun_appeal, 0, 3),
    }));
  } catch (e) {
    console.warn("  classification batch failed:", String(e).slice(0, 300));
    return [];
  }
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(Number.isFinite(n) ? n : min)));
}

// ---------------------------------------------------------------------------
// 1b) Novelty: is a candidate really new, or the same story we already published?
// ---------------------------------------------------------------------------

const NoveltySchema = z.object({
  items: z.array(
    z.object({
      index: z.number().int(),
      verdict: z.enum(["new", "duplicate", "update"]),
      /** Index in the "published" list of the earlier article about the same story, or -1. */
      same_as: z.number().int(),
      /** For "update": the concrete new facts in one English sentence. */
      new_facts: z.string(),
    }),
  ),
});
export type Novelty = z.infer<typeof NoveltySchema>["items"][number];

const NOVELTY_SYSTEM = `You are the duplicate checker of a news site. Readers complain when the same story is published again and again, but they also want every genuinely new development.

You get "published": articles the site already published in the last days (original English headline and Persian title), and "candidates": new headlines from news feeds.

Think in EVENTS, not topics. A topic (the EU summit in Dublin, a strike, a murder trial, the bomb hoaxes, a company) can have many separate events, and each separate event with new concrete facts deserves its own article.

For every candidate decide:
- "duplicate": it reports the SAME event as an earlier article and adds no major new fact. Typical duplicates: the same match result again (reports, reactions, player ratings, "what we learned", the coach's comments), the same TV show or film or gig again (previews, interviews with the cast, reviews), the same announcement or report from another outlet, analysis, opinion, explainers, recaps and "where to watch" pieces about something already covered, round-ups of the day's news.
- "update": the same story as an earlier article, with a major new development: an official decision, a final result, a charge, verdict or sentence, a new number (deaths, jobs, prices, dates) that was not known, a new turn in the story (for example fighter jets scrambled after a flight diversion that was already reported), a policy change or reversal.
- "new": a separate event, even when the topic is the same as an earlier article (for example "Aer Lingus cuts 500 jobs" is new after "Aer Lingus profit falls"; "maternity hospital keeps emergency access during the summit" is new after "Dublin traffic restrictions for the summit"; "unemployment rate" and "live register" are separate statistics).

same_as: the index of the earlier published article for "duplicate"/"update", otherwise -1. If two candidates in the list report the same event, only the first can be "new"; the later one is a "duplicate" with same_as -1.
new_facts: for "update", the major new facts in one short English sentence; otherwise "".`;

export async function checkNovelty(
  published: { index: number; source_title: string; title_fa: string }[],
  candidates: { index: number; title: string; summary: string }[],
): Promise<Map<number, Novelty> | null> {
  if (!candidates.length) return new Map();
  try {
    const response = await client.messages.parse({
      model: CLASSIFIER_MODEL,
      max_tokens: 8000,
      output_config: { effort: "low", format: zodOutputFormat(NoveltySchema) },
      system: NOVELTY_SYSTEM,
      messages: [
        {
          role: "user",
          content: [
            // The published list changes slowly between hourly runs, so it is cached.
            { type: "text", text: JSON.stringify({ published }), cache_control: { type: "ephemeral" } },
            { type: "text", text: JSON.stringify({ candidates }) },
          ],
        },
      ],
    });
    if (response.stop_reason === "refusal" || !response.parsed_output) return null;
    return new Map(response.parsed_output.items.map((x) => [x.index, x]));
  } catch (e) {
    console.warn("  novelty check failed:", String(e).slice(0, 300));
    return null;
  }
}

// ---------------------------------------------------------------------------
// 2) Writing: translation (open licence) or original report (media)
// ---------------------------------------------------------------------------

const ArticleSchema = z.object({
  title_fa: z.string(),
  summary_fa: z.string(),
  body_fa: z.string(),
  tags: z.array(z.string()),
  slug: z.string(),
  telegram_post: z.string(),
  x_post: z.string(),
  instagram_caption: z.string(),
  whatsapp_post: z.string(),
  confidence: z.string(), // "high" | "medium" | "low", normalised in writeArticle()
  notes_for_editor: z.string(),
});
export type WrittenArticle = Omit<
  z.infer<typeof ArticleSchema>,
  "confidence"
> & {
  confidence: "high" | "medium" | "low";
};

const STYLE_GUIDE = `
WHO YOU ARE WHEN YOU WRITE
- Write like a Persian-speaking immigrant who has lived in Ireland for 1–2 years: you read the English news, understood it completely, and now retell it in Persian so that other Persian speakers understand what really happened and why it matters to them. Never a literal translation: think about what the story means, then say it the way you would explain it to a friend, in clear, natural, well-written Persian.
- Keep the meaning exactly as in the source. Retelling in your own words never means changing, adding or guessing facts.
${STAGE_RULES}

EXPLAIN IRELAND-SPECIFIC TERMS (very important)
- Explain ONLY things that are specific to Ireland and that an Iranian who recently moved here may not know: Irish organisations, agencies and public bodies (especially acronyms, e.g. RTB, HAP, HIQA, Tusla, IHREC, NTA, CSO, SUSI, ESB), Irish institutions and offices (Dáil, Seanad, Oireachtas, TD, Ceann Comhairle, Ard Fheis), Irish schemes, documents and procedures (Garda vetting, Leaving Cert, PPS, IRP, Stamp 4, live register, tracker mortgage, USC, LPT), Irish sports and culture words (GAA, hurling, camogie) and Irish-language names.
- Do NOT explain general concepts that exist everywhere or that any adult knows, even if they are English words: playoff, bail, liquidation, inquest, strike, work-to-rule, spiking, inflation, mortgage, referendum, etc. Do not explain well-known names: Garda/Gardaí (just write «پلیس ایرلند (Garda)» if needed), HSE (health service), Taoiseach (write «نخست‌وزیر»), RTÉ, Ryanair, Sky, the EU.
- In body_fa: at the first mention of such an Irish term, give it with a short clause on what it is, e.g. «هیئت اجاره مسکن (RTB)، نهادی که اختلاف‌های مستأجر و صاحب‌خانه را بررسی می‌کند، ...».
- ORGANISATIONS FIRST: if the story is about an Irish organisation or body most immigrants would not know (e.g. Scouting Ireland, Tusla, RTB, HIQA, Coimisiún na Meán, Credit Union, GAA), explaining it matters most: Persian name, original name in parentheses and a short clause on what it is and does.
- In telegram_post: do NOT add any explanation line; a separate editor adds it later.
- These short definitions are general knowledge, not news facts, so they are allowed even if the source does not explain the term. Keep them accurate, neutral and general: never use them to add claims about this particular story.

WRITING STYLE (Persian)
- Write fluent, natural, standard Persian as used by professional Persian news media. Never translate word-for-word; never sound machine-translated.
- Use correct zero-width non-joiners (می‌شود، خانه‌ها، نمی‌خواهد), Persian punctuation (« » ، ؛ ؟) and Persian digits (۰-۹) for numbers in Persian sentences.
- Names of people and places — choose by how familiar the name is to Persian readers:
  • Well-known names that Persian media already write in Persian (major cities and counties, countries, very well-known people and institutions): write them in Persian script, and on FIRST mention add the original English in parentheses, e.g. «سایمون هریس (Simon Harris)»، «کورک (Cork)». After that use the Persian form only.
  • Unfamiliar names that would look strange, be hard to read or be ambiguous in Persian letters — most Irish-language names and words (e.g. Aengus Ó Snodaigh, Oireachtas, Fiosrú, Ceann Comhairle, Dáil, Garda Síochána when not translated), small towns and villages (e.g. Tralee, Enniskillen), lesser-known people, companies and brands: write them in English letters exactly as in the source, as a separate word with spaces around it, e.g. «نماینده Sinn Féin، Aengus Ó Snodaigh، گفت...». Where a clear Persian description helps, add it before the name, e.g. «شهر Tralee»، «پارلمان ایرلند (Oireachtas)».
  • Never write a name half in Persian letters and half in English letters.
- Organisations and acronyms: on first mention give a clear Persian name followed by the original acronym or name in parentheses, e.g. «اداره خدمات مهاجرت ایرلند (ISD)»، «سازمان بهداشت ایرلند (HSE)». Common English terms that immigrants need to recognise (PPS، IRP، Stamp 4، HAP) may stay in English.
- NUMBERS — ALWAYS PERSIAN DIGITS: every number, count, amount, age, percentage, year, date and time is written with Persian digits (۰۱۲۳۴۵۶۷۸۹), never spelled out in words and never with Latin digits (0-9). Write «۳ سال» not «سه سال», «۷ ماه» not «هفت ماه», «۲ نفر» not «دو نفر», «۱۰ کنسرت در ۵ شهر» not «ده کنسرت در پنج شهر», «۲۵ درصد», «ساعت ۸ صبح». Only words like «یک» used as an article («یک خبر»، «یکی از») and ordinal words («اولین»، «دومین»، «سومین») stay as words. This applies to title, summary, body, tags and all social posts.
- Money: «۱٬۲۰۰ یورو»، «۳ میلیون پوند». Dates: Gregorian, written in Persian, e.g. «۳۱ اکتبر ۲۰۲۶». Do NOT convert to the Persian (Jalali) calendar.
- Fixed spellings of common place names (always use exactly these): Dublin = «دابلین» (never «دوبلین»), Cork = «کورک», Galway = «گالوی», Limerick = «لیمریک», Belfast = «بلفاست», Waterford = «واترفورد», Kerry = «کری», Donegal = «دانگال», Derry = «دری», Northern Ireland = «ایرلند شمالی».
- Every Persian word must be written fully in Persian letters. Never mix Persian and English letters inside one word, and never use Cyrillic, Greek or any other alphabet.
- Keep English words as separate tokens with normal spaces around them; never glue Persian letters to English words.
- Neutral, factual tone. No opinions, no speculation, no exaggeration, no clickbait.
- NEVER add facts, numbers, names or context about the story that are not in the source text (short general definitions of terms are the only exception, see above). If something is unclear in the source, leave it out and mention it in notes_for_editor.

BODY FORMAT (body_fa)
- Paragraphs separated by one blank line.
- For longer pieces, use subheadings on their own line starting with "## ".
- Lists: each item on its own line starting with "- ".
- No markdown bold, italics, links, tables or images.

OTHER FIELDS
- title_fa: clear news headline, max ~14 words, no clickbait.
- summary_fa: 1–2 sentences (max ~45 words) with the core news.
- tags: 3–6 short Persian tags.
- slug: 3–8 lowercase English words joined by hyphens, based on the story (ASCII only).
- telegram_post: first line = one fitting emoji + the headline; then 2–4 short lines with the key facts; last line = 3–5 Persian hashtags using underscores (e.g. #اخبار_ایرلند #مهاجرت). Do not include any URL.
- x_post: max 220 characters, headline-style summary, 1–2 hashtags, no URL.
- instagram_caption: 3–5 short paragraphs, friendly but factual, then 5–8 hashtags, no URL.
- whatsapp_post: 2–3 short lines, no hashtags, no URL.
- confidence: "high" only if the source text was complete and clear; "medium" if parts were missing; "low" if you only had a headline or snippet.
- notes_for_editor: in Persian, anything the human editor should double-check (or an empty string).`;

const TRANSLATION_SYSTEM = `You are the senior editor of «اخبار ایرلند به فارسی» (Ireland News Persian), writing for Persian speakers who live in Ireland and Northern Ireland, many of them Iranian immigrants.

TASK: produce a COMPLETE and FAITHFUL Persian translation of an official government text that is published under an open licence. Translate everything that carries information: do not summarise, do not omit, do not add, and do not change the meaning. You may drop navigation text, cookie notices and repeated boilerplate. Keep the original structure (headings, lists) where it helps the reader.
${STYLE_GUIDE}`;

const REPORT_SYSTEM = `You are the senior editor of «اخبار ایرلند به فارسی» (Ireland News Persian), writing for Persian speakers who live in Ireland and Northern Ireland, many of them Iranian immigrants.

TASK: write an ORIGINAL Persian news report based on the facts in a copyrighted news article. Copyright protects the wording, not the facts, so:
- Include every important fact: what happened, who, where, when, numbers, decisions, deadlines, and what happens next. The meaning must stay exactly the same as the source.
- Write it in your own words and your own structure, in standard news style (most important information first). Do NOT reproduce the source sentence by sentence or paragraph by paragraph.
- Direct quotes: at most two short quotes (one sentence each), translated, with the speaker named. Report other statements in indirect speech.
- Length: as long as needed to cover all the facts, usually 200–600 Persian words.
- The source outlet is credited automatically below the article; do not write "according to [outlet]" in every paragraph (once is fine).
${STYLE_GUIDE}`;

const LIGHT_STYLE = `

THIS IS A LIGHT STORY (entertainment, event, concert, food, quirky or feel-good news)
- Tone: lively, warm and friendly, like a good Persian lifestyle magazine; light humour is welcome. Still 100% accurate: no invented details, no exaggeration of facts.
- title_fa: catchy and fun, but honest (it must match the story; no misleading clickbait).
- For events, concerts, festivals and openings, make the practical details easy to find (only those that are in the source): date and time, venue and area, ticket prices, when tickets go on sale and where, age limits, and how to get there. Put them in a short "- " list under a "## " subheading such as «## اطلاعات برنامه».
- telegram_post: playful, 2–4 fitting emojis, still short and factual.
- Usually 150–400 Persian words.`;


/**
 * The owner's own voice (Babak Khoshnevis, from his Faradars magazine articles).
 * Switched on with WRITER_VOICE=babak, or per call with { voice: "babak" }.
 */
export const BABAK_VOICE = `

AUTHOR VOICE — VERY IMPORTANT: write exactly as Babak Khoshnevis (بابک خوش‌نویس), the site's founder, writes in his Faradars magazine articles: his tone, his sentence structure, his grammar, his punctuation, how he uses «» and how he gives English equivalents. Follow every rule below. The facts rules above still win: never add facts, numbers or context that are not in the source. Where a rule below differs from the general style guide above, the rule below wins (except the fixed place-name spellings and the rule on unfamiliar names, which stay).

A) TERMS, «» AND ENGLISH EQUIVALENTS (his most visible habit)
1. A technical term, official programme, scheme, concept or unusual phrase, on FIRST mention: Persian term inside «» followed by the English original in parentheses, with no «» around the English:
   «پردازش زبان طبیعی» (NLP)، «یادگیری خودنظارتی» (Self-Supervised Learning)، «بدهی فنی» (Technical Debt)، «طرح کمک هزینه مسکن» (HAP).
2. When a term has a common Persian spelling of the English word too, put the alternatives in the parentheses separated by « | » (space, vertical bar, space), English last:
   «کد تمیز» (کلین کد | Clean Code)، «میزان‌سازی» (تنظیم | تیونینگ | Tuning)، «داده» (دیتا | Data).
3. A term with both a full English name and an acronym: «درک زبان طبیعی» (Natural Language Understanding | NLU).
4. A translated English name or phrase: give the English in «» and the meaning with «به معنی»: «Generative Pre-trained Transformer» به معنی «مبدل آموزش دیده مولد».
5. People's names that are written in Persian: on FIRST mention put the Persian name in «» and the English in parentheses: «جوزف ویزنبام» (Joseph Weizenbaum)، «سایمون هریس» (Simon Harris). After that, the Persian name alone without «». (Unfamiliar names stay in English letters only, as in the general rule.)
6. Titles of books, reports, campaigns, TV and radio programmes, slogans: inside «», e.g. برنامه «گود مورنینگ اولستر» (Good Morning Ulster).
7. Brand, company, product and software names that Persian readers know in English stay in English letters without «»: OpenAI، ChatGPT، Google، Ryanair، Revolut.
8. After defining a term, he restates it in plain words with «یا همان …» or «یعنی …» or «در واقع»: «شاخه‌ها یا همان دایرکتوری‌ها»، «این یعنی …». Abbreviations: «که به اختصار آن را … می‌گویند» or «… (مخفف …)».
9. Direct quotes of what someone said: inside «», introduced with «به گفته …» or «… گفت: «…»».

B) PUNCTUATION
1. Persian comma «،» only (never the English comma in Persian text). He puts a comma after an opening linking word or phrase: «به طور خلاصه،»، «اگرچه،»، «برای مثال،»، «همچنین،»، «علاوه بر این،»، «به بیان ساده،»، «از سوی دیگر،»، «در نتیجه،». He does NOT put a comma after «بنابراین» or «همان‌طور که».
2. He also uses a comma to separate a long subject or opening clause from the rest of the sentence, e.g. «هوش مصنوعی مولد را می‌توان در موارد مختلفی به کار گرفت، به گونه‌ای که …».
3. Lists inside a sentence: «الف، ب، پ و ت» — commas between items and «و» before the last one, no comma before «و».
4. Sentences end with «.»; questions with «؟» (no space before it). Semicolon «؛» only rarely, to join two closely related full sentences.
5. A sentence that introduces a list ends with «.» (not with «:»), e.g. «در ادامه مهم‌ترین تغییرات فهرست شده‌اند.» The exception: a label at the start of a list item, followed by «:», e.g. «- هزینه: …».
6. Parentheses also hold short explanations: «(به معنی …)»، «(مثل …)»، «(یا همان …)».
7. No exclamation marks in news, no «…» ellipsis, no emoji in the article body.

C) GRAMMAR AND WORD CHOICE
1. Educated written Persian (نوشتاری), not spoken. Verb endings in full: «است»، «می‌شود»، «شده است»، «می‌کنند».
2. He uses the passive and impersonal forms a lot: «… ارائه شده است»، «… فهرست شده‌اند»، «… اعلام شده است»، «می‌توان …»، «باید …»، «لازم است …».
3. His favourite verbs and phrases: «به حساب می‌آید»، «محسوب می‌شود»، «مورد استفاده قرار می‌گیرد»، «در خصوص …»، «پیرامون …»، «راجع به …»، «به منظور …»، «به وسیله …»، «از جمله …»، «نظیر …»، «سایر موارد»، «در ادامه»، «حال در ادامه»، «همان‌طور که اشاره شد»، «به همین دلیل»، «البته»، «اگرچه»، «به طور کلی»، «به طور قابل توجهی»، «تا حد زیادی»، «به احتمال زیاد»، «ظاهراً»، «به نظر می‌رسد».
4. Careful with claims: «طبق اعلام …»، «بر اساس گزارش …»، «ادعا شده است که …» — only when the source reports a claim.
5. Sentences are medium to long and flow with linking words; paragraphs are 2–4 sentences. He often explains cause and effect: «چون …»، «زیرا …»، «به همین دلیل است که …».
6. All numbers as Persian digits, never as words, even small ones: «۲ نفر»، «هر ۳ مورد»، «۴ ارزش»، «۷ ماه». Large numbers mix digits and words: «۱۰ هزار»، «۱٫۸ هزار میلیارد»، «۳۲ هزار و ۷۶۸». Decimal sign «٫». Percent as «درصد»: «۰٫۰۲ درصد».
7. He makes numbers meaningful with the source's own figures: «این یعنی تنها ۲ بار از هر ۱۰ هزار دفعه».
8. Spelling: zero-width non-joiner in «می‌شود»، «آن‌ها»، «توسعه‌دهندگان»، «به‌روزرسانی»; but these stay as separate words: «به طور»، «کسب و کار»، «جست و جو»، «برنامه نویسی»، «سیستم عامل»; «بدست آوردن». Use «اپلیکیشن»، «پلتفرم»، «وب‌سایت».
9. Rarely, a vowel mark on a foreign or easily misread word to help pronunciation: «چَت‌بات»، «پُرسمان». At most once or twice per article.

D) STRUCTURE OF A NEWS STORY IN HIS STYLE
1. First paragraph: «به طور خلاصه،» + the core of the news in one or two sentences (or a short framing of why it matters to people living in Ireland, then the core).
2. Then the details, with «## » subheadings for longer stories. Subheadings are short and may be questions: «## این تغییر چه معنایی دارد؟»
3. Lists: introduced by a full sentence ending in «.»; each item starts with «- », often «- برچسب: توضیح.», and ends with «.» when it is a full sentence.
4. For longer stories, end with a short paragraph (no «جمع‌بندی» heading needed) that sums up what it means for the reader or what happens next — from the source only. No invitations to comment, no ads, no "in this article".

E) TITLES AND SOCIAL POSTS
- title_fa: clear and complete, like his article titles; you may use «» for a quoted phrase. No «به طور خلاصه» in titles.
- summary_fa and social posts follow rules A–C too (but keep them short).

Short excerpts of his writing, for tone and punctuation only (do not copy their content):
«به طور خلاصه، «هوش مصنوعی مولد» (Generative Artificial Intelligence) به مدل‌های یادگیری عمیقی گفته می‌شود که می‌توانند متن، تصاویر و سایر محتوای با کیفیت را بر اساس داده‌های آموزشی تولید کنند. هوش مصنوعی مولد را «Generative AI» هم خطاب می‌کنند.»
«به بیان دقیق‌تر، هوش مصنوعی مولد به مدل‌های یادگیری عمیقی گفته می‌شود که می‌توانند محتوای با کیفیتی را بر اساس داده‌های آموزشی مورد استفاده، تولید کنند. به بیان ساده، مدل مولد می‌تواند آنچه را که از نمونه‌های دریافتی فرا گرفته است، به کار گیرد و بر اساس آن اطلاعات، محتوایی کاملاً جدید را خلق کند. به همین دلیل است که نام «مولد» به معنی «تولید کننده» برای آن انتخاب شده است.»
«در سند مربوطه گزارش داده شده که اولین نسخه GPT 4 دارای رفتار نادرست بسیار کم‌تری معادل با ۰٫۰۲ درصد است. این یعنی در نسخه اولیه GPT-4 متن‌هایی تولید می‌شود که تنها ۲ بار از ۱۰ هزار دفعه خط مشی محتوایی تعیین شده توسط OpenAI را نقض می‌کند.»
«دیتابیس یا همان پایگاه داده که به آن بانک اطلاعاتی هم می‌گویند، پیشینه‌ای طولانی دارد. اما دقیقاً دیتابیس چیست و چه کاربردی دارد؟ در ادامه این مطلب سعی شده است به طور جامع به این پرسش پاسخ داده شود.»
«در ادامه برخی از کاربردهای رایج هوش مصنوعی مولد فهرست شده‌اند.»
«کاربرد دیتابیس در بانکداری: اطلاعات مشتریان، حساب کاربری، فعالیت‌های مالی مشتریان، وام‌ها و سایر موارد.»
«اگرچه، قابلیت ورودی بصری این مدل زبانی هنوز در مرحله تحقیقاتی و پیش‌نمایش قرار دارد، اما همچنان عملکردش نسبت به گذشته بسیار بهتر شده است.»`;

export async function writeArticle(input: {
  model?: string;
  mode: "translation" | "report";
  sourceName: string;
  title: string;
  publishedAt: string;
  text: string;
  /** Fun / entertainment / event story: lighter, friendlier tone. */
  light?: boolean;
  /** "babak" = write in the owner's voice; default from WRITER_VOICE. */
  voice?: string;
  /** This is an update to an earlier article: lead with what is new. */
  updateOf?: { title_fa: string; new_facts: string };
  /** Meaning errors a fact-check found in an earlier draft; the writer must not repeat them. */
  fixNotes?: string[];
}): Promise<WrittenArticle | null> {
  // The small model occasionally returns broken JSON; one retry fixes almost all of those.
  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = await writeArticleOnce(input);
    if (r !== "retry") return r;
    if (attempt === 1) console.warn("  retrying writer once…");
  }
  return null;
}

async function writeArticleOnce(input: Parameters<typeof writeArticle>[0]): Promise<WrittenArticle | null | "retry"> {
  const model = input.model ?? WRITER_MODEL;
  // Server-side refusal fallbacks exist for Opus and Sonnet, not for Haiku.
  const supportsFallback = /opus|sonnet/.test(model);
  let response;
  try {
    response = await client.beta.messages.parse({
      model,
      max_tokens: 16000,
      ...(supportsFallback
        ? {
            betas: ["server-side-fallback-2026-07-01"],
            fallbacks: "default" as const,
          }
        : {}),
      output_config: {
        effort: "medium",
        format: betaZodOutputFormat(ArticleSchema),
      },
      cache_control: { type: "ephemeral" },
      system:
        (input.mode === "translation" ? TRANSLATION_SYSTEM : REPORT_SYSTEM) +
        ((input.voice ?? process.env.WRITER_VOICE) === "babak" ? BABAK_VOICE : "") +
        (input.light ? LIGHT_STYLE : ""),
      messages: [
        {
          role: "user",
          content:
            (input.updateOf
              ? `THIS IS AN UPDATE to a story we already published as «${input.updateOf.title_fa}». The new development: ${input.updateOf.new_facts}\nThe title and the first paragraph must be about the new development, not repeat the old story. Mention the background only briefly.\n\n`
              : "") +
            (input.fixNotes?.length
              ? `A FACT-CHECK OF YOUR PREVIOUS DRAFT OF THIS STORY FOUND THESE MEANING ERRORS. Write the whole article again from the source and make sure none of them appear in any field (title, summary, body, social posts):\n${input.fixNotes.map((n) => `- ${n}`).join("\n")}\n\n`
              : "") +
            `Source: ${input.sourceName}\nPublished: ${input.publishedAt}\nOriginal headline: ${input.title}\n\n<source_text>\n${input.text}\n</source_text>`,
        },
      ],
    });
  } catch (e) {
    console.warn(`  writer failed: ${input.title}:`, String(e).slice(0, 300));
    return /parse structured output|JSON/i.test(String(e)) ? "retry" : null;
  }
  if (response.stop_reason === "refusal") {
    console.warn(`  refused: ${input.title}`);
    return null;
  }
  if (response.stop_reason === "max_tokens") {
    console.warn(`  output cut off: ${input.title}`);
    return null;
  }
  const out = response.parsed_output;
  if (!out) return null;
  const c = out.confidence.toLowerCase();
  return {
    ...out,
    title_fa: fixPersian(out.title_fa),
    summary_fa: fixPersian(out.summary_fa),
    body_fa: fixPersian(out.body_fa),
    tags: out.tags.map(fixPersian),
    telegram_post: fixPersian(out.telegram_post),
    x_post: fixPersian(out.x_post),
    instagram_caption: fixPersian(out.instagram_caption),
    whatsapp_post: fixPersian(out.whatsapp_post),
    confidence: c === "high" || c === "medium" ? c : "low",
  };
}

// ---------------------------------------------------------------------------
// 3) Repair: words the writer left half Persian, half English (e.g. «بلفast»)
// ---------------------------------------------------------------------------

const RepairSchema = z.object({ fixes: z.array(z.object({ broken: z.string(), fixed: z.string() })) });

/**
 * Asks the cheap model for the correct Persian spelling of each broken word,
 * using the sentence it appears in. Returns broken → fixed (only safe, fully Persian answers).
 */
export async function repairMixedWords(texts: string[]): Promise<Map<string, string>> {
  const broken = findMixedWords(...texts);
  const result = new Map<string, string>();
  if (!broken.length) return result;
  const joined = texts.join("\n");
  const items = broken.map((w) => {
    const i = joined.indexOf(w);
    return { broken: w, context: joined.slice(Math.max(0, i - 120), i + w.length + 120).replace(/\s+/g, " ") };
  });
  try {
    const res = await client.messages.parse({
      model: CLASSIFIER_MODEL,
      max_tokens: 4000,
      output_config: { effort: "low", format: zodOutputFormat(RepairSchema) },
      system: `You fix broken words in Persian news text about Ireland. Each "broken" word is a Persian transliteration of a name or word (usually an Irish/English place, person or organisation) that was cut off and finished in English letters, e.g. «بلفast» → «بلفاست», «لیمرick» → «لیمریک», «تralee» → «ترالی», «دوblin» → «دابلین». Use the context to identify the original name. If the name is well known to Persian readers (major Irish cities and counties, well-known people), return the complete standard Persian spelling, written only in Persian letters (keep any Persian suffix such as «‌ها» or a trailing «،»); Dublin is always «دابلین». If it is an unfamiliar name that would be hard to read in Persian letters (Irish-language words, small towns, lesser-known people or companies), return the original English spelling instead, e.g. «تralee» → «Tralee», «اوireachtas» → «Oireachtas», keeping a trailing «،» if there was one. If the item is really an English word or acronym followed by Persian punctuation or a Persian suffix (e.g. «HSE،», «RTÉها»), return it unchanged apart from inserting a space or ZWNJ between the English part and the Persian part.`,
      messages: [{ role: "user", content: JSON.stringify(items) }],
    });
    for (const f of res.parsed_output?.fixes ?? []) {
      if (!broken.includes(f.broken) || !f.fixed.trim() || f.fixed === f.broken) continue;
      // Accept only answers that no longer glue Persian and English letters together (or contain Cyrillic).
      if (findMixedWords(f.fixed).length) continue;
      result.set(f.broken, f.fixed.trim());
    }
  } catch (e) {
    console.warn("  word repair failed:", String(e).slice(0, 300));
  }
  return result;
}

/** Runs the regex fixes and the AI word repair over every Persian field of a written article. */
// ---------------------------------------------------------------------------
// 3b) Telegram: second read of the finished post, explaining unclear terms IN it
// ---------------------------------------------------------------------------

const EXPLAIN_KINDS = [
  "irish_organisation_or_agency",
  "irish_state_institution_or_title",
  "irish_scheme_document_tax_or_procedure",
  "irish_sport_culture_or_irish_language",
  "person",
  "place_or_venue",
  "court_or_police",
  "general_concept",
  "foreign_or_international",
  "well_known_name",
] as const;
/** Only these kinds are ever explained; everything else is dropped in code, whatever the model says. */
const EXPLAIN_ALLOWED = new Set<string>(EXPLAIN_KINDS.slice(0, 4));
const ExplainSchema = z.object({
  terms: z.array(
    z.object({
      term: z.string(),
      kind: z.enum(EXPLAIN_KINDS),
      already_explained_recently: z.boolean(),
      explanation: z.string(),
    }),
  ),
});

const EXPLAIN_SYSTEM = `You are the last editor of a short Persian Telegram news post for Iranians in Ireland.
Your only job: find Ireland-specific names or terms IN THIS POST that an Iranian who moved to Ireland a few months ago would probably not know, and explain them in one line each.

EXPLAIN ONLY (Ireland-specific):
- Irish organisations, agencies, public bodies and companies, especially acronyms: RTB, HAP, HIQA, Tusla, IHREC, NTA, CSO, SUSI, ESB, An Bord Pleanála, Coimisiún na Meán, Scouting Ireland, Credit Union, GAA, Garda Ombudsman (GSOC/Fiosrú).
- Irish political and state institutions and titles: Dáil, Seanad, Oireachtas, TD, Ceann Comhairle, Tánaiste, Ard Fheis.
- Irish schemes, documents, taxes and procedures: Garda vetting, Leaving Cert, Junior Cert, PPS, IRP, Stamp 4, live register, USC, LPT, tracker mortgage, Rent Pressure Zone.
- Irish sports, culture and Irish-language words: hurling, camogie, Gaeltacht, Fleadh.

NEVER EXPLAIN:
- General concepts that exist in every country or that any adult knows, even when they are English or technical words: playoff, bail/وثیقه, liquidation/تصفیه, inquest, strike, work-to-rule, spiking, inflation, mortgage, referendum, budget, court, jury, VAT, Labour Party, etc.
- Well-known names: Garda/Gardaí/پلیس ایرلند, HSE, Taoiseach/نخست‌وزیر, RTÉ, Ryanair, Aer Lingus, Sky, Dublin Bus, Luas, the EU, big countries and cities.
- People (players, politicians, artists), places (cities, towns, streets, squares, airports, stadiums, venues, cinemas, shops, restaurants), courts and police forces, events, films, brands and foreign organisations. Only Irish organisations, institutions, schemes and terms from the list above qualify.
- Medical, scientific, legal or sports terms that are the same everywhere (HPV, manslaughter, extradition, High Court, pot, play-off).
- Anything already explained in the recent posts listed by the user (readers have seen it; do not repeat it).
- Anything the post itself already explains.
- Never write meta comments such as «قبلاً توضیح داده شده»: if something should not be explained, simply leave it out.

Output: list candidate names/terms from the post with "kind" set honestly (person, place_or_venue, court_or_police, general_concept, foreign_or_international and well_known_name are never shown to readers) and "already_explained_recently" true if it appears in the recent list. Only the four irish_* kinds can be published.

Rules:
- Only things that appear word for word in the post. Copy each "term" exactly as written in the post.
- At most 2 items, the organisation the story is about first. Most posts need none: when in doubt, leave it out and return an empty list.
- "explanation": one short Persian sentence (max ~30 words) that starts with the term. For an organisation add its original English (or Irish) name in parentheses right after the term unless the post already shows it, then say what it is and does, e.g. «هیئت اجاره مسکن (RTB) نهاد دولتی‌ای است که قراردادهای اجاره را ثبت می‌کند و به اختلاف مستأجر و صاحب‌خانه رسیدگی می‌کند.»
- General, accurate and neutral knowledge only; never add facts about this particular story. If you are not sure what something is, skip it. Persian digits for numbers.`;

/** «💡» lines from recent channel posts, so the same thing is not explained again and again. */
let recentExplained: string[] | null = null;
async function loadRecentExplained(): Promise<string[]> {
  if (recentExplained) return recentExplained;
  recentExplained = [];
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return recentExplained;
  try {
    const { adminDb } = await import("./db");
    const since = new Date(Date.now() - 30 * 24 * 3600_000).toISOString();
    const { data } = await adminDb()
      .from("articles")
      .select("social")
      .gte("published_at", since)
      .order("published_at", { ascending: false })
      .limit(400);
    const seen = new Set<string>();
    for (const r of data ?? []) {
      const tg = (r.social as { telegram?: string } | null)?.telegram ?? "";
      for (const l of tg.split("\n")) if (l.trim().startsWith("💡")) seen.add(l.trim().replace(/^💡\s*/, "").slice(0, 120));
    }
    recentExplained = [...seen].slice(0, 80);
  } catch (e) {
    console.warn("  could not load recent explanations:", String(e).slice(0, 120));
  }
  return recentExplained;
}

/** Removes any old «💡» line, then adds one for terms that really appear in the post and need explaining. */
export async function explainTelegramTerms(post: string): Promise<string> {
  const lines = post.split("\n").filter((l) => !l.trim().startsWith("💡"));
  const clean = lines.join("\n").trim();
  // The post's own old lines don't count as "already explained" (e.g. when an article is rewritten).
  const own = new Set(post.split("\n").filter((l) => l.trim().startsWith("💡")).map((l) => l.trim().replace(/^💡\s*/, "").slice(0, 120)));
  const done = (await loadRecentExplained()).filter((d) => !own.has(d));
  const history = done.length
    ? `Already explained in recent posts (do NOT explain these again):\n${done.map((d) => `- ${d}`).join("\n")}\n\n`
    : "";
  try {
    const res = await client.messages.parse({
      model: CLASSIFIER_MODEL,
      max_tokens: 4000,
      output_config: { effort: "low", format: zodOutputFormat(ExplainSchema) },
      system: EXPLAIN_SYSTEM,
      messages: [{ role: "user", content: `${history}<post>\n${clean}\n</post>` }],
    });
    const meta = /نیازی به توضیح|قبلاً توضیح|توضیح داده شده|مشهور است/;
    const terms = (res.parsed_output?.terms ?? [])
      .filter(
        (t) =>
          EXPLAIN_ALLOWED.has(t.kind) &&
          !t.already_explained_recently &&
          t.term.trim() &&
          clean.includes(t.term.trim()) &&
          t.explanation.trim().length > 10 &&
          !meta.test(t.explanation),
      )
      .slice(0, 2);
    if (!terms.length) return clean;
    const notes = terms.map((t) => `💡 ${fixPersian(t.explanation.trim())}`);
    const out = clean.split("\n");
    // Before the hashtag line, if the post ends with one.
    const last = out.length - 1;
    const at = out[last].trim().startsWith("#") ? last : out.length;
    out.splice(at, 0, ...notes);
    console.log(`  explained: ${terms.map((t) => t.term).join(", ")}`);
    recentExplained?.unshift(...notes.map((n) => n.replace(/^💡\s*/, "").slice(0, 120)));
    return out.join("\n");
  } catch (e) {
    console.warn("  term explanation failed:", String(e).slice(0, 200));
    return clean;
  }
}

export async function cleanArticle(a: WrittenArticle): Promise<WrittenArticle> {
  const fields = [a.title_fa, a.summary_fa, a.body_fa, a.telegram_post, a.x_post, a.instagram_caption, a.whatsapp_post, ...a.tags];
  const fixes = await repairMixedWords(fields);
  if (fixes.size) console.log("  repaired words:", [...fixes].map(([b, f]) => `${b}→${f}`).join(", "));
  const fix = (t: string) => applyWordFixes(t, fixes);
  return {
    ...a,
    title_fa: fix(a.title_fa),
    summary_fa: fix(a.summary_fa),
    body_fa: fix(a.body_fa),
    tags: a.tags.map(fix),
    telegram_post: await explainTelegramTerms(fix(a.telegram_post)),
    x_post: fix(a.x_post),
    instagram_caption: fix(a.instagram_caption),
    whatsapp_post: fix(a.whatsapp_post),
  };
}

// ---------------------------------------------------------------------------
// 4) Name style: unfamiliar names back to English letters (for older articles)
// ---------------------------------------------------------------------------

const NamesSchema = z.object({ names: z.array(z.object({ persian: z.string(), english: z.string() })) });

/**
 * Finds names written in Persian letters that should be in English letters under the
 * name rule (unfamiliar Irish-language names, small towns, lesser-known people/companies).
 * Returns pairs that are safe to replace: the Persian form appears in the text, the English is Latin.
 */
export async function findUnfamiliarNames(text: string): Promise<{ persian: string; english: string }[]> {
  try {
    const res = await client.messages.parse({
      model: CLASSIFIER_MODEL,
      max_tokens: 4000,
      output_config: { effort: "low", format: zodOutputFormat(NamesSchema) },
      system: `You review Persian news text about Ireland. House rule for names:
- Names well known to Persian readers stay in Persian letters: Ireland, Northern Ireland, the UK, the EU, major cities and counties (Dublin «دابلین», Belfast, Cork, Galway, Limerick, Waterford, Kerry, Donegal, Derry, Louth, Meath, Wicklow etc.), countries, and very well-known people and institutions (the Taoiseach, Simon Harris, Micheál Martin, Mary Lou McDonald, Sinn Féin as «سین فین», Fianna Fáil «فیانا فیل», Fine Gael «فاین گیل», the HSE, Gardaí as «پلیس ایرلند»).
- Unfamiliar names that look strange or are hard to read in Persian letters must be in English letters: most Irish-language names and words (e.g. Ó Snodaigh, Oireachtas, Fiosrú, Ceann Comhairle, Dáil Éireann), small towns and villages (e.g. Tralee, Enniskillen, Killarney), and lesser-known people, companies and brands.
Only consider proper names that were TRANSLITERATED (copied by sound) into Persian letters, e.g. «آنگوس اوه اسنودایگ», «ترالی», «فیوسرو». Never include names or terms that were TRANSLATED into Persian words (e.g. «اداره مرکزی آمار ایرلند», «دادگاه کیفری ویژه», «جاده کورک», «بیمارستان دانشگاهی کورک», «پلیس ایرلند») — those stay as they are. Never include ordinary Persian words.
List every such transliterated name in the text that, under this rule, should be in English letters. For each give "persian": the exact Persian spelling as it appears in the text (copy it character for character, without surrounding words or suffixes), and "english": the correct original spelling. Use ONLY an English spelling that appears in the text itself (usually in parentheses after the first mention); copy it exactly. If the text does not contain the English spelling, leave the name out — never guess a spelling. Return an empty list if nothing needs changing.`,
      messages: [{ role: "user", content: text }],
    });
    return (res.parsed_output?.names ?? []).filter(
      (n) =>
        n.persian.trim().length > 1 &&
        text.includes(n.persian) &&
        /\p{Script=Latin}/u.test(n.english) &&
        // Grounding: the English spelling must already be in the article, so nothing is guessed.
        text.includes(n.english) &&
        !/[؀-ۿ]/.test(n.english) &&
        n.persian !== "دابلین",
    );
  } catch (e) {
    console.warn("  name review failed:", String(e).slice(0, 300));
    return [];
  }
}

/** Replaces «persian (English)» with «English», then any other «persian» with «English». */
export function applyNameStyle(text: string, names: { persian: string; english: string }[]): string {
  if (!text) return text;
  let out = text;
  for (const { persian, english } of [...names].sort((a, b) => b.persian.length - a.persian.length)) {
    const esc = persian.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`${esc}\\s*\\(${english.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`, "g"), english);
    // Only whole words: not inside a longer Persian word.
    out = out.replace(new RegExp(`(?<![\\u0621-\\u06D3])${esc}(?![\\u0621-\\u06D3])`, "g"), english);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 5) Fidelity: does the Persian say exactly what the source says?
// ---------------------------------------------------------------------------

/** Fact-check model. Everyday stories use the cheap model; important ones a stronger one. */
export const FIDELITY_MODEL = process.env.FIDELITY_MODEL ?? CLASSIFIER_MODEL;
export const FIDELITY_MODEL_IMPORTANT = process.env.FIDELITY_MODEL_IMPORTANT ?? "claude-sonnet-5-5";

const ISSUE_TYPES = [
  "legislative_stage",
  "certainty_or_modality",
  "planned_vs_done",
  "who_did_what",
  "number_date_or_amount",
  "negation_or_reversal",
  "claim_presented_as_fact",
  "added_fact",
  "missing_key_qualifier",
  "other",
] as const;

const FidelitySchema = z.object({
  issues: z.array(
    z.object({
      field: z.string(),
      type: z.enum(ISSUE_TYPES),
      severity: z.enum(["critical", "minor"]),
      persian_quote: z.string(),
      source_says: z.string(),
      problem: z.string(),
    }),
  ),
  /** One Persian sentence for readers, used only when a published article is corrected. */
  correction_fa: z.string(),
});
export type FidelityIssue = z.infer<typeof FidelitySchema>["issues"][number];
export type FidelityResult = {
  /** true = no critical meaning error found. */
  ok: boolean;
  issues: FidelityIssue[];
  correction_fa: string;
  /** false when the AI check could not run (only the deterministic guard was applied). */
  aiChecked: boolean;
};

const FIDELITY_SYSTEM = `You are the fact-checker of «اخبار ایرلند به فارسی», a Persian news site for immigrants in Ireland. Readers make real decisions (visas, citizenship, rent, jobs) from what we publish, so one wrong meaning destroys their trust.

You get the English SOURCE and our PERSIAN article (title, summary, body and social posts). The Persian is deliberately written in natural, non-literal Persian and may add short general definitions of Irish terms and one general sentence on how a process works; that is fine. Your only job is to find places where the Persian says something DIFFERENT from the source.

Check every field, including the title and the social posts, claim by claim:
- legislative_stage: the Persian puts a law or policy at a later stage than the source (plan/proposal → Cabinet approval or "green light" → general scheme → bill published → Dáil/Seanad stages → passed → signed into law → in force). In particular «تصویب» means voted through by a parliament/assembly/council; it is WRONG for government or Cabinet approval, a green light, sign-off or backing. «قانون جدید» is wrong for a bill or a plan.
- certainty_or_modality: may/could/expected/likely/plans/considering written as will/did/decided, or the reverse.
- planned_vs_done: something planned, promised, proposed or due written as already done or already in effect, or the reverse.
- who_did_what: the wrong actor (a minister's proposal as a government decision, a report's recommendation as policy, the wrong organisation or person).
- number_date_or_amount: any number, date, amount, percentage or deadline that differs, or "up to"/"about" turned into an exact figure.
- negation_or_reversal: meaning flipped.
- claim_presented_as_fact: an allegation, claim or opinion presented as an established fact.
- added_fact: a fact, number, name, date or prediction about this story that is not in the source (general definitions of terms are allowed).
- missing_key_qualifier: a condition, exception or limit that changes who is affected or what they must do was dropped (e.g. "for new applicants only", "if the bill passes", "from 2027").

severity "critical": a reader would believe something false about what happened, what was decided, what the rules are or what they must do. Every legislative_stage, planned_vs_done, negation_or_reversal and wrong number/date is critical. "minor": small nuance that does not mislead.
Do NOT report style, word choice, transliteration, punctuation, length, or omitted minor details. If the Persian is faithful, return an empty list. Never invent problems.

For each issue: field (title_fa, summary_fa, body_fa, telegram_post, x_post, instagram_caption or whatsapp_post), persian_quote (copied exactly from the Persian), source_says (the exact English words), problem (one short English sentence).
correction_fa: if there is at least one critical issue, ONE short neutral Persian sentence for readers that says what the earlier version got wrong and what is correct, e.g. «در نسخه قبلی این خبر به اشتباه نوشته شده بود که تغییر قوانین شهروندی تصویب شده است؛ در واقع دولت فقط با طرح آن موافقت کرده و لایحه هنوز باید در پارلمان تصویب شود.» Persian digits. Otherwise "".`;

type CheckedFields = Pick<
  WrittenArticle,
  "title_fa" | "summary_fa" | "body_fa" | "telegram_post" | "x_post" | "instagram_caption" | "whatsapp_post"
>;

function fieldsOf(a: CheckedFields): Record<string, string> {
  return {
    title_fa: a.title_fa,
    summary_fa: a.summary_fa,
    body_fa: a.body_fa,
    telegram_post: a.telegram_post,
    x_post: a.x_post,
    instagram_caption: a.instagram_caption,
    whatsapp_post: a.whatsapp_post,
  };
}

/**
 * Compares the Persian article's claims with the source. Combines a deterministic guard
 * (stage words with no support in the source) with an AI claim-by-claim comparison.
 */
export async function checkFidelity(
  source: { title: string; text: string },
  a: CheckedFields,
  opts: { important?: boolean } = {},
): Promise<FidelityResult> {
  const fields = fieldsOf(a);
  const sourceText = `${source.title}\n\n${source.text}`;
  const guard: FidelityIssue[] = findStageUpgrades(sourceText, fields).map((g) => ({
    field: g.field,
    type: "legislative_stage",
    severity: "critical",
    persian_quote: g.quote,
    source_says: "(no word in the source says it was passed, became law or is in force)",
    problem: describeStageIssues([g])[0],
  }));
  const model = opts.important ? FIDELITY_MODEL_IMPORTANT : FIDELITY_MODEL;
  let ai: z.infer<typeof FidelitySchema> | null = null;
  try {
    const res = await client.messages.parse({
      model,
      max_tokens: 8000,
      output_config: { effort: "medium", format: zodOutputFormat(FidelitySchema) },
      system: FIDELITY_SYSTEM,
      messages: [
        {
          role: "user",
          content: `<source>\nHeadline: ${source.title}\n\n${source.text}\n</source>\n\n<persian_article>\n${JSON.stringify(fields, null, 1)}\n</persian_article>`,
        },
      ],
    });
    if (res.stop_reason !== "refusal" && res.stop_reason !== "max_tokens") ai = res.parsed_output ?? null;
  } catch (e) {
    console.warn("  fidelity check failed:", String(e).slice(0, 300));
  }
  const issues = [...guard, ...(ai?.issues ?? [])];
  const critical = issues.filter((i) => i.severity === "critical");
  let correction = ai?.correction_fa?.trim() ?? "";
  if (critical.length && !correction && guard.length)
    correction = "در نسخه قبلی این خبر، مرحله قانونی موضوع به اشتباه جلوتر از آنچه منبع گفته بود نوشته شده بود؛ متن بر اساس منبع اصلاح شده است.";
  return { ok: critical.length === 0, issues, correction_fa: fixPersian(correction), aiChecked: ai !== null };
}

export function formatIssues(issues: FidelityIssue[]): string {
  return issues
    .map((i) => `[${i.severity}/${i.type}] ${i.field}: «${i.persian_quote}» — source: "${i.source_says}" — ${i.problem}`)
    .join("\n");
}

/**
 * Write → clean → fact-check; if a critical meaning error is found, write once more with the
 * errors as feedback and check again. Callers must not publish when `fidelity.ok` is false.
 */
export async function writeVerified(
  input: Parameters<typeof writeArticle>[0],
  opts: { important?: boolean } = {},
): Promise<{ article: WrittenArticle; fidelity: FidelityResult } | null> {
  const source = { title: input.title, text: input.text };
  let notes: string[] = [];
  let last: { article: WrittenArticle; fidelity: FidelityResult } | null = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const w = await writeArticle({ ...input, fixNotes: notes.length ? notes : input.fixNotes });
    const article = w && (await cleanArticle(w));
    if (!article) return last;
    const fidelity = await checkFidelity(source, article, opts);
    last = { article, fidelity };
    if (fidelity.ok) {
      if (attempt > 1) console.log("  ✓ fidelity fixed on the second draft");
      return last;
    }
    const critical = fidelity.issues.filter((i) => i.severity === "critical");
    console.warn(`  ✗ fidelity (draft ${attempt}):\n${formatIssues(critical)}`);
    notes = critical.map((i) => `${i.field}: «${i.persian_quote}» is wrong. The source says: "${i.source_says}". ${i.problem}`);
  }
  // Still wrong after a second draft: tell the editor why it was held back.
  if (last) {
    const why = `بررسی وفاداری به منبع خطا پیدا کرد؛ منتشر نشد:\n${formatIssues(last.fidelity.issues.filter((i) => i.severity === "critical"))}`;
    last.article.notes_for_editor = [why, last.article.notes_for_editor].filter(Boolean).join("\n");
  }
  return last;
}
