import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFile, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { readJsonLz4, writeJsonLz4 } from "../dist/mozlz4.js";
import {
  assertExactApplyStoreAccounting,
  crashApplyRecovery,
  crashDailyApply,
  dailySortEnv,
  executeRecovery,
  failApplyRecovery,
  failDailyApplyAtHook,
  makeDailySortFixture,
  previewDailyPlan,
  snapshotFileTree
} from "./daily-sort-support.mjs";

test("pre-durability failure after an accepted swap stays unfinished until residue-bound recovery", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const before = await readFile(fixture.sessionPath);
  const failed = failDailyApplyAtHook(env, plan, "afterRename");
  assert.notEqual(failed.status, 0, `${failed.stdout}\n${failed.stderr}`);
  assert.match(failed.stderr, /commit outcome is uncertain|requires zts apply recover/iu);
  assert.notDeepEqual(await readFile(fixture.sessionPath), before);

  const tree = await snapshotFileTree(fixture.stateDir);
  assert.equal(Object.keys(tree).some((path) => path.includes("/receipts/") && path.endsWith(".json")), false);
  assert.equal(Object.keys(tree).some((path) => path.includes("/unfinished/") && path.endsWith(".json") && !path.endsWith("index.json")), true);
  assert.equal((await readdir(fixture.profilePath)).filter((entry) => entry.endsWith(".jsonlz4.tmp")).length, 1);

  const listed = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(listed.status, 0, `${listed.stdout}\n${listed.stderr}`);
  const candidate = JSON.parse(listed.stdout).data.recoveries[0];
  assert.equal(candidate.classification, "planned_after_present");
  assert.ok(candidate.atomicResidue);
  assert.equal(candidate.terminalReceipt, null);

  const execute = executeRecovery(env, candidate);
  assert.equal(execute.status, 0, `${execute.stdout}\n${execute.stderr}`);
  const recovered = JSON.parse(execute.stdout).data;
  assert.equal(recovered.receipt.outcome, "applied");
  assert.equal(recovered.receipt.mutationAttempted, true);
  assert.equal(recovered.receipt.netChanged, true);
  assert.ok(recovered.receipt.inversePlanArtifact);
  assert.ok(recovered.receipt.operations.every((operation) => operation.status === "verified"));
  assert.equal(recovered.sessionMutated, false);
  assert.equal((await readdir(fixture.profilePath)).some((entry) => entry.endsWith(".jsonlz4.tmp")), false);

  const undo = spawnSync("node", ["dist/cli.js", "undo", recovered.receipt.id, "--preview", "--json"], {
    env, encoding: "utf8"
  });
  assert.equal(undo.status, 0, `${undo.stdout}\n${undo.stderr}`);
  assert.equal(JSON.parse(undo.stdout).data.inspection.eligible, true);
});

test("final directory-sync failure without residue stays unfinished until exact after-state recovery", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const before = await readFile(fixture.sessionPath);
  const failed = failDailyApplyAtHook(env, plan, "beforeFinalDirectorySync");
  assert.notEqual(failed.status, 0, `${failed.stdout}\n${failed.stderr}`);
  assert.match(failed.stderr, /commit outcome is uncertain|requires zts apply recover/iu);
  assert.notDeepEqual(await readFile(fixture.sessionPath), before);
  assert.equal((await readdir(fixture.profilePath)).some((entry) => entry.endsWith(".jsonlz4.tmp")), false);

  const tree = await snapshotFileTree(fixture.stateDir);
  assert.equal(Object.keys(tree).some((path) => path.includes("/receipts/") && path.endsWith(".json")), false);
  assert.equal(Object.keys(tree).some((path) => path.includes("/unfinished/") && path.endsWith(".json") && !path.endsWith("index.json")), true);

  const listed = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(listed.status, 0, `${listed.stdout}\n${listed.stderr}`);
  const candidate = JSON.parse(listed.stdout).data.recoveries[0];
  assert.equal(candidate.classification, "planned_after_present");
  assert.equal(candidate.atomicResidue, null);
  assert.equal(candidate.terminalReceipt, null);

  const execute = executeRecovery(env, candidate);
  assert.equal(execute.status, 0, `${execute.stdout}\n${execute.stderr}`);
  const recovered = JSON.parse(execute.stdout).data;
  assert.equal(recovered.receipt.outcome, "applied");
  assert.equal(recovered.receipt.mutationAttempted, true);
  assert.equal(recovered.receipt.netChanged, true);
  assert.ok(recovered.receipt.inversePlanArtifact);
  assert.ok(recovered.receipt.operations.every((operation) => operation.status === "verified"));
  assert.equal(recovered.sessionMutated, false);
  assert.deepEqual(JSON.parse(spawnSync(
    "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
  ).stdout).data.recoveries, []);
});

