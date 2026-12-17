import { init } from "@flue/runtime";
import { createAgentRouter } from "@flue/runtime/routing";
import { Hono, type MiddlewareHandler } from "hono";
import { bearerAuth } from "hono/bearer-auth";
import * as v from "valibot";
import { CORE_INTERPRETER_PROMPT, CoreInterpreter } from "./agents/core/core-interpreter.ts";
import { CORE_STRUCTURER_PROMPT, CoreStructurer } from "./agents/core/core-structurer.ts";
import { CORE_TAGGER_PROMPT, CoreTagger } from "./agents/core/core-tagger.ts";
import {
  refLines,
  sharedIdentifiers,
  Signal,
  SIGNAL_EXTRACTOR_PROMPT,
  SignalExtractor,
  signalsBody,
} from "./agents/core/signal-extractor.ts";
import { interpreterInput, SIGNAL_REFERENCE_VERSION, type SignalsMode } from "./interpreter-input.ts";
import { DAILY_REPORT_FINALIZER_PROMPT, DailyReportFinalizer } from "./agents/report/daily-report-finalizer.ts";
import { DAILY_REPORT_WRITER_PROMPT, DailyReportWriter } from "./agents/report/daily-report-writer.ts";
import { WEEKLY_MERGE_PROMPT, WeeklyMerge } from "./agents/report/weekly-merge.ts";
import { WEEKLY_WRITER_PROMPT, WeeklyWriter } from "./agents/report/weekly-writer.ts";
import { WEEKLY_TOPICS_PROMPT, WeeklyTopics } from "./agents/report/weekly-topics.ts";
import { TestAgent } from "./agents/test-agent.ts";
import {
  buildAgentInput,
  buildCoreJson,
  coreItemRows,
  coreMetricRows,
  CORE_SCHEMA_VERSION,
  type CoreMeta,
  coreStats,
  evidenceProblems,
  Interpretation,
  interpretationProblems,
  interpretationStats,
  placeLeftovers,
  refineHighlights,
  resolveStructuring,
  scopeMemberActivity,
  type SourceRow,
  structurerInput,
  type Structuring,
} from "./daily-core.ts";
import {
  type DailyCoreJson,
  draftEvidence,
  draftProblems,
  draftStats,
  finalizerInput,
  renderDailyReport,
  REPORT_FORMAT_VERSION,
  ReportDraft,
  revisionStats,
  writerInput,
} from "./daily-report.ts";
import { promptData, type PromptEnv, resolvePrompts } from "./prompts.ts";
import { loadWeeklyInput } from "./weekly-input.ts";
import { weeklyWriterInput, type WeeklyDraft } from "./weekly-writer.ts";
import { mergeInput, mergeItems, type MergeGroups } from "./weekly-merge.ts";
import { renderWeeklyReport, weeklyMailHtml, weeklyReportInsert } from "./weekly-report.ts";
import { topicItems, topicsInput, type WeeklyTopics as TopicsDraft } from "./weekly-topics.ts";
import { indexTagging, taggerInput, type Tagging } from "./tagging.ts";
import { DEFAULT_TAXONOMY_VERSION } from "./taxonomy.ts";

// Recorded on generation rows. Append the signal-reference version when Call 0 ran.
const PIPELINE_VERSION = "flue-two-call-v1.0";
// Stop the agent after this many tool-output errors (each retry resends the whole JSON).
const MAX_REJECTIONS = 2;
// taxonomy_version when CoreTagger fails or is skipped; success uses DEFAULT_TAXONOMY_VERSION.
const TAXONOMY_NONE = "none";

type Env = {
  Bindings: PromptEnv & {
    FLUE_API_TOKEN?: string;
    SUPABASE_URL?: string;
    SUPABASE_SERVICE_ROLE_KEY?: string;
  };
};

type Usage = { [key: string]: number | Usage };
const sumUsage = (a: Usage = {}, b: Usage = {}): Usage =>
  Object.fromEntries(
    [...new Set([...Object.keys(a), ...Object.keys(b)])].map((key) => {
      const [x, y] = [a[key], b[key]];
      return [
        key,
        typeof x === "object" || typeof y === "object"
          ? sumUsage(x as Usage, y as Usage)
          : ((x as number | undefined) ?? 0) + ((y as number | undefined) ?? 0),
      ];
    }),
  );

