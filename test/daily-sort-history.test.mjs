import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { readJsonLz4, writeJsonLz4 } from "../dist/mozlz4.js";
import { sha256Canonical } from "../dist/domain/digest.js";
import { APPLY_STORE_ACCOUNTING_MAX_BYTES } from "../dist/apply-store-accounting.js";
import {
  dailySortEnv,
  execFileAsync,
  makeDailySortFixture,
  previewDailyPlan,
  snapshotFileTree
} from "./daily-sort-support.mjs";

test("exact confirmed subset Plan applies only its selected Operations and writes a domain Receipt", async () => {
  const fixture = await makeDailySortFixture();
  const env = {
    ...process.env,
    HOME: fixture.temp,
    PATH: `${fixture.binDir}:${process.env.PATH ?? ""}`,
    ZTS_ZEN_APP_SUPPORT_DIR: fixture.appSupportDir,
    ZTS_STATE_DIR: fixture.stateDir,
    ZTS_CONFIG_PATH: fixture.configPath
  };
  const preview = spawnSync(
    "node",
    ["dist/cli.js", "sort", "--all", "--engine", "rules", "--preview", "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  const previewJson = JSON.parse(preview.stdout);
  const moveActions = previewJson.data.plan.actions.filter((action) => action.disposition === "move");
  const selectedActionIds = moveActions.slice(0, 2).map((action) => action.actionId);
  const unselectedAction = moveActions[2];
  assert.equal(selectedActionIds.length, 2);
  assert.ok(unselectedAction);

  const derive = spawnSync(
    "node",
    ["dist/cli.js", "apply", "latest", "--actions", selectedActionIds.join(","), "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(derive.status, 2, `${derive.stdout}\n${derive.stderr}`);
  const derivedPlan = JSON.parse(derive.stdout).data.plan;
  const apply = spawnSync(
    "node",
    [
      "dist/cli.js",
      "apply",
      derivedPlan.id,
      "--yes",
      "--expect-digest",
      derivedPlan.digest,
      "--json"
    ],
    { env, encoding: "utf8" }
  );
  assert.equal(apply.status, 0, `${apply.stdout}\n${apply.stderr}`);
  const applyJson = JSON.parse(apply.stdout);
  assert.equal(applyJson.ok, true);
  assert.equal(applyJson.data.applied, true);
  assert.equal(applyJson.data.plan.digest, derivedPlan.digest);
  assert.equal(applyJson.data.authorization.planDigest, derivedPlan.digest);
  assert.deepEqual(applyJson.data.authorization.authorizedActionIds, selectedActionIds);
  assert.equal(applyJson.data.receipt.outcome, "applied");
  assert.equal(applyJson.data.receipt.planDigest, derivedPlan.digest);
  assert.deepEqual(applyJson.data.receipt.operations.map((operation) => operation.actionId), selectedActionIds);
  assert.ok(applyJson.data.receipt.backupArtifact);
  assert.ok(applyJson.data.receipt.inversePlanArtifact);

  const afterSession = await readJsonLz4(fixture.sessionPath);
  const entities = new Map(previewJson.data.snapshot.entities.map((entity) => [entity.ref, entity]));
  for (const action of derivedPlan.actions) {
    const nativeId = entities.get(action.operation.entityRef).nativeId;
    const rawTab = afterSession.tabs.find((tab) => tab.zenSyncId === nativeId);
    assert.equal(rawTab.zenWorkspace, action.operation.expectedPostState.workspaceId);
  }
  const unselectedNativeId = entities.get(unselectedAction.operation.entityRef).nativeId;
  const unselectedTab = afterSession.tabs.find((tab) => tab.zenSyncId === unselectedNativeId);
  assert.equal(unselectedTab.zenWorkspace, unselectedAction.operation.precondition.sourceWorkspace.workspaceId);

  const list = await execFileAsync("node", ["dist/cli.js", "apply", "list", "--json"], { env });
  const listed = JSON.parse(list.stdout).data.receipts[0];
  assert.equal(listed.id, applyJson.data.receipt.id);
  assert.equal(listed.kind, "saved_plan");
  assert.equal(listed.planDigest, derivedPlan.digest);

  const verify = await execFileAsync("node", ["dist/cli.js", "apply", "verify", applyJson.data.receipt.id, "--json"], { env });
  const verifyJson = JSON.parse(verify.stdout);
  assert.equal(verifyJson.ok, true);
  assert.equal(verifyJson.data.report.receipt.planDigest, derivedPlan.digest);
  assert.equal(verifyJson.data.report.verification.checkedOperations, selectedActionIds.length);
  assert.equal(verifyJson.data.report.verification.mismatchCount, 0);
});

test("missing unfinished/history indexes fail closed without rewriting canonical Receipt locators", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const initialPlan = previewDailyPlan(env);
  const firstAction = initialPlan.actions.find((action) => action.disposition === "move");
  const derive = spawnSync("node", [
    "dist/cli.js", "apply", initialPlan.id, "--actions", firstAction.actionId, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(derive.status, 2, `${derive.stdout}\n${derive.stderr}`);
  const firstPlan = JSON.parse(derive.stdout).data.plan;
  const firstApply = spawnSync("node", [
    "dist/cli.js", "apply", firstPlan.id, "--yes", "--expect-digest", firstPlan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(firstApply.status, 0, `${firstApply.stdout}\n${firstApply.stderr}`);
  const firstReceipt = JSON.parse(firstApply.stdout).data.receipt;
  const transactionSegment = firstReceipt.id.slice("receipt:".length).replace(/[^A-Za-z0-9._-]+/gu, "-");
  const tree = await snapshotFileTree(fixture.stateDir);
  const pointerKey = Object.keys(tree).find((path) =>
    path.endsWith(`/transactions/${transactionSegment}/receipt-pointer.json`)
  );
  const intentKey = Object.keys(tree).find((path) =>
    path.endsWith(`/transactions/${transactionSegment}/receipt-intent.json`)
  );
  const indexKey = Object.keys(tree).find((path) => path.endsWith("/unfinished/index.json"));
  const historyHeadKey = Object.keys(tree).find((path) => path.endsWith("/receipt-history/head.json"));
  const inverseKey = Object.keys(tree).find((path) =>
    path.endsWith(`/inverse-plans/${firstReceipt.inversePlanArtifact.digest.slice("sha256:".length)}.json`)
  );
  assert.ok(pointerKey && intentKey && indexKey && historyHeadKey && inverseKey);
  const inverseEnvelope = JSON.parse(await readFile(join(fixture.stateDir, inverseKey), "utf8"));
  await writeFile(join(fixture.stateDir, inverseKey), `${JSON.stringify(inverseEnvelope.plan, null, 2)}\n`);
  await rm(join(fixture.stateDir, indexKey));
  await rm(join(fixture.stateDir, historyHeadKey, ".."), { recursive: true });

  const secondPlan = previewDailyPlan(env);
  const secondApply = spawnSync("node", [
    "dist/cli.js", "apply", secondPlan.id, "--yes", "--expect-digest", secondPlan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(secondApply.status, 2, `${secondApply.stdout}\n${secondApply.stderr}`);
  assert.match(
    JSON.parse(secondApply.stdout).blockers.join("\n"),
    /automatic legacy or missing-head migration is disabled/iu
  );
  await assert.doesNotReject(() => readFile(join(fixture.stateDir, pointerKey)));
  await assert.doesNotReject(() => readFile(join(fixture.stateDir, intentKey)));
  await assert.rejects(() => readFile(join(fixture.stateDir, indexKey)), /ENOENT/);

  const verify = spawnSync("node", [
    "dist/cli.js", "apply", "verify", firstReceipt.id, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(verify.status, 0, `${verify.stdout}\n${verify.stderr}`);
  assert.equal(JSON.parse(verify.stdout).data.report.inversePlanReplayability, "legacy_unbound");
  const list = spawnSync("node", ["dist/cli.js", "apply", "list", "--json"], { env, encoding: "utf8" });
  assert.equal(list.status, 2, `${list.stdout}\n${list.stderr}`);
  assert.equal(JSON.parse(list.stdout).data.outcome.status, "blocked");
  assert.match(JSON.parse(list.stdout).blockers.join("\n"), /no complete ready head/iu);
});

test("missing ready history head blocks Apply and cursor reads without implicit rebuild", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const initial = previewDailyPlan(env);
  const firstAction = initial.actions.find((action) => action.disposition === "move");
  const derive = spawnSync("node", [
    "dist/cli.js", "apply", initial.id, "--actions", firstAction.actionId, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(derive.status, 2, `${derive.stdout}\n${derive.stderr}`);
  const firstPlan = JSON.parse(derive.stdout).data.plan;
  const firstApply = spawnSync("node", [
    "dist/cli.js", "apply", firstPlan.id, "--yes", "--expect-digest", firstPlan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(firstApply.status, 0, `${firstApply.stdout}\n${firstApply.stderr}`);
  const firstReceipt = JSON.parse(firstApply.stdout).data.receipt;

  const staleApply = spawnSync("node", [
    "dist/cli.js", "apply", firstPlan.id, "--yes", "--expect-digest", firstPlan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(staleApply.status, 2, `${staleApply.stdout}\n${staleApply.stderr}`);
  const staleReceipt = JSON.parse(staleApply.stdout).data.receipt;
  assert.equal(staleReceipt.outcome, "blocked");

  const beforeRebuildPage = JSON.parse(spawnSync(
    "node", ["dist/cli.js", "apply", "list", "--limit", "1", "--json"], { env, encoding: "utf8" }
  ).stdout);
  assert.equal(beforeRebuildPage.data.receipts.length, 1);
  assert.ok(beforeRebuildPage.data.history.nextCursor);
  const stableCursor = beforeRebuildPage.data.history.nextCursor;

  const tree = await snapshotFileTree(fixture.stateDir);
  const headKey = Object.keys(tree).find((path) => path.endsWith("/receipt-history/head.json"));
  assert.ok(headKey);
  await rm(join(fixture.stateDir, headKey));

  const next = previewDailyPlan(env);
  const nextAction = next.actions.find((action) => action.disposition === "move");
  assert.ok(nextAction);
  const deriveNext = spawnSync("node", [
    "dist/cli.js", "apply", next.id, "--actions", nextAction.actionId, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(deriveNext.status, 2, `${deriveNext.stdout}\n${deriveNext.stderr}`);
  const nextPlan = JSON.parse(deriveNext.stdout).data.plan;
  const nextApply = spawnSync("node", [
    "dist/cli.js", "apply", nextPlan.id, "--yes", "--expect-digest", nextPlan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(nextApply.status, 2, `${nextApply.stdout}\n${nextApply.stderr}`);
  assert.match(JSON.parse(nextApply.stdout).blockers.join("\n"), /missing-head migration is disabled/iu);

  const resumed = spawnSync("node", [
    "dist/cli.js", "apply", "list", "--limit", "1", "--cursor", stableCursor, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(resumed.status, 2, `${resumed.stdout}\n${resumed.stderr}`);
  assert.equal(JSON.parse(resumed.stdout).data.outcome.status, "blocked");
  assert.equal(resumed.stderr, "");
  assert.match(JSON.parse(resumed.stdout).blockers.join("\n"), /no complete ready head/iu);

  const all = spawnSync(
    "node", ["dist/cli.js", "apply", "list", "--limit", "10", "--json"], { env, encoding: "utf8" }
  );
  assert.equal(all.status, 2, `${all.stdout}\n${all.stderr}`);
  assert.equal(JSON.parse(all.stdout).data.outcome.status, "blocked");
  assert.match(JSON.parse(all.stdout).blockers.join("\n"), /no complete ready head/iu);
  const after = await snapshotFileTree(fixture.stateDir);
  assert.equal(Object.keys(after).some((path) => path.endsWith("/receipt-history/head.json")), false);
  assert.ok(firstReceipt.id && staleReceipt.id);
});

test("concurrent fresh-store bootstraps serialize accounting, unfinished index, and ready history", async () => {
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
    const { ensureApplyReceiptSummaryHistory, listTransactionReceipts } = await import("../dist/apply-transaction.js");
    const layout = await applyArtifactLayout(plan.profileId);
    let releaseFirst;
    let firstOwnsMigration;
    const firstOwns = new Promise((resolve) => { firstOwnsMigration = resolve; });
    const firstMayContinue = new Promise((resolve) => { releaseFirst = resolve; });
    const first = ensureApplyReceiptSummaryHistory(layout, plan.profileId, {
      afterMigrationLock: async () => {
        firstOwnsMigration();
        await firstMayContinue;
      }
    });
    await firstOwns;
    let secondSettled = false;
    const second = ensureApplyReceiptSummaryHistory(layout, plan.profileId).finally(() => {
      secondSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(secondSettled, false);
    releaseFirst();
    await Promise.all([first, second]);

    const history = await listTransactionReceipts(plan.profileId, { limit: 10 });
    assert.deepEqual(history, []);
    const after = await snapshotFileTree(fixture.stateDir);
    assert.equal(Object.keys(after).some((path) => path.endsWith("/receipt-history/history.lock")), true);
    assert.equal(Object.keys(after).some((path) => path.endsWith("/receipt-history/head.json")), true);
    assert.equal(Object.keys(after).some((path) => path.endsWith("/unfinished/index.json")), true);
    assert.equal(Object.keys(after).some((path) => path.endsWith("/store-accounting.json")), true);
    assert.equal(Object.keys(after).filter((path) => path.endsWith(".node.json")).length, 0);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  const apply = spawnSync("node", [
    "dist/cli.js", "apply", plan.id, "--yes", "--expect-digest", plan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(apply.status, 0, `${apply.stdout}\n${apply.stderr}`);
});

test("fresh bootstrap resumes an exact accounting rebase after all artifacts are durable", async () => {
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
    const {
      ensureApplyReceiptSummaryHistory
    } = await import("../dist/apply-transaction.js");
    const {
      readApplyStoreAccounting
    } = await import("../dist/apply-store-accounting.js");
    const layout = await applyArtifactLayout(plan.profileId);
    await assert.rejects(
      ensureApplyReceiptSummaryHistory(layout, plan.profileId, {
        afterFreshBootstrapArtifacts: () => {
          throw new Error("fixture crash before exact bootstrap rebase");
        }
      }),
      /fixture crash before exact bootstrap rebase/
    );
    const conservative = await readApplyStoreAccounting(layout, plan.profileId);
    assert.ok(conservative);
    assert.ok(conservative.baselineBytes > 16 * 1024 * 1024);

    await ensureApplyReceiptSummaryHistory(layout, plan.profileId);
    const rebased = await readApplyStoreAccounting(layout, plan.profileId);
    assert.ok(rebased);
    const tree = await snapshotFileTree(fixture.stateDir);
    const accountingKey = Object.keys(tree).find((key) => key.endsWith("/store-accounting.json"));
    assert.ok(accountingKey);
    const applyRoot = dirname(accountingKey);
    const entries = Object.entries(tree).filter(([key]) =>
      key !== `${applyRoot}/` && key.startsWith(`${applyRoot}/`)
    );
    const accountingBytes = Buffer.from(tree[accountingKey], "base64").byteLength;
    const exactBytes = entries.reduce((total, [, value]) =>
      value === "directory" ? total : total + Buffer.from(value, "base64").byteLength, 0
    ) - accountingBytes + APPLY_STORE_ACCOUNTING_MAX_BYTES;
    assert.equal(rebased.baselineBytes, exactBytes);
    assert.equal(rebased.baselineEntries, entries.length);
    assert.ok(rebased.baselineBytes < conservative.baselineBytes);

    await ensureApplyReceiptSummaryHistory(layout, plan.profileId);
    assert.deepEqual(await readApplyStoreAccounting(layout, plan.profileId), rebased);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("fresh bootstrap reconciles an exact unfinished-index publication residue", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const crashScript = [
    'import { applyArtifactLayout } from "./dist/apply-artifacts.js";',
    'import { initializeApplyUnfinishedIndex } from "./dist/apply-unfinished-store.js";',
    `const layout = await applyArtifactLayout(${JSON.stringify(plan.profileId)});`,
    `await initializeApplyUnfinishedIndex(layout, ${JSON.stringify(plan.profileId)}, {`,
    '  afterLink: () => process.exit(67)',
    '});'
  ].join("\n");
  const crashed = spawnSync("node", ["--input-type=module", "--eval", crashScript], {
    cwd: process.cwd(), env, encoding: "utf8"
  });
  assert.equal(crashed.status, 67, `${crashed.stdout}\n${crashed.stderr}`);
  const before = await snapshotFileTree(fixture.stateDir);
  assert.equal(Object.keys(before).some((path) => path.endsWith("/unfinished/index.json")), true);
  assert.equal(Object.keys(before).some((path) => /\/unfinished\/\.tmp-.*\.artifact$/u.test(path)), true);

  const apply = spawnSync("node", [
    "dist/cli.js", "apply", plan.id, "--yes", "--expect-digest", plan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(apply.status, 0, `${apply.stdout}\n${apply.stderr}`);
  const after = await snapshotFileTree(fixture.stateDir);
  assert.equal(Object.keys(after).some((path) => /\/unfinished\/\.tmp-/u.test(path)), false);
});

test("markerless Receipt lookup requires ready-history reachability and complete payload closure", async () => {
  const orphanFixture = await makeDailySortFixture();
  const orphanEnv = dailySortEnv(orphanFixture);
  const orphanPlan = previewDailyPlan(orphanEnv);
  const orphanApply = spawnSync("node", [
    "dist/cli.js", "apply", orphanPlan.id, "--yes", "--expect-digest", orphanPlan.digest, "--json"
  ], { env: orphanEnv, encoding: "utf8" });
  assert.equal(orphanApply.status, 0, `${orphanApply.stdout}\n${orphanApply.stderr}`);
  const orphanReceipt = JSON.parse(orphanApply.stdout).data.receipt;
  const orphanTree = await snapshotFileTree(orphanFixture.stateDir);
  const orphanHeadKey = Object.keys(orphanTree).find((path) => path.endsWith("/receipt-history/head.json"));
  assert.ok(orphanHeadKey);
  const orphanHead = JSON.parse(await readFile(join(orphanFixture.stateDir, orphanHeadKey), "utf8"));
  orphanHead.entryCount = 0;
  orphanHead.latestNodeDigest = null;
  orphanHead.latestTransactionId = null;
  orphanHead.latestReceiptDigest = null;
  const { revision: _orphanRevision, ...orphanHeadContent } = orphanHead;
  orphanHead.revision = sha256Canonical(orphanHeadContent);
  await writeFile(join(orphanFixture.stateDir, orphanHeadKey), `${JSON.stringify(orphanHead, null, 2)}\n`);
  const orphanVerify = spawnSync(
    "node", ["dist/cli.js", "apply", "verify", orphanReceipt.id, "--json"], { env: orphanEnv, encoding: "utf8" }
  );
  assert.equal(orphanVerify.status, 4, `${orphanVerify.stdout}\n${orphanVerify.stderr}`);
  assert.equal(orphanVerify.stderr, "");
  const orphanVerifyOutput = JSON.parse(orphanVerify.stdout);
  assert.equal(orphanVerifyOutput.data.outcome.status, "internal_error");
  assert.match(orphanVerifyOutput.blockers.join("\n"), /not reachable from ready history/iu);

  const missingFixture = await makeDailySortFixture();
  const missingEnv = dailySortEnv(missingFixture);
  const missingPlan = previewDailyPlan(missingEnv);
  const missingApply = spawnSync("node", [
    "dist/cli.js", "apply", missingPlan.id, "--yes", "--expect-digest", missingPlan.digest, "--json"
  ], { env: missingEnv, encoding: "utf8" });
  assert.equal(missingApply.status, 0, `${missingApply.stdout}\n${missingApply.stderr}`);
  const missingReceipt = JSON.parse(missingApply.stdout).data.receipt;
  const missingSegment = missingReceipt.id.slice("receipt:".length).replace(/[^A-Za-z0-9._-]+/gu, "-");
  const missingTree = await snapshotFileTree(missingFixture.stateDir);
  const missingTransactionKey = Object.keys(missingTree).find((path) =>
    path.endsWith(`/transactions/${missingSegment}/`)
  );
  assert.ok(missingTransactionKey);
  await rm(join(missingFixture.stateDir, missingTransactionKey), { recursive: true });
  const missingVerify = spawnSync(
    "node", ["dist/cli.js", "apply", "verify", missingReceipt.id, "--json"], { env: missingEnv, encoding: "utf8" }
  );
  assert.equal(missingVerify.status, 4, `${missingVerify.stdout}\n${missingVerify.stderr}`);
  assert.equal(missingVerify.stderr, "");
  const missingVerifyOutput = JSON.parse(missingVerify.stdout);
  assert.equal(missingVerifyOutput.data.outcome.status, "internal_error");
  assert.match(missingVerifyOutput.blockers.join("\n"), /ready Apply Receipt.*missing.*transaction directory/iu);
});

test("history corruption fails closed and cursors are authenticated", async () => {
  const firstFixture = await makeDailySortFixture();
  const firstEnv = dailySortEnv(firstFixture);
  const firstPlan = previewDailyPlan(firstEnv);
  const firstApply = spawnSync("node", [
    "dist/cli.js", "apply", firstPlan.id, "--yes", "--expect-digest", firstPlan.digest, "--json"
  ], { env: firstEnv, encoding: "utf8" });
  assert.equal(firstApply.status, 0, `${firstApply.stdout}\n${firstApply.stderr}`);
  const firstTree = await snapshotFileTree(firstFixture.stateDir);
  const nodeKey = Object.keys(firstTree).find((path) => path.endsWith(".node.json"));
  const headKey = Object.keys(firstTree).find((path) => path.endsWith("/receipt-history/head.json"));
  assert.ok(nodeKey && headKey);
  const node = JSON.parse(await readFile(join(firstFixture.stateDir, nodeKey), "utf8"));
  const head = JSON.parse(await readFile(join(firstFixture.stateDir, headKey), "utf8"));
  const originalHead = structuredClone(head);
  assert.match(head.generationId, /^historygen:[a-f0-9]{64}$/);
  assert.match(head.cursorHmacSecret, /^[a-f0-9]{64}$/);
  assert.equal(node.generationId, head.generationId);
  const originalNode = structuredClone(node);
  node.padding = "x".repeat(20 * 1024);
  await writeFile(join(firstFixture.stateDir, nodeKey), `${JSON.stringify(node, null, 2)}\n`);
  const corruptedNodeTree = await snapshotFileTree(firstFixture.stateDir);
  const corruptedNodeList = spawnSync(
    "node", ["dist/cli.js", "apply", "list", "--json"], { env: firstEnv, encoding: "utf8" }
  );
  assert.equal(corruptedNodeList.status, 4, `${corruptedNodeList.stdout}\n${corruptedNodeList.stderr}`);
  const corruptedNodeOutput = JSON.parse(corruptedNodeList.stdout);
  assert.equal(corruptedNodeOutput.data.outcome.status, "internal_error");
  assert.match(corruptedNodeOutput.blockers.join("\n"), /history node|read limit|unknown or missing fields/iu);
  assert.deepEqual(await snapshotFileTree(firstFixture.stateDir), corruptedNodeTree);

  await writeFile(join(firstFixture.stateDir, nodeKey), `${JSON.stringify(originalNode, null, 2)}\n`);
  head.cursorHmacSecret = "not-a-secret";
  await writeFile(join(firstFixture.stateDir, headKey), `${JSON.stringify(head, null, 2)}\n`);
  const corruptedHeadTree = await snapshotFileTree(firstFixture.stateDir);
  const corruptedHeadList = spawnSync(
    "node", ["dist/cli.js", "apply", "list", "--json"], { env: firstEnv, encoding: "utf8" }
  );
  assert.equal(corruptedHeadList.status, 4, `${corruptedHeadList.stdout}\n${corruptedHeadList.stderr}`);
  const corruptedHeadOutput = JSON.parse(corruptedHeadList.stdout);
  assert.equal(corruptedHeadOutput.data.outcome.status, "internal_error");
  assert.match(corruptedHeadOutput.blockers.join("\n"), /history head|invalid/iu);
  assert.deepEqual(await snapshotFileTree(firstFixture.stateDir), corruptedHeadTree);

  const foreignHead = { ...originalHead, profileId: "profile:foreign-fixture" };
  const { revision: _foreignRevision, ...foreignContent } = foreignHead;
  foreignHead.revision = sha256Canonical(foreignContent);
  await writeFile(join(firstFixture.stateDir, headKey), `${JSON.stringify(foreignHead, null, 2)}\n`);
  const foreignHeadList = spawnSync(
    "node", ["dist/cli.js", "apply", "list", "--json"], { env: firstEnv, encoding: "utf8" }
  );
  assert.equal(foreignHeadList.status, 4, `${foreignHeadList.stdout}\n${foreignHeadList.stderr}`);
  const foreignHeadOutput = JSON.parse(foreignHeadList.stdout);
  assert.equal(foreignHeadOutput.data.outcome.status, "internal_error");
  assert.match(foreignHeadOutput.blockers.join("\n"), /different Profile/iu);

  const cursorFixture = await makeDailySortFixture();
  const cursorEnv = dailySortEnv(cursorFixture);
  const cursorPlan = previewDailyPlan(cursorEnv);
  const cursorApply = spawnSync("node", [
    "dist/cli.js", "apply", cursorPlan.id, "--yes", "--expect-digest", cursorPlan.digest, "--json"
  ], { env: cursorEnv, encoding: "utf8" });
  assert.equal(cursorApply.status, 0, `${cursorApply.stdout}\n${cursorApply.stderr}`);
  const cursorBlockedApply = spawnSync("node", [
    "dist/cli.js", "apply", cursorPlan.id, "--yes", "--expect-digest", cursorPlan.digest, "--json"
  ], { env: cursorEnv, encoding: "utf8" });
  assert.equal(cursorBlockedApply.status, 2, `${cursorBlockedApply.stdout}\n${cursorBlockedApply.stderr}`);
  const cursorList = JSON.parse(spawnSync(
    "node", ["dist/cli.js", "apply", "list", "--limit", "1", "--json"], { env: cursorEnv, encoding: "utf8" }
  ).stdout);
  const directCursor = cursorList.data.history.nextCursor;
  assert.match(directCursor, /^ztsrh4\./);

  const forgedCursor = `${directCursor.slice(0, -1)}${directCursor.endsWith("0") ? "1" : "0"}`;
  const forged = spawnSync("node", [
    "dist/cli.js", "apply", "list", "--limit", "1", "--cursor", forgedCursor, "--json"
  ], { env: cursorEnv, encoding: "utf8" });
  assert.equal(forged.status, 1, `${forged.stdout}\n${forged.stderr}`);
  assert.equal(forged.stderr, "");
  assert.match(JSON.parse(forged.stdout).blockers.join("\n"), /cursor authentication is invalid/);

  const otherFixture = await makeDailySortFixture();
  const otherEnv = dailySortEnv(otherFixture);
  const otherPlan = previewDailyPlan(otherEnv);
  const otherApply = spawnSync("node", [
    "dist/cli.js", "apply", otherPlan.id, "--yes", "--expect-digest", otherPlan.digest, "--json"
  ], { env: otherEnv, encoding: "utf8" });
  assert.equal(otherApply.status, 0, `${otherApply.stdout}\n${otherApply.stderr}`);
  const crossProfile = spawnSync("node", [
    "dist/cli.js", "apply", "list", "--limit", "1", "--cursor", directCursor, "--json"
  ], { env: otherEnv, encoding: "utf8" });
  assert.equal(crossProfile.status, 1, `${crossProfile.stdout}\n${crossProfile.stderr}`);
  assert.equal(crossProfile.stderr, "");
  assert.match(JSON.parse(crossProfile.stdout).blockers.join("\n"), /another Profile/);
});

test("Receipt publication rejects oversized canonical content before touching its transaction artifacts", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const apply = spawnSync("node", [
    "dist/cli.js", "apply", plan.id, "--yes", "--expect-digest", plan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(apply.status, 0, `${apply.stdout}\n${apply.stderr}`);
  const receipt = JSON.parse(apply.stdout).data.receipt;
  const transactionSegment = receipt.id.slice("receipt:".length).replace(/[^A-Za-z0-9._-]+/gu, "-");
  const tree = await snapshotFileTree(fixture.stateDir);
  const transactionRootKey = Object.keys(tree).find((path) =>
    path.endsWith(`/transactions/${transactionSegment}/`)
  );
  assert.ok(transactionRootKey);

  const previous = new Map();
  for (const key of ["HOME", "PATH", "ZTS_ZEN_APP_SUPPORT_DIR", "ZTS_STATE_DIR", "ZTS_CONFIG_PATH"]) {
    previous.set(key, process.env[key]);
    process.env[key] = env[key];
  }
  try {
    const { readApplyArtifactLayout } = await import("../dist/apply-artifacts.js");
    const { publishApplyReceipt } = await import("../dist/apply-receipt-store.js");
    const layout = await readApplyArtifactLayout(plan.profileId);
    const oversized = {
      ...receipt,
      unexpectedPadding: "x".repeat((16 * 1024 * 1024) + 1)
    };
    await assert.rejects(
      () => publishApplyReceipt(
        layout,
        join(fixture.stateDir, transactionRootKey),
        oversized,
        { inversePlanReplayability: "bound_snapshot", causalSourceReceiptId: null, causalSourceReceiptDigest: null }
      ),
      /Apply Receipt exceeds the 16777216-byte write limit/
    );
    assert.deepEqual(await snapshotFileTree(fixture.stateDir), tree);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("missing history plus missing transaction journal fails closed without implicit repair", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const apply = spawnSync("node", [
    "dist/cli.js", "apply", plan.id, "--yes", "--expect-digest", plan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(apply.status, 0, `${apply.stdout}\n${apply.stderr}`);
  const tree = await snapshotFileTree(fixture.stateDir);
  const historyDirectoryKey = Object.keys(tree).find((path) => path.endsWith("/receipt-history/"));
  const journalKey = Object.keys(tree).find((path) => path.includes("/transactions/") && path.endsWith("/journal.json"));
  assert.ok(historyDirectoryKey && journalKey);
  await rm(join(fixture.stateDir, historyDirectoryKey), { recursive: true });
  await rm(join(fixture.stateDir, journalKey));

  const list = spawnSync("node", ["dist/cli.js", "apply", "list", "--json"], { env, encoding: "utf8" });
  assert.equal(list.status, 2, `${list.stdout}\n${list.stderr}`);
  assert.equal(JSON.parse(list.stdout).data.outcome.status, "blocked");
  assert.match(JSON.parse(list.stdout).blockers.join("\n"), /no complete ready head.*migration is disabled/iu);
  const after = await snapshotFileTree(fixture.stateDir);
  const headKey = Object.keys(after).find((path) => path.endsWith("/receipt-history/head.json"));
  assert.equal(headKey, undefined, "failed migration must not publish a ready head");
  assert.equal(Object.keys(after).some((path) => path.endsWith(".node.json")), false);
});

test("missing history plus malformed transaction journal fails closed without implicit repair", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const apply = spawnSync("node", [
    "dist/cli.js", "apply", plan.id, "--yes", "--expect-digest", plan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(apply.status, 0, `${apply.stdout}\n${apply.stderr}`);
  const receipt = JSON.parse(apply.stdout).data.receipt;
  const tree = await snapshotFileTree(fixture.stateDir);
  const historyDirectoryKey = Object.keys(tree).find((path) => path.endsWith("/receipt-history/"));
  const journalKey = Object.keys(tree).find((path) => path.includes("/transactions/") && path.endsWith("/journal.json"));
  assert.ok(historyDirectoryKey && journalKey);
  await rm(join(fixture.stateDir, historyDirectoryKey), { recursive: true });
  await writeFile(join(fixture.stateDir, journalKey), `${JSON.stringify({
    transactionId: receipt.id.slice("receipt:".length),
    profileId: receipt.profileId
  })}\n`);

  const list = spawnSync("node", ["dist/cli.js", "apply", "list", "--json"], { env, encoding: "utf8" });
  assert.equal(list.status, 2, `${list.stdout}\n${list.stderr}`);
  assert.equal(JSON.parse(list.stdout).data.outcome.status, "blocked");
  assert.match(JSON.parse(list.stdout).blockers.join("\n"), /no complete ready head.*migration is disabled/iu);
  const after = await snapshotFileTree(fixture.stateDir);
  const headKey = Object.keys(after).find((path) => path.endsWith("/receipt-history/head.json"));
  assert.equal(headKey, undefined, "failed migration must not publish a ready head");
  assert.equal(Object.keys(after).some((path) => path.endsWith(".node.json")), false);
});

test("history pagination flags are rejected outside apply list without stack output", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const run = spawnSync(
    "node", ["dist/cli.js", "apply", "latest", "--limit", "1", "--json"], { env, encoding: "utf8" }
  );
  assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`);
  assert.equal(run.stderr, "");
  const output = JSON.parse(run.stdout);
  assert.equal(output.ok, false);
  assert.match(output.blockers.join("\n"), /only valid with zts apply list/);
});

test("saved Plan apply requires exact digest consent before creating a transaction", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const preview = spawnSync(
    "node",
    ["dist/cli.js", "sort", "--all", "--engine", "rules", "--preview", "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  const before = await readFile(fixture.sessionPath);

  const missing = spawnSync("node", ["dist/cli.js", "apply", "latest", "--yes", "--json"], {
    env,
    encoding: "utf8"
  });
  assert.equal(missing.status, 1, `${missing.stdout}\n${missing.stderr}`);
  assert.match(JSON.parse(missing.stdout).blockers.join("\n"), /requires --expect-digest/);

  const wrong = spawnSync(
    "node",
    ["dist/cli.js", "apply", "latest", "--yes", "--expect-digest", `sha256:${"0".repeat(64)}`, "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(wrong.status, 1, `${wrong.stdout}\n${wrong.stderr}`);
  assert.match(JSON.parse(wrong.stdout).blockers.join("\n"), /does not match selected Plan/);
  assert.deepEqual(await readFile(fixture.sessionPath), before);
  await assert.rejects(() => readdir(join(fixture.stateDir, "apply-transactions")), /ENOENT/);
});

test("confirmed saved Plan apply fails the whole Plan on Snapshot Drift", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const preview = spawnSync(
    "node",
    ["dist/cli.js", "sort", "--all", "--engine", "rules", "--preview", "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  const previewJson = JSON.parse(preview.stdout);
  const selected = previewJson.data.plan.actions.filter((action) => action.disposition === "move").slice(0, 2);
  const derive = spawnSync(
    "node",
    ["dist/cli.js", "apply", "latest", "--actions", selected.map((action) => action.actionId).join(","), "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(derive.status, 2, `${derive.stdout}\n${derive.stderr}`);
  const derivedPlan = JSON.parse(derive.stdout).data.plan;

  const drifted = await readJsonLz4(fixture.sessionPath);
  const firstNativeId = previewJson.data.snapshot.entities.find(
    (entity) => entity.ref === selected[0].operation.entityRef
  ).nativeId;
  drifted.tabs.find((tab) => tab.zenSyncId === firstNativeId).zenWorkspace = "w-stash";
  await writeJsonLz4(fixture.sessionPath, drifted);
  const beforeApply = await readFile(fixture.sessionPath);

  const apply = spawnSync(
    "node",
    ["dist/cli.js", "apply", derivedPlan.id, "--yes", "--expect-digest", derivedPlan.digest, "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(apply.status, 2, `${apply.stdout}\n${apply.stderr}`);
  assert.match(JSON.parse(apply.stdout).blockers.join("\n"), /exact Snapshot|bound to the supplied exact Snapshot/);
  assert.deepEqual(await readFile(fixture.sessionPath), beforeApply);
});

test("closed-session transaction refuses when Zen starts before confirmed apply", async () => {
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
  await writeFile(
    join(fixture.binDir, "ps"),
    `#!/bin/sh\nprintf '%s\\n' '4242 /Applications/Zen.app/Contents/MacOS/zen --profile ${fixture.profilePath}'\n`
  );

  const apply = spawnSync(
    "node",
    ["dist/cli.js", "apply", plan.id, "--yes", "--expect-digest", plan.digest, "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(apply.status, 2, `${apply.stdout}\n${apply.stderr}`);
  assert.match(JSON.parse(apply.stdout).blockers.join("\n"), /Zen owns or may own the target Profile/);
  assert.deepEqual(await readFile(fixture.sessionPath), before);
});
