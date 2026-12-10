import { test } from "node:test";
import assert from "node:assert/strict";
import { budget, dublinDay, isBreaking, parseSlotHours, slotsOpen } from "../scripts/lib/daily-cap";

const cfg = { dailyMax: 7, slotHours: [8, 10, 12, 14, 16, 18, 20] };

test("opens one slot at each slot hour", () => {
  assert.equal(slotsOpen(6, cfg), 0);
  assert.equal(slotsOpen(8, cfg), 1);
  assert.equal(slotsOpen(13, cfg), 3);
  assert.equal(slotsOpen(23, cfg), 7);
});

test("never goes over the daily maximum", () => {
  assert.deepEqual(budget(7, 23, cfg), { regular: 0, breaking: 0 });
  assert.deepEqual(budget(9, 23, cfg), { regular: 0, breaking: 0 });
  assert.deepEqual(budget(2, 13, cfg), { regular: 1, breaking: 5 });
  // Breaking news early in the morning: no regular slot yet, but it may still go out.
  assert.deepEqual(budget(0, 6, cfg), { regular: 0, breaking: 7 });
  // Ahead of the timetable (after breaking news): regular stories wait.
  assert.deepEqual(budget(3, 10, cfg), { regular: 0, breaking: 4 });
});

test("spreads a smaller total over more slots", () => {
  const small = { dailyMax: 3, slotHours: [8, 10, 12, 14, 16, 18] };
  assert.equal(slotsOpen(8, small), 1);
  assert.equal(slotsOpen(12, small), 2);
  assert.equal(slotsOpen(20, small), 3);
});

test("breaking news: major national stories and big immigration stories", () => {
  assert.equal(isBreaking({ importance: 5, immigrant_relevance: 0, category: "politics" }), true);
  assert.equal(isBreaking({ importance: 4, immigrant_relevance: 3, category: "immigration" }), true);
  assert.equal(isBreaking({ importance: 4, immigrant_relevance: 2, category: "economy" }), false);
  assert.equal(isBreaking({ importance: 5, immigrant_relevance: 0, category: "entertainment" }), false);
});

test("Dublin day starts at Dublin midnight, winter and summer", () => {
  const w = dublinDay(new Date("2026-12-10T05:57:00Z"));
  assert.equal(w.date, "2026-12-10");
  assert.equal(w.hour, 5);
  assert.equal(w.startIso, "2026-12-10T00:00:00.000Z");
  const s = dublinDay(new Date("2026-07-01T23:30:00Z")); // 00:30 on 2 July in Dublin
  assert.equal(s.date, "2026-07-02");
  assert.equal(s.hour, 0);
  assert.equal(s.startIso, "2026-07-01T23:00:00.000Z");
});

test("reads slot hours from a setting", () => {
  assert.deepEqual(parseSlotHours("20, 9,x,12", []), [9, 12, 20]);
  assert.deepEqual(parseSlotHours("", [8]), [8]);
});
