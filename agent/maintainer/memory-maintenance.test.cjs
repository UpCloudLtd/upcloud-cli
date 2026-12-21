"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { compact, digest, gitBlob, migrateLegacy, verifyClaimMemory, verifyUnchangedMemory, recordPublication } = require("./memory-maintenance.cjs");
const { appendSnoozeConfirmation } = require("./write-policy.cjs");

const commit = "c".repeat(40);

const base = () => ({ version: 1, sdk: { v9_seen: null, checked_at: null }, spec: { sha256: null, checked_at: null },
  findings: [], approvals: [], activity: { issue: null, month: null } });
const loadValidator = () => {
  const source = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent.md"), "utf8");
  const script = source.match(/    validation:\n      timeout-minutes: 1\n      script: \|\n((?: {8}[^\n]*\n|\n)+)\nif:/)?.[1];
  assert.ok(script, "memory validator is available in workflow source");
  return new Function("require", "memoryRoot", "console", "memoryPhase", "memorySourceJobResult",
    script.replace(/^ {8}/gm, ""));
};
// A memory-branch checkout laid out like the gh-aw save job: FETCH_HEAD is the fetched branch commit.
const saveWorkspace = (t, notes) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-save-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "-q", "-b", "memory");
  const commitNotes = text => {
    if (text === null) fs.rmSync(path.join(dir, "notes.json"), { force: true });
    else fs.writeFileSync(path.join(dir, "notes.json"), text);
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "memory");
    return git("rev-parse", "HEAD");
  };
  commitNotes(notes);
  git("fetch", "-q", dir, "memory");
  return { dir, git, commitNotes, blob: notes === null ? "none" : gitBlob(Buffer.from(notes)) };
};
const withWorkspace = (dir, fn) => {
  const previous = process.env.GITHUB_WORKSPACE;
  process.env.GITHUB_WORKSPACE = dir;
  try { return fn(); } finally {
    if (previous === undefined) delete process.env.GITHUB_WORKSPACE;
    else process.env.GITHUB_WORKSPACE = previous;
  }
};
const finding = (issue, state = "awaiting-maintainer") =>
  ({ key: `p1:example:${issue}`, issue, priority: "P1", kind: "new-field", state, pr: null, updated_at: "2026-01-01" });

test("publisher bookkeeping fixes clarification-only memory without weakening outcome checks", t => {
  const validate = loadValidator();
  const workspace = saveWorkspace(t, JSON.stringify(base()));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clarification-memory-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "notes.json");
  const memory = { ...base(), base_blob: workspace.blob, publication: [],
    areas: { next_area: "servers", retry_area: null, history: {}, unfinished: [], spec_operations: null } };
  fs.writeFileSync(file, JSON.stringify(memory));
  // Same request IDs and outcome shapes as run 46707803110.
  const items = [
    { type: "add_comment", output_id: "so_tLHWmjPVRVyO" },
    { type: "noop", output_id: "so_yGdZflPZRlWE" },
  ];
  let outcomes = items.map(item => ({ ...item, status: "success", staged: false }));
  const evidencePath = "/tmp/gh-aw/safe-outputs-items/safe-output-outcomes.jsonl";
  const scopedRequire = name => name === "node:fs" ? {
    ...fs,
    existsSync: target => target === evidencePath || fs.existsSync(target),
    readFileSync: (target, ...args) => target === evidencePath
      ? outcomes.map(JSON.stringify).join("\n") + "\n" : fs.readFileSync(target, ...args),
  } : require(name);
  const push = () => withWorkspace(workspace.dir, () =>
    validate(scopedRequire, dir, { log() {} }, "push", "success"));
  assert.throws(push, /publication did not complete successfully/, "the actual run failed with empty bookkeeping");
  recordPublication({ file, items });
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { ...memory, publication: items.map(item => item.output_id) });
  push();
  recordPublication({ file, items });
  push();
  for (const status of ["failed", "skipped", "cancelled", "deferred"]) {
    outcomes = [{ ...items[0], status, staged: false }, { ...items[1], status: "success", staged: false }];
    assert.throws(push, /publication did not complete successfully/);
  }
  outcomes = items.map(item => ({ ...item, status: "success", staged: false }));
  outcomes[0].output_id = "so_IfiQI4sgSTGS";
  assert.throws(push, /publication did not complete successfully/, "an unrelated successful write still cannot satisfy the save");
  outcomes = items.map(item => ({ ...item, status: "success", staged: true }));
  assert.throws(push, /publication did not complete successfully/);
});

