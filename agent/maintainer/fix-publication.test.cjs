const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { fileChanges, publishFix, verifyFixCommand } = require("./fix-publication.cjs");

const head = "a".repeat(40);
const published = "b".repeat(40);
const publisherID = "17";
const created = "2026-01-01T00:00:00Z";

function fixture() {
  const repo = { owner: "owner", repo: "cli" };
  const comment = { id: 100, body: "/maintainer-agent fix", created_at: created, updated_at: created,
    user: { id: 25, type: "User", login: "maintainer" } };
  const pr = {
    number: 42, draft: true, state: "open", user: { id: 17 }, title: "[maintainer-agent] Test",
    head: { sha: head, ref: "agent/12-test", repo: { id: 50, full_name: "owner/cli" } },
    labels: [{ name: "maintainer-agent" }], body: "Approved specification",
  };
  const context = { repo, eventName: "issue_comment", payload: {
    action: "created", issue: { number: 42, pull_request: {} }, comment, repository: { id: 50 },
  } };
  const liveComment = { ...comment, issue_url: "https://api.github.com/repos/owner/cli/issues/42" };
  const calls = [];
  const github = {
    rest: {
      issues: {
        getComment: async () => ({ data: liveComment }),
        createComment: async ({ issue_number, body }) => {
          calls.push({ issue_number, body });
          return { data: { body } };
        },
      },
      repos: { getCollaboratorPermissionLevel: async () => ({ data: { permission: "write" } }) },
      pulls: { get: async () => ({ data: pr }) },
    },
    graphql: async (query, { input }) => {
      assert.match(query, /createCommitOnBranch/);
      calls.push(input);
      return { createCommitOnBranch: { commit: { oid: published } } };
    },
  };
  const snapshot = {
    version: 1, trigger: { commentId: comment.id },
    pr: { number: 42, headSha: head, body: pr.body },
    threads: [], checks: [], excluded: { counts: {}, links: [] },
  };
  const proposal = {
    edits: [{ path: "cmd/server/server.go", contents: "package server\n" }],
    replies: [],
    result: "## Checks\n\nNot run here.\n\n## Review threads\n\nNone.\n\n## Completeness\n\nComplete.",
  };
  const run = (proposals = [proposal]) => publishFix({
    github, context, publisherID, snapshot,
    items: proposals.map(item => ({ type: "propose_fix", proposal: JSON.stringify(item) })),
  });
  return { github, context, pr, liveComment, snapshot, proposal, calls, run };
}

test("proposal edits are bounded text, never privileged paths or executable operations", () => {
  assert.deepEqual(fileChanges([{ path: "cmd/server/server.go", contents: "hello\n" },
    { path: "internal/old.go", contents: null }]), {
    additions: [{ path: "cmd/server/server.go", contents: "aGVsbG8K" }],
    deletions: [{ path: "internal/old.go" }],
  });
  for (const path of [".github/workflows/test.yml", "agent/maintainer/local.cjs", "go.mod",
    "cmd/../../Makefile", "internal/.git/config", "cmd/a.go\n", "cmd/file."]) {
    assert.throws(() => fileChanges([{ path, contents: "" }]), /disallowed/);
  }
  assert.throws(() => fileChanges([{ path: "cmd/A.go", contents: "" },
    { path: "cmd/a.go", contents: null }]), /duplicate/);
  assert.throws(() => fileChanges([{ path: "cmd/a.go", contents: "a".repeat(200_001) }]), /bounded text/);
});

test("publish updates exactly the verified branch and head and tells the maintainer to retry manually", async () => {
  const { run, calls } = fixture();
  await run();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].branch, { repositoryNameWithOwner: "owner/cli", branchName: "agent/12-test" });
  assert.equal(calls[0].expectedHeadOid, head);
  assert.equal(calls[1].issue_number, 42);
  assert.match(calls[1].body, /Published commit/);
  assert.match(calls[1].body, /did not run tests or lint/);
  assert.match(calls[1].body, /post a new `\/maintainer-agent fix`/);
});

