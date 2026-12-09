/**
 * Meaning fidelity: the rules the writer must follow so a story's legal or decision stage
 * is never upgraded (e.g. "government gives green light" written as «تصویب شد»), plus a
 * cheap, deterministic guard that catches the worst cases without any AI call.
 *
 * No imports on purpose: used by the writer prompt, the AI fact-check and the tests.
 */

export const STAGE_RULES = `
NEVER CHANGE THE STAGE OR CERTAINTY OF A STORY (the most important accuracy rule — readers trust us only if this is right)
Natural, non-literal Persian is welcome, but the reader must come away with exactly the same facts as a reader of the source. Above all, never make something sound more final, more certain or further along than the source says.

How a law is made in Ireland, and the ONLY Persian wording allowed for each stage:
1. Plan, proposal, idea, consultation ("plans to", "intends to", "proposes", "will bring forward", "is considering", "public consultation"):
   «قصد دارد»، «پیشنهاد کرده است»، «طرحی را مطرح کرده است»، «در حال بررسی است».
2. Government / Cabinet approval to go ahead ("Cabinet approved the general scheme", "approved the drafting of a bill", "gave the green light", "signed off on", "secured Government approval", "Government agreed to", "backed plans"):
   «دولت (هیئت وزیران) با طرح کلی/تهیه پیش‌نویس لایحه ... موافقت کرد»، «دولت به ... چراغ سبز نشان داد»، «... موافقت دولت را گرفت». This is NOT a law and NOT passed.
3. General scheme or heads of bill published, pre-legislative scrutiny by an Oireachtas committee:
   «طرح کلی لایحه منتشر شد»، «بررسی اولیه در کمیته پارلمان».
4. Bill published / introduced / initiated in the Dáil or Seanad:
   «لایحه ... منتشر شد / به پارلمان ارائه شد».
5. Debates and intermediate votes ("second stage", "committee stage", "report stage"):
   «لایحه مرحله دوم/کمیته را در Dáil پشت سر گذاشت». Not yet passed.
6. Passed by parliament ("passed all stages", "passed by the Dáil and Seanad", "passed by the Assembly", "approved by MPs"):
   «لایحه در پارلمان (Dáil / Seanad / مجلس ایرلند شمالی) تصویب شد».
7. Signed into law ("signed into law by the President", "enacted", "Royal Assent", "became law"):
   «با امضای رئیس‌جمهور به قانون تبدیل شد»، «به تأیید پادشاه رسید و قانون شد».
8. In force ("commenced", "commencement order", "comes into force/effect on", "applies from"):
   «لازم‌الاجرا شد»، «از ... اجرا می‌شود».

Hard rules:
- Use exactly the stage the source states. If the source is unclear, use the EARLIER stage and say so in notes_for_editor.
- «تصویب» (in any form: تصویب شد، تصویب کرد، به تصویب رسید) ONLY when a parliament or elected assembly (Dáil, Seanad, Oireachtas, NI Assembly, Westminster, European Parliament) or a council votes it through and the source says so. NEVER for government or Cabinet approval, a "green light", sign-off, backing, agreement or "approved plans" — for those use «موافقت کرد»، «تأیید کرد» or «چراغ سبز نشان داد».
- «قانون جدید» only for an enacted law. Before that it is «لایحه» (bill), «طرح» (scheme/plan) or «پیشنهاد» (proposal).
- Changes that "will" or "would" happen once a bill becomes law stay conditional and in the future: «قرار است ...»، «در صورت تصویب نهایی ...». Never describe them as rules that apply today.
- You may add ONE short neutral sentence explaining what the stage means in general (e.g. «این طرح هنوز قانون نیست و باید در پارلمان تصویب شود.») when that is how the process works. Never add a date, a timeline or a prediction that is not in the source.

The same rule for every kind of news, not only laws:
- proposed ≠ decided; plan/target ≠ done; expected/forecast ≠ confirmed; considering ≠ agreed; recommendation ≠ requirement; draft ≠ final; alleged/charged ≠ proven/convicted; may/could/might ≠ will; some ≠ all; up to ≠ exactly.
- Keep every hedge and qualifier of the source with a Persian equivalent: «ممکن است»، «احتمالاً»، «انتظار می‌رود»، «قصد دارد»، «برنامه دارد»، «به گفته ...»، «ادعا شده است»، «تا سقف ...».
- Keep who did what: a minister's proposal is not a government decision; a report's recommendation is not government policy; a union's claim is not a fact.
- The headline, summary and every social post must carry the same stage and certainty as the body. Never strengthen them to make them catchier.

Example — source headline: "Government gives green light to citizenship law changes"
  ✗ «قوانین جدید شهروندی ایرلند تصویب شد»
  ✗ «تغییر قوانین شهروندی تصویب شد»
  ✓ «دولت ایرلند به تغییر قوانین شهروندی چراغ سبز نشان داد»
  ✓ «موافقت دولت ایرلند با طرح تغییر قوانین شهروندی»`;

