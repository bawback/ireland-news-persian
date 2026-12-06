/** Sport scopes we publish: only sport in Ireland, about Irish teams, or a historic Irish win. */
const IRISH_SPORT_SCOPES = new Set(["irish_event", "irish_team", "historic_irish_win"]);

/**
 * False for sport stories that are only about Irish athletes abroad or foreign events
 * (e.g. an Irish golfer at the Australian Open). Applies to anything the classifier marked
 * as sport, by category or by scope, so a mis-categorised sport story is caught too.
 */
export function isIrishSport(c: { category: string; sport_scope: string }): boolean {
  const isSport = c.category === "sport" || (c.sport_scope !== "not_sport" && c.sport_scope !== "");
  return !isSport || IRISH_SPORT_SCOPES.has(c.sport_scope);
}
