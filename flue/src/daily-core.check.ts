// Run: npx tsx flue/src/daily-core.check.ts
import assert from "node:assert/strict";
import {
  applyRevision,
  buildAgentInput,
  buildCoreJson,
  coreItemRows,
  coreMetricRows,
  coreStats,
  dimensionHash,
  type DailyCoreOutput,
  dropUnwrittenActors,
  evidenceProblems,
  type Interpretation,
  interpretationProblems,
  interpretationReview,
  interpretationStats,
  mergeMemberActivity,
  normalizeConceptKeys,
  placeLeftovers,
  plainSlackText,
  refineHighlights,
  resolveStructuring,
  restoreCoreIds,
  scopeMemberActivity,
  type SourceItem,
  type Structuring,
  structurerInput,
  structuringProblems,
} from "./daily-core.ts";
import { ownDailyWork, sharedIdentifiers } from "./agents/core/signal-extractor.ts";
import {
  contextualTicketName,
  enrichmentForPlacement,
  extractRefEntities,
  finalizeItemEntities,
  indexTagging,
  mergeConceptTagging,
  sanitizeTags,
  type Tagging,
} from "./tagging.ts";
import { getTaxonomy } from "./taxonomy.ts";

const item = (ref: string, id: string, at: string, content: string, extra: Partial<SourceItem> = {}) => ({
  source_ref: ref,
  source_type: "slack_channel",
  source_ident: "#dev",
  source_item_id: id,
  occurred_at: at,
  author: { id: "U1", name: "Aki" },
  content,
  ...extra,
});
const commit = (ref: string, login: string, name: string) =>
  item(ref, ref, "2026-10-09T06:00:00Z", "fix", {
    source_type: "github_repo",
    source_ident: "LEAD",
    author: { id: login, name },
    meta: { kind: "commit" },
  });

const input = buildAgentInput(
  [
    {
      source_type: "slack_channel",
      source_ident: "#dev",
      collection_status: "success",
      normalized_json: [
        item("S001", "1.0", "2026-10-07T01:00:00Z", "old parent", {
          author: { id: "U9", name: "Old" },
          meta: { context_only: true },
        }),
        item("S002", "2.0", "2026-10-09T01:00:00Z", "", { meta: { kind: "app" } }),
        item("S003", "3.0", "2026-10-09T02:00:00Z", "<@U2> <@U404> <!channel> reply to old", { thread_ref: "1.0" }),
        item("S004", "4.0", "2026-10-09T03:00:00Z", "standalone", { author: { id: "U2", name: "Jinu Son" } }),
        item("S005", "5.0", "2026-10-09T04:00:00Z", "", { thread_ref: "4.0" }),
        item("S006", "6.0", "2026-10-09T05:00:00Z", "[LEAD] Bo updated #12", { author: { name: "redmine" } }),
        item("S009", "9.0", "2026-10-09T05:30:00Z", "Reminder", { author: { id: "USLACKBOT", name: "Slackbot" } }),
        item("S010", "10.0", "2026-10-09T06:00:00Z", "Progress thread", { author: { id: "USLACKBOT", name: "Slackbot" } }),
        item("S011", "11.0", "2026-10-09T06:10:00Z", "did #12", { thread_ref: "10.0" }),
      ],
    },
    {
      source_type: "github_repo",
      source_ident: "LEAD",
      collection_status: "success",
      normalized_json: [commit("S007", "jinuSon", "Jinwoo Song"), commit("S008", "takamune-dsl", "takamune-dsl")],
    },
    { source_type: "github_repo", source_ident: "EMPTY", collection_status: "empty", normalized_json: [] },
  ],
  "Asia/Tokyo",
);

