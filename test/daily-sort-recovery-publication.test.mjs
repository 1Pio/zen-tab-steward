import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { createPlan } from "../dist/domain/change.js";
import { sha256Canonical } from "../dist/domain/digest.js";
import {
  configureLegacyProfileAlias,
  crashApplyRecovery,
  crashDailyApply,
  dailySortEnv,
  executeRecovery,
  executeRecoveryAsync,
  failApplyRecovery,
  makeDailySortFixture,
  previewDailyPlan,
  snapshotFileTree
} from "./daily-sort-support.mjs";

test("marker-only recovery refuses an existing transaction root whose canonical journal is missing", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  assert.equal(crashDailyApply(env, plan, "afterUnfinishedMarker", 76).status, 76);

  const [profileStore] = await readdir(join(fixture.stateDir, "apply-transactions"));
  assert.ok(profileStore);
  const applyRoot = join(fixture.stateDir, "apply-transactions", profileStore);
  const unfinishedRoot = join(applyRoot, "unfinished");
  const markerName = (await readdir(unfinishedRoot)).find((entry) =>
    entry.startsWith("apply-") && entry.endsWith(".json")
  );
  assert.ok(markerName);
  const marker = JSON.parse(await readFile(join(unfinishedRoot, markerName), "utf8"));
  const transactionRoot = join(
    applyRoot,
    "transactions",
    marker.journal.transactionId.replace(/[^A-Za-z0-9._-]+/gu, "-")
  );
  await mkdir(transactionRoot, { mode: 0o700 });
  const beforeTree = await snapshotFileTree(fixture.stateDir);
  const beforeSession = await readFile(fixture.sessionPath);

  const listed = spawnSync(
    "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
  );
  assert.equal(listed.status, 4, `${listed.stdout}\n${listed.stderr}`);
  const document = JSON.parse(listed.stdout);
  assert.match(
    document.blockers.join("\n"),
    /transaction directory exists.*canonical journal is missing.*explicit repair/iu
  );
  assert.deepEqual(await snapshotFileTree(fixture.stateDir), beforeTree);
  assert.deepEqual(await readFile(fixture.sessionPath), beforeSession);
});

test("unfinished index recovers a crash before the transaction journal pointer exists", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const before = await readFile(fixture.sessionPath);
  assert.equal(crashDailyApply(env, plan, "afterUnfinishedMarker", 77).status, 77);

  const [profileStore] = await readdir(join(fixture.stateDir, "apply-transactions"));
  assert.ok(profileStore);
  const unfinishedRoot = join(fixture.stateDir, "apply-transactions", profileStore, "unfinished");
  const markerName = (await readdir(unfinishedRoot)).find((entry) => entry.startsWith("apply-") && entry.endsWith(".json"));
  assert.ok(markerName);
  const markerPath = join(unfinishedRoot, markerName);
  const publicationTemporary = join(unfinishedRoot, `.tmp-${randomUUID()}.artifact`);
  await link(markerPath, publicationTemporary);
  assert.equal((await lstat(markerPath)).nlink, 2);

  const list = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(list.status, 0, `${list.stdout}\n${list.stderr}`);
  assert.equal((await lstat(markerPath)).nlink, 2, "read-only recovery inspection must not reconcile durable residue");
  assert.equal((await lstat(publicationTemporary)).nlink, 2);
  const candidate = JSON.parse(list.stdout).data.recoveries[0];
  assert.equal(
    markerName,
    `${candidate.transactionId.replace(/[^A-Za-z0-9._-]+/gu, "-")}.json`,
    "recovery transaction identity must resolve the durable marker path"
  );
  assert.equal(candidate.journalStage, "initialized");
  assert.equal(candidate.lock.status, "absent");
  assert.equal(candidate.classification, "before_state_present");
  const execute = executeRecovery(env, candidate);
  assert.equal(execute.status, 0, `${execute.stdout}\n${execute.stderr}`);
  const data = JSON.parse(execute.stdout).data;
  assert.equal(data.receipt.mutationAttempted, false);
  assert.equal(data.recoveryLockReleased, true);
  assert.deepEqual(await readFile(fixture.sessionPath), before);
  await assert.rejects(lstat(markerPath), /ENOENT/);
  await assert.rejects(lstat(publicationTemporary), /ENOENT/);
  assert.deepEqual(JSON.parse(spawnSync(
    "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
  ).stdout).data.recoveries, []);
});

test("unfinished post-release transaction blocks another apply until recovery holds replacement control", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  assert.equal(crashDailyApply(env, plan, "afterRelease", 76).status, 76);
  const committed = await readFile(fixture.sessionPath);
  assert.deepEqual(await readdir(join(fixture.stateDir, "locks")), []);

  const contender = spawnSync("node", [
    "dist/cli.js",
    "apply",
    plan.id,
    "--yes",
    "--expect-digest",
    plan.digest,
    "--json"
  ], { env, encoding: "utf8" });
  assert.equal(contender.status, 2, `${contender.stdout}\n${contender.stderr}`);
  assert.match(JSON.parse(contender.stdout).blockers.join("\n"), /Unfinished Apply Transaction/);
  assert.deepEqual(await readFile(fixture.sessionPath), committed);

  const list = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(list.status, 0, `${list.stdout}\n${list.stderr}`);
  const candidate = JSON.parse(list.stdout).data.recoveries[0];
  assert.equal(candidate.lock.status, "absent");
  assert.equal(candidate.classification, "planned_after_present");
  const verifiedJournal = JSON.parse(await readFile(candidate.journalPath, "utf8"));
  const originalInverse = verifiedJournal.history.find((entry) => entry.stage === "verified").evidence.inversePlanArtifact;
  const execute = executeRecovery(env, candidate);
  assert.equal(execute.status, 0, `${execute.stdout}\n${execute.stderr}`);
  const data = JSON.parse(execute.stdout).data;
  assert.equal(data.recoveryLockReleased, true);
  assert.equal(data.staleLockReleased, false);
  assert.deepEqual(data.receipt.inversePlanArtifact, originalInverse);
  assert.deepEqual(await readFile(fixture.sessionPath), committed);
  assert.deepEqual(await readdir(join(fixture.stateDir, "locks")), []);
});