test("snooze confirmation is tracked and required by memory-save evidence", t => {
  const validate = loadValidator();
  const workspace = saveWorkspace(t, JSON.stringify(base()));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "snooze-memory-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "notes.json");
  fs.writeFileSync(file, JSON.stringify({ ...base(), base_blob: workspace.blob, publication: [],
    areas: { next_area: "servers", retry_area: null, history: {}, unfinished: [], spec_operations: null } }));
  const items = [
    { type: "remove_labels", item_number: 18, labels: ["agent:awaiting-maintainer"], output_id: "so_tN6JhxtJRH-E" },
    { type: "add_labels", item_number: 18, labels: ["agent:snoozed"], output_id: "so_X5hX4u66S_C-" },
  ];
  assert.equal(appendSnoozeConfirmation(items, {
    payload: { issue: { number: 18 }, comment: { body: "/maintainer-agent snooze 2026-12-04" } },
  }), true);
  recordPublication({ file, items });
  let outcomes = items.map(({ type, output_id }) => ({ type, output_id, status: "success", staged: false }));
  const evidencePath = "/tmp/gh-aw/safe-outputs-items/safe-output-outcomes.jsonl";
  const scopedRequire = name => name === "node:fs" ? {
    ...fs,
    existsSync: target => target === evidencePath || fs.existsSync(target),
    readFileSync: (target, ...args) => target === evidencePath
      ? outcomes.map(JSON.stringify).join("\n") + "\n" : fs.readFileSync(target, ...args),
  } : require(name);
  const push = () => withWorkspace(workspace.dir, () =>
    validate(scopedRequire, dir, { log() {} }, "push", "success"));
  push();
  outcomes = outcomes.slice(0, 2);
  assert.throws(push, /publication did not complete successfully/);
});

test("publisher bookkeeping replaces stale IDs and rejects incomplete runtime requests without rewriting", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "publication-record-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "notes.json");
  const original = JSON.stringify({ ...base(), publication: ["so_IfiQI4sgSTGS"] });
  const item = { type: "create_issue", output_id: "so_LGGv0dDYSlqF" };
  for (const items of [undefined, {}, [null], [{ type: "add_comment" }],
    [{ ...item, output_id: "bad" }], [{ output_id: item.output_id }], [item, item],
    Array.from({ length: 41 }, (_, i) => ({ ...item, output_id: `so_${String(i).padStart(12, "0")}` }))]) {
    fs.writeFileSync(file, original);
    assert.throws(() => recordPublication({ file, items }), /Cannot record publication/);
    assert.equal(fs.readFileSync(file, "utf8"), original);
  }
  for (const items of [[item], [], [{ type: "noop", output_id: item.output_id }]]) {
    recordPublication({ file, items });
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), { ...base(), publication: items.map(item => item.output_id) });
  }
  fs.writeFileSync(file, "{");
  assert.throws(() => recordPublication({ file, items: [item] }), SyntaxError);
});

test("compiled publisher records validated requests and replaces the artifact before memory saving", async t => {
  const lock = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent.lock.yml"), "utf8");
  const publisher = lock.match(/^  safe_outputs:\n[\s\S]*?(?=^  [a-zA-Z_][\w-]*:\n|(?![\s\S]))/m)?.[0];
  assert.ok(publisher);
  const step = publisher.match(/- name: Validate requested writes against live repository state\n[\s\S]+?\n          script: \|\n((?: {12}[^\n]*\n)+)/)?.[1];
  assert.ok(step);
  const script = step.replace(/^ {12}/gm, "");
  const uploadIndex = publisher.indexOf("- name: Upload memory with trusted publication IDs");
  assert.ok(uploadIndex > publisher.indexOf("- name: Validate requested writes against live repository state"));
  assert.ok(uploadIndex < publisher.indexOf("- name: Process Safe Outputs"));
  const upload = publisher.slice(uploadIndex);
  assert.match(upload, /if: steps\.write-policy\.outputs\.memory-prepared == 'true'/);
  assert.doesNotMatch(upload.split("uses:")[0], /always\(\)|continue-on-error/);
  assert.match(upload, /name: repo-memory-default/);
  assert.match(upload, /overwrite: true/);
  assert.match(upload, /if-no-files-found: error/);
  const memoryJob = lock.match(/^  push_repo_memory:\n[\s\S]*?(?=^  [a-zA-Z_][\w-]*:\n|(?![\s\S]))/m)?.[0];
  assert.match(memoryJob, /needs:[\s\S]*?- safe_outputs/);
  assert.match(memoryJob, /name: repo-memory-default/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "publisher-recording-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "notes.json");
  const output = path.join(dir, "agent_output.json");
  const items = [{ type: "add_comment", output_id: "so_tLHWmjPVRVyO" }];
  fs.writeFileSync(output, JSON.stringify({ items, errors: [] }));
  const execute = new (Object.getPrototypeOf(async function () {}).constructor)(
    "require", "process", "github", "context", "core", script);
  let reject = false;
  const fakeRequire = name => {
    if (name === "node:fs") return { ...fs, rmSync: () => {} };
    if (name.endsWith("/write-policy.cjs")) return { run: async () => {
      if (reject) throw new Error("Write policy rejected request");
    } };
    if (name.endsWith("/memory-maintenance.cjs")) return { recordPublication };
    throw new Error(`Unexpected dependency ${name}`);
  };
  for (const hasMemory of [true, false]) {
    if (hasMemory) fs.writeFileSync(file, JSON.stringify(base()));
    else fs.unlinkSync(file);
    const outputs = {};
    await execute(fakeRequire, { env: { GITHUB_WORKSPACE: dir, AGENT_OUTPUT: output, AREA_MEMORY: file } },
      {}, {}, { setOutput: (key, value) => { outputs[key] = value; } });
    assert.deepEqual(outputs, hasMemory ? { "memory-prepared": "true" } : {});
    if (hasMemory) assert.deepEqual(JSON.parse(fs.readFileSync(file)).publication, [items[0].output_id]);
  }
  reject = true;
  fs.writeFileSync(file, JSON.stringify(base()));
  await assert.rejects(execute(fakeRequire, { env: { GITHUB_WORKSPACE: dir, AGENT_OUTPUT: output, AREA_MEMORY: file } },
    {}, {}, { setOutput: () => assert.fail("a rejected batch must not publish replacement memory") }), /Write policy rejected/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), base());
});

