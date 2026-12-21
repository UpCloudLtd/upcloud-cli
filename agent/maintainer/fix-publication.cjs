const { githubAPI, validateFixOutputs } = require("./write-policy.cjs");

const command = "/maintainer-agent fix";
const retry = "Post a new `/maintainer-agent fix` comment on this PR if another attempt is needed.";
const shaPattern = /^[a-f0-9]{40}$/;
const branchPattern = /^agent\/[1-9]\d*-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const allowedPath = /^(?:(?:cmd|internal|docs|examples)\/(?:[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*|README\.md)$/;

async function verifyFixCommand({ github, context, publisherID }) {
  const { issue, comment, action, repository } = context.payload;
  if (context.eventName !== "issue_comment" || action !== "created" || !issue?.pull_request ||
      comment?.body !== command || !Number.isSafeInteger(comment.id) || !Number.isSafeInteger(issue.number) ||
      comment.user?.type !== "User" ||
      String(comment.user.id) === publisherID || !/^[1-9]\d*$/.test(publisherID ?? "")) {
    throw new Error("Expected a new maintainer fix command on an agent PR.");
  }
  const repo = context.repo;
  const { data: live } = await github.rest.issues.getComment({ ...repo, comment_id: comment.id });
  if (live.body !== command || live.created_at !== comment.created_at || live.updated_at !== live.created_at ||
      live.user?.id !== comment.user.id || live.user?.type !== "User" ||
      live.issue_url !== `${context.apiUrl ?? "https://api.github.com"}/repos/${repo.owner}/${repo.repo}/issues/${issue.number}`) {
    throw new Error("The live fix command no longer matches the triggering comment.");
  }
  const { data: permission } = await github.rest.repos.getCollaboratorPermissionLevel({
    ...repo, username: live.user.login,
  });
  if (!["admin", "maintain", "write"].includes(permission.permission)) {
    throw new Error("The fix command author no longer has repository write access.");
  }
  const { data: pr } = await github.rest.pulls.get({ ...repo, pull_number: issue.number });
  if (pr.state !== "open" || !pr.draft || !Number.isSafeInteger(repository?.id) ||
      pr.head?.repo?.id !== repository.id || String(pr.user?.id) !== publisherID ||
      !pr.title.startsWith("[maintainer-agent] ") || !pr.labels.some(label => label.name === "maintainer-agent") ||
      !branchPattern.test(pr.head.ref) || !shaPattern.test(pr.head.sha)) {
    throw new Error("Fix commands require an open, agent-owned draft PR in this repository.");
  }
  return pr;
}

function fileChanges(edits) {
  if (!Array.isArray(edits) || edits.length > 20) throw new Error("Expected at most 20 file edits.");
  const seen = new Set();
  const additions = [];
  const deletions = [];
  let bytes = 0;
  for (const edit of edits) {
    const { path, contents } = edit ?? {};
    if (typeof path !== "string" || path.length > 250 || !allowedPath.test(path) ||
        path.split("/").some(segment => segment.endsWith(".")) || seen.has(path.toLowerCase()) ||
        !(contents === null || typeof contents === "string")) {
      throw new Error("Proposal contains a duplicate, invalid, or disallowed file edit.");
    }
    seen.add(path.toLowerCase());
    if (contents === null) {
      deletions.push({ path });
    } else {
      bytes += Buffer.byteLength(contents);
      if (bytes > 200_000 || contents.includes("\0")) throw new Error("Proposed files must be bounded text.");
      additions.push({ path, contents: Buffer.from(contents).toString("base64") });
    }
  }
  return { additions, deletions };
}

async function publishFix({ github, context, publisherID, snapshot, items }) {
  if (snapshot?.trigger?.commentId !== context.payload.comment?.id ||
      snapshot.pr?.number !== context.payload.issue?.number || !shaPattern.test(snapshot.pr?.headSha ?? "")) {
    throw new Error("The trusted fix snapshot does not match the command.");
  }
  const pr = await verifyFixCommand({ github, context, publisherID });
  const number = pr.number;
  const repo = context.repo;
  const api = githubAPI(github, repo);
  if (pr.head.sha !== snapshot.pr.headSha) {
    await api.postIssueComment(number, `I'm maintainer-agent, an AI agent. No update was attempted because the PR head changed. ${retry}`);
    throw new Error("PR head changed after the fix snapshot.");
  }
  const proposals = items.filter(item => item.type === "propose_fix");
  if (proposals.length !== 1) throw new Error("Expected exactly one fix proposal.");
  const proposal = JSON.parse(proposals[0].proposal);
  if (!Array.isArray(proposal.replies) || proposal.replies.length > 30 ||
      typeof proposal.result !== "string" || proposal.result.length > 30_000 ||
      proposal.replies.some(reply => typeof reply?.body !== "string" || reply.body.length > 5000) ||
      (proposal.description !== undefined && (typeof proposal.description !== "string" || proposal.description.length > 30_000))) {
    throw new Error("Invalid fix proposal report.");
  }
  // Dependency changes are left to a maintainer on this path; manifest edits can
  // change every command run by downstream CI.
  const changes = fileChanges(proposal.edits);
  const writes = [
    { type: "add_comment", item_number: number, body: proposal.result },
    ...proposal.replies.map(reply => ({
      type: "reply_to_pull_request_review_comment", pull_request_number: number, comment_id: reply.commentId, body: reply.body,
    })),
  ];
  if (proposal.description !== undefined) {
    writes.push({ type: "update_pull_request", pull_request_number: number, body: proposal.description });
  }
  const { drop, notes, result } = await validateFixOutputs({ writes, context, api, fixContext: snapshot, publisherID });
  let commit;
  if (changes.additions.length || changes.deletions.length) {
    let response;
    try {
      response = await github.graphql(`
        mutation PublishFix($input: CreateCommitOnBranchInput!) {
          createCommitOnBranch(input: $input) { commit { oid } }
        }`, {
        input: {
          branch: { repositoryNameWithOwner: `${repo.owner}/${repo.repo}`, branchName: pr.head.ref },
          expectedHeadOid: snapshot.pr.headSha,
          message: { headline: "Apply maintainer agent PR fix" },
          fileChanges: changes,
        },
      });
    } catch (error) {
      await api.postIssueComment(number, `I'm maintainer-agent, an AI agent. The publisher could not confirm a commit. ` +
        `Check the PR and workflow run before retrying. ${retry}`);
      throw error;
    }
    commit = response.createCommitOnBranch?.commit?.oid;
    if (!shaPattern.test(commit ?? "")) throw new Error("GitHub did not return the published commit.");
  }
  const published = commit ? `Published commit \`${commit}\`. Wait for PR CI; this workflow did not run tests or lint.` :
    "No commit was published. This workflow did not run tests or lint.";
  await api.postIssueComment(number, [
    "I'm maintainer-agent, an AI agent.", published, result.body,
    ...(notes.length ? ["## Publisher notes\n\n" + notes.map(note => `- ${note}`).join("\n")] : []),
  ].join("\n\n"));
  for (const item of writes.filter(item => !drop.has(item))) {
    if (item.type === "reply_to_pull_request_review_comment") {
      await github.rest.pulls.createReplyForReviewComment({
        ...repo, pull_number: number, comment_id: item.comment_id, body: item.body,
      });
    } else if (item.type === "update_pull_request") {
      await github.rest.pulls.update({ ...repo, pull_number: number, body: item.body });
    }
  }
}

module.exports = { fileChanges, publishFix, verifyFixCommand };
