"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const {
  run, validateBatch, commandPreflight, approvalLifecycle, githubAPI, pruneMaintainerChecklist, pullRequestBody, pullRequestPreamble,
  addMaintainerOptions, maintainerOptions, findingActions, appendFindingActions, appendSnoozeConfirmation,
  reconcileFromPullRequestRun,
} = require("./write-policy.cjs");
const { snoozeLabel, waitingLabel, snoozedMarker, unsnoozedMarker, snoozedConfirmation,
  unsnoozedConfirmation } = require("./snooze.cjs");
const { recordPublication } = require("./memory-maintenance.cjs");

test("trusted publisher checkouts contain the write policy's runtime dependencies", t => {
  const root = path.join(__dirname, "../..");
  for (const workflow of ["maintainer-agent", "maintainer-agent-discuss"]) {
    for (const extension of ["md", "lock.yml"]) {
      const source = fs.readFileSync(path.join(root, `.github/workflows/${workflow}.${extension}`), "utf8");
      const step = source.split("- name: Check out trusted write policy")[1]?.split("- name:")[0];
      assert.ok(step, `${workflow}.${extension}: trusted checkout not found`);
      const paths = [...step.matchAll(/^\s+(agent\/maintainer\/[^\s]+)\s*$/gm)].map(match => match[1]);
      assert.ok(paths.includes("agent/maintainer/write-policy.cjs"));
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-policy-checkout-"));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      for (const file of paths) {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.copyFileSync(path.join(root, file), path.join(dir, file));
      }
      assert.doesNotThrow(() => require(path.join(dir, "agent/maintainer/write-policy.cjs")),
        `${workflow}.${extension}: missing runtime dependency`);
    }
  }
});

const month = "2026-11";
const publisherID = "10";
const contributor = { id: 11, login: "maintainer", type: "User" };
const issue = {
  number: 42, title: "[maintainer-agent] P1 new-operation: example", state: "open",
  body: "Implement one example operation.",
  user: { id: 10 }, url: "https://api.github.com/repos/example/cli/issues/42",
  labels: ["maintainer-agent", "agent:finding", "agent:awaiting-maintainer"],
};
const comment = {
  id: 12, user: contributor, body: "/maintainer-agent approve", issue_url: issue.url,
  created_at: "2026-11-02T00:00:00Z", updated_at: "2026-11-02T00:00:00Z",
};
const repo = { owner: "example", repo: "cli" };
const scheduled = { eventName: "schedule", payload: {}, repo };
const approval = {
  eventName: "issue_comment", repo,
  payload: { action: "created", issue, comment, repository: { default_branch: "main" } },
};
const finding = suffix => ({
  type: "create_issue", title: `P1 new-operation: ${suffix}`, body: `Finding key: p1:new-operation:${suffix}`,
  labels: ["agent:finding", "agent:awaiting-maintainer", "agent:new-feature", "new-operation"],
});
const activity = { type: "create_issue", title: `Monthly activity ${month}`, body: "Status", labels: ["agent:activity"] };
const prBody = (completeness = "Complete.") => [
  "## Completeness", "", completeness, "",
  "## Specification", "",
  "### Approved decisions", "", "- Use a required --force flag.", "",
  "### CLI interface", "", "```text", "## not a heading inside code", "upctl example run <uuid> --force", "```", "",
  "### API and SDK", "", "POST /1.3/example/{uuid}/run via v9 RunExampleWithResponse.", "",
  "### Out of scope", "", "None.", "",
  "## Changes", "", "Adds the command.", "",
  "## Testing", "", "Mocked tests.", "", "Closes #42",
].join("\n");
const createPR = { type: "create_pull_request", branch: "agent/42-example-approval-12", body: prBody(), draft: true };
const replyBody = "Start with list.\n\n## Open questions\n\nNone.";
const agentPR = number => ({
  ...issue, number, title: "[maintainer-agent] A PR", labels: ["maintainer-agent"],
  head: { ref: `agent/${number}-example`, repo: { full_name: "example/cli" } },
});
const validate = (items, {
  context = scheduled, api = {}, publisher = publisherID, today = "2026-12-01",
  discussionOnly = false, fixContext = null,
} = {}) => validateBatch({
  items, context, publisherID: publisher, month, today, discussionOnly, approvalRun: "123:1",
  api: {
    issue: async () => issue,
    pull: async () => agentPR(43),
    comment: async () => comment,
    issueComments: async () => [{ user: { id: 10 }, body: "Approval attempt for comment ID 12.\n\n<!-- maintainer-agent-approval-attempt:12:123:1 -->" }],
    permission: async () => "write",
    openIssues: async () => [],
    allFindings: async () => [],
    allPulls: async () => [],
    findingRefs: async () => [],
    currentSDK: async () => "v9.0.0-alpha.1",
    ...api,
  },
  fixContext,
});

function preflightFixture(body, { labels = issue.labels, state = "open", comments = [] } = {}) {
  const live = { ...issue, labels: [...labels], state };
  const trigger = { ...comment, body };
  const thread = [...comments];
  const changes = [];
  const context = { ...approval, payload: { ...approval.payload, comment: trigger } };
  const api = {
    issue: async () => live,
    comment: async () => trigger,
    permission: async () => "write",
    allPulls: async () => [],
    pull: async () => null,
    issueComments: async () => thread,
    postIssueComment: async (_, text) => {
      const posted = { id: 100 + thread.length, user: { id: 10 }, body: text };
      thread.push(posted);
      return posted;
    },
    addIssueLabel: async (_, label) => { changes.push(`add:${label}`); live.labels.push(label); },
    removeIssueLabel: async (_, label) => {
      changes.push(`remove:${label}`);
      live.labels = live.labels.filter(value => value !== label);
    },
  };
  const act = () => commandPreflight({ context, api, publisherID, today: "2026-12-03" });
  return { live, trigger, thread, changes, context, api, act };
}

