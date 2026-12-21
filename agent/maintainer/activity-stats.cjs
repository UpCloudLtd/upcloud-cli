"use strict";

const { execFileSync } = require("node:child_process");

const kinds = ["new-resource", "new-operation", "new-field", "sdk-migration", "sdk-upgrade", "other"];
const emptyKinds = () => Object.fromEntries(kinds.map(kind => [kind, 0]));
const labels = item => new Set((item.labels ?? []).map(label => typeof label === "string" ? label : label.name));
const percent = (part, total) => total ? `${(100 * part / total).toFixed(1)}%` : "n/a";

function kindOf(issue) {
  const found = labels(issue);
  if (found.has("sdk-v9")) {
    return /^Finding key: p2:sdk-v9:shared-upgrade\r?$/m.test(issue.body ?? "") ? "sdk-upgrade" : "sdk-migration";
  }
  return kinds.find(kind => found.has(kind)) ?? "other";
}

function dateOf(value, field) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value) ||
      !Number.isFinite(Date.parse(value))) throw new Error(`invalid ${field} timestamp`);
  return value.slice(0, 10);
}

function calculate({ issues, pulls, publisherID, repo, today, month = today?.slice(0, 7) }) {
  if (!Array.isArray(issues) || !Array.isArray(pulls) || !/^[1-9]\d*$/.test(String(publisherID)) ||
      !/^[^/]+\/[^/]+$/.test(repo) || !/^\d{4}-\d\d-\d\d$/.test(today) ||
      new Date(`${today}T00:00:00Z`).toISOString().slice(0, 10) !== today ||
      !/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month) || month > today.slice(0, 7)) {
    throw new Error("invalid activity statistics inputs");
  }
  const start = `${month}-01`;
  const monthStart = new Date(`${start}T00:00:00Z`);
  const monthEnd = new Date(Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth() + 1, 0))
    .toISOString().slice(0, 10);
  const finalized = month < today.slice(0, 7);
  const end = finalized ? monthEnd : today;
  const inside = date => date >= start && date <= end;
  const daily = Array.from({ length: (Date.parse(end) - Date.parse(start)) / 86400000 + 1 }, (_, n) => ({
    date: new Date(Date.parse(`${start}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10),
    findings: 0, prs: 0, merged: 0, closed_unmerged: 0,
  }));
  const byDay = new Map(daily.map(day => [day.date, day]));
  const owned = issues.filter(item => !item.pull_request && item.user?.id === Number(publisherID) &&
    labels(item).has("agent:finding"));
  const issueMap = new Map(owned.map(item => [item.number, item]));
  const created = emptyKinds();
  const open = emptyKinds();
  let createdTotal = 0, createdPreviews = 0, waitingPreviews = 0, waitingActionable = 0, blocked = 0;
  for (const issue of owned) {
    const date = dateOf(issue.created_at, "finding creation");
    const kind = kindOf(issue);
    if (inside(date)) {
      created[kind]++;
      createdTotal++;
      if (/^SDK preview commit: [a-f0-9]{40}\r?$/m.test(issue.body ?? "")) createdPreviews++;
      byDay.get(date).findings++;
    }
    if (issue.state === "open") {
      open[kind]++;
      const current = labels(issue);
      if (current.has("agent:awaiting-maintainer")) {
        if (current.has("agent:waiting-sdk-tag")) waitingPreviews++;
        else waitingActionable++;
      }
      if (current.has("agent:blocked")) blocked++;
    }
  }
  const prCreated = emptyKinds();
  let prTotal = 0, prOpen = 0, merged = 0, closed = 0;
  for (const pr of pulls) {
    const branch = /^agent\/([1-9]\d*)-[a-z0-9]+(?:-[a-z0-9]+)*$/.exec(pr.head?.ref ?? "");
    const inRepo = pr.head?.repo?.full_name?.toLowerCase() === repo.toLowerCase();
    if (pr.user?.id !== Number(publisherID) || !(branch && inRepo || labels(pr).has("maintainer-agent"))) continue;
    const issue = branch && inRepo ? issueMap.get(Number(branch[1])) : undefined;
    const kind = issue ? kindOf(issue) : "other";
    const createdDate = dateOf(pr.created_at, "PR creation");
    if (inside(createdDate)) {
      prCreated[kind]++;
      prTotal++;
      byDay.get(createdDate).prs++;
    }
    if (pr.state === "open") prOpen++;
    if (pr.merged_at && inside(dateOf(pr.merged_at, "PR merge"))) {
      merged++;
      byDay.get(pr.merged_at.slice(0, 10)).merged++;
    } else if (!pr.merged_at && pr.state === "closed" && pr.closed_at &&
      inside(dateOf(pr.closed_at, "PR close"))) {
      closed++;
      byDay.get(pr.closed_at.slice(0, 10)).closed_unmerged++;
    }
  }
  return { month, finalized, start, end, created, open, createdTotal, createdPreviews, waitingPreviews,
    waitingActionable, blocked, prCreated, prTotal, prOpen, merged, closed, daily };
}

function render(stats, capturedAt) {
  const { month, finalized, start, end, created, open, createdTotal, createdPreviews, waitingPreviews, waitingActionable,
    blocked, prCreated, prTotal, prOpen, merged, closed, daily } = stats;
  const rows = kinds.map(kind => `| ${kind} | ${created[kind]} | ${percent(created[kind], createdTotal)} | ${open[kind]} | ${prCreated[kind]} | ${percent(prCreated[kind], prTotal)} |`);
  const days = daily.map(day => `| ${day.date} | ${day.findings} | ${day.prs} | ${day.merged} | ${day.closed_unmerged} |`);
  return [
    `Snapshot: ${capturedAt} UTC. Calendar month ${month}: UTC dates ${start} through ${end}, inclusive (${finalized ? "finalized month" : "month to date"}).`,
    "Counts use the configured publisher and current labels; this snapshot precedes this run's public writes.",
    "Open/awaiting/blocked counts are repository-wide backlog at snapshot time, not events restricted to this month.",
    "", "| Finding category | Issues created (month) | Share of created issues | Open issues at snapshot | PRs created (month) | Share of created PRs |",
    "|---|---:|---:|---:|---:|---:|", ...rows,
    `| **Total** | **${createdTotal}** | **${percent(createdTotal, createdTotal)}** | **${Object.values(open).reduce((a, b) => a + b, 0)}** | **${prTotal}** | **${percent(prTotal, prTotal)}** |`,
    "", `- Created as branch previews: ${createdPreviews} of ${createdTotal} findings (${percent(createdPreviews, createdTotal)}).`,
    `- Currently awaiting a maintainer: ${waitingActionable} actionable and ${waitingPreviews} SDK previews; blocked open findings: ${blocked}.`,
    `- Open agent PRs: ${prOpen}. PRs merged in the window: ${merged}; closed without merging in the window: ${closed}.`,
    `- Merge share of PRs resolved in the window: ${percent(merged, merged + closed)} (${merged}/${merged + closed}); these PRs may have been created earlier.`,
    "", `<details><summary>Daily activity (UTC, ${month})</summary>`, "",
    "| Date | Findings created | PRs created | PRs merged | PRs closed unmerged |",
    "|---|---:|---:|---:|---:|", ...days, "", "</details>",
  ].join("\n");
}

function pages(endpoint) {
  const output = execFileSync("gh", ["api", "--paginate", "--jq", ".", endpoint], {
    encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  });
  const response = output.trim().split("\n").map(line => JSON.parse(line));
  if (!Array.isArray(response) || !response.length || response.some(page => !Array.isArray(page))) {
    throw new Error("invalid paginated GitHub response");
  }
  return response.flat();
}

if (require.main === module) {
  try {
    const [repo, publisherID, today, month] = process.argv.slice(2);
    const issues = pages(`repos/${repo}/issues?state=all&labels=agent%3Afinding&per_page=100`);
    const pulls = pages(`repos/${repo}/pulls?state=all&per_page=100`);
    const stats = calculate({ issues, pulls, publisherID, repo, today, month });
    console.log(JSON.stringify({ ...stats, markdown: render(stats, new Date().toISOString()) }));
  } catch (error) {
    console.error(`Could not calculate activity statistics: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { calculate, render };
