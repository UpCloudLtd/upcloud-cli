"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { buildFixContext, githubFixAPI } = require("./fix-context.cjs");

const cutoff = "2026-12-01T10:00:00Z";
const triggerComment = { id: 99, body: "/maintainer-agent fix", created_at: cutoff, updated_at: cutoff };
const context = { payload: { repository: { id: 7 } } };
const user = (login, databaseId) => ({
  login, databaseId, __typename: databaseId === 175728472 || login.endsWith("[bot]") ? "Bot" : "User",
});
const reviewComment = (databaseId, login, authorID, createdAt, replyTo = null, body = "Review this.") => ({
  databaseId, author: user(login, authorID), body, url: `https://github.test/pull/12#discussion_r${databaseId}`,
  createdAt, updatedAt: createdAt, replyTo: replyTo === null ? null : { databaseId: replyTo },
});
const thread = (id, comments, { isResolved = false, isOutdated = false } = {}) => ({
  id: `thread-${id}`, isResolved, isOutdated, path: "src/example.go", line: 8, originalLine: 7,
  url: comments[0]?.url, totalCount: comments.length, comments,
});

test("fix snapshot includes actionable unresolved review threads and failed check annotations", async () => {
  const copilot = reviewComment(101, "copilot-pull-request-reviewer", 175728472, "2026-12-01T09:00:00Z", null,
    "This changes the API behavior.");
  const maintainer = reviewComment(102, "maintainer", 11, "2026-12-01T09:30:00Z", 101, "Agree, do this in this PR.");
  const resolved = thread(2, [reviewComment(201, "maintainer", 11, "2026-12-01T08:00:00Z")], { isResolved: true });
  const changed = thread(3, [reviewComment(301, "maintainer", 11, "2026-12-01T08:00:00Z", null, "Old."),
    reviewComment(302, "maintainer", 11, "2026-12-01T10:01:00Z", 301, "New.")]);
  const answered = thread(4, [
    reviewComment(401, "copilot-pull-request-reviewer", 175728472, "2026-12-01T07:00:00Z"),
    reviewComment(402, "upcloud-github-maintainer-bot[bot]", 10, "2026-12-01T08:00:00Z", 401, "Fixed."),
  ]);
  const outsider = thread(5, [reviewComment(501, "outsider", 12, "2026-12-01T08:00:00Z")]);
  const api = {
    reviewThreads: async () => [
      thread(1, [copilot, maintainer], { isOutdated: true }), resolved, changed, answered, outsider,
    ],
    checkRuns: async () => [
      { name: "lint", conclusion: "failure", html_url: "https://github.test/checks/1", output: { summary: "Lint failed." },
        annotations: [{ path: "src/example.go", start_line: 8, end_line: 8, annotation_level: "failure", message: "Bad name." }] },
      { name: "tests", conclusion: "success", annotations: [] },
    ],
    permission: async login => login === "maintainer" ? "write" : "none",
  };
  const result = await buildFixContext({
    context, api, publisherID: "10", triggerComment,
    pr: { number: 12, state: "open", html_url: "https://github.test/pull/12",
      head: { repo: { id: 7 }, sha: "a".repeat(40) }, title: "[maintainer-agent] Example", body: "PR body" },
  });

  assert.equal(result.threads.length, 1);
  assert.equal(result.threads[0].kind, "maintainer");
  assert.equal(result.threads[0].outdated, true);
  assert.equal(result.threads[0].rootCommentId, result.threads[0].comments[0].id);
  assert.deepEqual(result.threads[0].comments.map(comment => comment.author), ["copilot-reviewer", "maintainer"]);
  assert.equal(result.checks.length, 1);
  assert.equal(result.checks[0].annotations[0].message, "Bad name.");
  assert.equal(result.excluded.counts.resolved, 1);
  assert.equal(result.excluded.counts["changed-after-fix-command"], 1);
  assert.equal(result.excluded.counts["no-new-review-comment"], 1);
  assert.equal(result.excluded.counts["root-author-not-copilot-or-writer"], 1);
});

test("fix snapshot rejects a changed trigger and a non-agent PR", async () => {
  const api = { reviewThreads: async () => [], checkRuns: async () => [], permission: async () => "none" };
  const pr = { number: 12, state: "open", head: { repo: { id: 7 }, sha: "a".repeat(40) } };
  await assert.rejects(buildFixContext({
    context, api, publisherID: "10", triggerComment: { ...triggerComment, updated_at: "2026-12-01T10:01:00Z" }, pr,
  }), /fix comment was edited/);
  await assert.rejects(buildFixContext({
    context, api, publisherID: "10", triggerComment, pr: { ...pr, state: "closed" },
  }), /open agent PR/);
});