test("recovery rejects a valid same-Snapshot inverse that does not exactly reverse its source Plan", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  assert.equal(crashDailyApply(env, plan, "afterRelease", 76).status, 76);
  const committedSession = await readFile(fixture.sessionPath);

  const initialList = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], {
    env,
    encoding: "utf8"
  });
  assert.equal(initialList.status, 0, `${initialList.stdout}\n${initialList.stderr}`);
  const initial = JSON.parse(initialList.stdout).data.recoveries[0];
  const journal = JSON.parse(await readFile(initial.journalPath, "utf8"));
  const verified = journal.history.find((entry) => entry.stage === "verified");
  assert.ok(verified?.evidence.inversePlanArtifact);
  const originalReference = verified.evidence.inversePlanArtifact;
  const tree = await snapshotFileTree(fixture.stateDir);
  const originalKey = Object.keys(tree).find((path) =>
    path.endsWith(`/inverse-plans/${originalReference.digest.slice("sha256:".length)}.json`)
  );
  assert.ok(originalKey);
  const originalPath = join(fixture.stateDir, originalKey);
  const envelope = JSON.parse(await readFile(originalPath, "utf8"));
  assert.ok(envelope.plan.actions.length > 1);
  const substitutedPlan = createPlan(envelope.snapshot, {
    schemaVersion: envelope.plan.schemaVersion,
    id: envelope.plan.id,
    configRevision: envelope.plan.configRevision,
    engineManifestRevision: envelope.plan.engineManifestRevision,
    createdAt: envelope.plan.createdAt,
    expiresAt: envelope.plan.expiresAt,
    derivation: envelope.plan.derivation,
    source: envelope.plan.source,
    actions: envelope.plan.actions.slice(0, -1)
  });
  const substitutedReference = { id: substitutedPlan.id, digest: substitutedPlan.digest };
  const substitutedPath = join(
    dirname(originalPath),
    `${substitutedPlan.digest.slice("sha256:".length)}.json`
  );
  await writeFile(substitutedPath, `${JSON.stringify({
    schemaVersion: envelope.schemaVersion,
    snapshot: envelope.snapshot,
    plan: substitutedPlan
  })}\n`, { mode: 0o600 });
  await rm(originalPath);
  for (const entry of journal.history) {
    if (entry.evidence.inversePlanArtifact) entry.evidence.inversePlanArtifact = substitutedReference;
  }
  await writeFile(initial.journalPath, `${JSON.stringify(journal)}\n`, { mode: 0o600 });

  const refreshedList = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], {
    env,
    encoding: "utf8"
  });
  assert.equal(refreshedList.status, 0, `${refreshedList.stdout}\n${refreshedList.stderr}`);
  const candidate = JSON.parse(refreshedList.stdout).data.recoveries[0];
  const execute = executeRecovery(env, candidate);
  assert.equal(execute.status, 4, `${execute.stdout}\n${execute.stderr}`);
  assert.match(
    JSON.parse(execute.stdout).blockers.join("\n"),
    /does not exactly reverse its recovered source Plan and Operations/iu
  );
  assert.deepEqual(await readFile(fixture.sessionPath), committedSession);
  const afterTree = await snapshotFileTree(fixture.stateDir);
  assert.equal(Object.keys(afterTree).some((path) => path.includes("/receipts/") && path.endsWith(".json")), false);
});

test("replacement Profile lock crash before journal binding remains recoverable", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  assert.equal(crashDailyApply(env, plan, "afterRelease", 76).status, 76);
  const initial = JSON.parse(spawnSync(
    "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
  ).stdout).data.recoveries[0];
  assert.equal(initial.lock.status, "absent");
  const failed = failApplyRecovery(env, initial, "afterProfileLockBound");
  assert.equal(failed.status, 1, `${failed.stdout}\n${failed.stderr}`);
  const secondAttempt = JSON.parse(spawnSync(
    "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
  ).stdout).data.recoveries[0];
  assert.equal(secondAttempt.journalStage, "recovery_control_acquired");
  assert.equal(secondAttempt.lock.status, "absent");
  const crashed = crashApplyRecovery(env, secondAttempt, "afterProfileLockAcquired", 75);
  assert.equal(crashed.status, 75, `${crashed.stdout}\n${crashed.stderr}`);

  const afterCrash = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(afterCrash.status, 0, `${afterCrash.stdout}\n${afterCrash.stderr}`);
  const candidate = JSON.parse(afterCrash.stdout).data.recoveries[0];
  assert.equal(candidate.lock.status, "stale");
  assert.equal(candidate.classification, "planned_after_present");
  assert.equal(candidate.recoverable, true);
  const execute = executeRecovery(env, candidate);
  assert.equal(execute.status, 0, `${execute.stdout}\n${execute.stderr}`);
  assert.equal(JSON.parse(execute.stdout).data.staleLockReleased, true);
  assert.deepEqual(JSON.parse(spawnSync(
    "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
  ).stdout).data.recoveries, []);
});

test("terminal Receipt crash before marker removal remains listed for idempotent cleanup", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  assert.equal(crashDailyApply(env, plan, "afterReceipt", 75).status, 75);

  const list = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(list.status, 0, `${list.stdout}\n${list.stderr}`);
  const candidate = JSON.parse(list.stdout).data.recoveries[0];
  assert.equal(candidate.terminalReceipt.outcome, "applied");
  assert.equal(candidate.lock.status, "absent");
  assert.equal(candidate.recoverable, true);
  const execute = executeRecovery(env, candidate);
  assert.equal(execute.status, 0, `${execute.stdout}\n${execute.stderr}`);
  assert.equal(JSON.parse(execute.stdout).data.alreadyComplete, true);
  const after = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(after.status, 0, `${after.stdout}\n${after.stderr}`);
  assert.deepEqual(JSON.parse(after.stdout).data.recoveries, []);
});

test("Receipt object crash before pointer is repaired before terminal marker cleanup", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  assert.equal(crashDailyApply(env, plan, "afterReceiptObject", 74).status, 74);
  const list = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(list.status, 0, `${list.stdout}\n${list.stderr}`);
  const candidate = JSON.parse(list.stdout).data.recoveries[0];
  assert.equal(candidate.terminalReceipt.outcome, "applied");
  const pointerPath = join(candidate.journalPath, "..", "receipt-pointer.json");
  await assert.rejects(() => readFile(pointerPath), /ENOENT/);

  const execute = executeRecovery(env, candidate);
  assert.equal(execute.status, 0, `${execute.stdout}\n${execute.stderr}`);
  assert.equal(JSON.parse(execute.stdout).data.alreadyComplete, true);
  await assert.doesNotReject(() => readFile(pointerPath));
  assert.deepEqual(JSON.parse(spawnSync(
    "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
  ).stdout).data.recoveries, []);
});

