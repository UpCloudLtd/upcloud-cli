"use strict";

const snoozeLabel = "agent:snoozed";
const waitingLabel = "agent:awaiting-maintainer";
const snoozedMarker = date => `<!-- maintainer-agent-snooze:${date} -->`;
const unsnoozedMarker = "<!-- maintainer-agent-unsnoozed -->";
const reactivatedMarker = date => `<!-- maintainer-agent-reactivated:${date} -->`;
const snoozedConfirmation = date =>
  `Snoozed until ${date} (UTC). This issue remains open and won't be offered for approval until then.`;
const unsnoozedConfirmation = "Snooze removed; this finding is active again and can be approved.";
const validDate = value => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? "")) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

function latestSnoozeAction(comments, publisherID) {
  const actions = [];
  for (const comment of comments) {
    if (comment.user?.id !== Number(publisherID)) continue;
    const lines = String(comment.body ?? "").split(/\r?\n/);
    const confirmation = /^Snoozed until (\d{4}-\d{2}-\d{2}) \(UTC\)\. This issue remains open and won't be offered for approval until then\.$/.exec(lines[0]);
    if (confirmation && validDate(confirmation[1])) {
      actions.push({ action: "snoozed", date: confirmation[1], comment });
    } else if (lines[0] === unsnoozedConfirmation) {
      actions.push({ action: "unsnoozed", comment });
    }
    for (const line of lines) {
      const snooze = /^<!-- maintainer-agent-snooze:(\d{4}-\d{2}-\d{2}) -->$/.exec(line);
      const reactivated = /^<!-- maintainer-agent-reactivated:(\d{4}-\d{2}-\d{2}) -->$/.exec(line);
      if (snooze && validDate(snooze[1])) actions.push({ action: "snoozed", date: snooze[1], comment });
      if (line === unsnoozedMarker) actions.push({ action: "unsnoozed", comment });
      if (reactivated && validDate(reactivated[1])) actions.push({ action: "reactivated", date: reactivated[1], comment });
    }
  }
  actions.sort((a, b) => a.comment.id - b.comment.id);
  return actions.at(-1) ?? null;
}

async function reconcileSnoozes({ api, publisherID, today = new Date().toISOString().slice(0, 10) }) {
  if (!/^[1-9]\d*$/.test(String(publisherID)) || !validDate(today)) {
    throw new Error("Invalid publisher ID or reconciliation date");
  }

  const issues = await api.openFindings();
  const changed = [];
  for (const issue of issues) {
    if (issue.state !== "open") continue;
    const labels = new Set((issue.labels ?? []).map(label => typeof label === "string" ? label : label.name));
    if (!labels.has(snoozeLabel) && !labels.has(waitingLabel)) continue;
    // A finding that is no longer snoozed may have moved on to approval or a blocked state.
    if (!labels.has(snoozeLabel) && (labels.has("agent:approved") || labels.has("agent:blocked"))) continue;
    const owned = issue.state === "open" && !issue.pull_request &&
      issue.user?.id === Number(publisherID) && issue.title?.startsWith("[maintainer-agent] ") &&
      labels.has("maintainer-agent") && labels.has("agent:finding") && !labels.has("agent:activity");
    if (!owned) {
      if (labels.has(snoozeLabel)) throw new Error(`Snoozed issue #${issue.number} is not an open agent finding`);
      continue;
    }

    const action = latestSnoozeAction(await api.issueComments(issue.number), publisherID);
    if (labels.has(snoozeLabel) && !action) {
      throw new Error(`Snoozed issue #${issue.number} has no publisher-authored snooze record`);
    }
    if (!action) continue;

    if (action.action === "snoozed") {
      if (labels.has("agent:approved") || labels.has("agent:blocked")) {
        throw new Error(`Snoozed issue #${issue.number} has conflicting approval or blocked state`);
      }
      if (action.date > today) {
        if (!labels.has(snoozeLabel)) await api.addIssueLabel(issue.number, snoozeLabel);
        if (labels.has(waitingLabel)) await api.removeIssueLabel(issue.number, waitingLabel);
        continue;
      }

      if (!labels.has(waitingLabel)) await api.addIssueLabel(issue.number, waitingLabel);
      if (labels.has(snoozeLabel)) await api.removeIssueLabel(issue.number, snoozeLabel);
      const marker = reactivatedMarker(action.date);
      const comments = await api.issueComments(issue.number);
      if (!comments.some(comment => comment.user?.id === Number(publisherID) && comment.body?.includes(marker))) {
        const body = `Snooze ended on ${action.date} (UTC); this finding is active again.\n\n${marker}`;
        await api.postIssueComment(issue.number, body);
      }
      changed.push(issue.number);
      continue;
    }

    if (labels.has("agent:approved") || labels.has("agent:blocked")) {
      throw new Error(`Snoozed issue #${issue.number} has conflicting approval or blocked state`);
    }
    if (!labels.has(waitingLabel)) await api.addIssueLabel(issue.number, waitingLabel);
    if (labels.has(snoozeLabel)) await api.removeIssueLabel(issue.number, snoozeLabel);
    if (!labels.has(waitingLabel) || labels.has(snoozeLabel)) changed.push(issue.number);
  }

  return changed;
}

