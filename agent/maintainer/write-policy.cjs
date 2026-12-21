"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");
const { calculate, render } = require("./activity-stats.cjs");
const {
  snoozeLabel, waitingLabel, snoozedMarker, unsnoozedMarker, validDate, latestSnoozeAction,
  snoozedConfirmation, unsnoozedConfirmation,
} = require("./snooze.cjs");
const {
  buildApprovalDesign, openQuestions, discussionReplyHeader, legacyDiscussionReplyHeader,
  implementationReplyHeader, commandReceipt, attemptMarker, attemptPrefix, attemptKey, isDiscussion,
} = require("./approval-design.cjs");

const prefix = "[maintainer-agent] ";
const branchPattern = /^agent\/([1-9]\d*)-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const kinds = new Map([
  ["new-resource", "agent:new-feature"], ["new-operation", "agent:new-feature"],
  ["new-field", "agent:new-feature"], ["sdk-v9", "agent:sdk-v9-migration"],
]);
const labelsOf = item => new Set((item.labels ?? []).map(label => typeof label === "string" ? label : label.name));
const activityMonth = title => /^Monthly activity ([1-9]\d{3}-(?:0[1-9]|1[0-2]))$/.exec(title)?.[1];
const unprefixed = title => title.startsWith(prefix) ? title.slice(prefix.length) : title;
const positiveInt = value => /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value));
const assert = (condition, message) => {
  if (!condition) throw new Error(`maintainer-agent write policy: ${message}`);
};

const fields = {
  create_issue: ["title", "body", "labels", "temporary_id"],
  create_pull_request: ["title", "body", "branch", "base", "labels", "draft", "temporary_id"],
  update_pull_request: ["pull_request_number", "title", "body", "operation"],
  reply_to_pull_request_review_comment: ["pull_request_number", "comment_id", "body"],
  update_issue: ["issue_number", "title", "body", "operation"],
  close_issue: ["issue_number", "body", "rationale", "confidence"],
  add_comment: ["item_number", "pr_number", "pr", "body", "temporary_id"],
  add_labels: ["item_number", "labels"],
  remove_labels: ["item_number", "labels"],
  push_to_pull_request_branch: ["pull_request_number", "message", "branch", "repo"],
};
const diagnostics = new Set(["noop", "report_incomplete", "report_missing_tool", "report_missing_data"]);
const prSections = ["Completeness", "Specification", "Changes", "Testing"];
const specSections = ["Approved decisions", "CLI interface", "API and SDK", "Out of scope"];
const maintainerOptions = `## Maintainer options

You decide what happens next. Each command must be a separate comment that contains only that command.

| You want to | Do this |
|---|---|
| Fix failing checks or finish missing approved items | Comment \`/maintainer-agent fix\` on this PR. |
| Ask the agent to handle an inline review comment | Leave the thread unresolved, then comment \`/maintainer-agent fix\`. The agent fixes it only if it fits the Specification. If it would change the design, it asks for a decision instead. |
| Approve a design change suggested in a review thread | Reply in that thread with your decision, for example: "Agree, do this in this PR." Then comment \`/maintainer-agent fix\`. The agent implements the decision and adds it to Approved decisions with a link to your reply. |
| Reject a review comment | Resolve the thread. The agent ignores resolved threads. |
| Change the code yourself | Push commits to this branch. A later \`/maintainer-agent fix\` uses the PR's current head commit. Changes to protected agent configuration are rejected. |
| Stop this work | Close the PR without merging. The next agent run on its finding or PR updates the finding to blocked. |

During this manual-only pilot, PR close and reopen events do not start a workflow. The next agent run related to that finding or PR checks the live PR and updates the finding labels to match its state.

Each fix is one attempt. Comments or edits made after the fix command are excluded; post a new \`/maintainer-agent fix\` to include them. Only inline review threads are read; PR overview comments and review summaries are not. The agent never resolves review threads.`;

const fixReplyStatuses = ["Fixed", "Needs a decision", "Declined", "Question"];
const fixRetryNotice = "After any push, wait for the PR checks to finish. " +
  "If checks fail or further work is needed, post a new `/maintainer-agent fix` comment on this PR " +
  "to request another attempt.";

// Splits Markdown into sections by heading level, ignoring headings inside fenced code blocks.
function markdownSections(text, level) {
  const marker = "#".repeat(level) + " ";
  const sections = [];
  let fence = null;
  for (const line of text.split(/\r?\n/)) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch && (!fence || fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length)) {
      fence = fence ? null : fenceMatch[1];
    } else if (!fence && line.startsWith(marker)) {
      sections.push({ title: line.slice(marker.length).trim(), lines: [] });
      continue;
    }
    sections.at(-1)?.lines.push(line);
  }
  return sections;
}

