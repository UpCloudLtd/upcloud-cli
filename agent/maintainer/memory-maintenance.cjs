"use strict";

const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const marker = id => `Approval attempt for comment ID ${id}.\n\n<!-- maintainer-agent-approval-attempt:${id}:`;
const digest = approvals => crypto.createHash("sha256").update(JSON.stringify(approvals)).digest("hex");
const safeNumber = n => Number.isSafeInteger(n) && n > 0;

const legacyReason = "Legacy approval records could not be verified.";
const memoryBranch = "memory/repo-assist-memory";
// Blob value for "the memory branch did not exist when it was checked".
const noMemory = "none";
// Same value as `git hash-object`, so the agent job can confirm it uses the exact file that was checked.
const gitBlob = bytes => crypto.createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

// Reads notes.json from one commit so every check in a call sees the same bytes.
async function readMemory({ github, context }) {
  const repo = context.repo;
  let branch;
  try {
    ({ data: branch } = await github.rest.repos.getBranch({ ...repo, branch: memoryBranch }));
  } catch (error) {
    if (error.status === 404) return { blob: noMemory, data: null };
    throw error;
  }
  const commit = branch?.commit?.sha;
  if (!/^[a-f0-9]{40}$/.test(commit ?? "")) throw new Error("Could not read the memory branch commit");
  let file;
  try {
    ({ data: file } = await github.rest.repos.getContent({ ...repo, path: "notes.json", ref: commit }));
  } catch (error) {
    if (error.status === 404) return { blob: null, data: undefined };
    throw error;
  }
  if (Array.isArray(file) || file.type !== "file" || file.encoding !== "base64") return { blob: null, data: undefined };
  const bytes = Buffer.from(file.content, "base64");
  try {
    return { blob: gitBlob(bytes), data: JSON.parse(bytes.toString("utf8")) };
  } catch (error) {
    if (error instanceof SyntaxError) return { blob: gitBlob(bytes), data: undefined };
    throw error;
  }
}

function repairReasonOf({ blob, data }, inspectMemory) {
  if (blob === noMemory) return null;
  if (!Array.isArray(data?.approvals)) return legacyReason;
  const reason = inspectMemory(data);
  return reason ? String(reason) : null;
}

// inspectMemory runs before any public write, so a run that will be blocked never posts markers or claims approvals.
async function migrateLegacy({ github, context, publisherID, inspectMemory = () => null }) {
  if (!/^[1-9]\d*$/.test(publisherID ?? "")) throw new Error("Missing publisher ID for legacy approval migration");
  const repo = context.repo;
  const snapshot = await readMemory({ github, context });
  const { blob, data } = snapshot;
  if (blob === noMemory) return { digest: digest([]), repairReason: null, blob };
  const repairReason = repairReasonOf(snapshot, inspectMemory);
  if (repairReason) return { digest: "repair-required", repairReason, blob };
  const seen = new Set();
  for (const entry of data.approvals) {
    if (!safeNumber(entry.issue) || !safeNumber(entry.comment_id) || seen.has(entry.comment_id)) {
      throw new Error("Invalid or duplicate legacy approval record");
    }
    seen.add(entry.comment_id);
    const { data: issue } = await github.rest.issues.get({ ...repo, issue_number: entry.issue });
    const labels = new Set(issue.labels.map(label => typeof label === "string" ? label : label.name));
    if (issue.pull_request || issue.user?.id !== Number(publisherID) ||
        !issue.title.startsWith("[maintainer-agent] ") || !labels.has("maintainer-agent") || !labels.has("agent:finding")) {
      throw new Error(`Legacy approval ${entry.comment_id} does not belong to an agent finding`);
    }
    const comments = await github.paginate(github.rest.issues.listComments, { ...repo, issue_number: entry.issue, per_page: 100 });
    if (comments.some(comment => comment.user?.id === Number(publisherID) && comment.body?.startsWith(marker(entry.comment_id)))) continue;
    const original = comments.find(comment => comment.id === entry.comment_id);
    if (!original || original.body !== "/maintainer-agent approve" || original.user?.type !== "User") {
      throw new Error(`Cannot verify legacy approval ${entry.comment_id} on finding #${entry.issue}`);
    }
    const body = `${marker(entry.comment_id)}legacy -->`;
    const result = await github.rest.issues.createComment({ ...repo, issue_number: entry.issue, body });
    if (result.data.user?.id !== Number(publisherID) || result.data.body !== body) {
      throw new Error(`Legacy approval ${entry.comment_id} was not recorded by the publisher`);
    }
  }
  return { digest: digest(data.approvals), repairReason: null, blob };
}

const validCheckedBlob = blob => blob === noMemory || /^[a-f0-9]{40}$/.test(blob ?? "");

// Called immediately before an approval claim is posted, so the claim never relies on an earlier check alone.
async function verifyClaimMemory({ github, context, checkedBlob, inspectMemory = () => null }) {
  const retry = " This approval was not claimed; post a new /maintainer-agent approve comment";
  if (!validCheckedBlob(checkedBlob)) {
    throw new Error("The memory version checked by migrate-memory is unknown." + retry + ".");
  }
  const snapshot = await readMemory({ github, context });
  if (snapshot.blob !== checkedBlob) {
    throw new Error("Memory changed after this run checked it." + retry + " when no run is in progress.");
  }
  const reason = repairReasonOf(snapshot, inspectMemory);
  if (reason) throw new Error("Memory requires maintainer repair. " + reason + retry + " after the repair.");
}

