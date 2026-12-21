"use strict";

const MAX_THREADS = 30;
const MAX_COMMENTS_PER_THREAD = 20;
const MAX_TOTAL_COMMENTS = 200;
const MAX_COMMENT_LENGTH = 10000;
const MAX_SNAPSHOT_BYTES = 1000000;
const COPILOT_REVIEWER_ID = 175728472;
const failedConclusions = new Set(["action_required", "cancelled", "failure", "startup_failure", "timed_out"]);
const writerPermissions = new Set(["admin", "maintain", "write"]);

const assert = (condition, message) => {
  if (!condition) throw new Error(`maintainer-agent fix context: ${message}`);
};

const isCopilotReviewer = author => author?.__typename === "Bot" && author.databaseId === COPILOT_REVIEWER_ID;

function createdBefore(comment, cutoff) {
  return Date.parse(comment.createdAt) <= cutoff && Date.parse(comment.updatedAt) <= cutoff;
}

async function buildFixContext({ context, api, publisherID, triggerComment, pr }) {
  const triggerAt = Date.parse(triggerComment.created_at);
  assert(Number.isSafeInteger(Number(triggerComment.id)) && Number.isFinite(triggerAt),
    "fix comment has an invalid ID or timestamp");
  assert(triggerComment.body === "/maintainer-agent fix",
    "trigger must be an exact /maintainer-agent fix comment");
  assert(triggerComment.updated_at === triggerComment.created_at,
    "fix comment was edited; post a new exact /maintainer-agent fix comment");
  assert(pr.state === "open" && pr.head?.repo?.id === context.payload.repository?.id &&
    /^[a-f0-9]{40}$/.test(pr.head?.sha ?? ""),
  "target PR is not an open agent PR in this repository");

  const [threads, checks] = await Promise.all([
    api.reviewThreads(pr.number),
    api.checkRuns(pr.head.sha),
  ]);
  assert(threads.length <= 500, "PR has more than 500 review threads; resolve or narrow the review before retrying");
  const permissions = new Map();
  const permissionFor = async login => {
    if (!permissions.has(login)) permissions.set(login, await api.permission(login));
    return permissions.get(login);
  };
  const excludedCounts = {};
  const excludedLinks = [];
  const exclude = (thread, reason) => {
    excludedCounts[reason] = (excludedCounts[reason] ?? 0) + 1;
    if (thread.url && excludedLinks.length < MAX_THREADS) {
      excludedLinks.push({ url: thread.url, reason });
    }
  };
  const eligible = [];
  const firstCommentAt = thread => Date.parse(thread.comments?.find(comment => !comment.replyTo)?.createdAt ?? "");
  const orderedThreads = [...threads].sort((a, b) => firstCommentAt(a) - firstCommentAt(b));

  for (const thread of orderedThreads) {
    if (thread.isResolved) {
      exclude(thread, "resolved");
      continue;
    }
    if (!Array.isArray(thread.comments) || thread.comments.length !== thread.totalCount ||
        thread.totalCount > MAX_COMMENTS_PER_THREAD) {
      exclude(thread, "comment-limit-or-incomplete-pagination");
      continue;
    }
    if (thread.comments.some(comment => !createdBefore(comment, triggerAt))) {
      exclude(thread, "changed-after-fix-command");
      continue;
    }
    const root = thread.comments.find(comment => !comment.replyTo);
    if (!root) {
      exclude(thread, "missing-root-comment");
      continue;
    }
    const rootLogin = root.author?.login ?? "";
    const rootIsCopilot = isCopilotReviewer(root.author);
    const rootIsPublisher = String(root.author?.databaseId) === String(publisherID);
    const rootCanReview = !rootIsCopilot && !rootIsPublisher && rootLogin &&
      writerPermissions.has(await permissionFor(rootLogin));
    if (!rootIsCopilot && !rootCanReview) {
      exclude(thread, "root-author-not-copilot-or-writer");
      continue;
    }
    if (rootIsPublisher) {
      exclude(thread, "publisher-cannot-start-a-review-thread");
      continue;
    }

    const comments = [];
    for (const comment of thread.comments) {
      const login = comment.author?.login ?? "";
      const authorID = comment.author?.databaseId;
      const isPublisher = String(authorID) === String(publisherID);
      const isCopilot = isCopilotReviewer(comment.author);
      const permission = !isPublisher && !isCopilot && login ? await permissionFor(login) : "none";
      const isMaintainer = writerPermissions.has(permission);
      if (!isPublisher && !isCopilot && !isMaintainer) continue;
      if (typeof comment.body !== "string" || comment.body.length > MAX_COMMENT_LENGTH) {
        exclude(thread, "comment-too-large");
        comments.length = 0;
        break;
      }
      comments.push({
        id: comment.databaseId,
        url: comment.url,
        author: isPublisher ? "maintainer-agent" : isCopilot ? "copilot-reviewer" : "maintainer",
        login,
        createdAt: comment.createdAt,
        updatedAt: comment.updatedAt,
        body: comment.body,
      });
    }
    if (!comments.length) continue;
    const latestAgentReply = comments
      .filter(comment => comment.author === "maintainer-agent")
      .reduce((latest, comment) => Math.max(latest, Date.parse(comment.updatedAt)), -Infinity);
    if (comments.every(comment => comment.author === "maintainer-agent" ||
        Date.parse(comment.updatedAt) <= latestAgentReply)) {
      exclude(thread, "no-new-review-comment");
      continue;
    }
    const hasMaintainer = comments.some(comment => comment.author === "maintainer");
    eligible.push({
      id: thread.id,
      url: thread.url,
      path: thread.path,
      line: thread.line,
      originalLine: thread.originalLine,
      outdated: Boolean(thread.isOutdated),
      rootCommentId: root.databaseId,
      kind: hasMaintainer ? "maintainer" : "suggestion",
      comments,
    });
  }

  const selected = [];
  let totalComments = 0;
  for (const thread of eligible) {
    if (selected.length >= MAX_THREADS || totalComments + thread.comments.length > MAX_TOTAL_COMMENTS) {
      exclude(thread, "deferred-capacity");
      continue;
    }
    selected.push(thread);
    totalComments += thread.comments.length;
  }

  const result = {
    version: 1,
    trigger: { commentId: Number(triggerComment.id), createdAt: triggerComment.created_at },
    pr: {
      number: pr.number,
      url: pr.html_url,
      headSha: pr.head.sha,
      title: pr.title,
      body: pr.body ?? "",
    },
    checks: checks.filter(check => failedConclusions.has(check.conclusion)).map(check => ({
      name: check.name,
      conclusion: check.conclusion,
      url: check.html_url,
      summary: check.output?.summary ?? "",
      annotations: (check.annotations ?? []).map(annotation => ({
        path: annotation.path,
        startLine: annotation.start_line,
        endLine: annotation.end_line,
        level: annotation.annotation_level,
        message: annotation.message,
      })),
    })),
    threads: selected,
    excluded: { counts: excludedCounts, links: excludedLinks },
  };
  assert(Buffer.byteLength(JSON.stringify(result)) <= MAX_SNAPSHOT_BYTES,
    "review context exceeds the 1 MB safety limit; narrow or resolve review threads and retry");
  return result;
}

