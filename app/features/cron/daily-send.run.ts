// Run daily report pipeline for active targets (all active, or one by targetId).
// Usage: node --import tsx app/features/cron/daily-send.run.ts [targetId] [YYYY-MM-DD]
import "dotenv/config";
import { fetchAllActiveTargets } from "./api/data-fetching";
import { processTarget } from "./api/target-processing";

const [targetIdArg, dateArg] = process.argv.slice(2);
const targetId = targetIdArg?.trim() || process.env.DAILY_CORE_TARGET_ID?.trim() || undefined;
const coreDate = dateArg?.trim() || process.env.DAILY_CORE_DATE?.trim() || undefined;

if (coreDate && !/^\d{4}-\d{2}-\d{2}$/.test(coreDate)) {
  throw new Error(`Invalid coreDate (expected YYYY-MM-DD): ${coreDate}`);
}

const targets = (await fetchAllActiveTargets()).filter((t) => !targetId || t.target_id === targetId);
if (!targets.length) {
  throw new Error(targetId ? `Active target not found: ${targetId}` : "No active targets found");
}

let failed = 0;
for (const target of targets) {
  try {
    await processTarget(target, undefined, coreDate);
  } catch (error) {
    failed++;
    console.error(`Failed target ${target.display_name} (${target.target_id}):`, error);
  }
}

if (failed > 0) {
  console.error(`${failed}/${targets.length} target(s) failed`);
  process.exit(1);
}