test("history intent and head crash boundaries reconcile before terminal marker cleanup", async (t) => {
  for (const [hook, exitCode] of [["afterHistoryIntent", 69], ["afterHistoryHead", 68]]) {
    await t.test(hook, async () => {
      const fixture = await makeDailySortFixture();
      const env = dailySortEnv(fixture);
      const plan = previewDailyPlan(env);
      const crash = crashDailyApply(env, plan, hook, exitCode);
      assert.equal(crash.status, exitCode, `${crash.stdout}\n${crash.stderr}`);
      const recoveries = spawnSync(
        "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
      );
      assert.equal(recoveries.status, 0, `${recoveries.stdout}\n${recoveries.stderr}`);
      const candidate = JSON.parse(recoveries.stdout).data.recoveries[0];
      assert.equal(candidate.terminalReceipt.outcome, "applied");
      const execute = executeRecovery(env, candidate);
      assert.equal(execute.status, 0, `${execute.stdout}\n${execute.stderr}`);
      const history = spawnSync(
        "node", ["dist/cli.js", "apply", "list", "--limit", "10", "--json"], { env, encoding: "utf8" }
      );
      assert.equal(history.status, 0, `${history.stdout}\n${history.stderr}`);
      assert.deepEqual(
        JSON.parse(history.stdout).data.receipts.map((receipt) => receipt.id),
        [candidate.terminalReceipt.id]
      );
      const afterTree = await snapshotFileTree(fixture.stateDir);
      assert.equal(Object.keys(afterTree).some((path) => path.endsWith("/receipt-history/history.lock")), true);
      assert.equal(Object.keys(afterTree).some((path) => path.includes("/unfinished/") && path.endsWith(".json") && !path.endsWith("index.json")), false);
    });
  }
});

