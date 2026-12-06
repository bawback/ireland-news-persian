import { test } from "node:test";
import assert from "node:assert/strict";
import { isIrishSport } from "../scripts/lib/sport";

test("drops Irish athletes competing abroad", () => {
  assert.equal(isIrishSport({ category: "sport", sport_scope: "irish_individual_abroad" }), false);
  assert.equal(isIrishSport({ category: "sport", sport_scope: "foreign" }), false);
});

test("keeps sport in Ireland, Irish teams and historic wins", () => {
  assert.equal(isIrishSport({ category: "sport", sport_scope: "irish_event" }), true);
  assert.equal(isIrishSport({ category: "sport", sport_scope: "irish_team" }), true);
  assert.equal(isIrishSport({ category: "sport", sport_scope: "historic_irish_win" }), true);
});

test("drops sport stories with a missing or odd scope", () => {
  assert.equal(isIrishSport({ category: "sport", sport_scope: "not_sport" }), false);
  assert.equal(isIrishSport({ category: "sport", sport_scope: "" }), false);
});

test("catches sport stories filed under another category", () => {
  assert.equal(isIrishSport({ category: "ireland", sport_scope: "irish_individual_abroad" }), false);
});

test("leaves non-sport stories alone", () => {
  assert.equal(isIrishSport({ category: "economy", sport_scope: "not_sport" }), true);
  assert.equal(isIrishSport({ category: "economy", sport_scope: "" }), true);
});