test("preflight handles valid snooze and unsnooze directly, once per command", async () => {
  const f = preflightFixture("/maintainer-agent snooze 2026-12-20");
  assert.deepEqual(await f.act(), { ready: false });
  assert.deepEqual(f.changes, [`add:${snoozeLabel}`, `remove:${waitingLabel}`]);
  assert.match(f.thread[0].body, /^Snoozed until 2026-12-20/);
  assert.match(f.thread[0].body, /Command handled: https:\/\/github.com\/example\/cli\/issues\/42#issuecomment-12/);
  await f.act();
  assert.equal(f.thread.length, 1);
  assert.equal(f.changes.length, 2);
  f.trigger.id++;
  f.trigger.body = "/maintainer-agent unsnooze";
  await f.act();
  assert.deepEqual(f.changes.slice(2), [`add:${waitingLabel}`, `remove:${snoozeLabel}`]);
  await f.act();
  assert.equal(f.thread.length, 2);
  assert.equal(f.changes.length, 4);
});

test("related issue runs reconcile closed and reopened agent PR labels", async () => {
  const f = preflightFixture("/maintainer-agent check this finding", {
    labels: ["maintainer-agent", "agent:finding", "agent:approved", "agent:awaiting-maintainer", snoozeLabel],
  });
  const pr = {
    number: 501, user: { id: 10 }, title: "[maintainer-agent] Example implementation",
    labels: ["maintainer-agent"],
    head: { ref: "agent/42-example-approval-12", repo: { full_name: "example/cli" } },
    state: "closed", merged_at: null,
  };
  f.api.allPulls = async () => [pr];
  f.api.pull = async () => pr;
  assert.deepEqual(await f.act(), { ready: true });
  assert.deepEqual(f.changes, ["add:agent:blocked", "remove:agent:approved", "remove:agent:awaiting-maintainer",
    `remove:${snoozeLabel}`]);
  assert.ok(f.live.labels.includes("agent:blocked"));
  assert.deepEqual(f.thread, []);

  pr.state = "open";
  f.trigger.id++;
  assert.deepEqual(await f.act(), { ready: true });
  assert.deepEqual(f.changes.slice(4), ["add:agent:approved", "remove:agent:blocked"]);
  assert.ok(f.live.labels.includes("agent:approved"));
  assert.ok(!f.live.labels.includes("agent:blocked"));
  await f.act();
  assert.equal(f.changes.length, 6);
});

test("issue runs do not reconcile for commenters without write permission", async () => {
  const f = preflightFixture("/maintainer-agent check this finding", {
    labels: ["maintainer-agent", "agent:finding", "agent:approved"],
  });
  f.api.permission = async () => "read";
  f.api.allPulls = async () => { throw new Error("must not inspect PR state"); };
  assert.deepEqual(await f.act(), { ready: true });
  assert.deepEqual(f.changes, []);
  assert.deepEqual(f.thread, []);
});

test("PR fix runs reconcile related finding state and stop for closed PRs", async () => {
  const f = preflightFixture("/maintainer-agent fix", {
    labels: ["maintainer-agent", "agent:finding", "agent:approved"],
  });
  const pr = {
    number: 501, user: { id: 10 }, title: "[maintainer-agent] Example implementation",
    labels: ["maintainer-agent"],
    head: { ref: "agent/42-example-approval-12", repo: { full_name: "example/cli" } },
    state: "closed", merged_at: null,
  };
  const context = {
    ...f.context,
    payload: {
      ...f.context.payload,
      issue: { number: pr.number, pull_request: {} },
      comment: f.trigger,
      repository: { id: 123 },
    },
  };
  f.api.pull = async () => pr;
  f.api.allPulls = async () => [pr];
  const result = await reconcileFromPullRequestRun({ context, api: f.api, publisherID });
  assert.equal(result.runFix, false);
  assert.match(result.skipReason, /PR is closed/);
  assert.deepEqual(f.changes, ["add:agent:blocked", "remove:agent:approved"]);
  assert.ok(f.live.labels.includes("agent:blocked"));

  pr.state = "open";
  f.trigger.id++;
  const reopened = await reconcileFromPullRequestRun({ context, api: f.api, publisherID });
  assert.equal(reopened.runFix, true);
  assert.deepEqual(f.changes.slice(2), ["add:agent:approved", "remove:agent:blocked"]);
  assert.ok(f.live.labels.includes("agent:approved"));

  pr.state = "closed";
  pr.merged_at = "2026-12-21T12:00:00Z";
  f.trigger.id++;
  const merged = await reconcileFromPullRequestRun({ context, api: f.api, publisherID });
  assert.equal(merged.runFix, false);
  assert.match(merged.skipReason, /PR is merged/);
  assert.equal(f.changes.length, 4);
});

test("preflight uses the same trailing-whitespace normalization as publication validation", async () => {
  const f = preflightFixture("/maintainer-agent snooze 2026-12-20 \r\n");
  assert.deepEqual(await f.act(), { ready: false });
  assert.match(f.thread[0].body, /^Snoozed until 2026-12-20/);
  f.trigger.id++;
  f.trigger.body = "/maintainer-agent unsnooze \n";
  assert.deepEqual(await f.act(), { ready: false });
  assert.ok(f.thread[1].body.startsWith(unsnoozedConfirmation));
  assert.equal(f.live.labels.includes(snoozeLabel), false);
});

test("preflight explains invalid commands successfully without changing state", async () => {
  const cases = [
    ["/maintainer-agent snooze 2026-12-03", /future UTC date/],
    ["/maintainer-agent snooze 2026-12-32", /future UTC date/],
    ["/maintainer-agent snooze", /YYYY-MM-DD/],
    ["/maintainer-agent snooze\t2026-12-20", /YYYY-MM-DD/],
    ["/maintainer-agent unsnooze extra", /no extra arguments/],
    ["/maintainer-agent unsnooze", /not snoozed/],
  ];
  for (const [body, expected] of cases) {
    const f = preflightFixture(body);
    assert.deepEqual(await f.act(), { ready: false }, body);
    await f.act();
    assert.equal(f.thread.length, 1, body);
    assert.match(f.thread[0].body, expected);
    assert.match(f.thread[0].body, /No labels or snooze dates were changed/);
    assert.deepEqual(f.changes, []);
  }
  const f = preflightFixture("/maintainer-agent snooze 2026-12-30", {
    labels: ["maintainer-agent", "agent:finding", snoozeLabel],
    comments: [{ id: 90, user: { id: 10 }, body: snoozedConfirmation("2026-12-20") }],
  });
  await f.act();
  assert.match(f.thread.at(-1).body, /already snoozed until 2026-12-20/);
  assert.deepEqual(f.changes, []);
});

test("preflight repairs interrupted transitions and never replays over a newer transition", async () => {
  for (const command of ["/maintainer-agent snooze 2026-12-20", "/maintainer-agent unsnooze"]) {
    const resume = command.endsWith("unsnooze");
    const f = preflightFixture(command, resume ? {
      labels: ["maintainer-agent", "agent:finding", snoozeLabel],
      comments: [{ id: 90, user: { id: 10 }, body: snoozedConfirmation("2026-12-20") }],
    } : {});
    const remove = f.api.removeIssueLabel;
    f.api.removeIssueLabel = async () => { throw new Error("GitHub unavailable"); };
    await assert.rejects(f.act(), /GitHub unavailable/);
    assert.ok(f.live.labels.includes(waitingLabel) && f.live.labels.includes(snoozeLabel));
    const count = f.thread.length;
    f.api.removeIssueLabel = remove;
    await f.act();
    assert.equal(f.thread.length, count);
    assert.equal(f.live.labels.includes(snoozeLabel), !resume);
    assert.equal(f.live.labels.includes(waitingLabel), resume);
  }
  const f = preflightFixture("/maintainer-agent snooze 2026-12-20");
  await f.act();
  f.thread.push({ id: 200, user: { id: 10 }, body: unsnoozedConfirmation });
  f.live.labels = [...issue.labels];
  await f.act();
  assert.equal(f.changes.length, 2);
  assert.equal(f.thread.length, 2);
});

test("preflight rejects unsafe events, permission/API errors and inconsistent snooze state before writing", async () => {
  const cases = [
    [f => { f.api.permission = async () => "read"; }, /lacks write access/],
    [f => { f.api.comment = async () => ({ ...f.trigger, body: "edited" }); }, /changed/],
    [f => { f.trigger.user = { ...contributor, type: "Bot" }; }, /human other than the publisher/],
    [f => { f.api.permission = async () => { throw new Error("GitHub unavailable"); }; }, /GitHub unavailable/],
    [f => { f.live.labels.push(snoozeLabel); }, /inconsistent/],
    [f => { f.live.user = { id: 999 }; }, /agent-owned/],
  ];
  for (const [change, expected] of cases) {
    const f = preflightFixture("/maintainer-agent snooze 2026-12-20");
    change(f);
    await assert.rejects(f.act(), expected);
    assert.deepEqual(f.changes, []);
    assert.deepEqual(f.thread, []);
  }
});

test("discussion preflight skips missing questions, ineligible findings and answered questions", async () => {
  for (const [command, options, expected] of [
    ["/maintainer-agent discuss", {}, /Add a question/],
    ["/maintainer-agent discuss Why?", { state: "closed" }, /open finding/],
    ["/maintainer-agent discuss Why?", { labels: ["maintainer-agent", "agent:finding", "agent:approved"] }, /open finding/],
  ]) {
    const f = preflightFixture(command, options);
    assert.deepEqual(await f.act(), { ready: false });
    await f.act();
    assert.equal(f.thread.length, 1);
    assert.match(f.thread[0].body, expected);
    assert.deepEqual(f.changes, []);
  }
  const f = preflightFixture("/maintainer-agent discuss Why?");
  assert.deepEqual(await f.act(), { ready: true });
  assert.deepEqual(f.thread, []);
  const { discussionReplyHeader } = require("./approval-design.cjs");
  f.thread.push({ id: 99, user: { id: 10 }, body: discussionReplyHeader(12, repo, 42) + replyBody });
  assert.deepEqual(await f.act(), { ready: false });
  assert.equal(f.thread.length, 1);
});

test("preflight notices remain handled after eligibility changes and do not trust forged receipts", async () => {
  const f = preflightFixture("/maintainer-agent discuss Why?", { state: "closed" });
  assert.deepEqual(await f.act(), { ready: false });
  f.live.state = "open";
  assert.deepEqual(await f.act(), { ready: false });
  assert.equal(f.thread.length, 1);
  f.thread[0].user.id = 99;
  assert.deepEqual(await f.act(), { ready: true });
  await assert.rejects(validateBatch({
    items: [{ type: "add_comment", body: f.thread[0].body + "\n\n## Open questions\n\nNone." }],
    context: f.context, api: f.api, publisherID, discussionOnly: true,
  }), /publisher-owned command receipts/);
});

test("a retry can recover a confirmation recorded before either label change", async () => {
  const f = preflightFixture("/maintainer-agent snooze 2026-12-20");
  const add = f.api.addIssueLabel;
  f.api.addIssueLabel = async () => { throw new Error("Label API unavailable"); };
  await assert.rejects(f.act(), /Label API unavailable/);
  assert.equal(f.thread.length, 1);
  assert.deepEqual(f.changes, []);
  f.api.addIssueLabel = add;
  await f.act();
  assert.equal(f.thread.length, 1);
  assert.deepEqual(f.changes, [`add:${snoozeLabel}`, `remove:${waitingLabel}`]);
});

test("an older command with no receipt cannot override a newer completed command", async () => {
  const f = preflightFixture("/maintainer-agent snooze 2026-12-20", { comments: [
    { id: 100, user: { id: 10 }, body: unsnoozedConfirmation +
      "\n\nCommand handled: https://github.com/example/cli/issues/42#issuecomment-20" },
  ] });
  assert.deepEqual(await f.act(), { ready: false });
  assert.match(f.thread[1].body, /newer snooze or resume command/);
  assert.deepEqual(f.changes, []);
  await f.act();
  assert.equal(f.thread.length, 2);
});

test("discussion still checks current state at publication after successful preflight", async () => {
  const f = preflightFixture("/maintainer-agent discuss Why?");
  assert.deepEqual(await f.act(), { ready: true });
  f.live.state = "closed";
  await assert.rejects(validateBatch({
    items: [{ type: "add_comment", body: replyBody }], context: f.context, api: f.api,
    publisherID, discussionOnly: true,
  }), /open agent finding/);
});

test("publisher groups all maintainer actions in one section on every new finding", () => {
  const items = [finding("new"), activity];
  assert.equal(appendFindingActions(items, repo), true);
  assert.equal(appendFindingActions([activity], repo), false);
  assert.equal(items[1].body, activity.body);
  assert.equal((items[0].body.match(/^## Maintainer actions$/gm) ?? []).length, 1);
  assert.doesNotMatch(items[0].body, /^## (?:Maintainer action|Snooze or resume)$/m);
  assert.match(findingActions, /```text\n\/maintainer-agent discuss <question>\n```/);
  assert.match(findingActions, /```text\n\/maintainer-agent approve\n```/);
  assert.match(findingActions, /```text\n\/maintainer-agent snooze YYYY-MM-DD\n```/);
  assert.match(findingActions, /future UTC date/);
  assert.match(findingActions, /manual-only pilot, snoozes do not reactivate automatically/);
  assert.match(findingActions, /```text\n\/maintainer-agent unsnooze\n```/);
  assert.match(findingActions, /approval is blocked/);
  assert.match(items[0].body, /\[Command reference\]\(https:\/\/github.com\/example\/cli\/blob\/HEAD\/agent\/maintainer\/README.md#commands\)/);
  for (const heading of ["Maintainer action", "Maintainer actions", "Snooze or resume"]) {
    assert.throws(() => appendFindingActions([{ ...finding("duplicate"),
      body: `## ${heading}\n\nUntrusted controls.` }], repo), /publisher-owned maintainer actions/);
  }
});

test("snooze and unsnooze commands require exact live state changes", async () => {
  const commandContext = body => ({
    ...approval, payload: { ...approval.payload, comment: { ...comment, body } },
  });
  const snoozeDate = "2026-12-20";
  const snoozeBody = `Snoozed until ${snoozeDate} (UTC). This issue remains open and won't be offered for approval until then.\n\n${snoozedMarker(snoozeDate)}`;
  const snoozeItems = [
    { type: "add_labels", item_number: 42, labels: [snoozeLabel] },
    { type: "remove_labels", item_number: 42, labels: [waitingLabel] },
    { type: "add_comment", item_number: 42, body: snoozeBody },
  ];
  const snoozeAPI = body => ({
    issue: async () => issue,
    comment: async () => ({ ...comment, body }),
    issueComments: async () => [],
  });
  const command = commandContext(`/maintainer-agent snooze ${snoozeDate}`);
  const publisherCompletedItems = snoozeItems.slice(0, 2);
  assert.equal(appendSnoozeConfirmation(publisherCompletedItems, command), true);
  assert.match(publisherCompletedItems[2].output_id, /^so_[A-Za-z0-9_-]{12}$/);
  assert.deepEqual({ ...publisherCompletedItems[2], output_id: undefined }, { ...snoozeItems[2], output_id: undefined });
  await validate(publisherCompletedItems, {
    context: command,
    api: snoozeAPI(`/maintainer-agent snooze ${snoozeDate}`),
  });
  await validate(snoozeItems, {
    context: commandContext(`/maintainer-agent snooze ${snoozeDate}`),
    api: snoozeAPI(`/maintainer-agent snooze ${snoozeDate}`),
  });
  assert.match((await validate(snoozeItems, {
    context: commandContext("/maintainer-agent snooze 2026-12-01"),
    api: snoozeAPI("/maintainer-agent snooze 2026-12-01"),
  })).snoozeNotice.body, /future UTC date/);
  await assert.rejects(validate(snoozeItems.slice(0, 2), {
    context: commandContext(`/maintainer-agent snooze ${snoozeDate}`),
    api: snoozeAPI(`/maintainer-agent snooze ${snoozeDate}`),
  }), /exactly two label changes and one confirmation comment/);
  assert.match((await validate(snoozeItems, {
    context: commandContext("/maintainer-agent snooze next-week"),
    api: snoozeAPI("/maintainer-agent snooze next-week"),
  })).snoozeNotice.body, /future UTC date/);

  const snoozedIssue = {
    ...issue, labels: issue.labels.filter(label => label !== waitingLabel).concat(snoozeLabel),
  };
  const unsnoozeItems = [
    { type: "remove_labels", item_number: 42, labels: [snoozeLabel] },
    { type: "add_labels", item_number: 42, labels: [waitingLabel] },
    { type: "add_comment", item_number: 42,
      body: `Snooze removed; this finding is active again and can be approved.\n\n${unsnoozedMarker}` },
  ];
  const unsnoozeCommand = commandContext("/maintainer-agent unsnooze");
  const publisherCompletedUnsnooze = unsnoozeItems.slice(0, 2);
  assert.equal(appendSnoozeConfirmation(publisherCompletedUnsnooze, unsnoozeCommand), true);
  assert.match(publisherCompletedUnsnooze[2].output_id, /^so_[A-Za-z0-9_-]{12}$/);
  assert.deepEqual({ ...publisherCompletedUnsnooze[2], output_id: undefined }, { ...unsnoozeItems[2], output_id: undefined });
  await validate(publisherCompletedUnsnooze, {
    context: unsnoozeCommand,
    api: {
      issue: async () => snoozedIssue,
      comment: async () => ({ ...comment, body: "/maintainer-agent unsnooze" }),
      issueComments: async () => [{ id: 20, user: { id: 10 }, body: `<!-- maintainer-agent-snooze:${snoozeDate} -->` }],
    },
  });
  assert.match((await validate(unsnoozeItems, {
    context: commandContext("/maintainer-agent unsnooze"),
    api: {
      issue: async () => issue,
      comment: async () => ({ ...comment, body: "/maintainer-agent unsnooze" }),
      issueComments: async () => [],
    },
  })).snoozeNotice.body, /not snoozed/);
});

test("snooze transitions pass publisher validation and publication bookkeeping", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-snooze-publisher-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const artifact = path.join(dir, "agent_output.json");
  const memory = path.join(dir, "notes.json");
  const date = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  const listComments = () => { throw new Error("expected paginated listing"); };
  const env = {
    AGENT_OUTPUT: artifact, OUTPUT_TYPES: "remove_labels,add_labels", PUBLISHER_ID: publisherID,
    DETECTION_CONCLUSION: "success", DETECTION_SUCCESS: "true", DETECTION_RAN: "true",
  };
  for (const resume of [false, true]) {
    const body = resume ? "/maintainer-agent unsnooze" : `/maintainer-agent snooze ${date}`;
    const eventComment = { ...comment, body };
    const liveIssue = resume
      ? { ...issue, labels: issue.labels.filter(label => label !== waitingLabel).concat(snoozeLabel) }
      : issue;
    const github = {
      rest: {
        issues: { get: async () => ({ data: liveIssue }), getComment: async () => ({ data: eventComment }), listComments },
        repos: { getCollaboratorPermissionLevel: async () => ({ data: { permission: "write" } }) },
      },
      paginate: async method => {
        assert.equal(method, listComments);
        return resume ? [{ id: 20, user: { id: 10 }, body: `${snoozedConfirmation(date)}\n\n> Generated by maintainer-agent` }] : [];
      },
    };
    const items = [
      { type: "remove_labels", item_number: 42, labels: [resume ? snoozeLabel : waitingLabel], output_id: "so_tN6JhxtJRH-E" },
      { type: "add_labels", item_number: 42, labels: [resume ? waitingLabel : snoozeLabel], output_id: "so_X5hX4u66S_C-" },
    ];
    fs.writeFileSync(artifact, JSON.stringify({ items, errors: [] }));
    fs.writeFileSync(memory, JSON.stringify({ publication: [] }));
    await run({ github, context: { ...approval, payload: { ...approval.payload, comment: eventComment } }, env });
    const published = JSON.parse(fs.readFileSync(artifact, "utf8")).items;
    assert.equal(published.length, 3);
    assert.equal(published[2].type, "add_comment");
    assert.match(published[2].output_id, /^so_[A-Za-z0-9_-]{12}$/);
    assert.ok(published[2].body.includes(resume ? unsnoozedMarker : snoozedMarker(date)));
    recordPublication({ file: memory, items: published });
    const ids = JSON.parse(fs.readFileSync(memory, "utf8")).publication;
    assert.deepEqual(ids, published.map(item => item.output_id));
    assert.equal(new Set(ids).size, 3);
  }
});

test("snooze input and state mistakes publish only a tracked explanation", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "snooze-input-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const artifact = path.join(dir, "agent_output.json");
  const memory = path.join(dir, "notes.json");
  const today = new Date().toISOString().slice(0, 10);
  const future = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
  const cases = [
    [`/maintainer-agent snooze ${future}`, true, /already snoozed until 2026-12-04/],
    [`/maintainer-agent snooze ${today}`, false, /valid future UTC date/],
    ["/maintainer-agent snooze 2026-12-32", false, /valid future UTC date/],
    ["/maintainer-agent snooze", false, /snooze YYYY-MM-DD/],
    ["/maintainer-agent unsnooze extra", true, /no extra arguments/],
    ["/maintainer-agent unsnooze", false, /not snoozed/],
  ];
  for (const [body, snoozed, expected] of cases) {
    const eventComment = { ...comment, body };
    const liveIssue = snoozed
      ? { ...issue, labels: issue.labels.filter(label => label !== waitingLabel).concat(snoozeLabel) }
      : issue;
    const github = {
      rest: {
        issues: { get: async () => ({ data: liveIssue }), getComment: async () => ({ data: eventComment }), listComments: "comments" },
        repos: { getCollaboratorPermissionLevel: async () => ({ data: { permission: "write" } }) },
      },
      paginate: async () => snoozed
        ? [{ id: 20, user: { id: 10 }, body: snoozedConfirmation("2026-12-04") }] : [],
    };
    // A model's no-op, incorrect reply, or label request must not determine the result.
    for (const items of [[], [{ type: "add_comment", body: "Wrong instructions" }],
      [{ type: "add_labels", item_number: 42, labels: [snoozeLabel] }]]) {
      fs.writeFileSync(artifact, JSON.stringify({ items, errors: [] }));
      await run({ github, context: { ...approval, payload: { ...approval.payload, comment: eventComment } }, env: {
        AGENT_OUTPUT: artifact, OUTPUT_TYPES: "add_comment", PUBLISHER_ID: publisherID,
        DETECTION_CONCLUSION: "success", DETECTION_SUCCESS: "true", DETECTION_RAN: "true",
      } });
      const published = JSON.parse(fs.readFileSync(artifact)).items;
      assert.equal(published.length, 1);
      assert.equal(published[0].type, "add_comment");
      assert.equal(published[0].item_number, 42);
      assert.match(published[0].body, expected);
      assert.match(published[0].body, /No labels or snooze dates were changed/);
      fs.writeFileSync(memory, JSON.stringify({ publication: [] }));
      recordPublication({ file: memory, items: published });
      assert.deepEqual(JSON.parse(fs.readFileSync(memory)).publication, [published[0].output_id]);
    }
    github.rest.repos.getCollaboratorPermissionLevel = async () => ({ data: { permission: "read" } });
    fs.writeFileSync(artifact, JSON.stringify({ items: [] }));
    await assert.rejects(run({ github, context: { ...approval, payload: { ...approval.payload, comment: eventComment } }, env: {
      AGENT_OUTPUT: artifact, PUBLISHER_ID: publisherID,
      DETECTION_CONCLUSION: "success", DETECTION_SUCCESS: "true", DETECTION_RAN: "true",
    } }), /lacks write access/);
  }
});

test("snoozed findings can be discussed, but not approved", async () => {
  const snoozedIssue = {
    ...issue, labels: issue.labels.filter(label => label !== waitingLabel).concat(snoozeLabel),
  };
  const question = { ...comment, body: "/maintainer-agent discuss Can we defer the CLI interface?" };
  await validate([{ type: "add_comment", item_number: 42, body: replyBody }], {
    context: { ...approval, payload: { ...approval.payload, comment: question } },
    api: { issue: async () => snoozedIssue, comment: async () => question, issueComments: async () => [] },
    discussionOnly: true,
  });
  await assert.rejects(validate([{
    type: "add_comment", item_number: 42,
    body: `${replyBody}\n\n<!-- maintainer-agent-snooze:2026-12-20 -->`,
  }], {
    context: { ...approval, payload: { ...approval.payload, comment: question } },
    api: { issue: async () => snoozedIssue, comment: async () => question, issueComments: async () => [] },
    discussionOnly: true,
  }), /publisher-owned snooze state markers/);
  for (const body of [snoozedConfirmation("2026-12-20"), unsnoozedConfirmation]) {
    await assert.rejects(validate([{ type: "add_comment", item_number: 42, body }], {
      context: { ...approval, payload: { ...approval.payload, comment: question } },
      api: { issue: async () => snoozedIssue, comment: async () => question, issueComments: async () => [] },
      discussionOnly: true,
    }), /publisher-owned snooze state markers/);
  }
  await assert.rejects(validate([createPR], {
    context: approval,
    api: {
      issue: async () => snoozedIssue,
      comment: async () => comment,
      issueComments: async () => [],
    },
  }), /unsnooze it first/);
});

test("approval on a snoozed issue gets a clear unsnooze instruction without claiming approval", async () => {
  const snoozedIssue = {
    ...issue, labels: issue.labels.filter(label => label !== waitingLabel).concat(snoozeLabel),
  };
  const comments = [];
  await assert.rejects(approvalLifecycle({
    context: approval, publisherID, approvalRun: "123:1",
    api: {
      issue: async () => snoozedIssue,
      issueComments: async () => comments,
      comment: async () => comment,
      permission: async () => "write",
      postIssueComment: async (_, body) => {
        comments.push({ user: { id: 10 }, body });
        return comments.at(-1);
      },
    },
  }), /finding is snoozed/);
  assert.match(comments[0].body, /\/maintainer-agent unsnooze.*new `\/maintainer-agent approve`/);
  assert.equal(comments.some(entry => entry.body.includes("maintainer-agent-approval-attempt")), false);
});

test("three findings and one separate activity issue are allowed; four findings are not", async () => {
  const findings = [finding("a"), finding("b"), finding("c")];
  await validate([...findings, activity]);
  await assert.rejects(validate([...findings, finding("d")]), /three new findings/);
  await assert.rejects(validate([activity, activity]), /one monthly activity/);
  await assert.rejects(validate([activity], {
    api: { openIssues: async () => [{ ...issue, title: `[maintainer-agent] ${activity.title}`, labels: ["maintainer-agent", "agent:activity"] }] },
  }), /already exists/);
});

test("runtime output IDs are accepted without allowing additional write fields", async () => {
  const metadata = { output_id: "so_IfiQI4sgSTGS" };
  await validate([{ ...finding("a"), ...metadata }, {
    ...activity, output_id: "so_LGGv0dDYSlqF",
  }]);
  await validate([{ ...createPR, ...metadata }], { context: approval });
  const question = { ...comment, body: "/maintainer-agent discuss What should we implement?" };
  await validate([{ type: "add_comment", body: replyBody, ...metadata }], {
    context: { ...approval, payload: { ...approval.payload, comment: question } },
    api: { comment: async () => question }, discussionOnly: true,
  });
  const fix = { ...comment, body: "/maintainer-agent fix" };
  const fixedBody = addMaintainerOptions(prBody());
  const sha = "a".repeat(40);
  const pr = { ...agentPR(42), body: fixedBody, head: { ...agentPR(42).head, sha } };
  const fixContext = {
    version: 1, trigger: { commentId: fix.id }, pr: { number: 42, headSha: sha, title: pr.title, body: fixedBody },
    checks: [], threads: [], excluded: { counts: {}, links: [] },
  };
  const fixResult = { type: "add_comment", pr_number: 42, output_id: "so_LGGv0dDYSlqF",
    body: "## Checks\n\nNo failed checks.\n\n## Review threads\n\nNone.\n\n## Completeness\n\nComplete." };
  await validate([{ type: "push_to_pull_request_branch", pull_request_number: 42, ...metadata }, fixResult], {
    context: { ...approval, payload: { ...approval.payload, issue: { ...issue, pull_request: {} }, comment: fix } },
    api: {
      comment: async () => fix,
      pull: async () => pr,
      issue: async () => ({ ...pr, pull_request: { url: "https://api.github.test/pulls/42" } }),
    },
    fixContext,
  });
  for (const type of ["create_issue", "create_pull_request", "update_pull_request",
    "reply_to_pull_request_review_comment", "update_issue", "close_issue",
    "add_comment", "add_labels", "remove_labels"]) {
    await assert.rejects(validate([{ type, ...metadata, repo: "other/repo" }]),
      new RegExp(`unsupported field on ${type}: repo`));
    await assert.rejects(validate([{ type, ...metadata, unexpected: true }]),
      new RegExp(`unsupported field on ${type}: unexpected`));
    for (const output_id of [null, 42, "", "so_short", "so_IfiQI4sgSTGS\n"]) {
      await assert.rejects(validate([{ type, output_id }]), new RegExp(`invalid output_id on ${type}`));
    }
  }
});

test("issue, PR and comment creation accept valid temporary IDs without changing write permissions", async () => {
  const question = { ...comment, body: "/maintainer-agent discuss What should we implement?" };
  const discussion = {
    context: { ...approval, payload: { ...approval.payload, comment: question } },
    api: { comment: async () => question }, discussionOnly: true,
  };
  const reply = { type: "add_comment", body: replyBody, output_id: "so_eLpYD1RkScux" };
  for (const temporary_id of ["aw_nj17LiAY", "#aw_pr_fix", "aw_abc", "#aw_A1234567890_"]) {
    await validate([{ ...finding("a"), temporary_id }]);
    await validate([{ ...createPR, temporary_id }], { context: approval });
    await validate([{ ...reply, temporary_id }], discussion);
  }
  for (const type of ["create_issue", "create_pull_request", "add_comment"]) {
    for (const temporary_id of [null, 42, "", "aw_ab", "aw_1234567890123", "aw_bad-id", "aw_abc\n"]) {
      await assert.rejects(validate([{ type, temporary_id }]), new RegExp(`invalid temporary_id on ${type}`));
    }
  }
  await assert.rejects(validate([{ ...reply, temporary_id: "aw_nj17LiAY", item_number: 43 }], discussion),
    /triggering finding/);
  await assert.rejects(validate([{ ...reply, temporary_id: "aw_nj17LiAY" }], {
    ...discussion, api: { ...discussion.api, permission: async () => "read" },
  }), /lacks write/);
});

test("only discovery runs can create findings, including in mixed output batches", async () => {
  const dispatch = command => ({ eventName: "workflow_dispatch", repo, payload: { inputs: { command } } });
  const issueCommand = (body, pullRequest = false) => ({
    ...approval, payload: {
      ...approval.payload, issue: pullRequest ? { ...issue, pull_request: {} } : issue,
      comment: { ...comment, body },
    },
  });
  const find = finding("discovery");
  await validate([find]);
  await validate([find], { context: dispatch("") });
  await validate([find], { context: dispatch("look for P1 work on storage") });
  const body = "/maintainer-agent look for P1 work on storage";
  await validate([find], { context: issueCommand(body), api: { comment: async () => ({ ...comment, body }) } });
  await assert.rejects(validate([find], {
    context: issueCommand(body), api: { permission: async () => "read", comment: async () => ({ ...comment, body }) },
  }), /lacks write/);
  for (const command of ["approve", "fix", "discuss a question", "/maintainer-agent approve", "FIX anything"]) {
    await assert.rejects(validate([find], { context: dispatch(command) }), /require a discovery run/);
  }
  await assert.rejects(validate([createPR, find], { context: approval }), /require a discovery run/);
  const fix = issueCommand("/maintainer-agent fix", true);
  await assert.rejects(validate([find], { context: fix }), /require a discovery run/);
  const push = { type: "push_to_pull_request_branch", pull_request_number: 42 };
  const fixComment = { ...comment, body: "/maintainer-agent fix" };
  const fixBody = addMaintainerOptions(prBody());
  const sha = "b".repeat(40);
  const livePR = { ...agentPR(42), body: fixBody, head: { ...agentPR(42).head, sha } };
  const fixContext = {
    version: 1, trigger: { commentId: fixComment.id }, pr: { number: 42, headSha: sha, title: livePR.title, body: fixBody },
    checks: [], threads: [], excluded: { counts: {}, links: [] },
  };
  const resultComment = {
    type: "add_comment", pr_number: 42,
    body: "## Checks\n\nNo failed checks.\n\n## Review threads\n\nNone.\n\n## Completeness\n\nComplete.",
  };
  const fixAPI = {
    comment: async () => fixComment,
    pull: async () => livePR,
    issue: async () => ({ ...livePR, pull_request: { url: "https://api.github.test/pulls/42" } }),
  };
  await validate([push, resultComment], { context: fix, api: fixAPI, fixContext });
  await assert.rejects(validate([push, resultComment, find], { context: fix, api: fixAPI, fixContext }),
    /require a discovery run/);
  await assert.rejects(validate([find], { context: issueCommand("/maintainer-agent approve extra") }), /require a discovery run/);
  await assert.rejects(validate([find], { context: { eventName: "push", payload: {}, repo } }), /require a discovery run/);
});

test("new previews and promotion are disabled; legacy previews remain blocked and do not consume actionable slots", async () => {
  const label = "agent:waiting-sdk-tag";
  const commit = "a".repeat(40);
  const body = `Finding key: p1:new-operation:preview\nSDK preview branch: v9\nSDK preview commit: ${commit}\nUnreleased SDK dependency - do not merge or release until a v9 tag includes this change.`;
  const preview = { ...finding("preview"), body, labels: [...finding("preview").labels, label] };
  const waiting = { ...issue, body, labels: [...issue.labels, label] };
  await assert.rejects(validate([preview]), /new SDK preview findings are disabled/);
  await assert.rejects(validate([preview, finding("tagged")]), /new SDK preview findings are disabled/);
  await assert.rejects(validate([{ ...preview, body: "Finding key: p1:new-operation:preview" }]), /new SDK preview findings are disabled/);
  await assert.rejects(validate([{ ...preview, labels: finding("preview").labels }]), /new SDK preview findings are disabled/);
  await assert.rejects(validate([createPR], { context: approval, api: { issue: async () => waiting } }), /waiting for a published SDK tag/);
  const promote = { type: "remove_labels", item_number: 42, labels: [label] };
  const notice = { type: "add_comment", item_number: 42, body: "Verified.\n\nSDK verified tag: v9.0.0-alpha.1" };
  const api = { issue: async () => waiting, openIssues: async () => [waiting] };
  await assert.rejects(validate([notice], { api }), /leave legacy SDK preview records untouched/);
  await validate([{ type: "add_comment", body: "This legacy preview is blocked from approval.\n\n## Open questions\n\nNone." }], {
    context: approval, api,
  });
  await assert.rejects(validate([promote], { api }), /automatic promotion is disabled/);
  await assert.rejects(validate([promote, notice], { api: { ...api,
    tagContains: async () => { throw new Error("must not query upstream for legacy promotion"); },
  } }), /automatic promotion is disabled/);
  const full = Array.from({ length: 10 }, (_, n) => ({ ...issue, number: n + 100 }));
  await assert.rejects(validate([finding("another")], { api: { ...api,
    openIssues: async () => [waiting, ...full],
  } }), /ten actionable waiting findings/);
  await validate([finding("another")], { api: { ...api,
    openIssues: async () => [waiting, ...full.slice(0, 9)],
  } });
  await validate([finding("tagged")], { api: { openIssues: async () => Array(20).fill(waiting) } });
  const promoted = { ...waiting, labels: issue.labels };
  await assert.rejects(validate([createPR], { context: approval, api: {
    issue: async () => promoted, tagContains: async () => false,
  } }), /merge the SDK upgrade/);
  await validate([createPR], { context: approval, api: {
    issue: async () => promoted, tagContains: async () => true,
  } });
  await validate([createPR], { context: approval });
});

test("the shared SDK upgrade is a unique actionable P2 finding", async () => {
  const upgrade = {
    type: "create_issue", title: "P2 sdk-v9: shared SDK upgrade",
    body: "Finding key: p2:sdk-v9:shared-upgrade\nSDK upgrade target: v9.1.0",
    labels: ["agent:finding", "agent:awaiting-maintainer", "agent:sdk-v9-migration", "sdk-v9"],
  };
  await validate([upgrade]);
  await assert.rejects(validate([{ ...upgrade, body: "Finding key: p2:sdk-v9:shared-upgrade" }]), /upgrade finding requires/);
  await assert.rejects(validate([{ ...upgrade, labels: [...upgrade.labels, "agent:waiting-sdk-tag"] }]), /new SDK preview findings are disabled/);
  const existing = { ...issue, state: "open", body: upgrade.body };
  await assert.rejects(validate([upgrade], { api: { allFindings: async () => [existing] } }), /open finding with this key/);
});

test("the preview gate resolves go.mod and go.sum from the same default-branch commit", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-sdk-api-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "go"), `#!/bin/sh
test "$(cat go.mod)" = 'module example' || exit 1
test "$(cat go.sum)" = 'sum' || exit 1
printf '{"Path":"github.com/UpCloudLtd/upcloud-go-api/v9","Version":"v9.1.0"}'
`, { mode: 0o755 });
  const originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;
  t.after(() => { process.env.PATH = originalPath; });
  const sha = "a".repeat(40);
  const refs = [];
  const github = { rest: { repos: {
    get: async () => ({ data: { default_branch: "main" } }),
    getBranch: async () => ({ data: { commit: { sha } } }),
    getContent: async ({ path: file, ref }) => {
      refs.push(ref);
      return { data: { type: "file", encoding: "base64",
        content: Buffer.from(file === "go.mod" ? "module example" : "sum").toString("base64") } };
    },
  } } };
  assert.equal(await githubAPI(github, repo).currentSDK(), "v9.1.0");
  assert.deepEqual(refs, [sha, sha]);
});

test("open findings block duplicate keys while a recurrence cites the most recent closed finding", async () => {
  const existing = { ...issue, body: finding("a").body, state: "open" };
  await assert.rejects(validate([finding("a")], { api: { allFindings: async () => [existing] } }), /open finding with this key/);
  await assert.rejects(validate([finding("a"), finding("a")]), /distinct priority-matched/);
  const closed = { ...existing, state: "closed" };
  const older = { ...closed, number: 41 };
  const api = { allFindings: async () => [closed, older] };
  await assert.rejects(validate([finding("a")], { api }), /reference previous finding #42/);
  await assert.rejects(validate([{ ...finding("a"), body: `${finding("a").body}\nPrevious finding: #41\nRecurrence: confirmed` }], { api }), /previous finding #42/);
  await assert.rejects(validate([{ ...finding("a"), body: `${finding("a").body}\nPrevious finding: #42` }], { api }), /current evidence/);
  await validate([{ ...finding("a"), body: `${finding("a").body}\nPrevious finding: #42\nRecurrence: SDK flag is missing again.` }], { api });
  await validate([finding("b")], { api });
  await assert.rejects(validate([{ ...finding("a"), body: `${finding("a").body}\nPrevious finding: #42\nRecurrence: confirmed` }],
    { api: { allFindings: async () => [closed, { ...existing, number: 43 }] } }), /open finding/);
  await assert.rejects(validate([finding("a")], { api: { allFindings: async () => { throw new Error("API failed"); } } }), /API failed/);
});

test("waiting capacity uses current state and does not count the activity issue", async () => {
  let waiting = 8;
  const api = { openIssues: async labels => labels === "agent:activity" ? [] : Array(waiting).fill(issue) };
  await validate([finding("a"), finding("b"), activity], { api });
  waiting = 9;
  await assert.rejects(validate([finding("a"), finding("b"), activity], { api }), /ten actionable waiting findings/);
  waiting = 10;
  await validate([activity], { api });
  await assert.rejects(validate([finding("a")], { api }), /ten actionable waiting findings/);
  await assert.rejects(validate([finding("a")], {
    api: { openIssues: async () => { throw new Error("API unavailable"); } },
  }), /API unavailable/);
});

test("only a live, exact approval by a maintainer on the right open, waiting finding can create a PR", async () => {
  await validate([createPR], { context: approval });
  await assert.rejects(validate([createPR]), /require .*approve/);
  for (const body of ["/maintainer-agent implement this", "/maintainer-agent approve anything"]) {
    await assert.rejects(validate([createPR], {
      context: { ...approval, payload: { ...approval.payload, comment: { ...comment, body } } },
    }), /require .*approve/);
  }
  await assert.rejects(validate([createPR], { context: approval, api: { permission: async () => "read" } }), /lacks write/);
  await assert.rejects(validate([createPR], {
    context: approval, api: { comment: async () => ({ ...comment, body: "edited" }) },
  }), /comment changed/);
  await assert.rejects(validate([createPR], {
    context: approval, api: { issue: async () => ({ ...issue, state: "closed" }) },
  }), /eligible for approval/);
  await assert.rejects(validate([{ ...createPR, branch: "agent/99-wrong" }], { context: approval }), /branch must belong/);
  await assert.rejects(validate([{ ...createPR, branch: "main" }], { context: approval }), /branch must belong/);
  await assert.rejects(validate([{ ...createPR, base: "non-default" }], { context: approval }), /default branch/);
});

test("four open PRs allow a fifth, five block a sixth; old PRs and existing branches prevent duplicates", async () => {
  const unrelated = Array.from({ length: 110 }, (_, number) => ({ number, state: "open", user: { id: 99 } }));
  const open = Array.from({ length: 5 }, (_, number) => agentPR(number + 50));
  await validate([createPR], { context: approval, api: { allPulls: async () => [...unrelated, ...open.slice(1)] } });
  await assert.rejects(validate([createPR], { context: approval, api: { allPulls: async () => [...unrelated, ...open] } }),
    /five open agent PRs/);
  await assert.rejects(validate([createPR], {
    context: approval, api: { allPulls: async () => [{ ...agentPR(42), state: "closed" }] },
  }), /PR already exists/);
  await validate([createPR], {
    context: approval, api: { findingRefs: async () => [{ ref: "refs/heads/agent/42-old-approval-9" }] },
  });
  await assert.rejects(validate([createPR], {
    context: approval, api: { findingRefs: async () => [{ ref: `refs/heads/${createPR.branch}` }] },
  }), /branch already exists/);
  await assert.rejects(validate([createPR], { context: approval, api: { issueComments: async () => [] } }), /not claimed/);
});

test("approval PR bodies need the specification structure and an explicit completeness verdict", async () => {
  assert.deepEqual(pullRequestBody(prBody()), { incomplete: false, missing: [] });
  assert.deepEqual(pullRequestBody(prBody("Incomplete.\n\n- Add --wait polling.\n- Document the encrypted flag.")),
    { incomplete: true, missing: ["- Add --wait polling.", "- Document the encrypted flag."] });
  const reject = (body, pattern) => assert.throws(() => pullRequestBody(body), pattern);
  reject("Tested.\n\nCloses #42", /exactly one of each section/);
  reject(prBody().replace("## Changes", "## Change"), /exactly one of each section/);
  reject(prBody() + "\n\n## Testing\n\nAgain.", /exactly one of each section/);
  reject(prBody().replace(/^## Completeness\n\nComplete.\n\n/, "") + "\n\n## Completeness\n\nComplete.", /in order/);
  reject(prBody().replace("### Out of scope\n\nNone.", "### Out of scope\n"), /"### Out of scope"/);
  reject(prBody().replace("### API and SDK", "### API"), /"### API and SDK"/);
  reject(prBody().replace("\n## Changes", "\n```\n## Changes"), /exactly one of each section/);
  reject(prBody("Done"), /start with "Complete\." or "Incomplete\."/);
  reject(prBody("Complete.\n\n- But not really."), /cannot list missing items/);
  reject(prBody("Incomplete."), /missing approved item/);
  reject(prBody("Incomplete.\n\nSome prose."), /missing approved item/);
  assert.deepEqual(pullRequestBody(prBody("Complete.\n\nThe SDK version is unchanged.")), { incomplete: false, missing: [] });
  assert.deepEqual(pullRequestBody(prBody("Incomplete.\n\nStill to do:\n\n- Add --wait polling.")),
    { incomplete: true, missing: ["- Add --wait polling."] });
  // A malformed description is still published; the publisher prepends a warning instead of losing the approval.
  await validate([{ ...createPR, body: "Tested.\n\nCloses #42" }], { context: approval });
  const warned = pullRequestPreamble(approval, { incomplete: false, problem: "a test problem" });
  assert.ok(warned.startsWith("> [!WARNING]\n> **Description format problem.**"));
  assert.match(warned, /a test problem/);
  await assert.rejects(validate([{ ...createPR, body: "Tested." }], { context: approval }), /link to the approved finding/);
  await validate([{ ...createPR, body: prBody("Incomplete.\n\n- Add --wait polling.") }], { context: approval });

  const complete = pullRequestPreamble(approval, { incomplete: false });
  assert.equal(complete, "Implements #42 as accepted by [this approval](https://github.com/example/cli/issues/42#issuecomment-12). " +
    "The Specification below summarizes the approved design that the code follows.\n\n");
  const partial = pullRequestPreamble(approval, { incomplete: true });
  assert.ok(partial.startsWith("> [!WARNING]\n> **Partial implementation.**"));
  assert.match(partial, /`\/maintainer-agent fix`/);
  assert.ok(partial.endsWith(complete));
});

test("publisher inserts and enforces the fixed Maintainer options section", () => {
  const body = addMaintainerOptions(prBody());
  assert.match(maintainerOptions, /PR close and reopen events do not start a workflow/);
  assert.match(maintainerOptions, /next agent run related to that finding or PR/);
  assert.doesNotMatch(maintainerOptions, /\/maintainer-agent reconcile/);
  assert.equal(pullRequestBody(body).incomplete, false);
  assert.equal(body.split("## Maintainer options").length, 2);
  assert.ok(body.indexOf("## Maintainer options") > body.indexOf("## Testing"));
  assert.ok(body.indexOf("## Maintainer options") < body.indexOf("Closes #42"));
  assert.throws(() => pullRequestBody(body.replace("Resolve the thread.", "Delete the thread.")),
    /publisher-owned text/);
  assert.throws(() => addMaintainerOptions(`${prBody()}\n\n${maintainerOptions}`),
    /must not provide the publisher-owned/);
});

test("fix outputs are tied to the trusted unresolved review-thread snapshot", async () => {
  const prNumber = 43;
  const rootURL = "https://github.test/owner/repo/pull/43#discussion_r501";
  const maintainerURL = "https://github.test/owner/repo/pull/43#discussion_r502";
  const sha = "b".repeat(40);
  const fixComment = {
    id: 600, user: contributor, body: "/maintainer-agent fix", issue_url: "https://api.github.test/issues/43",
    created_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-01T10:00:00Z",
  };
  const context = {
    eventName: "issue_comment", repo,
    payload: {
      action: "created", issue: {
        ...agentPR(prNumber), url: "https://api.github.test/repos/example/cli/issues/43",
        pull_request: { url: "https://api.github.test/pulls/43" },
      },
      comment: fixComment, repository: { id: 7 },
    },
  };
  fixComment.issue_url = context.payload.issue.url;
  const thread = {
    id: "thread-1", url: rootURL, kind: "maintainer", comments: [
      { id: 501, url: rootURL, author: "copilot-reviewer", body: "Suggestion" },
      { id: 502, url: maintainerURL, author: "maintainer", body: "Agree, do this in this PR." },
    ],
  };
  const body = `Implements #17 as accepted by [this approval](https://github.com/example/cli/issues/17#issuecomment-99).\n\n` +
    addMaintainerOptions(prBody().replace("Closes #42", "Closes #43"));
  const fixContext = {
    version: 1, trigger: { commentId: 600 }, pr: { number: prNumber, headSha: sha, title: "[maintainer-agent] A PR", body },
    checks: [], threads: [thread], excluded: {
      counts: { resolved: 1 },
      links: [{ url: "https://github.test/owner/repo/pull/43#discussion_r503", reason: "resolved" }],
    },
  };
  const resultComment = `## Checks\n\nFixed lint.\n\n## Review threads\n\n- ${rootURL}: **Fixed**\n- resolved: 1; [excluded](https://github.test/owner/repo/pull/43#discussion_r503)\n\n## Completeness\n\nComplete.`;
  const reply = {
    type: "reply_to_pull_request_review_comment", pull_request_number: prNumber, comment_id: 501,
    body: "**Fixed**\n\nImplemented the approved change.",
  };
  const commentWrite = { type: "add_comment", pr_number: prNumber, body: resultComment };
  const pr = { ...agentPR(prNumber), url: fixComment.issue_url, state: "open", body,
    head: { ...agentPR(prNumber).head, sha } };
  const api = {
    issue: async () => ({ ...pr, pull_request: { url: "https://api.github.test/pulls/43" } }),
    pull: async () => pr,
    comment: async () => fixComment,
    permission: async () => "write",
  };
  const validateFix = items => validateBatch({
    items, context, publisherID, api, month, fixContext,
  });

  const clean = async items => {
    const { fix } = await validateFix(items);
    assert.deepEqual(fix.notes, []);
    assert.equal(fix.drop.size, 0);
    return fix;
  };
  const noted = async (items, pattern) => {
    const { fix } = await validateFix(items);
    assert.ok(fix.notes.some(note => pattern.test(note)), `expected a note matching ${pattern}: ${fix.notes.join(" | ")}`);
    return fix;
  };
  const push = { type: "push_to_pull_request_branch", pull_request_number: "43", branch: pr.head.ref, repo: "example/cli", message: "Fix" };

  const normalResult = await clean([reply, commentWrite]);
  assert.match(normalResult.result.body, /After any push, wait for the PR checks to finish\./);
  assert.match(normalResult.result.body, /If checks fail or further work is needed, post a new `\/maintainer-agent fix` comment/);
  await clean([reply, push, { ...commentWrite, body: resultComment.replace("**Fixed**", "Fixed") }]);
  await clean([reply, { type: "add_comment", item_number: prNumber, body: resultComment }]);
  await clean([reply, { type: "add_comment", body: resultComment }]);
  // Run 46857009768: a note after "Complete." is prose, not a missing item.
  await clean([reply, { ...commentWrite, body: resultComment.replace("Complete.", "Complete.\n\nThe SDK version is unchanged.") }]);

  // Unsafe targets and changed state still stop the whole run.
  await assert.rejects(validateFix([reply, { ...push, repo: "other/cli" }, commentWrite]), /push repository must be the current repository/);
  await assert.rejects(validateFix([reply, { ...push, repo: "" }, commentWrite]), /push repository must be the current repository/);
  await assert.rejects(validateFix([reply, { ...commentWrite, pr_number: 44 }]), /only on the triggering PR/);
  await assert.rejects(validateFix([reply, push, { ...push }, commentWrite]), /at most one update/);
  await assert.rejects(validateFix([reply, { type: "create_issue", title: "x", labels: [] }, commentWrite]), /new findings require a discovery run|only update their PR/);
  const movedHead = { ...api, pull: async () => ({ ...pr, head: { ...pr.head, sha: "c".repeat(40) } }) };
  await assert.rejects(validateBatch({ items: [reply, push, commentWrite], context, publisherID, api: movedHead, month, fixContext }),
    /PR head changed/);
  // Without a push, a moved head cannot misapply code, so replies and the result are still published.
  await validateBatch({ items: [reply, commentWrite], context, publisherID, api: movedHead, month, fixContext });
  await assert.rejects(validateBatch({ items: [reply, commentWrite], context, publisherID, month, fixContext,
    api: { ...api, pull: async () => ({ ...pr, state: "closed" }) } }), /no longer an open agent PR/);

  // Presentation problems are reported on the result comment instead of failing the run.
  await noted([reply, { ...commentWrite, body: resultComment.replace("**Fixed**", "Unfixed") }], /outcome for/);
  await noted([reply, { ...commentWrite, body: resultComment.replace(rootURL, "https://example.com") }], /outcome for/);
  await noted([reply, { ...commentWrite, body: resultComment.replace("Complete.", "Complete.\n\n- Still missing.") }], /lists missing items/);
  await noted([reply, { ...commentWrite, body: resultComment.replace("resolved: 1", "resolved") }], /excluded threads/);
  await noted([reply, { ...commentWrite, body: "No sections at all." }], /exactly one "## Checks"/);
  await noted([commentWrite], /No reply was posted on/);
  await noted([{ ...reply, body: "Done." }, commentWrite], /does not start with a status/);
  const maintainerReply = { ...reply, comment_id: 502 };
  await clean([maintainerReply, commentWrite]);
  assert.equal(maintainerReply.comment_id, 501);

  // Items that would write outside the snapshot are dropped, not published.
  let fix = await noted([{ ...reply, comment_id: 999 }, commentWrite], /comment 999: it is not in an included review thread/);
  assert.equal(fix.drop.size, 1);
  fix = await noted([{ ...reply, comment_id: "<b>x</b>" }, commentWrite], /\(invalid ID\)/);
  assert.equal(fix.drop.size, 1);
  fix = await noted([reply, { ...reply }, commentWrite], /second review reply/);
  assert.equal(fix.drop.size, 1);
  fix = await noted([reply, commentWrite, { ...commentWrite }], /extra result comment/);
  assert.equal(fix.drop.size, 1);
  fix = await noted([reply, push], /did not write a result comment/);
  assert.equal(fix.add.type, "add_comment");
  assert.match(fix.add.output_id, /^so_[A-Za-z0-9_-]{12}$/);
  assert.match(fix.add.body, /post a new `\/maintainer-agent fix` comment/);

  const updatedBody = `Implements #17 as accepted by [this approval](https://github.com/example/cli/issues/17#issuecomment-99).\n\n` +
    addMaintainerOptions(prBody().replace("Closes #42", "Closes #43").replace(
    "- Use a required --force flag.",
    `- Use a required --force flag.\n- Move the shared lookup to v9 ([decision](${maintainerURL})).`,
  ));
  const update = { type: "update_pull_request", pull_request_number: prNumber, operation: "replace", body: updatedBody };
  await clean([reply, update, commentWrite]);
  for (const [body, pattern] of [
    [updatedBody.replace(maintainerOptions, "## Maintainer options\nChanged."), /publisher-owned text/],
    [updatedBody.replace("Closes #43", "Closes #44"), /Closes #43/],
    [updatedBody.replace("https://github.com/example/cli/issues/17#issuecomment-99", "https://example.com/approval"), /approval link/],
    [updatedBody.replace("- Use a required --force flag.\n", ""), /every approved decision/],
    [updatedBody.replace(`([decision](${maintainerURL}))`, "(trust me)"), /maintainer reply/],
  ]) {
    fix = await noted([reply, { ...update, body }, commentWrite], new RegExp(`Did not update the PR description: .*${pattern.source}`));
    assert.equal(fix.drop.size, 1);
  }
  fix = await noted([reply, { ...update, pull_request_number: 44 }, commentWrite], /Did not update the PR description/);
  assert.equal(fix.drop.size, 1);
  const editedBody = { ...api, pull: async () => ({ ...pr, body: `${body}\n\nEdited.` }) };
  const { fix: edited } = await validateBatch({ items: [reply, update, commentWrite], context, publisherID, api: editedBody, month, fixContext });
  assert.ok(edited.notes.some(note => /description changed after the fix snapshot/.test(note)));
});

test("run() publishes fix notes and drops rejected items in the handler's output file", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fix-run-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const prNumber = 43;
  const rootURL = "https://github.test/owner/repo/pull/43#discussion_r501";
  const sha = "b".repeat(40);
  const fixComment = {
    id: 600, user: contributor, body: "/maintainer-agent fix", issue_url: "https://api.github.test/repos/example/cli/issues/43",
    created_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-01T10:00:00Z",
  };
  const context = {
    eventName: "issue_comment", repo,
    payload: { action: "created", comment: fixComment, repository: { id: 7 }, issue: {
      ...agentPR(prNumber), url: fixComment.issue_url, pull_request: { url: "https://api.github.test/pulls/43" } } },
  };
  const body = `Implements #17 as accepted by [this approval](https://github.com/example/cli/issues/17#issuecomment-99).\n\n` +
    addMaintainerOptions(prBody().replace("Closes #42", "Closes #43"));
  const fixContext = {
    version: 1, trigger: { commentId: 600 }, pr: { number: prNumber, headSha: sha, title: "[maintainer-agent] A PR", body },
    checks: [], threads: [{ id: "t1", url: rootURL, kind: "suggestion", comments: [{ id: 501, url: rootURL, author: "copilot-reviewer", body: "S" }] }],
    excluded: { counts: {}, links: [] },
  };
  const pr = { ...agentPR(prNumber), url: fixComment.issue_url, state: "open", body, head: { ...agentPR(prNumber).head, sha } };
  const github = {
    rest: {
      issues: {
        get: async () => ({ data: { ...pr, pull_request: { url: "x" } } }),
        getComment: async () => ({ data: fixComment }),
      },
      pulls: { get: async () => ({ data: pr }) },
      repos: { getCollaboratorPermissionLevel: async () => ({ data: { permission: "write" } }) },
    },
  };
  const items = [
    { type: "reply_to_pull_request_review_comment", pull_request_number: 43, comment_id: 501, body: "**Fixed** done", output_id: "so_aaaaaaaaaaaa" },
    { type: "reply_to_pull_request_review_comment", pull_request_number: 43, comment_id: 999, body: "**Fixed** sneaky", output_id: "so_bbbbbbbbbbbb" },
    { type: "add_comment", item_number: "43", output_id: "so_cccccccccccc",
      body: `## Checks\n\nNone failed.\n\n## Review threads\n\n- ${rootURL}: Fixed\n\n## Completeness\n\nComplete.\n\nNote.` },
  ];
  const outputFile = path.join(dir, "agent_output.json");
  const fixFile = path.join(dir, "fix.json");
  fs.writeFileSync(outputFile, JSON.stringify({ items }));
  fs.writeFileSync(fixFile, JSON.stringify(fixContext));
  await run({ github, context, env: {
    AGENT_OUTPUT: outputFile, FIX_CONTEXT_FILE: fixFile, PUBLISHER_ID: publisherID, OUTPUT_TYPES: "x",
    DETECTION_CONCLUSION: "success", DETECTION_SUCCESS: "true", DETECTION_RAN: "true",
  } });
  const written = JSON.parse(fs.readFileSync(outputFile, "utf8")).items;
  assert.deepEqual(written.map(item => item.output_id), ["so_aaaaaaaaaaaa", "so_cccccccccccc"]);
  assert.match(written[1].body, /\n\n## Publisher notes\n\n[\s\S]*- Did not post a review reply to comment 999/);
  assert.ok(written[1].body.startsWith("## Checks"));
  assert.match(written[1].body, /post a new `\/maintainer-agent fix` comment/);
});

test("approval lifecycle recovers from tests and publication failures without replay or duplicate PRs", async () => {
  const labels = new Set(issue.labels);
  const attempts = [];
  const pulls = [];
  let liveComment = comment;
  const api = {
    issue: async () => ({ ...issue, labels: [...labels] }),
    issueComments: async () => [liveComment, ...attempts],
    comment: async () => liveComment,
    permission: async () => "write",
    findingEdits: async () => ({ bodyEditedAt: null, titleEditedAt: null }),
    allPulls: async () => pulls,
    addIssueLabel: async (_, label) => labels.add(label),
    removeIssueLabel: async (_, label) => labels.delete(label),
    postIssueComment: async (_, body) => {
      const entry = { id: 100 + attempts.length, user: { id: 10 }, body };
      attempts.push(entry);
      return entry;
    },
  };
  const act = options => approvalLifecycle({
    api, publisherID, approvalRun: "123:1",
    context: { ...approval, payload: { ...approval.payload, comment: liveComment } }, ...options,
  });
  await act();
  await act({ finish: true });
  assert.deepEqual([...labels], issue.labels);
  await assert.rejects(act({ approvalRun: "124:1" }), /already used/);
  attempts[0].body = "Approval attempt for comment ID 12.\n\n<!-- maintainer-agent-approval-attempt:12:legacy -->";
  await assert.rejects(act({ approvalRun: "124:1" }), /already used/);
  labels.delete("agent:awaiting-maintainer");
  labels.add("agent:blocked"); // The test/lint failure output.
  liveComment = { ...comment, id: 13 };
  await act({ approvalRun: "124:1" });
  labels.delete("agent:blocked");
  await act({ approvalRun: "124:1", finish: true, publicationFailed: true });
  assert.ok(labels.has("agent:blocked"));
  assert.ok(!labels.has("agent:approved"));
  liveComment = { ...comment, id: 14 };
  await act({ approvalRun: "125:1" });
  pulls.push({ ...agentPR(42), number: 44, head: { ...agentPR(42).head, ref: "agent/42-example-approval-14" } });
  assert.equal(await act({ approvalRun: "125:1", finish: true, publicationFailed: true }), 44);
  assert.equal(await act({ approvalRun: "125:1", finish: true }), 44);
  assert.equal(attempts.filter(entry => entry.body.startsWith("Published draft PR #44")).length, 1);
  assert.ok(labels.has("agent:approved"));
  assert.ok(!labels.has("agent:blocked"));
  liveComment = { ...comment, id: 15 };
  await assert.rejects(act({ approvalRun: "126:1" }), /PR already exists/);

  liveComment = { ...comment, id: 14 };
  pulls[0] = { ...pulls[0], state: "closed", merged_at: null };
  assert.equal(await act({ approvalRun: "125:1", finish: true }), undefined, "a closed, unmerged PR is not success");
  assert.ok(labels.has("agent:blocked"));
  assert.ok(!labels.has("agent:approved"));
  await act({ approvalRun: "125:1", finish: true });
  assert.equal(attempts.filter(entry => entry.body.startsWith("Draft PR #44 for approval comment ID 14 was closed")).length, 1);
  pulls[0] = { ...pulls[0], merged_at: "2026-03-01T00:00:00Z" };
  assert.equal(await act({ approvalRun: "125:1", finish: true }), 44, "a merged PR is success");
  assert.ok(labels.has("agent:approved"));
  assert.ok(!labels.has("agent:blocked"));
});

test("compiled approval finish also runs after failed or flagged threat detection", () => {
  const lock = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent.lock.yml"), "utf8");
  const job = lock.match(/^  finish-approval:\n[\s\S]*?(?=^  [a-zA-Z_][\w-]*:\n|(?![\s\S]))/m)?.[0];
  assert.ok(job);
  const condition = job.match(/^    if: (?:>\n {6})?(.*)$/m)?.[1];
  assert.ok(condition);
  assert.doesNotMatch(condition, /detection_success == 'true'/);
  assert.doesNotMatch(condition, /needs\.detection\.result == 'success'/);
  assert.match(job, /PUBLICATION_FAILED: \$\{\{ needs\.agent\.result != 'success' \|\| needs\.safe_outputs\.result != 'success' \}\}/);
  assert.doesNotMatch(job, /GH_AW_AGENT_OUTPUT|agent_output|safe-outputs-items/, "status-only job never reads agent output");
});

test("the claim's memory check runs last, immediately before the claim is posted", async () => {
  const order = [];
  let memoryOK = true;
  const api = {
    issue: async () => { order.push("finding"); return issue; },
    issueComments: async () => [comment],
    comment: async () => comment,
    permission: async () => "write",
    findingEdits: async () => ({ bodyEditedAt: null, titleEditedAt: null }),
    allPulls: async () => { order.push("pulls"); return []; },
    postIssueComment: async (_, body) => { order.push("post"); return { user: { id: 10 }, body }; },
  };
  const beforeClaim = async () => {
    order.push("memory");
    if (!memoryOK) throw new Error("Memory changed after this run checked it.");
  };
  await approvalLifecycle({ context: approval, api, publisherID, approvalRun: "123:1", beforeClaim });
  assert.deepEqual(order.slice(-3), ["pulls", "memory", "post"]);
  order.length = 0;
  memoryOK = false;
  await assert.rejects(approvalLifecycle({ context: approval, api, publisherID, approvalRun: "123:1", beforeClaim }),
    /Memory changed/);
  assert.ok(!order.includes("post"));
  order.length = 0;
  await approvalLifecycle({ context: approval, api, publisherID, approvalRun: "123:1", finish: true, beforeClaim })
    .catch(() => {});
  assert.ok(!order.includes("memory"), "finishing an approval does not re-check memory");
});

test("claiming a previously promoted preview rechecks the default branch SDK", async () => {
  const commit = "a".repeat(40);
  let contains = false;
  let claims = 0;
  const api = {
    issue: async () => ({ ...issue, body: `SDK preview commit: ${commit}` }),
    issueComments: async () => [comment],
    comment: async () => comment,
    permission: async () => "write",
    findingEdits: async () => ({ bodyEditedAt: null, titleEditedAt: null }),
    allPulls: async () => [],
    currentSDK: async () => "v9.2.0",
    tagContains: async (actualCommit, tag) => contains && actualCommit === commit && tag === "v9.2.0",
    postIssueComment: async (_, body) => { claims++; return { user: { id: 10 }, body }; },
  };
  const claim = () => approvalLifecycle({ context: approval, api, publisherID, approvalRun: "123:1" });
  await assert.rejects(claim(), /merge the SDK upgrade/);
  assert.equal(claims, 0);
  contains = true;
  await claim();
  assert.equal(claims, 1);
});

test("discussion can only reply once on the same waiting finding", async () => {
  const question = { ...comment, body: "/maintainer-agent discuss What should we implement?" };
  const context = { ...approval, payload: { ...approval.payload, comment: question } };
  const api = { comment: async () => question };
  const discussion = { context, api, discussionOnly: true };
  const reply = { type: "add_comment", item_number: 42, body: replyBody };
  await validate([reply], discussion);
  await assert.rejects(validate([reply], { context, api }), /requires the discussion workflow/);
  await assert.rejects(validate([reply, reply], discussion), /only post one reply/);
  await assert.rejects(validate([finding("a")], discussion), /only post one reply/);
  await assert.rejects(validate([createPR], discussion), /only post one reply/);
  await assert.rejects(validate([reply, { type: "add_labels", item_number: 42, labels: ["agent:approved"] }], discussion), /only post one reply/);
  await assert.rejects(validate([{ ...reply, item_number: 43 }], discussion), /triggering finding/);
  await assert.rejects(validate([reply], { ...discussion, api: { ...api, permission: async () => "read" } }), /lacks write/);
  await assert.rejects(validate([reply], { ...discussion, api: { ...api, issue: async () => ({ ...issue, state: "closed" }) } }), /open agent finding/);
  await assert.rejects(validate([reply], { ...discussion, api: { ...api, issue: async () => ({ ...issue, user: { id: 99 } }) } }), /agent-owned finding/);
  await assert.rejects(validate([reply], {
    ...discussion, context: { ...context, payload: { ...context.payload, action: "edited" } },
  }), /no eligible command event/);
  await assert.rejects(validate([reply], {
    ...discussion, context: { ...context, payload: { ...context.payload, issue: { ...issue, pull_request: {} } } },
  }), /on an issue/);
  for (const user of [{ ...contributor, type: "Bot" }, { ...contributor, id: Number(publisherID) }]) {
    const automatedQuestion = { ...question, user };
    await assert.rejects(validate([reply], {
      ...discussion, context: { ...context, payload: { ...context.payload, comment: automatedQuestion } },
      api: { comment: async () => automatedQuestion },
    }), /human other than the publisher/);
  }
});

test("publishing tags the current question and rejects a replay but not a new follow-up", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-discussion-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const artifact = path.join(dir, "agent_output.json");
  const env = {
    AGENT_OUTPUT: artifact, OUTPUT_TYPES: "add_comment", PUBLISHER_ID: publisherID,
    DETECTION_CONCLUSION: "success", DETECTION_SUCCESS: "true", DETECTION_RAN: "true",
  };
  const previous = [];
  const publish = async (id, snoozed = false) => {
    const question = { ...comment, id, body: "/maintainer-agent discuss What about show?" };
    const context = { ...approval, payload: { ...approval.payload, comment: question } };
    const listComments = () => { throw new Error("expected paginated listing"); };
    const github = {
      rest: {
        issues: { get: async () => ({ data: snoozed
          ? { ...issue, labels: issue.labels.filter(label => label !== waitingLabel).concat(snoozeLabel) }
          : issue }), getComment: async () => ({ data: question }), listComments },
        repos: { getCollaboratorPermissionLevel: async () => ({ data: { permission: "write" } }) },
      },
      paginate: async (method, params) => {
        assert.equal(method, listComments);
        assert.equal(params.issue_number, 42);
        return previous;
      },
    };
    fs.writeFileSync(artifact, JSON.stringify({
      items: [{ type: "add_comment", output_id: "so_eLpYD1RkScux", temporary_id: "aw_nj17LiAY",
        body: "/maintainer-agent discuss Quoted example\n\n## Open questions\n\nNone." }],
    }));
    await run({ github, context, env, discussionOnly: true });
    const published = JSON.parse(fs.readFileSync(artifact, "utf8")).items[0];
    assert.equal(published.output_id, "so_eLpYD1RkScux");
    assert.equal(published.temporary_id, "aw_nj17LiAY");
    const body = published.body;
    assert.ok(body.startsWith(`Replying to [your question](https://github.com/example/cli/issues/42#issuecomment-${id}).\n\n> **Next step:**`));
    assert.ok(body.includes("/maintainer-agent discuss Quoted example"));
    assert.equal(body.includes("`/maintainer-agent unsnooze`"), snoozed);
    assert.ok(body.includes("`/maintainer-agent approve`"));
    assert.ok(body.endsWith("## Open questions\n\nNone."));
    previous.push({ user: { id: Number(publisherID) }, body });
  };
  await publish(12);
  await assert.rejects(publish(12), /already has a reply/);
  await publish(13);
  await assert.rejects(publish(13), /already has a reply/);
  await publish(14, true);
  await assert.rejects(publish(14, true), /already has a reply/);
});

test("legacy discussion headers still prevent duplicate replies only for the publisher", async () => {
  const question = { ...comment, body: "/maintainer-agent discuss What about show?" };
  const reply = { type: "add_comment", body: "Use the pinned SDK.\n\n## Open questions\n\nNone." };
  const legacy = { user: { id: Number(publisherID) }, body: "Discussion reply to comment ID 12.\n\nEarlier answer." };
  const options = {
    context: { ...approval, payload: { ...approval.payload, comment: question } },
    api: { comment: async () => question, issueComments: async () => [legacy] },
    discussionOnly: true,
  };
  await assert.rejects(validate([reply], options), /already has a reply/);
  for (const previous of [
    { ...legacy, user: { id: 99 } },
    { ...legacy, body: `Quoted example:\n${legacy.body}` },
    { ...legacy, body: legacy.body.replace("12.", "13.") },
  ]) {
    await validate([reply], { ...options, api: { ...options.api, issueComments: async () => [previous] } });
  }
});

test("compiled workflows trust only the publisher resolved from its configured ID", async () => {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  for (const name of ["maintainer-agent", "maintainer-agent-discuss"]) {
    const lock = fs.readFileSync(path.join(__dirname, `../../.github/workflows/${name}.lock.yml`), "utf8");
    const start = lock.indexOf("name: Resolve publisher read identity");
    const parse = lock.indexOf("name: Parse integrity filter lists");
    assert.ok(start >= 0 && start < parse);
    assert.match(lock, /GH_AW_TRUSTED_USERS_EXTRA: \$\{\{ steps\.publisher-identity\.outputs\.trusted-users \}\}/);
    assert.match(lock, /GH_AW_GITHUB_MIN_INTEGRITY: 'approved'/);
    assert.match(lock, /GH_AW_APPROVAL_LABELS_EXTRA: agent:tracked/);
    const fragment = lock.slice(start, parse);
    const serialized = fragment.match(/^          script: (".*")$/m)?.[1];
    const script = serialized ? JSON.parse(serialized) :
      fragment.match(/          script: \|\n((?: {12}[^\n]*\n)+)/)?.[1].replace(/^ {12}/gm, "");
    assert.ok(script, `${name}: compiled identity script exists`);
    const execute = new AsyncFunction("github", "core", "process", script);
    const run = async (id, data, failure) => {
      const outputs = [];
      await execute({
        request: async (route, params) => {
          assert.equal(route, "GET /user/{account_id}");
          assert.equal(params.account_id, Number(id));
          if (failure) throw failure;
          return { data };
        },
      }, { setOutput: (key, value) => outputs.push([key, value]) }, { env: { PUBLISHER_ID: id } });
      return outputs;
    };
    assert.deepEqual(await run("10", { id: 10, login: "publisher[bot]" }),
      [["trusted-users", "publisher[bot]"]]);
    for (const id of ["", "invalid", "0", "-1", "9007199254740992"]) {
      await assert.rejects(run(id), /Invalid publisher ID/);
    }
    for (const data of [{ id: 11, login: "impostor" }, { id: 10 }, { id: 10, login: " " }, { id: 10, login: "a,b" }, { id: 10, login: '["publisher[bot]"]' }]) {
      await assert.rejects(run("10", data), /Could not verify the publisher login/);
    }
    await assert.rejects(run("10", {}, new Error("API unavailable")), /API unavailable/);
  }
});

test("compiled discussion workflow routes commands separately and has no memory writer", () => {
  const lock = name => fs.readFileSync(path.join(__dirname, `../../.github/workflows/${name}.lock.yml`), "utf8");
  const main = lock("maintainer-agent");
  const discussion = lock("maintainer-agent-discuss");
  const gate = yaml => yaml.match(/^  pre_activation:\n    name: pre_activation\n    if: (.+)/m)?.[1];
  assert.match(gate(main), /!\(github\.event\.comment\.body == '\/maintainer-agent discuss'/);
  assert.match(gate(discussion), /github\.event\.action == 'created' && github\.event\.issue\.pull_request == null/);
  assert.match(gate(discussion), /github\.event\.comment\.user\.type == 'User'.*!= vars\.MAINTAINER_AGENT_PUBLISHER_ID/);
  const activation = discussion.match(/^  activation:\n[\s\S]*?(?=^  [A-Za-z][\w-]*:\n)/m)?.[0];
  assert.ok(activation);
  assert.match(activation, /name: Add eyes reaction for immediate feedback/);
  assert.match(activation, /GH_AW_REACTION: "eyes"/);
  assert.doesNotMatch(discussion, /^  push_repo_memory:|name: repo-memory-default|create_report_incomplete_issue/m);
  assert.ok(discussion.includes(String.raw`\"add_comment\":{\"max\":1,\"target\":\"triggering\"}`));
  assert.ok(discussion.indexOf("Validate discussion reply") >= 0);
  assert.ok(discussion.indexOf("Validate discussion reply") < discussion.indexOf("Process Safe Outputs"));
  const token = discussion.match(/- name: Generate GitHub App token \(add-comment\)\n[\s\S]*?(?=      - name:)/)?.[0];
  assert.ok(token);
  assert.match(token, /permission-issues: write/);
  assert.doesNotMatch(token, /permission-pull-requests: write/);
});

test("production pilot has manual and comment triggers but no scheduled trigger", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent.md"), "utf8");
  const lock = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent.lock.yml"), "utf8");
  const triggers = lock.match(/^on:\n[\s\S]*?(?=^[^\s#])/m)?.[0];
  assert.ok(triggers);
  assert.match(source, /^  workflow_dispatch:/m);
  assert.match(source, /^  slash_command:/m);
  assert.doesNotMatch(source, /^  pull_request:/m);
  assert.doesNotMatch(source, /^  schedule:/m);
  const readme = fs.readFileSync(path.join(__dirname, "../../agent/maintainer/README.md"), "utf8");
  assert.match(readme, /next agent run from a comment on that finding or PR/);
  assert.doesNotMatch(readme, /\/maintainer-agent reconcile/);
  assert.match(triggers, /^  workflow_dispatch:/m);
  assert.match(triggers, /^  issue_comment:/m);
  assert.doesNotMatch(triggers, /^  schedule:/m);
  const preflight = lock.match(/^  command-preflight:\n[\s\S]*?(?=^  [a-zA-Z_][\w-]*:\n|(?![\s\S]))/m)?.[0];
  assert.ok(preflight);
  assert.match(preflight, /permission-pull-requests: read/);
  const discussSource = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent-discuss.md"), "utf8");
  const discussLock = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent-discuss.lock.yml"), "utf8");
  assert.match(discussSource, /commandPreflight\(\{ context, api: githubAPI\(github, context\.repo\)/);
  const discussPreflight = discussLock.match(/^  command-preflight:\n[\s\S]*?(?=^  [a-zA-Z_][\w-]*:\n|(?![\s\S]))/m)?.[0];
  assert.ok(discussPreflight);
  assert.match(discussPreflight, /permission-issues: write/);
  assert.match(discussPreflight, /permission-pull-requests: read/);
});

test("closed PR reconciliation runs before fix snapshot and prevents AI execution", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent-fix.md"), "utf8");
  const lock = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent-fix.lock.yml"), "utf8");
  assert.match(source, /events: \[pull_request_comment\]/);
  assert.doesNotMatch(source, /^  pull_request:/m);
  assert.doesNotMatch(source, /^  schedule:/m);
  const reconcile = lock.match(/^  reconcile-related:\n[\s\S]*?(?=^  [a-zA-Z_][\w-]*:\n|(?![\s\S]))/m)?.[0];
  const snapshot = lock.match(/^  snapshot:\n[\s\S]*?(?=^  [a-zA-Z_][\w-]*:\n|(?![\s\S]))/m)?.[0];
  const agent = lock.match(/^  agent:\n[\s\S]*?(?=^  [a-zA-Z_][\w-]*:\n|(?![\s\S]))/m)?.[0];
  assert.ok(reconcile && snapshot && agent);
  assert.match(reconcile, /permission-issues: write/);
  assert.match(reconcile, /permission-pull-requests: read/);
  assert.match(snapshot, /needs\.reconcile-related\.outputs\.run-fix == 'true'/);
  assert.match(agent, /needs\.reconcile-related\.outputs\.run-fix == 'true'/);
  assert.match(agent, /needs\.snapshot\.result == 'success'/);
});

test("agent PR checks run tests and lint without path filters or persistent credentials", () => {
  const workflow = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent-pr-checks.yml"), "utf8");
  assert.match(workflow, /^  pull_request:$/m);
  assert.doesNotMatch(workflow, /^\s+paths(?:-ignore)?:/m);
  assert.match(workflow, /^permissions:\n  contents: read$/m);
  assert.equal((workflow.match(/github\.event\.pull_request\.head\.repo\.full_name == github\.repository && startsWith\(github\.head_ref, 'agent\/'\)/g) ?? []).length, 2);
  assert.equal((workflow.match(/persist-credentials: false/g) ?? []).length, 2);
  assert.match(workflow, /^\s+make test$/m);
  assert.match(workflow, /golangci\/golangci-lint-action@/);
  assert.match(workflow, /args: --timeout=2m/);
});

test("compiled workflows check out trusted repository before collecting facts", () => {
  const load = name => fs.readFileSync(path.join(__dirname, `../../.github/workflows/${name}.lock.yml`), "utf8");
  const job = yaml => yaml.match(/^  agent:\n[\s\S]*?(?=^  [a-zA-Z_][\w-]*:\n|(?![\s\S]))/m)?.[0];
  const main = job(load("maintainer-agent"));
  const discussion = job(load("maintainer-agent-discuss"));
  assert.ok(main && discussion);
  const mainCheckout = main.indexOf("- name: Check out repository for facts and agent");
  const facts = main.indexOf("- name: Collect facts (no AI)");
  assert.ok(mainCheckout >= 0 && mainCheckout < facts);
  const checkout = main.slice(mainCheckout, main.indexOf("\n      - name:", mainCheckout + 1));
  assert.match(checkout, /ref: \$\{\{ github\.sha \}\}/);
  assert.match(checkout, /persist-credentials: false/);
  assert.doesNotMatch(checkout, /sparse-checkout:|^\s+path:/m);
  assert.ok(discussion.indexOf("- name: Check out repository for discussion") <
    discussion.indexOf("- name: Set up Go"));
  assert.ok(discussion.indexOf("- name: Set up Go") < discussion.indexOf("name: Prepare read-only API references"));
  const discussionCheckout = discussion.slice(discussion.indexOf("- name: Check out repository for discussion"),
    discussion.indexOf("- name: Set up Go"));
  assert.match(discussionCheckout, /ref: \$\{\{ github\.sha \}\}/);
  assert.match(discussionCheckout, /persist-credentials: false/);
});

test("trusted run classification distinguishes PR fixes from finding approvals", async () => {
  const source = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent.md"), "utf8");
  const step = source.match(/- name: Classify trusted run mode\n[\s\S]*?      script: \|\n((?: {8}[^\n]*\n)+)/);
  assert.ok(step);
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const execute = new AsyncFunction("require", "context", "process", "core", step[1]);
  const classify = async (eventName, payload, manualCommand = "") => {
    let written;
    const fs = {
      mkdirSync: () => {},
      writeFileSync: (file, data) => {
        assert.equal(file, "/tmp/gh-aw/maintainer-agent/mode.json");
        written = JSON.parse(data);
      },
    };
    await execute(name => { assert.equal(name, "node:fs"); return fs; },
      { eventName, payload }, { env: { MANUAL_COMMAND: manualCommand } }, { info: () => {} });
    return written.mode;
  };
  assert.equal(await classify("issue_comment", {
    issue: {}, comment: { body: "/maintainer-agent approve" },
  }), "finding-approval");
  assert.equal(await classify("issue_comment", {
    issue: {}, comment: { body: "/maintainer-agent find storage" },
  }), "command");
  assert.equal(await classify("workflow_dispatch", {}, "find storage"), "command");
  assert.equal(await classify("workflow_dispatch", {}, "  "), "manual-area");
  assert.equal(await classify("schedule", {}), "schedule");
  await assert.rejects(classify("issue_comment", {
    issue: { pull_request: {} }, comment: { body: "/maintainer-agent approve" },
  }), /Unsupported PR command/);
  await assert.rejects(classify("push", {}), /Unsupported event/);
});

test("compiled publisher tokens are repository-scoped and isolated from AI and diagnostics", () => {
  const load = name => fs.readFileSync(path.join(__dirname, `../../.github/workflows/${name}.lock.yml`), "utf8");
  const job = (lock, name) => {
    const match = lock.match(new RegExp(`^  ${name}:\\n[\\s\\S]*?(?=^  [a-zA-Z_][\\w-]*:\\n|$(?![\\s\\S]))`, "m"));
    assert.ok(match, `missing ${name} job`);
    return match[0];
  };
  for (const [name, handlers] of [
    ["maintainer-agent", ["create-issue", "close-issue", "add-comment", "create-pull-request", "add-labels",
      "update-issue"]],
    ["maintainer-agent-discuss", ["add-comment"]],
  ]) {
    const lock = load(name);
    for (const untrusted of ["agent", "detection", "conclusion"]) {
      assert.doesNotMatch(job(lock, untrusted), /secrets\.MAINTAINER_AGENT_APP_PRIVATE_KEY/);
      assert.doesNotMatch(job(lock, untrusted), /uses: actions\/create-github-app-token@/);
    }
    const publisher = job(lock, "safe_outputs");
    const token = publisher.indexOf("Create publisher token for write policy");
    const areaValidation = publisher.indexOf("Validate area rotation against trusted facts");
    const policy = publisher.indexOf("Validate ", token);
    const process = publisher.indexOf("Process Safe Outputs");
    assert.ok(token >= 0 && policy > token && process > policy);
    if (areaValidation >= 0) assert.ok(areaValidation < token);
    assert.match(publisher, /github-token: \$\{\{ steps\.publisher-token\.outputs\.token \}\}/);
    for (const handler of handlers) {
      assert.ok(publisher.indexOf(`id: ${handler}-app-token`) > policy);
      assert.ok(publisher.indexOf(`id: ${handler}-app-token`) < process);
      assert.ok(publisher.includes(`steps.${handler}-app-token.outputs.token`), `${handler} must use its app token`);
    }
    const tokens = [...publisher.matchAll(/uses: actions\/create-github-app-token@[^\n]+\n        with:\n((?: {10}[^\n]*\n)+)/g)];
    assert.equal(tokens.length, handlers.length + 1);
    for (const [, inputs] of tokens) {
      assert.match(inputs, /repositories: \$\{\{ github\.(?:event\.repository\.name|repository) \}\}/);
      assert.match(inputs, /private-key: \$\{\{ secrets\.MAINTAINER_AGENT_APP_PRIVATE_KEY \}\}/);
    }
    assert.match(job(lock, "conclusion"), /GH_AW_MISSING_TOOL_CREATE_ISSUE: "false"/);
  }
  const main = load("maintainer-agent");
  for (const name of ["migrate-memory", "claim-approval", "finish-approval"]) {
    const trusted = job(main, name);
    assert.match(trusted, /repositories: \$\{\{ github\.repository \}\}/);
    assert.match(trusted, /github-token: \$\{\{ steps\.publisher-token\.outputs\.token \}\}/);
  }
});

test("compiled AI jobs retain strict mode and credential environment exclusions", () => {
  for (const name of ["maintainer-agent", "maintainer-agent-discuss"]) {
    const source = fs.readFileSync(path.join(__dirname, `../../.github/workflows/${name}.md`), "utf8");
    const lock = fs.readFileSync(path.join(__dirname, `../../.github/workflows/${name}.lock.yml`), "utf8");
    assert.match(source, /^strict: true$/m);
    assert.match(lock.split("\n")[0], /"strict":true/);
    for (const jobName of ["agent", "detection"]) {
      const job = lock.match(new RegExp(`^  ${jobName}:\\n[\\s\\S]*?(?=^  [a-zA-Z_][\\w-]*:\\n|$(?![\\s\\S]))`, "m"))?.[0];
      assert.ok(job, `${name}: missing ${jobName}`);
      assert.doesNotMatch(job, /permission-\S+: write|persist-credentials: true/);
      assert.doesNotMatch(job, /needs\.[\w-]+\.outputs\.[\w-]*token/i);
      const commands = job.split("\n").filter(line => /^\s+awf /.test(line));
      assert.ok(commands.length, `${name}/${jobName}: missing firewall command`);
      for (const command of commands) {
        const exclusions = ["COPILOT_GITHUB_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_URL"];
        if (jobName === "agent") exclusions.push("MAINTAINER_AGENT_APP_PRIVATE_KEY", "GH_AW_GITHUB_TOKEN",
          "GH_AW_GITHUB_MCP_SERVER_TOKEN", "GH_AW_CI_TRIGGER_TOKEN", "GH_TOKEN", "GITHUB_TOKEN",
          "GITHUB_MCP_SERVER_TOKEN", "MCP_GATEWAY_AGENT_ID");
        for (const variable of exclusions) {
          assert.ok(command.split(/\s+/).some((part, index, parts) =>
            part === "--exclude-env" && parts[index + 1] === variable),
          `${name}/${jobName}: missing exclusion for ${variable}`);
        }
      }
    }
  }
});

test("compiled PR publication config restricts fallback writes", () => {
  const lock = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent.lock.yml"), "utf8");
  const job = lock.match(/^  safe_outputs:\n[\s\S]*?(?=^  [a-zA-Z_][\w-]*:\n|$(?![\s\S]))/m)?.[0];
  assert.ok(job);
  const policyToken = job.match(/- name: Create publisher token for write policy\n[\s\S]*?(?=      - name:)/)?.[0];
  const checkout = job.match(/- name: Restrict Git fallback to read-only credentials\n[\s\S]*?(?=      - name:)/)?.[0];
  const prToken = job.match(/- name: Generate GitHub App token \(create-pull-request\)\n[\s\S]*?(?=      - name:)/)?.[0];
  assert.ok(policyToken && checkout && prToken);
  assert.match(policyToken, /permission-contents: read/);
  assert.match(policyToken, /permission-issues: \$\{\{ contains\(needs\.agent\.outputs\.output_types, 'close_issue'\) && 'write' \|\| 'read' \}\}/);
  assert.match(policyToken, /permission-pull-requests: read/);
  assert.doesNotMatch(policyToken, /permission-\S+: write/);
  assert.match(checkout, /contains\(needs\.agent\.outputs\.output_types, 'create_pull_request'\)/);
  assert.match(checkout, /persist-credentials: true/);
  assert.match(checkout, /token: \$\{\{ steps\.publisher-token\.outputs\.token \}\}/);
  assert.ok(job.indexOf("Validate requested writes against live repository state") < job.indexOf(checkout));
  assert.ok(job.indexOf(checkout) < job.indexOf("Process Safe Outputs"));
  assert.match(prToken, /permission-pull-requests: write/);
  assert.doesNotMatch(prToken, /permission-issues: write/);
  const encoded = job.match(/GH_AW_SAFE_OUTPUTS_HANDLER_CONFIG: (".*")/)?.[1];
  assert.ok(encoded);
  const config = JSON.parse(JSON.parse(encoded));
  assert.equal(config.create_pull_request.fallback_as_issue, false);
  assert.equal(config.create_pull_request.protected_files_policy, "request-review");
  assert.equal(config.push_to_pull_request_branch, undefined);
});

test("full discovery capacity skips the agent and its error-reporting path", () => {
  const lock = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent.lock.yml"), "utf8");
  const job = name => lock.match(new RegExp(`^  ${name}:\\n[\\s\\S]*?(?=^  [a-zA-Z_][\\w-]*:\\n|$(?![\\s\\S]))`, "m"))?.[0];
  const evaluate = (name, needs) => {
    const section = job(name);
    assert.ok(section, `missing ${name} job`);
    const condition = section.match(/^    if: >-?\n((?: {6}.*\n)+)/m)?.[1] ??
      section.match(/^    if: ([^\n]+)$/m)?.[1];
    assert.ok(condition, `missing ${name} condition`);
    const expression = condition.trim().replace(/\$\{\{\s*|\s*\}\}/g, "")
      .replace(/needs\.([a-z][\w-]*)/g, 'needs["$1"]')
      .replace(/\.outputs\.([a-z][\w-]*)/g, '.outputs["$1"]');
    return Function("needs", "always", "cancelled", `return (${expression});`)(needs, () => true, () => false);
  };
  const needs = {
    activation: { result: "success", outputs: {} },
    "migrate-memory": { result: "success" },
    "claim-approval": { result: "skipped", outputs: {} },
    "command-preflight": { result: "skipped", outputs: {} },
    "reconcile-snoozes": { result: "success", outputs: { "capacity-full": "true" } },
    agent: { result: "skipped" }, detection: { result: "skipped" },
  };
  for (const name of ["agent", "detection", "safe_outputs", "push_repo_memory", "conclusion"]) {
    assert.equal(evaluate(name, needs), false, name);
  }
  needs["reconcile-snoozes"].outputs["capacity-full"] = "false";
  assert.equal(evaluate("agent", needs), true);
  needs["reconcile-snoozes"].result = "skipped";
  needs["reconcile-snoozes"].outputs["capacity-full"] = "";
  assert.equal(evaluate("agent", needs), true);
  needs["reconcile-snoozes"].result = "failure";
  assert.equal(evaluate("agent", needs), false);
  needs.agent.result = "failure";
  assert.equal(evaluate("conclusion", needs), true);
  assert.match(job("conclusion"), /GH_AW_FAILURE_REPORT_AS_ISSUE: "true"/);
  const capacityJob = job("reconcile-snoozes");
  assert.match(capacityJob, /if: github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch'/);
  assert.match(capacityJob, /- name: Reactivate due snoozed findings\n        if: github\.event_name == 'schedule'/);
  const classifier = capacityJob.match(/- name: Determine whether to check discovery capacity[\s\S]*?script: \|\n((?: {12}[^\n]*\n)+)/)?.[1];
  assert.ok(classifier);
  const classify = Function("context", "process", "core", classifier);
  const shouldCheck = (eventName, command) => {
    let result;
    classify({ eventName }, { env: { MANUAL_COMMAND: command } }, {
      setOutput: (name, value) => { assert.equal(name, "required"); result = value; },
    });
    return result;
  };
  assert.equal(shouldCheck("schedule", ""), "true");
  assert.equal(shouldCheck("workflow_dispatch", ""), "true");
  assert.equal(shouldCheck("workflow_dispatch", "   "), "true");
  assert.equal(shouldCheck("workflow_dispatch", "find storage features"), "false");
});

test("compiled main workflow gates the AI job on trusted preflight jobs", () => {
  const lock = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent.lock.yml"), "utf8");
  assert.match(lock, /^  agent:\n    name: agent\n    needs:\n(?:(?:      - [^\n]+\n)+)    if: >-?\n(?:      .*\n)+/m);
  const agentJob = lock.match(/^  agent:\n[\s\S]*?(?=^  [a-zA-Z_][\w-]*:\n|(?![\s\S]))/m)?.[0];
  assert.ok(agentJob);
  assert.match(agentJob, /- reconcile-snoozes/);
  assert.match(agentJob, /needs\.reconcile-snoozes\.result == 'success' \|\| needs\.reconcile-snoozes\.result == 'skipped'/);
  assert.match(lock, /^  finish-approval:\n[\s\S]+?needs:\n      - agent\n      - claim-approval\n      - detection\n      - safe_outputs\n    if: (?:>\n {6})?[^\n]*always\(\)/m);
});

test("updates and pushes cannot use titles alone as proof of ownership", async () => {
  const update = { type: "update_issue", issue_number: 50, body: "New entry" };
  const report = { ...issue, title: `[maintainer-agent] ${activity.title}`, labels: ["maintainer-agent", "agent:activity"] };
  await validate([update], { api: { issue: async () => report } });
  await assert.rejects(validate([update], { api: { issue: async () => ({ ...report, user: { id: 99 } }) } }), /not an open agent/);

  const fix = {
    ...approval, payload: { ...approval.payload, issue: { ...issue, number: 43, pull_request: {} }, comment: { ...comment, body: "/maintainer-agent fix" } },
  };
  const api = { comment: async () => fix.payload.comment };
  const push = { type: "push_to_pull_request_branch", pull_request_number: 43, message: "Fix" };
  const body = addMaintainerOptions(prBody());
  const sha = "c".repeat(40);
  const validPR = { ...agentPR(43), body, head: { ...agentPR(43).head, sha } };
  const fixContext = {
    version: 1, trigger: { commentId: fix.payload.comment.id },
    pr: { number: 43, headSha: sha, title: validPR.title, body }, checks: [], threads: [],
    excluded: { counts: {}, links: [] },
  };
  const resultComment = {
    type: "add_comment", pr_number: 43,
    body: "## Checks\n\nNo failed checks.\n\n## Review threads\n\nNone.\n\n## Completeness\n\nComplete.",
  };
  const validApi = {
    ...api, pull: async () => validPR,
    issue: async () => ({ ...validPR, pull_request: { url: "https://api.github.test/pulls/43" } }),
  };
  await validate([push, resultComment], { context: fix, api: validApi, fixContext });
  await assert.rejects(validate([push, resultComment], {
    context: fix, api: { ...validApi, pull: async () => ({ ...validPR, user: { id: 99 } }) }, fixContext,
  }), /not an open agent PR branch/);
  await assert.rejects(validate([{ ...push, branch: "main" }, resultComment], {
    context: fix, api: validApi, fixContext,
  }), /not an open agent PR branch/);
  await assert.rejects(validate([finding("a")], { publisher: "" }), /PUBLISHER_ID/);
});

test("publication requires a clean verdict; an explicit skip is valid only without a write", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-public-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const artifact = path.join(dir, "agent_output.json");
  const env = {
    AGENT_OUTPUT: artifact, OUTPUT_TYPES: "create_issue", PUBLISHER_ID: publisherID,
    DETECTION_CONCLUSION: "success", DETECTION_SUCCESS: "true", DETECTION_RAN: "true",
  };
  const github = { rest: { issues: {} }, paginate: async () => [] };
  const execute = overrides => run({ github, context: scheduled, env: { ...env, ...overrides } });
  fs.writeFileSync(artifact, JSON.stringify({ items: [finding("a")] }));
  await execute();
  for (const verdict of ["", "warning", "failure", "malformed", "skipped"]) {
    await assert.rejects(execute({ DETECTION_CONCLUSION: verdict }), /explicit clean verdict/);
  }
  await assert.rejects(execute({ AGENT_OUTPUT: "" }), /missing or unverified/);
  fs.writeFileSync(artifact, '{"items":[]}');
  await execute({ OUTPUT_TYPES: "", DETECTION_CONCLUSION: "skipped", DETECTION_RAN: "false" });
});

test("activity publication inserts trusted statistics and rejects missing or duplicate markers", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-activity-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const artifact = path.join(dir, "agent_output.json");
  const env = {
    AGENT_OUTPUT: artifact, OUTPUT_TYPES: "create_issue", PUBLISHER_ID: publisherID,
    DETECTION_CONCLUSION: "success", DETECTION_SUCCESS: "true", DETECTION_RAN: "true",
  };
  const github = {
    rest: { issues: { listForRepo: () => {}, get: async () => ({ data: {
      ...issue, title: `[maintainer-agent] Monthly activity ${new Date().toISOString().slice(0, 7)}`,
      labels: ["maintainer-agent", "agent:activity"],
    } }) }, pulls: { list: () => {} } },
    paginate: async () => [],
  };
  const marker = "MAINTAINER_AGENT_ACTIVITY_STATISTICS";
  const coverage = ["Upstream P1", "Existing parity P1", "Tagged P2"]
    .map(pass => `${pass}: checked - Compared SDK services and CLI commands; no additional work.`).join("\n");
  const body = `Report\n\n## Activity statistics\n${marker}\n\n## Discovery coverage\n${coverage}\n`;
  const activityNow = {
    ...activity, output_id: "so_LGGv0dDYSlqF",
    title: `Monthly activity ${new Date().toISOString().slice(0, 7)}`, body,
  };
  const execute = async item => {
    fs.writeFileSync(artifact, JSON.stringify({ items: [item] }));
    await run({ github, context: scheduled, env });
    const published = JSON.parse(fs.readFileSync(artifact, "utf8")).items[0];
    assert.equal(published.output_id, item.output_id);
    return published.body;
  };
  const published = await execute(activityNow);
  assert.ok(!published.includes(marker));
  assert.match(published, /Daily activity \(UTC, \d{4}-\d{2}\)/);
  assert.match(published, /resolved in the window: n\/a \(0\/0\)/);
  for (const spacing of ["\n", "\n\n", "\n \t\n"]) {
    const spaced = body.replace(`## Activity statistics\n${marker}`, `## Activity statistics\n${spacing}${marker}`);
    assert.match(await execute({ ...activityNow, body: spaced }), /Calendar month/);
    assert.match(await execute({ ...activityNow, body: spaced.replace(/\n/g, "\r\n") }), /Calendar month/);
  }
  await assert.rejects(execute({ ...activityNow, body: body.replace(
    `## Activity statistics\n${marker}`, `## Activity statistics\n\n## Other section\n${marker}`,
  ) }), /statistics marker/);
  await assert.rejects(execute({ ...activityNow, body: "No marker" }), /statistics marker/);
  await assert.rejects(execute({
    ...activityNow, body: "Report\n\n## Activity statistics\n\n",
  }), /statistics marker/);
  await assert.rejects(execute({ ...activityNow, body: `${body}\n${marker}` }), /statistics marker/);
  for (const pass of ["Upstream P1", "Existing parity P1", "Tagged P2"]) {
    await assert.rejects(execute({ ...activityNow, body: body.replace(`${pass}: checked`, `${pass}: skipped`) }),
      /coverage with a result or explicit limitation/);
    await assert.rejects(execute({ ...activityNow, body: body.replace(new RegExp(`^${pass}:.*\\n`, "m"), "") }),
      /coverage with a result or explicit limitation/);
  }
  await assert.rejects(execute({ ...activityNow, body: `${body}\n## Discovery coverage\n${coverage}` }),
    /exactly one Discovery coverage/);
  assert.match(await execute({ ...activityNow, body: body.replace("Upstream P1: checked",
    "Upstream P1: unavailable") }), /Upstream P1: unavailable/);
  assert.match(await execute({ ...activityNow, body: body.replace("Tagged P2: checked",
    "Tagged P2: capacity-limited").replace(/\n/g, "\r\n") }), /Tagged P2: capacity-limited/);
  assert.match(await execute({ ...activityNow, body: body.replace(
    "Existing parity P1: checked - Compared SDK services and CLI commands; no additional work.",
    "Existing parity P1: incomplete - Compared generated operations; CLI command review remains after timeout.",
  ) }), /Existing parity P1: incomplete - Compared generated operations/);
  await assert.rejects(execute({ ...activityNow, body: body.replace(
    "Existing parity P1: checked - Compared SDK services and CLI commands; no additional work.",
    "Existing parity P1: incomplete - ",
  ) }), /coverage with a result or explicit limitation/);
  const update = { type: "update_issue", issue_number: 42, operation: "replace", body };
  assert.match(await execute(update), /Daily activity \(UTC, \d{4}-\d{2}\)/);
  await assert.rejects(execute({ ...update, operation: "append" }), /must use operation "replace" with the full report \(got "append"\)/);
  const failureGithub = { ...github, paginate: async () => { throw new Error("GitHub unavailable"); } };
  await assert.rejects(execute({ ...update, operation: "replace-island" }), /got "replace-island"/);
  fs.writeFileSync(artifact, JSON.stringify({ items: [activityNow] }));
  await assert.rejects(run({ github: failureGithub, context: scheduled, env }), /GitHub unavailable/);
  assert.equal(JSON.parse(fs.readFileSync(artifact, "utf8")).items[0].body, body);
});

test("finding instructions require readable evidence, bounded scope and compatibility", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent.md"), "utf8");
  const template = source.split("````markdown\n")[1]?.split("\n````")[0];
  assert.ok(template, "finding Markdown template exists");
  for (const heading of ["Summary", "Evidence", "Proposed scope", "CLI syntax and examples", "Acceptance criteria",
    "Priority rationale", "Tracking"]) {
    assert.match(template, new RegExp(`^## ${heading}$`, "m"));
  }
  assert.match(template, /^\| Category \| Readiness \| Impact \| Risk \| Effort \|$/m);
  assert.match(template, /^\| \[CLI implementation at the inspected commit\]/m);
  assert.match(template, /^Finding key: <stable lowercase key/m);
  assert.doesNotMatch(template, /^## (?:Maintainer actions?|Snooze or resume)$/m);
  assert.match(source, /trusted publisher appends one `## Maintainer actions` section/);
  assert.match(source, /do not introduce waiting\/polling/);
  assert.match(source, /Never investigate SDK development\/feature branches or untagged commits/);
  assert.match(source, /One scheduled run investigates exactly one assigned area/);
  assert.match(source, /Before you started, a trusted step saved every entry in `facts\.areas\.new_spec_operations` as an `areas\.unfinished` item/);
  assert.match(source, /Check each lead against the official spec, published SDK, current CLI and issues/);
  assert.match(source, /Change `notes\.json` only with the edit tool/);
  assert.match(source, /Never edit it; the publisher rejects any change/);
  assert.match(source, /Record the outcome in `areas\.run_result`/);
  assert.match(source, /These are additions since the saved method\/path baseline, not a complete list of API\/SDK differences/);
  assert.match(source, /if any lead remains unresolved, report `Upstream P1: incomplete`/);
  assert.match(source, /## Unverified spec\/SDK name mismatches/);
  assert.match(source, /an existing create feature does not track migrations of delete, show or list/);
  assert.match(source, /Use `capacity-limited` only when the relevant actual per-run, category or waiting quota is exhausted/);
  assert.match(source, /If investigation is unfinished, use `unverified` and state what remains and why/);
  assert.match(source, /do not claim a completed duplicate search or request a potentially duplicate finding/);
  assert.match(source, /Do not use `sed` to select line ranges/);
  assert.match(source, /do not repeat it unchanged/);
  assert.match(source, /full commit SHA from `sdk_v9.pin.commit` or `sdk_v9.tag.commit`/);
  assert.match(source, /When the snapshot's `origin_verified` is false, independently verify/);
  assert.match(source, /Never add new v8 API calls or fall back to v8/);
  assert.match(source, /migrate that same operation to v9 in the feature PR/);
  assert.match(source, /Existing v8 model types may be used only for compatibility adapters/);
  assert.doesNotMatch(source, /sdk_v9\.head|sdk-head/);
  const discuss = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent-discuss.md"), "utf8");
  assert.match(discuss, /Never investigate untagged SDK branches or commits/);
  assert.match(discuss, /All new or changed API operations must use pinned published SDK v9/);
  assert.match(discuss, /Legacy preview issues remain blocked and untouched/);
  assert.match(discuss, /available in a newer published SDK but waiting for the CLI's SDK upgrade/);
  assert.match(discuss, /An SDK upgrade alone does not implement the CLI feature/);
  assert.match(discuss, /full `pin.commit` or `tag.commit` SHA/);
  assert.match(template, /current and target tags, list the verified capabilities it enables with evidence/);
  assert.match(source, /## Waiting for CLI SDK upgrade/);
  assert.match(source, /\| Capability and user benefit \| Current CLI SDK \| Verified supporting tag and evidence \| Upgrade prerequisite \| Next action \|/);
  assert.match(source, /even if several share one upgrade issue or no finding capacity remains/);
  assert.match(source, /do not silently drop still-relevant capabilities because versions\/hashes are unchanged/);
  assert.match(source, /Do not call this "Waiting for the SDK": SDK support already exists/);
  assert.match(source, /Never imply that upgrading the dependency alone implements the CLI feature/);
  assert.match(source, /including when actionable work has already been found in the assigned area/);
  assert.match(source, /`sdk.checked_at` to `facts.today`/);
  assert.match(source, /`spec.checked_at` to `facts.today` only after confirming the downloaded spec and checking every new-operation lead or keeping it as an unfinished item/);
  assert.match(source, /bash: \[[^\n]*"cut", "tr", "comm"\]/);
  assert.match(source, /`awk` and `sed` are not approved/);
  assert.match(source, /`noop` is a diagnostic output, not a verdict/);
  assert.match(source, /does not consume the allowance of one NEW ordinary P2 finding per run/);
  assert.match(source, /An unchanged SDK tag is not a reason to stop/);
  assert.match(source, /Do not defer a verified candidate merely because another part of discovery is incomplete/);
  assert.match(source, /## Candidates evaluated/);
  assert.match(source, /An unmatched operation ID is only a candidate/);
});

test("CLI syntax and examples follow existing conventions and carry through discussion to implementation", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent.md"), "utf8");
  const discussion = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent-discuss.md"), "utf8");
  const template = source.split("````markdown\n")[1].split("\n````")[0];
  const implementation = source.split("## Implementation\n")[1].split("## Monthly activity issue\n")[0];
  assert.match(source, /inspect the nearest related commands, their flag and named-argument definitions, help\/examples and tests/);
  assert.match(source, /do not copy API\/SDK field names into a new CLI convention/);
  assert.match(source, /Clearly label new syntax as proposed, not already available/);
  assert.match(template, /## CLI syntax and examples[\s\S]*?```text[\s\S]*?```sh/);
  assert.match(template, /exact flag\/structured-field names, value types, required values, defaults and units/);
  assert.match(template, /agreed CLI syntax and examples match command help\/documentation and are covered by mocked parsing\/behavior tests/);
  assert.match(source, /No CLI syntax changes; dependency-only upgrade/);
  assert.match(implementation, /accepted thread refinements before this approval, as the implementation contract/);
  assert.match(implementation, /For older findings without a syntax section, preserve the existing interface/);
  assert.match(implementation, /Keep command help, built-in examples and relevant documentation consistent/);
  assert.match(implementation, /Cover the agreed examples and their argument\/flag parsing and request behavior with mocked tests, without live API calls/);
  assert.match(implementation, /`### CLI interface`: the exact command syntax in a code block, then every argument and flag/);
  assert.match(implementation, /mark the PR `Incomplete\.` and list every remaining approved item/);
  assert.match(discussion, /Show the exact proposed invocation and examples within this finding's one-operation scope/);
  assert.match(discussion, /including the agent's latest proposals without requiring individual confirmations/);
});

test("rollover finalizes older calendar-month statistics before closure and fails visibly", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-rollover-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const artifact = path.join(dir, "agent_output.json");
  const now = new Date();
  const previousEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)).toISOString().slice(0, 10);
  const previousMonth = previousEnd.slice(0, 7);
  const month = now.toISOString().slice(0, 7);
  const oldBody = "Monthly history\n\n## Activity statistics\n\nOld rolling snapshot\n\n## Run history\nPreserved run link\n\n<!-- gh-aw-execution: original -->";
  const old = { ...issue, title: `[maintainer-agent] Monthly activity ${previousMonth}`,
    body: oldBody, labels: ["maintainer-agent", "agent:activity"] };
  const finding = { ...issue, number: 50, created_at: `${previousEnd}T23:59:59Z`,
    labels: ["agent:finding", "new-resource"], body: "Finding key: p1:resource:list" };
  const currentBody = `## Activity statistics\nMAINTAINER_AGENT_ACTIVITY_STATISTICS\n\n## Discovery coverage\n${
    ["Upstream P1", "Existing parity P1", "Tagged P2"].map(pass => `${pass}: checked - No new work.`).join("\n\n")}`;
  const batch = { items: [
    { type: "close_issue", issue_number: 42 },
    { type: "create_issue", title: `Monthly activity ${month}`, labels: ["agent:activity"], body: currentBody },
  ] };
  const env = { AGENT_OUTPUT: artifact, OUTPUT_TYPES: "close_issue,create_issue", PUBLISHER_ID: publisherID,
    DETECTION_CONCLUSION: "success", DETECTION_SUCCESS: "true", DETECTION_RAN: "true" };
  let writes = [];
  let failure = false;
  let fetchFailure = false;
  let body = oldBody;
  let editDuringCollection = false;
  let closedDuringCollection = false;
  let malformedDuringCollection = false;
  let state = "open";
  const github = {
    rest: { issues: {
      listForRepo: () => {},
      get: async () => ({ data: { ...old, body, state } }),
      update: async update => {
        if (failure) throw new Error("finalization denied");
        writes.push(update);
        return { data: { ...old, body: update.body } };
      },
    }, pulls: { list: () => {} } },
    paginate: async (method, options) => {
      if (fetchFailure) throw new Error("page failed");
      if (options.labels === "agent:finding") {
        if (editDuringCollection) body = oldBody.replace("Preserved run link", "Preserved run link\nMaintainer added context");
        if (closedDuringCollection) state = "closed";
        if (malformedDuringCollection) body = "Maintainer removed the statistics section";
      }
      return options.labels === "agent:finding" ? [finding] : options.state === "open" ? [old] : [];
    },
  };
  const execute = async () => {
    fs.writeFileSync(artifact, JSON.stringify(batch));
    await run({ github, context: scheduled, env });
  };
  await execute();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].issue_number, 42);
  assert.match(writes[0].body, new RegExp(`Calendar month ${previousMonth}: UTC dates ${previousMonth}-01 through ${previousEnd}`));
  assert.match(writes[0].body, /finalized month/);
  assert.match(writes[0].body, /new-resource \| 1 \| 100\.0%/);
  assert.ok(writes[0].body.includes("## Run history\nPreserved run link\n\n<!-- gh-aw-execution: original -->"));
  assert.ok(!writes[0].body.includes("Old rolling snapshot"));
  assert.equal((writes[0].body.match(/## Activity statistics/g) ?? []).length, 1);
  const published = JSON.parse(fs.readFileSync(artifact)).items[1].body;
  assert.match(published, new RegExp(`Calendar month ${month}`));
  assert.match(published, /new-resource \| 0 \| n\/a/);
  writes = [];
  editDuringCollection = true;
  await execute();
  assert.equal(writes.length, 1);
  assert.ok(writes[0].body.includes("Preserved run link\nMaintainer added context"));
  editDuringCollection = false;
  writes = [];
  closedDuringCollection = true;
  await assert.rejects(execute(), /activity archive changed before finalization/);
  assert.equal(writes.length, 0);
  closedDuringCollection = false;
  state = "open";
  malformedDuringCollection = true;
  await assert.rejects(execute(), /exactly one statistics section/);
  assert.equal(writes.length, 0);
  malformedDuringCollection = false;
  body = oldBody;
  writes = [];
  failure = true;
  await assert.rejects(execute(), /finalization denied/);
  assert.deepEqual(JSON.parse(fs.readFileSync(artifact)), batch);
  assert.equal(writes.length, 0);
  failure = false;
  fetchFailure = true;
  await assert.rejects(execute(), /page failed/);
  assert.equal(writes.length, 0);
  fetchFailure = false;
  body = "Missing statistics section";
  await assert.rejects(execute(), /exactly one statistics section/);
  assert.equal(writes.length, 0);
});

test("publication retains its original UTC month when GitHub calls cross midnight", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-month-boundary-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const artifact = path.join(dir, "agent_output.json");
  const factsPath = path.join(dir, "facts.json");
  fs.writeFileSync(factsPath, JSON.stringify({ today: "2026-11-30", month: "2026-11" }));
  const startedAt = "2026-12-01T00:00:01.000Z";
  let clock = startedAt;
  const RealDate = Date;
  t.mock.method(globalThis, "Date", class extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [clock]));
    }
  });
  const body = `## Activity statistics\nMAINTAINER_AGENT_ACTIVITY_STATISTICS\n\n## Discovery coverage\n${
    ["Upstream P1", "Existing parity P1", "Tagged P2"].map(pass => `${pass}: checked - No new work.`).join("\n\n")}`;
  fs.writeFileSync(artifact, JSON.stringify({ items: [{
    type: "create_issue", title: "Monthly activity 2026-11", labels: ["agent:activity"], body,
  }] }));
  const github = {
    rest: { issues: { listForRepo: () => {} }, pulls: { list: () => {} } },
    paginate: async () => {
      clock = "2026-12-01T00:00:01.000Z";
      return [];
    },
  };
  await run({ github, context: scheduled, env: {
    AGENT_OUTPUT: artifact, OUTPUT_TYPES: "create_issue", PUBLISHER_ID: publisherID,
    AREA_FACTS: factsPath,
    DETECTION_CONCLUSION: "success", DETECTION_SUCCESS: "true", DETECTION_RAN: "true",
  } });
  const published = JSON.parse(fs.readFileSync(artifact)).items[0];
  assert.equal(published.title, "Monthly activity 2026-11");
  assert.ok(published.body.includes(`Snapshot: ${startedAt} UTC.`));
  assert.match(published.body, /Calendar month 2026-11: UTC dates 2026-11-01 through 2026-11-30/);
  assert.match(published.body, /month to date/);
  assert.doesNotMatch(published.body, /Calendar month 2026-11: UTC dates 2026-11-01 through 2026-12-01/);
});

test("compiled workflow clears untrusted publication evidence before validation and saves only verified memory", () => {
  const lock = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent.lock.yml"), "utf8");
  const publisher = lock.match(/^  safe_outputs:\n[\s\S]*?(?=^  [a-zA-Z_][\w-]*:\n|(?![\s\S]))/m)?.[0];
  assert.ok(publisher);
  assert.match(publisher, /AREA_FACTS: \/tmp\/gh-aw\/maintainer-area-validation\/facts\/facts\.json/);
  assert.ok(publisher.indexOf("Setup agent output environment variable") <
    publisher.indexOf("Clear untrusted publication evidence"));
  assert.ok(publisher.indexOf("Download trusted area facts") <
    publisher.indexOf("Validate area rotation against trusted facts"));
  assert.ok(publisher.indexOf("Validate area rotation against trusted facts") <
    publisher.indexOf("Validate requested writes against live repository state"));
  const areaValidation = publisher.slice(publisher.indexOf("name: Validate area rotation against trusted facts"),
    publisher.indexOf("name: Create publisher token for write policy"));
  assert.ok(areaValidation.indexOf('areaFacts.areas.mode === "repair"') <
    areaValidation.indexOf("!fs.existsSync(process.env.AREA_MEMORY)"));
  assert.match(areaValidation, /publication and memory changes are blocked/);
  assert.match(publisher, /name: maintainer-area-facts/);
  assert.match(publisher, /name: repo-memory-default/);
  assert.match(publisher, /area-rotation\.cjs/);
  assert.ok(publisher.indexOf("Clear untrusted publication evidence") <
    publisher.indexOf("Validate requested writes against live repository state"));
  assert.match(publisher, /rm -f \/tmp\/gh-aw\/safe-output-outcomes\.jsonl \/tmp\/gh-aw\/safe-output-errors\.json/);
  const memory = lock.match(/^  push_repo_memory:\n[\s\S]*?(?=^  [a-zA-Z_][\w-]*:\n|(?![\s\S]))/m)?.[0];
  assert.ok(memory);
  assert.match(memory, /- safe_outputs/);
  assert.ok(memory.indexOf("Download safe-output temporary ID map") < memory.indexOf("Push repo-memory changes"));
  assert.match(memory, /name: safe-outputs-items/);
  const script = memory.match(/VALIDATION_SCRIPT_B64: (\S+)/)?.[1];
  assert.ok(script);
  const validator = Buffer.from(script, "base64").toString("utf8");
  assert.match(validator, /memoryPhase === "push"/);
  assert.match(validator, /safe-output-outcomes\.jsonl/);
  assert.match(validator, /safe-output-errors\.json/);
  assert.match(validator, /pending\.some\(id => !outcomes\.some/);
  assert.match(validator, /areas are required after memory initialization/);
  const agent = lock.match(/^  agent:\n[\s\S]*?(?=^  [a-zA-Z_][\w-]*:\n|(?![\s\S]))/m)?.[0];
  assert.ok(agent);
  assert.ok(agent.indexOf("Initialize memory") < agent.indexOf("Reset pending publication IDs"));
  assert.match(agent, /if: needs\.migrate-memory\.outputs\.approvals-digest != 'repair-required'/);
  assert.ok(agent.indexOf("Reset pending publication IDs") < agent.indexOf("Execute GitHub Copilot CLI"));
  const source = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent.md"), "utf8");
  assert.match(source, /Finding one item is not a stopping condition/);
  assert.match(source, /never claim this run created an issue/);
  assert.match(source, /only confirmed GitHub issues/);
  assert.match(source, /Search GitHub for this month's publisher-owned open activity issue, regardless of memory/);
});

test("compiled publisher blocks repair-mode writes even if the agent prepared memory", t => {
  const lock = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent.lock.yml"), "utf8");
  const script = lock.match(/- name: Validate area rotation against trusted facts\n        run: \|\n((?: {10}[^\n]*\n|\n)+?)(?=        env:)/)?.[1];
  assert.ok(script, "compiled area validation script exists");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-repair-gate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const facts = path.join(dir, "facts.json");
  const memory = path.join(dir, "notes.json");
  fs.writeFileSync(facts, JSON.stringify({ today: "2026-03-01", areas: { mode: "repair" } }));
  for (const present of [false, true]) {
    if (present) fs.writeFileSync(memory, JSON.stringify({ areas: {} }));
    const result = spawnSync("bash", ["-e", "-c", script.replace(/^ {10}/gm, "")], {
      encoding: "utf8",
      env: { ...process.env, AREA_FACTS: facts, AREA_MEMORY: memory, POLICY_SOURCE: path.join(__dirname, "area-rotation.cjs") },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Memory requires maintainer repair/);
  }
});

test("compiled publisher requires prepared memory from manual and scheduled discovery runs", t => {
  const lock = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent.lock.yml"), "utf8");
  const script = lock.match(/- name: Validate area rotation against trusted facts\n        run: \|\n((?: {10}[^\n]*\n|\n)+?)(?=        env:)/)?.[1];
  assert.ok(script);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-missing-memory-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const factsFile = path.join(dir, "facts.json");
  for (const [mode, blocked] of [["manual", true], ["scheduled", true], ["command", false]]) {
    fs.writeFileSync(factsFile, JSON.stringify({ today: "2026-03-01", memory_base: "a".repeat(40), areas: { mode } }));
    const result = spawnSync("bash", ["-e", "-c", script.replace(/^ {10}/gm, "")], {
      encoding: "utf8",
      env: { ...process.env, AREA_FACTS: factsFile, AREA_MEMORY: path.join(dir, "absent.json"),
        POLICY_SOURCE: path.join(__dirname, "area-rotation.cjs") },
    });
    if (blocked) {
      assert.notEqual(result.status, 0, mode);
      assert.match(result.stderr, new RegExp(`${mode} discovery produced no prepared area memory`));
    } else {
      assert.equal(result.status, 0, result.stderr);
    }
  }
});

test("compiled publisher requires prepared memory to record the checked version and the live branch to match it", t => {
  const lock = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent.lock.yml"), "utf8");
  const publisher = lock.match(/^  safe_outputs:\n[\s\S]*?(?=^  [a-zA-Z_][\w-]*:\n|(?![\s\S]))/m)?.[0];
  assert.ok(publisher);
  const live = "name: Require unchanged memory before publishing";
  assert.ok(publisher.indexOf("name: Validate area rotation against trusted facts") < publisher.indexOf(live));
  assert.ok(publisher.indexOf(live) < publisher.indexOf("name: Validate requested writes against live repository state"));
  assert.ok(publisher.indexOf(live) < publisher.indexOf("name: Process Safe Outputs"), "checked before any handler writes");
  assert.match(publisher, /agent\/maintainer\/memory-maintenance\.cjs/);
  assert.match(publisher.slice(publisher.indexOf(live)), /verifyUnchangedMemory\(\{ github, context, checkedBlob: areaFacts\.memory_base \}\)/);
  const agent = lock.match(/^  agent:\n[\s\S]*?(?=^  [a-zA-Z_][\w-]*:\n|(?![\s\S]))/m)?.[0];
  assert.match(agent.slice(agent.indexOf("name: Collect facts (no AI)")),
    /^ {10}CHECKED_MEMORY_BLOB: \$\{\{ needs\.migrate-memory\.outputs\.memory-blob \}\}/m);

  const script = lock.match(/- name: Validate area rotation against trusted facts\n        run: \|\n((?: {10}[^\n]*\n|\n)+?)(?=        env:)/)?.[1];
  assert.ok(script);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-base-gate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const factsFile = path.join(dir, "facts.json");
  const memoryFile = path.join(dir, "notes.json");
  const checked = "a".repeat(40);
  fs.writeFileSync(factsFile, JSON.stringify({ today: "2026-03-01", memory_base: checked, areas: { mode: "manual" } }));
  const run = () => spawnSync("bash", ["-e", "-c", script.replace(/^ {10}/gm, "")], {
    encoding: "utf8",
    env: { ...process.env, AREA_FACTS: factsFile, AREA_MEMORY: memoryFile, POLICY_SOURCE: path.join(dir, "policy.cjs") },
  });
  fs.writeFileSync(path.join(dir, "policy.cjs"), "exports.validateMemoryTransition = () => {};");
  for (const blob of [undefined, "b".repeat(40), "none"]) {
    fs.writeFileSync(memoryFile, JSON.stringify({ areas: {}, ...(blob ? { base_blob: blob } : {}) }));
    const result = run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /does not record the memory version this run checked/);
  }
  fs.writeFileSync(memoryFile, JSON.stringify({ areas: {}, base_blob: checked }));
  const ok = run();
  assert.equal(ok.status, 0, ok.stderr);
  fs.writeFileSync(factsFile, JSON.stringify({ today: "2026-03-01", memory_base: "", areas: { mode: "manual" } }));
  fs.writeFileSync(memoryFile, JSON.stringify({ areas: {}, base_blob: "" }));
  assert.notEqual(run().status, 0, "an unknown checked version never matches");
});

test("compiled detection gate blocks threats and detector failures even with changed memory", t => {
  const lock = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent.lock.yml"), "utf8");
  const gate = lock.match(/- name: Require clean detection before writes including memory\n[\s\S]+?\n        run: \|\n((?: {10}[^\n]*\n)+)/);
  assert.ok(gate, "detection gate exists in the compiled workflow");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-detection-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const verdictFile = path.join(dir, "verdict.json");
  const script = gate[1].replace(/^ {10}/gm, "").replace("/tmp/gh-aw/threat-detection/detection_result.json", '"$FIXTURE_VERDICT"');
  const execute = overrides => {
    const result = spawnSync("bash", ["-c", script], {
      env: {
        ...process.env, RUNNER_TEMP: dir, FIXTURE_VERDICT: verdictFile,
        AGENT_RESULT: "success", RUN_DETECTION: "true", DETECTOR_RUN: "success",
        MEMORY_CHECK: "success", ...overrides,
      },
    });
    assert.ifError(result.error);
    return result.status;
  };
  assert.equal(execute({ RUN_DETECTION: "false" }), 0, "legitimate skip without memory");
  assert.equal(execute({ RUN_DETECTION: "false", MEMORY_CHECK: "failure" }), 1, "cannot verify memory absence");
  const memory = path.join(dir, "maintainer-agent-memory-check");
  fs.mkdirSync(memory);
  fs.writeFileSync(path.join(memory, "notes.json"), '{"changed":true}');
  assert.equal(execute({ RUN_DETECTION: "false" }), 1, "skip cannot save pending memory");
  assert.equal(execute(), 1, "missing verdict");
  fs.writeFileSync(verdictFile, "{");
  assert.equal(execute(), 1, "malformed verdict");
  const clean = { prompt_injection: false, secret_leak: false, malicious_patch: false, reasons: [] };
  for (const signal of ["prompt_injection", "secret_leak", "malicious_patch"]) {
    fs.writeFileSync(verdictFile, JSON.stringify({ ...clean, [signal]: true }));
    assert.equal(execute(), 1, signal);
  }
  fs.writeFileSync(verdictFile, JSON.stringify(clean));
  assert.equal(execute({ DETECTOR_INSTALL: "failure" }), 0, "does not depend on the gh-aw internal installer step");
  assert.equal(execute({ DETECTOR_RUN: "failure" }), 1, "stale clean verdict after a detector failure");
  assert.equal(execute({ AGENT_RESULT: "failure" }), 1, "agent failure");
  assert.equal(execute(), 0, "clean verdict permits memory");
  assert.doesNotMatch(gate[0], /DETECTOR_INSTALL|steps\.threat_detect_install/);
  assert.match(lock, /push_repo_memory:\n[\s\S]*?needs\.detection\.result == 'success'/);
  assert.match(lock, /safe_outputs:\n[\s\S]*?needs\.detection\.result == 'success'/);
  assert.ok(lock.indexOf("Validate requested writes against live repository state") < lock.indexOf("Process Safe Outputs"));
});

test("fix workflow allows repository-scoped reads at pinned commits", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent-fix.md"), "utf8");
  const lock = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent-fix.lock.yml"), "utf8");
  assert.match(source, /allowed-repos: \["upcloudltd\/upcloud-cli"\]/);
  assert.match(source, /min-integrity: none/);
  assert.match(source, /bash: false[\s\S]*cli-proxy: false/);
  assert.match(lock, /GH_AW_GITHUB_REPOS: '\["upcloudltd\/upcloud-cli"\]'/);
  assert.match(lock, /"min-integrity": "none"/);
});

test("main workflow sets Go from go.mod, gates lint to approvals, and minimizes unused outputs", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent.md"), "utf8");
  const lock = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent.lock.yml"), "utf8");
  const agent = lock.match(/^  agent:\n[\s\S]*?(?=^  [a-zA-Z_][\w-]*:\n|(?![\s\S]))/m)?.[0];
  assert.ok(agent);
  const setup = agent.match(/- name: Set up Go\n[\s\S]*?(?=\n      - name:)/)?.[0];
  assert.ok(setup);
  assert.match(setup, /go-version-file: go\.mod/);
  const lint = agent.match(/- name: Install golangci-lint\n[\s\S]*?(?=\n      - name:)/)?.[0];
  assert.ok(lint);
  assert.match(lint, /if: github\.event_name == 'issue_comment' && github\.event\.issue\.pull_request == null && github\.event\.comment\.body == '\/maintainer-agent approve'/);
  assert.match(source, /go test \$\(go list \.\/\.\.\. \| grep -v '\/internal\/config'\)/);
  assert.match(source, /full `make test` suite with that environment/);

  const encodedConfig = lock.match(/^\s+GH_AW_SAFE_OUTPUTS_CONFIG: ("(?:\\.|[^"])*")$/m)?.[1];
  assert.ok(encodedConfig);
  const config = JSON.parse(JSON.parse(encodedConfig));
  assert.deepEqual(config.add_labels.allowed, ["agent:blocked"]);
  assert.equal(config.add_labels.max, 1);
  assert.equal(config.remove_labels, undefined);
  assert.equal(config.update_pull_request, undefined);
});

test("compiled approval claim is refused before any write when area memory needs repair", async () => {
  const lock = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent.lock.yml"), "utf8");
  const step = name => lock.match(new RegExp(`- name: ${name}\\n[\\s\\S]+?\\n          script: \\|\\n((?: {12}[^\\n]*\\n)+)`))?.[1]
    .replace(/^ {12}/gm, "");
  const migrate = step("Preserve legacy approvals on their findings");
  const claim = step("Claim this approval before AI execution");
  assert.ok(migrate && claim, "compiled migration and claim scripts exist");
  const job = (yaml, name) => yaml.match(new RegExp(`^  ${name}:\\n[\\s\\S]*?(?=^  [a-zA-Z_][\\w-]*:\\n|$(?![\\s\\S]))`, "m"))?.[0] ?? "";
  assert.match(job(lock, "migrate-memory"), /repair-reason: "?\$\{\{ steps\.migrate\.outputs\.repair-reason \}\}"?/);
  assert.match(job(lock, "claim-approval"), /MEMORY_REPAIR_REASON: \$\{\{ needs\.migrate-memory\.outputs\.repair-reason \}\}/);
  assert.match(job(lock, "agent"), /MEMORY_REPAIR_REASON: \$\{\{ needs\.migrate-memory\.outputs\.repair-reason \}\}/);

  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const workspace = path.join(__dirname, "../..");
  const memory = { approvals: [{ issue: 1, comment_id: 5 }], findings: [], areas: {
    next_area: "servers", retry_area: null, history: [], unfinished: [], spec_operations: null,
  } };
  const writes = [];
  const github = { rest: { repos: {
    getBranch: async () => ({ data: { commit: { sha: "c".repeat(40) } } }),
    getContent: async () => ({ data: { type: "file", encoding: "base64",
      content: Buffer.from(JSON.stringify(memory)).toString("base64") } }),
  }, issues: {
    get: async () => { throw new Error("approvals must not be inspected"); },
    createComment: async comment => { writes.push(comment); return { data: comment }; },
  } }, paginate: async () => [] };
  const outputs = {};
  const warnings = [];
  const core = { setOutput: (key, value) => { outputs[key] = value; }, warning: message => warnings.push(message) };
  const env = { ...process.env, GITHUB_WORKSPACE: workspace, PUBLISHER_ID: "10" };
  await new AsyncFunction("github", "context", "core", "process", "require", migrate)(
    github, { repo: { owner: "o", repo: "r" } }, core, { env }, require);
  assert.equal(outputs.digest, "repair-required");
  assert.match(outputs["repair-reason"], /Area history is not an object/);
  assert.match(warnings.join("\n"), /Area history is not an object/);

  await assert.rejects(new AsyncFunction("github", "context", "core", "process", "require", claim)(
    github, { repo: { owner: "o", repo: "r" }, payload: { comment: { id: 99, body: "/maintainer-agent approve" } } },
    core, { env: { ...env, MIGRATED_APPROVALS_DIGEST: outputs.digest, MEMORY_REPAIR_REASON: outputs["repair-reason"] } },
    require), /this approval was not claimed\. Area history is not an object.*post a new \/maintainer-agent approve/);
  assert.deepEqual(writes, []);
});

test("compiled approval claim re-checks memory itself when it changes after migrate-memory", async () => {
  const lock = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent.lock.yml"), "utf8");
  const step = name => lock.match(new RegExp(`- name: ${name}\\n[\\s\\S]+?\\n          script: \\|\\n((?: {12}[^\\n]*\\n)+)`))?.[1]
    .replace(/^ {12}/gm, "");
  const migrate = step("Preserve legacy approvals on their findings");
  const claim = step("Claim this approval before AI execution");
  const job = (yaml, name) => yaml.match(new RegExp(`^  ${name}:\\n[\\s\\S]*?(?=^  [a-zA-Z_][\\w-]*:\\n|$(?![\\s\\S]))`, "m"))?.[0] ?? "";
  assert.match(job(lock, "migrate-memory"), /memory-blob: "?\$\{\{ steps\.migrate\.outputs\.memory-blob \}\}"?/);
  assert.match(job(lock, "claim-approval"), /CHECKED_MEMORY_BLOB: \$\{\{ needs\.migrate-memory\.outputs\.memory-blob \}\}/);
  assert.match(job(lock, "agent"), /CHECKED_MEMORY_BLOB: \$\{\{ needs\.migrate-memory\.outputs\.memory-blob \}\}/);

  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const workspace = path.join(__dirname, "../..");
  const areas = { next_area: "servers", retry_area: null, history: {}, unfinished: [], spec_operations: null };
  let memory = { approvals: [], findings: [], areas };
  const github = { rest: { repos: {
    getBranch: async () => ({ data: { commit: { sha: "c".repeat(40) } } }),
    getContent: async () => ({ data: { type: "file", encoding: "base64",
      content: Buffer.from(JSON.stringify(memory)).toString("base64") } }),
  } }, paginate: async () => [] };
  const outputs = {};
  const core = { setOutput: (key, value) => { outputs[key] = value; }, warning: () => {} };
  const env = { ...process.env, GITHUB_WORKSPACE: workspace, PUBLISHER_ID: "10", GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1" };
  await new AsyncFunction("github", "context", "core", "process", "require", migrate)(
    github, { repo: { owner: "o", repo: "r" } }, core, { env }, require);
  assert.notEqual(outputs.digest, "repair-required");
  assert.match(outputs["memory-blob"], /^[a-f0-9]{40}$/);

  // Stand in for the GitHub checks in approvalLifecycle; the memory check itself is the real compiled wiring.
  const claims = [];
  const fakeRequire = name => name.endsWith("/write-policy.cjs") ? {
    githubAPI: () => ({}),
    approvalLifecycle: async ({ beforeClaim }) => { await beforeClaim(); claims.push("posted"); return { blocked: [] }; },
  } : name === "node:fs" ? { mkdirSync: () => {}, writeFileSync: () => {} } : require(name);
  const runClaim = () => new AsyncFunction("github", "context", "core", "process", "require", claim)(
    github, { repo: { owner: "o", repo: "r" }, payload: {} }, core,
    { env: { ...env, MIGRATED_APPROVALS_DIGEST: outputs.digest, MEMORY_REPAIR_REASON: outputs["repair-reason"],
      CHECKED_MEMORY_BLOB: outputs["memory-blob"] } }, fakeRequire);

  memory = { approvals: [], findings: [], areas: { ...areas, history: [] } };
  await assert.rejects(runClaim(), /Memory changed after this run checked it\. This approval was not claimed/);
  assert.deepEqual(claims, []);
  memory = { approvals: [], findings: [], areas };
  await runClaim();
  assert.deepEqual(claims, ["posted"]);
});

test("activity maintainer checklist drops items whose issue or PR is closed or missing", async () => {
  const repo = { owner: "example", repo: "cli" };
  const states = { 4: "closed", 5: "open", 6: "closed", 7: "open", 9: "open" };
  const lookups = [];
  const getItem = async number => {
    lookups.push(number);
    if (number === 8) throw Object.assign(new Error("Not Found"), { status: 404 });
    return { state: states[number] };
  };
  const body = [
    "Intro #4 outside the checklist.", "", "## Needs a maintainer",
    "* [ ] Approve or close finding #4: closed finding",
    "* [ ] Unblock #5: waiting on #6",
    "* [x] Review PR [#6](https://github.com/example/cli/pull/6): closed PR",
    "* [ ] Approve or close finding https://github.com/example/cli/issues/7: by URL",
    "* [ ] Approve or close finding #8: deleted",
    "* [ ] Review other/repo#4 then #9",
    "* [ ] Approve requested title without a number yet",
    "", "## Created this month", "- #4: stays in history",
  ].join("\n");
  const { body: pruned, removed } = await pruneMaintainerChecklist(body, repo, getItem);
  assert.equal(pruned, [
    "Intro #4 outside the checklist.", "", "## Needs a maintainer",
    "* [ ] Unblock #5: waiting on #6",
    "* [ ] Approve or close finding https://github.com/example/cli/issues/7: by URL",
    "* [ ] Review other/repo#4 then #9",
    "* [ ] Approve requested title without a number yet",
    "", "## Created this month", "- #4: stays in history",
  ].join("\n"));
  assert.deepEqual(removed.map(entry => entry.split(" ")[0]), ["#4", "#6", "#8"]);
  assert.deepEqual(lookups, [4, 5, 6, 7, 8, 9], "each subject is looked up once");

  const allClosed = await pruneMaintainerChecklist("## Needs a maintainer\n* [ ] Approve #4: x\n\n## Next\n", repo, getItem);
  assert.equal(allClosed.body, "## Needs a maintainer\n- Nothing needs a maintainer right now.\n\n## Next\n");
  await assert.rejects(pruneMaintainerChecklist("## Needs a maintainer\n* [ ] Approve #4: x\n", repo,
    async () => { throw Object.assign(new Error("server error"), { status: 502 }); }), /server error/);
  const untouched = "## Created this month\n- #4: x\n";
  assert.equal((await pruneMaintainerChecklist(untouched, repo, getItem)).body, untouched);
});

test("activity instructions forbid partial update operations and explain the consequence", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent.md"), "utf8");
  assert.match(source, /Never use `append`, `prepend` or `replace-island` on an activity issue, and never send only a summary/);
  assert.match(source, /that blocks every write from the run, including findings and memory/);
  assert.match(source, /copying each earlier run heading and its run link unchanged; never merge or relink earlier runs/);
  assert.match(source, /list every area in `facts\.areas\.available`, using `never` and `not visited`/);
});