test("hard-crash recovery is inspect-first, finalizes an exact Receipt, and releases only its stale lock", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const preview = spawnSync(
    "node",
    ["dist/cli.js", "sort", "--all", "--engine", "rules", "--preview", "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  const plan = JSON.parse(preview.stdout).data.plan;
  const crashScript = [
    'import { discoverProfileContext } from "./dist/profile.js";',
    'import { loadStoredPlan } from "./dist/plans.js";',
    'import { applyStoredPlanClosedSession } from "./dist/apply-transaction.js";',
    "const context = await discoverProfileContext();",
    `const stored = await loadStoredPlan(context.profile.id, ${JSON.stringify(plan.id)});`,
    "await applyStoredPlanClosedSession(context, stored, {",
    `  expectedDigest: ${JSON.stringify(plan.digest)},`,
    '  command: "fixture hard crash after commit",',
    "  afterCommit: () => process.exit(86)",
    "});"
  ].join("\n");
  const crashed = spawnSync("node", ["--input-type=module", "--eval", crashScript], {
    cwd: process.cwd(),
    env,
    encoding: "utf8"
  });
  assert.equal(crashed.status, 86, `${crashed.stdout}\n${crashed.stderr}`);
  const committedSession = await readFile(fixture.sessionPath);

  const beforeListTree = await snapshotFileTree(fixture.stateDir);
  const list = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(list.status, 0, `${list.stdout}\n${list.stderr}`);
  const listJson = JSON.parse(list.stdout);
  assert.equal(listJson.data.recoveries.length, 1);
  const recovery = listJson.data.recoveries[0];
  assert.equal(recovery.classification, "planned_after_present");
  assert.equal(recovery.lock.status, "stale");
  assert.equal(recovery.terminalReceipt, null);
  assert.deepEqual(await snapshotFileTree(fixture.stateDir), beforeListTree);
  assert.deepEqual(await readFile(fixture.sessionPath), committedSession);

  const inspect = spawnSync(
    "node",
    ["dist/cli.js", "apply", "recover", recovery.transactionId, "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(inspect.status, 0, `${inspect.stdout}\n${inspect.stderr}`);
  const inspectJson = JSON.parse(inspect.stdout);
  assert.equal(inspectJson.ok, true);
  assert.equal(inspectJson.data.inspection.recoverable, true);
  assert.equal(inspectJson.blockers.length, 0);
  assert.match(inspectJson.suggestedNextCommands[0], /--expect-recovery-digest sha256:/);
  assert.deepEqual(await snapshotFileTree(fixture.stateDir), beforeListTree);

  const missingDigest = spawnSync(
    "node",
    ["dist/cli.js", "apply", "recover", recovery.transactionId, "--yes", "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(missingDigest.status, 2, `${missingDigest.stdout}\n${missingDigest.stderr}`);
  assert.match(JSON.parse(missingDigest.stdout).blockers.join("\n"), /requires --expect-recovery-digest/);
  assert.deepEqual(await snapshotFileTree(fixture.stateDir), beforeListTree);

  const wrongDigest = spawnSync(
    "node",
    [
      "dist/cli.js",
      "apply",
      "recover",
      recovery.transactionId,
      "--yes",
      "--expect-recovery-digest",
      `sha256:${"0".repeat(64)}`,
      "--json"
    ],
    { env, encoding: "utf8" }
  );
  assert.equal(wrongDigest.status, 2, `${wrongDigest.stdout}\n${wrongDigest.stderr}`);
  assert.match(JSON.parse(wrongDigest.stdout).blockers.join("\n"), /does not match current inspection/);
  assert.deepEqual(await snapshotFileTree(fixture.stateDir), beforeListTree);

  const execute = spawnSync(
    "node",
    [
      "dist/cli.js",
      "apply",
      "recover",
      recovery.transactionId,
      "--yes",
      "--expect-recovery-digest",
      recovery.recoveryRevision,
      "--json"
    ],
    { env, encoding: "utf8" }
  );
  assert.equal(execute.status, 0, `${execute.stdout}\n${execute.stderr}`);
  const executeJson = JSON.parse(execute.stdout);
  assert.equal(executeJson.ok, true);
  assert.equal(executeJson.data.recoveryRecorded, true);
  assert.equal(executeJson.data.sessionMutated, false);
  assert.equal(executeJson.data.staleLockReleased, true);
  assert.equal(executeJson.data.receipt.outcome, "applied");
  assert.equal(executeJson.data.receipt.mutationAttempted, true);
  assert.equal(executeJson.data.receipt.netChanged, true);
  assert.ok(executeJson.data.receipt.operations.every((operation) => operation.status === "verified"));
  assert.deepEqual(await readFile(fixture.sessionPath), committedSession);

  const after = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(after.status, 0, `${after.stdout}\n${after.stderr}`);
  assert.equal(JSON.parse(after.stdout).data.recoveries.length, 0);
  assert.deepEqual(await readdir(join(fixture.stateDir, "locks")), []);

  const repeated = spawnSync(
    "node",
    [
      "dist/cli.js",
      "apply",
      "recover",
      recovery.transactionId,
      "--yes",
      "--expect-recovery-digest",
      JSON.parse(spawnSync(
        "node",
        ["dist/cli.js", "apply", "recover", recovery.transactionId, "--json"],
        { env, encoding: "utf8" }
      ).stdout).data.inspection.recoveryRevision,
      "--json"
    ],
    { env, encoding: "utf8" }
  );
  assert.equal(repeated.status, 0, `${repeated.stdout}\n${repeated.stderr}`);
  const repeatedJson = JSON.parse(repeated.stdout);
  assert.equal(repeatedJson.data.alreadyComplete, true);
  assert.equal(repeatedJson.data.receipt.id, executeJson.data.receipt.id);
});

test("hard-crash recovery refuses applied classification after config-derived Protection drift", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  assert.equal(crashDailyApply(env, plan, "afterCommit", 86).status, 86);
  const committedSession = await readFile(fixture.sessionPath);

  const config = await readFile(fixture.configPath, "utf8");
  assert.match(config, /never_move = \[\]/u);
  await writeFile(
    fixture.configPath,
    config.replace('never_move = []', 'never_move = ["github.com"]'),
    { mode: 0o600 }
  );

  const list = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(list.status, 0, `${list.stdout}\n${list.stderr}`);
  const candidate = JSON.parse(list.stdout).data.recoveries[0];
  assert.equal(candidate.classification, "planned_after_present");

  const execute = executeRecovery(env, candidate);
  assert.equal(execute.status, 0, `${execute.stdout}\n${execute.stderr}`);
  const data = JSON.parse(execute.stdout).data;
  assert.equal(data.receipt.outcome, "interrupted");
  assert.equal(data.receipt.afterSnapshotRevision, null);
  assert.equal(data.receipt.inversePlanArtifact, null);
  assert.equal(data.receipt.issues[0].code, "hard_crash_state_uncertain");
  assert.deepEqual(await readFile(fixture.sessionPath), committedSession);
});

test("hard crash before rename recovers as not attempted without changing the session", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const preview = spawnSync(
    "node",
    ["dist/cli.js", "sort", "--all", "--engine", "rules", "--preview", "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  const plan = JSON.parse(preview.stdout).data.plan;
  const before = await readFile(fixture.sessionPath);
  const crashScript = [
    'import { discoverProfileContext } from "./dist/profile.js";',
    'import { loadStoredPlan } from "./dist/plans.js";',
    'import { applyStoredPlanClosedSession } from "./dist/apply-transaction.js";',
    "const context = await discoverProfileContext();",
    `const stored = await loadStoredPlan(context.profile.id, ${JSON.stringify(plan.id)});`,
    "await applyStoredPlanClosedSession(context, stored, {",
    `  expectedDigest: ${JSON.stringify(plan.digest)},`,
    '  command: "fixture hard crash before rename",',
    "  beforeCommit: () => process.exit(85)",
    "});"
  ].join("\n");
  const crashed = spawnSync("node", ["--input-type=module", "--eval", crashScript], {
    cwd: process.cwd(),
    env,
    encoding: "utf8"
  });
  assert.equal(crashed.status, 85, `${crashed.stdout}\n${crashed.stderr}`);
  assert.deepEqual(await readFile(fixture.sessionPath), before);
  const preparedTemps = (await readdir(fixture.profilePath)).filter((entry) => entry.endsWith(".jsonlz4.tmp"));
  assert.equal(preparedTemps.length, 1);
  assert.equal((await stat(join(fixture.profilePath, preparedTemps[0]))).mode & 0o777, 0o600);

  const list = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(list.status, 0, `${list.stdout}\n${list.stderr}`);
  const candidate = JSON.parse(list.stdout).data.recoveries[0];
  assert.equal(candidate.journalStage, "write_prepared");
  assert.equal(candidate.classification, "before_state_present");
  assert.equal(candidate.lock.status, "stale");

  const afterPreserve = crashApplyRecovery(env, candidate, "afterTemporaryPreserved", 83);
  assert.equal(afterPreserve.status, 83, `${afterPreserve.stdout}\n${afterPreserve.stderr}`);
  assert.equal((await readdir(fixture.profilePath)).some((entry) => entry.endsWith(".jsonlz4.tmp")), true);
  const preservedList = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(preservedList.status, 0, `${preservedList.stdout}\n${preservedList.stderr}`);
  const preserved = JSON.parse(preservedList.stdout).data.recoveries[0];
  assert.equal(preserved.journalStage, "recovery_temporary_preserved");

  const afterUnlink = crashApplyRecovery(env, preserved, "afterTemporaryUnlinked", 82);
  assert.equal(afterUnlink.status, 82, `${afterUnlink.stdout}\n${afterUnlink.stderr}`);
  assert.equal((await readdir(fixture.profilePath)).some((entry) => entry.endsWith(".jsonlz4.tmp")), false);
  const unlinkedList = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(unlinkedList.status, 0, `${unlinkedList.stdout}\n${unlinkedList.stderr}`);
  const unlinked = JSON.parse(unlinkedList.stdout).data.recoveries[0];
  assert.equal(unlinked.journalStage, "recovery_temporary_preserved");

  const execute = spawnSync(
    "node",
    [
      "dist/cli.js",
      "apply",
      "recover",
      unlinked.transactionId,
      "--yes",
      "--expect-recovery-digest",
      unlinked.recoveryRevision,
      "--json"
    ],
    { env, encoding: "utf8" }
  );
  assert.equal(execute.status, 0, `${execute.stdout}\n${execute.stderr}`);
  const executeData = JSON.parse(execute.stdout).data;
  const receipt = executeData.receipt;
  assert.equal(receipt.outcome, "interrupted");
  assert.equal(receipt.mutationAttempted, false);
  assert.equal(receipt.netChanged, false);
  assert.ok(receipt.operations.every((operation) => operation.status === "not_attempted"));
  assert.ok(executeData.artifacts.some((artifact) => artifact.kind === "prepared_image"));
  assert.equal((await readdir(fixture.profilePath)).some((entry) => entry.endsWith(".jsonlz4.tmp")), false);
  assert.deepEqual(await readFile(fixture.sessionPath), before);
  assert.deepEqual(await readdir(join(fixture.stateDir, "locks")), []);
});

test("crash after write intent but before temp creation is recoverable without orphan state", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const before = await readFile(fixture.sessionPath);
  assert.equal(crashDailyApply(env, plan, "afterWriteIntent", 81).status, 81);
  assert.deepEqual(await readFile(fixture.sessionPath), before);
  assert.equal((await readdir(fixture.profilePath)).some((entry) => entry.endsWith(".jsonlz4.tmp")), false);

  const list = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(list.status, 0, `${list.stdout}\n${list.stderr}`);
  const candidate = JSON.parse(list.stdout).data.recoveries[0];
  assert.equal(candidate.journalStage, "write_prepared");
  assert.equal(candidate.classification, "before_state_present");
  const execute = executeRecovery(env, candidate);
  assert.equal(execute.status, 0, `${execute.stdout}\n${execute.stderr}`);
  const data = JSON.parse(execute.stdout).data;
  assert.equal(data.receipt.mutationAttempted, false);
  assert.equal(data.artifacts.some((artifact) => artifact.kind.startsWith("prepared_")), false);
  assert.deepEqual(await readFile(fixture.sessionPath), before);
});

test("crash during temp creation preserves an incomplete fragment before cleanup", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const before = await readFile(fixture.sessionPath);
  assert.equal(crashDailyApply(env, plan, "afterTemporaryCreated", 80).status, 80);
  assert.deepEqual(await readFile(fixture.sessionPath), before);
  assert.equal((await readdir(fixture.profilePath)).filter((entry) => entry.endsWith(".jsonlz4.tmp")).length, 1);

  const list = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(list.status, 0, `${list.stdout}\n${list.stderr}`);
  const execute = executeRecovery(env, JSON.parse(list.stdout).data.recoveries[0]);
  assert.equal(execute.status, 0, `${execute.stdout}\n${execute.stderr}`);
  const data = JSON.parse(execute.stdout).data;
  assert.equal(data.receipt.mutationAttempted, false);
  assert.ok(data.artifacts.some((artifact) => artifact.kind === "prepared_fragment"));
  assert.equal((await readdir(fixture.profilePath)).some((entry) => entry.endsWith(".jsonlz4.tmp")), false);
  assert.deepEqual(await readFile(fixture.sessionPath), before);
});

test("hard-crash recovery refuses while Zen may own the Profile and preserves the stale lock", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const preview = spawnSync(
    "node",
    ["dist/cli.js", "sort", "--all", "--engine", "rules", "--preview", "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  const plan = JSON.parse(preview.stdout).data.plan;
  const crashScript = [
    'import { discoverProfileContext } from "./dist/profile.js";',
    'import { loadStoredPlan } from "./dist/plans.js";',
    'import { applyStoredPlanClosedSession } from "./dist/apply-transaction.js";',
    "const context = await discoverProfileContext();",
    `const stored = await loadStoredPlan(context.profile.id, ${JSON.stringify(plan.id)});`,
    "await applyStoredPlanClosedSession(context, stored, {",
    `  expectedDigest: ${JSON.stringify(plan.digest)},`,
    '  command: "fixture crash before Zen restart",',
    "  afterCommit: () => process.exit(84)",
    "});"
  ].join("\n");
  const crashed = spawnSync("node", ["--input-type=module", "--eval", crashScript], {
    cwd: process.cwd(), env, encoding: "utf8"
  });
  assert.equal(crashed.status, 84, `${crashed.stdout}\n${crashed.stderr}`);
  await writeFile(
    join(fixture.binDir, "ps"),
    `#!/bin/sh\nprintf '%s\\n' '4242 /Applications/Zen.app/Contents/MacOS/zen --profile ${fixture.profilePath}'\n`
  );
  const before = await snapshotFileTree(fixture.stateDir);
  const list = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(list.status, 0, `${list.stdout}\n${list.stderr}`);
  const candidate = JSON.parse(list.stdout).data.recoveries[0];
  assert.equal(candidate.classification, "blocked_zen_running");
  assert.equal(candidate.lock.status, "stale");
  assert.equal(candidate.recoverable, false);
  assert.deepEqual(await snapshotFileTree(fixture.stateDir), before);

  const execute = spawnSync(
    "node",
    [
      "dist/cli.js",
      "apply",
      "recover",
      candidate.transactionId,
      "--yes",
      "--expect-recovery-digest",
      candidate.recoveryRevision,
      "--json"
    ],
    { env, encoding: "utf8" }
  );
  assert.equal(execute.status, 2, `${execute.stdout}\n${execute.stderr}`);
  assert.match(JSON.parse(execute.stdout).blockers.join("\n"), /requires Zen to be closed/);
  assert.deepEqual(await snapshotFileTree(fixture.stateDir), before);
  assert.equal((await readdir(join(fixture.stateDir, "locks"))).length, 1);
});

test("exact prepared residue proves external Drift happened before commit and records Operations not attempted", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  assert.equal(crashDailyApply(env, plan, "beforeCommit", 81).status, 81);
  const drifted = await readJsonLz4(fixture.sessionPath);
  drifted.externalDriftMarker = "changed outside zts before commit proof";
  await writeJsonLz4(fixture.sessionPath, drifted);
  const driftedBytes = await readFile(fixture.sessionPath);

  const list = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(list.status, 0, `${list.stdout}\n${list.stderr}`);
  const candidate = JSON.parse(list.stdout).data.recoveries[0];
  assert.equal(candidate.classification, "external_drift");
  assert.equal(candidate.recoverable, true);
  assert.deepEqual(candidate.blockers, []);

  const execute = executeRecovery(env, candidate);
  assert.equal(execute.status, 0, `${execute.stdout}\n${execute.stderr}`);
  const data = JSON.parse(execute.stdout).data;
  assert.equal(data.receipt.outcome, "interrupted");
  assert.equal(data.receipt.mutationAttempted, false);
  assert.equal(data.receipt.netChanged, false);
  assert.equal(data.receipt.issues[0].code, "hard_crash_external_drift_before_commit");
  assert.ok(data.receipt.operations.every((operation) =>
    operation.status === "not_attempted"
    && operation.issueCodes.includes("hard_crash_external_drift_before_commit")
  ));
  assert.deepEqual(await readFile(fixture.sessionPath), driftedBytes);
  assert.equal((await readdir(join(fixture.stateDir, "locks"))).length, 0);
});

test("a crash after inverse publication remains a before-state recovery with no Receipt-bound inverse", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const before = await readFile(fixture.sessionPath);
  assert.equal(crashDailyApply(env, plan, "beforeCommit", 82).status, 82);

  const list = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], {
    env,
    encoding: "utf8"
  });
  assert.equal(list.status, 0, `${list.stdout}\n${list.stderr}`);
  const candidate = JSON.parse(list.stdout).data.recoveries[0];
  assert.equal(candidate.classification, "before_state_present");
  assert.equal(candidate.recoverable, true);
  const journal = JSON.parse(await readFile(candidate.journalPath, "utf8"));
  const preflight = journal.history.find((entry) => entry.stage === "preflight_ok");
  assert.ok(preflight?.evidence.inversePlanArtifact);
  const inversePath = Object.keys(await snapshotFileTree(fixture.stateDir)).find((path) =>
    path.endsWith(`/inverse-plans/${preflight.evidence.inversePlanArtifact.digest.slice("sha256:".length)}.json`)
  );
  assert.ok(inversePath);

  const execute = executeRecovery(env, candidate);
  assert.equal(execute.status, 0, `${execute.stdout}\n${execute.stderr}`);
  const data = JSON.parse(execute.stdout).data;
  assert.equal(data.receipt.outcome, "interrupted");
  assert.equal(data.receipt.mutationAttempted, false);
  assert.equal(data.receipt.inversePlanArtifact, null);
  assert.ok(data.artifacts.some((artifact) =>
    artifact.kind === "inverse_plan"
    && artifact.id === preflight.evidence.inversePlanArtifact.id
    && artifact.digest === preflight.evidence.inversePlanArtifact.digest
  ));
  assert.deepEqual(await readFile(fixture.sessionPath), before);
});

