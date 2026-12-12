"use agent";

import {
  useAgentFinish,
  useDataWriter,
  useInitialData,
  useModel,
  useResponseFinish,
  useTool,
} from "@flue/runtime";
import * as v from "valibot";
import { restoreCoreIds, Structuring, structuringProblems } from "../../daily-core.ts";
import { type AgentPrompt, DEFAULT_THINKING_LEVEL, ThinkingLevel } from "../../prompts.ts";

// Call 2: place core items into highlights / topics / progress. member_activity is filled by code later.
export const CORE_STRUCTURER_PROMPT: AgentPrompt = {
  agentKey: "core-structurer",
  version: "core-structurer-v1.1",
  model: "openai/gpt-6-luna",
  thinkingLevel: DEFAULT_THINKING_LEVEL,
  instructions: `You build a Daily Core: the structured record of one team's activity on one local day.
Later steps write the daily report and other content from it, so it keeps every piece of work.
The day was already read and merged into core items, one per event. You decide where each goes.

Input JSON: people (everyone who wrote that day), overview_candidate, and core_items with
concept_key, title, summary, importance (1-5), roles (candidate placements), status, progress,
and members (people who did the work).

Rules:
- Every entry lists core_item_ids: the concept_key values it is built from.
  Write title and summary only from those core items. Never add facts.
- Put each core item in exactly one entry of highlights, topics, or progress_roadmap.
  Never repeat a core item across or within these arrays, and never leave one out:
  importance decides the highlights and the order, not whether an item is kept.
  - highlights: the 3-5 most important outcomes or decisions of the day.
  - topics: discussions, decisions, requests, and coordination.
  - progress_roadmap: concrete work moving forward, such as tickets, PRs, and releases, with status.
  - Core items share one entry only when they are the same work (the same ticket, a follow-up,
    a cause and its fix), not because they share a theme or a person.
  - Within each array, put the most important entry first.
- Person names stay exactly as written in people and members. Do not translate or
  transliterate them. If a core item summary already uses another form, use the
  people or members spelling instead.
- Keep ticket/PR numbers and qualified list/sheet/document item numbers (e.g.
  "12月修正依頼表 No.21", not bare "No.21") as written in the core items.
- member_activity: leave this array empty. Code writes one entry per person from the
  core items they worked on.
- overview.summary: 2-4 sentences, refined from overview_candidate.
- item_key: kebab-case, unique within its array.`,
};

const SUBMIT = "submit_daily_core";

const InitialData = v.object({
  coreRefs: v.record(v.string(), v.array(v.string())),
  authors: v.record(v.string(), v.string()),
  people: v.array(v.string()),
  language: v.string(),
  model: v.string(),
  thinkingLevel: ThinkingLevel,
  instructions: v.string(),
});
type InitialData = v.InferOutput<typeof InitialData>;

export function CoreStructurer() {
  const { language, model, thinkingLevel, instructions, ...evidence }: InitialData = useInitialData();
  useModel(model, { thinkingLevel });
  const write = useDataWriter("structuring", { schema: Structuring });

  useTool({
    name: SUBMIT,
    description: "Submit the finished Daily Core. Call exactly once. Errors list what to fix.",
    input: Structuring,
    run({ data }) {
      // Wipe model member_activity; assembleCore rewrites it from owned core items.
      const output = restoreCoreIds({ ...data, member_activity: [] }, Object.keys(evidence.coreRefs));
      const problems = structuringProblems(output, evidence);
      if (problems.length) throw new Error(problems.join("\n"));
      write(output);
      return { output: "accepted", terminate: true };
    },
  });

  useAgentFinish(({ response, append }) => {
    if (response.toolCalls.some((call) => call.tool === SUBMIT && !call.isError)) return;
    append({
      kind: "signal",
      type: "missing_submission",
      body: `Call ${SUBMIT} with the Daily Core. Do not answer in plain text.`,
    });
  });

  useResponseFinish(({ response }) => ({ usage: response.usage, toolCalls: response.toolCalls }));

  return `${instructions.trim()}
- Write every human-readable text in language: ${language}.
- Finish by calling ${SUBMIT} once. Do not reply in plain text.`;
}

CoreStructurer.initialData = InitialData;
