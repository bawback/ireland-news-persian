import { test } from "node:test";
import assert from "node:assert/strict";
import { findStageUpgrades } from "../scripts/lib/fidelity";

const greenLight =
  "Government gives green light to citizenship law changes. The Cabinet has approved the general scheme of the Citizenship (Amendment) Bill, which will now be drafted. The Minister said the changes would increase the residency requirement.";

test("a Cabinet green light written as «تصویب» is caught", () => {
  const issues = findStageUpgrades(greenLight, {
    title_fa: "قوانین جدید شهروندی ایرلند تصویب شد",
    body_fa: "دولت ایرلند تغییرات قانون شهروندی را به تصویب رساند.",
  });
  assert.equal(issues.length, 2);
  assert.ok(issues.every((i) => i.claims === "passed"));
  assert.deepEqual(issues.map((i) => i.field), ["title_fa", "body_fa"]);
});

test("the correct wording for a green light passes", () => {
  const issues = findStageUpgrades(greenLight, {
    title_fa: "دولت ایرلند به تغییر قوانین شهروندی چراغ سبز نشان داد",
    body_fa: "هیئت وزیران با طرح کلی لایحه موافقت کرد. این طرح هنوز قانون نیست و باید در پارلمان تصویب شود.",
  });
  // «باید در پارلمان تصویب شود» is about the future: only finished forms of «تصویب» are flagged.
  assert.equal(issues.length, 0);
});

test("future, conditional and negative forms of «تصویب» are not flagged", () => {
  const issues = findStageUpgrades(greenLight, {
    body_fa: "در صورت تصویب، این تغییرات اعمال می‌شود. لایحه هنوز تصویب نشده است و قرار است به تصویب پارلمان برسد.",
  });
  assert.equal(issues.length, 0);
});

test("«تصویب‌شده» with a ZWNJ is caught", () => {
  assert.equal(findStageUpgrades(greenLight, { x_post: "قوانین تصویب‌شده شهروندی" }).length, 1);
});

test("«تصویب» is fine when the source says parliament passed it", () => {
  const src = "The Citizenship Bill was passed by the Dáil and Seanad last night.";
  assert.equal(findStageUpgrades(src, { title_fa: "لایحه شهروندی در پارلمان تصویب شد" }).length, 0);
});

test("«به قانون تبدیل شد» needs 'signed into law' in the source", () => {
  const src = "The Dáil passed the bill on Tuesday. It now goes to the Seanad.";
  const issues = findStageUpgrades(src, { body_fa: "این لایحه به قانون تبدیل شد." });
  assert.equal(issues.length, 1);
  assert.equal(issues[0].claims, "law");
  assert.equal(findStageUpgrades("The President signed the bill into law.", { body_fa: "این لایحه به قانون تبدیل شد." }).length, 0);
});

test("«لازم‌الاجرا شد» needs commencement in the source", () => {
  const src = "The Government approved plans to change the rules.";
  assert.equal(findStageUpgrades(src, { body_fa: "قانون جدید از امروز لازم‌الاجرا شد." })[0]?.claims, "in_force");
  assert.equal(findStageUpgrades("The new rules come into force on 1 January.", { body_fa: "قوانین جدید لازم‌الاجرا شده است." }).length, 0);
});