test("recovery records unknown operation results after proven commit plus external Drift", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  assert.equal(crashDailyApply(env, plan, "afterCommit", 80).status, 80);
  const drifted = await readJsonLz4(fixture.sessionPath);
  drifted.externalDriftMarker = "changed outside zts after commit";
  await writeJsonLz4(fixture.sessionPath, drifted);
  const driftedBytes = await readFile(fixture.sessionPath);

  const list = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(list.status, 0, `${list.stdout}\n${list.stderr}`);
  const candidate = JSON.parse(list.stdout).data.recoveries[0];
  assert.equal(candidate.classification, "external_drift");
  assert.equal(candidate.recoverable, true);

  const execute = executeRecovery(env, candidate);
  assert.equal(execute.status, 0, `${execute.stdout}\n${execute.stderr}`);
  const data = JSON.parse(execute.stdout).data;
  assert.equal(data.receipt.outcome, "interrupted");
  assert.equal(data.receipt.mutationAttempted, true);
  assert.equal(data.receipt.netChanged, null);
  assert.ok(data.receipt.operations.every((operation) =>
    operation.status === "failed"
    && operation.netChanged === null
    && operation.issueCodes.includes("hard_crash_external_drift")
  ));
  assert.equal(data.staleLockReleased, true);
  assert.deepEqual(await readFile(fixture.sessionPath), driftedBytes);
});