function githubFixAPI(github, repo, checksGithub = github) {
  const graphql = github.graphql;
  return {
    permission: async username => {
      try {
        const { data } = await github.rest.repos.getCollaboratorPermissionLevel({ ...repo, username });
        return data.permission;
      } catch (error) {
        if (error.status === 404) return "none";
        throw error;
      }
    },
    checkRuns: async ref => {
      const runs = await checksGithub.paginate(checksGithub.rest.checks.listForRef,
        { ...repo, ref, per_page: 100 });
      const failures = runs.filter(run => failedConclusions.has(run.conclusion));
      return Promise.all(failures.map(async run => ({
        ...run,
        annotations: await checksGithub.paginate(checksGithub.rest.checks.listAnnotations, {
          ...repo, check_run_id: run.id, per_page: 100,
        }),
      })));
    },
    reviewThreads: async pullNumber => {
      const all = [];
      let after = null;
      do {
        const response = await graphql(`query($owner: String!, $repo: String!, $number: Int!, $after: String) {
          repository(owner: $owner, name: $repo) {
            pullRequest(number: $number) {
              reviewThreads(first: 100, after: $after) {
                nodes {
                  id isResolved isOutdated path line originalLine
                  comments(first: 21) {
                    totalCount
                    nodes {
                      databaseId body url createdAt updatedAt replyTo { databaseId }
                      author {
                        __typename login
                        ... on User { databaseId }
                        ... on Bot { databaseId }
                      }
                    }
                  }
                }
                pageInfo { endCursor hasNextPage }
              }
            }
          }
        }`, { owner: repo.owner, repo: repo.repo, number: pullNumber, after });
        const connection = response.repository?.pullRequest?.reviewThreads;
        if (!connection) throw new Error("PR review threads are unavailable");
        for (const thread of connection.nodes) {
          const comments = thread.comments.nodes;
          all.push({
            ...thread,
            url: comments.find(comment => !comment.replyTo)?.url ?? comments[0]?.url,
            totalCount: thread.comments.totalCount,
            comments: comments.map(comment => ({
              ...comment,
              replyTo: comment.replyTo?.databaseId ?? null,
            })),
          });
        }
        after = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null;
      } while (after);
      return all;
    },
  };
}

module.exports = { buildFixContext, githubFixAPI, COPILOT_REVIEWER_ID };