test("active recovery claim blocks duplicate finalization after control release and before Receipt publication", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  assert.equal(crashDailyApply(env, plan, "afterCommit", 73).status, 73);
  const candidate = JSON.parse(spawnSync(
    "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
  ).stdout).data.recoveries[0];
  const previous = new Map();
  for (const key of ["HOME", "PATH", "ZTS_ZEN_APP_SUPPORT_DIR", "ZTS_STATE_DIR", "ZTS_CONFIG_PATH"]) {
    previous.set(key, process.env[key]);
    process.env[key] = env[key];
  }
  try {
    const { discoverProfileContext } = await import("../dist/profile.js");
    const {
      ApplyRecoveryBlockedError,
      inspectApplyRecovery,
      listApplyRecoveryInspections,
      recoverApplyTransaction
    } = await import("../dist/apply-recovery.js");
    const context = await discoverProfileContext();
    let reachedControlRelease;
    let allowCompletion;
    const controlReleased = new Promise((resolve) => { reachedControlRelease = resolve; });
    const completionGate = new Promise((resolve) => { allowCompletion = resolve; });
    const first = recoverApplyTransaction(context, candidate.transactionId, {
      expectedRecoveryRevision: candidate.recoveryRevision,
      afterControlReleased: async () => {
        reachedControlRelease();
        await completionGate;
      }
    });
    await controlReleased;
    const during = await inspectApplyRecovery(await discoverProfileContext(), candidate.transactionId);
    assert.equal(during.terminalReceipt, null, "no terminal Receipt may predate proven control release");
    assert.equal(during.lock.status, "absent");
    assert.equal(during.recoveryClaim.status, "active");
    await assert.rejects(
      async () => recoverApplyTransaction(await discoverProfileContext(), candidate.transactionId, {
        expectedRecoveryRevision: during.recoveryRevision
      }),
      (error) => error instanceof ApplyRecoveryBlockedError && /already owns/.test(error.message)
    );
    allowCompletion();
    await first;
    assert.deepEqual(await listApplyRecoveryInspections(await discoverProfileContext()), []);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("terminal recovery intent replays every publication crash without reacquiring browser controls", async (t) => {
  for (const [hook, exitCode] of [
    ["afterTerminalIntent", 107],
    ["afterRecoveryControlProof", 108],
    ["afterRecoveryFinalJournal", 109],
    ["beforeRecoveryReceiptIntent", 110]
  ]) {
    await t.test(hook, async () => {
      const fixture = await makeDailySortFixture();
      const env = dailySortEnv(fixture);
      const plan = previewDailyPlan(env);
      assert.equal(crashDailyApply(env, plan, "afterCommit", 72).status, 72);
      const initialRun = spawnSync(
        "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
      );
      assert.equal(initialRun.status, 0, `${initialRun.stdout}\n${initialRun.stderr}`);
      const initial = JSON.parse(initialRun.stdout).data.recoveries[0];
      const crashed = crashApplyRecovery(env, initial, hook, exitCode);
      assert.equal(crashed.status, exitCode, `${crashed.stdout}\n${crashed.stderr}`);

      // Durable terminal intent owns replay now. Make the session unreadable
      // to prove inspection/completion does not recapture or reacquire it.
      await writeFile(fixture.sessionPath, "Zen reopened after terminal intent");
      const replayRun = spawnSync(
        "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
      );
      assert.equal(replayRun.status, 0, `${replayRun.stdout}\n${replayRun.stderr}`);
      const replay = JSON.parse(replayRun.stdout).data.recoveries[0];
      assert.equal(replay.terminalReceipt, null);
      assert.equal(replay.lock.status, "absent");
      assert.equal(replay.recoverable, true);
      const completed = executeRecovery(env, replay);
      assert.equal(completed.status, 0, `${completed.stdout}\n${completed.stderr}`);
      assert.deepEqual(JSON.parse(spawnSync(
        "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
      ).stdout).data.recoveries, []);

      const tree = await snapshotFileTree(fixture.stateDir);
      assert.equal(Object.keys(tree).filter((path) => path.endsWith("recovery-terminal-intent.json")).length, 1);
      const controlPaths = Object.keys(tree).filter((path) => path.includes("/controls/") && path.endsWith(".json"));
      const recoveryControls = [];
      for (const path of controlPaths) {
        const value = JSON.parse(await readFile(join(fixture.stateDir, path), "utf8"));
        if (value.schemaVersion === "zts.closed-session-recovery-control.provisional-1") recoveryControls.push(path);
      }
      assert.equal(recoveryControls.length, 1);
      const immutableJournals = [];
      for (const path of Object.keys(tree).filter((item) => item.includes("/journals/") && item.endsWith(".json"))) {
        const value = JSON.parse(await readFile(join(fixture.stateDir, path), "utf8"));
        if (value.stage === "recovery_receipt_prepared") immutableJournals.push(value);
      }
      assert.equal(immutableJournals.length, 1);
      assert.equal(
        typeof immutableJournals[0].history.at(-1).evidence.terminalIntentRevision,
        "string"
      );
      assert.equal(Object.keys(tree).filter((path) => path.includes("/receipts/") && path.endsWith(".json")).length, 1);
    });
  }
});

test("terminal artifact oversize preflight leaves every terminal publication absent and retryable", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  assert.equal(crashDailyApply(env, plan, "afterCommit", 106).status, 106);
  const listed = spawnSync(
    "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
  );
  assert.equal(listed.status, 0, `${listed.stdout}\n${listed.stderr}`);
  let candidate = JSON.parse(listed.stdout).data.recoveries[0];
  for (const [limits, errorPattern] of [
    [{ controlProofMaxBytes: 1 }, /Recovery terminal control proof exceeds the 1-byte write limit/iu],
    [{ finalJournalMaxBytes: 1 }, /Recovery terminal immutable journal exceeds the 1-byte write limit/iu],
    [{ terminalIntentMaxBytes: 1 }, /Recovery terminal intent exceeds the 1-byte write limit/iu]
  ]) {
    const script = [
      'import { discoverProfileContext } from "./dist/profile.js";',
      'import { recoverApplyTransaction } from "./dist/apply-recovery.js";',
      "const context = await discoverProfileContext();",
      `await recoverApplyTransaction(context, ${JSON.stringify(candidate.transactionId)}, {`,
      `  expectedRecoveryRevision: ${JSON.stringify(candidate.recoveryRevision)},`,
      `  terminalArtifactPreflightLimits: ${JSON.stringify(limits)}`,
      "});"
    ].join("\n");
    const rejected = spawnSync("node", ["--input-type=module", "--eval", script], {
      cwd: process.cwd(), env, encoding: "utf8"
    });
    assert.equal(rejected.status, 1, `${rejected.stdout}\n${rejected.stderr}`);
    assert.match(rejected.stderr, errorPattern);

    const tree = await snapshotFileTree(fixture.stateDir);
    assert.equal(Object.keys(tree).some((path) => path.endsWith("recovery-terminal-intent.json")), false);
    const recoveryControlProofs = [];
    for (const path of Object.keys(tree).filter((item) => item.includes("/controls/") && item.endsWith(".json"))) {
      const value = JSON.parse(await readFile(join(fixture.stateDir, path), "utf8"));
      if (value.schemaVersion === "zts.closed-session-recovery-control.provisional-1") {
        recoveryControlProofs.push(path);
      }
    }
    assert.deepEqual(recoveryControlProofs, []);
    assert.equal(Object.keys(tree).some((path) => path.includes("/journals/")
      && path.endsWith(".json")
      && JSON.parse(Buffer.from(tree[path], "base64").toString("utf8")).stage === "recovery_receipt_prepared"), false);
    assert.equal(Object.keys(tree).some((path) => path.includes("/receipts/") && path.endsWith(".json")), false);

    const retryList = spawnSync(
      "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
    );
    assert.equal(retryList.status, 0, `${retryList.stdout}\n${retryList.stderr}`);
    candidate = JSON.parse(retryList.stdout).data.recoveries[0];
  }
  const completed = executeRecovery(env, candidate);
  assert.equal(completed.status, 0, `${completed.stdout}\n${completed.stderr}`);
});

test("recovery-created descriptor bytes remain deterministic across repeated pre-terminal crashes", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  assert.equal(crashDailyApply(env, plan, "afterLock", 105).status, 105);
  const initialList = spawnSync(
    "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
  );
  assert.equal(initialList.status, 0, `${initialList.stdout}\n${initialList.stderr}`);
  const initial = JSON.parse(initialList.stdout).data.recoveries[0];
  const firstCrash = crashApplyRecovery(env, initial, "afterRecoveryDescriptor", 104);
  assert.equal(firstCrash.status, 104, `${firstCrash.stdout}\n${firstCrash.stderr}`);
  const afterFirst = await snapshotFileTree(fixture.stateDir);
  const firstDescriptors = Object.keys(afterFirst).filter((path) =>
    path.includes("/recoveries/") && path.endsWith(".json")
  );
  assert.equal(firstDescriptors.length, 1);

  const secondList = spawnSync(
    "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
  );
  assert.equal(secondList.status, 0, `${secondList.stdout}\n${secondList.stderr}`);
  const second = JSON.parse(secondList.stdout).data.recoveries[0];
  const secondCrash = crashApplyRecovery(env, second, "afterRecoveryDescriptor", 103);
  assert.equal(secondCrash.status, 103, `${secondCrash.stdout}\n${secondCrash.stderr}`);
  const afterSecond = await snapshotFileTree(fixture.stateDir);
  assert.deepEqual(
    Object.keys(afterSecond).filter((path) => path.includes("/recoveries/") && path.endsWith(".json")),
    firstDescriptors
  );
  assert.equal(afterSecond[firstDescriptors[0]], afterFirst[firstDescriptors[0]]);

  const retryList = spawnSync(
    "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
  );
  assert.equal(retryList.status, 0, `${retryList.stdout}\n${retryList.stderr}`);
  const completed = executeRecovery(env, JSON.parse(retryList.stdout).data.recoveries[0]);
  assert.equal(completed.status, 0, `${completed.stdout}\n${completed.stderr}`);
});