// Returns { incomplete, missing } or throws when the PR body lacks the required review structure.
function pullRequestBody(body) {
  assert(typeof body === "string", "PR needs a body");
  const sections = markdownSections(body, 2);
  const titles = sections.map(section => section.title).filter(title => prSections.includes(title));
  assert(titles.length === prSections.length && titles.every((title, index) => title === prSections[index]),
    `PR body must contain exactly one of each section, in order: ${prSections.map(title => `## ${title}`).join(", ")}`);
  const section = title => sections.find(entry => entry.title === title).lines;
  const options = sections.filter(entry => entry.title === "Maintainer options");
  assert(options.length <= 1, 'PR body must contain at most one "## Maintainer options" section');
  if (options.length) {
    assert(sections.indexOf(options[0]) === sections.findIndex(entry => entry.title === "Testing") + 1,
      '"Maintainer options" must appear immediately after Testing');
    const optionLines = options[0].lines.join("\n");
    const closes = /^Closes #[1-9]\d*\r?$/m.exec(optionLines);
    const sectionText = closes ? optionLines.slice(0, closes.index).trim() : optionLines.trim();
    const expectedOptions = maintainerOptions.slice("## Maintainer options\n".length).trim();
    assert(sectionText === expectedOptions,
      '"Maintainer options" must be fixed publisher-owned text');
  }
  const spec = markdownSections(section("Specification").join("\n"), 3);
  for (const title of specSections) {
    const entries = spec.filter(entry => entry.title === title);
    assert(entries.length === 1 && entries[0].lines.some(line => line.trim()),
      `PR Specification needs one non-empty "### ${title}" subsection`);
  }
  const lines = section("Completeness").map(line => line.trim()).filter(Boolean);
  assert(lines[0] === "Complete." || lines[0] === "Incomplete.",
    'PR Completeness must start with "Complete." or "Incomplete."');
  const missing = lines.slice(1).filter(line => /^[-*] /.test(line));
  if (lines[0] === "Complete.") {
    assert(!missing.length, 'a "Complete." PR cannot list missing items');
  } else {
    assert(missing.length, 'an "Incomplete." PR must list each missing approved item as a "- " bullet');
  }
  return { incomplete: lines[0] === "Incomplete.", missing };
}

// Formatting is checked, not enforced: a malformed description is still published, with a warning.
function pullRequestFormat(body) {
  try {
    return { ...pullRequestBody(body), problem: null };
  } catch (error) {
    return { incomplete: false, missing: [], problem: error.message.replace(/^maintainer-agent write policy: /, "") };
  }
}

function pullRequestPreamble(context, { incomplete, problem = null }) {
  const { owner, repo } = context.repo;
  const number = context.payload.issue.number;
  const approval = `https://github.com/${owner}/${repo}/issues/${number}#issuecomment-${context.payload.comment.id}`;
  let preamble = `Implements #${number} as accepted by [this approval](${approval}). ` +
    "The Specification below summarizes the approved design that the code follows.\n\n";
  if (incomplete) {
    preamble = "> [!WARNING]\n" +
      "> **Partial implementation.** This PR does not cover the whole approved design. " +
      "The missing items are listed under Completeness. Comment `/maintainer-agent fix` on this PR to have the agent " +
      "implement them, or finish them yourself before merging.\n\n" + preamble;
  }
  if (problem) {
    preamble = "> [!WARNING]\n" +
      `> **Description format problem.** The publisher could not verify this description: ${problem}. ` +
      "Check Completeness and the Specification against the approved design before merging.\n\n" + preamble;
  }
  return preamble;
}

function addMaintainerOptions(body) {
  assert(!markdownSections(body, 2).some(entry => entry.title === "Maintainer options"),
    'agent output must not provide the publisher-owned "Maintainer options" section');
  const closes = /^Closes #[1-9]\d*\r?$/m.exec(body);
  assert(closes, 'PR body must contain a standalone "Closes #<number>" line');
  return `${body.slice(0, closes.index).trimEnd()}\n\n${maintainerOptions}\n\n${body.slice(closes.index)}`;
}

function validateFixContext(fixContext, context) {
  assert(fixContext && fixContext.version === 1 && fixContext.trigger?.commentId === Number(context.payload.comment?.id) &&
    fixContext.pr?.number === Number(context.payload.issue?.number) &&
    /^[a-f0-9]{40}$/.test(fixContext.pr?.headSha ?? "") &&
    typeof fixContext.pr.body === "string" && Array.isArray(fixContext.threads) &&
    Array.isArray(fixContext.checks) && fixContext.checks.every(check =>
      typeof check.name === "string" && typeof check.conclusion === "string" &&
      Array.isArray(check.annotations)),
  "missing, malformed, or mismatched trusted fix context");
  assert(fixContext.threads.length <= 30 && fixContext.threads.every(thread =>
    typeof thread.url === "string" && Array.isArray(thread.comments) && thread.comments.length > 0 &&
    ["suggestion", "maintainer"].includes(thread.kind) && thread.comments.every(comment =>
      positiveInt(comment.id) && typeof comment.url === "string" && typeof comment.body === "string")),
  "trusted fix context contains invalid review threads");
  assert(fixContext.excluded && fixContext.excluded.counts && typeof fixContext.excluded.counts === "object" &&
    Object.values(fixContext.excluded.counts).every(count => Number.isSafeInteger(count) && count > 0) &&
    Array.isArray(fixContext.excluded.links) &&
    fixContext.excluded.links.every(entry => typeof entry.url === "string" && typeof entry.reason === "string"),
  "trusted fix context has invalid excluded-thread details");
  return fixContext;
}

// Returns presentation problems in the fix result comment. They are reported, not enforced.
function fixResultProblems(body, fixContext, threadReplies) {
  const problems = [];
  const sections = markdownSections(body, 2);
  const section = title => {
    const matches = sections.filter(entry => entry.title === title);
    if (matches.length !== 1) problems.push(`the result needs exactly one "## ${title}" section`);
    return matches.length ? matches[0].lines.join("\n") : "";
  };
  const checks = section("Checks");
  const review = section("Review threads");
  const completenessText = section("Completeness");
  if (sections.some(entry => entry.title === "Checks") && !checks.trim()) {
    problems.push("the Checks section is empty");
  }
  for (const thread of fixContext.threads) {
    const status = threadReplies.get(thread.id)?.status;
    const outcomeLine = review.split(/\r?\n/).find(line => line.includes(thread.url));
    const outcome = status && new RegExp(`(?:^|[^A-Za-z])${status.replace(/\s+/g, "\\s+")}(?=$|[^A-Za-z])`);
    if (!outcomeLine || !outcome || !outcome.test(outcomeLine)) {
      problems.push(`the result does not report the outcome for ${thread.url}`);
    }
  }
  for (const [reason, count] of Object.entries(fixContext.excluded.counts)) {
    if (!review.includes(`${reason}: ${count}`)) problems.push(`the result does not report excluded threads (${reason}: ${count})`);
  }
  for (const entry of fixContext.excluded.links) {
    if (!review.includes(entry.url)) problems.push(`the result does not link excluded thread ${entry.url}`);
  }
  const completeness = completenessText.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const bullets = completeness.slice(1).filter(line => /^[-*] /.test(line));
  if (completeness.length && completeness[0] !== "Complete." && completeness[0] !== "Incomplete.") {
    problems.push('Completeness does not start with "Complete." or "Incomplete."');
  } else if (completeness[0] === "Complete." && bullets.length) {
    problems.push('Completeness says "Complete." but lists missing items');
  } else if (completeness[0] === "Incomplete." && !bullets.length) {
    problems.push('Completeness says "Incomplete." but lists no missing items as "- " bullets');
  }
  return problems;
}

function publisherNotes(notes) {
  return "\n\n## Publisher notes\n\n" +
    "The publisher checked this result against the trusted snapshot taken when the fix command was posted. " +
    "These problems did not block publication:\n\n" + notes.map(note => `- ${note}`).join("\n");
}

// Fix runs separate safety from presentation. Unsafe targets or changed PR state stop the run. Items that
// fail a content rule are dropped, and every problem is listed on the result comment instead of failing.
async function validateFixOutputs({ writes, context, api, fixContext, publisherID }) {
  const command = context.payload.comment?.body;
  if (command !== "/maintainer-agent fix") return null;
  validateFixContext(fixContext, context);
  assert(writes.every(item => [
    "add_comment", "push_to_pull_request_branch", "reply_to_pull_request_review_comment", "update_pull_request",
  ].includes(item.type)), "fix runs may only update their PR branch, description, or review threads");
  const prNumber = fixContext.pr.number;
  const commentTarget = item => Number(item.pr_number ?? item.pr ?? item.item_number ?? context.payload.issue.number);
  const allComments = writes.filter(item => item.type === "add_comment");
  assert(allComments.every(item => commentTarget(item) === prNumber),
    "fix may publish comments only on the triggering PR");
  const pushes = writes.filter(item => item.type === "push_to_pull_request_branch");
  assert(pushes.length <= 1, "fix may push at most one update to the triggering PR branch");
  const livePR = await api.pull(prNumber);
  const expectedRepo = `${context.repo.owner}/${context.repo.repo}`.toLowerCase();
  const branch = branchPattern.exec(livePR.head?.ref ?? "");
  assert(livePR.state === "open" && livePR.head?.repo?.full_name?.toLowerCase() === expectedRepo &&
    String(livePR.user?.id) === String(publisherID) && labelsOf(livePR).has("maintainer-agent") && branch,
  "fix target is no longer an open agent PR");
  assert(!pushes.length || livePR.head?.sha === fixContext.pr.headSha,
    "PR head changed after the fix snapshot; post a new /maintainer-agent fix comment");

  const notes = [];
  const drop = new Set();
  const threadReplies = new Map();
  for (const reply of writes.filter(item => item.type === "reply_to_pull_request_review_comment")) {
    const match = positiveInt(reply.comment_id) && Number(reply.pull_request_number) === prNumber &&
      fixContext.threads.map(thread => ({
        thread, comment: thread.comments.find(comment => comment.id === Number(reply.comment_id)),
      })).find(entry => entry.comment);
    if (!match) {
      drop.add(reply);
      notes.push(`Did not post a review reply to comment ${positiveInt(reply.comment_id) ? reply.comment_id : "(invalid ID)"}: ` +
        "it is not in an included review thread of this PR.");
      continue;
    }
    if (threadReplies.has(match.thread.id)) {
      drop.add(reply);
      notes.push(`Did not post a second review reply on ${match.thread.url}.`);
      continue;
    }
    const status = fixReplyStatuses.find(value => new RegExp(`^\\*\\*${value}\\*\\*(?:\\s|$)`).test(reply.body ?? ""));
    if (!status) {
      notes.push(`The reply on ${match.thread.url} does not start with a status (${fixReplyStatuses.map(value => `**${value}**`).join(", ")}).`);
    }
    // GitHub only accepts replies to a thread's top-level comment.
    reply.comment_id = match.thread.rootCommentId ?? match.thread.comments[0].id;
    threadReplies.set(match.thread.id, { thread: match.thread, status, item: reply });
  }
  for (const thread of fixContext.threads) {
    if (!threadReplies.has(thread.id)) notes.push(`No reply was posted on ${thread.url}.`);
  }

  const bodyUpdates = writes.filter(item => item.type === "update_pull_request");
  for (const [index, update] of bodyUpdates.entries()) {
    try {
      assert(index === 0, "only one description update is allowed per fix");
      assert(livePR.body === fixContext.pr.body, "the description changed after the fix snapshot");
      assert(Number(update.pull_request_number) === prNumber && typeof update.body === "string" &&
        (update.operation === undefined || update.operation === "replace") &&
        (update.title === undefined || update.title === fixContext.pr.title),
      "it must replace this PR's complete body without renaming the PR");
      pullRequestBody(update.body);
      assert(markdownSections(update.body, 2).some(entry => entry.title === "Maintainer options"),
        "it must keep the Maintainer options section");
      const closesLine = `Closes #${branch[1]}`;
      assert(fixContext.pr.body.split(/\r?\n/).includes(closesLine) &&
        update.body.split(/\r?\n/).includes(closesLine), `it must keep the "${closesLine}" line`);
      const approvalLink = /https:\/\/github\.com\/[^)\s]+#issuecomment-\d+/g;
      const originalApprovalLinks = fixContext.pr.body.match(approvalLink) ?? [];
      assert(originalApprovalLinks.length && originalApprovalLinks.every(link => update.body.includes(link)),
        "it must keep the approval link");
      const markers = fixContext.pr.body.match(/<!-- gh-aw-[^>]+ -->/g) ?? [];
      assert(markers.every(marker => update.body.includes(marker)), "it must keep the gh-aw markers");
      const decisions = text => markdownSections(markdownSections(text, 2)
        .find(entry => entry.title === "Specification")?.lines.join("\n") ?? "", 3)
        .find(entry => entry.title === "Approved decisions")?.lines
        .map(line => line.trim()).filter(line => line.startsWith("- ")) ?? [];
      const oldDecisions = decisions(fixContext.pr.body);
      const newDecisions = decisions(update.body);
      assert(oldDecisions.every(decision => newDecisions.includes(decision)), "it must keep every approved decision");
      const eligibleLinks = fixContext.threads.filter(thread => thread.kind === "maintainer")
        .flatMap(thread => thread.comments.filter(comment => comment.author === "maintainer").map(comment => comment.url));
      const added = newDecisions.filter(decision => !oldDecisions.includes(decision));
      assert(added.length > 0 && added.every(decision => eligibleLinks.some(url => decision.includes(url))),
        "each new approved decision must link a maintainer reply in an included review thread");
    } catch (error) {
      drop.add(update);
      notes.push(`Did not update the PR description: ${error.message.replace(/^maintainer-agent write policy: /, "")}.`);
    }
  }

  let [result, ...extra] = allComments;
  for (const item of extra) {
    drop.add(item);
    notes.push("Dropped an extra result comment; a fix publishes one.");
  }
  let add = null;
  if (!result) {
    result = add = {
      type: "add_comment", item_number: prNumber,
      output_id: `so_${crypto.randomBytes(9).toString("base64url")}`,
      body: "I'm maintainer-agent, an AI agent. Fix attempt result:\n\nThe agent did not write a result summary.",
    };
    notes.push("The agent did not write a result comment; the publisher added this one.");
  } else if (typeof result.body !== "string") {
    result.body = "";
  }
  notes.unshift(...fixResultProblems(result.body, fixContext, threadReplies).map(problem => `Format: ${problem}.`));
  if (!result.body.endsWith(fixRetryNotice)) {
    result.body = result.body.trimEnd() + "\n\n" + fixRetryNotice;
  }
  return { drop, notes, result, add };
}