test("a dead recovery claim is superseded without duplicating its terminal Receipt", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  assert.equal(crashDailyApply(env, plan, "afterCommit", 79).status, 79);
  const initialList = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(initialList.status, 0, `${initialList.stdout}\n${initialList.stderr}`);
  const initial = JSON.parse(initialList.stdout).data.recoveries[0];
  const recoveryCrashScript = [
    'import { discoverProfileContext } from "./dist/profile.js";',
    'import { recoverApplyTransaction } from "./dist/apply-recovery.js";',
    "const context = await discoverProfileContext();",
    `await recoverApplyTransaction(context, ${JSON.stringify(initial.transactionId)}, {`,
    `  expectedRecoveryRevision: ${JSON.stringify(initial.recoveryRevision)},`,
    "  afterReceipt: () => process.exit(78)",
    "});"
  ].join("\n");
  const recoveryCrash = spawnSync("node", ["--input-type=module", "--eval", recoveryCrashScript], {
    cwd: process.cwd(), env, encoding: "utf8"
  });
  assert.equal(recoveryCrash.status, 78, `${recoveryCrash.stdout}\n${recoveryCrash.stderr}`);

  const afterCrash = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(afterCrash.status, 0, `${afterCrash.stdout}\n${afterCrash.stderr}`);
  const candidate = JSON.parse(afterCrash.stdout).data.recoveries[0];
  assert.equal(candidate.terminalReceipt.outcome, "applied");
  assert.equal(candidate.terminalReceipt.control.exclusiveControlReleased, "verified");
  assert.equal(candidate.lock.status, "absent");
  assert.equal(candidate.recoveryClaim.status, "stale");
  assert.equal(candidate.recoverable, true);

  const releaseWitness = join(fixture.temp, "terminal-recovery-release.json");
  const finalizeScript = [
    'import { writeFile } from "node:fs/promises";',
    'import { join } from "node:path";',
    'import { discoverProfileContext } from "./dist/profile.js";',
    'import { recoverApplyTransaction } from "./dist/apply-recovery.js";',
    'import { acquireExclusiveFileControl } from "./dist/exclusive-control.js";',
    'import { inspectProfileTransactionLock } from "./dist/profile-lock.js";',
    "const context = await discoverProfileContext();",
    `const result = await recoverApplyTransaction(context, ${JSON.stringify(candidate.transactionId)}, {`,
    `  expectedRecoveryRevision: ${JSON.stringify(candidate.recoveryRevision)},`,
    "  afterControlReleased: async () => {",
    '    const native = await acquireExclusiveFileControl(join(context.profile.path, ".parentlock"), "terminal recovery release witness", { timeoutSeconds: 0, fileKind: "native_profile" });',
    "    await native.release();",
    "    const ztsLock = await inspectProfileTransactionLock(context.profile);",
    '    if (ztsLock.status !== "absent") throw new Error(`zts Profile lock remained ${ztsLock.status}`);',
    `    await writeFile(${JSON.stringify(releaseWitness)}, JSON.stringify({ nativeAvailable: true, ztsLock: ztsLock.status }));`,
    "  }",
    "});",
    "process.stdout.write(JSON.stringify(result));"
  ].join("\n");
  const execute = spawnSync("node", ["--input-type=module", "--eval", finalizeScript], {
    cwd: process.cwd(), env, encoding: "utf8"
  });
  assert.equal(execute.status, 0, `${execute.stdout}\n${execute.stderr}`);
  const data = JSON.parse(execute.stdout);
  assert.equal(data.alreadyComplete, true);
  assert.equal(data.staleLockReleased, false);
  assert.equal(data.receipt.id, candidate.terminalReceipt.id);
  assert.deepEqual(JSON.parse(await readFile(releaseWitness, "utf8")), {
    nativeAvailable: true,
    ztsLock: "absent"
  });
  const tree = await snapshotFileTree(fixture.stateDir);
  assert.equal(Object.keys(tree).filter((path) => path.includes("/receipts/") && path.endsWith(".json")).length, 1);
  assert.equal(Object.keys(tree).some((path) => path.endsWith("recovery-claim.json")), false);
  const beforeRepeatedAccounting = assertExactApplyStoreAccounting(tree);

  const repeatedInspectionRun = spawnSync(
    "node",
    ["dist/cli.js", "apply", "recover", candidate.transactionId, "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(
    repeatedInspectionRun.status,
    0,
    `${repeatedInspectionRun.stdout}\n${repeatedInspectionRun.stderr}`
  );
  const repeatedInspection = JSON.parse(repeatedInspectionRun.stdout).data.inspection;
  const repeated = executeRecovery(env, repeatedInspection);
  assert.equal(repeated.status, 0, `${repeated.stdout}\n${repeated.stderr}`);
  assert.equal(JSON.parse(repeated.stdout).data.alreadyComplete, true);

  const afterRepeatedTree = await snapshotFileTree(fixture.stateDir);
  assert.equal(
    Object.keys(afterRepeatedTree).filter((path) =>
      path.includes("/receipts/") && path.endsWith(".json")
    ).length,
    1
  );
  assert.equal(
    Object.keys(afterRepeatedTree).some((path) => path.endsWith("recovery-claim.json")),
    false
  );
  assert.deepEqual(assertExactApplyStoreAccounting(afterRepeatedTree), beforeRepeatedAccounting);
});

