// Run: npx tsx flue/src/weekly-report.check.ts
import assert from "node:assert/strict";
import { renderWeeklyReport, weeklyBodyProblems, weeklyMailHtml, weeklyReportInsert, weeklyReportProblems } from "./weekly-report.ts";
import type { WeeklyInput } from "./weekly-input.ts";

const week: WeeklyInput = {
  target_id: "t",
  from: "2026-11-02",
  to: "2026-11-04",
  language: "ja",
  target_display_name: "Team",
  days: [
    {
      date: "2026-11-02",
      core: {
        daily_core_id: "d",
        generation_id: "g",
        generation_no: 1,
        quality_status: "ready",
        highlights: [
          { item_key: "a", title: "Alpha", summary: "did alpha", status: "completed", importance: 1, owners: ["Yuki Kato", "Yoko"] },
          { item_key: "b", title: null, summary: "no title", status: "blocked", importance: 0.8 },
        ],
        others: [],
        metrics: [],
      },
    },
    { date: "2026-11-03", core: { daily_core_id: "e", generation_id: "h", generation_no: 1, quality_status: "ready", highlights: [], others: [], metrics: [] } },
    { date: "2026-11-04", core: null },
  ],
  metrics: [{ key: "slack_message_count", value: 12 }],
  unsummed: [{ key: "active_member_count", by_day: [{ date: "2026-11-02", value: 3 }] }],
  extra_metric_keys: [],
};

const rendered = renderWeeklyReport(week);
assert.deepEqual(weeklyReportProblems(week, rendered.view), []);
assert.match(rendered.markdown, /Team Weekly Report/);
assert.match(rendered.markdown, /Slack メッセージ \| 12/);
assert.match(rendered.markdown, /完了 · Alpha/);
assert.match(rendered.markdown, /#### ブロック · b/);
assert.match(rendered.markdown, /注目の動きはありません/);
assert.match(rendered.markdown, /この日のコアはありません/);
assert.match(rendered.html, /Alpha/);
assert.equal(rendered.view.days[2]?.note !== null, true);
assert.equal(rendered.view.movements, null);

const grouped = renderWeeklyReport(week, [{ ids: ["2026-11-02#2"] }, { ids: ["2026-11-02#1"] }]);
assert.deepEqual(weeklyBodyProblems(week, [{ ids: ["2026-11-02#2"] }, { ids: ["2026-11-02#1"] }], grouped.view), []);
assert.deepEqual(
  grouped.view.movements?.map((item) => item.title),
  ["Alpha", "b"],
);
assert.deepEqual(grouped.view.movements?.[0]?.people, ["Yuki Kato", "Yoko"]);
assert.match(grouped.markdown, /Yuki Kato, Yoko/);
assert.match(grouped.html, /Yuki Kato · Yoko/);
assert.equal(grouped.view.showDays, false);
assert.doesNotMatch(grouped.markdown, /まだ開いていること/);
assert.doesNotMatch(grouped.markdown, /日付別の注目/);
assert.doesNotMatch(grouped.html, /<details>/);

const written = renderWeeklyReport(week, [{ ids: ["2026-11-02#1"] }, { ids: ["2026-11-02#2"] }], {
  opening: "今週のあらまし。",
  entries: [
    { id: "2026-11-02#1", text: "Alpha は終わった。" },
    { id: "2026-11-02#2", text: "b は止まっている。" },
  ],
  closing: "b が残っている。",
});
assert.match(written.markdown, /今週のあらまし/);
assert.match(written.markdown, /Alpha は終わった/);
assert.doesNotMatch(written.markdown, /完了 · Alpha/);
assert.match(written.markdown, /今週の結び/);
assert.match(written.markdown, /b が残っている/);
assert.match(written.html, /class="close"/);
assert.match(written.html, /closing\.png/);
assert.match(written.html, /今週の結び/);

const row = weeklyReportInsert({
  workspaceId: "ws",
  week,
  reportNo: 2,
  rendered: written,
  groups: [{ ids: ["2026-11-02#1"] }, { ids: ["2026-11-02#2"] }],
  prose: {
    opening: "今週のあらまし。",
    entries: [
      { id: "2026-11-02#1", text: "Alpha は終わった。" },
      { id: "2026-11-02#2", text: "b は止まっている。" },
    ],
    closing: "b が残っている。",
  },
  categories: [],
  promptVersions: ["weekly-merge-v1.0", "weekly-writer-v1.0"],
  models: ["openai/gpt-6-sol", "openai/gpt-6-sol"],
  usage: {},
  elapsedMs: 10,
  startedAt: "2026-11-28T00:00:00.000Z",
  finishedAt: "2026-11-28T00:00:01.000Z",
});
assert.equal(row.subject, "Team Weekly Report 2026-11-02 – 2026-11-04");
assert.equal(row.report_no, 2);
assert.equal(row.report_status, "succeeded");
assert.equal(row.prompt_version, "weekly-merge-v1.0+weekly-writer-v1.0");
assert.equal(row.model_provider, "openai");
assert.equal(row.model_name, "gpt-6-sol");
assert.equal(row.language, "ja");
assert.deepEqual(row.source_generations_json, [
  { date: "2026-11-02", daily_core_id: "d", generation_no: 1 },
  { date: "2026-11-03", daily_core_id: "e", generation_no: 1 },
]);
const mailed = weeklyMailHtml(written.html);
assert.equal(mailed.includes("<style>"), false);
assert.equal(mailed.includes("display:flex"), false);
assert.equal(mailed.includes("<main"), false);
assert.match(mailed, /class="sheet" style="[^"]*max-width:720px/);
assert.match(mailed, /<table role="presentation" class="metrics" style="[^"]*table-layout:fixed/);
assert.match(mailed, /<table role="presentation" class="days" style="[^"]*table-layout:fixed/);
assert.match(mailed, /<td class="day" style="[^"]*text-align:center[^>]*><span style=/);
assert.match(mailed, /class="close" style="[^"]*#3f4cb5/);
assert.match(mailed, /<body style="/);
assert.match(mailed, /#d5dbff/);

console.log("weekly-report.check ok");