test("memory compaction retains active records, verifies terminal state, and fails without rewriting on API errors", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "notes.json");
  const data = base();
  data.findings = [finding(1), finding(2, "closed"), finding(3, "closed"), { ...finding(4, "merged"), pr: 22 }];
  data.approvals = Array.from({ length: 100 }, (_, i) => ({ issue: 1, comment_id: i + 1, used_at: "2026-01-01" }));
  const reports = [];
  const run = overrides => compact({ file, migratedDigest: digest(data.approvals),
    today: new Date("2026-11-20T00:00:00Z"),
    getIssue: n => ({ state: n === 3 ? "open" : "closed", html_url: `https://github.com/test/repo/issues/${n}` }),
    getPull: n => ({ number: n, state: "open", html_url: `https://github.com/test/repo/pull/${n}` }),
    getOpenAgentPRs: () => [], report: message => reports.push(message), ...overrides });
  fs.writeFileSync(file, JSON.stringify(data));
  const before = fs.readFileSync(file, "utf8");
  assert.throws(() => run({ getIssue: () => { throw new Error("API unavailable"); } }), /API unavailable/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.throws(() => run({ migratedDigest: digest([]) }), /changed after/);
  run();
  const output = JSON.parse(fs.readFileSync(file));
  assert.deepEqual(output.findings.map(entry => entry.issue), [1, 3, 4]);
  assert.deepEqual(output.approvals, []);
  assert.ok(reports.some(message => message.includes("issues/4") && message.includes("pull/22") && message.includes("still open")));
  fs.writeFileSync(file, JSON.stringify(data));
  reports.length = 0;
  run({ getOpenAgentPRs: () => [
    { finding: 2, number: 31, html_url: "https://github.com/test/repo/pull/31" },
    { finding: 2, number: 32, html_url: "https://github.com/test/repo/pull/32" },
    { finding: 4, number: 22, html_url: "https://github.com/test/repo/pull/22" },
  ] });
  assert.ok(JSON.parse(fs.readFileSync(file)).findings.some(entry => entry.issue === 2));
  assert.ok(reports.some(message => message.includes("issues/2") &&
    message.includes("pull/31") && message.includes("pull/32") && message.includes("should be closed")));
  assert.equal((reports.find(message => message.includes("issues/4")).match(/pull\/22/g) ?? []).length, 1);
  fs.writeFileSync(file, JSON.stringify(data));
  assert.throws(() => run({ getOpenAgentPRs: () => { throw new Error("PR lookup failed"); } }), /PR lookup failed/);
  assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify(data));
  data.findings = Array.from({ length: 151 }, (_, i) => finding(i + 1));
  data.approvals = [];
  fs.writeFileSync(file, JSON.stringify(data));
  const full = fs.readFileSync(file, "utf8");
  assert.throws(() => run({ migratedDigest: digest([]) }), /exceeds its limit/);
  assert.equal(fs.readFileSync(file, "utf8"), full);
  data.findings = Array.from({ length: 150 }, (_, i) => ({ ...finding(i + 1), key: `${i}:` + "界".repeat(115) }));
  fs.writeFileSync(file, JSON.stringify(data));
  const tooLarge = fs.readFileSync(file, "utf8");
  assert.throws(() => run({ migratedDigest: digest([]) }), /exceeds its limit/);
  assert.equal(fs.readFileSync(file, "utf8"), tooLarge);
  data.findings = Array.from({ length: 150 }, (_, i) => finding(i + 1));
  fs.writeFileSync(file, JSON.stringify(data));
  run({ migratedDigest: digest([]) });
  assert.equal(JSON.parse(fs.readFileSync(file)).findings.length, 150);
});