test("a crash immediately after Profile lock acquisition remains discoverable and recoverable", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const before = await readFile(fixture.sessionPath);
  assert.equal(crashDailyApply(env, plan, "afterLock", 77).status, 77);

  const list = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(list.status, 0, `${list.stdout}\n${list.stderr}`);
  const candidate = JSON.parse(list.stdout).data.recoveries[0];
  assert.equal(candidate.journalStage, "initialized");
  assert.equal(candidate.classification, "before_state_present");
  assert.equal(candidate.lock.status, "stale");
  assert.equal(candidate.lock.transactionId, candidate.transactionId);

  const execute = executeRecovery(env, candidate);
  assert.equal(execute.status, 0, `${execute.stdout}\n${execute.stderr}`);
  const data = JSON.parse(execute.stdout).data;
  assert.equal(data.receipt.mutationAttempted, false);
  assert.equal(data.receipt.netChanged, false);
  assert.equal(data.receipt.control.exclusiveControlReleased, "verified");
  assert.ok(data.receipt.operations.every((operation) => operation.status === "not_attempted"));
  assert.equal(data.staleLockReleased, true);
  const stateTree = await snapshotFileTree(fixture.stateDir);
  const controlKey = Object.keys(stateTree).find((path) => path.endsWith(
    `/controls/${data.receipt.control.proof.digest.slice("sha256:".length)}.json`
  ));
  const journalKey = Object.keys(stateTree).find((path) => path.endsWith(
    `/journals/${data.receipt.journalArtifact.digest.slice("sha256:".length)}.json`
  ));
  assert.ok(controlKey && journalKey);
  const controlProof = JSON.parse(await readFile(join(fixture.stateDir, controlKey), "utf8"));
  const immutableJournal = JSON.parse(await readFile(join(fixture.stateDir, journalKey), "utf8"));
  assert.equal(controlProof.exclusiveControlReleased, "verified");
  assert.equal(controlProof.nativeProfileControl.released, true);
  assert.ok(
    controlProof.ztsProfileControl.staleLockReleased
    || controlProof.ztsProfileControl.recoveryLockReleased
  );
  assert.equal(immutableJournal.stage, "recovery_receipt_prepared");
  assert.deepEqual(
    immutableJournal.history.at(-1).evidence.controlArtifact,
    data.receipt.control.proof
  );
  assert.deepEqual(await readFile(fixture.sessionPath), before);
});