// Runs one agent in a fresh conversation and returns what it wrote under `key`.
async function runAgent<T>(
  agent: Parameters<typeof init>[0],
  key: string,
  body: string,
  initialData: Record<string, unknown> & { model: string },
  conversations: string[],
) {
  const handle = init(agent);
  conversations.push(handle.id);
  const startedAt = Date.now();
  // Tool call metadata keeps only isError; the stream carries why a submission was rejected.
  const rejections: string[] = [];
  // Writes as they stream: an aborted read returns nothing, yet a write accepted before the abort
  // (CoreInterpreter's first submission, before a failing revision) is still a valid output.
  const streamed: Record<string, unknown[]> = {};
  const receipt = await handle.dispatch({ message: { kind: "user", body }, initialData });
  const reply = await handle
    .read(receipt, {
      onEvent: (chunk) => {
        if (chunk.type.startsWith("data-")) (streamed[chunk.type.slice(5)] ??= []).push((chunk as { data: unknown }).data);
        if (chunk.type !== "tool-output-error") return;
        // ponytail: the text echoes the whole submission, so the failing value stays visible;
        // keep only the error lines if generation rows grow too large.
        rejections.push(chunk.errorText.slice(0, 100_000));
        // Each retry re-emits the whole submission, so stop a model that keeps failing.
        if (rejections.length >= MAX_REJECTIONS) void handle.abort();
      },
    })
    .catch((error) => {
      if (rejections.length < MAX_REJECTIONS) throw error;
      if (streamed[key]?.length) return null;
      throw new Error(`${key}: stopped after ${rejections.length} rejections: ${rejections.at(-1)}`);
    });
  const data = reply?.data ?? streamed;
  const output = data[key]?.at(-1) as T | undefined;
  if (!output) throw new Error(`${key}: agent finished without output: ${reply?.text.slice(0, 500)}`);
  return {
    output,
    data,
    // ponytail: an aborted run reports no usage; read it from the conversation if cost tracking needs it.
    usage: (reply?.metadata?.usage ?? {}) as Usage,
    metrics: {
      conversation_id: handle.id,
      model: initialData.model,
      elapsed_ms: Date.now() - startedAt,
      tool_calls: reply?.metadata?.toolCalls ?? [],
      rejections,
    },
  };
}

// A row has one model_provider/model_name; calls on different models join with "+" like prompt_version.
function modelColumns(models: string[]) {
  const unique = [...new Set(models)].map((model) => model.split("/"));
  if (!unique.length) return { model_provider: null, model_name: null };
  return {
    model_provider: unique.map(([provider]) => provider).join("+"),
    model_name: unique.map(([, ...name]) => name.join("/")).join("+"),
  };
}

// ponytail: sequential REST writes, no transaction. A crash mid-way leaves a row `processing`;
// move the writes into one Postgres function (RPC) when projections are added.
function supabase({ SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY }: Env["Bindings"]) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return null;
  return async <T,>(path: string, init: { method?: string; body?: unknown } = {}) => {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
      method: init.method ?? "GET",
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "return=representation",
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    if (!res.ok) throw new Error(`Supabase ${res.status}: ${await res.text()}`);
    return (await res.json()) as T[];
  };
}

const isUuid = (id: unknown): id is string => typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id);

type Db = NonNullable<ReturnType<typeof supabase>>;

// One day's saved source rows as the interpreter's message. Null when the daily core does not exist.
async function loadDay(db: Db, dailyCoreId: string) {
  const coreRow = `daily_core_data?daily_core_id=eq.${dailyCoreId}`;
  const [core] = await db<CoreMeta & { workspace_id: string; last_generation_no: number }>(coreRow);
  if (!core) return null;
  const rows = await db<SourceRow & { source_data_id: string }>(
    `daily_core_source_data?daily_core_id=eq.${dailyCoreId}&select=source_data_id,source_type,source_ident,collection_status,normalized_json&order=source_type,source_ident`,
  );
  // select=* rather than the column, so a database without the pipeline_options migration still runs.
  const [target] = await db<{ pipeline_options?: { signals?: unknown } | null }>(`targets?target_id=eq.${core.target_id}`);
  const input = buildAgentInput(rows, core.timezone);
  const body = [
    `Target: ${core.target_display_name} (${core.target_category})`,
    `Date: ${core.core_date} (${core.timezone}, ${core.window_start_at} to ${core.window_end_at})`,
    `People who wrote today: ${input.people.join(", ")}`,
    "",
    input.text,
  ].join("\n");
  return { coreRow, core, rows, input, body, signals: target?.pipeline_options?.signals === true };
}

type Day = NonNullable<Awaited<ReturnType<typeof loadDay>>>;
type PromptData = ReturnType<typeof promptData>;

const lineEvidence = ({ core, input }: Day) => ({
  refs: input.refs,
  contextRefs: input.contextRefs,
  botRefs: input.botRefs,
  authors: input.authors,
  texts: input.texts,
  language: core.language,
});

// The interpreter's message when it reads signals: the raw input's header lines, then signals by subject.
const signalsMessage = ({ input, body }: Day, signals: Signal[]) =>
  signalsBody(body.split("\n").slice(0, 3).join("\n"), signals, input.authors, refLines(body));

// Call 0 (optional): the raw lines, then the identifiers and links several lines share.
const extractorMessage = ({ body }: Day) => {
  const hints = sharedIdentifiers(body);
  return hints.length ? `${body}\n\n## Shared identifiers\n${hints.join("\n")}` : body;
};
const runExtractor = (day: Day, extractor: PromptData, conversations: string[]) =>
  runAgent<Signal[]>(SignalExtractor, "signals", extractorMessage(day), { ...lineEvidence(day), ...extractor }, conversations);

// Signals supplement the complete raw source by default. Legacy signals-only is available for comparison.
const runInterpreter = (day: Day, interpreter: PromptData, conversations: string[], signals?: Signal[], mode?: SignalsMode) => {
  const prepared = interpreterInput(day.body, interpreter.instructions, signals && signalsMessage(day, signals), mode);
  return runAgent<Interpretation>(
    CoreInterpreter,
    "interpretation",
    prepared.body,
    {
      ...lineEvidence(day),
      ...interpreter,
      instructions: prepared.instructions,
    },
    conversations,
  );
};

