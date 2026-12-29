import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, link, lstat, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { readJsonLz4, writeJsonLz4 } from "../dist/mozlz4.js";
import { createPlan } from "../dist/domain/change.js";
import { sha256Canonical } from "../dist/domain/digest.js";
import {
  actionEntityRef,
  actionFor,
  dailySortEnv,
  execFileAsync,
  executeRecovery,
  makeDailySortFixture,
  makeLexicalPriorityFixture,
  makeLexicalSortFixture,
  managedApplyEvalScript,
  managedPlanEvalScript,
  onlyUnfinishedMarkerPath,
  planAndApplyManualMove,
  previewDailyPlan,
  rebindMarkerConsentAndAuthorization,
  snapshotFileTree
} from "./daily-sort-support.mjs";

test("all-workspace preview and dry-run reuse one protected state-bound Plan", async () => {
  const fixture = await makeDailySortFixture();
  const env = {
    ...process.env,
    HOME: fixture.temp,
    PATH: `${fixture.binDir}:${process.env.PATH ?? ""}`,
    ZTS_ZEN_APP_SUPPORT_DIR: fixture.appSupportDir,
    ZTS_STATE_DIR: fixture.stateDir,
    ZTS_CONFIG_PATH: fixture.configPath
  };
  const beforeSession = await readFile(fixture.sessionPath);

  const preview = spawnSync(
    "node",
    ["dist/cli.js", "sort", "--all", "--engine", "rules", "--preview", "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  const previewJson = JSON.parse(preview.stdout);

  const dryRun = spawnSync(
    "node",
    ["dist/cli.js", "sort", "--all", "--engine", "rules", "--dry-run", "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(dryRun.status, 0, `${dryRun.stdout}\n${dryRun.stderr}`);
  const dryRunJson = JSON.parse(dryRun.stdout);

  assert.equal(previewJson.data.mode, "preview");
  assert.equal(dryRunJson.data.mode, "dry-run");
  assert.equal(previewJson.suggestedNextCommands.includes("zts apply latest"), false);
  assert.ok(previewJson.suggestedNextCommands.includes("zts plan show latest"));
  assert.equal(previewJson.data.sourceScope.kind, "all_workspaces");
  assert.equal(previewJson.data.plan.schemaVersion, "zts.plan.provisional-1");
  assert.equal(previewJson.data.plan.source.kind, "engine");
  assert.equal(previewJson.data.plan.source.engine, "rules");
  assert.equal(previewJson.data.plan.digest, dryRunJson.data.plan.digest);
  assert.equal(previewJson.data.plan.id, dryRunJson.data.plan.id);
  assert.deepEqual(previewJson.data.plan.actions, dryRunJson.data.plan.actions);
  assert.equal(dryRunJson.data.planResolution, "reused_latest");

  const actions = previewJson.data.plan.actions;
  const stashEntity = previewJson.data.snapshot.entities.find((entity) => entity.nativeId === "tab-stash-github");
  assert.ok(stashEntity);
  const stashAction = actions.find((action) => {
    const entityRef = action.disposition === "move" ? action.operation.entityRef : action.entityRef;
    return entityRef === stashEntity.ref;
  });
  assert.equal(stashAction?.disposition, "protected");
  assert.equal(
    actions.some((action) => action.disposition === "move" && action.operation.expectedPostState.workspaceId === "w-stash"),
    false
  );
  assert.equal(
    actions.some((action) => action.disposition === "move" && action.operation.precondition.sourceWorkspace.workspaceId === "w-portfolio"),
    true
  );
  assert.equal(
    actions.some((action) => action.disposition === "move" && action.operation.precondition.sourceWorkspace.workspaceId === "w-space"),
    true
  );

  const afterSession = await readFile(fixture.sessionPath);
  assert.deepEqual(afterSession, beforeSession);

  const showLatest = await execFileAsync("node", ["dist/cli.js", "plan", "show", "latest", "--json"], { env });
  const latestJson = JSON.parse(showLatest.stdout);
  assert.equal(latestJson.data.plan.digest, previewJson.data.plan.digest);
  assert.equal(latestJson.suggestedNextCommands.includes("zts apply latest"), false);
  assert.ok(latestJson.suggestedNextCommands.includes("zts sort --all --engine rules --dry-run"));
});

test("managed authoritative capture creates one executable revision-bound Diff Plan and restores Zen", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const listed = spawnSync("node", ["dist/cli.js", "tabs", "--all", "--json"], { env, encoding: "utf8" });
  assert.equal(listed.status, 0, `${listed.stdout}\n${listed.stderr}`);
  const listing = JSON.parse(listed.stdout).data;
  const tab = listing.tabs.find((candidate) => candidate.workspace.id === "w-space" && !candidate.protection.protected);
  assert.ok(tab);
  const diff = {
    schemaVersion: "zts.diff.provisional-1",
    snapshotRevision: listing.snapshotRevision,
    moves: [{
      entityRef: tab.entityRef,
      fromWorkspaceId: tab.workspace.id,
      toWorkspaceId: "w-portfolio",
      reason: "Managed authoritative Diff acceptance"
    }]
  };

  const executed = spawnSync("node", ["--input-type=module", "--eval", managedPlanEvalScript(fixture, diff)], {
    cwd: process.cwd(), env, encoding: "utf8"
  });
  assert.equal(executed.status, 0, `${executed.stdout}\n${executed.stderr}`);
  const document = JSON.parse(executed.stdout);
  assert.equal(document.plan.snapshotAuthority, "authoritative");
  assert.equal(document.plan.snapshotFreshness, "current");
  assert.equal(document.plan.snapshotRevision, listing.snapshotRevision);
  assert.equal(document.lifecycle.quit, "verified");
  assert.equal(document.lifecycle.relaunch, "verified");
  assert.equal(document.quitCount, 1);
  assert.equal(document.launchCount, 1);
  const stored = spawnSync("node", ["dist/cli.js", "plan", "show", document.plan.id, "--json"], { env, encoding: "utf8" });
  assert.equal(stored.status, 0, `${stored.stdout}\n${stored.stderr}`);
  assert.equal(JSON.parse(stored.stdout).data.plan.digest, document.plan.digest);
});

test("an authoritative multi-move Plan proves persistence through a second managed close and final relaunch", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const moveCount = plan.actions.filter((action) => action.disposition === "move").length;
  assert.ok(moveCount >= 2);
  const script = managedApplyEvalScript(fixture, plan);
  const applied = spawnSync("node", ["--input-type=module", "--eval", script], {
    cwd: process.cwd(), env, encoding: "utf8"
  });
  assert.equal(applied.status, 0, `${applied.stdout}\n${applied.stderr}`);
  const document = JSON.parse(applied.stdout);
  assert.equal(document.authorization.lifecycle.kind, "managed_zen");
  assert.match(document.authorization.lifecycle.grantRevision, /^sha256:[a-f0-9]{64}$/u);
  assert.equal(document.receipt.outcome, "applied");
  assert.equal(document.receipt.control.route, "managed_zen");
  assert.equal(document.receipt.control.quit, "verified");
  assert.equal(document.receipt.control.stateFlush, "verified");
  assert.equal(document.receipt.control.profileRestoration, "verified");
  assert.equal(document.receipt.control.relaunch, "verified");
  assert.equal(document.receipt.control.windowRestoration, "verified");
  assert.equal(document.receipt.operations.length, moveCount);
  assert.ok(document.receipt.operations.every((operation) => operation.status === "verified"));
  assert.equal(document.quitCount, 2);
  assert.equal(document.launchCount, 2);
});

test("managed Apply refuses whole-Plan Drift before mutation and still restores Zen", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const moveActions = plan.actions.filter((action) => action.disposition === "move");
  assert.ok(moveActions.length >= 2);
  const shown = spawnSync("node", ["dist/cli.js", "plan", "show", plan.id, "--json"], { env, encoding: "utf8" });
  assert.equal(shown.status, 0, `${shown.stdout}\n${shown.stderr}`);
  const planSnapshot = JSON.parse(shown.stdout).data.snapshot;
  const sourceByNativeId = new Map(moveActions.map((action) => {
    const entity = planSnapshot.entities.find((candidate) => candidate.ref === action.operation.entityRef);
    assert.ok(entity?.nativeId);
    return [entity.nativeId, action.operation.precondition.sourceWorkspace.workspaceId];
  }));
  const drifted = await readJsonLz4(fixture.sessionPath);
  const unrelated = drifted.tabs.find((tab) => !sourceByNativeId.has(tab.zenSyncId));
  assert.ok(unrelated);
  unrelated.entries[0].title = `${unrelated.entries[0].title} drifted`;
  await writeJsonLz4(fixture.sessionPath, drifted);

  const blocked = spawnSync("node", ["--input-type=module", "--eval", managedApplyEvalScript(fixture, plan)], {
    cwd: process.cwd(), env, encoding: "utf8"
  });
  assert.equal(blocked.status, 0, `${blocked.stdout}\n${blocked.stderr}`);
  const document = JSON.parse(blocked.stdout);
  assert.equal(document.receipt.outcome, "blocked");
  assert.equal(document.receipt.control.route, "managed_zen");
  assert.equal(document.receipt.control.quit, "verified");
  assert.equal(document.receipt.control.stateFlush, "verified");
  assert.equal(document.receipt.control.profileRestoration, "verified");
  assert.equal(document.receipt.control.relaunch, "verified");
  assert.equal(document.receipt.control.windowRestoration, "verified");
  assert.ok(document.receipt.operations.every((operation) => operation.status === "not_attempted"));
  const after = await readJsonLz4(fixture.sessionPath);
  for (const [nativeId, sourceWorkspaceId] of sourceByNativeId) {
    assert.equal(after.tabs.find((tab) => tab.zenSyncId === nativeId)?.zenWorkspace, sourceWorkspaceId);
  }
  assert.match(after.tabs.find((tab) => tab.zenSyncId === unrelated.zenSyncId).entries[0].title, /drifted$/u);
});

test("managed Apply never reports applied when Zen rewrites the moved state during reopen", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const originalSessionBase64 = (await readFile(fixture.sessionPath)).toString("base64");
  const plan = previewDailyPlan(env);

  const result = spawnSync("node", ["--input-type=module", "--eval", managedApplyEvalScript(
    fixture,
    plan,
    { originalSessionBase64 }
  )], { cwd: process.cwd(), env, encoding: "utf8" });

  assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /requires zts apply recover/iu);
  const restored = await readJsonLz4(fixture.sessionPath);
  assert.equal(restored.tabs.find((tab) => tab.zenSyncId === "tab-space-framer")?.zenWorkspace, "w-space");
  const receipts = spawnSync("node", ["dist/cli.js", "apply", "list", "--json"], { env, encoding: "utf8" });
  assert.equal(receipts.status, 0, `${receipts.stdout}\n${receipts.stderr}`);
  assert.equal(JSON.parse(receipts.stdout).data.receipts.some((receipt) => receipt.outcome === "applied"), false);
  const recoveries = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(recoveries.status, 0, `${recoveries.stdout}\n${recoveries.stderr}`);
  assert.equal(JSON.parse(recoveries.stdout).data.recoveries.length, 1);
});

