import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { after } from "node:test";
import { promisify } from "node:util";
import { encodeLiteralJsonLz4ForFixture, readJsonLz4 } from "../dist/mozlz4.js";
import { sha256Canonical } from "../dist/domain/digest.js";
import { APPLY_STORE_ACCOUNTING_MAX_BYTES } from "../dist/apply-store-accounting.js";

export const execFileAsync = promisify(execFile);

export const dailyFixtureRoots = new Set();

after(async () => {
  await Promise.all([...dailyFixtureRoots].map((root) => rm(root, { recursive: true, force: true })));
});

export function previewDailyPlan(env) {
  const preview = spawnSync(
    "node",
    ["dist/cli.js", "sort", "--all", "--engine", "rules", "--preview", "--json"],
    { env, encoding: "utf8" }
  );
  assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  return JSON.parse(preview.stdout).data.plan;
}

export function crashDailyApply(env, plan, hook, exitCode) {
  const script = [
    'import { discoverProfileContext } from "./dist/profile.js";',
    'import { loadStoredPlan } from "./dist/plans.js";',
    'import { applyStoredPlanClosedSession } from "./dist/apply-transaction.js";',
    "const context = await discoverProfileContext();",
    `const stored = await loadStoredPlan(context.profile.id, ${JSON.stringify(plan.id)});`,
    "await applyStoredPlanClosedSession(context, stored, {",
    `  expectedDigest: ${JSON.stringify(plan.digest)},`,
    `  command: ${JSON.stringify(`fixture crash at ${hook}`)},`,
    `  ${hook}: () => process.exit(${exitCode})`,
    "});"
  ].join("\n");
  return spawnSync("node", ["--input-type=module", "--eval", script], {
    cwd: process.cwd(), env, encoding: "utf8"
  });
}

export function failDailyApplyAtHook(env, plan, hook) {
  const script = [
    'import { discoverProfileContext } from "./dist/profile.js";',
    'import { loadStoredPlan } from "./dist/plans.js";',
    'import { applyStoredPlanClosedSession } from "./dist/apply-transaction.js";',
    "const context = await discoverProfileContext();",
    `const stored = await loadStoredPlan(context.profile.id, ${JSON.stringify(plan.id)});`,
    "await applyStoredPlanClosedSession(context, stored, {",
    `  expectedDigest: ${JSON.stringify(plan.digest)},`,
    `  command: ${JSON.stringify(`fixture failure at ${hook}`)},`,
    `  ${hook}: () => { throw new Error(${JSON.stringify(`fixture failure at ${hook}`)}); }`,
    "});"
  ].join("\n");
  return spawnSync("node", ["--input-type=module", "--eval", script], {
    cwd: process.cwd(), env, encoding: "utf8"
  });
}

export async function onlyUnfinishedMarkerPath(stateDir) {
  const tree = await snapshotFileTree(stateDir);
  const matches = Object.keys(tree).filter((path) =>
    path.includes("/unfinished/") && path.endsWith(".json") && !path.endsWith("/index.json")
  );
  assert.equal(matches.length, 1, `expected one unfinished marker, observed ${matches.join(", ")}`);
  return join(stateDir, matches[0]);
}

export function rebindMarkerConsentAndAuthorization(marker) {
  const consentArtifact = {
    id: `consent:${marker.journal.transactionId}`,
    digest: sha256Canonical(marker.bootstrap.consent)
  };
  const { revision: _priorRevision, ...authorizationDraft } = marker.bootstrap.authorization;
  authorizationDraft.source = {
    ...authorizationDraft.source,
    consentArtifact
  };
  const revision = sha256Canonical(authorizationDraft);
  marker.bootstrap.consentArtifact = consentArtifact;
  marker.bootstrap.authorization = { ...authorizationDraft, revision };
  marker.bootstrap.authorizationArtifact = {
    id: authorizationDraft.id,
    digest: revision
  };
  marker.journal.authorizationRevision = revision;
}

export function crashApplyRecovery(env, inspection, hook, exitCode) {
  const script = [
    'import { discoverProfileContext } from "./dist/profile.js";',
    'import { recoverApplyTransaction } from "./dist/apply-recovery.js";',
    "const context = await discoverProfileContext();",
    `await recoverApplyTransaction(context, ${JSON.stringify(inspection.transactionId)}, {`,
    `  expectedRecoveryRevision: ${JSON.stringify(inspection.recoveryRevision)},`,
    `  ${hook}: () => process.exit(${exitCode})`,
    "});"
  ].join("\n");
  return spawnSync("node", ["--input-type=module", "--eval", script], {
    cwd: process.cwd(), env, encoding: "utf8"
  });
}