// Call 2a: place core items into Daily Core arrays.
const runStructurer = ({ core, input }: Day, interpretation: Interpretation, structurer: PromptData, conversations: string[]) =>
  runAgent<Structuring>(
    CoreStructurer,
    "structuring",
    structurerInput(interpretation, input.people),
    {
      coreRefs: Object.fromEntries(interpretation.core_items.map((item) => [item.concept_key, item.evidence_refs])),
      authors: input.authors,
      people: input.people,
      language: core.language,
      ...structurer,
    },
    conversations,
  );

// Call 2b (parallel with structurer): classify each core item. Failure → empty tagging (Core still succeeds).
const runTagger = async (
  { core }: Day,
  interpretation: Interpretation,
  tagger: PromptData,
  conversations: string[],
  taxonomyVersion: string,
) => {
  try {
    const result = await runAgent<Tagging>(
      CoreTagger,
      "tagging",
      taggerInput(
        interpretation.core_items.map(({ concept_key, title, summary }) => ({ concept_key, title, summary })),
        taxonomyVersion,
      ),
      {
        conceptKeys: interpretation.core_items.map((item) => item.concept_key),
        taxonomyVersion,
        language: core.language,
        ...tagger,
      },
      conversations,
    );
    return { ...result, ok: true as const };
  } catch (error) {
    return {
      output: { items: [] } satisfies Tagging,
      data: {},
      usage: {} as Usage,
      metrics: {
        conversation_id: conversations.at(-1) ?? "",
        model: tagger.model,
        elapsed_ms: 0,
        tool_calls: [],
        rejections: [],
        error: (error instanceof Error ? error.message : String(error)).slice(0, 500),
      },
      ok: false as const,
    };
  }
};

// After Call 2: leftovers placed, highlights refined (cap), then core_json (still without tags).
function assembleCore({ core, rows, input }: Day, interpretation: Interpretation, structured: Structuring) {
  const { structuring: withLeftovers, leftovers } = placeLeftovers(structured, interpretation);
  const { structuring: refined, demoted } = refineHighlights(withLeftovers, interpretation);
  const structuring = scopeMemberActivity(refined, interpretation, input.authors);
  const output = resolveStructuring(structuring, interpretation, input.authors);
  const coreJson = buildCoreJson(core, rows, output, input.people, input);
  const stats = {
    ...coreStats(output, input),
    interpretation: interpretationStats(interpretation, input),
    // Left out of highlights, topics and progress_roadmap by the structurer, then placed by code.
    unplaced_core_items: leftovers,
    // Highlights demoted to topic/progress by refineHighlights (1-6 P1).
    demoted_highlights: demoted,
  };
  return { output, coreJson, stats, structuring };
}

const app = new Hono<Env>();

const requireToken: MiddlewareHandler<Env> = async (c, next) => {
  const token = c.env.FLUE_API_TOKEN;
  if (!token) return c.text("FLUE_API_TOKEN is not set", 500);
  return bearerAuth<Env>({ token })(c, next);
};

app.get("/", (c) => c.text("hello"));

app.use("/agents/*", requireToken);
app.use("/core/*", requireToken);
app.use("/report/*", requireToken);
app.use("/weekly/*", requireToken);

app.route("/agents/test", createAgentRouter(TestAgent));