test("uncertain native-control release leaves no terminal Receipt and recovery publishes verified closure", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const script = [
    'import { rename, writeFile } from "node:fs/promises";',
    'import { join } from "node:path";',
    'import { discoverProfileContext } from "./dist/profile.js";',
    'import { loadStoredPlan } from "./dist/plans.js";',
    'import { applyStoredPlanClosedSession } from "./dist/apply-transaction.js";',
    'const context = await discoverProfileContext();',
    `const stored = await loadStoredPlan(context.profile.id, ${JSON.stringify(plan.id)});`,
    'await applyStoredPlanClosedSession(context, stored, {',
    `  expectedDigest: ${JSON.stringify(plan.digest)},`,
    '  command: "fixture uncertain native release",',
    '  afterCommit: async () => {',
    '    const canonical = join(context.profile.path, ".parentlock");',
    '    await rename(canonical, join(context.profile.path, ".parentlock-displaced"));',
    '    await writeFile(canonical, "", { mode: 0o600 });',
    '  }',
    '});'
  ].join("\n");
  const failed = spawnSync("node", ["--input-type=module", "--eval", script], {
    cwd: process.cwd(), env, encoding: "utf8"
  });
  assert.notEqual(failed.status, 0, `${failed.stdout}\n${failed.stderr}`);
  assert.match(failed.stderr, /control release is uncertain|requires zts apply recover/iu);

  const beforeRecoveryTree = await snapshotFileTree(fixture.stateDir);
  assert.equal(
    Object.keys(beforeRecoveryTree).some((path) => path.includes("/receipts/") && path.endsWith(".json")),
    false,
    "uncertain release must not become an immutable terminal Receipt"
  );
  const list = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(list.status, 0, `${list.stdout}\n${list.stderr}`);
  const candidate = JSON.parse(list.stdout).data.recoveries[0];
  assert.equal(candidate.terminalReceipt, null);

  const execute = executeRecovery(env, candidate);
  assert.equal(execute.status, 0, `${execute.stdout}\n${execute.stderr}`);
  const recovered = JSON.parse(execute.stdout).data.receipt;
  assert.equal(recovered.outcome, "applied");
  assert.equal(recovered.control.exclusiveControlReleased, "verified");
  assert.deepEqual(JSON.parse(spawnSync(
    "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
  ).stdout).data.recoveries, []);
});

test("hard crash after an atomic swap restores the exact writer raced at the commit boundary", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const external = await readJsonLz4(fixture.sessionPath);
  external.externalWriter = "must survive interrupted zts swap";
  const script = [
    'import { discoverProfileContext } from "./dist/profile.js";',
    'import { loadStoredPlan } from "./dist/plans.js";',
    'import { applyStoredPlanClosedSession } from "./dist/apply-transaction.js";',
    'import { writeJsonLz4 } from "./dist/mozlz4.js";',
    'const context = await discoverProfileContext();',
    `const stored = await loadStoredPlan(context.profile.id, ${JSON.stringify(plan.id)});`,
    'await applyStoredPlanClosedSession(context, stored, {',
    `  expectedDigest: ${JSON.stringify(plan.digest)},`,
    '  command: "fixture atomic-swap crash",',
    `  afterSourceValidation: () => writeJsonLz4(${JSON.stringify(fixture.sessionPath)}, ${JSON.stringify(external)}),`,
    '  afterAtomicSwap: () => process.exit(65)',
    '});'
  ].join("\n");
  const crashed = spawnSync("node", ["--input-type=module", "--eval", script], {
    cwd: process.cwd(), env, encoding: "utf8"
  });
  assert.equal(crashed.status, 65, `${crashed.stdout}\n${crashed.stderr}`);
  assert.notEqual((await readJsonLz4(fixture.sessionPath)).externalWriter, external.externalWriter);

  const list = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(list.status, 0, `${list.stdout}\n${list.stderr}`);
  const candidate = JSON.parse(list.stdout).data.recoveries[0];
  assert.equal(candidate.classification, "planned_after_present");
  const interruptedRecovery = failApplyRecovery(env, candidate, "afterAtomicRecoveryReconciliation");
  assert.notEqual(interruptedRecovery.status, 0, `${interruptedRecovery.stdout}\n${interruptedRecovery.stderr}`);
  assert.match(interruptedRecovery.stderr, /recovery may have changed the session/iu);
  assert.equal((await readJsonLz4(fixture.sessionPath)).externalWriter, external.externalWriter);
  const refreshedList = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(refreshedList.status, 0, `${refreshedList.stdout}\n${refreshedList.stderr}`);
  const refreshedCandidate = JSON.parse(refreshedList.stdout).data.recoveries[0];
  const execute = executeRecovery(env, refreshedCandidate);
  assert.equal(execute.status, 0, `${execute.stdout}\n${execute.stderr}`);
  const data = JSON.parse(execute.stdout).data;
  assert.equal(data.receipt.outcome, "interrupted");
  assert.equal(data.receipt.mutationAttempted, false);
  assert.equal(data.receipt.netChanged, false);
  assert.equal(data.receipt.control.exclusiveControlReleased, "verified");
  assert.equal(data.receipt.issues[0].code, "hard_crash_external_drift_before_commit");
  assert.equal(data.sessionMutated, false);
  assert.equal(data.recoveryMutation.kind, "none");
  assert.deepEqual(
    data.recoveryMutation.beforeFingerprint,
    data.recoveryMutation.afterFingerprint
  );
  assert.ok(data.receipt.operations.every((operation) =>
    operation.status === "not_attempted"
    && operation.mutationAttempted === false
    && operation.netChanged === false
    && operation.issueCodes.includes("hard_crash_external_drift_before_commit")
  ));
  assert.equal((await readJsonLz4(fixture.sessionPath)).externalWriter, external.externalWriter);
  assert.ok(data.artifacts.some((artifact) => artifact.kind === "prepared_image"));
});