// Called before publishing. The memory save refuses to replace a changed branch, so publishing would leave
// issues or comments that memory never records.
async function verifyUnchangedMemory({ github, context, checkedBlob }) {
  if (!validCheckedBlob(checkedBlob)) throw new Error("The memory version this run checked is unknown; nothing was published.");
  const { blob } = await readMemory({ github, context });
  if (blob !== checkedBlob) {
    throw new Error("The memory branch changed during this run; nothing was published and memory was not saved. " +
      "Run the workflow again so it starts from the newer memory.");
  }
}

function compact({ file, migratedDigest, getIssue, getPull, getOpenAgentPRs, report = message => console.warn(message), today = new Date() }) {
  if (!fs.existsSync(file)) throw new Error("Memory initialization did not create notes.json");
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Cannot compact invalid memory; repair notes.json: ${error.message}`);
  }
  if (!Array.isArray(data.approvals) || !Array.isArray(data.findings)) {
    throw new Error("Cannot compact invalid memory; approvals and findings must be arrays");
  }
  if (digest(data.approvals) !== migratedDigest) throw new Error("Memory changed after legacy approval migration");
  // A finding whose GitHub issue was closed must not stay "awaiting" in memory and reappear in maintainer checklists.
  const todayText = today.toISOString().slice(0, 10);
  for (const entry of data.findings) {
    if (!entry || typeof entry !== "object" || ["closed", "merged"].includes(entry.state) || !safeNumber(entry.issue)) continue;
    const issue = getIssue(entry.issue);
    if (issue.state !== "closed") continue;
    const merged = safeNumber(entry.pr) && Boolean(getPull(entry.pr).merged_at);
    report(`Finding #${entry.issue} (${issue.html_url}) is closed on GitHub; memory state ` +
      `${JSON.stringify(entry.state)} was updated to "${merged ? "merged" : "closed"}".`);
    entry.state = merged ? "merged" : "closed";
    entry.updated_at = todayText;
  }
  const cutoff = today.getTime() - 90 * 86400 * 1000;
  const kept = [];
  let openAgentPRs;
  for (const entry of data.findings) {
    if (!["closed", "merged"].includes(entry.state) || !safeNumber(entry.issue) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(entry.updated_at ?? "") ||
        !Number.isFinite(Date.parse(`${entry.updated_at}T00:00:00Z`)) ||
        Date.parse(`${entry.updated_at}T00:00:00Z`) >= cutoff) {
      kept.push(entry);
      continue;
    }
    const issue = getIssue(entry.issue);
    let recordedPR;
    if (entry.pr !== null && safeNumber(entry.pr)) recordedPR = getPull(entry.pr);
    openAgentPRs ??= getOpenAgentPRs();
    const related = openAgentPRs.filter(pr => pr.finding === entry.issue);
    if (recordedPR?.state === "open" && !related.some(pr => pr.number === recordedPR.number)) related.push(recordedPR);
    if (related.length) {
      report(`Finding #${entry.issue} (${issue.html_url}): retained because these PRs are still open: ` +
        `${related.map(pr => `#${pr.number} ${pr.html_url}`).join(", ")}. ` +
        "Review whether each PR still needs work or should be closed.");
    }
    if (issue.state !== "closed" || (entry.pr !== null && (!safeNumber(entry.pr) || recordedPR.state !== "closed")) ||
        related.length) {
      kept.push(entry);
    }
  }
  data.findings = kept;
  data.approvals = [];
  const json = JSON.stringify(data, null, 2) + "\n";
  if (kept.length > 150 || Buffer.byteLength(json) > 65536) {
    throw new Error("Active or recent memory exceeds its limit; no entries were discarded. Resolve it manually.");
  }
  fs.writeFileSync(file, json);
}

function recordPublication({ file, items }) {
  if (!Array.isArray(items) || items.length > 40 ||
      items.some(item => typeof item?.type !== "string" ||
        typeof item.output_id !== "string" || !/^so_[A-Za-z0-9_-]{12}$/.test(item.output_id))) {
    throw new Error("Cannot record publication: invalid safe-output requests");
  }
  const ids = items.map(item => item.output_id);
  if (new Set(ids).size !== ids.length) throw new Error("Cannot record publication: duplicate safe-output IDs");
  const memory = JSON.parse(fs.readFileSync(file, "utf8"));
  memory.publication = ids;
  fs.writeFileSync(file, JSON.stringify(memory, null, 2) + "\n");
}

if (require.main === module) {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo ?? "")) throw new Error("Invalid repository");
  const query = endpoint => JSON.parse(execFileSync("gh", ["api", `repos/${repo}/${endpoint}`], { encoding: "utf8" }));
  compact({
    file: path.join(process.env.MEMORY_DIR, "notes.json"),
    migratedDigest: process.env.MIGRATED_APPROVALS_DIGEST,
    getIssue: number => query(`issues/${number}`),
    getPull: number => query(`pulls/${number}`),
    getOpenAgentPRs: () => JSON.parse(execFileSync("gh", ["api", "--paginate", "--slurp",
      `repos/${repo}/pulls?state=open&per_page=100`], { encoding: "utf8" }))
      .flat().filter(pr => pr.head?.repo?.full_name?.toLowerCase() === repo.toLowerCase())
      .map(pr => ({ ...pr, finding: Number(/^agent\/([1-9]\d*)-/.exec(pr.head?.ref)?.[1]) }))
      .filter(pr => safeNumber(pr.finding)),
    report: message => {
      console.warn(message);
      if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${message}\n`);
    },
  });
}

module.exports = { compact, digest, gitBlob, migrateLegacy, verifyClaimMemory, verifyUnchangedMemory, recordPublication };