// Generates a Daily Core and saves it as the next generation. `model` overrides each agent's model.
// Call 1 (CoreInterpreter) merges the day into core items; Call 2 runs CoreStructurer and CoreTagger
// in parallel. Tags/entities go into daily_core_items only (not core_json).
// Targets with pipeline_options.signals run SignalExtractor before Call 1.
app.post("/core/generate", async (c) => {
  const { dailyCoreId, model } = await c.req.json<{ dailyCoreId?: string; model?: string }>();
  if (!isUuid(dailyCoreId)) return c.json({ error: "dailyCoreId must be a uuid" }, 400);
  const db = supabase(c.env);
  if (!db) return c.text("Supabase secrets are not set", 500);
  const day = await loadDay(db, dailyCoreId);
  if (!day) return c.json({ error: "daily core not found" }, 404);
  const { coreRow, core, rows, input, body } = day;
  const inputStats = { ...input.counts, chars: body.length };

  const generationNo = core.last_generation_no + 1;
  const startedAt = new Date();
  const taxonomyPack = DEFAULT_TAXONOMY_VERSION;
  const [interpreterPrompt, structurerPrompt, taggerPrompt, extractorPrompt] = await resolvePrompts(c.env, [
    CORE_INTERPRETER_PROMPT,
    CORE_STRUCTURER_PROMPT,
    CORE_TAGGER_PROMPT,
    SIGNAL_EXTRACTOR_PROMPT,
  ]);
  const interpreter = promptData(interpreterPrompt, model);
  const structurer = promptData(structurerPrompt, model);
  const tagger = promptData(taggerPrompt, model);
  const extractor = day.signals ? promptData(extractorPrompt, model) : null;
  const promptVersion = [
    ...(extractor ? [extractorPrompt.version] : []),
    interpreterPrompt.version,
    structurerPrompt.version,
    taggerPrompt.version,
  ].join("+");
  const pipelineVersion = extractor ? `${PIPELINE_VERSION}+${SIGNAL_REFERENCE_VERSION}` : PIPELINE_VERSION;
  const models = [
    ...(extractor ? [extractor.model] : []),
    interpreter.model,
    structurer.model,
    tagger.model,
  ];
  const [generation] = await db<{ generation_id: string }>("daily_core_generations", {
    method: "POST",
    body: {
      daily_core_id: dailyCoreId,
      workspace_id: core.workspace_id,
      target_id: core.target_id,
      generation_no: generationNo,
      trigger: "manual",
      generation_status: "processing",
      input_source_data_ids: rows.map((row) => row.source_data_id),
      schema_version: CORE_SCHEMA_VERSION,
      // Updated to the pack version after a successful tagger call.
      taxonomy_version: TAXONOMY_NONE,
      prompt_version: promptVersion,
      pipeline_version: pipelineVersion,
      ...modelColumns(models),
      input_stats_json: inputStats,
      started_at: startedAt.toISOString(),
    },
  });
  const generationRow = `daily_core_generations?generation_id=eq.${generation.generation_id}`;
  await db(coreRow, {
    method: "PATCH",
    body: { last_generation_no: generationNo, last_attempt_at: startedAt.toISOString(), updated_at: startedAt.toISOString() },
  });

  const conversations: string[] = [];
  try {
    const call0 = extractor ? await runExtractor(day, extractor, conversations) : null;
    const call1 = await runInterpreter(day, interpreter, conversations, call0?.output);
    const interpretation = call1.output;
    const [call2, callTag] = await Promise.all([
      runStructurer(day, interpretation, structurer, conversations),
      runTagger(day, interpretation, tagger, conversations, taxonomyPack),
    ]);
    const { output, coreJson, stats, structuring } = assembleCore(day, interpretation, call2.output);
    const byConcept = indexTagging(
      callTag.output,
      interpretation.core_items.map((item) => item.concept_key),
      taxonomyPack,
    );
    const importance = Object.fromEntries(
      interpretation.core_items.map((item) => [item.concept_key, item.importance]),
    );
    // Items (1-2) + metrics (1-3) projection: a failed write must not fail the Core.
    const ids = { generationId: generation.generation_id, workspaceId: core.workspace_id };
    const itemRows = coreItemRows(coreJson, ids, { structuring, byConcept, importance });
    const metricRows = coreMetricRows(coreJson, ids);
    let projection: { items: number; metrics: number; tagged?: number; error?: string } = { items: 0, metrics: 0 };
    try {
      await db(`daily_core_items?generation_id=eq.${generation.generation_id}`, { method: "DELETE" });
      await db(`daily_core_metrics?generation_id=eq.${generation.generation_id}`, { method: "DELETE" });
      if (itemRows.length) await db("daily_core_items", { method: "POST", body: itemRows });
      if (metricRows.length) await db("daily_core_metrics", { method: "POST", body: metricRows });
      projection = {
        items: itemRows.length,
        metrics: metricRows.length,
        tagged: itemRows.filter((row) => (row.tags as string[]).length > 0 || !!(row.classifications_json as { primary?: string })?.primary)
          .length,
      };
    } catch (error) {
      projection = {
        items: 0,
        metrics: 0,
        error: error instanceof Error ? error.message.slice(0, 500) : String(error),
      };
    }
    const usage = {
      ...sumUsage(sumUsage(sumUsage(call0?.usage, call1.usage), call2.usage), callTag.usage),
      calls: {
        ...(call0 && { extractor: call0.usage }),
        interpretation: call1.usage,
        structuring: call2.usage,
        tagging: callTag.usage,
      },
    };
    const calls = {
      ...(call0 && { extractor: call0.metrics }),
      interpretation: call1.metrics,
      structuring: call2.metrics,
      tagging: callTag.metrics,
    };
    const agentOutputs = {
      ...(call0 && { signals: call0.output }),
      interpretation,
      structuring: call2.output,
      tagging: callTag.output,
      dropped_actors: call1.data.droppedActors?.at(-1) ?? [],
    };
    const taxonomyVersion = callTag.ok ? taxonomyPack : TAXONOMY_NONE;
    const finishedAt = new Date().toISOString();
    await db(generationRow, {
      method: "PATCH",
      body: {
        generation_status: "succeeded",
        quality_status: coreJson.quality.status,
        taxonomy_version: taxonomyVersion,
        agent_conversation_id: conversations[0],
        agent_output_json: agentOutputs,
        core_json: coreJson,
        token_usage_json: usage,
        processing_metrics_json: { elapsed_ms: Date.now() - startedAt.getTime(), calls },
        validation_json: { evidence_problems: evidenceProblems(output, input), stats, projection },
        finished_at: finishedAt,
      },
    });
    await db(coreRow, {
      method: "PATCH",
      body: {
        current_generation_no: generationNo,
        quality_status: coreJson.quality.status,
        last_generated_at: finishedAt,
        last_error_code: null,
        last_error_message: null,
        updated_at: finishedAt,
      },
    });
    return c.json({
      dailyCoreId,
      generationNo,
      status: "succeeded",
      pipelineVersion,
      promptVersion,
      taxonomyVersion,
      models,
      elapsedMs: Date.now() - startedAt.getTime(),
      usage,
      calls,
      stats,
      coreJson,
      input: body,
      agentOutputs,
    });
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
    const finishedAt = new Date().toISOString();
    await db(generationRow, {
      method: "PATCH",
      body: {
        generation_status: "failed",
        agent_conversation_id: conversations[0] ?? null,
        error_code: "generation_failed",
        error_message: message,
        processing_metrics_json: { elapsed_ms: Date.now() - startedAt.getTime(), conversations },
        finished_at: finishedAt,
      },
    });
    await db(coreRow, {
      method: "PATCH",
      body: { last_error_code: "generation_failed", last_error_message: message, updated_at: finishedAt },
    });
    return c.json({ dailyCoreId, generationNo, status: "failed", error: message }, 500);
  }
});