test("legacy recovery-created inverse bytes remain deterministic across repeated pre-terminal crashes", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  assert.equal(crashDailyApply(env, plan, "afterCommit", 102).status, 102);
  const initialList = spawnSync(
    "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
  );
  assert.equal(initialList.status, 0, `${initialList.stdout}\n${initialList.stderr}`);
  const initial = JSON.parse(initialList.stdout).data.recoveries[0];
  const journal = JSON.parse(await readFile(initial.journalPath, "utf8"));
  const preflight = journal.history.find((entry) => entry.stage === "preflight_ok");
  assert.ok(preflight?.evidence.inversePlanArtifact);
  delete preflight.evidence.expectedAfterSnapshotRevision;
  delete preflight.evidence.inversePlanArtifact;
  await writeFile(initial.journalPath, `${JSON.stringify(journal, null, 2)}\n`, { mode: 0o600 });

  const legacyList = spawnSync(
    "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
  );
  assert.equal(legacyList.status, 0, `${legacyList.stdout}\n${legacyList.stderr}`);
  const legacy = JSON.parse(legacyList.stdout).data.recoveries[0];
  const before = await snapshotFileTree(fixture.stateDir);
  const beforeInversePaths = new Set(Object.keys(before).filter((path) =>
    path.includes("/inverse-plans/") && path.endsWith(".json")
  ));
  const firstCrash = crashApplyRecovery(env, legacy, "afterRecoveryInverse", 101);
  assert.equal(firstCrash.status, 101, `${firstCrash.stdout}\n${firstCrash.stderr}`);
  const afterFirst = await snapshotFileTree(fixture.stateDir);
  const firstInversePaths = Object.keys(afterFirst).filter((path) =>
    path.includes("/inverse-plans/") && path.endsWith(".json")
  );
  const recoveryCreated = firstInversePaths.filter((path) => !beforeInversePaths.has(path));
  assert.equal(recoveryCreated.length, 1);

  const secondList = spawnSync(
    "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
  );
  assert.equal(secondList.status, 0, `${secondList.stdout}\n${secondList.stderr}`);
  const second = JSON.parse(secondList.stdout).data.recoveries[0];
  const secondCrash = crashApplyRecovery(env, second, "afterRecoveryInverse", 100);
  assert.equal(secondCrash.status, 100, `${secondCrash.stdout}\n${secondCrash.stderr}`);
  const afterSecond = await snapshotFileTree(fixture.stateDir);
  assert.deepEqual(
    Object.keys(afterSecond).filter((path) => path.includes("/inverse-plans/") && path.endsWith(".json")),
    firstInversePaths
  );
  assert.equal(afterSecond[recoveryCreated[0]], afterFirst[recoveryCreated[0]]);

  const retryList = spawnSync(
    "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
  );
  assert.equal(retryList.status, 0, `${retryList.stdout}\n${retryList.stderr}`);
  const completed = executeRecovery(env, JSON.parse(retryList.stdout).data.recoveries[0]);
  assert.equal(completed.status, 0, `${completed.stdout}\n${completed.stderr}`);
  assert.equal(
    JSON.parse(completed.stdout).data.receipt.inversePlanArtifact.digest.slice("sha256:".length),
    recoveryCreated[0].match(/\/inverse-plans\/([a-f0-9]{64})\.json$/u)?.[1]
  );
});

test("crash after durable recovery completion cannot strand its marker", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  assert.equal(crashDailyApply(env, plan, "afterCommit", 72).status, 72);
  const initial = JSON.parse(spawnSync(
    "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
  ).stdout).data.recoveries[0];
  const crashed = crashApplyRecovery(env, initial, "afterRecoveryComplete", 71);
  assert.equal(crashed.status, 71, `${crashed.stdout}\n${crashed.stderr}`);
  const afterCrash = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(afterCrash.status, 0, `${afterCrash.stdout}\n${afterCrash.stderr}`);
  const candidate = JSON.parse(afterCrash.stdout).data.recoveries[0];
  assert.equal(candidate.journalStage, "recovery_complete");
  assert.equal(candidate.lock.status, "absent");
  assert.equal(candidate.recoveryClaim.status, "stale");
  const execute = executeRecovery(env, candidate);
  assert.equal(execute.status, 0, `${execute.stdout}\n${execute.stderr}`);
  assert.equal(JSON.parse(execute.stdout).data.alreadyComplete, true);
  assert.deepEqual(JSON.parse(spawnSync(
    "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
  ).stdout).data.recoveries, []);
});

test("settled terminal markers resume idempotently after a crash before unlink", async (t) => {
  await t.test("normal Apply cleanup", async () => {
    const fixture = await makeDailySortFixture();
    const env = dailySortEnv(fixture);
    const plan = previewDailyPlan(env);
    const crashed = crashDailyApply(env, plan, "afterStoreSettlement", 62);
    assert.equal(crashed.status, 62, `${crashed.stdout}\n${crashed.stderr}`);
    const listed = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
    assert.equal(listed.status, 0, `${listed.stdout}\n${listed.stderr}`);
    const candidate = JSON.parse(listed.stdout).data.recoveries[0];
    assert.equal(candidate.terminalReceipt.outcome, "applied");
    const execute = executeRecovery(env, candidate);
    assert.equal(execute.status, 0, `${execute.stdout}\n${execute.stderr}`);
    assert.equal(JSON.parse(execute.stdout).data.alreadyComplete, true);
    assert.deepEqual(JSON.parse(spawnSync(
      "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
    ).stdout).data.recoveries, []);
  });

  await t.test("hard-crash recovery cleanup", async () => {
    const fixture = await makeDailySortFixture();
    const env = dailySortEnv(fixture);
    const plan = previewDailyPlan(env);
    assert.equal(crashDailyApply(env, plan, "afterCommit", 61).status, 61);
    const initial = JSON.parse(spawnSync(
      "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
    ).stdout).data.recoveries[0];
    const crashed = crashApplyRecovery(env, initial, "afterStoreSettlement", 60);
    assert.equal(crashed.status, 60, `${crashed.stdout}\n${crashed.stderr}`);
    const listed = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
    assert.equal(listed.status, 0, `${listed.stdout}\n${listed.stderr}`);
    const candidate = JSON.parse(listed.stdout).data.recoveries[0];
    assert.equal(candidate.terminalReceipt.outcome, "applied");
    const execute = executeRecovery(env, candidate);
    assert.equal(execute.status, 0, `${execute.stdout}\n${execute.stderr}`);
    assert.equal(JSON.parse(execute.stdout).data.alreadyComplete, true);
    assert.deepEqual(JSON.parse(spawnSync(
      "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
    ).stdout).data.recoveries, []);
  });
});

