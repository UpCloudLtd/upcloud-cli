"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { calculate, render } = require("./activity-stats.cjs");

const repo = "test/repo";
const publisherID = "10";
const issue = (number, date, kind, extra = {}) => ({
  number, user: { id: 10 }, state: "open", created_at: `${date}T12:00:00Z`, body: "",
  labels: [{ name: "agent:finding" }, { name: kind }], ...extra,
});
const pr = (number, finding, date, extra = {}) => ({
  number, user: { id: 10 }, state: "open", created_at: `${date}T12:00:00Z`,
  head: { ref: `agent/${finding}-work`, repo: { full_name: repo } }, labels: [], ...extra,
});

test("calendar-month statistics distinguish categories, backlog, outcomes, and daily counts", () => {
  const preview = issue(2, "2026-02-01", "new-field", {
    body: `SDK preview commit: ${"a".repeat(40)}`,
    labels: ["agent:finding", "new-field", "agent:waiting-sdk-tag", "agent:awaiting-maintainer"],
  });
  const issues = [
    issue(1, "2026-03-01", "new-operation", { labels: ["agent:finding", "new-operation", "agent:awaiting-maintainer"] }),
    preview,
    issue(3, "2026-02-02", "sdk-v9", { body: "Finding key: p2:sdk-v9:shared-upgrade" }),
    issue(4, "2026-01-31", "sdk-v9", { labels: ["agent:finding", "sdk-v9", "agent:blocked"] }),
    issue(5, "2026-02-10", "new-resource", { state: "closed" }),
    issue(6, "2026-02-10", "new-resource", { user: { id: 11 } }),
    { ...issue(7, "2026-02-10", "new-field"), pull_request: {} },
  ];
  const pulls = [
    pr(10, 1, "2026-03-01"),
    pr(11, 3, "2026-01-01", { state: "closed", merged_at: "2026-02-20T12:00:00Z" }),
    pr(12, 4, "2026-02-01", { state: "closed", merged_at: null, closed_at: "2026-03-01T12:00:00Z" }),
    pr(13, 99, "2026-02-15"),
    pr(14, 1, "2026-02-15", { user: { id: 11 } }),
  ];
  const stats = calculate({ issues, pulls, publisherID, repo, today: "2026-03-01", month: "2026-02" });
  assert.equal(stats.start, "2026-02-01");
  assert.equal(stats.end, "2026-02-28");
  assert.equal(stats.finalized, true);
  assert.equal(stats.daily.length, 28);
  assert.equal(stats.createdTotal, 3);
  assert.equal(stats.createdPreviews, 1);
  assert.equal(stats.created["sdk-upgrade"], 1);
  assert.equal(stats.open["sdk-migration"], 1);
  assert.equal(stats.waitingActionable, 1);
  assert.equal(stats.waitingPreviews, 1);
  assert.equal(stats.blocked, 1);
  assert.equal(stats.prTotal, 2);
  assert.equal(stats.prCreated.other, 1);
  assert.equal(stats.prOpen, 2);
  assert.equal(stats.merged, 1);
  assert.equal(stats.closed, 0);
  assert.deepEqual(stats.daily.at(-1), { date: "2026-02-28", findings: 0, prs: 0, merged: 0, closed_unmerged: 0 });
  const markdown = render(stats, "2026-03-01T12:00:00Z");
  assert.match(markdown, /Merge share of PRs resolved in the window: 100\.0% \(1\/1\)/);
  assert.match(markdown, /sdk-upgrade \| 1 \| 33\.3%/);
  assert.match(markdown, /finalized month/);
  assert.match(markdown, /repository-wide backlog at snapshot time/);
});

test("empty denominators are not presented as zero percent", () => {
  const stats = calculate({ issues: [], pulls: [], publisherID, repo, today: "2026-03-01" });
  assert.match(render(stats, "2026-03-01T12:00:00Z"), /resolved in the window: n\/a \(0\/0\)/);
  assert.throws(() => calculate({ issues: [issue(1, "invalid", "new-field")], pulls: [], publisherID, repo, today: "2026-03-01" }), /timestamp/);
});

test("statistics CLI combines every page and rejects partial API failures", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-stats-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "gh"), `#!/bin/sh
case "$*" in
  *issues*) printf '%s\\n' "$ISSUES" ;;
  *pulls*) printf '%s\\n' "$PULLS" ;;
  *) exit 1 ;;
esac
exit "\${STATUS:-0}"
`, { mode: 0o755 });
  const run = (status, month) => spawnSync(process.execPath,
    [path.join(__dirname, "activity-stats.cjs"), repo, publisherID, "2026-03-01", ...(month ? [month] : [])], {
    encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, STATUS: String(status),
      ISSUES: [JSON.stringify([issue(1, "2026-02-01", "new-resource")]), JSON.stringify([issue(2, "2026-03-01", "new-operation")])].join("\n"),
      PULLS: [JSON.stringify([]), JSON.stringify([pr(3, 2, "2026-03-01")])].join("\n") },
  });
  const success = run(0);
  assert.equal(success.status, 0, success.stderr);
  assert.equal(JSON.parse(success.stdout).createdTotal, 1);
  assert.equal(JSON.parse(success.stdout).prTotal, 1);
  const archived = run(0, "2026-02");
  assert.equal(archived.status, 0, archived.stderr);
  assert.equal(JSON.parse(archived.stdout).end, "2026-02-28");
  assert.equal(JSON.parse(archived.stdout).createdTotal, 1);
  assert.equal(JSON.parse(archived.stdout).prTotal, 0);
  const failed = run(1);
  assert.notEqual(failed.status, 0);
  assert.equal(failed.stdout, "");
  assert.match(failed.stderr, /Could not calculate activity statistics/);
});

test("month-to-date windows exclude adjacent months and retain all dates in finalized months", () => {
  const input = { issues: [
    issue(1, "2026-10-31", "new-resource"), issue(2, "2026-11-01", "new-operation"),
    issue(3, "2026-11-25", "new-field"), issue(4, "2026-11-26", "new-field"),
  ], pulls: [], publisherID, repo, today: "2026-11-25" };
  const current = calculate(input);
  assert.equal(current.start, "2026-11-01");
  assert.equal(current.end, "2026-11-25");
  assert.equal(current.daily.length, 25);
  assert.equal(current.createdTotal, 2);
  assert.equal(current.finalized, false);
  assert.match(render(current, "2026-11-25T12:00:00Z"), /month to date/);
  for (const [month, length] of [["2024-02", 29], ["2026-04", 30], ["2026-12", 31], ["2025-12", 31]]) {
    const stats = calculate({ ...input, today: "2027-01-01", month });
    assert.equal(stats.daily.length, length);
    assert.equal(stats.end, `${month}-${length}`);
    assert.equal(stats.finalized, true);
  }
  for (const month of ["2026-13", "2026-00", "2026-12", "November"]) {
    assert.throws(() => calculate({ ...input, month }), /invalid activity statistics inputs/);
  }
});