// Test only (flue/src/core-agent.run.ts): runs one Core agent on a saved day and returns its output with
// the input it read. Writes nothing to the DB. A later agent takes an earlier agent's output from the body:
// the interpreter reads raw lines plus optional signals, the structurer needs `interpretation`.
const CORE_AGENTS = ["extractor", "interpreter", "structurer"] as const;

app.post("/core/agent", async (c) => {
  const body = await c.req.json<{
    dailyCoreId?: string;
    agent?: string;
    model?: string;
    signals?: unknown;
    signalsMode?: SignalsMode;
    interpretation?: unknown;
  }>();
  const { dailyCoreId, agent, model } = body;
  if (body.signalsMode !== undefined && body.signalsMode !== "signals" && body.signalsMode !== "raw+signals") {
    return c.json({ error: "signalsMode must be signals or raw+signals" }, 400);
  }
  if (!isUuid(dailyCoreId)) return c.json({ error: "dailyCoreId must be a uuid" }, 400);
  if (!CORE_AGENTS.includes(agent as never)) return c.json({ error: `agent must be one of ${CORE_AGENTS.join(", ")}` }, 400);
  const signals = body.signals === undefined ? undefined : v.safeParse(v.array(Signal), body.signals);
  if (signals && !signals.success) return c.json({ error: "signals do not match Signal[]", issues: v.flatten(signals.issues) }, 400);
  const given = body.interpretation === undefined ? undefined : v.safeParse(Interpretation, body.interpretation);
  if (given && !given.success) {
    return c.json({ error: "interpretation does not match Interpretation", issues: v.flatten(given.issues) }, 400);
  }
  if (agent === "structurer" && !given) return c.json({ error: "structurer needs interpretation" }, 400);
  const db = supabase(c.env);
  if (!db) return c.text("Supabase secrets are not set", 500);
  const day = await loadDay(db, dailyCoreId);
  if (!day) return c.json({ error: "daily core not found" }, 404);
  const problems = given ? interpretationProblems(given.output, day.input) : [];
  if (problems.length) return c.json({ error: "interpretation does not fit this day", problems }, 400);

  const prompts = await resolvePrompts(c.env, [SIGNAL_EXTRACTOR_PROMPT, CORE_INTERPRETER_PROMPT, CORE_STRUCTURER_PROMPT]);
  const prompt = prompts[CORE_AGENTS.indexOf(agent as (typeof CORE_AGENTS)[number])];
  const data = promptData(prompt, model);
  const meta = {
    agent,
    dailyCoreId,
    coreDate: day.core.core_date,
    promptVersion: prompt.version,
    model: data.model,
    thinkingLevel: data.thinkingLevel,
    input: { body: day.body, authors: day.input.authors },
  };
  const startedAt = Date.now();
  const result = (call: { usage: unknown; metrics: unknown }, output: Record<string, unknown>) =>
    c.json({ status: "succeeded", ...meta, elapsedMs: Date.now() - startedAt, usage: call.usage, metrics: call.metrics, ...output });
  try {
    if (agent === "extractor") {
      const call = await runExtractor(day, data, []);
      return result(call, { hints: sharedIdentifiers(day.body), signals: call.output, signalsBody: signalsMessage(day, call.output) });
    }
    if (agent === "interpreter") {
      const prepared = interpreterInput(day.body, data.instructions, signals && signalsMessage(day, signals.output), body.signalsMode);
      const call = await runInterpreter(day, data, [], signals?.output, body.signalsMode);
      return result(call, {
        inputMode: prepared.mode,
        inputVersion: prepared.mode === "raw+signals" ? SIGNAL_REFERENCE_VERSION : prepared.mode,
        interpreterInput: prepared.body,
        interpreterInstructions: prepared.instructions,
        ...(signals && { signals: signals.output, signalsBody: signalsMessage(day, signals.output) }),
        stats: interpretationStats(call.output, day.input),
        interpretation: call.output,
        droppedActors: call.data.droppedActors?.at(-1) ?? [],
        review: call.data.review?.at(-1) ?? null,
      });
    }
    const interpretation = given!.output;
    const call = await runStructurer(day, interpretation, data, []);
    const { coreJson, stats } = assembleCore(day, interpretation, call.output);
    return result(call, { interpretation, structuring: call.output, stats, coreJson });
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
    return c.json({ status: "failed", ...meta, error: message }, 500);
  }
});