test("a stale marker-only recovery inspection cannot regress the progressed journal", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  assert.equal(crashDailyApply(env, plan, "afterUnfinishedMarker", 59).status, 59);
  const listed = spawnSync(
    "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
  );
  assert.equal(listed.status, 0, `${listed.stdout}\n${listed.stderr}`);
  const recoveries = JSON.parse(listed.stdout).data.recoveries;
  assert.equal(recoveries.length, 1);
  const candidate = recoveries[0];
  const previous = new Map();
  for (const key of ["HOME", "PATH", "ZTS_ZEN_APP_SUPPORT_DIR", "ZTS_STATE_DIR", "ZTS_CONFIG_PATH"]) {
    previous.set(key, process.env[key]);
    process.env[key] = env[key];
  }
  try {
    const { discoverProfileContext } = await import("../dist/profile.js");
    const { ApplyRecoveryBlockedError, recoverApplyTransaction } = await import("../dist/apply-recovery.js");
    let inspected;
    let resume;
    const inspectionReached = new Promise((resolve) => { inspected = resolve; });
    const resumeGate = new Promise((resolve) => { resume = resolve; });
    const staleAttempt = recoverApplyTransaction(await discoverProfileContext(), candidate.transactionId, {
      expectedRecoveryRevision: candidate.recoveryRevision,
      afterInitialInspection: async () => {
        inspected();
        await resumeGate;
      }
    });
    await inspectionReached;
    const winner = await recoverApplyTransaction(await discoverProfileContext(), candidate.transactionId, {
      expectedRecoveryRevision: candidate.recoveryRevision
    });
    assert.equal(winner.recoveryRecorded, true);
    const journalAfterWinner = await readFile(candidate.journalPath);
    resume();
    await assert.rejects(
      () => staleAttempt,
      (error) => error instanceof ApplyRecoveryBlockedError && /marker changed|inspect recovery again/iu.test(error.message)
    );
    assert.deepEqual(await readFile(candidate.journalPath), journalAfterWinner);
    assert.deepEqual(JSON.parse(spawnSync(
      "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
    ).stdout).data.recoveries, []);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("pre-path-identity unfinished safety state blocks mutation after Profile id migration", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const legacyTransactionId = "apply:00000000-0000-4000-8000-000000000001";
  const setup = [
    'import { applyArtifactLayout } from "./dist/apply-artifacts.js";',
    'import { ensurePrivateDirectory, privatePath, replacePrivateJson } from "./dist/private-store.js";',
    'const layout = await applyArtifactLayout("daily.Default");',
    `const root = await ensurePrivateDirectory(layout.transactions, ${JSON.stringify("apply-00000000-0000-4000-8000-000000000001")});`,
    `await replacePrivateJson(privatePath(root, "journal.json"), { transactionId: ${JSON.stringify(legacyTransactionId)}, profileId: "daily.Default" });`
  ].join("\n");
  const setupRun = spawnSync("node", ["--input-type=module", "--eval", setup], {
    cwd: process.cwd(), env, encoding: "utf8"
  });
  assert.equal(setupRun.status, 0, `${setupRun.stdout}\n${setupRun.stderr}`);

  const apply = spawnSync("node", [
    "dist/cli.js",
    "apply",
    plan.id,
    "--yes",
    "--expect-digest",
    plan.digest,
    "--json"
  ], { env, encoding: "utf8" });
  assert.equal(apply.status, 2, `${apply.stdout}\n${apply.stderr}`);
  assert.match(JSON.parse(apply.stdout).blockers.join("\n"), /Pre-path-identity zts safety state blocks mutation/);
});

test("pre-path-identity unfinished state under a configured symlink alias blocks mutation", async () => {
  const fixture = await makeDailySortFixture();
  const legacyAlias = await configureLegacyProfileAlias(fixture, "alias.Default");
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const legacyTransactionId = "apply:00000000-0000-4000-8000-000000000002";
  const setup = [
    'import { applyArtifactLayout } from "./dist/apply-artifacts.js";',
    'import { ensurePrivateDirectory, privatePath, replacePrivateJson } from "./dist/private-store.js";',
    'const layout = await applyArtifactLayout("alias.Default");',
    `const root = await ensurePrivateDirectory(layout.transactions, ${JSON.stringify("apply-00000000-0000-4000-8000-000000000002")});`,
    `await replacePrivateJson(privatePath(root, "journal.json"), { transactionId: ${JSON.stringify(legacyTransactionId)}, profileId: "alias.Default" });`
  ].join("\n");
  const setupRun = spawnSync("node", ["--input-type=module", "--eval", setup], {
    cwd: process.cwd(), env, encoding: "utf8"
  });
  assert.equal(setupRun.status, 0, `${setupRun.stdout}\n${setupRun.stderr}`);

  const apply = spawnSync("node", [
    "dist/cli.js", "apply", plan.id, "--yes", "--expect-digest", plan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(apply.status, 2, `${apply.stdout}\n${apply.stderr}`);
  assert.match(JSON.parse(apply.stdout).blockers.join("\n"), /Pre-path-identity zts safety state blocks mutation/);
  assert.notEqual(legacyAlias, fixture.profilePath);
});

test("pre-path-identity lock under a configured symlink alias blocks mutation", async () => {
  const fixture = await makeDailySortFixture();
  const legacyAlias = await configureLegacyProfileAlias(fixture, "locked-alias.Default");
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const setup = [
    'import { sha256Canonical } from "./dist/domain/digest.js";',
    'import { ensurePrivateDirectory, privatePath, replacePrivateJson } from "./dist/private-store.js";',
    'import { stateDir } from "./dist/paths.js";',
    `const digest = sha256Canonical({ profileId: "locked-alias.Default", profilePath: ${JSON.stringify(legacyAlias)} }).slice("sha256:".length);`,
    'const root = await ensurePrivateDirectory(stateDir(), "locks");',
    'await replacePrivateJson(privatePath(root, `profile-${digest}.json`), { legacyFixture: true });'
  ].join("\n");
  const setupRun = spawnSync("node", ["--input-type=module", "--eval", setup], {
    cwd: process.cwd(), env, encoding: "utf8"
  });
  assert.equal(setupRun.status, 0, `${setupRun.stdout}\n${setupRun.stderr}`);

  const apply = spawnSync("node", [
    "dist/cli.js", "apply", plan.id, "--yes", "--expect-digest", plan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(apply.status, 2, `${apply.stdout}\n${apply.stderr}`);
  assert.match(JSON.parse(apply.stdout).blockers.join("\n"), /Pre-path-identity zts Profile lock blocks mutation/);
});

test("invalid and foreign Profile locks remain untouched by recovery", async (t) => {
  await t.test("invalid lock", async () => {
    const fixture = await makeDailySortFixture();
    const env = dailySortEnv(fixture);
    const plan = previewDailyPlan(env);
    assert.equal(crashDailyApply(env, plan, "afterCommit", 75).status, 75);
    const initial = JSON.parse(spawnSync(
      "node",
      ["dist/cli.js", "apply", "recover", "--json"],
      { env, encoding: "utf8" }
    ).stdout).data.recoveries[0];
    await writeFile(initial.lock.lockPath, "{\n");
    const list = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
    assert.equal(list.status, 0, `${list.stdout}\n${list.stderr}`);
    const candidate = JSON.parse(list.stdout).data.recoveries[0];
    assert.equal(candidate.classification, "blocked_invalid_lock");
    assert.equal(candidate.lock.status, "invalid");
    const before = await snapshotFileTree(fixture.stateDir);
    const execute = executeRecovery(env, candidate);
    assert.equal(execute.status, 2, `${execute.stdout}\n${execute.stderr}`);
    assert.deepEqual(await snapshotFileTree(fixture.stateDir), before);
  });

  await t.test("foreign stale lock", async () => {
    const fixture = await makeDailySortFixture();
    const env = dailySortEnv(fixture);
    const plan = previewDailyPlan(env);
    assert.equal(crashDailyApply(env, plan, "afterCommit", 74).status, 74);
    const initial = JSON.parse(spawnSync(
      "node",
      ["dist/cli.js", "apply", "recover", "--json"],
      { env, encoding: "utf8" }
    ).stdout).data.recoveries[0];
    const foreignLock = JSON.parse(await readFile(initial.lock.lockPath, "utf8"));
    foreignLock.transactionId = "apply:00000000-0000-4000-8000-000000000000";
    await writeFile(initial.lock.lockPath, `${JSON.stringify(foreignLock, null, 2)}\n`);
    const list = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
    assert.equal(list.status, 0, `${list.stdout}\n${list.stderr}`);
    const candidate = JSON.parse(list.stdout).data.recoveries[0];
    assert.equal(candidate.classification, "blocked_lock_mismatch");
    const before = await snapshotFileTree(fixture.stateDir);
    const execute = executeRecovery(env, candidate);
    assert.equal(execute.status, 2, `${execute.stdout}\n${execute.stderr}`);
    assert.deepEqual(await snapshotFileTree(fixture.stateDir), before);
  });
});

test("malformed journal transitions fail closed without releasing the Profile lock", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  assert.equal(crashDailyApply(env, plan, "afterCommit", 73).status, 73);
  const initial = JSON.parse(spawnSync(
    "node",
    ["dist/cli.js", "apply", "recover", "--json"],
    { env, encoding: "utf8" }
  ).stdout).data.recoveries[0];
  const journal = JSON.parse(await readFile(initial.journalPath, "utf8"));
  journal.stage = "invented_success";
  journal.history.push({ stage: "invented_success", at: new Date().toISOString(), evidence: {} });
  await writeFile(initial.journalPath, `${JSON.stringify(journal, null, 2)}\n`);
  const beforeLock = await readFile(initial.lock.lockPath);

  const list = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(list.status, 4, `${list.stdout}\n${list.stderr}`);
  assert.equal(JSON.parse(list.stdout).data.outcome.status, "internal_error");
  assert.match(JSON.parse(list.stdout).blockers.join("\n"), /invalid stage transition|unknown stage/);
  assert.deepEqual(await readFile(initial.lock.lockPath), beforeLock);
});

test("temporary preservation evidence must remain bound to write preparation", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  assert.equal(crashDailyApply(env, plan, "beforeCommit", 72).status, 72);
  const initial = JSON.parse(spawnSync(
    "node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" }
  ).stdout).data.recoveries[0];
  assert.equal(crashApplyRecovery(env, initial, "afterTemporaryPreserved", 71).status, 71);
  const journal = JSON.parse(await readFile(initial.journalPath, "utf8"));
  const preservation = journal.history.find((entry) => entry.stage === "recovery_temporary_preserved");
  preservation.evidence.temporaryPathRevision = `sha256:${"0".repeat(64)}`;
  await writeFile(initial.journalPath, `${JSON.stringify(journal, null, 2)}\n`);
  const lockBefore = await readFile(initial.lock.lockPath);

  const list = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(list.status, 4, `${list.stdout}\n${list.stderr}`);
  assert.equal(JSON.parse(list.stdout).data.outcome.status, "internal_error");
  assert.match(JSON.parse(list.stdout).blockers.join("\n"), /does not match write preparation/);
  assert.deepEqual(await readFile(initial.lock.lockPath), lockBefore);
});

test("missing backup bytes block recovery before Receipt publication or lock release", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  assert.equal(crashDailyApply(env, plan, "afterCommit", 72).status, 72);
  const list = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(list.status, 0, `${list.stdout}\n${list.stderr}`);
  const candidate = JSON.parse(list.stdout).data.recoveries[0];
  const backupPath = Object.keys(await snapshotFileTree(fixture.stateDir))
    .find((path) => path.includes("/backups/") && path.endsWith(".jsonlz4"));
  assert.ok(backupPath);
  await rm(join(fixture.stateDir, backupPath));
  const lockBefore = await readFile(candidate.lock.lockPath);

  const execute = executeRecovery(env, candidate);
  assert.equal(execute.status, 4, `${execute.stdout}\n${execute.stderr}`);
  const failure = JSON.parse(execute.stdout);
  assert.equal(failure.data.outcome.status, "internal_error");
  assert.equal(failure.data.outcome.mutationAttempted, null);
  assert.match(failure.blockers.join("\n"), /ENOENT/);
  assert.deepEqual(await readFile(candidate.lock.lockPath), lockBefore);
  const tree = await snapshotFileTree(fixture.stateDir);
  assert.equal(Object.keys(tree).some((path) => path.includes("/receipts/") && path.endsWith(".json")), false);
});

test("concurrent recovery finalizers publish exactly one terminal Receipt", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  assert.equal(crashDailyApply(env, plan, "afterCommit", 71).status, 71);
  const list = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  assert.equal(list.status, 0, `${list.stdout}\n${list.stderr}`);
  const candidate = JSON.parse(list.stdout).data.recoveries[0];
  const results = await Promise.all([
    executeRecoveryAsync(env, candidate),
    executeRecoveryAsync(env, candidate)
  ]);
  assert.equal(results.filter((result) => result.status === 0).length, 1, JSON.stringify(results));
  assert.equal(results.filter((result) => result.status === 2).length, 1, JSON.stringify(results));
  const tree = await snapshotFileTree(fixture.stateDir);
  assert.equal(Object.keys(tree).filter((path) => path.includes("/receipts/") && path.endsWith(".json")).length, 1);
  assert.equal(Object.keys(tree).some((path) => path.endsWith("recovery-claim.json")), false);
});