test("publisher never updates on stale input or more than one proposal", async () => {
  const f = fixture();
  await assert.rejects(f.run([f.proposal, f.proposal]), /exactly one/);
  f.snapshot.trigger.commentId++;
  await assert.rejects(f.run(), /does not match/);
  f.snapshot.trigger.commentId--;
  assert.deepEqual(f.calls, []);
  f.pr.head.sha = published;
  await assert.rejects(f.run(), /PR head changed/);
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0].body, /No update was attempted.*Post a new/);
});

test("API head race is surfaced and produces a retry notice without claiming publication", async () => {
  const f = fixture();
  f.github.graphql = async (_, { input }) => {
    assert.equal(input.expectedHeadOid, head);
    throw new Error("Expected head does not match current branch head");
  };
  await assert.rejects(f.run(), /does not match current branch head/);
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0].body, /could not confirm a commit.*Post a new/);
});

test("a report-only attempt and its retry instructions do not require a commit", async () => {
  const f = fixture();
  await f.run([{ ...f.proposal, edits: [] }]);
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0].body, /No commit was published/);
  assert.match(f.calls[0].body, /post a new `\/maintainer-agent fix`/);
});

test("fix command requires live permission, an unedited comment, and an owned draft PR", async () => {
  for (const mutate of [
    f => { f.pr.draft = false; },
    f => { f.pr.user.id = 99; },
    f => { f.pr.head.repo.id = 99; },
    f => { f.pr.head.ref = "main"; },
    f => { f.liveComment.updated_at = "edited"; },
    f => { f.github.rest.repos.getCollaboratorPermissionLevel = async () => ({ data: { permission: "read" } }); },
  ]) {
    const f = fixture();
    mutate(f);
    await assert.rejects(verifyFixCommand({ github: f.github, context: f.context, publisherID }));
  }
});

test("compiled fix workflow has no PR checkout or shell/edit permission and gates publication on detection", () => {
  const load = name => fs.readFileSync(path.join(__dirname, "../../.github/workflows", `${name}.lock.yml`), "utf8");
  const main = load("maintainer-agent");
  const lock = load("maintainer-agent-fix");
  const job = name => lock.match(new RegExp(`^  ${name}:\\n[\\s\\S]*?(?=^  [a-zA-Z_][\\w-]*:\\n|(?![\\s\\S]))`, "m"))?.[0];
  assert.doesNotMatch(main, /Check out validated agent PR for fix|validate-pr-command|push_to_pull_request_branch/);
  const agent = job("agent");
  const snapshot = job("snapshot");
  const publisher = job("propose_fix");
  assert.match(agent, /^      - snapshot$/m);
  assert.match(agent, /"GITHUB_READ_ONLY": "1"/);
  assert.doesNotMatch(agent, /MAINTAINER_AGENT_APP_PRIVATE_KEY\s*}}|actions\/create-github-app-token/);
  const config = JSON.parse(agent.match(/GH_AW_COPILOT_SDK_TOOL_CONFIG: '([^']+)'/)[1]);
  assert.equal(config.capabilities.bash, false);
  assert.equal(config.capabilities.edit, false);
  assert.equal(config.capabilities.cliProxy, false);
  assert.deepEqual([...config.permissions.allowedTools].sort(), ["github", "read", "safeoutputs"]);
  assert.match(snapshot, /"diff", "--quiet", "--no-ext-diff", "--no-textconv"/);
  assert.match(snapshot, /ref: \$\{\{ github\.workflow_sha \}\}/);
  assert.match(snapshot, /permission-contents: read/);
  assert.match(publisher, /needs\.detection\.result == 'success'/);
  assert.match(publisher, /env\.GH_AW_DETECTION_CONCLUSION == 'success'/);
  assert.match(publisher, /ref: \$\{\{ github\.workflow_sha \}\}/);
  assert.match(publisher, /permission-contents: write/);
  assert.doesNotMatch(lock, /ref: [^\n]*(?:head-sha|head\.sha|head_sha)/);
  assert.doesNotMatch(lock, /checkout_pr_branch|Checkout PR branch/);
});