// Writes the Daily Report from the current Daily Core generation and saves it as the next
// daily_reports row. Days without activity get the code-rendered report and no model call.
// DailyReportFinalizer rewrites the writer's draft unless `finalize: false`; it is where later
// editing (tone and the like) goes. A given `draft` (a saved writer output for the same
// generation) replaces the writer call.
app.post("/report/generate", async (c) => {
  const { dailyCoreId, model, finalize = true, draft } = await c.req.json<{
    dailyCoreId?: string;
    model?: string;
    finalize?: boolean;
    draft?: unknown;
  }>();
  if (!isUuid(dailyCoreId)) return c.json({ error: "dailyCoreId must be a uuid" }, 400);
  const given = draft === undefined ? undefined : v.safeParse(ReportDraft, draft);
  if (given && !given.success) return c.json({ error: "draft does not match ReportDraft", issues: v.flatten(given.issues) }, 400);
  const db = supabase(c.env);
  if (!db) return c.text("Supabase secrets are not set", 500);

  const [core] = await db<{ workspace_id: string; target_id: string; current_generation_no: number | null }>(
    `daily_core_data?daily_core_id=eq.${dailyCoreId}&select=workspace_id,target_id,current_generation_no`,
  );
  if (!core) return c.json({ error: "daily core not found" }, 404);
  if (core.current_generation_no === null) return c.json({ error: "daily core has no current generation" }, 409);
  const generationNo = core.current_generation_no;
  const [generation] = await db<{ core_json: DailyCoreJson }>(
    `daily_core_generations?daily_core_id=eq.${dailyCoreId}&generation_no=eq.${generationNo}&select=core_json`,
  );
  if (!generation?.core_json) return c.json({ error: `generation ${generationNo} has no core_json` }, 409);
  const coreJson = generation.core_json;
  const empty = coreJson.quality.status === "empty";

  const evidence = draftEvidence(coreJson);
  const language = coreJson.meta.language;
  if (given && !empty) {
    const problems = draftProblems(given.output, evidence);
    if (problems.length) return c.json({ error: "draft does not fit this generation", problems }, 400);
  }

  // ponytail: report_no is max + 1 without a lock; a concurrent request fails on the unique index.
  const [last] = await db<{ report_no: number }>(
    `daily_reports?daily_core_id=eq.${dailyCoreId}&select=report_no&order=report_no.desc&limit=1`,
  );
  const reportNo = (last?.report_no ?? 0) + 1;
  const startedAt = new Date();
  const [report] = await db<{ report_id: string }>("daily_reports", {
    method: "POST",
    body: {
      daily_core_id: dailyCoreId,
      workspace_id: core.workspace_id,
      target_id: core.target_id,
      report_no: reportNo,
      core_generation_no: generationNo,
      report_status: "processing",
      language,
      format_version: REPORT_FORMAT_VERSION,
      started_at: startedAt.toISOString(),
    },
  });
  const reportRow = `daily_reports?report_id=eq.${report.report_id}`;
  const saved = { dailyCoreId, reportId: report.report_id, reportNo, generationNo };

  if (empty) {
    const rendered = renderDailyReport(coreJson);
    const finishedAt = new Date();
    await db(reportRow, {
      method: "PATCH",
      body: {
        report_status: "succeeded",
        ...rendered,
        processing_metrics_json: { elapsed_ms: finishedAt.getTime() - startedAt.getTime() },
        finished_at: finishedAt.toISOString(),
      },
    });
    return c.json({ ...saved, status: "succeeded", formatVersion: REPORT_FORMAT_VERSION, ...rendered });
  }

  const conversations: string[] = [];
  const [writerPrompt, finalizerPrompt] = await resolvePrompts(c.env, [DAILY_REPORT_WRITER_PROMPT, DAILY_REPORT_FINALIZER_PROMPT]);
  const writerData = promptData(writerPrompt, model);
  const finalizerData = promptData(finalizerPrompt, model);
  const models = [...(given ? [] : [writerData.model]), ...(finalize ? [finalizerData.model] : [])];
  try {
    const writer = given
      ? null
      : await runAgent<ReportDraft>(
          DailyReportWriter,
          "draft",
          writerInput(coreJson),
          { ...evidence, language, ...writerData },
          conversations,
        );
    const written = given?.output ?? writer!.output;
    // The finalizer only polishes: when it fails, the writer's draft goes out and the reason is kept.
    let finalizerError: string | undefined;
    const finalizer = finalize
      ? await runAgent<ReportDraft>(
          DailyReportFinalizer,
          "draft",
          finalizerInput(coreJson, written),
          { before: written, ...evidence, language, ...finalizerData },
          conversations,
        ).catch((error) => {
          finalizerError = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
          console.warn(`report ${reportNo}: finalizer failed, sending the writer draft: ${finalizerError}`);
          return null;
        })
      : null;
    const final = finalizer?.output ?? written;
    const rendered = renderDailyReport(coreJson, final);
    const promptVersion = [
      writer ? writerPrompt.version : "given-draft",
      ...(finalizer ? [finalizerPrompt.version] : []),
    ].join("+");
    const usage = {
      ...sumUsage(writer?.usage, finalizer?.usage),
      calls: { ...(writer && { writer: writer.usage }), ...(finalizer && { finalizer: finalizer.usage }) },
    };
    const calls = { ...(writer && { writer: writer.metrics }), ...(finalizer && { finalizer: finalizer.metrics }) };
    const stats = {
      ...draftStats(final, evidence),
      ...(finalizer && { revision: revisionStats(written, final) }),
      ...(finalizerError && { finalizer_error: finalizerError }),
    };
    const finishedAt = new Date();
    const elapsedMs = finishedAt.getTime() - startedAt.getTime();
    await db(reportRow, {
      method: "PATCH",
      body: {
        report_status: "succeeded",
        ...rendered,
        agent_conversation_id: conversations[0] ?? null,
        agent_output_json: { draft: final, ...(finalizer && { writer_draft: written }) },
        prompt_version: promptVersion,
        ...modelColumns(models),
        token_usage_json: usage,
        processing_metrics_json: { elapsed_ms: elapsedMs, calls },
        validation_json: { stats },
        finished_at: finishedAt.toISOString(),
      },
    });
    return c.json({
      ...saved,
      status: "succeeded",
      formatVersion: REPORT_FORMAT_VERSION,
      promptVersion,
      models,
      elapsedMs,
      usage,
      calls,
      stats,
      ...(finalizerError && { finalizerError }),
      ...(finalizer && { writerDraft: written }),
      draft: final,
      ...rendered,
    });
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
    const finishedAt = new Date();
    await db(reportRow, {
      method: "PATCH",
      body: {
        report_status: "failed",
        agent_conversation_id: conversations[0] ?? null,
        ...modelColumns(models),
        error_code: "report_failed",
        error_message: message,
        processing_metrics_json: { elapsed_ms: finishedAt.getTime() - startedAt.getTime(), conversations },
        finished_at: finishedAt.toISOString(),
      },
    });
    return c.json({ ...saved, status: "failed", error: message }, 500);
  }
});