assert.deepEqual(input.refs, ["S001", "S003", "S004", "S010", "S011", "S007", "S008"]);
assert.deepEqual(input.contextRefs, ["S001"]);
assert.deepEqual(input.botRefs, ["S010"]);
assert.deepEqual(input.people, ["Aki", "Jinu Son", "takamune-dsl"]);
assert.deepEqual(input.counts, { total: 11, included: 7, dropped: 2, bot_dropped: 2, context: 1, bot: 1, people: 3 });
assert.match(input.text, /\[S001\] \(context, 2026-10-07\) Old: old parent\n {2}↳ \[S003\] 11:00 Aki: @Jinu Son @U404 @channel reply to old/);
assert.match(input.text, /\[S010\] 15:00 Slackbot \(bot notification\): Progress thread\n {2}↳ \[S011\] 15:10 Aki: did #12/);
assert.doesNotMatch(input.text, /S006|S009/);
assert.match(input.text, /\[S007\] 15:00 Jinu Son \(commit\): fix/);
assert.match(input.text, /\(no activity: empty\)/);

const core = (
  refs: string[],
  section: "highlights" | "member_activity" = "highlights",
  title = "Aki",
): DailyCoreOutput => ({
  overview: { summary: "" },
  highlights: [],
  topics: [],
  progress_roadmap: [],
  member_activity: [],
  [section]: [
    {
      item_key: "x",
      title,
      summary: "",
      tags: [],
      classifications: { primary: "", secondary: [] },
      entities: [],
      evidence_refs: refs,
    },
  ],
});
const problems = (output: DailyCoreOutput) => evidenceProblems(output, input);
assert.deepEqual(problems(core(["S001", "S003"])), []);
assert.match(problems(core(["S001"]))[0], /only context/);
assert.match(problems(core(["S999"]))[0], /unknown refs S999/);
assert.deepEqual(problems(core(["S010"])), []);
assert.match(problems(core(["S010"], "member_activity"))[0], /bot notifications/);
assert.deepEqual(problems(core(["S010", "S004", "S007"], "member_activity", "Jinu Son")), []);
assert.match(problems(core(["S004"], "member_activity", "Jinu Son pushed fixes"))[0], /title must be/);
assert.match(problems(core(["S010", "S004"], "member_activity", "Bo"))[0], /title must be/);

const statsOutput = core(["S003", "S004"]);
statsOutput.topics = [{ ...statsOutput.highlights[0], evidence_refs: ["S004", "S010", "S001"] }];
statsOutput.progress_roadmap = [{ ...statsOutput.highlights[0], evidence_refs: ["S010"] }];
statsOutput.member_activity = [{ ...statsOutput.highlights[0], evidence_refs: ["S007"] }];
assert.deepEqual(coreStats(statsOutput, input), {
  items: { highlights: 1, topics: 1, progress_roadmap: 1, member_activity: 1 },
  human_refs: 5,
  human_refs_cited: 3,
  human_refs_in_multiple_sections: 1,
  people: 3,
});

assert.deepEqual(input.authors, { S003: "Aki", S004: "Jinu Son", S011: "Aki", S007: "Jinu Son", S008: "takamune-dsl" });

const interpreted = (refs: string[], actors: string[], key = "ticket-12"): Interpretation["core_items"][number] => ({
  concept_key: key,
  title: "",
  summary: "",
  importance: 3,
  roles: ["progress"],
  actors: actors.map((name) => ({ type: "member" as const, name })),
  evidence_refs: refs,
  next_step: null,
});
const interpretation = (...core_items: Interpretation["core_items"]): Interpretation => ({
  overview_candidate: { summary: "" },
  core_items,
});
const iProblems = (output: Interpretation) => interpretationProblems(output, input);
assert.deepEqual(iProblems(interpretation(interpreted(["S001", "S003", "S010", "S007"], ["Aki", "Jinu Son"]))), []);
assert.match(iProblems(interpretation(interpreted(["S001"], [])))[0], /only context/);
assert.match(iProblems(interpretation(interpreted(["S999", "S003"], [])))[0], /unknown refs S999/);
assert.deepEqual(iProblems(interpretation(interpreted(["S010", "S004"], ["Jinu Son"]))), []);
assert.match(iProblems(interpretation(interpreted(["S010", "S001"], [])))[0], /only bot notifications/);
const withSystem = interpreted(["S003", "S010"], ["Aki", "Bo", "Jinu Son"]);
withSystem.actors.push({ type: "system", name: "redmine" });
const fixed = dropUnwrittenActors(interpretation(withSystem, interpreted(["S004"], ["Jinu Son"], "b")), input.authors);
assert.deepEqual(fixed.dropped, ["ticket-12: Bo", "ticket-12: Jinu Son"]);
assert.deepEqual(
  fixed.output.core_items.map((item) => item.actors.map((actor) => actor.name)),
  [["Aki", "redmine"], ["Jinu Son"]],
);
assert.match(
  iProblems(interpretation(interpreted(["S003"], []), interpreted(["S004"], [])))[0],
  /ticket-12: concept_key is used twice/,
);
assert.deepEqual(
  normalizeConceptKeys(
    interpretation(
      ...["ticket-11-月修正依頼表", "Ticket 12", "ticket-12", "日本語"].map((key) => interpreted(["S003"], [], key)),
    ),
  ).core_items.map((item) => item.concept_key),
  ["ticket-11", "ticket-12", "ticket-12-3", "item-4"],
);
assert.deepEqual(
  interpretationReview(
    interpretation(
      { ...interpreted(["S003", "S004"], []), title: "#12 done" },
      interpreted(["S003", "S004", "S010"], [], "b"),
      { ...interpreted(["S007"], [], "c"), title: "PR #12 merged" },
    ),
    input,
  ),
  { uncited: ["S011", "S008"], pairs: ["ticket-12 + b: both cite S003, S004"] },
);
assert.deepEqual(
  applyRevision(interpretation(interpreted(["S003"], [], "a"), interpreted(["S004"], [], "b")), {
    upsert: [interpreted(["S003", "S004"], [], "A"), interpreted(["S005"], [], "New Item")],
    remove: ["b"],
  }).core_items.map((item) => [item.concept_key, item.evidence_refs]),
  [
    ["a", ["S003", "S004"]],
    ["new-item", ["S005"]],
  ],
);
const revised = applyRevision(interpretation(interpreted(["S003"], [], "a"), interpreted(["S004"], [], "b")), {
  upsert: [interpreted(["S003", "S004"], [], "a"), interpreted(["S004"], [], "b")],
  remove: ["b"],
  overview: "new",
});
assert.deepEqual(
  revised.core_items.map((item) => item.concept_key),
  ["a"],
);
assert.equal(revised.overview_candidate.summary, "new");
assert.deepEqual(
  applyRevision(interpretation(interpreted(["S003"], [], "a")), {
    upsert: [interpreted(["S003"], ["Aki"], "A"), { ...interpreted(["S004"], ["Aki", "Bo"], "a"), title: "last" }],
    remove: [],
  }).core_items,
  [{ ...interpreted(["S003", "S004"], ["Aki", "Bo"], "a"), title: "last" }],
);
assert.deepEqual(
  interpretationStats(interpretation(interpreted(["S003", "S010"], ["Aki"]), interpreted(["S004"], ["Jinu Son"], "b")), input),
  { core_items: 2, human_refs: 5, human_refs_cited: 2, people: 3, people_as_actors: 2 },
);

const coreA = { ...interpreted(["S003", "S010"], ["Aki"], "a"), importance: 4 };
const coreB = { ...interpreted(["S004", "S007", "S011"], ["Jinu Son"], "b"), importance: 2, next_step: " review (Aki) " };
const coreC = interpreted(["S008"], ["takamune-dsl"], "c");
const interpretedDay = interpretation(coreA, coreB, coreC);
const toStructurer = JSON.parse(structurerInput(interpretedDay, input.people));
assert.deepEqual(toStructurer.people, input.people);
assert.deepEqual(toStructurer.core_items[0].members, ["Aki"]);
assert.ok(!("evidence_refs" in toStructurer.core_items[0]));

const placed = (title: string, ids: string[], key = "k") => ({ item_key: key, title, summary: "", core_item_ids: ids });
const structuring = (parts: Partial<Structuring>): Structuring => ({
  overview: { summary: "" },
  highlights: [],
  topics: [],
  progress_roadmap: [],
  member_activity: [],
  ...parts,
});
const structuringEvidence = {
  coreRefs: Object.fromEntries(interpretedDay.core_items.map((item) => [item.concept_key, item.evidence_refs])),
  authors: input.authors,
  people: input.people,
};
const sProblems = (output: Structuring) => structuringProblems(output, structuringEvidence);
const good = structuring({
  highlights: [placed("A and B", ["a", "b"])],
  progress_roadmap: [placed("C", ["c"])],
  member_activity: [placed("Aki", ["a", "b"], "aki"), placed("Jinu Son", ["b"], "jinu")],
});
assert.deepEqual(sProblems(good), []);
assert.match(sProblems(structuring({ highlights: [placed("A", ["a"])], topics: [placed("A", ["a"])] }))[0], /a: placed 2 times \(highlights, topics\)/);
assert.match(sProblems(structuring({ topics: [placed("Z", ["z"])] }))[0], /unknown core_item_ids z/);
assert.match(sProblems(structuring({ member_activity: [placed("Bo", ["a"])] }))[0], /title must be exactly one name/);
assert.match(sProblems(structuring({ member_activity: [placed("Jinu Son", ["c"])] }))[0], /Jinu Son is not a member/);
const dupMembers = structuring({
  member_activity: [
    { ...placed("Aki", ["a"], "1"), summary: "did a" },
    { ...placed("Aki", ["b"], "2"), summary: "did b" },
  ],
});
assert.deepEqual(sProblems(dupMembers), []);
assert.deepEqual(mergeMemberActivity(dupMembers).member_activity, [
  { item_key: "1", title: "Aki", summary: "did a did b", core_item_ids: ["a", "b"] },
]);
const restored = restoreCoreIds(
  structuring({
    topics: [placed("T", ["ticket-12-mail-fix", "ticket-12", "ticket-1", "ticket-9-x"])],
    member_activity: [placed("Aki", ["ticket-12-spec-change-x"], "aki")],
  }),
  ["ticket-1", "ticket-12", "ticket-12-spec"],
);
assert.deepEqual(restored.topics[0].core_item_ids, ["ticket-12", "ticket-1", "ticket-9-x"]);
assert.deepEqual(restored.member_activity[0].core_item_ids, ["ticket-12-spec"]);

// Left out of the event sections (b only in member_activity, c nowhere): placed by code, topic-only to topics.
const left = placeLeftovers(
  structuring({ highlights: [placed("A", ["a"])], topics: [placed("C", ["x"], "c")], member_activity: [placed("Jinu Son", ["b"], "jinu")] }),
  interpretation(coreA, coreB, { ...coreC, roles: ["topic"], title: "C title", status: "blocked" }),
);
assert.deepEqual(left.leftovers, ["b", "c"]);

// Highlight refine (1-6 P1): keep importance ≥ 4, cap at 5; demote the rest by roles.
const manyHighlights = structuring({
  highlights: [
    placed("H4a", ["a"], "h4a"),
    placed("H2", ["b"], "h2"),
    placed("H5", ["a"], "h5"),
    ...["d", "e", "f", "g", "h"].map((k, i) =>
      placed(`Hx${i}`, ["a"], `hx${i}`),
    ),
  ],
});
const dayForRefine = interpretation(
  { ...coreA, importance: 4, concept_key: "a", roles: ["highlight", "progress"] },
  { ...coreB, importance: 2, concept_key: "b", roles: ["topic"] },
  { ...coreC, importance: 5, concept_key: "c", roles: ["highlight"] },
);
// Remap placed ids: a=4, b=2; extras all cite a (4) so preferred has many.
const refined = refineHighlights(manyHighlights, dayForRefine);
assert.ok(refined.structuring.highlights.length <= 5);
assert.ok(refined.structuring.highlights.every((item) => item.core_item_ids.some((id) => id === "a")));
assert.ok(!refined.structuring.highlights.some((item) => item.item_key === "h2"));
assert.ok(refined.demoted.includes("h2"));
assert.ok(refined.structuring.topics.some((item) => item.item_key === "h2" || item.item_key.startsWith("h2")));
assert.ok(refined.demoted.length >= 1);
assert.deepEqual(left.structuring.progress_roadmap, [{ item_key: "b", title: "", summary: "", status: null, core_item_ids: ["b"] }]);
assert.deepEqual(left.structuring.topics.at(-1), { item_key: "c-core", title: "C title", summary: "", status: "blocked", core_item_ids: ["c"] });
assert.deepEqual(placeLeftovers(good, interpretedDay).leftovers, []);

// 11/11: the model summary named ローソン on Jinu, who only wrote the calendar item.
const scoped = scopeMemberActivity(
  structuring({ member_activity: [placed("Jinu Son did ローソン", ["a", "b"], "jinu")] }),
  interpretation(
    { ...coreA, title: "Aki の件" },
    { ...coreB, title: "外部カレンダー削除連携" },
    { ...coreC, title: "C の件" },
  ),
  input.authors,
);
const jinuScoped = scoped.member_activity.find((item) => item.title === "Jinu Son");
assert.deepEqual(jinuScoped?.core_item_ids, ["b"]);
assert.equal(jinuScoped?.summary, "外部カレンダー削除連携。");
assert.deepEqual(
  scoped.member_activity.map((item) => item.title),
  ["Aki", "takamune-dsl", "Jinu Son"],
);

const resolved = resolveStructuring(good, interpretedDay, input.authors);
assert.deepEqual(resolved.highlights[0], {
  item_key: "k",
  title: "A and B",
  summary: "",
  status: null,
  importance: 0.8,
  confidence: null,
  tags: [],
  classifications: { primary: "", secondary: [] },
  entities: [],
  evidence_refs: ["S003", "S010", "S004", "S007", "S011"],
  owners: ["Aki", "Jinu Son"],
  next_steps: ["review (Aki)"],
});
assert.deepEqual(resolved.member_activity.map((item) => item.evidence_refs), [["S003", "S011"], ["S004", "S007"]]);
assert.deepEqual(resolved.member_activity.map((item) => item.owners), [[], []]);
assert.deepEqual(evidenceProblems(resolved, input), []);

const meta = {
  target_id: "t",
  core_date: "2026-10-09",
  timezone: "Asia/Tokyo",
  language: "ja",
  target_display_name: "Dev",
  target_category: "development",
  window_start_at: "2026-10-08T15:00:00Z",
  window_end_at: "2026-10-09T15:00:00Z",
};
const sources = [
  {
    source_type: "slack_channel",
    source_ident: "#dev",
    collection_status: "success",
    normalized_json: [
      item("S001", "1.0", "2026-10-07T01:00:00Z", "old", { meta: { context_only: true } }),
      item("S003", "3.0", "2026-10-09T02:00:00Z", "hi", { url: "https://slack.com/archives/C1/p30" }),
    ],
  },
  { source_type: "github_repo", source_ident: "LEAD", collection_status: "success", normalized_json: [commit("S007", "a", "A")] },
];
const json = buildCoreJson({ ...meta, workspace_id: "w" } as typeof meta, sources, core(["S001", "S003", "S999"]), ["Aki"], {
  authors: { S003: "Aki" },
  texts: { S001: "old", S003: "x".repeat(250) },
});
assert.deepEqual(json.meta, meta);
assert.equal(json.schema_version, "daily-core-v2");
// Unknown refs are dropped; cited evidence lives once in the top-level map, in time order.
// Neither source has a derivable link base here (no channel_id in meta), so S003 keeps its URL.
assert.deepEqual(json.highlights[0].evidence_refs, ["S001", "S003"]);
assert.ok(!("evidence" in json.highlights[0]));
assert.deepEqual(json.evidence, {
  S001: {
    source_type: "slack_channel",
    source_ident: "#dev",
    source_item_id: "1.0",
    occurred_at: "2026-10-07T01:00:00Z",
    excerpt: "old",
  },
  S003: {
    source_type: "slack_channel",
    source_ident: "#dev",
    source_item_id: "3.0",
    occurred_at: "2026-10-09T02:00:00Z",
    url: "https://slack.com/archives/C1/p30",
    author: "Aki",
    excerpt: `${"x".repeat(199)}…`,
  },
});
assert.deepEqual(json.sources, undefined);
// Empty enrichment fields and an empty payload are omitted, not blank.
assert.ok(!("payload" in json.highlights[0]));
assert.ok(!("tags" in json.highlights[0]) && !("confidence" in json.highlights[0]) && !("classifications" in json.highlights[0]));

// Derivable links: Slack channel_id and the GitHub repo base are stored once in `sources`,
// URLs and (for Slack) thread refs come from the items, kept off the evidence entries' URLs.
const linked = buildCoreJson(
  meta,
  [
    {
      source_type: "slack_channel",
      source_ident: "#dev",
      collection_status: "success",
      normalized_json: [
        item("S101", "10.5", "2026-10-09T01:00:00Z", "in thread", {
          thread_ref: "9.5",
          url: "https://digitalsheeplearning.slack.com/archives/C9/p105?thread_ts=9.5&cid=C9",
          meta: { channel_id: "C9" },
        }),
        item("S104", "11.5", "2026-10-09T04:00:00Z", "a file link", {
          thread_ref: "9.5",
          url: "https://files.example/x",
          meta: { channel_id: "C9" },
        }),
      ],
    },
    {
      source_type: "github_repo",
      source_ident: "LEAD",
      collection_status: "success",
      normalized_json: [
        item("S102", "a".repeat(40), "2026-10-09T02:00:00Z", "fix", {
          source_type: "github_repo",
          source_ident: "LEAD",
          url: `https://github.com/digitalsheep/LEAD/commit/${"a".repeat(40)}`,
          meta: { kind: "commit" },
        }),
        item("S103", "release#1", "2026-10-09T03:00:00Z", "release", {
          source_type: "github_repo",
          source_ident: "LEAD",
          url: "https://github.com/digitalsheep/LEAD/releases/tag/v1",
          meta: { kind: "release" },
        }),
      ],
    },
  ],
  core(["S101", "S102", "S103", "S104"]),
  [],
  { authors: {}, texts: {} },
);
assert.deepEqual(linked.sources, {
  "#dev": { source_type: "slack_channel", channel_id: "C9" },
  LEAD: { source_type: "github_repo", base_url: "https://github.com/digitalsheep/LEAD" },
});
assert.equal(linked.evidence?.S101.thread_ref, "9.5");
assert.ok(!("url" in (linked.evidence?.S101 ?? {})) && !("url" in (linked.evidence?.S102 ?? {})));
// Per entry, not per source: shapes the rebuild does not know keep their URL (and drop
// thread_ref, which the kept URL already carries), even in an otherwise derivable source.
assert.equal(linked.evidence?.S103.url, "https://github.com/digitalsheep/LEAD/releases/tag/v1");
assert.equal(linked.evidence?.S104.url, "https://files.example/x");
assert.ok(!("thread_ref" in (linked.evidence?.S104 ?? {})));

// Items projection (1-2): one row per item, evidence resolved with its link rebuilt.
const rows = coreItemRows(linked, { generationId: "g1", workspaceId: "w1" });
assert.equal(rows.length, 1);
assert.deepEqual(
  rows.map((r) => [r.generation_id, r.workspace_id, r.target_id, r.core_date, r.item_type, r.item_key]),
  [["g1", "w1", "t", "2026-10-09", "highlight", "x"]],
);
assert.deepEqual(
  (rows[0].evidence_json as { source_item_id: string; url?: string }[]).map((e) => [e.source_item_id, e.url ?? null]),
  [
    ["10.5", "https://slack.com/archives/C9/p105?thread_ts=9.5&cid=C9"],
    ["a".repeat(40), `https://github.com/digitalsheep/LEAD/commit/${"a".repeat(40)}`],
    ["release#1", "https://github.com/digitalsheep/LEAD/releases/tag/v1"],
    ["11.5", "https://files.example/x"],
  ],
);
assert.equal(rows[0].semantic_text, "Aki");
assert.deepEqual([rows[0].tags, rows[0].entities_json, rows[0].payload_json], [[], [], {}]);

// Metrics projection (1-3): one row per core_json.metrics entry; hash is sorted JSON.
assert.equal(dimensionHash({ source_ident: "#dev", z: 1, a: 2 }), '{"a":2,"source_ident":"#dev","z":1}');
assert.equal(dimensionHash({}), "{}");
assert.equal(dimensionHash({ a: 1 }), dimensionHash({ a: 1 }));
const metricRows = coreMetricRows(json, { generationId: "g1", workspaceId: "w1" });
assert.deepEqual(
  metricRows.map((r) => [r.metric_key, r.metric_value, r.dimension_hash, r.origin, r.rollup_hint]),
  [
    ["slack_message_count", 1, '{"source_ident":"#dev"}', "computed", "sum"],
    ["github_commit_count", 1, '{"source_ident":"LEAD"}', "computed", "sum"],
    ["active_member_count", 1, "{}", "computed", "none"],
  ],
);
assert.deepEqual(metricRows[0].dimensions_json, { source_ident: "#dev" });
assert.deepEqual(metricRows[2].evidence_json, {});
assert.equal(metricRows[0].unit, "count");
assert.equal(metricRows[0].generation_id, "g1");
assert.equal(metricRows[0].target_id, "t");
assert.equal(metricRows[0].core_date, "2026-10-09");
// Quotable text: people's Slack lines only, without addressing or link markup.
assert.deepEqual(input.texts, { S003: "reply to old", S004: "standalone", S011: "did #12" });
const quotable = buildAgentInput(
  [
    {
      source_type: "slack_channel",
      source_ident: "#dev",
      collection_status: "success",
      normalized_json: [
        item(
          "S001",
          "1.0",
          "2026-10-09T01:00:00Z",
          "<@U2> <!here> ( <@U3> <@U4> #12 see <https://x.test/12|#12 note> and <https://x.test/raw> in <#C1|dev>, ask <@U1>",
        ),
      ],
    },
  ],
  "Asia/Tokyo",
);
assert.equal(quotable.texts.S001, "#12 see #12 note and in #dev, ask @Aki");
assert.equal(
  plainSlackText("thanks:pray::skin-tone-2: ~room is taken,~ my desk see redmine.example.jp/issues/1#… ok"),
  "thanks my desk see ok",
);
assert.equal(plainSlackText("v5.3.10 at 10:15 ok"), "v5.3.10 at 10:15 ok");
assert.equal(plainSlackText("12月修正依頼表 No.21/36/37/39 を確認"), "12月修正依頼表 No.21/36/37/39 を確認");
assert.equal(plainSlackText("see https://example.com/a/b ok"), "see ok");
assert.equal(plainSlackText("&gt; when? a -&gt; b &amp;lt;"), "> when? a -> b &lt;");
assert.deepEqual(
  ["Jinu Son daily work", "Aki daily work", "#12 fix"].map(
    (subject) => ownDailyWork({ refs: ["S003"], kind: "plan", subject, fact: "" }, { S003: "Aki" }).subject,
  ),
  ["Aki daily work", "Aki daily work", "#12 fix"],
);
assert.deepEqual(
  json.metrics.map((m) => [m.key, m.value, "dimensions" in m ? m.dimensions.source_ident : null]),
  [
    ["slack_message_count", 1, "#dev"],
    ["github_commit_count", 1, "LEAD"],
    ["active_member_count", 1, null],
  ],
);
assert.equal(json.quality.status, "ready");
assert.equal(buildCoreJson(meta, [{ ...sources[0], normalized_json: [sources[0].normalized_json[0]] }], core(["S001"]), []).quality.status, "empty");

// Shared identifiers: generic shapes in two or more lines; a URL's fragment and query are dropped.
assert.deepEqual(
  sharedIdentifiers(
    [
      "[S001] 09:00 A: see #123 and <https://x.io/issues/9#note-1|9>",
      "  ↳ [S002] 09:10 B: #123 done, https://x.io/issues/9?x=1",
      "[S003] 10:00 C (commit): ABC-12 and #12 / ABC-12 and #12",
      "[S004] 10:05 D: ABC-12, #dev_cs_d1",
    ].join("\n"),
  ),
  ["- #123: S001, S002", "- https://x.io/issues/9: S001, S002", "- ABC-12: S003, S004"],
);
assert.deepEqual(sharedIdentifiers("[S001] 09:00 A: <https://x.io/issues/77|77>\n[S002] 18:00 B: #77 done"), ["- #77: S001, S002"]);

// Tagger sanitize + projection merge (3-4 B안): core_json stays empty; items rows get the union.
const pack = getTaxonomy();
assert.deepEqual(sanitizeTags(["module", "MODULE", "hotfix", "not ok!", "sql", "custom-tag", "extra-free"], pack), [
  "module",
  "hotfix",
  "sql",
  "custom-tag",
  "extra-free",
]);
const rawTagging: Tagging = {
  items: [
    {
      concept_key: "a",
      classifications: { primary: "bugfix", secondary: ["admin", "nope"] },
      tags: ["module", "free-tag", "bad tag"],
      entities: [{ type: "project", name: "eStudio" }, { type: "ghost", name: "x" }],
    },
    {
      concept_key: "b",
      classifications: { primary: "feature", secondary: ["mail"] },
      tags: ["api"],
      entities: [{ type: "project", name: "eStudio" }, { type: "component", name: "import" }],
    },
    {
      concept_key: "unknown",
      classifications: { primary: "tooling", secondary: [] },
      tags: ["ui"],
      entities: [],
    },
  ],
};
const byConcept = indexTagging(rawTagging, ["a", "b"]);
assert.equal(byConcept.unknown, undefined);
assert.deepEqual(byConcept.a, {
  tags: ["module", "free-tag"],
  classifications: { primary: "bugfix", secondary: ["admin"] },
  entities: [{ type: "project", name: "eStudio" }],
});
assert.deepEqual(mergeConceptTagging(["a", "b"], byConcept, { a: 3, b: 5 }), {
  tags: ["module", "free-tag", "api"],
  classifications: { primary: "feature", secondary: ["admin", "mail"] },
  entities: [
    { type: "project", name: "eStudio" },
    { type: "component", name: "import" },
  ],
});
const tagPlacements = {
  highlights: [{ item_key: "ab", core_item_ids: ["a", "b"] }],
  topics: [],
  progress_roadmap: [],
  member_activity: [],
};
assert.equal(
  enrichmentForPlacement(tagPlacements, "highlights", "ab", byConcept, { a: 5, b: 1 }).classifications.primary,
  "bugfix",
);
const taggedRows = coreItemRows(linked, { generationId: "g1", workspaceId: "w1" }, {
  structuring: {
    highlights: [{ item_key: "x", core_item_ids: ["a"] }],
    topics: [],
    progress_roadmap: [],
    member_activity: [],
  },
  byConcept,
});
assert.deepEqual(taggedRows[0].tags, ["module", "free-tag"]);
assert.deepEqual(taggedRows[0].classifications_json, { primary: "bugfix", secondary: ["admin"] });
assert.equal(taggedRows[0].semantic_text, "Aki\nmodule\nfree-tag\neStudio");

// B3 + people: contextual ticket names; person from owners on event sections only.
assert.equal(
  contextualTicketName("管理者機能その7のNo.247を修正・コミットし、次にNo.249を予定", "247"),
  "管理者機能その7 No.247",
);
assert.deepEqual(extractRefEntities("fix", "管理者機能その7のNo.247を修正。次にNo.249。"), [
  { type: "ticket", name: "管理者機能その7 No.247", ident: "247" },
  { type: "ticket", name: "次に No.249", ident: "249" },
]);
assert.deepEqual(sanitizeTags(["module", "no-247", "247", "pr-12"], pack), ["module"]);
assert.deepEqual(
  finalizeItemEntities([{ type: "ticket", name: "No.247", ident: "247" }], {
    title: "管理者機能その7",
    summary: "管理者機能その7のNo.247を修正した",
    owners: ["Suchon Kou", "Aki"],
    includePeople: true,
  }),
  [
    { type: "ticket", name: "管理者機能その7 No.247", ident: "247" },
    { type: "person", name: "Suchon Kou" },
    { type: "person", name: "Aki" },
  ],
);
assert.deepEqual(
  finalizeItemEntities([], {
    title: "Suchon Kou",
    summary: "did No.247",
    owners: ["Suchon Kou"],
    includePeople: false,
  }).filter((e) => e.type === "person"),
  [],
);
const withOwners = coreItemRows(
  {
    ...linked,
    highlights: linked.highlights.map((item) => ({
      ...item,
      payload: { owners: ["Suchon Kou"] },
      summary: "管理者機能その7のNo.247を修正",
    })),
  },
  { generationId: "g1", workspaceId: "w1" },
);
assert.ok(withOwners[0].entities_json.some((e) => e.type === "person" && e.name === "Suchon Kou"));
assert.ok(
  withOwners[0].entities_json.some(
    (e) => e.type === "ticket" && e.ident === "247" && e.name.includes("管理者機能その7"),
  ),
);

console.log("daily-core checks passed");