export function failApplyRecovery(env, inspection, hook) {
  const script = [
    'import { discoverProfileContext } from "./dist/profile.js";',
    'import { recoverApplyTransaction } from "./dist/apply-recovery.js";',
    "const context = await discoverProfileContext();",
    `await recoverApplyTransaction(context, ${JSON.stringify(inspection.transactionId)}, {`,
    `  expectedRecoveryRevision: ${JSON.stringify(inspection.recoveryRevision)},`,
    `  ${hook}: () => { throw new Error("fixture recovery failure at ${hook}"); }`,
    "});"
  ].join("\n");
  return spawnSync("node", ["--input-type=module", "--eval", script], {
    cwd: process.cwd(), env, encoding: "utf8"
  });
}

export function executeRecovery(env, inspection) {
  return spawnSync("node", [
    "dist/cli.js",
    "apply",
    "recover",
    inspection.transactionId,
    "--yes",
    "--expect-recovery-digest",
    inspection.recoveryRevision,
    "--json"
  ], { env, encoding: "utf8" });
}

export async function executeRecoveryAsync(env, inspection) {
  const args = [
    "dist/cli.js",
    "apply",
    "recover",
    inspection.transactionId,
    "--yes",
    "--expect-recovery-digest",
    inspection.recoveryRevision,
    "--json"
  ];
  try {
    const result = await execFileAsync("node", args, { env, encoding: "utf8" });
    return { status: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    return {
      status: Number(error.code),
      stdout: String(error.stdout ?? ""),
      stderr: String(error.stderr ?? "")
    };
  }
}

export async function planAndApplyManualMove(fixture, env, nativeId, destinationWorkspaceId) {
  const snapshotRun = spawnSync("node", ["dist/cli.js", "snapshot", "--json"], { env, encoding: "utf8" });
  assert.equal(snapshotRun.status, 0, `${snapshotRun.stdout}\n${snapshotRun.stderr}`);
  const snapshot = JSON.parse(snapshotRun.stdout).data.snapshot;
  const entity = snapshot.entities.find((candidate) => candidate.nativeId === nativeId);
  assert.ok(entity, `missing fixture Entity ${nativeId}`);
  const patchPath = join(fixture.temp, `patch-${nativeId}-${randomUUID()}.json`);
  await writeFile(patchPath, `${JSON.stringify({
    operations: [{
      op: "move",
      entityRef: entity.ref,
      expectedSourceWorkspaceId: entity.workspaceId,
      destinationWorkspaceId,
      reason: "Exercise causal Undo stack reduction"
    }]
  })}\n`);
  const preview = spawnSync("node", ["dist/cli.js", "patch", "plan", patchPath, "--json"], {
    env, encoding: "utf8"
  });
  assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
  const plan = JSON.parse(preview.stdout).data.plan;
  const applied = spawnSync("node", [
    "dist/cli.js", "patch", "apply", patchPath,
    "--yes", "--expect-digest", plan.digest, "--json"
  ], { env, encoding: "utf8" });
  assert.equal(applied.status, 0, `${applied.stdout}\n${applied.stderr}`);
  return JSON.parse(applied.stdout).data.receipt;
}

export function managedPlanEvalScript(fixture, diff) {
  const executablePath = "/Applications/Zen.app/Contents/MacOS/zen";
  return [
    'import { runManagedAuthoritativeCapture } from "./dist/managed-authoritative-capture.js";',
    'import { createPatchFromAgentDiff } from "./dist/agent-diff.js";',
    'import { resolveManualPlanFromInput } from "./dist/manual.js";',
    'import { parseZenProcessInventory } from "./dist/managed-zen-lifecycle.js";',
    'import { discoverProfileContext } from "./dist/profile.js";',
    'import { loadConfig } from "./dist/config.js";',
    'let phase = "initial"; let quitCount = 0; let launchCount = 0;',
    `const profilePath = ${JSON.stringify(fixture.profilePath)};`,
    `const executablePath = ${JSON.stringify(executablePath)};`,
    'const inventory = (rootPid, childPid, second) => parseZenProcessInventory(`',
    '${rootPid} 1 501 Sat Jul 11 16:${second}:24 2026 ${executablePath}',
    '${childPid} ${rootPid} 501 Sat Jul 11 16:${second}:24 2026 /Applications/Zen.app/Contents/MacOS/plugin-container.app/Contents/MacOS/plugin-container -profile ${profilePath} org.mozilla.machname.1 1 socket',
    '`);',
    'const platform = {',
    ' async listProcesses() { if (phase === "closed") return []; return phase === "initial" ? inventory(100, 101, "27") : inventory(200, 201, "28"); },',
    ' async inspectApplication(pid) { return { pid, bundleIdentifier: "app.zen-browser.zen", executablePath, bundlePath: "/Applications/Zen.app", version: "1.19.3b", bundleVersion: "126.3.15", teamIdentifier: "9V5K9TP787", codeDirectoryHash: "8533af", executableDevice: 1, executableInode: 2, executableSize: 3, executableModifiedMs: 4 }; },',
    ' async inspectWindows() { return [{ visible: true, miniaturized: false, bounds: { x: 10, y: 10, width: 1000, height: 800 } }]; },',
    ' async requestGracefulQuit() { quitCount += 1; phase = "closed"; return true; },',
    ' async launch() { launchCount += 1; phase = "relaunched"; },',
    ' async wait() {}',
    '};',
    'const discovered = await discoverProfileContext();',
    'const context = { ...discovered, running: true };',
    'const loaded = await loadConfig();',
    `const diff = ${JSON.stringify(diff)};`,
    'const result = await runManagedAuthoritativeCapture(context, loaded.config, {',
    ' platform, request: { profilePath, executablePath, uid: 501, bundleIdentifier: "app.zen-browser.zen" }, waitOptions: { timeoutMs: 100, pollMs: 1 }',
    '}, async (captured) => resolveManualPlanFromInput(captured.snapshot, createPatchFromAgentDiff(captured.snapshot, diff), loaded.config));',
    'console.log(JSON.stringify({ plan: result.value.plan, lifecycle: result.lifecycle, quitCount, launchCount }));'
  ].join("\n");
}

export function managedApplyEvalScript(fixture, plan, options = {}) {
  const executablePath = "/Applications/Zen.app/Contents/MacOS/zen";
  return [
    'import { applyStoredPlanClosedSession } from "./dist/apply-transaction.js";',
    'import { parseZenProcessInventory } from "./dist/managed-zen-lifecycle.js";',
    'import { discoverProfileContext } from "./dist/profile.js";',
    'import { loadStoredPlan } from "./dist/plans.js";',
    'import { writeFileSync } from "node:fs";',
    'let phase = "initial";',
    'let quitCount = 0;',
    'let launchCount = 0;',
    `const profilePath = ${JSON.stringify(fixture.profilePath)};`,
    `const executablePath = ${JSON.stringify(executablePath)};`,
    'const inventory = (rootPid, childPid, second) => parseZenProcessInventory(`',
    '${rootPid} 1 501 Sat Jul 11 16:${second}:24 2026 ${executablePath}',
    '${childPid} ${rootPid} 501 Sat Jul 11 16:${second}:24 2026 /Applications/Zen.app/Contents/MacOS/plugin-container.app/Contents/MacOS/plugin-container -profile ${profilePath} org.mozilla.machname.1 1 socket',
    '`);',
    'const platform = {',
    '  async listProcesses() {',
    '    if (phase === "closed") return [];',
    '    if (phase === "initial") return inventory(100, 101, "27");',
    '    return launchCount === 1 ? inventory(200, 201, "28") : inventory(300, 301, "29");',
    '  },',
    '  async inspectApplication(pid) { return {',
    '    pid, bundleIdentifier: "app.zen-browser.zen", executablePath, bundlePath: "/Applications/Zen.app",',
    '    version: "1.19.3b", bundleVersion: "126.3.15", teamIdentifier: "9V5K9TP787",',
    '    codeDirectoryHash: "8533af", executableDevice: 1, executableInode: 2, executableSize: 3, executableModifiedMs: 4',
    '  }; },',
    '  async inspectWindows() { return [{ visible: true, miniaturized: false, bounds: { x: 10, y: 10, width: 1000, height: 800 } }]; },',
    '  async requestGracefulQuit() { quitCount += 1; phase = "closed"; return true; },',
    `  async launch() { launchCount += 1; phase = "relaunched";${options.originalSessionBase64
      ? ` if (launchCount === 1) writeFileSync(${JSON.stringify(fixture.sessionPath)}, Buffer.from(${JSON.stringify(options.originalSessionBase64)}, "base64"));`
      : ""} },`,
    '  async wait() {}',
    '};',
    'const discovered = await discoverProfileContext();',
    'const context = { ...discovered, running: true };',
    `const stored = await loadStoredPlan(context.profile.id, ${JSON.stringify(plan.id)});`,
    'const result = await applyStoredPlanClosedSession(context, stored, {',
    `  expectedDigest: ${JSON.stringify(plan.digest)},`,
    '  command: "fixture managed multi-move Apply",',
    '  managedLifecycle: {',
    '    platform,',
    '    request: { profilePath, executablePath, uid: 501, bundleIdentifier: "app.zen-browser.zen" },',
    '    waitOptions: { timeoutMs: 100, pollMs: 1 }',
    '  }',
    '});',
    'console.log(JSON.stringify({ authorization: result.authorization, receipt: result.receipt, quitCount, launchCount }));'
  ].join("\n");
}

export async function makeDailySortFixture() {
  const temp = await mkdtemp(join(tmpdir(), "zts-daily-sort-"));
  dailyFixtureRoots.add(temp);
  const appSupportDir = join(temp, "zen");
  const profilePath = join(appSupportDir, "Profiles", "daily.Default");
  const sessionPath = join(profilePath, "zen-sessions.jsonlz4");
  const stateDir = join(temp, "state");
  const binDir = join(temp, "bin");
  const configPath = join(temp, "config", "zen-tab-steward", "config.toml");
  await mkdir(join(profilePath, "sessionstore-backups"), { recursive: true });
  await mkdir(binDir, { recursive: true });
  await mkdir(join(temp, "config", "zen-tab-steward"), { recursive: true, mode: 0o700 });
  const fakePs = join(binDir, "ps");
  await writeFile(fakePs, "#!/bin/sh\nexit 0\n");
  await chmod(fakePs, 0o755);
  await writeFile(join(appSupportDir, "profiles.ini"), [
    "[Profile0]",
    "Name=Daily",
    "IsRelative=1",
    "Path=Profiles/daily.Default",
    "Default=1",
    ""
  ].join("\n"));
  await writeFile(join(appSupportDir, "installs.ini"), [
    "[Install]",
    "Default=Profiles/daily.Default",
    "Locked=1",
    ""
  ].join("\n"), { mode: 0o600 });
  await writeFile(join(profilePath, "compatibility.ini"), supportedCompatibilityIni());
  await writeFile(configPath, [
    "[defaults]",
    "inbox = \"Space\"",
    "min_confidence = 0.8",
    "include_pinned = false",
    "include_essentials = false",
    "apply_backend = \"auto\"",
    "",
    "[sort]",
    "from = []",
    "to = []",
    "not_to = []",
    "only = []",
    "except = []",
    "",
    "[protect.workspaces]",
    "from = [\"Stash\"]",
    "to = [\"Stash\", \"Space\"]",
    "",
    "[protect.domains]",
    "never_move = []",
    "",
    "[rules.domains]",
    "\"framer.com\" = \"Portfolio Work\"",
    "\"github.com\" = \"Tool Development\"",
    "\"example.org\" = \"Stash\"",
    ""
  ].join("\n"), { mode: 0o600 });

  const session = {
    spaces: [
      { uuid: "w-space", name: "Space" },
      { uuid: "w-stash", name: "Stash" },
      { uuid: "w-portfolio", name: "Portfolio Work" },
      { uuid: "w-tools", name: "Tool Development" }
    ],
    tabs: [
      { zenSyncId: "tab-space-framer", zenWorkspace: "w-space", pinned: false, entries: [{ url: "https://framer.com/project", title: "Framer project" }] },
      { zenSyncId: "tab-space-stash-rule", zenWorkspace: "w-space", pinned: false, entries: [{ url: "https://example.org/private", title: "Would route to Stash" }] },
      { zenSyncId: "tab-stash-github", zenWorkspace: "w-stash", pinned: false, entries: [{ url: "https://github.com/1Pio/private", title: "Protected Stash tab" }] },
      { zenSyncId: "tab-portfolio-github", zenWorkspace: "w-portfolio", pinned: false, entries: [{ url: "https://github.com/1Pio/zen-tab-steward", title: "Cross-workspace rule" }] },
      { zenSyncId: "tab-tools-framer", zenWorkspace: "w-tools", pinned: false, entries: [{ url: "https://framer.com/templates", title: "Another cross-workspace rule" }] },
      { zenSyncId: "tab-pinned-github", zenWorkspace: "w-space", pinned: true, entries: [{ url: "https://github.com/1Pio/pinned", title: "Pinned development tab" }] },
      { zenSyncId: "tab-essential-framer", zenWorkspace: "w-space", pinned: false, zenEssential: true, entries: [{ url: "https://framer.com/essential", title: "Essential portfolio tab" }] }
    ],
    folders: [],
    groups: [],
    splitViewData: []
  };
  await writeFile(sessionPath, encodeLiteralJsonLz4ForFixture(session));
  await writeFile(join(profilePath, "sessionstore-backups", "recovery.jsonlz4"), "recovery");
  await writeFile(join(profilePath, "sessionstore-backups", "previous.jsonlz4"), "previous");
  return { temp, appSupportDir, profilePath, sessionPath, stateDir, binDir, configPath };
}

export async function makeLexicalSortFixture() {
  const fixture = await makeDailySortFixture();
  await writeFile(fixture.configPath, [
    "[defaults]",
    "inbox = \"Inbox\"",
    "min_confidence = 0.77",
    "include_pinned = false",
    "include_essentials = false",
    "apply_backend = \"auto\"",
    "",
    "[sort]",
    "from = []",
    "to = []",
    "not_to = []",
    "only = []",
    "except = []",
    "",
    "[semantic]",
    "enabled = false",
    "engine = \"lexical\"",
    "suggestion_threshold = 0.10",
    "auto_apply = false",
    "auto_apply_threshold = 0.95",
    "minimum_margin = 0.05",
    "max_moves = 10",
    "",
    "[protect.workspaces]",
    "from = [\"Stash\"]",
    "to = [\"Stash\"]",
    "",
    "[protect.domains]",
    "never_move = []",
    "",
    "[rules.domains]",
    ""
  ].join("\n"), { mode: 0o600 });
  await writeFile(fixture.sessionPath, encodeLiteralJsonLz4ForFixture({
    spaces: [
      { uuid: "w-inbox", name: "Inbox" },
      { uuid: "w-development", name: "Development" },
      { uuid: "w-research", name: "Research" },
      { uuid: "w-stash", name: "Stash" }
    ],
    tabs: [
      {
        zenSyncId: "tab-sort-typescript",
        zenWorkspace: "w-inbox",
        pinned: false,
        entries: [{
          url: "https://github.com/microsoft/TypeScript/issues/123",
          title: "TypeScript compiler API issue"
        }]
      },
      {
        zenSyncId: "tab-development-node",
        zenWorkspace: "w-development",
        pinned: false,
        entries: [{ url: "https://nodejs.org/api/typescript.html", title: "Node TypeScript API documentation" }]
      },
      {
        zenSyncId: "tab-development-code",
        zenWorkspace: "w-development",
        pinned: false,
        entries: [{ url: "https://github.com/nodejs/node", title: "JavaScript runtime development repository" }]
      },
      {
        zenSyncId: "tab-research-paper",
        zenWorkspace: "w-research",
        pinned: false,
        entries: [{ url: "https://arxiv.org/abs/1706.03762", title: "Machine learning transformer research paper" }]
      },
      {
        zenSyncId: "tab-stash-typescript",
        zenWorkspace: "w-stash",
        pinned: false,
        entries: [{ url: "https://typescriptlang.org/private", title: "Protected TypeScript stash" }]
      }
    ],
    folders: [],
    groups: [],
    splitViewData: []
  }));
  return fixture;
}

export async function makeLexicalPriorityFixture() {
  const fixture = await makeLexicalSortFixture();
  const session = await readJsonLz4(fixture.sessionPath);
  session.tabs.unshift({
    zenSyncId: "tab-sort-research",
    zenWorkspace: "w-inbox",
    pinned: false,
    entries: [{
      url: "https://arxiv.org/abs/1706.03762",
      title: "Machine learning transformer research paper"
    }]
  });
  await writeFile(fixture.sessionPath, encodeLiteralJsonLz4ForFixture(session));
  const config = await readFile(fixture.configPath, "utf8");
  await writeFile(
    fixture.configPath,
    config
      .replace("suggestion_threshold = 0.10", "suggestion_threshold = 0.01")
      .replace("minimum_margin = 0.05", "minimum_margin = 0.0")
      .replace("max_moves = 10", "max_moves = 1"),
    { mode: 0o600 }
  );
  return fixture;
}

export function supportedCompatibilityIni() {
  const osAbi = process.arch === "arm64" ? "Darwin_aarch64-gcc3" : "Darwin_x86_64-gcc3";
  return `[Compatibility]\nLastVersion=1.19.3b_20260315063056/20260315063056\nLastOSABI=${osAbi}\n`;
}

export async function configureLegacyProfileAlias(fixture, name) {
  const alias = join(fixture.appSupportDir, "Profiles", name);
  await symlink(fixture.profilePath, alias);
  await writeFile(join(fixture.appSupportDir, "profiles.ini"), [
    "[Profile0]",
    "Name=Daily alias",
    "IsRelative=0",
    `Path=${alias}`,
    "Default=1",
    ""
  ].join("\n"));
  return alias;
}

export function dailySortEnv(fixture) {
  return {
    ...process.env,
    HOME: fixture.temp,
    PATH: `${fixture.binDir}:${process.env.PATH ?? ""}`,
    ZTS_ZEN_APP_SUPPORT_DIR: fixture.appSupportDir,
    ZTS_STATE_DIR: fixture.stateDir,
    ZTS_CONFIG_PATH: fixture.configPath
  };
}

export async function snapshotFileTree(root, current = root, result = {}) {
  const entries = await readdir(current, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(current, entry.name);
    const key = relative(root, path);
    if (entry.isDirectory()) {
      result[`${key}/`] = "directory";
      await snapshotFileTree(root, path, result);
    } else {
      result[key] = (await readFile(path)).toString("base64");
    }
  }
  return result;
}

export function assertExactApplyStoreAccounting(tree) {
  const accountingKey = Object.keys(tree).find((key) => key.endsWith("/store-accounting.json"));
  assert.ok(accountingKey, "Apply store accounting file is present in the state snapshot");
  const applyRoot = dirname(accountingKey);
  const applyEntries = Object.entries(tree).filter(([key]) =>
    key !== `${applyRoot}/` && key.startsWith(`${applyRoot}/`)
  );
  const accountingBytes = Buffer.from(tree[accountingKey], "base64").byteLength;
  const exactStoreBytes = applyEntries.reduce((total, [, value]) =>
    value === "directory" ? total : total + Buffer.from(value, "base64").byteLength, 0
  ) - accountingBytes + APPLY_STORE_ACCOUNTING_MAX_BYTES;
  const accounting = JSON.parse(Buffer.from(tree[accountingKey], "base64").toString("utf8"));
  assert.equal(accounting.schemaVersion, "zts.apply-store-accounting.provisional-5");
  assert.equal(accounting.activeReservation, null);
  assert.ok(accounting.settledMarkerCredit);
  assert.equal(
    applyEntries.some(([key, value]) =>
      value !== "directory"
      && key.startsWith(`${applyRoot}/unfinished/`)
      && !key.endsWith("/index.json")
    ),
    false
  );
  assert.equal(
    accounting.baselineBytes - accounting.settledMarkerCredit.bytes,
    exactStoreBytes
  );
  assert.equal(
    accounting.baselineEntries - accounting.settledMarkerCredit.entries,
    applyEntries.length,
    `Apply entry ledger mismatch:\n${applyEntries.map(([key]) => key).join("\n")}`
  );
  return {
    effectiveBytes: exactStoreBytes,
    effectiveEntries: applyEntries.length,
    baselineBytes: accounting.baselineBytes,
    baselineEntries: accounting.baselineEntries,
    revision: accounting.revision
  };
}

export function actionFor(plan, entityRef) {
  return plan.actions.find((action) =>
    (action.disposition === "move" ? action.operation.entityRef : action.entityRef) === entityRef
  );
}

export function actionEntityRef(action) {
  return action.disposition === "move" ? action.operation.entityRef : action.entityRef;
}