// Groups the week's highlights that are the same work. No weekly row is written.
// Body: { targetId, from, to, model? }. from/to are inclusive YYYY-MM-DD.
app.post("/weekly/merge", async (c) => {
  const { targetId, from, to, model } = await c.req.json<{ targetId?: string; from?: string; to?: string; model?: string }>();
  if (!isUuid(targetId)) return c.json({ error: "targetId must be a uuid" }, 400);
  if (!from || !to || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    return c.json({ error: "from and to must be YYYY-MM-DD" }, 400);
  }
  const db = supabase(c.env);
  if (!db) return c.text("Supabase secrets are not set", 500);
  const week = await loadWeeklyInput(db, targetId, from, to);
  const items = mergeItems(week);
  const [prompt] = await resolvePrompts(c.env, [WEEKLY_MERGE_PROMPT]);
  const data = promptData(prompt, model);
  const startedAt = Date.now();
  try {
    const call = await runAgent<MergeGroups>(
      WeeklyMerge,
      "groups",
      mergeInput(week),
      { ids: items.map((item) => item.id), ...data },
      [],
    );
    const byId = new Map(items.map((item) => [item.id, item]));
    return c.json({
      status: "succeeded",
      promptVersion: prompt.version,
      model: data.model,
      elapsedMs: Date.now() - startedAt,
      usage: call.usage,
      rejections: call.metrics.rejections,
      groups: call.output.groups.map((group) => ({
        ids: group.ids,
        cites: group.ids.map((id) => byId.get(id)!),
      })),
    });
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
    return c.json({ status: "failed", error: message }, 500);
  }
});

// Writes the weekly opening, one paragraph per shown movement, and the closing.
// Body: { targetId, from, to, groups: [{ ids }], model? }. groups come from /weekly/merge.
app.post("/weekly/write", async (c) => {
  const body = await c.req.json<{ targetId?: string; from?: string; to?: string; model?: string; groups?: { ids?: string[] }[] }>();
  const { targetId, from, to, model, groups } = body;
  if (!isUuid(targetId)) return c.json({ error: "targetId must be a uuid" }, 400);
  if (!from || !to || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    return c.json({ error: "from and to must be YYYY-MM-DD" }, 400);
  }
  if (!groups?.length || groups.some((group) => !group.ids?.length || group.ids.some((id) => typeof id !== "string"))) {
    return c.json({ error: "groups must be { ids: string[] }[] from the merge" }, 400);
  }
  const db = supabase(c.env);
  if (!db) return c.text("Supabase secrets are not set", 500);
  const week = await loadWeeklyInput(db, targetId, from, to);
  const cited = groups.map((group) => ({ ids: group.ids! }));
  const [prompt] = await resolvePrompts(c.env, [WEEKLY_WRITER_PROMPT]);
  const data = promptData(prompt, model);
  const startedAt = Date.now();
  try {
    const call = await runAgent<WeeklyDraft>(WeeklyWriter, "report", weeklyWriterInput(week, cited), { week, groups: cited, ...data }, []);
    return c.json({
      status: "succeeded",
      promptVersion: prompt.version,
      model: data.model,
      elapsedMs: Date.now() - startedAt,
      usage: call.usage,
      rejections: call.metrics.rejections,
      report: call.output,
    });
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
    return c.json({ status: "failed", error: message }, 500);
  }
});