async function reportFindingCapacity({ api, publisherID, maximum, repository, checkedAt = new Date().toISOString() }) {
  if (!/^[1-9]\d*$/.test(String(publisherID)) || !Number.isSafeInteger(maximum) || maximum < 1 ||
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository ?? "") ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(checkedAt) ||
      !Number.isFinite(Date.parse(checkedAt))) {
    throw new Error("Invalid publisher ID, finding limit, repository, or check time");
  }
  const findings = await api.openFindings();
  const waiting = findings.filter(issue => {
    const labels = new Set((issue.labels ?? []).map(label => typeof label === "string" ? label : label.name));
    return issue.state === "open" && !issue.pull_request && labels.has("agent:finding") &&
      labels.has(waitingLabel) && !labels.has("agent:waiting-sdk-tag");
  });
  const full = waiting.length >= maximum;
  const fullTitle = "[maintainer-agent] Finding limit reached: maintainer review needed";
  const availableTitle = "[maintainer-agent] Finding capacity available: notice";
  const title = full ? fullTitle : availableTitle;
  const open = await api.openAgentIssues();
  const notice = open.find(issue => !issue.pull_request && issue.state === "open" &&
    [fullTitle, availableTitle].includes(issue.title) && issue.user?.id === Number(publisherID) &&
    (issue.labels ?? []).some(label => (typeof label === "string" ? label : label.name) === "maintainer-agent"));
  if (!notice && !full) return { count: waiting.length, full, created: false, updated: false };

  const start = "<!-- maintainer-agent-capacity-status:start -->";
  const end = "<!-- maintainer-agent-capacity-status:end -->";
  const status = `${start}\n**Status:** ${full ? "Finding limit reached" : "Capacity available"} ` +
    `(${waiting.length}/${maximum} actionable findings waiting for review).\n\nLast checked: ${checkedAt}\n${end}`;
  if (notice) {
    const body = String(notice.body ?? "");
    const startIndex = body.indexOf(start);
    const endIndex = body.indexOf(end);
    if (startIndex < 0 || endIndex < startIndex || body.indexOf(start, startIndex + start.length) !== -1 ||
        body.indexOf(end, endIndex + end.length) !== -1) {
      return { count: waiting.length, full, created: false, updated: false,
        warning: `Capacity notice #${notice.number} has missing or invalid status markers; it was not updated. Restore the markers or close the notice.` };
    }
    await api.updateCapacityIssue(notice.number, title,
      body.slice(0, startIndex) + status + body.slice(endIndex + end.length));
    return { count: waiting.length, full, created: false, updated: true };
  }
  const body = `${status}\n\n` +
    `When the limit of ${maximum} actionable findings is reached, the agent cannot create new findings ` +
    "and discovery pauses until a slot is available.\n\n" +
    `Review the [waiting findings](https://github.com/${repository}/issues?q=is%3Aissue%20is%3Aopen%20label%3Aagent%3Afinding%20label%3Aagent%3Aawaiting-maintainer).\n\n` +
    "- Approve a finding with `/maintainer-agent approve` when its design is ready.\n" +
    "- Close a finding that should not be implemented.\n" +
    "- Temporarily pause a finding with `/maintainer-agent snooze YYYY-MM-DD` using a future UTC date.\n\n" +
    "Approval may need to finish before it frees a slot. Snoozed findings can be unsnoozed manually; " +
    "automatic reactivation requires the daily schedule. " +
    "Close this notice after the queue has room. If the limit is reached again, a new notice can be created.";
  await api.createCapacityIssue(title, body);
  return { count: waiting.length, full, created: true, updated: false };
}

function githubSnoozeAPI(github, repo) {
  const api = github.rest;
  return {
    openFindings: () => github.paginate(api.issues.listForRepo, {
      ...repo, state: "open", labels: "agent:finding", per_page: 100,
    }),
    openAgentIssues: () => github.paginate(api.issues.listForRepo, {
      ...repo, state: "open", labels: "maintainer-agent", per_page: 100,
    }),
    createCapacityIssue: (title, body) => api.issues.create({ ...repo, title, body, labels: ["maintainer-agent"] }),
    updateCapacityIssue: (number, title, body) => api.issues.update({ ...repo, issue_number: number, title, body }),
    issueComments: number => github.paginate(api.issues.listComments, {
      ...repo, issue_number: number, per_page: 100,
    }),
    addIssueLabel: (number, name) => api.issues.addLabels({ ...repo, issue_number: number, labels: [name] }),
    removeIssueLabel: (number, name) => api.issues.removeLabel({ ...repo, issue_number: number, name }),
    postIssueComment: (number, body) => api.issues.createComment({ ...repo, issue_number: number, body }),
  };
}

module.exports = {
  snoozeLabel, waitingLabel, snoozedMarker, unsnoozedMarker, reactivatedMarker,
  snoozedConfirmation, unsnoozedConfirmation, validDate, latestSnoozeAction, reconcileSnoozes, reportFindingCapacity, githubSnoozeAPI,
};