test("unfinished index keeps recovery admission independent of terminal history size", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const setup = [
    'import { mkdir, writeFile } from "node:fs/promises";',
    'import { applyArtifactLayout } from "./dist/apply-artifacts.js";',
    'import { beginApplyReceiptHistoryMigration, completeApplyReceiptHistoryMigration } from "./dist/apply-receipt-store.js";',
    'import { initializeApplyUnfinishedIndex } from "./dist/apply-unfinished-store.js";',
    `const layout = await applyArtifactLayout(${JSON.stringify(plan.profileId)});`,
    `await beginApplyReceiptHistoryMigration(layout, ${JSON.stringify(plan.profileId)});`,
    `await completeApplyReceiptHistoryMigration(layout, ${JSON.stringify(plan.profileId)});`,
    `await initializeApplyUnfinishedIndex(layout, ${JSON.stringify(plan.profileId)});`,
    "for (let index = 0; index < 500; index += 1) {",
    "  const root = `${layout.transactions}/historical-${String(index).padStart(4, '0')}`;",
    "  await mkdir(root, { mode: 0o700 });",
    "  await writeFile(`${root}/journal.json`, '{corrupt terminal history', { mode: 0o600 });",
    "}"
  ].join("\n");
  const setupRun = spawnSync("node", ["--input-type=module", "--eval", setup], {
    cwd: process.cwd(), env, encoding: "utf8"
  });
  assert.equal(setupRun.status, 0, `${setupRun.stdout}\n${setupRun.stderr}`);

  const started = Date.now();
  const recover = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  const durationMs = Date.now() - started;
  assert.equal(recover.status, 0, `${recover.stdout}\n${recover.stderr}`);
  assert.deepEqual(JSON.parse(recover.stdout).data.recoveries, []);
  assert.ok(durationMs < 5_000, `indexed recovery scan took ${durationMs}ms`);

});