// Code groups the week's topic / progress items by tagger category; the model writes 1-2 sentences per category.
// Body: { targetId, from, to, model? }. Highlights are not input; they are the movements section.
app.post("/weekly/topics", async (c) => {
  const { targetId, from, to, model } = await c.req.json<{ targetId?: string; from?: string; to?: string; model?: string }>();
  if (!isUuid(targetId)) return c.json({ error: "targetId must be a uuid" }, 400);
  if (!from || !to || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    return c.json({ error: "from and to must be YYYY-MM-DD" }, 400);
  }
  const db = supabase(c.env);
  if (!db) return c.text("Supabase secrets are not set", 500);
  const week = await loadWeeklyInput(db, targetId, from, to);
  const items = topicItems(week);
  if (!items.length) return c.json({ status: "succeeded", categories: [] });
  const [prompt] = await resolvePrompts(c.env, [WEEKLY_TOPICS_PROMPT]);
  const data = promptData(prompt, model);
  const startedAt = Date.now();
  try {
    const call = await runAgent<TopicsDraft>(WeeklyTopics, "topics", topicsInput(week), { items, ...data }, []);
    return c.json({
      status: "succeeded",
      promptVersion: prompt.version,
      model: data.model,
      elapsedMs: Date.now() - startedAt,
      usage: call.usage,
      rejections: call.metrics.rejections,
      categories: call.output.categories,
    });
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
    return c.json({ status: "failed", error: message }, 500);
  }
});

// Merge + topics in parallel, then writer, render, and save one succeeded weekly_reports row.
// Body: { targetId, from, to, model? }. Returns { empty: true } without model calls when the week has no highlights.
app.post("/weekly/generate", async (c) => {
  const { targetId, from, to, model } = await c.req.json<{ targetId?: string; from?: string; to?: string; model?: string }>();
  if (!isUuid(targetId)) return c.json({ error: "targetId must be a uuid" }, 400);
  if (!from || !to || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
    return c.json({ error: "from and to must be YYYY-MM-DD with from <= to" }, 400);
  }
  const db = supabase(c.env);
  if (!db) return c.text("Supabase secrets are not set", 500);
  const [target] = await db<{ workspace_id: string }>(`targets?target_id=eq.${targetId}&select=workspace_id`);
  if (!target) return c.json({ error: "target not found" }, 404);

  const week = await loadWeeklyInput(db, targetId, from, to);
  const items = mergeItems(week);
  if (!items.length) return c.json({ status: "succeeded", empty: true, targetId, from, to });

  const startedAt = new Date();
  const conversations: string[] = [];
  const [mergePrompt, writerPrompt, topicsPrompt] = await resolvePrompts(c.env, [
    WEEKLY_MERGE_PROMPT,
    WEEKLY_WRITER_PROMPT,
    WEEKLY_TOPICS_PROMPT,
  ]);
  const mergeData = promptData(mergePrompt, model);
  const writerData = promptData(writerPrompt, model);
  const topicsData = promptData(topicsPrompt, model);

  try {
    const topicsList = topicItems(week);
    const [mergeCall, topicsCall] = await Promise.all([
      runAgent<MergeGroups>(WeeklyMerge, "groups", mergeInput(week), { ids: items.map((item) => item.id), ...mergeData }, conversations),
      topicsList.length
        ? runAgent<TopicsDraft>(WeeklyTopics, "topics", topicsInput(week), { items: topicsList, ...topicsData }, conversations)
        : Promise.resolve(null),
    ]);
    const groups = mergeCall.output.groups.map((group) => ({ ids: group.ids }));
    if (!groups.length) throw new Error("weekly merge returned no groups");
    const writerCall = await runAgent<WeeklyDraft>(
      WeeklyWriter,
      "report",
      weeklyWriterInput(week, groups),
      { week, groups, ...writerData },
      conversations,
    );

    const categories = topicsCall?.output.categories ?? [];
    const rendered = renderWeeklyReport(week, groups, writerCall.output, categories);
    const mailHtml = weeklyMailHtml(rendered.html);
    // ponytail: report_no is max + 1 without a lock; a concurrent request fails on the unique index.
    const [last] = await db<{ report_no: number }>(
      `weekly_reports?target_id=eq.${targetId}&week_from=eq.${from}&week_to=eq.${to}&select=report_no&order=report_no.desc&limit=1`,
    );
    const finishedAt = new Date();
    const elapsedMs = finishedAt.getTime() - startedAt.getTime();
    const record = weeklyReportInsert({
      workspaceId: target.workspace_id,
      week,
      reportNo: (last?.report_no ?? 0) + 1,
      rendered,
      groups,
      prose: writerCall.output,
      categories,
      promptVersions: [mergePrompt.version, writerPrompt.version, ...(topicsCall ? [topicsPrompt.version] : [])],
      models: [mergeData.model, writerData.model, ...(topicsCall ? [topicsData.model] : [])],
      usage: { merge: mergeCall.usage, writer: writerCall.usage, ...(topicsCall && { topics: topicsCall.usage }) },
      elapsedMs,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
    });
    const [report] = await db<{ report_id: string; report_no: number }>("weekly_reports", {
      method: "POST",
      body: { ...record, agent_conversation_id: conversations[0] ?? null },
    });
    const usage = sumUsage(sumUsage(mergeCall.usage, writerCall.usage), topicsCall?.usage);
    return c.json({
      status: "succeeded",
      empty: false,
      reportId: report.report_id,
      reportNo: report.report_no,
      from,
      to,
      subject: record.subject,
      markdown: rendered.markdown,
      html: rendered.html,
      mailHtml,
      elapsedMs,
      usage,
      groups: groups.length,
      entries: writerCall.output.entries.length,
      categories: categories.map((entry) => ({ key: entry.key, ids: entry.ids.length })),
    });
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
    return c.json({ status: "failed", error: message }, 500);
  }
});

export default app;
