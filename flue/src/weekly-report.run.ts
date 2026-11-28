// Merge, then writer, then topics, render, and insert one succeeded weekly_reports row. No mail.
// Run: npx tsx flue/src/weekly-report.run.ts <targetId> <from> <to> <out>
// Writes <out>.merge.json and <out>.writer.json as each step finishes, so a later step
// can be re-run alone with weekly-writer.run.ts / weekly-topics.run.ts.
// Needs the local Worker (npm run dev). FLUE_BASE_URL overrides http://localhost:8787.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { loadWeeklyInput, type Db } from "./weekly-input.ts";
import { renderWeeklyReport, weeklyReportInsert } from "./weekly-report.ts";
import type { WeeklyTopics } from "./weekly-topics.ts";
import type { WeeklyDraft } from "./weekly-writer.ts";

const [targetId, from, to, out] = process.argv.slice(2);
if (!targetId || !from || !to || !out) throw new Error("usage: weekly-report.run.ts <targetId> <from> <to> <out>");

const env: Record<string, string> = {};
for (const line of readFileSync(new URL("../.dev.vars", import.meta.url), "utf8").split("\n")) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) continue;
  const cut = trimmed.indexOf("=");
  if (cut < 0) continue;
  env[trimmed.slice(0, cut)] = trimmed.slice(cut + 1).replace(/^"|"$/g, "");
}
const base = env.FLUE_BASE_URL ?? "http://localhost:8787";
const startedAt = new Date();

type Call = {
  status: string;
  error?: string;
  promptVersion?: string;
  model?: string;
  elapsedMs?: number;
  usage?: { cost?: { total?: number } };
  rejections?: string[];
};

const post = async (path: string, body: unknown) => {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.FLUE_API_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let result: Call;
  try {
    result = JSON.parse(text) as Call;
  } catch {
    throw new Error(`${path} ${res.status}: ${text.slice(0, 500)}`);
  }
  if (result.status !== "succeeded") throw new Error(`${path} ${res.status}: ${result.error ?? text.slice(0, 500)}`);
  return result;
};

mkdirSync(dirname(out), { recursive: true });

const merge = (await post("/weekly/merge", { targetId, from, to })) as Call & { groups?: { ids: string[] }[] };
if (!merge.groups?.length) throw new Error("/weekly/merge: no groups");
writeFileSync(`${out}.merge.json`, JSON.stringify(merge, null, 2));

const groups = merge.groups.map((group) => ({ ids: group.ids }));
const writer = (await post("/weekly/write", { targetId, from, to, groups })) as Call & { report?: WeeklyDraft };
if (!writer.report) throw new Error("/weekly/write: no report");
writeFileSync(`${out}.writer.json`, JSON.stringify(writer, null, 2));

const topics = (await post("/weekly/topics", { targetId, from, to })) as Call & { categories?: WeeklyTopics["categories"] };
if (!topics.categories) throw new Error("/weekly/topics: no categories");

const db: Db = async <T>(path: string) => {
  const response = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}` },
  });
  if (!response.ok) throw new Error(`Supabase ${response.status}: ${await response.text()}`);
  return (await response.json()) as T[];
};
const week = await loadWeeklyInput(db, targetId, from, to);
const rendered = renderWeeklyReport(week, groups, writer.report, topics.categories);
writeFileSync(`${out}.json`, JSON.stringify({ merge, writer, topics }, null, 2));
writeFileSync(`${out}.md`, rendered.markdown);
writeFileSync(`${out}.html`, rendered.html);

const [target] = await db<{ workspace_id: string }>(`targets?target_id=eq.${targetId}&select=workspace_id`);
if (!target) throw new Error(`target ${targetId} not found`);
const [last] = await db<{ report_no: number }>(
  `weekly_reports?target_id=eq.${targetId}&week_from=eq.${from}&week_to=eq.${to}&select=report_no&order=report_no.desc&limit=1`,
);
const steps = [merge, writer, topics];
const finishedAt = new Date();
const saved = await fetch(`${env.SUPABASE_URL}/rest/v1/weekly_reports`, {
  method: "POST",
  headers: {
    apikey: env.SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
    "Content-Type": "application/json",
    Prefer: "return=representation",
  },
  body: JSON.stringify(
    weeklyReportInsert({
      workspaceId: target.workspace_id,
      week,
      reportNo: (last?.report_no ?? 0) + 1,
      rendered,
      groups,
      prose: writer.report,
      categories: topics.categories,
      promptVersions: [merge.promptVersion, writer.promptVersion, topics.promptVersion],
      models: [merge.model, writer.model, topics.model],
      usage: { merge: merge.usage, writer: writer.usage, topics: topics.usage },
      elapsedMs: steps.reduce((sum, step) => sum + (step.elapsedMs ?? 0), 0),
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
    }),
  ),
});
if (!saved.ok) throw new Error(`weekly_reports ${saved.status}: ${await saved.text()}`);
const [report] = (await saved.json()) as { report_id: string; report_no: number }[];

console.log(
  JSON.stringify({
    out,
    reportId: report?.report_id,
    reportNo: report?.report_no,
    groups: merge.groups.length,
    entries: writer.report.entries.length,
    categories: topics.categories.map((entry) => ({ key: entry.key, ids: entry.ids.length })),
    rejections: steps.reduce((sum, step) => sum + (step.rejections?.length ?? 0), 0),
    elapsedMs: steps.reduce((sum, step) => sum + (step.elapsedMs ?? 0), 0),
    cost: steps.reduce((sum, step) => sum + (step.usage?.cost?.total ?? 0), 0),
  }),
);
