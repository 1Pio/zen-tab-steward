import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { sha256Canonical } from "../dist/domain/digest.js";
import {
  crashDailyApply,
  dailySortEnv,
  executeRecovery,
  makeDailySortFixture,
  previewDailyPlan
} from "./daily-sort-support.mjs";

test("Receipt publication and recovery remain live beyond the former 4096-node lookup boundary", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const setup = [
    'import { lstat, opendir } from "node:fs/promises";',
    'import { applyArtifactLayout } from "./dist/apply-artifacts.js";',
    'import { sha256Canonical } from "./dist/domain/digest.js";',
    'import { initializeApplyUnfinishedIndex } from "./dist/apply-unfinished-store.js";',
    'import { initializeApplyStoreAccountingBaseline } from "./dist/apply-store-accounting.js";',
    'import {',
    '  beginApplyReceiptHistoryMigration,',
    '  buildApplyReceiptSummaryGeneration,',
    '  readApplyReceiptHistoryHead,',
    '  swapApplyReceiptHistoryHead,',
    '  withApplyReceiptHistoryMigration',
    '} from "./dist/apply-receipt-store.js";',
    `const profileId = ${JSON.stringify(plan.profileId)};`,
    'const layout = await applyArtifactLayout(profileId);',
    'const completedAt = "2020-01-01T00:00:00.000Z";',
    'const summaries = Array.from({ length: 4097 }, (_, index) => ({',
    '  id: `receipt:apply:00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`,',
    '  kind: "saved_plan", outcome: "blocked", planId: `historical:${index}:${"x".repeat(10_000)}`,',
    '  planDigest: sha256Canonical({ plan: index }), causalSourceReceiptId: null, causalSourceReceiptDigest: null, profileId, completedAt, operationCount: 1,',
    '  inversePlanReplayability: "none", receiptDigest: sha256Canonical({ receipt: index }),',
    '  fullReceiptAvailability: "archived_summary_only", archivedAt: completedAt',
    '})).reverse();',
    'await beginApplyReceiptHistoryMigration(layout, profileId);',
    'await withApplyReceiptHistoryMigration(layout, profileId, async (control) => {',
    '  const source = await readApplyReceiptHistoryHead(layout, profileId);',
    '  const target = await buildApplyReceiptSummaryGeneration(layout, profileId, summaries, control);',
    '  await swapApplyReceiptHistoryHead(layout, profileId, source.revision, target, control);',
    '});',
    'await initializeApplyUnfinishedIndex(layout, profileId);',
    'let baselineBytes = 0;',
    'let baselineEntries = 0;',
    'const measure = async (directory) => {',
    '  const handle = await opendir(directory);',
    '  try {',
    '    for await (const entry of handle) {',
    '      baselineEntries += 1;',
    '      const path = `${directory}/${entry.name}`;',
    '      const metadata = await lstat(path);',
    '      if (metadata.isDirectory()) await measure(path);',
    '      else baselineBytes += metadata.size;',
    '    }',
    '  } finally {',
    '    await handle.close().catch(() => undefined);',
    '  }',
    '};',
    'await measure(layout.root);',
    'await initializeApplyStoreAccountingBaseline(',
    '  layout, profileId, baselineBytes, baselineEntries, new Date(completedAt)',
    ');'
  ].join("\n");
  const seeded = spawnSync("node", ["--input-type=module", "--eval", setup], {
    cwd: process.cwd(), env, encoding: "utf8", timeout: 120_000
  });
  assert.equal(seeded.status, 0, `${seeded.stdout}\n${seeded.stderr}`);
  assert.equal(crashDailyApply(env, plan, "afterUnfinishedMarker", 58).status, 58);

  const memoryProbe = [
    'import { applyArtifactLayout } from "./dist/apply-artifacts.js";',
    'import { scanApplyReceiptSummaries } from "./dist/apply-receipt-store.js";',
    `const layout = await applyArtifactLayout(${JSON.stringify(plan.profileId)});`,
    `const result = await scanApplyReceiptSummaries(layout, ${JSON.stringify(plan.profileId)}, {`,
    '  maxEntries: 5000, retainNewest: 8',
    '});',
    'console.log(JSON.stringify({ count: result.summaryCount, retained: result.newest.length }));'
  ].join("\n");
  const boundedScan = spawnSync("node", [
    "--max-old-space-size=32", "--input-type=module", "--eval", memoryProbe
  // The heap is the limit under test. Node 24 collects garbage thousands of times in it, which takes a CI machine over 30 s.
  ], { cwd: process.cwd(), env, encoding: "utf8", timeout: 120_000 });
  assert.equal(boundedScan.status, 0, `${boundedScan.stdout}\n${boundedScan.stderr}`);
  assert.deepEqual(JSON.parse(boundedScan.stdout), { count: 4097, retained: 8 });

  const listed = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], {
    env, encoding: "utf8", timeout: 30_000
  });
  assert.equal(listed.status, 0, `${listed.stdout}\n${listed.stderr}`);
  const candidate = JSON.parse(listed.stdout).data.recoveries[0];
  const execute = executeRecovery(env, candidate);
  assert.equal(execute.status, 0, `${execute.stdout}\n${execute.stderr}`);
  const data = JSON.parse(execute.stdout).data;
  assert.equal(data.receipt.outcome, "interrupted");
  assert.deepEqual(JSON.parse(spawnSync(
    "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
  ).stdout).data.recoveries, []);
  const latest = spawnSync("node", ["dist/cli.js", "apply", "list", "--limit", "1", "--json"], {
    env, encoding: "utf8"
  });
  assert.equal(latest.status, 0, `${latest.stdout}\n${latest.stderr}`);
  assert.equal(JSON.parse(latest.stdout).data.receipts[0].id, data.receipt.id);
});