test("compaction CLI emits links to all paginated matching PRs in the Actions summary", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-report-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "notes.json"), JSON.stringify({
    ...base(), findings: [finding(42, "closed")],
  }));
  fs.writeFileSync(path.join(dir, "gh"), `#!/usr/bin/env node
const endpoint = process.argv.at(-1);
if (endpoint.endsWith("/issues/42")) {
  console.log(JSON.stringify({state:"closed", html_url:"https://github.com/test/repo/issues/42"}));
} else if (endpoint.includes("/pulls?")) {
  const pr = n => ({number:n, html_url:\`https://github.com/test/repo/pull/\${n}\`,
    head:{ref:\`agent/42-attempt-\${n}\`, repo:{full_name:"test/repo"}}});
  console.log(JSON.stringify([[pr(1)], [pr(2)]]));
} else { console.error("unexpected API endpoint", endpoint); process.exit(1); }
`, { mode: 0o755 });
  const summary = path.join(dir, "summary");
  const result = spawnSync(process.execPath, [path.join(__dirname, "memory-maintenance.cjs")], {
    encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}`,
      GITHUB_REPOSITORY: "test/repo", MEMORY_DIR: dir, GITHUB_STEP_SUMMARY: summary,
      MIGRATED_APPROVALS_DIGEST: digest([]) },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /issues\/42.*pull\/1.*pull\/2/);
  assert.match(fs.readFileSync(summary, "utf8"), /issues\/42.*pull\/1.*pull\/2/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "notes.json"))).findings.length, 1);
});

test("the actual memory validator accepts boundaries and rejects invalid final snapshots", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-validation-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const validate = loadValidator();
  const workspace = saveWorkspace(t, "{}\n");
  const file = path.join(dir, "notes.json");
  const write = data => fs.writeFileSync(file, JSON.stringify(data));
  const data = base();
  write(data);
  validate(require, dir, { log() {} });
  data.areas = {
    next_area: "servers", retry_area: null, history: {}, unfinished: [], spec_operations: null,
  };
  write(data);
  validate(require, dir, { log() {} });
  const validItem = {
    id: "check-network", area: "network-peering", summary: "Check",
    next_action: "Investigate", noticed_at: "2026-03-01", source_operation: null,
  };
  for (const area of ["network-peering", "cli-retired-resource", "x", "a".repeat(100)]) {
    data.areas.unfinished = [{ ...validItem, area }];
    write(data);
    validate(require, dir, { log() {} });
  }
  for (const area of ["Network peering", "x/y", "", "-invalid", "a".repeat(101), null]) {
    data.areas.unfinished = [{ ...validItem, area }];
    write(data);
    assert.throws(() => validate(require, dir, { log() {} }), /invalid unfinished area item/);
  }
  data.areas.unfinished = [null];
  write(data);
  assert.throws(() => validate(require, dir, { log() {} }), /invalid unfinished area item/);
  data.areas.unfinished = [];
  data.findings = Array.from({ length: 150 }, (_, i) => finding(i + 1));
  write(data);
  validate(require, dir, { log() {} });
  data.findings[1].key = data.findings[0].key;
  write(data);
  validate(require, dir, { log() {} });
  data.findings.push(finding(151));
  write(data);
  assert.throws(() => validate(require, dir, { log() {} }), /at most 150/);
  data.findings = [];
  for (const blob of ["none", "a".repeat(40)]) {
    write({ ...data, base_blob: blob });
    validate(require, dir, { log() {} });
  }
  for (const blob of [null, "", "A".repeat(40), "a".repeat(39), 1]) {
    write({ ...data, base_blob: blob });
    assert.throws(() => validate(require, dir, { log() {} }), /base_blob must be a Git blob ID or none/);
  }
  data.unexpected = true;
  write(data);
  assert.throws(() => validate(require, dir, { log() {} }), /must contain exactly/);
  write({ ...base(), findings: [{ ...finding(1), issue: null }] });
  assert.throws(() => validate(require, dir, { log() {} }), /invalid finding issue/);
  write({ ...base(), activity: { issue: null, month: "2026-11" } });
  assert.throws(() => validate(require, dir, { log() {} }), /activity issue and month must both/);
  write({ ...base(), activity: { issue: 42, month: null } });
  assert.throws(() => validate(require, dir, { log() {} }), /activity issue and month must both/);
  write(base());
  fs.writeFileSync(path.join(dir, "extra.json"), "{}");
  assert.throws(() => validate(require, dir, { log() {} }), /only file/);
  fs.unlinkSync(path.join(dir, "extra.json"));
  const evidenceDir = fs.mkdtempSync(path.join(os.tmpdir(), "publication-evidence-"));
  t.after(() => fs.rmSync(evidenceDir, { recursive: true, force: true }));
  const evidencePath = path.join(evidenceDir, "safe-output-outcomes.jsonl");
  const errorPath = path.join(evidenceDir, "safe-output-errors.json");
  const resolve = file => file.startsWith("/tmp/gh-aw/safe-outputs-items/")
    ? path.join(evidenceDir, path.basename(file)) : file;
  const scopedRequire = name => name === "node:fs" ? {
    ...fs, existsSync: file => fs.existsSync(resolve(file)),
    readFileSync: (file, ...args) => fs.readFileSync(resolve(file), ...args),
  } : require(name);
  const push = result => {
    const memory = JSON.parse(fs.readFileSync(path.join(dir, "notes.json"), "utf8"));
    memory.areas ??= {
      next_area: "servers", retry_area: null, history: {}, unfinished: [], spec_operations: null,
    };
    memory.base_blob = workspace.blob;
    fs.writeFileSync(path.join(dir, "notes.json"), JSON.stringify(memory));
    withWorkspace(workspace.dir, () => validate(scopedRequire, dir, { log() {} }, "push", result ?? "success"));
  };
  const pendingID = "so_LGGv0dDYSlqF";
  write({ ...base(), publication: [pendingID] });
  assert.throws(() => push("failure"), /agent execution did not succeed/);
  assert.throws(() => push(), /publication evidence is missing/);
  for (const status of ["failed", "failure", "skipped", "cancelled", "staged", "deferred", "delegated", "unknown"]) {
    fs.writeFileSync(evidencePath, JSON.stringify({ type: "create_issue", status }) + "\n");
    assert.throws(() => push(), /publication did not complete successfully/);
  }
  fs.writeFileSync(evidencePath, "{");
  assert.throws(() => push(), SyntaxError);
  fs.writeFileSync(evidencePath, "");
  assert.throws(() => push(), SyntaxError);
  const success = { type: "create_issue", output_id: pendingID, status: "success", staged: false };
  fs.writeFileSync(evidencePath, JSON.stringify(success) + "\n");
  push();
  const noop = { type: "noop", output_id: "so_DW7mT9VLR7Co", status: "success", staged: false };
  fs.appendFileSync(evidencePath, JSON.stringify(noop) + "\n");
  push();
  fs.writeFileSync(evidencePath, JSON.stringify(noop) + "\n");
  assert.throws(() => push(), /publication did not complete successfully/, "noop cannot substitute for a pending write");
  write({ ...base(), publication: [] });
  push();
  write({ ...base(), publication: [pendingID] });
  for (const extra of [
    { ...noop, status: "failed" }, { ...noop, status: "warning" }, { ...noop, staged: true },
    { ...noop, type: "update_issue" }, { ...noop, type: "add_comment" },
  ]) {
    fs.writeFileSync(evidencePath, [success, extra].map(JSON.stringify).join("\n") + "\n");
    assert.throws(() => push(), /publication did not complete successfully/);
  }
  fs.writeFileSync(evidencePath, JSON.stringify(success) + "\n");
  fs.writeFileSync(errorPath, JSON.stringify({ status: "failure" }));
  assert.throws(() => push(), /publication evidence is missing or reports a failure/);
  fs.unlinkSync(errorPath);
  fs.appendFileSync(evidencePath, JSON.stringify({ type: "create_issue", status: "failed" }) + "\n");
  assert.throws(() => push(), /publication did not complete successfully/);
  fs.writeFileSync(evidencePath, JSON.stringify({ ...success, staged: true }) + "\n");
  assert.throws(() => push(), /publication did not complete successfully/);
  fs.writeFileSync(evidencePath, JSON.stringify({ ...success, output_id: "so_IfiQI4sgSTGS" }) + "\n");
  assert.throws(() => push(), /publication did not complete successfully/, "a prior attempt's successful artifact is rejected");
  fs.writeFileSync(evidencePath, JSON.stringify({ ...success, type: "push_to_pull_request_branch", status: "warning" }) + "\n");
  push();
  write({ ...base(), publication: [pendingID, pendingID] });
  assert.throws(() => push(), /distinct safe-output IDs/);
  write({ ...base(), publication: [null] });
  assert.throws(() => validate(require, dir, { log() {} }, "upload"), /distinct safe-output IDs/);
  write(base());
  assert.throws(() => push(), /publication did not complete successfully/);
  validate(require, dir, { log() {} }, "upload");
});

test("the memory save refuses to replace a memory branch that changed during the run", t => {
  const validate = loadValidator();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-candidate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const candidate = baseBlob => {
    const memory = { ...base(), publication: [],
      areas: { next_area: "servers", retry_area: null, history: {}, unfinished: [], spec_operations: null } };
    if (baseBlob !== undefined) memory.base_blob = baseBlob;
    fs.writeFileSync(path.join(dir, "notes.json"), JSON.stringify(memory));
  };
  const evidence = fs.mkdtempSync(path.join(os.tmpdir(), "memory-evidence-"));
  t.after(() => fs.rmSync(evidence, { recursive: true, force: true }));
  fs.writeFileSync(path.join(evidence, "safe-output-outcomes.jsonl"),
    JSON.stringify({ type: "noop", output_id: "so_DW7mT9VLR7Co", status: "success", staged: false }) + "\n");
  const resolve = file => file.startsWith("/tmp/gh-aw/safe-outputs-items/") ? path.join(evidence, path.basename(file)) : file;
  const scopedRequire = name => name === "node:fs" ? {
    ...fs, existsSync: file => fs.existsSync(resolve(file)),
    readFileSync: (file, ...args) => fs.readFileSync(resolve(file), ...args),
  } : require(name);
  const push = workspaceDir => withWorkspace(workspaceDir, () => validate(scopedRequire, dir, { log() {} }, "push", "success"));
  const changed = /memory branch changed during this run; memory save blocked/;

  const started = JSON.stringify(base()) + "\n";
  const ws = saveWorkspace(t, started);
  candidate(ws.blob);
  push(ws.dir);
  ws.commitNotes(fs.readFileSync(path.join(dir, "notes.json"), "utf8"));
  push(ws.dir);
  candidate(undefined);
  assert.throws(() => push(ws.dir), /base_blob is required when saving/);
  candidate("a".repeat(40));
  assert.throws(() => push(ws.dir), changed);
  candidate("none");
  assert.throws(() => push(ws.dir), changed);

  const raced = saveWorkspace(t, started);
  const newer = JSON.stringify({ ...base(), approvals: [{ issue: 1, comment_id: 2 }] }) + "\n";
  raced.git("checkout", "-q", "-b", "remote");
  raced.commitNotes(newer);
  raced.git("fetch", "-q", raced.dir, "remote");
  raced.git("checkout", "-q", "memory");
  raced.git("reset", "-q", "--hard", "FETCH_HEAD");
  candidate(raced.blob);
  raced.commitNotes(fs.readFileSync(path.join(dir, "notes.json"), "utf8"));
  assert.throws(() => push(raced.dir), changed, "a retry on top of a newer remote version is blocked");

  const seeded = saveWorkspace(t, null);
  candidate("none");
  push(seeded.dir);
  candidate(ws.blob);
  assert.throws(() => push(seeded.dir), changed);

  const unrelated = saveWorkspace(t, started);
  unrelated.git("checkout", "-q", "--orphan", "orphan");
  unrelated.commitNotes("{}");
  candidate(unrelated.blob);
  assert.throws(() => push(unrelated.dir), /cannot identify the memory version this save replaces/);
  const stacked = saveWorkspace(t, started);
  stacked.commitNotes("{}");
  stacked.commitNotes("{ }");
  candidate(stacked.blob);
  assert.throws(() => push(stacked.dir), /cannot identify the memory version this save replaces/);
  const noFetch = path.join(stacked.dir, ".git", "FETCH_HEAD");
  fs.unlinkSync(noFetch);
  assert.throws(() => push(stacked.dir), /cannot identify the memory version this save replaces/);
  assert.throws(() => push(path.join(dir, "missing")), /cannot identify the memory version this save replaces/);

  candidate(ws.blob);
  validate(require, dir, { log() {} }, "upload");
  validate(require, dir, { log() {} });
});

test("the trusted initialization clears publication IDs from the previous run", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-binding-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent.md"), "utf8");
  const script = source.match(/- name: Reset pending publication IDs\n    if: [^\n]+\n    env:\n      CHECKED_MEMORY_BLOB: \$\{\{ needs\.migrate-memory\.outputs\.memory-blob \}\}\n    run: \|\n      node <<'NODE'\n([\s\S]*?)      NODE/)?.[1];
  assert.ok(script);
  const bind = new Function("require", "process", script.replace(/^ {6}/gm, ""));
  const file = path.join(dir, "notes.json");
  const resolve = file => path.join(dir, path.basename(file));
  const scopedRequire = name => name === "node:fs" ? {
    readFileSync: (file, ...args) => fs.readFileSync(resolve(file), ...args),
    writeFileSync: (file, ...args) => fs.writeFileSync(resolve(file), ...args),
  } : require(name);
  const memory = { ...base(), publication: ["so_IfiQI4sgSTGS"] };
  fs.writeFileSync(file, JSON.stringify(memory));
  const checked = "b".repeat(40);
  bind(scopedRequire, { ...process, env: { CHECKED_MEMORY_BLOB: checked } });
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { ...memory, publication: [], base_blob: checked });
  fs.writeFileSync(file, JSON.stringify({ ...memory, base_blob: "a".repeat(40) }));
  bind(scopedRequire, { ...process, env: { CHECKED_MEMORY_BLOB: "none" } });
  assert.equal(JSON.parse(fs.readFileSync(file)).base_blob, "none", "a stale value from an earlier run is replaced");
});

test("initialization leaves unreadable or missing repair-required memory untouched", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-init-repair-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent.lock.yml"), "utf8");
  const script = lock.match(/- name: Initialize memory\n        run: \|\n((?: {10}[^\n]*\n|\n)+?)(?=        env:)/)?.[1];
  assert.ok(script, "compiled initialization script exists");
  const file = path.join(dir, "notes.json");
  const run = digest => spawnSync("bash", ["-e", "-c", script.replace(/^ {10}/gm, "")], {
    encoding: "utf8", env: { ...process.env, MEMORY_DIR: dir, MIGRATED_APPROVALS_DIGEST: digest },
  });
  const original = '{"approvals":[{"issue":1,"comment_id":2}],';
  fs.writeFileSync(file, original);
  const repair = run("repair-required");
  assert.equal(repair.status, 0, repair.stderr);
  assert.match(repair.stdout, /leaving the baseline untouched/);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  fs.unlinkSync(file);
  assert.equal(run("repair-required").status, 0);
  assert.equal(fs.existsSync(file), false);
  assert.equal(run(digest([])).status, 0);
  const initialized = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(initialized.approvals, []);
  assert.equal(initialized.areas.spec_operations, null);
});

test("legacy approvals migrate once and remain detectable without memory", async () => {
  const data = base();
  data.approvals = Array.from({ length: 101 }, (_, i) => ({ issue: 1, comment_id: i + 1, used_at: "2026-01-01" }));
  const comments = data.approvals.map(entry => ({ id: entry.comment_id, body: "/maintainer-agent approve", user: { type: "User" } }));
  const issue = { title: "[maintainer-agent] P1 test", user: { id: 10 }, labels: [{ name: "maintainer-agent" }, { name: "agent:finding" }] };
  const github = { rest: { repos: {
    getBranch: async () => ({ data: { commit: { sha: commit } } }),
    getContent: async () => ({ data: { type: "file", encoding: "base64", content: Buffer.from(JSON.stringify(data)).toString("base64") } }),
  }, issues: {
    get: async () => ({ data: issue }), listComments: () => {},
    createComment: async ({ body }) => { const comment = { user: { id: 10 }, body }; comments.push(comment); return { data: comment }; },
  } }, paginate: async () => comments };
  const args = { github, context: { repo: { owner: "test", repo: "repo" } }, publisherID: "10" };
  assert.equal((await migrateLegacy(args)).digest, digest(data.approvals));
  assert.equal(comments.length, 202);
  assert.equal((await migrateLegacy(args)).digest, digest(data.approvals));
  assert.equal(comments.length, 202);
  github.rest.repos.getBranch = async () => { const e = new Error("not found"); e.status = 404; throw e; };
  assert.equal((await migrateLegacy(args)).digest, digest([]));
  assert.ok(comments.some(comment => comment.body?.startsWith("Approval attempt for comment ID 101.")));
});

test("area repair is detected before any legacy marker is posted", async () => {
  const data = base();
  data.approvals = [{ issue: 1, comment_id: 5, used_at: "2026-01-01" }];
  data.areas = { history: [] };
  const posted = [];
  const github = { rest: { repos: {
    getBranch: async () => ({ data: { commit: { sha: commit } } }),
    getContent: async () => ({ data: { type: "file", encoding: "base64", content: Buffer.from(JSON.stringify(data)).toString("base64") } }),
  }, issues: {
    get: async () => { throw new Error("must not inspect approvals"); },
    createComment: async comment => { posted.push(comment); return { data: comment }; },
  } }, paginate: async () => [] };
  const seen = [];
  const result = await migrateLegacy({ github, context: { repo: { owner: "test", repo: "repo" } }, publisherID: "10",
    inspectMemory: memory => { seen.push(memory); return "history broken"; } });
  assert.deepEqual(result, { digest: "repair-required", repairReason: "history broken",
    blob: gitBlob(Buffer.from(JSON.stringify(data))) });
  assert.deepEqual(seen, [data]);
  assert.equal(posted.length, 0);
});

test("invalid baseline is reported for repair and upstream errors are not mistaken for first run", async () => {
  const github = { rest: { repos: {
    getBranch: async () => ({ data: { commit: { sha: commit } } }),
    getContent: async () => ({ data: { type: "file", encoding: "base64", content: Buffer.from("{").toString("base64") } }),
  } } };
  const args = { github, context: { repo: { owner: "test", repo: "repo" } }, publisherID: "10" };
  assert.deepEqual(await migrateLegacy(args),
    { digest: "repair-required", repairReason: "Legacy approval records could not be verified.", blob: gitBlob(Buffer.from("{")) });
  github.rest.repos.getBranch = async () => { const e = new Error("rate limited"); e.status = 403; throw e; };
  await assert.rejects(migrateLegacy(args), /rate limited/);
});

test("migration checks one memory commit and reports the exact file version it checked", async () => {
  const text = JSON.stringify(base());
  const refs = [];
  const github = { rest: { repos: {
    getBranch: async () => ({ data: { commit: { sha: commit } } }),
    getContent: async ({ ref }) => { refs.push(ref); return { data: { type: "file", encoding: "base64",
      content: Buffer.from(text).toString("base64") } }; },
  } } };
  const args = { github, context: { repo: { owner: "test", repo: "repo" } }, publisherID: "10" };
  const result = await migrateLegacy(args);
  assert.deepEqual(refs, [commit]);
  const gitHash = spawnSync("git", ["hash-object", "--stdin"], { input: text, encoding: "utf8" }).stdout.trim();
  assert.equal(result.blob, gitHash);
  github.rest.repos.getBranch = async () => ({ data: { commit: {} } });
  await assert.rejects(migrateLegacy(args), /memory branch commit/);
  github.rest.repos.getBranch = async () => { const e = new Error("not found"); e.status = 404; throw e; };
  assert.deepEqual(await migrateLegacy(args), { digest: digest([]), repairReason: null, blob: "none" });
});

test("an approval claim re-reads memory and refuses changed, broken or unknown versions", async () => {
  const valid = JSON.stringify(base());
  let current = valid;
  let branchExists = true;
  const github = { rest: { repos: {
    getBranch: async () => {
      if (!branchExists) { const e = new Error("not found"); e.status = 404; throw e; }
      return { data: { commit: { sha: commit } } };
    },
    getContent: async () => ({ data: { type: "file", encoding: "base64", content: Buffer.from(current).toString("base64") } }),
  } } };
  const inspected = [];
  const verify = (checkedBlob, inspectMemory = memory => { inspected.push(memory); return null; }) =>
    verifyClaimMemory({ github, context: { repo: { owner: "test", repo: "repo" } }, checkedBlob, inspectMemory });
  const checked = gitBlob(Buffer.from(valid));

  await verify(checked);
  assert.deepEqual(inspected, [base()]);
  current = JSON.stringify({ ...base(), findings: [] }, null, 2);
  await assert.rejects(verify(checked), /Memory changed after this run checked it\. This approval was not claimed/);
  current = JSON.stringify({ ...base(), areas: { history: [] } });
  await assert.rejects(verify(gitBlob(Buffer.from(current)), () => "Area history is not an object."),
    /requires maintainer repair\. Area history is not an object\. This approval was not claimed.*after the repair/);
  current = "{";
  await assert.rejects(verify(gitBlob(Buffer.from(current))), /Legacy approval records could not be verified/);
  await assert.rejects(verify(""), /checked by migrate-memory is unknown/);
  await assert.rejects(verify(undefined), /checked by migrate-memory is unknown/);

  branchExists = false;
  await verify("none");
  await assert.rejects(verify(checked), /Memory changed after this run checked it/);
  branchExists = true;
  current = valid;
  await assert.rejects(verify("none"), /Memory changed after this run checked it/);
  github.rest.repos.getBranch = async () => { const e = new Error("server error"); e.status = 500; throw e; };
  await assert.rejects(verify(checked), /server error/);
});

test("the agent job stops when memory changed after the claim check instead of overwriting it later", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-pin-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent.lock.yml"), "utf8");
  const name = "Require the memory version checked before any write";
  const script = lock.match(new RegExp(`- name: ${name}\\n        run: \\|\\n((?: {10}[^\\n]*\\n|\\n)+?)(?=        env:)`))?.[1];
  assert.ok(script, "compiled memory check step exists");
  assert.ok(lock.indexOf("Clone repo-memory branch (default)") < lock.indexOf(name));
  assert.ok(lock.indexOf(name) < lock.indexOf("- name: Initialize memory"));
  assert.doesNotMatch(script, /gh api|mv /, "the step never replaces the cloned memory");
  const memoryDir = path.join(dir, "memory");
  fs.mkdirSync(memoryDir);
  const file = path.join(memoryDir, "notes.json");
  const checkedText = JSON.stringify(base(), null, 2) + "\n";
  const checked = gitBlob(Buffer.from(checkedText));
  const run = (blob, digestValue = digest([])) => spawnSync("bash", ["-e", "-c", script.replace(/^ {10}/gm, "")], {
    encoding: "utf8", env: { ...process.env, MEMORY_DIR: memoryDir, MIGRATED_APPROVALS_DIGEST: digestValue, CHECKED_MEMORY_BLOB: blob },
  });

  fs.writeFileSync(file, checkedText);
  let result = run(checked);
  assert.equal(result.status, 0, result.stderr);

  const edited = JSON.stringify({ ...base(), approvals: [{ issue: 1, comment_id: 2 }] });
  fs.writeFileSync(file, edited);
  result = run(checked);
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /changed after this run checked it\. Nothing was saved/);
  assert.equal(fs.readFileSync(file, "utf8"), edited, "the newer memory is left as it is");

  fs.unlinkSync(file);
  assert.notEqual(run(checked).status, 0, "a deleted file is also a change");
  assert.notEqual(run("").status, 0);
  assert.notEqual(run("A".repeat(40)).status, 0);

  assert.equal(run("none").status, 0, "no branch then, no branch now");
  fs.writeFileSync(file, edited);
  result = run("none");
  assert.notEqual(result.status, 0, "a branch created after the check is a change");
  assert.equal(fs.readFileSync(file, "utf8"), edited);

  assert.equal(run("", "repair-required").status, 0);
  assert.equal(fs.readFileSync(file, "utf8"), edited);
});

test("publication is blocked when the live memory branch differs from the checked version", async () => {
  let current = JSON.stringify(base());
  let exists = true;
  const github = { rest: { repos: {
    getBranch: async () => {
      if (!exists) { const e = new Error("not found"); e.status = 404; throw e; }
      return { data: { commit: { sha: commit } } };
    },
    getContent: async () => ({ data: { type: "file", encoding: "base64", content: Buffer.from(current).toString("base64") } }),
  } } };
  const verify = checkedBlob => verifyUnchangedMemory({ github, context: { repo: { owner: "test", repo: "repo" } }, checkedBlob });
  const checked = gitBlob(Buffer.from(current));
  await verify(checked);
  current = JSON.stringify({ ...base(), approvals: [{ issue: 1, comment_id: 2 }] });
  await assert.rejects(verify(checked), /changed during this run; nothing was published/);
  for (const bad of ["", undefined, null, "A".repeat(40), "abc"]) {
    await assert.rejects(verify(bad), /version this run checked is unknown/);
  }
  await assert.rejects(verify("none"), /changed during this run/);
  exists = false;
  await verify("none");
  await assert.rejects(verify(checked), /changed during this run/);
});

test("compaction marks findings closed on GitHub as closed or merged before the AI starts", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-reconcile-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "notes.json");
  const data = base();
  data.findings = [finding(1), { ...finding(2, "pr-open"), pr: 20 }, { ...finding(3, "approved"), pr: 30 },
    finding(4, "blocked"), finding(5, "closed")];
  fs.writeFileSync(file, JSON.stringify(data));
  const reports = [];
  const issueLookups = [];
  compact({ file, migratedDigest: digest([]), today: new Date("2026-11-20T00:00:00Z"),
    getIssue: n => { issueLookups.push(n); return { state: n === 4 ? "open" : "closed", html_url: `https://github.com/test/repo/issues/${n}` }; },
    getPull: n => ({ number: n, state: "closed", merged_at: n === 20 ? "2026-11-19T00:00:00Z" : null }),
    getOpenAgentPRs: () => [], report: message => reports.push(message) });
  const output = JSON.parse(fs.readFileSync(file, "utf8")).findings;
  assert.deepEqual(output.map(entry => [entry.issue, entry.state, entry.updated_at]), [
    [1, "closed", "2026-11-20"], [2, "merged", "2026-11-20"], [3, "closed", "2026-11-20"],
    [4, "blocked", "2026-01-01"],
  ], "recent reconciled entries are kept; the old closed entry #5 is compacted as before");
  assert.deepEqual(issueLookups.slice(0, 4), [1, 2, 3, 4]);
  assert.equal(reports.filter(message => message.includes("is closed on GitHub")).length, 3);
});