test("indeterminate atomic helper outcome stays unfinished until residue-bound recovery", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const firstWriter = await readJsonLz4(fixture.sessionPath);
  firstWriter.externalWriter = "first writer displaced by the uncertain swap";
  const secondWriter = structuredClone(firstWriter);
  secondWriter.externalWriter = "second writer remains canonical";
  const firstPath = join(fixture.profilePath, "first-writer.jsonlz4");
  const secondPath = join(fixture.profilePath, "second-writer.jsonlz4");
  const script = [
    'import { rename, writeFile } from "node:fs/promises";',
    'import { discoverProfileContext } from "./dist/profile.js";',
    'import { loadStoredPlan } from "./dist/plans.js";',
    'import { applyStoredPlanClosedSession } from "./dist/apply-transaction.js";',
    'import { encodeJsonLz4Buffer } from "./dist/mozlz4.js";',
    'const context = await discoverProfileContext();',
    `const stored = await loadStoredPlan(context.profile.id, ${JSON.stringify(plan.id)});`,
    'await applyStoredPlanClosedSession(context, stored, {',
    `  expectedDigest: ${JSON.stringify(plan.digest)},`,
    '  command: "fixture indeterminate atomic helper outcome",',
    '  afterSourceValidation: async () => {',
    `    await writeFile(${JSON.stringify(firstPath)}, encodeJsonLz4Buffer(${JSON.stringify(firstWriter)}));`,
    `    await rename(${JSON.stringify(firstPath)}, ${JSON.stringify(fixture.sessionPath)});`,
    '  },',
    '  afterAtomicSwap: async () => {',
    `    await writeFile(${JSON.stringify(secondPath)}, encodeJsonLz4Buffer(${JSON.stringify(secondWriter)}));`,
    `    await rename(${JSON.stringify(secondPath)}, ${JSON.stringify(fixture.sessionPath)});`,
    '  }',
    '});'
  ].join("\n");
  const failed = spawnSync("node", ["--input-type=module", "--eval", script], {
    cwd: process.cwd(), env, encoding: "utf8"
  });
  assert.notEqual(failed.status, 0, `${failed.stdout}\n${failed.stderr}`);
  assert.match(failed.stderr, /Atomic session commit outcome is uncertain|requires zts apply recover/iu);
  assert.deepEqual(await readJsonLz4(fixture.sessionPath), secondWriter);
  const beforeRecovery = await snapshotFileTree(fixture.stateDir);
  assert.equal(Object.keys(beforeRecovery).some((path) => path.includes("/receipts/") && path.endsWith(".json")), false);
  assert.equal(Object.keys(beforeRecovery).some((path) => path.includes("/unfinished/") && path.endsWith(".json") && !path.endsWith("index.json")), true);

  const listed = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(listed.status, 0, `${listed.stdout}\n${listed.stderr}`);
  const candidate = JSON.parse(listed.stdout).data.recoveries[0];
  assert.ok(candidate.atomicResidue);
  const execute = executeRecovery(env, candidate);
  assert.equal(execute.status, 0, `${execute.stdout}\n${execute.stderr}`);
  const data = JSON.parse(execute.stdout).data;
  assert.equal(data.receipt.outcome, "interrupted");
  assert.equal(data.receipt.mutationAttempted, true);
  assert.equal(data.receipt.netChanged, null);
  assert.equal(data.receipt.issues[0].code, "hard_crash_commit_overwritten");
  assert.equal(data.sessionMutated, false);
  assert.equal(data.recoveryMutation.kind, "none");
  assert.deepEqual(await readJsonLz4(fixture.sessionPath), secondWriter);
  const displacedWriter = data.artifacts.find((artifact) => artifact.kind === "displaced_writer");
  assert.ok(displacedWriter);
  assert.equal((await readdir(fixture.profilePath)).some((entry) => entry.endsWith(".jsonlz4.tmp")), false);

  const retentionPreview = spawnSync("node", ["dist/cli.js", "history", "retain", "--json"], {
    env,
    encoding: "utf8"
  });
  assert.equal(retentionPreview.status, 0, `${retentionPreview.stdout}\n${retentionPreview.stderr}`);
  const retentionInspection = JSON.parse(retentionPreview.stdout).data.inspection;
  assert.deepEqual(retentionInspection.blockers, []);
  const retentionApply = spawnSync("node", [
    "dist/cli.js",
    "history",
    "retain",
    "--apply",
    "--yes",
    "--expect-inspection-revision",
    retentionInspection.inspectionRevision,
    "--json"
  ], { env, encoding: "utf8" });
  assert.equal(retentionApply.status, 0, `${retentionApply.stdout}\n${retentionApply.stderr}`);
  assert.equal(JSON.parse(retentionApply.stdout).data.result.outcome, "applied");
  const retainedTree = await snapshotFileTree(fixture.stateDir);
  assert.ok(Object.keys(retainedTree).some((path) =>
    path.endsWith(`/prepared-images/${displacedWriter.digest.slice("sha256:".length)}.jsonlz4`)
  ));
});

