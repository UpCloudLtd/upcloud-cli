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
    if (action.action === "unsnoozed") changed.push(issue.number);
  }

  return changed;
}

function githubSnoozeAPI(github, repo) {
  const api = github.rest;
  return {
    openFindings: () => github.paginate(api.issues.listForRepo, {
      ...repo, state: "open", labels: "agent:finding", per_page: 100,
    }),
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
  snoozedConfirmation, unsnoozedConfirmation, validDate, latestSnoozeAction, reconcileSnoozes, githubSnoozeAPI,
};