function commandFrom(payload) {
  const body = payload.comment?.body;
  return typeof body === "string" && body.startsWith("/maintainer-agent")
    ? body.trimEnd() : "";
}

const attemptSuffix = comment => `-approval-${comment}`;
const waitingForTag = "agent:waiting-sdk-tag";
const previewCommit = body => typeof body === "string" && /^SDK preview commit: ([a-f0-9]{40})\r?$/m.exec(body)?.[1];
const findingKey = body => typeof body === "string" && /^Finding key: ((?:p1|p2):[a-z0-9][a-z0-9:.-]{0,116})\r?$/m.exec(body)?.[1];
const upgradeKey = "p2:sdk-v9:shared-upgrade";
const statisticsMarker = "MAINTAINER_AGENT_ACTIVITY_STATISTICS";
const emptyChecklist = "- Nothing needs a maintainer right now.";
const findingActions = `## Maintainer actions

Post each command as a new, separate comment.

Discuss scope first if needed:

\`\`\`text
/maintainer-agent discuss <question>
\`\`\`

Approve this bounded scope:

\`\`\`text
/maintainer-agent approve
\`\`\`

Pause this finding without closing it:

\`\`\`text
/maintainer-agent snooze YYYY-MM-DD
\`\`\`

Use a future UTC date. The issue stays open and stops counting against the waiting-for-approval limit. During this manual-only pilot, snoozes do not reactivate automatically; a maintainer must post the unsnooze command. Once scheduled discovery is enabled, due snoozes will reactivate automatically. You can still discuss a snoozed finding, but approval is blocked.

Resume a snoozed finding early:

\`\`\`text
/maintainer-agent unsnooze
\`\`\`

The finding becomes active immediately; approve it separately if you want implementation to start.`;
function appendFindingActions(items, repo) {
  let changed = false;
  for (const item of items.filter(entry => entry.type === "create_issue" && !entry.labels?.includes("agent:activity"))) {
    assert(typeof item.body === "string" && !markdownSections(item.body, 2).some(section =>
      ["Maintainer action", "Maintainer actions", "Snooze or resume"].includes(section.title)),
    "finding body cannot supply the publisher-owned maintainer actions");
    item.body = `${item.body.trimEnd()}\n\n${findingActions}\n\n` +
      `[Command reference](https://github.com/${repo.owner}/${repo.repo}/blob/HEAD/agent/maintainer/README.md#commands)`;
    changed = true;
  }
  return changed;
}

function appendSnoozeConfirmation(items, context) {
  const command = commandFrom(context.payload);
  const number = context.payload.issue?.number;
  if (!positiveInt(number) || items.some(item => item.type === "add_comment")) return false;

  const snooze = /^\/maintainer-agent snooze (\d{4}-\d{2}-\d{2})$/.exec(command ?? "");
  let body;
  if (snooze) {
    body = `${snoozedConfirmation(snooze[1])}\n\n${snoozedMarker(snooze[1])}`;
  } else if (command === "/maintainer-agent unsnooze") {
    body = `${unsnoozedConfirmation}\n\n${unsnoozedMarker}`;
  } else {
    return false;
  }

  let outputID;
  do {
    outputID = `so_${crypto.randomBytes(9).toString("base64url")}`;
  } while (items.some(item => item.output_id === outputID));
  items.push({ type: "add_comment", item_number: number, body, output_id: outputID });
  return true;
}

function snoozeChanges(context) {
  const resume = context.payload.comment.body.startsWith("/maintainer-agent unsnooze");
  return [
    { type: "add_labels", item_number: context.payload.issue?.number, labels: [resume ? waitingLabel : snoozeLabel],
      output_id: `so_${crypto.randomBytes(9).toString("base64url")}` },
    { type: "remove_labels", item_number: context.payload.issue?.number, labels: [resume ? snoozeLabel : waitingLabel],
      output_id: `so_${crypto.randomBytes(9).toString("base64url")}` },
  ];
}

