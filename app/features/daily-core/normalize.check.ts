// npx tsx app/features/daily-core/normalize.check.ts
import assert from "node:assert/strict";
import { fetchDaysFor, keepInWindow, lastWeekInTimezone, missingThreadParents, normalizeSlackMessages, resolveDailyWindow, yesterdayInTimezone } from "./normalize";

assert.deepEqual(resolveDailyWindow("2026-08-17", "Asia/Tokyo"), {
  windowStartAt: "2026-08-16T15:00:00.000Z",
  windowEndAt: "2026-08-17T15:00:00.000Z",
});
assert.deepEqual(resolveDailyWindow("2026-10-09", "Asia/Seoul"), {
  windowStartAt: "2026-10-08T15:00:00.000Z",
  windowEndAt: "2026-10-09T15:00:00.000Z",
});
// DST day is 23 hours long.
assert.deepEqual(resolveDailyWindow("2026-03-08", "America/New_York"), {
  windowStartAt: "2026-03-08T05:00:00.000Z",
  windowEndAt: "2026-03-09T04:00:00.000Z",
});

assert.equal(fetchDaysFor("2026-10-09", "Asia/Seoul", Date.parse("2026-10-09T12:58:00Z")), 1);
assert.equal(fetchDaysFor("2026-10-09", "Asia/Seoul", Date.parse("2026-10-10T01:00:00Z")), 2);

// Tue 00:00 UTC = Tue 09:00 JST -> Mon; DST spring-forward boundary in New York.
assert.equal(yesterdayInTimezone("Asia/Tokyo", Date.parse("2026-12-15T00:00:00Z")), "2026-12-14");
assert.equal(yesterdayInTimezone("Asia/Tokyo", Date.parse("2026-12-14T14:59:59Z")), "2026-12-13");
assert.equal(yesterdayInTimezone("Asia/Tokyo", Date.parse("2026-12-14T15:00:00Z")), "2026-12-14");
assert.equal(yesterdayInTimezone("America/New_York", Date.parse("2026-03-09T14:00:00Z")), "2026-03-08");

// Sun 23:13 UTC = Mon 08:13 JST -> previous Mon..Sun; year boundary.
assert.deepEqual(lastWeekInTimezone("Asia/Tokyo", Date.parse("2026-12-20T23:13:00Z")), { from: "2026-12-14", to: "2026-12-20" });
assert.deepEqual(lastWeekInTimezone("UTC", Date.parse("2026-12-20T23:13:00Z")), { from: "2026-12-07", to: "2026-12-13" });
assert.deepEqual(lastWeekInTimezone("Asia/Tokyo", Date.parse("2026-12-17T07:00:00Z")), { from: "2026-12-07", to: "2026-12-13" });
assert.deepEqual(lastWeekInTimezone("Asia/Tokyo", Date.parse("2027-01-03T23:13:00Z")), { from: "2026-12-28", to: "2027-01-03" });

const ts = (iso: string) => String(Date.parse(iso) / 1000);
const items = normalizeSlackMessages("#dev", "C1", [
  { ts: ts("2026-10-09T15:00:00Z"), text: "end is excluded" },
  { ts: ts("2026-10-09T03:00:00Z"), text: "inside" },
  { ts: ts("2026-10-08T15:00:00Z"), text: "start is included" },
  { ts: ts("2026-10-08T14:59:59Z"), text: "before" },
]);
const kept = keepInWindow(items, "2026-10-08T15:00:00.000Z", "2026-10-09T15:00:00.000Z");
assert.deepEqual(kept.map((i) => i.content), ["start is included", "inside"]);

const thread = normalizeSlackMessages("#dev", "C1", [
  { ts: "100.0", thread_ts: "100.0", reply_count: 1, text: "root in data" },
  { ts: "101.0", thread_ts: "100.0", text: "reply to root in data" },
  { ts: "201.0", thread_ts: "50.0", text: "reply to old root" },
  { ts: "202.0", thread_ts: "50.0", text: "another reply to old root" },
  { ts: "300.0", text: "plain message" },
]);
assert.deepEqual(missingThreadParents(thread), ["50.0"]);
assert.equal(thread[0].url, "https://slack.com/archives/C1/p1000");
assert.equal(thread[1].url, "https://slack.com/archives/C1/p1010?thread_ts=100.0&cid=C1");

console.log("normalize.check ok");