export type StageIssue = {
  /** Persian wording that claims a later stage than the source supports. */
  quote: string;
  /** Which stage it claims. */
  claims: "passed" | "law" | "in_force";
  field: string;
};

/**
 * Each stage: the Persian words that claim it, and the English words in the source that
 * would justify it. If the Persian uses the words and the source has none of the evidence,
 * that is almost certainly an upgraded stage.
 */
const STAGES: { claims: StageIssue["claims"]; fa: RegExp; evidence: RegExp }[] = [
  {
    claims: "passed",
    // Only finished forms («تصویب شد», «به تصویب رسید», «تصویب‌شده»); «باید تصویب شود», «در صورت تصویب»
    // and «تصویب نشده» describe the future or a negation and are fine.
    fa: /(?:به\s)?تصویب[\u200c\s]?(?:شد|شده|کرد|کردند|کرده|رسید|رسیده|رساند|رساندند)(?![\u0600-\u06FF])/g,
    evidence:
      /\b(passed|passes|passing|vot(?:e|ed|es|ing)|enact(?:ed|ment|s)?|adopt(?:ed|s)|ratif(?:y|ied|ies)|royal assent|signed into law|into law|approved by (?:the )?(?:d[áa]il|seanad|oireachtas|assembly|parliament|house|mps|meps|tds|senators|councillors|council|members)|(?:d[áa]il|seanad|oireachtas|assembly|parliament|mps|meps|tds|senators|councillors|council) (?:has |have )?(?:approved|backed|endorsed))\b/i,
  },
  {
    claims: "law",
    fa: /(?:به\s)?قانون\s?تبدیل\s?(?:شد|شده|گردید)|قانون\s?شد(?:ه)?(?=[\s.،]|$)/g,
    evidence: /\b(signed into law|into law|became law|become law|enact(?:ed|ment)|royal assent|signed by the president|statute book)\b/i,
  },
  {
    claims: "in_force",
    fa: /لازم[‌\s]?الاجرا\s?(?:شد|شده|است|می[‌\s]?شود)|اجرایی\s?(?:شد|شده)|به\s?اجرا\s?(?:درآمد|درآمده|گذاشته\s?شد)/g,
    evidence:
      /\b(in(?:to)? force|in(?:to)? effect|take[sn]? effect|took effect|taking effect|commenc(?:e|ed|es|ement)|effective (?:from|on|immediately)|applies from|apply from|from today|now applies|now in place|came into operation|introduced on|rolled out)\b/i,
  },
];

/**
 * Deterministic guard: returns every Persian phrase that claims a legislative stage
 * (passed / became law / in force) which the source text gives no evidence for.
 */
export function findStageUpgrades(source: string, fields: Record<string, string>): StageIssue[] {
  const out: StageIssue[] = [];
  for (const s of STAGES) {
    if (s.evidence.test(source)) continue;
    for (const [field, text] of Object.entries(fields)) {
      for (const m of (text ?? "").matchAll(s.fa)) {
        const quote = m[0].trim();
        if (quote) out.push({ quote, claims: s.claims, field });
      }
    }
  }
  return out;
}

const CLAIM_LABEL: Record<StageIssue["claims"], string> = {
  passed: "says it was PASSED/VOTED THROUGH («تصویب»)",
  law: "says it BECAME LAW",
  in_force: "says it is IN FORCE / being applied",
};

/** English notes for the writer's second attempt, one per issue. */
export function describeStageIssues(issues: StageIssue[]): string[] {
  return issues.map(
    (i) => `In ${i.field}, «${i.quote}» ${CLAIM_LABEL[i.claims]}, but the source never says that. Use the stage the source actually states (see the stage rules).`,
  );
}