// Removes "Needs a maintainer" checklist items whose subject (first issue/PR reference) is closed or missing.
async function pruneMaintainerChecklist(body, repo, getItem) {
  const heading = /^## Needs a maintainer\r?\n/m.exec(body);
  if (!heading) return { body, removed: [] };
  const start = heading.index + heading[0].length;
  const next = body.slice(start).search(/^## /m);
  const end = next === -1 ? body.length : start + next;
  const escaped = `${repo.owner}/${repo.repo}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const reference = new RegExp(`(?:^|[^\\w/])#([1-9]\\d{0,9})\\b|github\\.com/${escaped}/(?:issues|pull)/([1-9]\\d{0,9})\\b`, "i");
  const states = new Map();
  const removed = [];
  const kept = [];
  for (const line of body.slice(start, end).split("\n")) {
    const match = /^\s*[-*] \[[ xX]\]/.test(line) && reference.exec(line);
    if (match) {
      const number = Number(match[1] ?? match[2]);
      if (!states.has(number)) {
        assert(states.size < 100, "too many maintainer checklist references to verify");
        try {
          states.set(number, (await getItem(number)).state);
        } catch (error) {
          if (![404, 410].includes(error?.status)) throw error;
          states.set(number, "missing");
        }
      }
      if (states.get(number) !== "open") {
        removed.push(`#${number} (${states.get(number)}): ${line.trim()}`);
        continue;
      }
    }
    kept.push(line);
  }
  if (!removed.length) return { body, removed };
  if (!kept.some(line => line.trim())) kept.splice(0, kept.length, emptyChecklist, "", "");
  return { body: body.slice(0, start) + kept.join("\n") + body.slice(end), removed };
}

async function requirePreviewOnPinnedSDK(finding, api) {
  const commit = previewCommit(finding.body);
  if (!commit) return;
  const version = await api.currentSDK();
  assert(await api.tagContains(commit, version),
    `SDK preview commit is not in the tagged SDK ${version} on the target branch; merge the SDK upgrade before approval`);
}

async function validateBatch({
  items, context, publisherID, api, month, today = new Date().toISOString().slice(0, 10),
  discussionOnly = false, approvalRun, fixContext = null, preflight = false,
}) {
  assert(Array.isArray(items), "invalid output items");
  const writes = items.filter(item => {
    assert(item && typeof item.type === "string", "invalid output item");
    if (diagnostics.has(item.type)) return false;
    assert(Object.hasOwn(fields, item.type), "unrecognized output type");
    const unsupported = Object.keys(item).filter(key => !["type", "secrecy", "integrity", "output_id"].includes(key) &&
      !fields[item.type].includes(key));
    assert(!unsupported.length, `unsupported field on ${item.type}: ${unsupported.join(", ")}`);
    assert(!Object.hasOwn(item, "output_id") ||
      (typeof item.output_id === "string" && item.output_id.length === 15 &&
        /^so_[A-Za-z0-9_-]{12}$/.test(item.output_id)),
    `invalid output_id on ${item.type}`);
    assert(!Object.hasOwn(item, "temporary_id") ||
      (typeof item.temporary_id === "string" && item.temporary_id === item.temporary_id.trim() &&
        /^#?aw_[A-Za-z0-9_]{3,12}$/.test(item.temporary_id)),
    `invalid temporary_id on ${item.type}`);
    assert(item.type !== "add_comment" || !String(item.body).includes(attemptMarker), "reserved approval marker");
    return true;
  });
  if (!writes.length) return;
  assert(positiveInt(publisherID), "set MAINTAINER_AGENT_PUBLISHER_ID to the numeric publisher account ID");
  const id = Number(publisherID);
  const payload = context.payload;
  const triggerNumber = context.eventName === "issue_comment" ? payload.issue?.number : undefined;
  const command = triggerNumber ? commandFrom(payload) : "";
  const scheduled = context.eventName === "schedule" ||
    (context.eventName === "workflow_dispatch" && !String(payload.inputs?.command ?? "").trim());
  const manualCommand = String(payload.inputs?.command ?? "").trim().replace(/^\/maintainer-agent(?:\s+|$)/, "");
  const discoveryCommand = value => !/^(?:approve|fix|discuss|snooze|unsnooze)(?:\s|$)/i.test(value);
  const owns = item => item.user?.id === id && item.title.startsWith(prefix) &&
    labelsOf(item).has("maintainer-agent");
  const isFinding = item => !item.pull_request && labelsOf(item).has("agent:finding") &&
    !labelsOf(item).has("agent:activity");
  const isActivity = item => !item.pull_request && labelsOf(item).has("agent:activity") &&
    !labelsOf(item).has("agent:finding") && Boolean(activityMonth(unprefixed(item.title)));
  const sameRepo = name => typeof name === "string" && name.toLowerCase() ===
    `${context.repo.owner}/${context.repo.repo}`.toLowerCase();
  const branchIssue = pr => sameRepo(pr.head?.repo?.full_name) &&
    branchPattern.exec(pr.head.ref)?.[1];
  const count = type => writes.filter(item => item.type === type).length;
  let newFindings = 0;
  let activityCreates = 0;
  let triggerPermission;
  let verifiedCommand;
  const issueCache = new Map();
  const prCache = new Map();
  const issue = number => {
    if (!issueCache.has(number)) issueCache.set(number, api.issue(number));
    return issueCache.get(number);
  };
  const pull = number => {
    if (!prCache.has(number)) prCache.set(number, api.pull(number));
    return prCache.get(number);
  };

  async function requireLiveCommand() {
    assert(triggerNumber && /^\/maintainer-agent(?:\s|$)/.test(command) &&
      payload.action === "created" && positiveInt(payload.comment?.id), "no eligible command event");
    verifiedCommand ??= api.comment(payload.comment.id);
    const comment = await verifiedCommand;
    assert(comment.user?.type === "User" && comment.user.id !== id,
      "command requires a human other than the publisher");
    assert(comment.user?.id && comment.user.id === payload.comment.user?.id &&
      comment.body === payload.comment.body && comment.issue_url === (await issue(triggerNumber)).url &&
      comment.created_at === comment.updated_at, "triggering comment changed or is not on this thread");
    triggerPermission ??= api.permission(comment.user.login);
    assert(["admin", "maintain", "write"].includes(await triggerPermission), "comment author lacks write access");
  }

  async function requireApproval() {
    assert(triggerNumber && !payload.issue?.pull_request && payload.comment?.body === "/maintainer-agent approve",
      "PR and approval state changes require /maintainer-agent approve on the finding");
    await requireLiveCommand();
    const finding = await issue(triggerNumber);
    const labels = labelsOf(finding);
    assert(!labels.has(waitingForTag), "finding is waiting for a published SDK tag");
    assert(owns(finding) && isFinding(finding) && finding.state === "open" &&
      !labels.has(snoozeLabel) &&
      ["agent:awaiting-maintainer", "agent:approved", "agent:blocked"].some(label => labels.has(label)),
    "finding is not owned by the agent and eligible for approval; unsnooze it first if needed");
    await requirePreviewOnPinnedSDK(finding, api);
    await requireClaim();
  }

  const snoozeCommand = /^\/maintainer-agent snooze (\d{4}-\d{2}-\d{2})$/.exec(command);
  const malformedSnooze = /^\/maintainer-agent snooze(?:\s|$)/.test(command) && !snoozeCommand;
  const unsnoozeCommand = command === "/maintainer-agent unsnooze";
  const malformedUnsnooze = /^\/maintainer-agent unsnooze(?:\s|$)/.test(command) && !unsnoozeCommand;
  if (snoozeCommand || unsnoozeCommand || malformedSnooze || malformedUnsnooze) {
    await requireLiveCommand();
    assert(!payload.issue?.pull_request, "snooze commands are only available on finding issues");
    const finding = await issue(triggerNumber);
    const labels = labelsOf(finding);
    assert(owns(finding) && isFinding(finding), "snooze commands require an agent-owned finding");
    const comments = await api.issueComments(triggerNumber);
    if (preflight && comments.some(entry => entry.user?.id === id &&
      entry.body?.split(/\r?\n/).includes(commandReceipt(payload.comment.id, context.repo, triggerNumber)))) return { replay: true };
    const notice = message => ({ snoozeNotice: {
      type: "add_comment", item_number: triggerNumber,
      output_id: `so_${crypto.randomBytes(9).toString("base64url")}`,
      body: `${message}\n\nNo labels or snooze dates were changed.`,
    } });
    const previous = latestSnoozeAction(comments, publisherID);
    const receiptPrefix = commandReceipt("", context.repo, triggerNumber);
    if (preflight && previous?.comment.body.split(/\r?\n/).some(line =>
      line.startsWith(receiptPrefix) && positiveInt(line.slice(receiptPrefix.length)) &&
      Number(line.slice(receiptPrefix.length)) > payload.comment.id)) {
      return notice("A newer snooze or resume command has already been handled. This older command was not replayed.");
    }
    if (finding.state !== "open") return notice("This finding is closed. Snooze commands do not reopen findings.");
    if (malformedSnooze) return notice("Use `/maintainer-agent snooze YYYY-MM-DD` with a valid future UTC date.");
    if (malformedUnsnooze) return notice("Use `/maintainer-agent unsnooze` with no extra arguments.");
    if (labels.has("agent:approved") || labels.has("agent:blocked") || labels.has(waitingForTag)) {
      return notice("Approved, blocked, or SDK-preview findings cannot use snooze commands.");
    }
    if (labels.has(snoozeLabel)) {
      assert(!labels.has(waitingLabel) && previous?.action === "snoozed",
        "snoozed finding has inconsistent labels or no publisher-authored snooze record");
    }
    assert(previous?.action !== "snoozed" || labels.has(snoozeLabel),
      "publisher-authored snooze record does not match finding labels; retry the interrupted command");
    let expected;
    let expectedConfirmation;
    if (snoozeCommand) {
      const date = snoozeCommand[1];
      if (!validDate(date) || date <= today) {
        return notice(`Choose a valid future UTC date after ${today}: \`/maintainer-agent snooze YYYY-MM-DD\`.`);
      }
      if (labels.has(snoozeLabel)) {
        return notice(`This finding is already snoozed until ${previous.date} (UTC). ` +
          "To change the date, post `/maintainer-agent unsnooze` first, then a new snooze command.");
      }
      if (!labels.has(waitingLabel)) {
        return notice("Only an active finding awaiting approval can be snoozed.");
      }
      expected = [
        { type: "add_labels", labels: [snoozeLabel] },
        { type: "remove_labels", labels: [waitingLabel] },
      ];
      expectedConfirmation = `${snoozedConfirmation(date)}\n\n${snoozedMarker(date)}`;
    } else {
      if (!labels.has(snoozeLabel)) return notice("This finding is not snoozed; there is nothing to resume.");
      expected = [
        { type: "remove_labels", labels: [snoozeLabel] },
        { type: "add_labels", labels: [waitingLabel] },
      ];
      expectedConfirmation = `${unsnoozedConfirmation}\n\n${unsnoozedMarker}`;
    }

    assert(writes.length === 3, "snooze state changes must include exactly two label changes and one confirmation comment");
    for (const change of expected) {
      assert(writes.filter(item => item.type === change.type && Number(item.item_number) === triggerNumber &&
        JSON.stringify(item.labels) === JSON.stringify(change.labels)).length === 1,
      `snooze state change must ${change.type === "add_labels" ? "add" : "remove"} ${change.labels[0]}`);
    }
    const confirmation = writes.find(item => item.type === "add_comment");
    const targets = [confirmation?.item_number, confirmation?.pr_number, confirmation?.pr].filter(value => value !== undefined);
    assert(confirmation && targets.length <= 1 &&
      (!targets.length || Number(targets[0]) === triggerNumber) &&
      confirmation.body === expectedConfirmation,
    "snooze state changes need a confirmation comment with the publisher-owned state marker");
    return;
  }

  for (const item of writes) {
    assert(![item.title, item.body].some(value =>
      typeof value === "string" && /^Command handled: https:\/\/github\.com\//m.test(value)),
    "publisher-owned command receipts cannot be supplied by the agent");
    assert(![item.title, item.body].some(value =>
      typeof value === "string" && (/<!--\s*maintainer-agent-(?:snooze|unsnoozed|reactivated)\b/.test(value) ||
        /^Snoozed until \d{4}-\d{2}-\d{2} \(UTC\)\. This issue remains open and won't be offered for approval until then\.$/m.test(value) ||
        value.split(/\r?\n/).includes(unsnoozedConfirmation))),
    "publisher-owned snooze state markers cannot be supplied by the agent");
  }

  async function requireClaim() {
    const marker = attemptKey(payload.comment.id, approvalRun);
    assert(approvalRun && (await api.issueComments(triggerNumber)).some(entry =>
      entry.user?.id === id && entry.body === marker), "approval was not claimed by this run attempt");
  }

  const discussion = context.eventName === "issue_comment" && isDiscussion(payload.comment?.body);
  if (discussionOnly || discussion) {
    assert(discussionOnly && discussion && !payload.issue?.pull_request, "discussion requires the discussion workflow on an issue");
    assert(writes.length === 1 && writes[0].type === "add_comment",
      "discussion may only post one reply");
    const reply = writes[0];
    assert(reply.pr_number === undefined && reply.pr === undefined &&
      (reply.item_number === undefined || (positiveInt(reply.item_number) && Number(reply.item_number) === triggerNumber)),
    "discussion reply must target the triggering finding");
    await requireLiveCommand();
    const question = await verifiedCommand;
    assert(question.id === payload.comment.id && question.user.type === "User" && question.user.id !== id,
      "discussion requires a human other than the publisher");
    const finding = await issue(triggerNumber);
    const labels = labelsOf(finding);
    assert(owns(finding) && isFinding(finding), "discussion requires an agent-owned finding");
    if (preflight && (await api.issueComments(triggerNumber)).some(entry =>
      entry.user?.id === id && entry.body?.split(/\r?\n/).includes(commandReceipt(question.id, context.repo, triggerNumber)))) {
      return { answered: true };
    }
    if (preflight && !command.replace(/^\/maintainer-agent discuss(?:\s|$)/, "").trim()) {
      return { blocked: "Add a question after `/maintainer-agent discuss`, then post it as a new comment." };
    }
    const eligible = finding.state === "open" &&
      !labels.has("agent:approved") && !labels.has("agent:blocked") &&
      (labels.has(snoozeLabel) ? !labels.has(waitingLabel) : labels.has(waitingLabel));
    if (preflight && !eligible) {
      return { blocked: "Discussion needs an open finding awaiting approval or snoozed. No implementation was started." };
    }
    assert(eligible, "discussion needs an open agent finding that is awaiting approval or snoozed");
    const header = discussionReplyHeader(question.id, context.repo, triggerNumber);
    const headers = [header, legacyDiscussionReplyHeader(question.id)].map(value => value.trimEnd());
    const alreadyAnswered = (await api.issueComments(triggerNumber)).some(comment =>
      comment.user?.id === id && typeof comment.body === "string" && headers.includes(comment.body.split(/\r?\n/, 1)[0]));
    if (preflight && alreadyAnswered) return { answered: true };
    assert(!alreadyAnswered, "this discussion question already has a reply");
    openQuestions(reply.body);
    const nextStep = labels.has(snoozeLabel)
      ? "This finding is snoozed. To resume early, post `/maintainer-agent unsnooze`, then post a separate " +
        "`/maintainer-agent approve` when ready. Otherwise, wait for scheduled reactivation before approving."
      : "When ready, post `/maintainer-agent approve` as a new, separate comment.";
    return { reply, header, nextStep: `> **Next step:** ${nextStep} Resolve any open questions below before approving.\n\n` };
  }

  assert(count("create_pull_request") <= 1, "at most one PR can be created per run");
  const findingKeys = new Set();
  for (const item of writes) {
    switch (item.type) {
      case "create_issue": {
        assert(typeof item.title === "string" && Array.isArray(item.labels), "new issue needs a title and labels");
        const title = unprefixed(item.title);
        const labels = new Set(item.labels);
        if (labels.has("agent:activity")) {
          assert(scheduled && activityMonth(title) === month && labels.size === 1,
            "only one correctly labelled activity issue for this month is allowed in scheduled mode");
          activityCreates++;
          break;
        }
        const manualDiscovery = context.eventName === "workflow_dispatch" && discoveryCommand(manualCommand);
        const issueDiscovery = context.eventName === "issue_comment" && !payload.issue?.pull_request &&
          /^\/maintainer-agent(?:\s|$)/.test(command) &&
          discoveryCommand(command.replace(/^\/maintainer-agent(?:\s+|$)/, ""));
        assert(scheduled || manualDiscovery || issueDiscovery, "new findings require a discovery run");
        if (issueDiscovery) await requireLiveCommand();
        const kind = [...kinds.keys()].find(value => labels.has(value));
        const priority = kind === "sdk-v9" ? "P2" : "P1";
        assert(!labels.has(waitingForTag) && !previewCommit(item.body), "new SDK preview findings are disabled; use published SDK tags only");
        assert(kind && labels.size === 4 && labels.has("agent:finding") &&
          labels.has("agent:awaiting-maintainer") && labels.has(kinds.get(kind)) &&
          title.startsWith(`${priority} ${kind}: `) && title.slice(`${priority} ${kind}: `.length).trim(),
        "new findings must have the expected title and finding, waiting, priority, and kind labels");
        const key = findingKey(item.body);
        assert(key && key.startsWith(`${priority.toLowerCase()}:`) && !findingKeys.has(key),
          "each finding needs a distinct priority-matched Finding key");
        if (key === upgradeKey) {
          assert(kind === "sdk-v9" &&
            /^SDK upgrade target: v9\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\r?$/m.test(item.body),
          "the shared SDK upgrade finding requires a released v9 target and cannot be a preview");
        }
        findingKeys.add(key);
        newFindings++;
        break;
      }
      case "create_pull_request": {
        await requireApproval();
        const match = typeof item.branch === "string" && branchPattern.exec(item.branch);
        assert(match && match[1] === String(triggerNumber), "PR branch must belong to the approved finding");
        assert(item.branch.endsWith(attemptSuffix(payload.comment.id)), "PR branch must include this approval comment ID");
        assert(item.base === undefined || item.base === payload.repository?.default_branch,
          "PR base must be the repository default branch");
        assert(item.draft === undefined || item.draft === true, "PR must be a draft");
        assert(item.labels === undefined || (Array.isArray(item.labels) && item.labels.every(label => label === "maintainer-agent")),
          "PR cannot add other labels");
        assert(typeof item.body === "string" &&
          item.body.split(/\r?\n/).some(line => line.trim() === `Closes #${triggerNumber}`),
        "PR must link to the approved finding");
        assert(!markdownSections(item.body, 2).some(entry => entry.title === "Maintainer options"),
          'PR body cannot supply the publisher-owned "Maintainer options" section');
        break;
      }
      case "update_pull_request": {
        // Target and content are checked by validateFixOutputs, which drops an invalid update.
        assert(command === "/maintainer-agent fix" && payload.issue?.pull_request,
          "PR description updates require /maintainer-agent fix on the PR");
        await requireLiveCommand();
        const pr = await pull(triggerNumber);
        assert(owns(pr) && branchIssue(pr) && pr.state === "open",
          "description update target is not an open agent PR");
        break;
      }
      case "reply_to_pull_request_review_comment": {
        assert(command === "/maintainer-agent fix" && payload.issue?.pull_request,
          "review replies require /maintainer-agent fix on the PR");
        await requireLiveCommand();
        break;
      }
      case "update_issue":
      case "close_issue": {
        assert(scheduled && positiveInt(item.issue_number), "activity changes need a specific issue in scheduled mode");
        const target = await issue(Number(item.issue_number));
        assert(owns(target) && isActivity(target) && target.state === "open", "target is not an open agent activity issue");
        const targetMonth = activityMonth(unprefixed(target.title));
        if (item.type === "update_issue") {
          assert(targetMonth === month && (item.title === undefined || unprefixed(item.title) === unprefixed(target.title)),
            "only this month's activity issue may be updated without renaming it");
        } else {
          assert(targetMonth < month, "only an older activity issue may be closed");
        }
        break;
      }
      case "add_labels":
      case "remove_labels":
        if (item.type === "remove_labels" && Array.isArray(item.labels) && item.labels.includes(waitingForTag)) {
          assert(false, "legacy SDK previews remain blocked; automatic promotion is disabled");
        }
        await requireApproval();
        assert(positiveInt(item.item_number) && Number(item.item_number) === triggerNumber,
          "label changes must target the approved finding");
        assert(item.type === "add_labels" && !count("create_pull_request") &&
          Array.isArray(item.labels) && item.labels.length === 1 && item.labels[0] === "agent:blocked",
        "label changes are not allowed on this target");
        break;
      case "add_comment": {
        const targets = [item.item_number, item.pr_number, item.pr].filter(value => value !== undefined);
        assert(targets.length <= 1 && (targets.length ? positiveInt(targets[0]) : triggerNumber),
          "comment must target a single issue or PR");
        const number = targets.length ? Number(targets[0]) : triggerNumber;
        if (command === "/maintainer-agent approve" && !payload.issue?.pull_request) {
          await requireLiveCommand();
          await requireClaim();
          assert(number === triggerNumber && count("add_comment") === 1 && !count("create_pull_request"),
            "approval clarification must be one comment on the finding without a PR");
          const questions = openQuestions(item.body);
          assert(!questions.length || writes.length === 1,
            "approval questions must stop without label changes or other writes");
        }
        const target = await issue(number);
        if (command === "/maintainer-agent approve") {
          assert(owns(target) && isFinding(target), "approval clarification must target the agent finding");
        }
        assert((!item.pr_number && !item.pr) || target.pull_request, "comment PR field must identify a PR");
        if (number === triggerNumber) {
          await requireLiveCommand();
        } else if (target.pull_request) {
          const pr = await pull(number);
          assert(owns(pr) && branchIssue(pr), "comment target is not an agent PR");
        } else {
          assert(owns(target) && (isFinding(target) || isActivity(target)), "comment target is not an agent issue");
          assert(!labelsOf(target).has(waitingForTag), "discovery must leave legacy SDK preview records untouched");
        }
        break;
      }
      case "push_to_pull_request_branch": {
        assert(triggerNumber && payload.issue?.pull_request && command === "/maintainer-agent fix" &&
          positiveInt(item.pull_request_number) && Number(item.pull_request_number) === triggerNumber,
        "branch pushes require /maintainer-agent fix on the target PR");
        assert(item.repo === undefined || sameRepo(item.repo), "push repository must be the current repository");
        await requireLiveCommand();
        const pr = await pull(triggerNumber);
        assert(owns(pr) && branchIssue(pr) && pr.state === "open" &&
          (item.branch === undefined || item.branch === pr.head.ref), "push target is not an open agent PR branch");
        if (fixContext) {
          assert(pr.head.sha === fixContext.pr.headSha,
            "PR head changed after the fix snapshot; post a new /maintainer-agent fix comment");
        }
        break;
      }
    }
  }
  assert(newFindings <= 3, "at most three new findings per run");
  if (newFindings) {
    const waiting = (await api.openIssues("agent:finding,agent:awaiting-maintainer")).filter(item => !item.pull_request);
    const previews = waiting.filter(item => labelsOf(item).has(waitingForTag));
    const actionable = waiting.length - previews.length;
    assert(actionable + newFindings <= 10,
      "new findings would exceed ten actionable waiting findings");
  }
  if (newFindings) {
    const existing = await api.allFindings();
    const findings = existing.filter(item => owns(item) && isFinding(item));
    for (const item of writes.filter(item => item.type === "create_issue" && !item.labels.includes("agent:activity"))) {
      const matches = findings.filter(existingItem => findingKey(existingItem.body) === findingKey(item.body));
      assert(!matches.some(existingItem => existingItem.state === "open"), "an open finding with this key already exists");
      const closed = matches.filter(existingItem => existingItem.state === "closed");
      if (closed.length) {
        const latest = Math.max(...closed.map(existingItem => existingItem.number));
        assert(new RegExp(`^Previous finding: #${latest}\\r?$`, "m").test(item.body) &&
          /^Recurrence: \S.+$/m.test(item.body),
        `a recurrence must reference previous finding #${latest} and explain the current evidence`);
      }
    }
  }
  assert(activityCreates <= 1, "at most one monthly activity issue per run");
  if (activityCreates) {
    const open = await api.openIssues("agent:activity");
    assert(!open.some(item => owns(item) && isActivity(item) && activityMonth(unprefixed(item.title)) === month),
      "this month's activity issue already exists");
  }
  const fix = await validateFixOutputs({ writes, context, api, fixContext, publisherID });
  if (count("create_pull_request")) {
    const allPRs = await api.allPulls();
    assert(allPRs.filter(pr => pr.state === "open" &&
      (branchIssue(pr) || (pr.user?.id === id && labelsOf(pr).has("maintainer-agent")))).length < 5,
    "creating a PR would exceed five open agent PRs");
    assert(!allPRs.some(pr => branchIssue(pr) === String(triggerNumber)), "a PR already exists for the finding");
    const refs = await api.findingRefs(triggerNumber);
    const branch = writes.find(item => item.type === "create_pull_request").branch;
    assert(!refs.some(ref => ref.ref === `refs/heads/${branch}`), "this approval branch already exists");
  }
  return fix ? { fix } : undefined;
}

function githubAPI(github, repo) {
  const api = github.rest;
  const data = async request => (await request).data;
  return {
    issue: number => data(api.issues.get({ ...repo, issue_number: number })),
    pull: number => data(api.pulls.get({ ...repo, pull_number: number })),
    comment: id => data(api.issues.getComment({ ...repo, comment_id: id })),
    issueComments: number => github.paginate(api.issues.listComments, { ...repo, issue_number: number, per_page: 100 }),
    permission: async username => (await data(api.repos.getCollaboratorPermissionLevel({ ...repo, username }))).permission,
    // REST updated_at also moves on labels and comments; lastEditedAt is body-only and renames are title-only.
    findingEdits: async number => {
      const result = await github.graphql(`query($owner: String!, $repo: String!, $number: Int!) {
        repository(owner: $owner, name: $repo) { issue(number: $number) {
          lastEditedAt
          timelineItems(itemTypes: [RENAMED_TITLE_EVENT], last: 1) { nodes { ... on RenamedTitleEvent { createdAt } } }
        } }
      }`, { owner: repo.owner, repo: repo.repo, number });
      const issue = result?.repository?.issue;
      assert(issue && Array.isArray(issue.timelineItems?.nodes), "cannot read the finding edit history");
      return { bodyEditedAt: issue.lastEditedAt ?? null, titleEditedAt: issue.timelineItems.nodes.at(-1)?.createdAt ?? null };
    },
    currentSDK: async () => {
      const { default_branch: branch } = await data(api.repos.get(repo));
      assert(typeof branch === "string" && branch, "cannot resolve the target branch");
      const { commit } = await data(api.repos.getBranch({ ...repo, branch }));
      assert(/^[a-f0-9]{40}$/.test(commit?.sha ?? ""), "cannot resolve the target branch commit");
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-sdk-"));
      try {
        for (const file of ["go.mod", "go.sum"]) {
          const entry = await data(api.repos.getContent({ ...repo, path: file, ref: commit.sha }));
          assert(!Array.isArray(entry) && entry.type === "file" && entry.encoding === "base64" &&
            typeof entry.content === "string", `cannot read target branch ${file}`);
          fs.writeFileSync(path.join(dir, file), Buffer.from(entry.content, "base64"));
        }
        const metadata = JSON.parse(execFileSync("go", ["list", "-m", "-json", "github.com/UpCloudLtd/upcloud-go-api/v9"], {
          cwd: dir, encoding: "utf8", timeout: 30000,
          env: { ...process.env, GOWORK: "off", GOFLAGS: "-mod=readonly" },
        }));
        assert(metadata.Path === "github.com/UpCloudLtd/upcloud-go-api/v9" &&
          !metadata.Replace && typeof metadata.Version === "string", "cannot resolve the target branch SDK");
        return metadata.Version;
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    openIssues: labels => github.paginate(api.issues.listForRepo, { ...repo, state: "open", labels, per_page: 100 }),
    allFindings: () => github.paginate(api.issues.listForRepo, { ...repo, state: "all", labels: "agent:finding", per_page: 100 }),
    tagContains: async (commit, tag) => {
      const ref = `refs/tags/${tag}`;
      const refs = execFileSync("git", ["ls-remote", "https://github.com/UpCloudLtd/upcloud-go-api.git", ref, `${ref}^{}`],
        { encoding: "utf8", timeout: 30000 }).trim().split("\n").map(line => line.split("\t"));
      const sha = (refs.find(([, name]) => name === `${ref}^{}`) ?? refs.find(([, name]) => name === ref))?.[0];
      if (!sha || !/^[a-f0-9]{40}$/.test(sha)) return false;
      if (sha === commit) return true;
      const response = await fetch(`https://api.github.com/repos/UpCloudLtd/upcloud-go-api/compare/${commit}...${sha}`,
        { signal: AbortSignal.timeout(30000) });
      assert(response.ok, `could not compare SDK commits (GitHub HTTP ${response.status})`);
      return (await response.json()).status === "ahead";
    },
    allPulls: () => github.paginate(api.pulls.list, { ...repo, state: "all", per_page: 100 }),
    activityStatistics: async (publisherID, months, capturedAt, reportToday = capturedAt.slice(0, 10)) => {
      const issues = await github.paginate(api.issues.listForRepo, {
        ...repo, state: "all", labels: "agent:finding", per_page: 100,
      });
      const pulls = await github.paginate(api.pulls.list, { ...repo, state: "all", per_page: 100 });
      return new Map(months.map(month => {
        const stats = calculate({ issues, pulls, publisherID, repo: `${repo.owner}/${repo.repo}`,
          today: reportToday, month });
        return [month, render(stats, capturedAt)];
      }));
    },
    updateActivityBody: (number, body) => data(api.issues.update({ ...repo, issue_number: number, body })),
    findingRefs: async number => {
      const refs = await data(api.git.listMatchingRefs({ ...repo, ref: `heads/agent/${number}-` }));
      assert(Array.isArray(refs), "could not verify existing finding branches");
      return refs;
    },
    postIssueComment: (number, body) => data(api.issues.createComment({ ...repo, issue_number: number, body })),
    addIssueLabel: (number, label) => data(api.issues.addLabels({ ...repo, issue_number: number, labels: [label] })),
    removeIssueLabel: (number, label) => data(api.issues.removeLabel({ ...repo, issue_number: number, name: label })),
  };
}

function belongsToFinding(pr, context, number) {
  const { owner, repo } = context.repo;
  return pr.head?.repo?.full_name?.toLowerCase() === `${owner}/${repo}`.toLowerCase() &&
    branchPattern.exec(pr.head.ref)?.[1] === String(number);
}

async function approvalLifecycle({ context, api, publisherID, approvalRun, finish = false, publicationFailed = false,
  beforeClaim = async () => {}, afterClaim = () => {} }) {
  const { payload } = context;
  const number = payload.issue?.number;
  const event = payload.comment;
  assert(context.eventName === "issue_comment" && payload.action === "created" && !payload.issue?.pull_request &&
    positiveInt(number) && positiveInt(event?.id) && event.body === "/maintainer-agent approve",
  "expected a new, exact approval on a finding");
  assert(positiveInt(publisherID) && /^[1-9]\d*:1$/.test(approvalRun), "invalid approval run or publisher identity");
  const id = Number(publisherID);
  const finding = await api.issue(number);
  const labels = labelsOf(finding);
  assert(!finding.pull_request && finding.user?.id === id && finding.title.startsWith(prefix) &&
    labels.has("maintainer-agent") && labels.has("agent:finding") && !labels.has("agent:activity"),
  "not an agent-owned finding");
  const marker = attemptKey(event.id, approvalRun);
  const comments = await api.issueComments(number);
  const previous = comments.filter(entry => entry.user?.id === id && String(entry.body).startsWith(attemptPrefix(event.id)));

  if (finish) {
    assert(previous.some(entry => entry.body === marker), "no claim for this approval run");
    const pr = (await api.allPulls()).find(item => belongsToFinding(item, context, number) &&
      item.user?.id === id && item.head.ref.endsWith(attemptSuffix(event.id)));
    if (pr?.state === "closed" && !pr.merged_at) {
      // A PR closed without merging is not a successful approval. It still blocks a second PR for this finding.
      if (finding.state === "open" && !labels.has("agent:blocked")) await api.addIssueLabel(number, "agent:blocked");
      if (labels.has("agent:approved")) await api.removeIssueLabel(number, "agent:approved");
      const notice = `Draft PR #${pr.number} for approval comment ID ${event.id} was closed without merging. ` +
        "Reopen it to continue, or close this finding.";
      if (!comments.some(entry => entry.user?.id === id && entry.body === notice)) {
        await api.postIssueComment(number, notice);
      }
      return undefined;
    }
    if (pr) {
      if (!labels.has("agent:approved")) await api.addIssueLabel(number, "agent:approved");
      for (const label of ["agent:awaiting-maintainer", "agent:blocked"]) {
        if (labels.has(label)) await api.removeIssueLabel(number, label);
      }
      const notice = `Published draft PR #${pr.number} for approval comment ID ${event.id}.`;
      if (!comments.some(entry => entry.user?.id === id && entry.body === notice)) {
        await api.postIssueComment(number, notice);
      }
    } else if (publicationFailed && finding.state === "open" && !labels.has("agent:blocked")) {
      await api.addIssueLabel(number, "agent:blocked");
    }
    return pr?.number;
  }

  const comment = await api.comment(event.id);
  assert(comment.id === event.id && comment.user?.type === "User" && comment.user.id !== id &&
    comment.user.id === event.user?.id && comment.body === event.body && comment.issue_url === finding.url &&
    comment.created_at === comment.updated_at &&
    ["admin", "maintain", "write"].includes(await api.permission(comment.user.login)),
  "approval comment is no longer eligible");
  if (labels.has(snoozeLabel)) {
    const notice = "This finding is snoozed. Post `/maintainer-agent unsnooze` first, then post a new `/maintainer-agent approve` if you want implementation to start.";
    if (!comments.some(entry => entry.user?.id === id && entry.body === notice)) {
      await api.postIssueComment(number, notice);
    }
    throw new Error("finding is snoozed; unsnooze it before approval");
  }
  assert(finding.state === "open" && !labels.has(waitingForTag) && !labels.has(snoozeLabel) &&
    ["agent:awaiting-maintainer", "agent:approved", "agent:blocked"].some(label => labels.has(label)),
  "finding is not eligible for approval (check its state, snooze, and SDK tag)");
  await requirePreviewOnPinnedSDK(finding, api);
  assert(!previous.length, "approval comment already used; post a fresh approval to retry");
  assert(!(await api.allPulls()).some(pr => belongsToFinding(pr, context, number)), "a PR already exists for the finding");
  const design = await buildApprovalDesign({ context, api, publisherID: id, finding, approval: comment, comments });
  await beforeClaim();
  const recorded = await api.postIssueComment(number, marker);
  assert(recorded.user?.id === id && recorded.body === marker, "approval claim was not published by the configured account");
  // From here on, a failure leaves this approval used; the workflow's recovery step explains that on the finding.
  afterClaim();
  if (design.blocked.length) {
    const questions = design.blocked.flatMap(item => item.questions?.length
      ? item.questions.map(question => `${question} ([context](${item.url}))`)
      : [`${item.reason} ([context](${item.url}))`]);
    const body = implementationReplyHeader(event.id, context.repo, number) +
      "Implementation has not started. Resolve the questions below, then post a new `/maintainer-agent approve`. " +
      "This approval is used; the finding's labels are unchanged.\n\n## Open questions\n\n" +
      questions.map(question => `- ${question}`).join("\n");
    const notice = await api.postIssueComment(number, body);
    assert(notice.user?.id === id && notice.body === body, "approval questions were not published by the configured account");
  }
  return design;
}

async function commandPreflight({ context, api, publisherID, today = new Date().toISOString().slice(0, 10) }) {
  const command = commandFrom(context.payload);
  const snooze = /^\/maintainer-agent (?:snooze|unsnooze)(?:\s|$)/.test(command);
  const discussion = isDiscussion(command);
  if (context.eventName === "issue_comment" && !context.payload.issue?.pull_request) {
    await reconcileFromIssueRun({ context, api, publisherID });
  }
  if (!snooze && !discussion) return { ready: true };
  assert(context.eventName === "issue_comment" && !context.payload.issue?.pull_request,
    "command preflight requires a finding issue comment");
  const number = context.payload.issue.number;
  const items = discussion
    ? [{ type: "add_comment", item_number: number, body: "## Open questions\n\nNone." }]
    : snoozeChanges(context);
  if (snooze) appendSnoozeConfirmation(items, context);
  const result = await validateBatch({
    items, context, api, publisherID, today, month: today.slice(0, 7),
    discussionOnly: discussion, preflight: true,
  });
  if (discussion && !result?.blocked && !result?.answered) return { ready: true };

  const receipt = commandReceipt(context.payload.comment.id, context.repo, number);
  const comments = await api.issueComments(number);
  const applyLabels = async paused => {
    const live = await api.issue(number);
    assert(live.state === "open", "finding closed during command handling");
    const labels = labelsOf(live);
    assert(!labels.has("agent:approved") && !labels.has("agent:blocked") && !labels.has(waitingForTag),
      "finding approval state changed during command handling");
    const add = paused ? snoozeLabel : waitingLabel;
    const remove = paused ? waitingLabel : snoozeLabel;
    if (!labels.has(add)) await api.addIssueLabel(number, add);
    if (labels.has(remove)) await api.removeIssueLabel(number, remove);
  };
  const previous = comments.find(entry => entry.user?.id === Number(publisherID) &&
    entry.body?.split(/\r?\n/).includes(receipt));
  if (result?.answered) return { ready: false };
  if (previous) {
    // Repair an interrupted transition, but never replay an old command over newer state.
    const latest = latestSnoozeAction(comments, publisherID);
    const live = await api.issue(number);
    const labels = labelsOf(live);
    if (snooze && latest?.comment.id === previous.id && live.state === "open" &&
      !labels.has("agent:approved") && !labels.has("agent:blocked") && !labels.has(waitingForTag)) {
      const paused = latest.action === "snoozed" && latest.date > today;
      await applyLabels(paused);
    }
    return { ready: false };
  }
  const reply = result?.snoozeNotice ??
    (result?.blocked ? { body: result.blocked } : items.find(item => item.type === "add_comment"));
  assert(reply && typeof reply.body === "string", "preflight did not produce a command response");
  const published = await api.postIssueComment(number, `${reply.body}\n\n${receipt}`);
  assert(published.user?.id === Number(publisherID), "command response was not published by the configured account");
  if (snooze && !result?.snoozeNotice) {
    const paused = !command.startsWith("/maintainer-agent unsnooze");
    // Persist the state comment first so a retry can recover either label write.
    await applyLabels(paused);
  }
  return { ready: false };
}

async function reconcileIssuePRState({ api, publisherID, context, issueNumber }) {
  const id = Number(publisherID);
  const finding = await api.issue(issueNumber);
  if (finding.state !== "open" || finding.pull_request || finding.user?.id !== id ||
      !finding.title.startsWith(prefix) || !labelsOf(finding).has("maintainer-agent") ||
      !labelsOf(finding).has("agent:finding") || labelsOf(finding).has("agent:activity") ||
      labelsOf(finding).has(waitingForTag)) {
    return { matched: false };
  }
  const candidates = (await api.allPulls()).filter(pr => belongsToFinding(pr, context, issueNumber) &&
    pr.user?.id === id && pr.title.startsWith(prefix) && labelsOf(pr).has("maintainer-agent"));
  if (candidates.length !== 1) return { matched: false, ambiguous: candidates.length > 1 };
  const pr = await api.pull(candidates[0].number);
  if (!belongsToFinding(pr, context, issueNumber) || pr.user?.id !== id ||
      !pr.title.startsWith(prefix) || !labelsOf(pr).has("maintainer-agent")) return { matched: false };
  if (pr.merged_at || !["open", "closed"].includes(pr.state)) {
    return { matched: true, changed: false, prState: pr.state, merged: Boolean(pr.merged_at) };
  }

  const desired = pr.state === "open" ? "agent:approved" : "agent:blocked";
  const remove = pr.state === "open"
    ? ["agent:blocked", waitingLabel, snoozeLabel]
    : ["agent:approved", waitingLabel, snoozeLabel];
  const live = await api.issue(issueNumber);
  if (live.state !== "open" || live.user?.id !== id || !live.title.startsWith(prefix) ||
      !labelsOf(live).has("agent:finding") || !labelsOf(live).has("maintainer-agent")) {
    return { matched: true, changed: false };
  }
  const labels = labelsOf(live);
  let changed = false;
  if (!labels.has(desired)) {
    await api.addIssueLabel(issueNumber, desired);
    changed = true;
  }
  for (const label of remove) {
    if (labels.has(label)) {
      await api.removeIssueLabel(issueNumber, label);
      changed = true;
    }
  }
  return { matched: true, changed, prState: pr.state, merged: Boolean(pr.merged_at) };
}

async function reconcileFromIssueRun({ context, api, publisherID }) {
  const { payload } = context;
  const event = payload.comment;
  const number = payload.issue?.number;
  if (payload.action !== "created" || !positiveInt(number) || !positiveInt(event?.id) ||
      event.user?.type !== "User" || event.user.id === Number(publisherID)) return { matched: false };
  const [comment, permission] = await Promise.all([
    api.comment(event.id), api.permission(event.user.login),
  ]);
  if (comment.body !== event.body || comment.user?.id !== event.user.id ||
      comment.created_at !== comment.updated_at ||
      comment.issue_url !== (await api.issue(number)).url ||
      !["admin", "maintain", "write"].includes(permission)) return { matched: false };
  return reconcileIssuePRState({ api, publisherID, context, issueNumber: number });
}

async function reconcileFromPullRequestRun({ context, api, publisherID }) {
  const { payload } = context;
  const event = payload.comment;
  const id = Number(publisherID);
  if (context.eventName !== "issue_comment" || !payload.issue?.pull_request || payload.action !== "created" ||
      !positiveInt(payload.issue.number) || !positiveInt(event?.id) || event.body !== "/maintainer-agent fix" ||
      event.user?.type !== "User" || event.user.id === id || !/^[1-9]\d*$/.test(String(publisherID))) {
    return { related: false, runFix: true };
  }
  const [comment, permission, pr] = await Promise.all([
    api.comment(event.id), api.permission(event.user.login), api.pull(payload.issue.number),
  ]);
  if (comment.body !== event.body || comment.user?.id !== event.user.id || comment.created_at !== comment.updated_at ||
      !["admin", "maintain", "write"].includes(permission) || !pr.head?.repo ||
      pr.head.repo.full_name?.toLowerCase() !== `${context.repo.owner}/${context.repo.repo}`.toLowerCase() ||
      pr.user?.id !== id || !pr.title.startsWith(prefix) || !labelsOf(pr).has("maintainer-agent")) {
    return { related: false, runFix: true };
  }
  const branch = branchPattern.exec(pr.head.ref ?? "");
  if (!branch) return { related: false, runFix: true };
  const findingNumber = Number(branch[1]);
  const result = await reconcileIssuePRState({ api, publisherID, context, issueNumber: findingNumber });
  const runFix = result.matched && result.prState === "open" && !result.merged;
  const skipReason = runFix ? null : result.prState === "closed" && result.merged
    ? "The agent PR is merged; skipping the fix attempt."
    : result.prState === "closed"
      ? "The agent PR is closed; its finding was reconciled and the fix attempt skipped."
      : result.ambiguous
        ? "Multiple agent PRs match this finding; skipping the fix attempt without changing labels."
        : "Could not verify an eligible open finding for this PR; skipping the fix attempt.";
  return { ...result, related: true, runFix, skipReason };
}

async function run({ github, context, env = process.env, discussionOnly = false }) {
  const capturedAt = new Date().toISOString();
  if (!env.AGENT_OUTPUT) {
    assert(!env.OUTPUT_TYPES && env.DETECTION_CONCLUSION === "skipped" &&
      env.DETECTION_SUCCESS === "true" && env.DETECTION_RAN === "false", "missing or unverified agent output");
    return;
  }
  const facts = env.AREA_FACTS ? JSON.parse(fs.readFileSync(env.AREA_FACTS, "utf8")) : null;
  const reportToday = facts?.today ?? capturedAt.slice(0, 10);
  const reportMonth = facts?.month ?? reportToday.slice(0, 7);
  const reportDate = new Date(`${reportToday}T00:00:00.000Z`);
  assert(/^\d{4}-\d{2}-\d{2}$/.test(reportToday) && Number.isFinite(reportDate.getTime()) &&
    reportDate.toISOString().slice(0, 10) === reportToday && /^\d{4}-(?:0[1-9]|1[0-2])$/.test(reportMonth) &&
    reportMonth === reportToday.slice(0, 7), "invalid trusted report date or month");
  const output = JSON.parse(fs.readFileSync(env.AGENT_OUTPUT, "utf8"));
  assert(Array.isArray(output.items), "malformed agent output");
  const fixContext = context.payload.comment?.body === "/maintainer-agent fix" && env.FIX_CONTEXT_FILE
    ? JSON.parse(fs.readFileSync(env.FIX_CONTEXT_FILE, "utf8"))
    : null;
  const clean = env.DETECTION_CONCLUSION === "success" && env.DETECTION_SUCCESS === "true" &&
    env.DETECTION_RAN === "true";
  const noOutputSkip = env.DETECTION_CONCLUSION === "skipped" && env.DETECTION_SUCCESS === "true" &&
    env.DETECTION_RAN === "false" && !env.OUTPUT_TYPES && output.items.length === 0;
  assert(clean || noOutputSkip, "safe outputs did not receive an explicit clean verdict");
  const snoozeRequest = !discussionOnly && context.eventName === "issue_comment" &&
    /^\/maintainer-agent (?:snooze|unsnooze)(?:\s|$)/.test(context.payload.comment?.body ?? "");
  if (snoozeRequest) {
    output.items = snoozeChanges(context);
  }
  const autoAddedSnoozeConfirmation = appendSnoozeConfirmation(output.items, context);
  const api = githubAPI(github, context.repo);
  const validated = await validateBatch({
    items: output.items, context, publisherID: env.PUBLISHER_ID,
    api, month: reportMonth, today: reportToday, discussionOnly,
    approvalRun: `${env.GITHUB_RUN_ID}:${env.GITHUB_RUN_ATTEMPT}`,
    fixContext,
  });
  let changed = appendFindingActions(output.items, context.repo) || autoAddedSnoozeConfirmation;
  if (validated?.snoozeNotice) {
    output.items = [validated.snoozeNotice];
    changed = true;
  }
  const discussion = validated?.reply ? validated : null;
  if (discussion) {
    // Keep the question link first for duplicate detection.
    discussion.reply.body = discussion.header + discussion.nextStep + discussion.reply.body;
    changed = true;
  }
  if (context.eventName === "issue_comment" && !context.payload.issue?.pull_request &&
      context.payload.comment?.body === "/maintainer-agent approve") {
    for (const item of output.items.filter(item => item.type === "add_comment")) {
      item.body = implementationReplyHeader(context.payload.comment.id, context.repo, context.payload.issue.number) + item.body;
      changed = true;
    }
    for (const item of output.items.filter(item => item.type === "create_pull_request")) {
      const format = pullRequestFormat(item.body);
      if (format.problem) console.warn(`PR description format problem: ${format.problem}`);
      item.body = pullRequestPreamble(context, format) + addMaintainerOptions(item.body);
      changed = true;
    }
  }
  if (validated?.fix) {
    const { drop, notes, result, add } = validated.fix;
    output.items = output.items.filter(item => !drop.has(item));
    if (add) output.items.push(add);
    if (notes.length) {
      result.body = result.body.trimEnd() + publisherNotes(notes);
      for (const note of notes) console.warn(`Fix publisher note: ${note}`);
    }
    changed = true;
  }
  const activityWrites = output.items.filter(item => item.type === "update_issue" ||
    (item.type === "create_issue" && item.labels?.includes("agent:activity")));
  const activityClosures = output.items.filter(item => item.type === "close_issue");
  if (activityWrites.length || activityClosures.length) {
    const readArchive = async number => {
      const target = await api.issue(number);
      assert(target.user?.id === Number(env.PUBLISHER_ID) && target.title.startsWith(prefix) &&
        labelsOf(target).has("agent:activity") && !labelsOf(target).has("agent:finding") &&
        target.state === "open", "activity archive changed before finalization");
      const month = activityMonth(unprefixed(target.title));
      assert(month && month < reportMonth, "cannot finalize the current or a future activity month");
      assert(typeof target.body === "string" &&
        target.body.split("## Activity statistics").length === 2 &&
        /^## Activity statistics\r?\n/m.test(target.body),
      "older activity issue needs exactly one statistics section before finalization");
      return { number, month, body: target.body };
    };
    const archives = [];
    for (const item of activityClosures) archives.push(await readArchive(Number(item.issue_number)));
    for (const item of activityWrites) {
      assert(item.type !== "update_issue" || item.operation === "replace",
        `activity update must use operation "replace" with the full report (got ${JSON.stringify(item.operation)})`);
      assert(typeof item.body === "string" && item.body.split(statisticsMarker).length === 2 &&
        item.body.split("## Activity statistics").length === 2 &&
        new RegExp(`^## Activity statistics\\r?\\n(?:[ \\t]*\\r?\\n)*${statisticsMarker}\\r?$`, "m").test(item.body),
      "activity issue must contain exactly one statistics marker under its statistics heading");
      assert(item.body.split("## Discovery coverage").length === 2,
        "activity issue must contain exactly one Discovery coverage section");
      const coverage = item.body.split(/## Discovery coverage\r?\n/)[1]?.split(/^## /m)[0] ?? "";
      for (const pass of ["Upstream P1", "Existing parity P1", "Tagged P2"]) {
        const lines = coverage.split(/\r?\n/).filter(line => line.startsWith(`${pass}:`));
        assert(lines.length === 1 &&
          new RegExp(`^${pass}: (?:checked|unavailable|capacity-limited|incomplete) - \\S.+\\r?$`).test(lines[0]),
        `activity issue must report ${pass} coverage with a result or explicit limitation`);
      }
    }
    const statistics = await api.activityStatistics(env.PUBLISHER_ID,
      [...new Set([reportMonth, ...archives.map(item => item.month)])], capturedAt, reportToday);
    for (const item of activityWrites) {
      const pruned = await pruneMaintainerChecklist(item.body, context.repo, number => api.issue(number));
      item.body = pruned.body;
      for (const entry of pruned.removed) {
        const message = `Removed a closed item from the activity maintainer checklist: ${entry}`;
        console.warn(message);
        if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `- ${message}\n`);
      }
      item.body = item.body.replace(statisticsMarker, statistics.get(reportMonth));
      assert(item.body.length <= 65000, "activity issue body exceeds the safe-output limit after inserting statistics");
    }
    // Freeze calendar-month totals before the handler closes the issue. A failure must stop closure.
    for (const archive of archives) {
      const latest = await readArchive(archive.number);
      assert(latest.month === archive.month, "activity archive month changed during statistics collection");
      const body = latest.body.replace(/(^## Activity statistics\r?\n)[\s\S]*?(?=^## |^> Generated by |^<!-- gh-aw-|(?![\s\S]))/m,
        (_, heading) => `${heading}\n${statistics.get(archive.month)}\n\n`);
      assert(body.length <= 65000, "finalized activity issue body exceeds the safe-output limit");
      const updated = await api.updateActivityBody(archive.number, body);
      assert(updated.body === body, "activity finalization did not persist the complete snapshot");
    }
    changed = true;
  }
  if (changed) {
    fs.writeFileSync(env.AGENT_OUTPUT, JSON.stringify(output));
  }
}

// Runs only after a failure in the claim job. Posts once, and only if this run's claim marker is on the finding.
async function approvalFailureNotice({ context, api, publisherID, approvalRun, runURL }) {
  const { payload } = context;
  const number = payload.issue?.number;
  const event = payload.comment;
  assert(context.eventName === "issue_comment" && !payload.issue?.pull_request && positiveInt(number) &&
    positiveInt(event?.id) && event.body === "/maintainer-agent approve", "expected an approval on a finding");
  assert(positiveInt(publisherID) && /^[1-9]\d*:1$/.test(approvalRun) &&
    /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/actions\/runs\/[1-9]\d*$/.test(runURL ?? ""),
  "invalid approval run or publisher identity");
  const id = Number(publisherID);
  const comments = await api.issueComments(number);
  if (!comments.some(entry => entry.user?.id === id && entry.body === attemptKey(event.id, approvalRun))) return false;
  // Plain text, without the implementation header or AI footer, so later design snapshots ignore it.
  const body = `[This approval](https://github.com/${context.repo.owner}/${context.repo.repo}/issues/${number}` +
    `#issuecomment-${event.id}) was claimed, but its trusted pre-implementation step failed ([workflow run](${runURL})). ` +
    "Implementation has not started and the finding's labels are unchanged. " +
    "This approval is used; post a new `/maintainer-agent approve` to retry.";
  if (comments.some(entry => entry.user?.id === id && entry.body === body)) return false;
  const notice = await api.postIssueComment(number, body);
  assert(notice.user?.id === id && notice.body === body, "approval failure notice was not published by the configured account");
  return true;
}

module.exports = {
  run, validateBatch, commandPreflight, approvalLifecycle, approvalFailureNotice, githubAPI, pruneMaintainerChecklist,
  pullRequestBody, pullRequestPreamble, addMaintainerOptions, maintainerOptions, validateFixOutputs, reconcileFromPullRequestRun,
  findingActions, appendFindingActions, appendSnoozeConfirmation,
};