test("unfinished receipt lookup never scans unrelated corrupt Receipt history", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  assert.equal(crashDailyApply(env, plan, "afterCommit", 70).status, 70);
  const setup = [
    'import { writeFile } from "node:fs/promises";',
    'import { applyArtifactLayout } from "./dist/apply-artifacts.js";',
    `const layout = await applyArtifactLayout(${JSON.stringify(plan.profileId)});`,
    "for (let index = 0; index < 500; index += 1) {",
    "  await writeFile(`${layout.receipts}/${String(index).padStart(4, '0')}.json`, '{corrupt unrelated receipt', { mode: 0o600 });",
    "}"
  ].join("\n");
  const setupRun = spawnSync("node", ["--input-type=module", "--eval", setup], {
    cwd: process.cwd(), env, encoding: "utf8"
  });
  assert.equal(setupRun.status, 0, `${setupRun.stdout}\n${setupRun.stderr}`);

  const started = Date.now();
  const list = spawnSync("node", ["dist/cli.js", "apply", "recover", "--json"], { env, encoding: "utf8" });
  const durationMs = Date.now() - started;
  assert.equal(list.status, 0, `${list.stdout}\n${list.stderr}`);
  const recoveries = JSON.parse(list.stdout).data.recoveries;
  assert.equal(recoveries.length, 1);
  assert.equal(recoveries[0].transactionId.startsWith("apply:"), true);
  assert.ok(durationMs < 5_000, `unfinished lookup took ${durationMs}ms`);
});

test("under-lock sole-marker admission serializes concurrent applies", async () => {
  const fixture = await makeDailySortFixture();
  const env = dailySortEnv(fixture);
  const plan = previewDailyPlan(env);
  const previous = new Map();
  for (const key of ["HOME", "PATH", "ZTS_ZEN_APP_SUPPORT_DIR", "ZTS_STATE_DIR", "ZTS_CONFIG_PATH"]) {
    previous.set(key, process.env[key]);
    process.env[key] = env[key];
  }
  try {
    const { discoverProfileContext } = await import("../dist/profile.js");
    const { loadStoredPlan } = await import("../dist/plans.js");
    const { applyStoredPlanClosedSession, listTransactionReceipts } = await import("../dist/apply-transaction.js");
    const { listApplyRecoveryInspections } = await import("../dist/apply-recovery.js");
    const context = await discoverProfileContext();
    const stored = await loadStoredPlan(context.profile.id, plan.id);
    let firstRegistered;
    let releaseFirst;
    const registered = new Promise((resolve) => { firstRegistered = resolve; });
    const firstMayContinue = new Promise((resolve) => { releaseFirst = resolve; });
    const firstPromise = applyStoredPlanClosedSession(context, stored, {
      expectedDigest: plan.digest,
      command: "concurrent fixture A",
      afterUnfinishedMarker: async () => {
        firstRegistered();
        await firstMayContinue;
      }
    });
    await registered;
    let secondSettled = false;
    const secondPromise = applyStoredPlanClosedSession(context, stored, {
      expectedDigest: plan.digest,
      command: "concurrent fixture B"
    }).then(
      (result) => ({ result, error: null }),
      (error) => ({ result: null, error })
    ).finally(() => { secondSettled = true; });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(secondSettled, false, "contender must wait for the persistent history control");
    releaseFirst();
    const first = await firstPromise;
    assert.equal(first.applied, true);
    const contender = await secondPromise;
    assert.equal(contender.result, null);
    // The contender meets the first apply's marker or, when that is already gone, its lock. Both refuse.
    assert.match(String(contender.error), /Unfinished Apply Transaction|Profile transaction lock is active/);
    const history = await listTransactionReceipts(context.profile.id, { limit: 10 });
    assert.equal(history.length, 1);
    assert.equal(history[0].id, first.receipt.id);
    assert.deepEqual(await listApplyRecoveryInspections(await discoverProfileContext()), []);
    assert.deepEqual(await readdir(join(fixture.stateDir, "locks")), []);
    const verify = spawnSync(
      "node",
      ["dist/cli.js", "apply", "verify", first.receipt.id, "--json"],
      { env, encoding: "utf8" }
    );
    assert.equal(verify.status, 0, `${verify.stdout}\n${verify.stderr}`);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
