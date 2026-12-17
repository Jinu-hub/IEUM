// Run weekly report pipeline for active targets (all active, or one by targetId).
// Usage: node --import tsx app/features/cron/weekly-send.run.ts [targetId] [from] [to]
import "dotenv/config";
import resendClient from "~/core/lib/resend-client.server";
import adminClient from "~/core/lib/supa-admin-client.server";
import { claimWeeklyEdition, finishEdition } from "~/features/contents/db/mutations";
import { getSentWeeklyEdition } from "~/features/contents/db/queries";
import { generateWeeklyReport } from "~/features/daily-core/flue";
import { lastWeekInTimezone } from "~/features/daily-core/normalize";
import { fetchAllActiveTargets } from "./api/data-fetching";

const [targetIdArg, fromArg, toArg] = process.argv.slice(2);
const targetId = targetIdArg?.trim() || process.env.WEEKLY_TARGET_ID?.trim() || undefined;
const fromOverride = fromArg?.trim() || process.env.WEEKLY_FROM?.trim() || undefined;
const toOverride = toArg?.trim() || process.env.WEEKLY_TO?.trim() || undefined;
const forced = process.env.WEEKLY_MAIL_FORCE === "1";

// ponytail: test recipients mirror send-mails.tsx; switch to target recipients when send-mails.tsx switches.
const TEST_TO = "takefree.withu@gmail.com";
const TEST_BCC = "son@digitalsheep.co.jp";

if ((fromOverride && !toOverride) || (!fromOverride && toOverride)) {
  throw new Error("Both from and to are required when overriding week range");
}
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
if (fromOverride && toOverride && (!ISO_DATE.test(fromOverride) || !ISO_DATE.test(toOverride) || fromOverride > toOverride)) {
  throw new Error(`Invalid week range (expected YYYY-MM-DD with from <= to): ${fromOverride}..${toOverride}`);
}

const targets = (await fetchAllActiveTargets()).filter((t) => !targetId || t.target_id === targetId);
if (!targets.length) {
  throw new Error(targetId ? `Active target not found: ${targetId}` : "No active targets found");
}

let failed = 0;
for (const target of targets) {
  try {
    const { from, to } =
      fromOverride && toOverride ? { from: fromOverride, to: toOverride } : lastWeekInTimezone(target.timezone ?? "UTC");
    const periodKey = `${from}_${to}`;

    // Checked before calling Flue so a backup cron tick costs no model calls.
    if (!forced) {
      const sent = await getSentWeeklyEdition(adminClient, { targetId: target.target_id, periodKey });
      if (sent) {
        console.log(`Skipped ${target.display_name} (${from}..${to}): already ${sent.status} (edition ${sent.edition_id})`);
        continue;
      }
    }

    const generated = await generateWeeklyReport(target.target_id, from, to);
    if (generated.empty) {
      console.log(`Skipped ${target.display_name} (${from}..${to}): no highlights`);
      continue;
    }

    const edition = await claimWeeklyEdition(adminClient, {
      workspaceId: target.workspace_id,
      targetId: target.target_id,
      subject: generated.subject,
      htmlBody: generated.mailHtml,
      textBody: generated.markdown,
      statsJson: {
        to: TEST_TO,
        bcc: TEST_BCC,
        report_id: generated.reportId,
        range: `${from}..${to}`,
      },
      periodKey,
      weeklyReportId: generated.reportId,
      forced,
    });
    if (!edition) {
      console.log(`Skipped ${target.display_name} (${from}..${to}): claimed by concurrent run`);
      continue;
    }

    // A throw here would leave the claimed edition `sending` and block retries, so record as failed.
    let providerMessageId = "";
    let failureReason: string | null = null;
    try {
      const sendResult = await resendClient.emails.send({
        from: "IEUM <info@mail.linkverse.app>",
        to: TEST_TO,
        bcc: TEST_BCC,
        subject: generated.subject,
        html: generated.mailHtml,
      });
      if (sendResult.error || !sendResult.data?.id) {
        failureReason = sendResult.error?.message ?? "resend returned no email id";
      } else {
        providerMessageId = sendResult.data.id;
      }
    } catch (error) {
      failureReason = error instanceof Error ? error.message : String(error);
    }

    await finishEdition(adminClient, {
      editionId: edition.edition_id,
      status: failureReason ? "failed" : "delivered",
      providerMessageId,
      failureReason,
      sentAt: new Date().toISOString(),
    });
    if (failureReason) throw new Error(failureReason);

    console.log(
      JSON.stringify({
        target: target.display_name,
        range: `${from}..${to}`,
        reportId: generated.reportId,
        reportNo: generated.reportNo,
        editionId: edition.edition_id,
        elapsedMs: generated.elapsedMs,
        cost: generated.usage?.cost?.total ?? 0,
      }),
    );
  } catch (error) {
    failed++;
    console.error(`Failed target ${target.display_name} (${target.target_id}):`, error);
  }
}

if (failed > 0) {
  console.error(`${failed}/${targets.length} target(s) failed`);
  process.exit(1);
}
