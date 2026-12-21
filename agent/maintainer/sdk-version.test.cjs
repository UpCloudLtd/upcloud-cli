"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { check, compareVersions, checkAgentUpgrade } = require("../../scripts/sdk-v9-no-downgrade.cjs");

test("only the shared upgrade finding permits an SDK change in an agent PR", () => {
  const finding = {
    user: { id: 10 }, labels: [{ name: "agent:finding" }, { name: "sdk-v9" }],
    body: "Finding key: p2:sdk-v9:shared-upgrade",
  };
  assert.doesNotThrow(() => checkAgentUpgrade("v9.1.0", "v9.2.0", finding, "10"));
  assert.doesNotThrow(() => checkAgentUpgrade("v9.1.0", "v9.1.0", {}, ""));
  for (const [candidate, publisher] of [
    [{ ...finding, body: "Finding key: p2:sdk-v9:some-operation" }, "10"],
    [{ ...finding, user: { id: 11 } }, "10"],
    [{ ...finding, labels: [] }, "10"],
    [finding, ""],
  ]) {
    assert.throws(() => checkAgentUpgrade("v9.1.0", "v9.2.0", candidate, publisher), /shared SDK upgrade/);
  }
});

test("SDK downgrade check follows semantic version precedence", () => {
  for (const [older, newer] of [
    ["v9.1.0", "v9.2.0"],
    ["v9.2.0-alpha.2", "v9.2.0-alpha.10"],
    ["v9.2.0-alpha.10", "v9.2.0"],
    ["v9.2.0-20260101000000-aaaaaaaaaaaa", "v9.2.0-alpha.1"],
    ["v9.2.0-alpha", "v9.2.0-alpha.1"],
  ]) {
    assert.ok(compareVersions(older, newer) < 0);
    assert.ok(compareVersions(newer, older) > 0);
    assert.doesNotThrow(() => check(older, newer));
    assert.throws(() => check(newer, older), /downgrade: target branch uses .*Update this branch/s);
  }
  assert.equal(compareVersions("v9.2.0+build.1", "v9.2.0+build.2"), 0);
  assert.doesNotThrow(() => check("v9.2.0", "v9.2.0"));
  for (const invalid of ["v8.1.0", "v9.1", "v9.01.0", "v9.0.0-alpha.01", "garbage"]) {
    assert.throws(() => compareVersions(invalid, "v9.0.0"), /invalid SDK/);
  }
});

test("SDK check reports both versions and remediation for a proposed downgrade", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdk-versions-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const base = path.join(dir, "base");
  const proposed = path.join(dir, "proposed");
  fs.mkdirSync(base);
  fs.mkdirSync(proposed);
  fs.writeFileSync(path.join(base, "version"), "v9.2.0");
  fs.writeFileSync(path.join(proposed, "version"), "v9.1.0");
  fs.writeFileSync(path.join(dir, "go"), `#!/bin/sh
printf '{"Path":"github.com/UpCloudLtd/upcloud-go-api/v9","Version":"%s"}' "$(cat version)"
`, { mode: 0o755 });
  const run = () => spawnSync(process.execPath, [
    path.join(__dirname, "../../scripts/sdk-v9-no-downgrade.cjs"), base, proposed,
  ], { encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  const failed = run();
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /target branch uses v9\.2\.0.*proposed merge selects v9\.1\.0/s);
  assert.match(failed.stderr, /Update this branch.*resolve go\.mod and go\.sum/s);
  fs.writeFileSync(path.join(proposed, "version"), "v9.2.0");
  const passed = run();
  assert.equal(passed.status, 0, passed.stderr);
});