test("recovery consent digest binds the exact journal-owned atomic residue", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const before = await readFile(fixture.sessionPath);
  assert.equal(crashDailyApply(env, plan, "beforeCommit", 63).status, 63);
  const listed = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(listed.status, 0, `${listed.stdout}\n${listed.stderr}`);
  const candidate = JSON.parse(listed.stdout).data.recoveries[0];
  assert.ok(candidate.atomicResidue);
  const changedResidue = await readJsonLz4(fixture.sessionPath);
  changedResidue.residueChangedAfterInspection = true;
  await writeJsonLz4(candidate.atomicResidue.path, changedResidue);

  const stale = executeRecovery(env, candidate);
  assert.equal(stale.status, 2, `${stale.stdout}\n${stale.stderr}`);
  assert.match(JSON.parse(stale.stdout).blockers.join("\n"), /inspection changed|does not match current inspection/iu);
  assert.deepEqual(await readFile(fixture.sessionPath), before);
  const refreshed = JSON.parse(spawnSync(
    "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
  ).stdout).data.recoveries[0];
  assert.notEqual(refreshed.recoveryRevision, candidate.recoveryRevision);
  assert.notDeepEqual(refreshed.atomicResidue.fingerprint, candidate.atomicResidue.fingerprint);
});

test("hard crash after a clean atomic swap accepts only the exact displaced before-source", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const crashed = crashDailyApply(env, plan, "afterAtomicSwap", 64);
  assert.equal(crashed.status, 64, `${crashed.stdout}\n${crashed.stderr}`);
  const candidate = JSON.parse(spawnSync(
    "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
  ).stdout).data.recoveries[0];
  assert.equal(candidate.classification, "planned_after_present");
  const execute = executeRecovery(env, candidate);
  assert.equal(execute.status, 0, `${execute.stdout}\n${execute.stderr}`);
  const receipt = JSON.parse(execute.stdout).data.receipt;
  assert.equal(receipt.mutationAttempted, true);
  assert.equal(receipt.netChanged, true);
  assert.equal(receipt.control.exclusiveControlReleased, "verified");
  assert.ok(receipt.operations.every((operation) => operation.status === "verified"));
});

test("prepared-image recovery bounds Profile scans and concurrent file growth", async (t) => {
  await t.test("Profile directory scan", async () => {
    const fixture = await makeDailySortFixture();
    const env = dailySortEnv(fixture);
    const plan = previewDailyPlan(env);
    assert.equal(crashDailyApply(env, plan, "beforeCommit", 67).status, 67);
    const candidate = JSON.parse(spawnSync(
      "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
    ).stdout).data.recoveries[0];
    const profileEntries = await readdir(fixture.profilePath);
    const previous = new Map();
    for (const key of ["HOME", "PATH", "ZTS_ZEN_APP_SUPPORT_DIR", "ZTS_STATE_DIR", "ZTS_CONFIG_PATH"]) {
      previous.set(key, process.env[key]);
      process.env[key] = env[key];
    }
    try {
      const { discoverProfileContext } = await import("../dist/profile.js");
      const { recoverApplyTransaction } = await import("../dist/apply-recovery.js");
      await assert.rejects(
        async () => recoverApplyTransaction(await discoverProfileContext(), candidate.transactionId, {
          expectedRecoveryRevision: candidate.recoveryRevision,
          profileScanEntryLimit: profileEntries.length - 1
        }),
        /prepared temporary scan exceeds .* Profile entries/iu
      );
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    const after = JSON.parse(spawnSync(
      "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
    ).stdout).data.recoveries;
    assert.equal(after.length, 1);
    assert.equal(after[0].terminalReceipt, null);
  });

  await t.test("growth after bounded pre-stat", async () => {
    const fixture = await makeDailySortFixture();
    const env = dailySortEnv(fixture);
    const plan = previewDailyPlan(env);
    assert.equal(crashDailyApply(env, plan, "beforeCommit", 66).status, 66);
    const candidate = JSON.parse(spawnSync(
      "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
    ).stdout).data.recoveries[0];
    const temporaryName = (await readdir(fixture.profilePath)).find((entry) => /^\.zts-.*\.jsonlz4\.tmp$/u.test(entry));
    assert.ok(temporaryName);
    const temporaryPath = join(fixture.profilePath, temporaryName);
    const initialBytes = (await stat(temporaryPath)).size;
    const previous = new Map();
    for (const key of ["HOME", "PATH", "ZTS_ZEN_APP_SUPPORT_DIR", "ZTS_STATE_DIR", "ZTS_CONFIG_PATH"]) {
      previous.set(key, process.env[key]);
      process.env[key] = env[key];
    }
    try {
      const { discoverProfileContext } = await import("../dist/profile.js");
      const { recoverApplyTransaction } = await import("../dist/apply-recovery.js");
      let grew = false;
      await assert.rejects(
        async () => recoverApplyTransaction(await discoverProfileContext(), candidate.transactionId, {
          expectedRecoveryRevision: candidate.recoveryRevision,
          preparedTemporaryReadLimitBytes: initialBytes,
          afterPreparedTemporaryStat: async (path) => {
            assert.equal(path.endsWith(`/${temporaryName}`), true);
            if (!grew) {
              grew = true;
              await appendFile(path, "x");
            }
          }
        }),
        /prepared temporary image exceeds the read limit while being read/iu
      );
      assert.equal(grew, true);
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    const tree = await snapshotFileTree(fixture.stateDir);
    assert.equal(Object.keys(tree).some((path) => path.includes("/receipts/") && path.endsWith(".json")), false);
    assert.equal(Object.keys(tree).some((path) => path.includes("/unfinished/") && path.endsWith(".json") && !path.endsWith("index.json")), true);
  });
});