test("lexical all-workspace preview persists one reviewable Plan reused by dry-run", async () => {
  const fixture = await makeLexicalSortFixture();
  const env = dailySortEnv(fixture);
  const beforeSession = await readFile(fixture.sessionPath);

  const preview = spawnSync(
    "node",
    ["dist/cli.js", "sort", "--all", "--engine", "lexical", "--preview", "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  const previewDocument = JSON.parse(preview.stdout);

  const dryRun = spawnSync(
    "node",
    ["dist/cli.js", "sort", "--all", "--engine", "lexical", "--dry-run", "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(dryRun.status, 0, `${dryRun.stdout}\n${dryRun.stderr}`);
  const dryRunDocument = JSON.parse(dryRun.stdout);

  assert.equal(previewDocument.data.plan.source.kind, "engine");
  assert.equal(previewDocument.data.plan.source.engine, "lexical");
  assert.equal(previewDocument.data.planResolution, "created");
  assert.equal(dryRunDocument.data.planResolution, "reused_latest");
  assert.equal(dryRunDocument.data.plan.id, previewDocument.data.plan.id);
  assert.equal(dryRunDocument.data.plan.digest, previewDocument.data.plan.digest);
  assert.deepEqual(dryRunDocument.data.plan.actions, previewDocument.data.plan.actions);
  assert.equal(
    previewDocument.data.plan.actions.some((action) =>
      action.disposition === "move" && action.decision.engine === "lexical"
    ),
    true,
    JSON.stringify(previewDocument.data.plan.actions, null, 2)
  );
  assert.equal(
    previewDocument.data.plan.actions.find((action) => action.decision.trustClass === "semantic")
      .decision.thresholds.suggestion,
    0.1
  );
  assert.deepEqual(await readFile(fixture.sessionPath), beforeSession);
});

test("lexical dry-run works on first invocation and persists its exact Plan", async () => {
  const fixture = await makeLexicalSortFixture();
  const env = dailySortEnv(fixture);
  const dryRun = spawnSync(
    "node",
    ["dist/cli.js", "sort", "--engine", "lexical", "--dry-run", "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(dryRun.status, 0, `${dryRun.stdout}\n${dryRun.stderr}`);
  const document = JSON.parse(dryRun.stdout);
  assert.equal(document.data.mode, "dry-run");
  assert.equal(document.data.planResolution, "created");
  assert.equal(document.data.plan.source.engine, "lexical");
  const preview = spawnSync(
    "node",
    ["dist/cli.js", "sort", "--engine", "lexical", "--preview", "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  const previewDocument = JSON.parse(preview.stdout);
  assert.equal(previewDocument.data.planResolution, "reused_latest");
  assert.equal(previewDocument.data.plan.id, document.data.plan.id);
  assert.equal(previewDocument.data.plan.digest, document.data.plan.digest);
  const stored = await execFileAsync("node", ["dist/cli.js", "plan", "show", "latest", "--json"], { env });
  assert.equal(JSON.parse(stored.stdout).data.plan.digest, document.data.plan.digest);
});

test("lexical explicit threshold and move cap gate candidates without changing Engine identity", async () => {
  const thresholdFixture = await makeLexicalSortFixture();
  const thresholdRun = spawnSync(
    "node",
    [
      "dist/cli.js", "sort", "--all", "--engine", "lexical", "--min-confidence", "0.99",
      "--preview", "--json"
    ],
    { env: dailySortEnv(thresholdFixture), encoding: "utf8" }
  );
  assert.equal(thresholdRun.status, 0, `${thresholdRun.stdout}\n${thresholdRun.stderr}`);
  const thresholdPlan = JSON.parse(thresholdRun.stdout).data.plan;
  assert.equal(thresholdPlan.source.engine, "lexical");
  assert.equal(thresholdPlan.actions.some((action) => action.disposition === "move"), false);
  assert.ok(thresholdPlan.actions.some((action) =>
    action.decision.trustClass === "semantic"
    && action.decision.thresholds.suggestion === 0.99
  ));

  const capFixture = await makeLexicalSortFixture();
  const capRun = spawnSync(
    "node",
    ["dist/cli.js", "sort", "--all", "--engine", "lexical", "--limit", "0", "--preview", "--json"],
    { env: dailySortEnv(capFixture), encoding: "utf8" }
  );
  assert.equal(capRun.status, 0, `${capRun.stdout}\n${capRun.stderr}`);
  const capPlan = JSON.parse(capRun.stdout).data.plan;
  assert.equal(capPlan.actions.some((action) => action.disposition === "move"), false);
  assert.ok(capPlan.actions.some((action) =>
    action.disposition === "review" && /Move limit 0/iu.test(action.dispositionReason.value)
  ));
});

test("lexical defaults to semantic max_moves and retains the strongest suggestions first", async () => {
  const fixture = await makeLexicalPriorityFixture();
  const env = dailySortEnv(fixture);
  const capped = spawnSync(
    "node",
    ["dist/cli.js", "sort", "--all", "--engine", "lexical", "--preview", "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(capped.status, 0, `${capped.stdout}\n${capped.stderr}`);
  const cappedPlan = JSON.parse(capped.stdout).data.plan;
  const suggestedCandidates = cappedPlan.actions.filter((action) =>
    action.decision.trustClass === "semantic"
    && action.decision.suggested
    && (action.disposition === "move" || /Move limit 1/iu.test(action.dispositionReason?.value ?? ""))
  );
  const selected = cappedPlan.actions.filter((action) => action.disposition === "move");
  assert.ok(suggestedCandidates.length >= 2);
  assert.equal(selected.length, 1);
  const strongest = [...suggestedCandidates].sort((left, right) =>
    right.decision.score - left.decision.score
    || right.decision.margin - left.decision.margin
    || actionEntityRef(left).localeCompare(actionEntityRef(right), "en-US")
  )[0];
  assert.equal(actionEntityRef(selected[0]), actionEntityRef(strongest));

  const overridden = spawnSync(
    "node",
    ["dist/cli.js", "sort", "--all", "--engine", "lexical", "--limit", "2", "--preview", "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(overridden.status, 0, `${overridden.stdout}\n${overridden.stderr}`);
  assert.equal(
    JSON.parse(overridden.stdout).data.plan.actions.filter((action) => action.disposition === "move").length,
    2
  );
});

test("an exact reviewed lexical Plan applies through the saved-Plan Receipt spine", async () => {
  const fixture = await makeLexicalSortFixture();
  const env = dailySortEnv(fixture);
  const preview = spawnSync(
    "node",
    ["dist/cli.js", "sort", "--all", "--engine", "lexical", "--preview", "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  const plan = JSON.parse(preview.stdout).data.plan;
  const move = plan.actions.find((action) => action.disposition === "move");
  assert.ok(move);
  assert.equal(move.decision.trustClass, "semantic");
  assert.equal(move.decision.autoApply.status, "not_requested");

  const apply = spawnSync(
    "node",
    ["dist/cli.js", "apply", plan.id, "--yes", "--expect-digest", plan.digest, "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(apply.status, 0, `${apply.stdout}\n${apply.stderr}`);
  const document = JSON.parse(apply.stdout);
  assert.equal(document.data.plan.digest, plan.digest);
  assert.equal(document.data.receipt.outcome, "applied");
  assert.ok(document.data.receipt.operations.some((operation) => operation.actionId === move.actionId));
});

test("Receipt-bound Undo previews read-only, restores the exact logical Snapshot, and records causal history", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const initialSnapshotRun = spawnSync("node", ["dist/cli.js", "snapshot", "--json"], { env, encoding: "utf8" });
  assert.equal(initialSnapshotRun.status, 0, `${initialSnapshotRun.stdout}\n${initialSnapshotRun.stderr}`);
  const initialSnapshot = JSON.parse(initialSnapshotRun.stdout).data.snapshot;
  const forwardPlan = previewDailyPlan(env);
  const forward = spawnSync("node", [
    "dist/cli.js", "sort", "--all", "--engine", "rules",
    "--apply", "--yes", "--expect-digest", forwardPlan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(forward.status, 0, `${forward.stdout}\n${forward.stderr}`);
  const forwardDocument = JSON.parse(forward.stdout);
  const forwardReceipt = forwardDocument.data.receipt;
  assert.equal(forwardReceipt.outcome, "applied");
  assert.ok(forwardReceipt.inversePlanArtifact);
  assert.ok(forwardDocument.suggestedNextCommands.includes(`zts undo ${forwardReceipt.id} --preview`));
  const changedSnapshotRun = spawnSync("node", ["dist/cli.js", "snapshot", "--json"], { env, encoding: "utf8" });
  assert.equal(changedSnapshotRun.status, 0, `${changedSnapshotRun.stdout}\n${changedSnapshotRun.stderr}`);
  assert.notEqual(JSON.parse(changedSnapshotRun.stdout).data.snapshot.revision, initialSnapshot.revision);

  const sessionBeforePreview = await readFile(fixture.sessionPath);
  const storeBeforePreview = await snapshotFileTree(fixture.stateDir);
  const preview = spawnSync("node", [
    "dist/cli.js", "undo", forwardReceipt.id, "--preview", "--json"
  ], { env, encoding: "utf8" });
  assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  assert.equal(preview.stderr, "");
  const previewDocument = JSON.parse(preview.stdout);
  const inspection = previewDocument.data.inspection;
  assert.equal(previewDocument.ok, true);
  assert.equal(inspection.eligible, true);
  assert.equal(inspection.sourceReceipt.id, forwardReceipt.id);
  assert.equal(inspection.inversePlan.source.kind, "inverse");
  assert.equal(inspection.inversePlan.source.sourceReceiptDigest, null);
  assert.equal(inspection.undoPlan.source.kind, "inverse");
  assert.equal(inspection.undoPlan.source.sourceReceiptId, forwardReceipt.id);
  assert.equal(inspection.undoPlan.source.sourceReceiptDigest, sha256Canonical(forwardReceipt));
  assert.equal(inspection.undoPlan.source.inverseTemplateDigest, inspection.inversePlan.digest);
  assert.equal(inspection.undoPlan.actions.length, forwardReceipt.operations.length);
  assert.deepEqual(await readFile(fixture.sessionPath), sessionBeforePreview);
  assert.deepEqual(await snapshotFileTree(fixture.stateDir), storeBeforePreview);

  const undo = spawnSync("node", [
    "dist/cli.js", "undo", forwardReceipt.id,
    "--yes", "--expect-digest", inspection.undoPlan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(undo.status, 0, `${undo.stdout}\n${undo.stderr}`);
  const undoDocument = JSON.parse(undo.stdout);
  assert.equal(undoDocument.ok, true);
  assert.equal(undoDocument.data.outcome.status, "succeeded");
  assert.equal(undoDocument.data.sourceReceipt.id, forwardReceipt.id);
  assert.equal(undoDocument.data.receipt.outcome, "applied");
  const undoReceipt = undoDocument.data.receipt;

  const restoredSnapshotRun = spawnSync("node", ["dist/cli.js", "snapshot", "--json"], { env, encoding: "utf8" });
  assert.equal(restoredSnapshotRun.status, 0, `${restoredSnapshotRun.stdout}\n${restoredSnapshotRun.stderr}`);
  assert.equal(JSON.parse(restoredSnapshotRun.stdout).data.snapshot.revision, initialSnapshot.revision);

  const verify = spawnSync("node", [
    "dist/cli.js", "apply", "verify", undoReceipt.id, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(verify.status, 0, `${verify.stdout}\n${verify.stderr}`);
  assert.equal(JSON.parse(verify.stdout).data.report.verification.ok, true);

  const history = spawnSync("node", ["dist/cli.js", "apply", "list", "--json"], { env, encoding: "utf8" });
  assert.equal(history.status, 0, `${history.stdout}\n${history.stderr}`);
  const undoSummary = JSON.parse(history.stdout).data.receipts[0];
  assert.equal(undoSummary.id, undoReceipt.id);
  assert.equal(undoSummary.causalSourceReceiptId, forwardReceipt.id);
  assert.equal(undoSummary.causalSourceReceiptDigest, sha256Canonical(forwardReceipt));

  const genericApply = spawnSync("node", [
    "dist/cli.js", "apply", inspection.undoPlan.digest,
    "--yes", "--expect-digest", inspection.undoPlan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(genericApply.status, 1, `${genericApply.stdout}\n${genericApply.stderr}`);
  const genericApplyDocument = JSON.parse(genericApply.stdout);
  assert.equal(genericApplyDocument.data.outcome.status, "invalid");
  assert.match(genericApplyDocument.blockers.join("\n"), /cannot be applied directly|use zts undo/iu);
  assert.ok(genericApplyDocument.suggestedNextCommands[0].includes(forwardReceipt.id));

  const duplicate = spawnSync("node", [
    "dist/cli.js", "undo", forwardReceipt.id, "--preview", "--json"
  ], { env, encoding: "utf8" });
  assert.equal(duplicate.status, 2, `${duplicate.stdout}\n${duplicate.stderr}`);
  assert.match(JSON.parse(duplicate.stdout).blockers.join("\n"), /already consumed/iu);

  const undoOfUndo = spawnSync("node", ["dist/cli.js", "undo", "latest", "--preview", "--json"], {
    env, encoding: "utf8"
  });
  assert.equal(undoOfUndo.status, 2, `${undoOfUndo.stdout}\n${undoOfUndo.stderr}`);
  assert.match(JSON.parse(undoOfUndo.stdout).blockers.join("\n"), /No causally eligible applied Receipt/iu);
});

test("whole-Snapshot Drift blocks an exact reviewed Undo without changing session bytes", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const forwardPlan = previewDailyPlan(env);
  const forward = spawnSync("node", [
    "dist/cli.js", "sort", "--all", "--engine", "rules",
    "--apply", "--yes", "--expect-digest", forwardPlan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(forward.status, 0, `${forward.stdout}\n${forward.stderr}`);
  const receipt = JSON.parse(forward.stdout).data.receipt;
  const preview = spawnSync("node", ["dist/cli.js", "undo", receipt.id, "--preview", "--json"], {
    env, encoding: "utf8"
  });
  assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  const digest = JSON.parse(preview.stdout).data.inspection.undoPlan.digest;

  const drifted = await readJsonLz4(fixture.sessionPath);
  drifted.tabs.push({
    zenSyncId: "tab-unrelated-undo-drift",
    zenWorkspace: "w-tools",
    pinned: false,
    entries: [{ url: "https://drift.example.test", title: "Unrelated normalized Drift" }]
  });
  await writeJsonLz4(fixture.sessionPath, drifted);
  const bytesBefore = await readFile(fixture.sessionPath);
  const apply = spawnSync("node", [
    "dist/cli.js", "undo", receipt.id, "--yes", "--expect-digest", digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(apply.status, 2, `${apply.stdout}\n${apply.stderr}`);
  assert.match(JSON.parse(apply.stdout).blockers.join("\n"), /Whole-Plan Drift/iu);
  assert.deepEqual(await readFile(fixture.sessionPath), bytesBefore);
});

test("explicit Undo drift acceptance rebinds only when every inverse Operation still validates", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const forwardPlan = previewDailyPlan(env);
  const forward = spawnSync("node", [
    "dist/cli.js", "sort", "--all", "--engine", "rules",
    "--apply", "--yes", "--expect-digest", forwardPlan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(forward.status, 0, `${forward.stdout}\n${forward.stderr}`);
  const receipt = JSON.parse(forward.stdout).data.receipt;

  const originalPreview = spawnSync("node", [
    "dist/cli.js", "undo", receipt.id, "--preview", "--json"
  ], { env, encoding: "utf8" });
  assert.equal(originalPreview.status, 0, `${originalPreview.stdout}\n${originalPreview.stderr}`);
  const originalPlan = JSON.parse(originalPreview.stdout).data.inspection.undoPlan;

  const drifted = await readJsonLz4(fixture.sessionPath);
  drifted.tabs.push({
    zenSyncId: "tab-unrelated-undo-rebase",
    zenWorkspace: "w-tools",
    pinned: false,
    entries: [{ url: "https://drift.example.test/rebase", title: "Unrelated retained Drift" }]
  });
  await writeJsonLz4(fixture.sessionPath, drifted);
  const bytesBeforePreview = await readFile(fixture.sessionPath);

  const preview = spawnSync("node", [
    "dist/cli.js", "undo", receipt.id, "--preview", "--accept-unrelated-drift", "--json"
  ], { env, encoding: "utf8" });
  assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  const previewDocument = JSON.parse(preview.stdout);
  const inspection = previewDocument.data.inspection;
  assert.equal(inspection.eligible, true);
  assert.deepEqual(inspection.drift, {
    detected: true,
    acceptUnrelatedDriftRequested: true,
    rebased: true,
    templateSnapshotRevision: originalPlan.snapshotRevision
  });
  assert.notEqual(inspection.undoPlan.digest, originalPlan.digest);
  assert.equal(inspection.undoPlan.snapshotRevision, inspection.currentSnapshotRevision);
  assert.ok(previewDocument.suggestedNextCommands[0].includes("--accept-unrelated-drift"));
  assert.deepEqual(await readFile(fixture.sessionPath), bytesBeforePreview);

  const undo = spawnSync("node", [
    "dist/cli.js", "undo", receipt.id,
    "--yes", "--expect-digest", inspection.undoPlan.digest,
    "--accept-unrelated-drift", "--json"
  ], { env, encoding: "utf8" });
  assert.equal(undo.status, 0, `${undo.stdout}\n${undo.stderr}`);
  const undoDocument = JSON.parse(undo.stdout);
  assert.equal(undoDocument.data.receipt.outcome, "applied");
  assert.equal(undoDocument.data.undoPlan.source.sourceReceiptId, receipt.id);

  const restoredRun = spawnSync("node", ["dist/cli.js", "snapshot", "--json"], {
    env, encoding: "utf8"
  });
  assert.equal(restoredRun.status, 0, `${restoredRun.stdout}\n${restoredRun.stderr}`);
  const restored = JSON.parse(restoredRun.stdout).data.snapshot;
  assert.ok(restored.entities.some((entity) => entity.nativeId === "tab-unrelated-undo-rebase"));
  for (const action of inspection.undoPlan.actions) {
    assert.equal(action.disposition, "move");
    assert.equal(
      restored.entities.find((entity) => entity.ref === action.operation.entityRef)?.workspaceId,
      action.operation.expectedPostState.workspaceId
    );
  }
});

test("Undo mutation admission rejects a digest-claimed materialized Plan whose actions do not exactly reverse its source", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const forwardPlan = previewDailyPlan(env);
  const forward = spawnSync("node", [
    "dist/cli.js", "sort", "--all", "--engine", "rules",
    "--apply", "--yes", "--expect-digest", forwardPlan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(forward.status, 0, `${forward.stdout}\n${forward.stderr}`);
  const forwardReceipt = JSON.parse(forward.stdout).data.receipt;
  const preview = spawnSync("node", ["dist/cli.js", "undo", forwardReceipt.id, "--preview", "--json"], {
    env, encoding: "utf8"
  });
  assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  const inspection = JSON.parse(preview.stdout).data.inspection;
  const bytesBefore = await readFile(fixture.sessionPath);
  const script = [
    'import { discoverProfileContext } from "./dist/profile.js";',
    'import { createPlan } from "./dist/domain/change.js";',
    'import { sha256Canonical } from "./dist/domain/digest.js";',
    'import { publishDetachedPlanObject } from "./dist/plans.js";',
    'import { applyStoredPlanClosedSession } from "./dist/apply-transaction.js";',
    `const snapshot = ${JSON.stringify(inspection.currentSnapshot)};`,
    `const reviewed = ${JSON.stringify(inspection.undoPlan)};`,
    `const receipt = ${JSON.stringify(forwardReceipt)};`,
    'const original = reviewed.actions[0];',
    'const destination = snapshot.workspaces.find((workspace) => workspace.id === "w-stash");',
    'if (!original || original.disposition !== "move" || !destination) throw new Error("fixture cannot tamper Undo Plan");',
    'const rawProtection = destination.protection.destination;',
    'const protection = rawProtection.protected',
    '  ? { ...rawProtection, protectionRevision: sha256Canonical(rawProtection), requiredGrantId: `grant:${original.actionId}:destination` }',
    '  : { ...rawProtection, requiredGrantId: null };',
    'const tamperedAction = { ...original, operation: { ...original.operation,',
    '  precondition: { ...original.operation.precondition, destinationWorkspace: { workspaceId: destination.id, protection } },',
    '  expectedPostState: { workspaceId: destination.id }',
    '} };',
    'const tampered = createPlan(snapshot, {',
    '  schemaVersion: reviewed.schemaVersion, id: reviewed.id, configRevision: reviewed.configRevision,',
    '  engineManifestRevision: reviewed.engineManifestRevision, createdAt: reviewed.createdAt, expiresAt: reviewed.expiresAt,',
    '  derivation: reviewed.derivation, source: reviewed.source, actions: [tamperedAction, ...reviewed.actions.slice(1)]',
    '});',
    'const stored = await publishDetachedPlanObject(snapshot, tampered, sha256Canonical({ fixture: "tampered-undo" }), new Date());',
    'const context = await discoverProfileContext();',
    'await applyStoredPlanClosedSession(context, stored, {',
    '  expectedDigest: tampered.digest, command: "fixture tampered Undo",',
    '  executionIntent: { kind: "undo", sourceReceiptId: receipt.id, sourceReceiptDigest: sha256Canonical(receipt) }',
    '});'
  ].join("\n");
  const rejected = spawnSync("node", ["--input-type=module", "--eval", script], {
    cwd: process.cwd(), env, encoding: "utf8"
  });
  assert.notEqual(rejected.status, 0, `${rejected.stdout}\n${rejected.stderr}`);
  assert.match(rejected.stderr, /exact inverse|materialized Undo Plan|reverse.*source/iu);
  assert.deepEqual(await readFile(fixture.sessionPath), bytesBefore);
});

test("successful tail Undo exposes the previous active forward Receipt to undo latest", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const initialSnapshot = JSON.parse(spawnSync(
    "node", ["dist/cli.js", "snapshot", "--json"], { env, encoding: "utf8" }
  ).stdout).data.snapshot;
  const firstPlan = previewDailyPlan(env);
  const firstApply = spawnSync("node", [
    "dist/cli.js", "sort", "--all", "--engine", "rules",
    "--apply", "--yes", "--expect-digest", firstPlan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(firstApply.status, 0, `${firstApply.stdout}\n${firstApply.stderr}`);
  const firstReceipt = JSON.parse(firstApply.stdout).data.receipt;
  const secondReceipt = await planAndApplyManualMove(
    fixture,
    env,
    "tab-space-stash-rule",
    "w-tools"
  );

  const secondPreview = spawnSync("node", ["dist/cli.js", "undo", "latest", "--preview", "--json"], {
    env, encoding: "utf8"
  });
  assert.equal(secondPreview.status, 0, `${secondPreview.stdout}\n${secondPreview.stderr}`);
  const secondInspection = JSON.parse(secondPreview.stdout).data.inspection;
  assert.equal(secondInspection.sourceReceipt.id, secondReceipt.id);
  const secondUndo = spawnSync("node", [
    "dist/cli.js", "undo", "latest", "--yes", "--expect-digest", secondInspection.undoPlan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(secondUndo.status, 0, `${secondUndo.stdout}\n${secondUndo.stderr}`);

  const firstPreview = spawnSync("node", ["dist/cli.js", "undo", "latest", "--preview", "--json"], {
    env, encoding: "utf8"
  });
  assert.equal(firstPreview.status, 0, `${firstPreview.stdout}\n${firstPreview.stderr}`);
  const firstInspection = JSON.parse(firstPreview.stdout).data.inspection;
  assert.equal(firstInspection.sourceReceipt.id, firstReceipt.id);
  const firstUndo = spawnSync("node", [
    "dist/cli.js", "undo", "latest", "--yes", "--expect-digest", firstInspection.undoPlan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(firstUndo.status, 0, `${firstUndo.stdout}\n${firstUndo.stderr}`);

  const restored = JSON.parse(spawnSync(
    "node", ["dist/cli.js", "snapshot", "--json"], { env, encoding: "utf8" }
  ).stdout).data.snapshot;
  assert.equal(restored.revision, initialSnapshot.revision);
});

test("Undo rejects malformed selectors and backends as invocation errors", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  for (const args of [
    ["dist/cli.js", "undo", "not-a-receipt", "--preview", "--json"],
    ["dist/cli.js", "undo", "latest", "--preview", "--backend", "remote", "--json"]
  ]) {
    const rejected = spawnSync("node", args, { env, encoding: "utf8" });
    assert.equal(rejected.status, 1, `${rejected.stdout}\n${rejected.stderr}`);
    assert.equal(rejected.stderr, "");
    assert.equal(JSON.parse(rejected.stdout).data.outcome.status, "invalid");
  }
});

test("hard-crashed Undo recovers its detached Plan and publishes one causal applied Receipt", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const initialSnapshot = JSON.parse(spawnSync(
    "node", ["dist/cli.js", "snapshot", "--json"], { env, encoding: "utf8" }
  ).stdout).data.snapshot;
  const forwardPlan = previewDailyPlan(env);
  const forward = spawnSync("node", [
    "dist/cli.js", "sort", "--all", "--engine", "rules",
    "--apply", "--yes", "--expect-digest", forwardPlan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(forward.status, 0, `${forward.stdout}\n${forward.stderr}`);
  const forwardReceipt = JSON.parse(forward.stdout).data.receipt;
  const preview = spawnSync("node", ["dist/cli.js", "undo", forwardReceipt.id, "--preview", "--json"], {
    env, encoding: "utf8"
  });
  assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  const undoPlan = JSON.parse(preview.stdout).data.inspection.undoPlan;
  const script = [
    'import { discoverProfileContext } from "./dist/profile.js";',
    'import { loadConfig } from "./dist/config.js";',
    'import { createPlan } from "./dist/domain/change.js";',
    'import { sha256Canonical } from "./dist/domain/digest.js";',
    'import { applyStoredPlanClosedSession } from "./dist/apply-transaction.js";',
    'import { DEFAULT_PLAN_STORE_POLICY, publishDetachedPlanObject, resolveOrCreatePlan } from "./dist/plans.js";',
    'import { inspectUndo } from "./dist/undo.js";',
    'const context = await discoverProfileContext();',
    'const config = (await loadConfig()).config;',
    `const inspection = await inspectUndo(context, config, ${JSON.stringify(forwardReceipt.id)}, new Date());`,
    'if (!inspection.eligible || !inspection.undoPlan) throw new Error("fixture Undo unexpectedly ineligible");',
    `if (inspection.undoPlan.digest !== ${JSON.stringify(undoPlan.digest)}) throw new Error("fixture Undo digest changed");`,
    'const undoRequestRevision = sha256Canonical({',
    '  kind: "undo", sourceReceiptId: inspection.sourceReceipt.id, inversePlanDigest: inspection.undoPlan.digest',
    '});',
    'const detached = await publishDetachedPlanObject(',
    '  inspection.currentSnapshot, inspection.undoPlan, undoRequestRevision, new Date()',
    ');',
    'const maintenanceAt = new Date(Date.now() + (2 * 24 * 60 * 60 * 1000));',
    'const maintenanceRequest = sha256Canonical({ kind: "detached-admission-gap-gc" });',
    'await applyStoredPlanClosedSession(context, detached, {',
    '  expectedDigest: inspection.undoPlan.digest,',
    '  command: "fixture hard-crash Undo with concurrent Plan GC",',
    '  executionIntent: {',
    '    kind: "undo",',
    '    sourceReceiptId: inspection.sourceReceipt.id,',
    '    sourceReceiptDigest: sha256Canonical(inspection.sourceReceipt)',
    '  },',
    '  afterSafetyCheck: async () => {',
    '    await resolveOrCreatePlan(inspection.currentSnapshot, maintenanceRequest, () => createPlan(',
    '      inspection.currentSnapshot, {',
    '        schemaVersion: "zts.plan.provisional-1",',
    '        id: "plan:detached-admission-gap-gc",',
    '        configRevision: inspection.undoPlan.configRevision,',
    '        engineManifestRevision: inspection.undoPlan.engineManifestRevision,',
    '        createdAt: maintenanceAt.toISOString(),',
    '        expiresAt: new Date(maintenanceAt.getTime() + (5 * 60 * 1000)).toISOString(),',
    '        derivation: { kind: "original" },',
    '        source: { kind: "engine", engine: "rules", intentRevision: maintenanceRequest },',
    '        actions: []',
    '      }',
    '    ), maintenanceAt, "create_or_reuse", {',
    '      ...DEFAULT_PLAN_STORE_POLICY, unreferencedRetentionMs: 0',
    '    });',
    '  },',
    '  afterAtomicSwap: () => process.exit(66)',
    '});'
  ].join("\n");
  const crashed = spawnSync("node", ["--input-type=module", "--eval", script], {
    cwd: process.cwd(), env, encoding: "utf8"
  });
  assert.equal(crashed.status, 66, `${crashed.stdout}\n${crashed.stderr}`);

  const list = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(list.status, 0, `${list.stdout}\n${list.stderr}`);
  const candidate = JSON.parse(list.stdout).data.recoveries[0];
  assert.equal(candidate.planId, undoPlan.id);
  const recovered = executeRecovery(env, candidate);
  assert.equal(recovered.status, 0, `${recovered.stdout}\n${recovered.stderr}`);
  const recoveredData = JSON.parse(recovered.stdout).data;
  assert.equal(recoveredData.receipt.outcome, "applied");
  assert.equal(recoveredData.receipt.planDigest, undoPlan.digest);
  assert.equal(recoveredData.receipt.operations.every((operation) => operation.status === "verified"), true);

  const restored = spawnSync("node", ["dist/cli.js", "snapshot", "--json"], { env, encoding: "utf8" });
  assert.equal(restored.status, 0, `${restored.stdout}\n${restored.stderr}`);
  assert.equal(JSON.parse(restored.stdout).data.snapshot.revision, initialSnapshot.revision);
  const verify = spawnSync("node", [
    "dist/cli.js", "apply", "verify", recoveredData.receipt.id, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(verify.status, 0, `${verify.stdout}\n${verify.stderr}`);

  const history = spawnSync("node", ["dist/cli.js", "apply", "list", "--json"], { env, encoding: "utf8" });
  assert.equal(history.status, 0, `${history.stdout}\n${history.stderr}`);
  const summary = JSON.parse(history.stdout).data.receipts[0];
  assert.equal(summary.id, recoveredData.receipt.id);
  assert.equal(summary.causalSourceReceiptId, forwardReceipt.id);
  assert.equal(summary.causalSourceReceiptDigest, sha256Canonical(forwardReceipt));

  const duplicate = spawnSync("node", ["dist/cli.js", "undo", forwardReceipt.id, "--preview", "--json"], {
    env, encoding: "utf8"
  });
  assert.equal(duplicate.status, 2, `${duplicate.stdout}\n${duplicate.stderr}`);
  assert.match(JSON.parse(duplicate.stdout).blockers.join("\n"), /consumed|superseded/iu);
});

test("recovery rejects Undo consent whose source Receipt digest differs from its inverse Plan", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const forwardPlan = previewDailyPlan(env);
  const forward = spawnSync("node", [
    "dist/cli.js", "sort", "--all", "--engine", "rules",
    "--apply", "--yes", "--expect-digest", forwardPlan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(forward.status, 0, `${forward.stdout}\n${forward.stderr}`);
  const forwardReceipt = JSON.parse(forward.stdout).data.receipt;
  const preview = spawnSync("node", ["dist/cli.js", "undo", forwardReceipt.id, "--preview", "--json"], {
    env, encoding: "utf8"
  });
  assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  const undoPlan = JSON.parse(preview.stdout).data.inspection.undoPlan;
  const script = [
    'import { discoverProfileContext } from "./dist/profile.js";',
    'import { loadConfig } from "./dist/config.js";',
    'import { applyUndo } from "./dist/undo.js";',
    'const context = await discoverProfileContext();',
    'const config = (await loadConfig()).config;',
    `await applyUndo(context, config, ${JSON.stringify(forwardReceipt.id)}, ${JSON.stringify(undoPlan.digest)}, "fixture consent-binding crash", undefined, new Date(), {`,
    '  afterUnfinishedMarker: () => process.exit(67)',
    '});'
  ].join("\n");
  const crashed = spawnSync("node", ["--input-type=module", "--eval", script], {
    cwd: process.cwd(), env, encoding: "utf8"
  });
  assert.equal(crashed.status, 67, `${crashed.stdout}\n${crashed.stderr}`);

  const markerPath = await onlyUnfinishedMarkerPath(fixture.stateDir);
  const marker = JSON.parse(await readFile(markerPath, "utf8"));
  assert.equal(marker.bootstrap.consent.purpose.kind, "undo");
  marker.bootstrap.consent.purpose.sourceReceiptDigest = `sha256:${"f".repeat(64)}`;
  rebindMarkerConsentAndAuthorization(marker);
  await writeFile(markerPath, `${JSON.stringify(marker)}\n`);

  const recovery = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], {
    env, encoding: "utf8"
  });
  assert.notEqual(recovery.status, 0, `${recovery.stdout}\n${recovery.stderr}`);
  assert.match(
    JSON.parse(recovery.stdout).blockers.join("\n"),
    /Undo invocation consent source Receipt does not match its bound inverse Plan/iu
  );
});

test("review reads one exact saved Plan without recapture or regeneration", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const beforeStore = await snapshotFileTree(fixture.stateDir);
  const changed = await readJsonLz4(fixture.sessionPath);
  changed.tabs.push({
    zenSyncId: "tab-after-review-plan",
    zenWorkspace: "w-space",
    pinned: false,
    entries: [{ url: "https://changed.example.test", title: "Changed after Plan" }]
  });
  await writeJsonLz4(fixture.sessionPath, changed);

  const review = spawnSync("node", ["dist/cli.js", "review", plan.id, "--json"], { env, encoding: "utf8" });
  assert.equal(review.status, 0, `${review.stdout}\n${review.stderr}`);
  const data = JSON.parse(review.stdout).data;
  assert.equal(data.plan.id, plan.id);
  assert.equal(data.plan.digest, plan.digest);
  assert.equal(data.snapshot.revision, plan.snapshotRevision);
  assert.equal(data.snapshot.entities.some((entity) => entity.nativeId === "tab-after-review-plan"), false);
  assert.deepEqual(await snapshotFileTree(fixture.stateDir), beforeStore);
});

test("Plan reuse ignores opaque session rewrites while retaining logical whole-Plan Drift", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const rewritten = await readJsonLz4(fixture.sessionPath);
  rewritten.unrelatedFutureZenState = { savedBy: "normal-reopen", sequence: 2 };
  await writeJsonLz4(fixture.sessionPath, rewritten);

  const dryRun = spawnSync("node", [
    "dist/cli.js", "sort", "--all", "--engine", "rules", "--dry-run", "--json"
  ], { env, encoding: "utf8" });
  assert.equal(dryRun.status, 0, `${dryRun.stdout}\n${dryRun.stderr}`);
  const data = JSON.parse(dryRun.stdout).data;
  assert.equal(data.planResolution, "reused_latest");
  assert.equal(data.plan.id, plan.id);
  assert.equal(data.plan.digest, plan.digest);
  assert.equal(data.plan.snapshotRevision, plan.snapshotRevision);
});

test("zero-move sort apply returns a typed successful no-changes outcome", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const args = [
    "Space",
    "--engine", "rules",
    "--except", "framer.com,example.org,github.com",
    "--include-pinned",
    "--include-essentials"
  ];
  const preview = spawnSync("node", ["dist/cli.js", "sort", ...args, "--preview", "--json"], {
    env, encoding: "utf8"
  });
  assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  const plan = JSON.parse(preview.stdout).data.plan;
  assert.equal(JSON.parse(preview.stdout).data.summary.moveCount, 0);
  const wrongDigest = spawnSync("node", [
    "dist/cli.js", "sort", ...args,
    "--apply", "--yes",
    "--expect-digest", "sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
    "--json"
  ], { env, encoding: "utf8" });
  assert.equal(wrongDigest.status, 1, `${wrongDigest.stdout}\n${wrongDigest.stderr}`);
  assert.match(JSON.parse(wrongDigest.stdout).blockers.join("\n"), /does not match reviewed Sort Plan/iu);

  const applied = spawnSync("node", [
    "dist/cli.js", "sort", ...args,
    "--apply", "--yes", "--expect-digest", plan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(applied.status, 0, `${applied.stdout}\n${applied.stderr}`);
  const data = JSON.parse(applied.stdout).data;
  assert.equal(data.applied, false);
  assert.equal(data.applyOutcome, "no_changes");
  assert.equal(data.mutationAttempted, false);
  assert.equal(data.authorization, null);
  assert.equal(data.receipt, null);
  assert.equal(data.receiptPath, null);
  assert.equal(JSON.parse(applied.stdout).ok, true);
  const human = spawnSync("node", [
    "dist/cli.js", "sort", ...args,
    "--apply", "--yes", "--expect-digest", plan.digest
  ], { env, encoding: "utf8" });
  assert.equal(human.status, 0, `${human.stdout}\n${human.stderr}`);
  assert.match(human.stdout, /Sort apply · no changes/);
  assert.doesNotMatch(human.stdout, /Apply blocked|was blocked/iu);
  const history = spawnSync("node", ["dist/cli.js", "apply", "list", "--json"], { env, encoding: "utf8" });
  assert.equal(history.status, 0, `${history.stdout}\n${history.stderr}`);
  assert.deepEqual(JSON.parse(history.stdout).data.receipts, []);
});

test("attention-only sort apply returns a typed safe blocker without an Apply Transaction", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const args = ["--all", "--engine", "rules", "--only", "no-match.invalid"];
  const preview = spawnSync("node", ["dist/cli.js", "sort", ...args, "--preview", "--json"], {
    env, encoding: "utf8"
  });
  assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  const previewDocument = JSON.parse(preview.stdout);
  const plan = previewDocument.data.plan;
  assert.equal(previewDocument.data.summary.moveCount, 0);
  assert.ok(
    previewDocument.data.summary.reviewCount
      + previewDocument.data.summary.protectedCount
      + previewDocument.data.summary.blockedCount > 0
  );

  const applied = spawnSync("node", [
    "dist/cli.js", "sort", ...args,
    "--apply", "--yes", "--expect-digest", plan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(applied.status, 2, `${applied.stdout}\n${applied.stderr}`);
  assert.equal(applied.stderr, "");
  const document = JSON.parse(applied.stdout);
  assert.equal(document.ok, false);
  assert.equal(document.data.applyOutcome, "attention_required");
  assert.ok(document.data.attentionActionIds.length > 0);
  assert.equal(document.data.receipt, null);
  assert.match(document.blockers.join("\n"), /requiring attention/iu);

  const history = spawnSync("node", ["dist/cli.js", "apply", "list", "--json"], { env, encoding: "utf8" });
  assert.equal(history.status, 0, `${history.stdout}\n${history.stderr}`);
  assert.deepEqual(JSON.parse(history.stdout).data.receipts, []);
});

test("zero-move sort apply refuses a persisted-observation Plan while Zen runs", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  await writeFile(
    join(fixture.binDir, "ps"),
    `#!/bin/sh\nprintf '%s\\n' '123 /Applications/Zen.app/Contents/MacOS/zen --profile ${fixture.profilePath}'\n`
  );
  const args = [
    "Space",
    "--engine", "rules",
    "--except", "framer.com,example.org,github.com",
    "--include-pinned",
    "--include-essentials"
  ];
  const preview = spawnSync("node", ["dist/cli.js", "sort", ...args, "--preview", "--json"], {
    env, encoding: "utf8"
  });
  assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  const plan = JSON.parse(preview.stdout).data.plan;
  assert.equal(plan.snapshotAuthority, "persisted_observation");

  const apply = spawnSync("node", [
    "dist/cli.js", "sort", ...args,
    "--apply", "--yes", "--expect-digest", plan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(apply.status, 2, `${apply.stdout}\n${apply.stderr}`);
  assert.match(JSON.parse(apply.stdout).blockers.join("\n"), /authoritative Snapshot.*Zen owns/iu);
  await assert.rejects(stat(join(fixture.stateDir, "apply-transactions")), { code: "ENOENT" });
});

test("filtered follow-ups and Receipt provenance preserve every sort intent flag", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const intentArgs = [
    "--all",
    "--engine", "rules",
    "--backend", "session",
    "--to", "Portfolio Work,Tool Development",
    "--not-to", "Stash",
    "--only", "github.com,framer.com",
    "--except", "https://github.com/1Pio/private",
    "--limit", "1",
    "--no-include-pinned",
    "--include-essentials"
  ];
  const expectedIntent = [
    "zts sort --all --engine rules --backend session",
    "--to 'Portfolio Work,Tool Development' --not-to Stash",
    "--only 'github.com,framer.com' --except https://github.com/1Pio/private",
    "--limit 1 --no-include-pinned --include-essentials"
  ].join(" ");

  const preview = spawnSync(
    "node", ["dist/cli.js", "sort", ...intentArgs, "--preview", "--json"], { env, encoding: "utf8" }
  );
  assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  const previewJson = JSON.parse(preview.stdout);
  assert.ok(previewJson.suggestedNextCommands.includes(`${expectedIntent} --dry-run`));

  const dryRun = spawnSync(
    "node", ["dist/cli.js", "sort", ...intentArgs, "--dry-run", "--json"], { env, encoding: "utf8" }
  );
  assert.equal(dryRun.status, 0, `${dryRun.stdout}\n${dryRun.stderr}`);
  const dryRunJson = JSON.parse(dryRun.stdout);
  assert.equal(dryRunJson.data.requestRevision, previewJson.data.requestRevision);
  assert.equal(dryRunJson.data.plan.digest, previewJson.data.plan.digest);
  assert.equal(dryRunJson.data.planResolution, "reused_latest");

  const receiptCommand = `${expectedIntent} --apply --yes --expect-digest ${previewJson.data.plan.digest}`;
  const apply = spawnSync("node", [
    "dist/cli.js", "sort", ...intentArgs,
    "--apply", "--yes", "--expect-digest", previewJson.data.plan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(apply.status, 0, `${apply.stdout}\n${apply.stderr}`);
  const applyJson = JSON.parse(apply.stdout);
  const consent = applyJson.data.artifacts.find((artifact) => artifact.kind === "consent");
  assert.ok(consent);
  const tree = await snapshotFileTree(fixture.stateDir);
  const consentKey = Object.keys(tree).find((path) => path.endsWith(
    `/consents/${consent.digest.slice("sha256:".length)}.json`
  ));
  assert.ok(consentKey);
  const consentValue = JSON.parse(await readFile(join(fixture.stateDir, consentKey), "utf8"));
  assert.equal(consentValue.commandRevision, sha256Canonical({ command: receiptCommand }));
});

test("Plan retention expires unreferenced previews but preserves Apply-referenced truth", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const initialPlan = previewDailyPlan(env);
  const applied = spawnSync("node", [
    "dist/cli.js", "apply", initialPlan.id, "--yes", "--expect-digest", initialPlan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(applied.status, 0, `${applied.stdout}\n${applied.stderr}`);
  const receiptId = JSON.parse(applied.stdout).data.receipt.id;
  const previous = new Map();
  for (const key of ["HOME", "PATH", "ZTS_ZEN_APP_SUPPORT_DIR", "ZTS_STATE_DIR", "ZTS_CONFIG_PATH"]) {
    previous.set(key, process.env[key]);
    process.env[key] = env[key];
  }
  try {
    const { createPlan } = await import("../dist/domain/change.js");
    const {
      DEFAULT_PLAN_STORE_POLICY,
      loadStoredPlan,
      resolveOrCreatePlan
    } = await import("../dist/plans.js");
    const stored = await loadStoredPlan(initialPlan.profileId, initialPlan.digest);
    const baseTime = Date.parse(stored.plan.createdAt) + (2 * 24 * 60 * 60 * 1000);
    for (let index = 0; index < 5; index += 1) {
      // Every prior unreferenced Plan must be past its immutable executable
      // lifetime before a later publication may collect it for capacity.
      const now = new Date(baseTime + (index * 10 * 60 * 1_000));
      const requestRevision = sha256Canonical({ kind: "retention-fixture", index });
      await resolveOrCreatePlan(
        stored.snapshot,
        requestRevision,
        () => createPlan(stored.snapshot, {
          schemaVersion: "zts.plan.provisional-1",
          id: `plan:retention-fixture:${index}`,
          configRevision: stored.plan.configRevision,
          engineManifestRevision: stored.plan.engineManifestRevision,
          createdAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + 5 * 60 * 1000).toISOString(),
          derivation: { kind: "original" },
          source: { kind: "engine", engine: "rules", intentRevision: requestRevision },
          actions: stored.plan.actions
        }),
        now,
        "create_or_reuse",
        {
          ...DEFAULT_PLAN_STORE_POLICY,
          maxObjects: 2,
          unreferencedRetentionMs: 0
        }
      );
    }
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const [profileStore] = await readdir(join(fixture.stateDir, "plans"));
  const objectRoot = join(fixture.stateDir, "plans", profileStore, "objects");
  const objects = (await readdir(objectRoot)).filter((entry) => entry.endsWith(".json"));
  assert.equal(objects.length, 2);
  assert.equal(objects.includes(`${initialPlan.digest.slice("sha256:".length)}.json`), true);
  const verify = spawnSync("node", ["dist/cli.js", "apply", "verify", receiptId, "--json"], { env, encoding: "utf8" });
  assert.equal(verify.status, 0, `${verify.stdout}\n${verify.stderr}`);
});

test("Plan-store control reconciles proof-bound and owner-bound residue but rejects unsafe temps", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const initialPlan = previewDailyPlan(env);
  const [profileStore] = await readdir(join(fixture.stateDir, "plans"));
  const planRoot = join(fixture.stateDir, "plans", profileStore);
  const objectRoot = join(planRoot, "objects");
  const objectPath = join(objectRoot, `${initialPlan.digest.slice("sha256:".length)}.json`);
  const residue = join(objectRoot, `.tmp-${randomUUID()}.artifact`);
  await link(objectPath, residue);
  assert.equal((await stat(objectPath)).nlink, 2);

  const reconciled = spawnSync(
    "node",
    ["dist/cli.js", "sort", "--all", "--engine", "rules", "--limit", "1", "--preview", "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(reconciled.status, 0, `${reconciled.stdout}\n${reconciled.stderr}`);
  await assert.rejects(() => lstat(residue), /ENOENT/);
  assert.equal((await stat(objectPath)).nlink, 1);

  const standalone = join(planRoot, "requests", `.tmp-${randomUUID()}.artifact`);
  await writeFile(standalone, "interrupted pointer publication", { mode: 0o600 });
  const converged = spawnSync(
    "node",
    ["dist/cli.js", "sort", "--all", "--engine", "rules", "--limit", "2", "--preview", "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(converged.status, 0, `${converged.stdout}\n${converged.stderr}`);
  await assert.rejects(() => lstat(standalone), /ENOENT/);

  const unsafe = join(planRoot, "requests", `.tmp-${randomUUID()}.artifact`);
  await writeFile(unsafe, "unsafe pointer residue", { mode: 0o600 });
  await chmod(unsafe, 0o644);
  const blocked = spawnSync(
    "node",
    ["dist/cli.js", "sort", "--all", "--engine", "rules", "--limit", "3", "--preview", "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(blocked.status, 4, `${blocked.stdout}\n${blocked.stderr}`);
  assert.equal(JSON.parse(blocked.stdout).data.outcome.status, "internal_error");
  assert.match(`${blocked.stdout}\n${blocked.stderr}`, /Private artifact permissions are not owner-only/);
  assert.equal(await readFile(unsafe, "utf8"), "unsafe pointer residue");
});

test("Plan-store inventory rejects unexpected root entries and dangling pointers", async () => {
  const rootFixture = await makeDailySortFixture();
  const rootEnv = dailySortEnv(rootFixture);
  previewDailyPlan(rootEnv);
  const [rootProfileStore] = await readdir(join(rootFixture.stateDir, "plans"));
  const planRoot = join(rootFixture.stateDir, "plans", rootProfileStore);
  const unexpected = join(planRoot, "foreign.bin");
  await writeFile(unexpected, "foreign", { mode: 0o600 });
  const rootBlocked = spawnSync(
    "node",
    ["dist/cli.js", "sort", "--all", "--engine", "rules", "--limit", "1", "--preview", "--json"],
    { env: rootEnv, encoding: "utf8" }
  );
  assert.equal(rootBlocked.status, 4, `${rootBlocked.stdout}\n${rootBlocked.stderr}`);
  assert.equal(JSON.parse(rootBlocked.stdout).data.outcome.status, "internal_error");
  assert.match(`${rootBlocked.stdout}\n${rootBlocked.stderr}`, /Plan store root contains an unexpected entry/);
  assert.equal(await readFile(unexpected, "utf8"), "foreign");

  const pointerFixture = await makeDailySortFixture();
  const pointerEnv = dailySortEnv(pointerFixture);
  const plan = previewDailyPlan(pointerEnv);
  const [pointerProfileStore] = await readdir(join(pointerFixture.stateDir, "plans"));
  const pointerRoot = join(pointerFixture.stateDir, "plans", pointerProfileStore);
  await rm(join(pointerRoot, "objects", `${plan.digest.slice("sha256:".length)}.json`));
  const pointerBlocked = spawnSync(
    "node",
    ["dist/cli.js", "sort", "--all", "--engine", "rules", "--limit", "1", "--preview", "--json"],
    { env: pointerEnv, encoding: "utf8" }
  );
  assert.equal(pointerBlocked.status, 4, `${pointerBlocked.stdout}\n${pointerBlocked.stderr}`);
  assert.equal(JSON.parse(pointerBlocked.stdout).data.outcome.status, "internal_error");
  assert.match(`${pointerBlocked.stdout}\n${pointerBlocked.stderr}`, /Plan pointer references a missing object/);
});

test("Plan retention fails closed when Apply reference indexing is absent", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const initialPlan = previewDailyPlan(env);
  const applied = spawnSync("node", [
    "dist/cli.js", "apply", initialPlan.id, "--yes", "--expect-digest", initialPlan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(applied.status, 0, `${applied.stdout}\n${applied.stderr}`);
  const applyRoot = join(fixture.stateDir, "apply-transactions");
  const [applyProfileStore] = await readdir(applyRoot);
  await rm(join(applyRoot, applyProfileStore, "unfinished", "index.json"));

  const previous = new Map();
  for (const key of ["HOME", "PATH", "ZTS_ZEN_APP_SUPPORT_DIR", "ZTS_STATE_DIR", "ZTS_CONFIG_PATH"]) {
    previous.set(key, process.env[key]);
    process.env[key] = env[key];
  }
  try {
    const { createPlan } = await import("../dist/domain/change.js");
    const { DEFAULT_PLAN_STORE_POLICY, loadStoredPlan, resolveOrCreatePlan } = await import("../dist/plans.js");
    const stored = await loadStoredPlan(initialPlan.profileId, initialPlan.digest);
    const now = new Date(Date.parse(stored.plan.createdAt) + (2 * 24 * 60 * 60 * 1000));
    const requestRevision = sha256Canonical({ kind: "missing-apply-index" });
    await assert.rejects(
      () => resolveOrCreatePlan(
        stored.snapshot,
        requestRevision,
        () => createPlan(stored.snapshot, {
          schemaVersion: "zts.plan.provisional-1",
          id: "plan:missing-apply-index",
          configRevision: stored.plan.configRevision,
          engineManifestRevision: stored.plan.engineManifestRevision,
          createdAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + 5 * 60 * 1000).toISOString(),
          derivation: { kind: "original" },
          source: { kind: "engine", engine: "rules", intentRevision: requestRevision },
          actions: stored.plan.actions
        }),
        now,
        "create_or_reuse",
        { ...DEFAULT_PLAN_STORE_POLICY, maxObjects: 1, unreferencedRetentionMs: 0 }
      ),
      /Apply unfinished index is absent/
    );
    await loadStoredPlan(initialPlan.profileId, initialPlan.digest);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("valid large Snapshots publish their inverse before mutation above the old 16 MiB ceiling", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const session = await readJsonLz4(fixture.sessionPath);
  session.tabs[0].entries[0].title = "L".repeat(9 * 1024 * 1024);
  await writeJsonLz4(fixture.sessionPath, session);
  const preview = spawnSync(
    "node", ["dist/cli.js", "sort", "--all", "--engine", "rules", "--preview", "--json"],
    { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }
  );
  assert.equal(preview.status, 0, `${preview.stdout.slice(0, 2_000)}\n${preview.stderr}`);
  const plan = JSON.parse(preview.stdout).data.plan;
  const [profileStore] = await readdir(join(fixture.stateDir, "plans"));
  const objectPath = join(
    fixture.stateDir,
    "plans",
    profileStore,
    "objects",
    `${plan.digest.slice("sha256:".length)}.json`
  );
  assert.ok((await stat(objectPath)).size > 16 * 1024 * 1024);

  const apply = spawnSync(
    "node",
    ["dist/cli.js", "apply", plan.id, "--yes", "--expect-digest", plan.digest, "--json"],
    { env, encoding: "utf8", maxBuffer: 128 * 1024 * 1024 }
  );
  assert.equal(apply.status, 0, `${apply.stdout.slice(0, 2_000)}\n${apply.stderr}`);
  const receipt = JSON.parse(apply.stdout).data.receipt;
  assert.equal(receipt.outcome, "applied");
  assert.ok(receipt.inversePlanArtifact);
  const [applyProfileStore] = await readdir(join(fixture.stateDir, "apply-transactions"));
  const inversePath = join(
    fixture.stateDir,
    "apply-transactions",
    applyProfileStore,
    "inverse-plans",
    `${receipt.inversePlanArtifact.digest.slice("sha256:".length)}.json`
  );
  assert.ok((await stat(inversePath)).size > 16 * 1024 * 1024);
  const journal = JSON.parse(await readFile(join(
    fixture.stateDir,
    "apply-transactions",
    applyProfileStore,
    "journals",
    `${receipt.journalArtifact.digest.slice("sha256:".length)}.json`
  ), "utf8"));
  assert.deepEqual(
    journal.history.find((entry) => entry.stage === "preflight_ok").evidence.inversePlanArtifact,
    receipt.inversePlanArtifact
  );
});

test("recovery scan is read-only when no transaction store exists", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const before = await readFile(fixture.sessionPath);
  const scan = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], {
    env,
    encoding: "utf8"
  });
  assert.equal(scan.status, 0, `${scan.stdout}\n${scan.stderr}`);
  assert.deepEqual(JSON.parse(scan.stdout).data.recoveries, []);
  assert.deepEqual(await readFile(fixture.sessionPath), before);
  await assert.rejects(() => readdir(fixture.stateDir), /ENOENT/);
});

test("legacy recovery directory discovery fails closed at its bounded scan limit", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const previous = new Map();
  for (const key of ["HOME", "PATH", "ZTS_ZEN_APP_SUPPORT_DIR", "ZTS_STATE_DIR", "ZTS_CONFIG_PATH"]) {
    previous.set(key, process.env[key]);
    process.env[key] = env[key];
  }
  try {
    const { applyArtifactLayout } = await import("../dist/apply-artifacts.js");
    const layout = await applyArtifactLayout(plan.profileId);
    for (let index = 0; index < 513; index += 1) {
      await mkdir(join(layout.transactions, `legacy-${String(index).padStart(4, "0")}`));
    }
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const recover = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(recover.status, 4, `${recover.stdout}\n${recover.stderr}`);
  assert.equal(JSON.parse(recover.stdout).data.outcome.status, "internal_error");
  assert.match(JSON.parse(recover.stdout).blockers.join("\n"), /legacy apply recovery.*exceeds 512 entries/iu);
});

test("dry-run preserves the previewed Plan and fails closed after Snapshot Drift", async () => {
  const fixture = await makeDailySortFixture();
  const env = {
    ...process.env,
    HOME: fixture.temp,
    PATH: `${fixture.binDir}:${process.env.PATH ?? ""}`,
    ZTS_ZEN_APP_SUPPORT_DIR: fixture.appSupportDir,
    ZTS_STATE_DIR: fixture.stateDir,
    ZTS_CONFIG_PATH: fixture.configPath
  };
  const command = ["dist/cli.js", "sort", "--all", "--engine", "rules"];
  const preview = spawnSync("node", [...command, "--preview", "--json"], { env, encoding: "utf8" });
  assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  const previewJson = JSON.parse(preview.stdout);

  const changedSession = await readJsonLz4(fixture.sessionPath);
  changedSession.tabs.push({
    zenSyncId: "tab-after-preview",
    zenWorkspace: "w-space",
    pinned: false,
    entries: [{ url: "https://github.com/1Pio/new", title: "Opened after preview" }]
  });
  await writeJsonLz4(fixture.sessionPath, changedSession);

  const dryRun = spawnSync("node", [...command, "--dry-run", "--json"], { env, encoding: "utf8" });
  assert.equal(dryRun.status, 2, `${dryRun.stdout}\n${dryRun.stderr}`);
  const dryRunJson = JSON.parse(dryRun.stdout);
  assert.equal(dryRunJson.ok, false);
  assert.equal(dryRunJson.data.plan.digest, previewJson.data.plan.digest);
  assert.equal(dryRunJson.data.planResolution, "blocked_snapshot_drift");
  assert.match(dryRunJson.blockers.join("\n"), /Snapshot Drift/);

  const latest = await execFileAsync("node", ["dist/cli.js", "plan", "show", "latest", "--json"], { env });
  assert.equal(JSON.parse(latest.stdout).data.plan.digest, previewJson.data.plan.digest);
});

test("Apply Transaction rejects effective config drift during whole-Plan preflight", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const beforeSession = await readFile(fixture.sessionPath);
  const initialConfig = await readFile(fixture.configPath, "utf8");
  await writeFile(
    fixture.configPath,
    initialConfig.replace("never_move = []", 'never_move = ["framer.com"]')
  );

  const apply = spawnSync(
    "node",
    ["dist/cli.js", "apply", plan.id, "--yes", "--expect-digest", plan.digest, "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(apply.status, 2, `${apply.stdout}\n${apply.stderr}`);
  const data = JSON.parse(apply.stdout).data;
  assert.equal(data.applied, false);
  assert.equal(data.receipt.outcome, "blocked");
  assert.equal(data.receipt.mutationAttempted, false);
  assert.ok(data.receipt.operations.every((operation) => operation.status === "not_attempted"));
  assert.match(JSON.parse(apply.stdout).blockers.join("\n"), /effective config Drift.+whole-Plan preflight/i);
  assert.deepEqual(await readFile(fixture.sessionPath), beforeSession);
});

test("canonical Apply honors live-only route policy and requires an explicit session override", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const config = (await readFile(fixture.configPath, "utf8")).replace(
    'apply_backend = "auto"',
    'apply_backend = "live"'
  );
  await writeFile(fixture.configPath, config, { mode: 0o600 });
  const plan = previewDailyPlan(env);
  const before = await readFile(fixture.sessionPath);
  const blocked = spawnSync("node", [
    "dist/cli.js", "apply", plan.id, "--yes", "--expect-digest", plan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(blocked.status, 2, `${blocked.stdout}\n${blocked.stderr}`);
  assert.match(JSON.parse(blocked.stdout).blockers.join("\n"), /configured as live|never falls back/iu);
  assert.deepEqual(await readFile(fixture.sessionPath), before);

  const explicit = spawnSync("node", [
    "dist/cli.js", "apply", plan.id, "--yes", "--expect-digest", plan.digest,
    "--backend", "session", "--json"
  ], { env, encoding: "utf8" });
  assert.equal(explicit.status, 0, `${explicit.stdout}\n${explicit.stderr}`);
  assert.equal(JSON.parse(explicit.stdout).data.applied, true);
});

test("Apply Transaction rechecks config after preflight at the final mutation boundary", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const beforeSession = await readFile(fixture.sessionPath);
  const initialConfig = await readFile(fixture.configPath, "utf8");
  const changedConfig = initialConfig.replace("never_move = []", 'never_move = ["framer.com"]');
  const script = [
    'import { readdir, writeFile } from "node:fs/promises";',
    'import { discoverProfileContext } from "./dist/profile.js";',
    'import { readApplyArtifactLayout } from "./dist/apply-artifacts.js";',
    'import { loadStoredPlan } from "./dist/plans.js";',
    'import { applyStoredPlanClosedSession } from "./dist/apply-transaction.js";',
    "const context = await discoverProfileContext();",
    `const stored = await loadStoredPlan(context.profile.id, ${JSON.stringify(plan.id)});`,
    'const failAfterProvingInverse = async () => {',
    '  const layout = await readApplyArtifactLayout(context.profile.id);',
    '  const inverses = await readdir(layout.inverses);',
    '  if (inverses.length !== 1) throw new Error("inverse was not durable before commit");',
    `  await writeFile(${JSON.stringify(fixture.configPath)}, ${JSON.stringify(changedConfig)});`,
    '};',
    "const result = await applyStoredPlanClosedSession(context, stored, {",
    `  expectedDigest: ${JSON.stringify(plan.digest)},`,
    '  command: "fixture config race",',
    '  beforeCommit: failAfterProvingInverse',
    "});",
    "process.stdout.write(JSON.stringify(result));"
  ].join("\n");
  const apply = spawnSync("node", ["--input-type=module", "--eval", script], {
    cwd: process.cwd(),
    env,
    encoding: "utf8"
  });
  assert.equal(apply.status, 0, `${apply.stdout}\n${apply.stderr}`);
  const result = JSON.parse(apply.stdout);
  assert.equal(result.applied, false);
  assert.equal(result.failureKind, "safety");
  assert.equal(result.receipt.outcome, "blocked");
  assert.equal(result.receipt.mutationAttempted, false);
  assert.equal(result.receipt.inversePlanArtifact, null);
  assert.ok(result.receipt.operations.every((operation) => operation.status === "not_attempted"));
  assert.match(result.blocker, /effective config Drift.+final mutation boundary/i);
  const inverseArtifact = result.artifacts.find((artifact) => artifact.kind === "inverse_plan");
  assert.ok(inverseArtifact);
  const [applyProfileStore] = await readdir(join(fixture.stateDir, "apply-transactions"));
  const finalJournal = JSON.parse(await readFile(join(
    fixture.stateDir,
    "apply-transactions",
    applyProfileStore,
    "journals",
    `${result.receipt.journalArtifact.digest.slice("sha256:".length)}.json`
  ), "utf8"));
  const preflight = finalJournal.history.find((entry) => entry.stage === "preflight_ok");
  assert.deepEqual(preflight.evidence.inversePlanArtifact, {
    id: inverseArtifact.id,
    digest: inverseArtifact.digest
  });
  assert.ok(preflight.evidence.expectedAfterSnapshotRevision);
  assert.deepEqual(await readFile(fixture.sessionPath), beforeSession);
});

test("unexpected post-marker config I/O faults remain internal exit 4 despite a truthful blocked Receipt", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const beforeSession = await readFile(fixture.sessionPath);
  const script = [
    'import { chmod } from "node:fs/promises";',
    'import { discoverProfileContext } from "./dist/profile.js";',
    'import { loadStoredPlan } from "./dist/plans.js";',
    'import { applyStoredPlanClosedSession } from "./dist/apply-transaction.js";',
    'import { cliOutcomeForApplyTransaction } from "./dist/cli-outcome.js";',
    'const context = await discoverProfileContext();',
    `const stored = await loadStoredPlan(context.profile.id, ${JSON.stringify(plan.id)});`,
    'const result = await applyStoredPlanClosedSession(context, stored, {',
    `  expectedDigest: ${JSON.stringify(plan.digest)},`,
    '  command: "fixture unexpected config I/O fault",',
    `  beforeCommit: () => chmod(${JSON.stringify(fixture.configPath)}, 0o000)`,
    '});',
    'process.stdout.write(JSON.stringify({ result, disposition: cliOutcomeForApplyTransaction(result) }));'
  ].join("\n");
  const applied = spawnSync("node", ["--input-type=module", "--eval", script], {
    cwd: process.cwd(), env, encoding: "utf8"
  });
  await chmod(fixture.configPath, 0o600);
  assert.equal(applied.status, 0, `${applied.stdout}\n${applied.stderr}`);
  const data = JSON.parse(applied.stdout);
  assert.equal(data.result.applied, false);
  assert.equal(data.result.failureKind, "internal");
  assert.equal(data.result.receipt.outcome, "blocked");
  assert.equal(data.result.receipt.mutationAttempted, false);
  assert.equal(data.disposition.status, "internal_error");
  assert.equal(data.disposition.exitCode, 4);
  assert.deepEqual(await readFile(fixture.sessionPath), beforeSession);
});

test("Apply Transaction atomically restores a session writer racing its final commit", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const racedSession = await readJsonLz4(fixture.sessionPath);
  racedSession.tabs.push({
    zenSyncId: "tab-raced-at-commit",
    zenWorkspace: "w-space",
    pinned: false,
    entries: [{ url: "https://writer.example.test", title: "Concurrent writer" }]
  });
  const script = [
    'import { discoverProfileContext } from "./dist/profile.js";',
    'import { loadStoredPlan } from "./dist/plans.js";',
    'import { applyStoredPlanClosedSession } from "./dist/apply-transaction.js";',
    'import { writeJsonLz4 } from "./dist/mozlz4.js";',
    "const context = await discoverProfileContext();",
    `const stored = await loadStoredPlan(context.profile.id, ${JSON.stringify(plan.id)});`,
    "const result = await applyStoredPlanClosedSession(context, stored, {",
    `  expectedDigest: ${JSON.stringify(plan.digest)},`,
    '  command: "fixture atomic session race",',
    `  afterSourceValidation: () => writeJsonLz4(${JSON.stringify(fixture.sessionPath)}, ${JSON.stringify(racedSession)})`,
    "});",
    "process.stdout.write(JSON.stringify(result));"
  ].join("\n");
  const apply = spawnSync("node", ["--input-type=module", "--eval", script], {
    cwd: process.cwd(),
    env,
    encoding: "utf8"
  });
  assert.equal(apply.status, 0, `${apply.stdout}\n${apply.stderr}`);
  const result = JSON.parse(apply.stdout);
  assert.equal(result.applied, false);
  assert.equal(result.failureKind, "safety");
  assert.equal(result.receipt.outcome, "blocked");
  assert.equal(result.receipt.mutationAttempted, false);
  assert.ok(result.receipt.operations.every((operation) => operation.status === "not_attempted"));
  assert.match(result.blocker, /atomic commit.+Drift|Drift.+atomic commit/i);
  assert.deepEqual(await readJsonLz4(fixture.sessionPath), racedSession);
});

test("explicit pinned and essential inclusion creates Protection-bound move Operations", async () => {
  const fixture = await makeDailySortFixture();
  const env = {
    ...process.env,
    HOME: fixture.temp,
    PATH: `${fixture.binDir}:${process.env.PATH ?? ""}`,
    ZTS_ZEN_APP_SUPPORT_DIR: fixture.appSupportDir,
    ZTS_STATE_DIR: fixture.stateDir,
    ZTS_CONFIG_PATH: fixture.configPath
  };
  const base = ["dist/cli.js", "sort", "--all", "--engine", "rules", "--preview", "--json"];
  const defaultPreview = spawnSync("node", base, { env, encoding: "utf8" });
  assert.equal(defaultPreview.status, 0, `${defaultPreview.stdout}\n${defaultPreview.stderr}`);
  const defaultJson = JSON.parse(defaultPreview.stdout);
  const pinnedRef = defaultJson.data.snapshot.entities.find((entity) => entity.nativeId === "tab-pinned-github").ref;
  const essentialRef = defaultJson.data.snapshot.entities.find((entity) => entity.nativeId === "tab-essential-framer").ref;
  assert.equal(actionFor(defaultJson.data.plan, pinnedRef).disposition, "protected");
  assert.equal(actionFor(defaultJson.data.plan, essentialRef).disposition, "protected");

  const includedPreview = spawnSync(
    "node",
    [...base.slice(0, -1), "--include-pinned", "--include-essentials", "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(includedPreview.status, 0, `${includedPreview.stdout}\n${includedPreview.stderr}`);
  const includedJson = JSON.parse(includedPreview.stdout);
  for (const ref of [pinnedRef, essentialRef]) {
    const action = actionFor(includedJson.data.plan, ref);
    assert.equal(action.disposition, "move");
    assert.equal(action.operation.precondition.entityProtection.protected, true);
    assert.match(action.operation.precondition.entityProtection.requiredGrantId, /^grant:/);
  }
});

test("human dry-run renders a useful complete diff for the exact previewed Plan", async () => {
  const fixture = await makeDailySortFixture();
  const env = {
    ...process.env,
    HOME: fixture.temp,
    PATH: `${fixture.binDir}:${process.env.PATH ?? ""}`,
    ZTS_ZEN_APP_SUPPORT_DIR: fixture.appSupportDir,
    ZTS_STATE_DIR: fixture.stateDir,
    ZTS_CONFIG_PATH: fixture.configPath
  };
  const base = ["dist/cli.js", "sort", "--all", "--engine", "rules"];
  const preview = spawnSync("node", [...base, "--preview"], { env, encoding: "utf8" });
  assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  assert.match(preview.stdout, /Sort preview · all applicable Workspaces/);
  assert.match(preview.stdout, /Nothing changed\./);

  const dryRun = spawnSync("node", [...base, "--dry-run"], { env, encoding: "utf8" });
  assert.equal(dryRun.status, 0, `${dryRun.stdout}\n${dryRun.stderr}`);
  assert.match(dryRun.stdout, /Framer project/);
  assert.match(dryRun.stdout, /Space -> Portfolio Work/);
  assert.match(dryRun.stdout, /framer\.com/);
  assert.match(dryRun.stdout, /protected.+Would route to Stash/i);

  const scopedPreview = spawnSync(
    "node",
    ["dist/cli.js", "sort", "Tool Development", "--engine", "rules", "--preview", "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(scopedPreview.status, 0, `${scopedPreview.stdout}\n${scopedPreview.stderr}`);
  assert.equal(
    JSON.parse(scopedPreview.stdout).suggestedNextCommands[0],
    "zts sort 'Tool Development' --engine rules --dry-run"
  );
});

test("selected apply actions derive and persist a new exact Plan before consent", async () => {
  const fixture = await makeDailySortFixture();
  const env = {
    ...process.env,
    HOME: fixture.temp,
    PATH: `${fixture.binDir}:${process.env.PATH ?? ""}`,
    ZTS_ZEN_APP_SUPPORT_DIR: fixture.appSupportDir,
    ZTS_STATE_DIR: fixture.stateDir,
    ZTS_CONFIG_PATH: fixture.configPath
  };
  const beforeSession = await readFile(fixture.sessionPath);
  const preview = spawnSync(
    "node",
    ["dist/cli.js", "sort", "--all", "--engine", "rules", "--preview", "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  const previewJson = JSON.parse(preview.stdout);
  const selectedActionIds = previewJson.data.plan.actions
    .filter((action) => action.disposition === "move")
    .slice(0, 2)
    .map((action) => action.actionId);
  assert.equal(selectedActionIds.length, 2);

  const derive = spawnSync(
    "node",
    ["dist/cli.js", "apply", "latest", "--actions", selectedActionIds.join(","), "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(derive.status, 2, `${derive.stdout}\n${derive.stderr}`);
  const deriveJson = JSON.parse(derive.stdout);
  assert.equal(deriveJson.ok, false);
  assert.equal(deriveJson.data.applied, false);
  assert.equal(deriveJson.data.originalPlan.digest, previewJson.data.plan.digest);
  assert.notEqual(deriveJson.data.plan.digest, previewJson.data.plan.digest);
  assert.equal(deriveJson.data.plan.derivation.kind, "subset");
  assert.equal(deriveJson.data.plan.derivation.parentPlanDigest, previewJson.data.plan.digest);
  assert.deepEqual(deriveJson.data.plan.derivation.selectedActionIds, selectedActionIds);
  assert.deepEqual(deriveJson.data.plan.actions.map((action) => action.actionId), selectedActionIds);
  assert.match(deriveJson.blockers.join("\n"), /confirm the exact derived Plan/i);

  const stored = await execFileAsync("node", ["dist/cli.js", "plan", "show", deriveJson.data.plan.id, "--json"], { env });
  assert.equal(JSON.parse(stored.stdout).data.plan.digest, deriveJson.data.plan.digest);
  assert.deepEqual(await readFile(fixture.sessionPath), beforeSession);
});