test("fix snapshot includes maintainer feedback edited after the agent reply", async () => {
  const feedback = reviewComment(601, "maintainer", 11, "2026-12-01T08:00:00Z", null, "Please change this.");
  feedback.updatedAt = "2026-12-01T09:30:00Z";
  const agentReply = reviewComment(602, "maintainer-agent[bot]", 10, "2026-12-01T09:00:00Z", 601, "Fixed.");
  const api = {
    reviewThreads: async () => [thread(6, [feedback, agentReply])],
    checkRuns: async () => [],
    permission: async () => "write",
  };
  const result = await buildFixContext({
    context, api, publisherID: "10", triggerComment,
    pr: { number: 12, state: "open", head: { repo: { id: 7 }, sha: "a".repeat(40) } },
  });

  assert.equal(result.threads.length, 1);
  assert.equal(result.threads[0].comments[0].updatedAt, "2026-12-01T09:30:00Z");
});

test("fix snapshot skips oversized threads instead of truncating design context", async () => {
  const tooLarge = thread(9, [reviewComment(901, "maintainer", 11, "2026-12-01T08:00:00Z", null, "x".repeat(10001))]);
  const result = await buildFixContext({
    context, api: {
      reviewThreads: async () => [tooLarge], checkRuns: async () => [], permission: async () => "write",
    }, publisherID: "10", triggerComment,
    pr: { number: 12, state: "open", html_url: "https://github.test/pull/12",
      head: { repo: { id: 7 }, sha: "a".repeat(40) }, title: "PR", body: "" },
  });
  assert.equal(result.threads.length, 0);
  assert.equal(result.excluded.counts["comment-too-large"], 1);
});

test("fix snapshot orders review threads by their root comment time", async () => {
  const later = thread(2, [reviewComment(2, "maintainer", 11, "2026-12-01T09:00:00Z")]);
  const earlier = thread(1, [reviewComment(1, "maintainer", 11, "2026-12-01T08:00:00Z")]);
  const result = await buildFixContext({
    context, api: {
      reviewThreads: async () => [later, earlier], checkRuns: async () => [], permission: async () => "write",
    }, publisherID: "10", triggerComment,
    pr: { number: 12, state: "open", html_url: "https://github.test/pull/12",
      head: { repo: { id: 7 }, sha: "a".repeat(40) }, title: "PR", body: "" },
  });
  assert.deepEqual(result.threads.map(entry => entry.id), ["thread-1", "thread-2"]);
});

test("fix snapshot does not trust a lookalike Copilot reviewer login", async () => {
  const impostor = thread(1, [reviewComment(1, "copilot-pull-request-reviewer", 123, "2026-12-01T08:00:00Z")]);
  const result = await buildFixContext({
    context, api: {
      reviewThreads: async () => [impostor], checkRuns: async () => [], permission: async () => "none",
    }, publisherID: "10", triggerComment,
    pr: { number: 12, state: "open", html_url: "https://github.test/pull/12",
      head: { repo: { id: 7 }, sha: "a".repeat(40) }, title: "PR", body: "" },
  });
  assert.equal(result.threads.length, 0);
  assert.equal(result.excluded.counts["root-author-not-copilot-or-writer"], 1);
});

test("fix snapshot uses the checks client for check runs and annotations", async () => {
  const calls = [];
  const listForRef = () => {};
  const listAnnotations = () => {};
  const github = {
    graphql: () => {},
    rest: { repos: { getCollaboratorPermissionLevel: async () => ({ data: { permission: "write" } }) } },
  };
  const checksGithub = {
    rest: { checks: { listForRef, listAnnotations } },
    paginate: async (method, options) => {
      calls.push({ method, options });
      if (method === listForRef) {
        return [
          { id: 1, conclusion: "failure" },
          { id: 2, conclusion: "success" },
          { id: 3, conclusion: "timed_out" },
        ];
      }
      assert.equal(method, listAnnotations);
      return [{ message: `Failed check ${options.check_run_id}` }];
    },
  };
  const api = githubFixAPI(github, { owner: "example", repo: "cli" }, checksGithub);
  assert.equal(await api.permission("maintainer"), "write");
  assert.deepEqual(await api.checkRuns("a".repeat(40)), [
    { id: 1, conclusion: "failure", annotations: [{ message: "Failed check 1" }] },
    { id: 3, conclusion: "timed_out", annotations: [{ message: "Failed check 3" }] },
  ]);
  assert.deepEqual(calls.map(call => call.method), [listForRef, listAnnotations, listAnnotations]);
});
