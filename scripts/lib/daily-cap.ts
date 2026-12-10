/**
 * Daily cap: at most DAILY_MAX stories a day (Dublin time), and only the most important ones.
 *
 * The pipeline runs every hour, but it cannot see the stories that will come later in the day.
 * So instead of publishing the best story of each hour, it publishes on a timetable:
 *  - Publishing "slots" open at fixed Dublin hours (by default 8, 10, 12, 14, 16, 18, 20).
 *    By a given hour, only as many stories as slots opened so far may have been published.
 *  - Good stories that did not get a slot stay in the pool (raw_items with status "candidate")
 *    and compete again at the next slot, so each slot goes to the best story waiting.
 *  - Breaking news (a major national story, or a big story that is essential for immigrants)
 *    does not wait for the next slot: it can use any of the day's remaining slots right away.
 * Nothing here can push the day over DAILY_MAX.
 */

export type DailyCapConfig = { dailyMax: number; slotHours: number[] };

/** Parses "8,10,12" into sorted hours, ignoring junk. */
export function parseSlotHours(s: string | undefined, fallback: number[]): number[] {
  const hours = (s ?? "")
    .split(/[\s,]+/)
    .map((x) => Number.parseInt(x, 10))
    .filter((h) => Number.isInteger(h) && h >= 0 && h <= 23);
  return (hours.length ? hours : fallback).slice().sort((a, b) => a - b);
}

/** The Dublin date, hour and the UTC instant of that day's Dublin midnight. */
export function dublinDay(now = new Date()): { date: string; hour: number; startIso: string } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Dublin",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(now)
      .map((x) => [x.type, x.value]),
  );
  const [y, m, d, h] = [Number(p.year), Number(p.month), Number(p.day), Number(p.hour)];
  // Dublin's offset from UTC right now (0 in winter, 1 hour in summer). Clocks change at
  // 01:00 UTC, never at midnight, so today's midnight has the same offset.
  const wallAsUtc = Date.UTC(y, m - 1, d, h, Number(p.minute), Number(p.second));
  const offset = wallAsUtc - Math.floor(now.getTime() / 1000) * 1000;
  const startIso = new Date(Date.UTC(y, m - 1, d) - offset).toISOString();
  return { date: `${p.year}-${p.month}-${p.day}`, hour: h, startIso };
}

/** How many stories may have been published by this hour. */
export function slotsOpen(hour: number, cfg: DailyCapConfig): number {
  const opened = cfg.slotHours.filter((h) => h <= hour).length;
  // Spread the daily total over the slots: with 7 a day and 7 slots, one per slot.
  return Math.min(cfg.dailyMax, Math.ceil((opened * cfg.dailyMax) / Math.max(1, cfg.slotHours.length)));
}

/** A story too important to wait for the next slot. */
export function isBreaking(c: { importance: number; immigrant_relevance: number; category: string }): boolean {
  if (c.category === "entertainment") return false;
  return c.importance >= 5 || (c.immigrant_relevance >= 3 && c.importance >= 4);
}

/**
 * How many more stories this run may publish.
 *  regular: for stories that wait their turn (the slots opened so far, minus what is out).
 *  breaking: for breaking news (whatever is left of the day).
 */
export function budget(publishedToday: number, hour: number, cfg: DailyCapConfig): { regular: number; breaking: number } {
  const breaking = Math.max(0, cfg.dailyMax - publishedToday);
  const regular = Math.min(breaking, Math.max(0, slotsOpen(hour, cfg) - publishedToday));
  return { regular, breaking };
}
