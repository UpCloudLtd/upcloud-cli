#!/usr/bin/env bash
set -euo pipefail

out=${1:?usage: collect-facts.sh OUTPUT_DIRECTORY}
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
mkdir -p "$out"
out=$(cd -- "$out" && pwd)

sdk=$(bash "$root/scripts/sdk-v9.sh" facts "$out")

spec_path="$out/upcloud-openapi.json"
spec_ok=false
spec_sha=""
if curl -fsSL --max-time 120 "${SPEC_URL:?spec URL required}" -o "$spec_path"; then
  spec_ok=true
  spec_sha=$(sha256sum "$spec_path" | cut -d' ' -f1)
else
  rm -f -- "$spec_path"
fi

open_prs=$(bash "$root/agent/maintainer/pr-capacity.sh" "$GITHUB_REPOSITORY" "$PUBLISHER_ID")
if ! findings=$(gh api --paginate "repos/$GITHUB_REPOSITORY/issues?state=open&labels=agent%3Afinding%2Cagent%3Aawaiting-maintainer&per_page=100" |
  jq -es 'if length == 0 or any(.[]; type != "array") then error("invalid issue response") else
    [ .[][] | select(.pull_request == null) ] |
    {actionable: ([.[] | select(all(.labels[]; .name != "agent:waiting-sdk-tag"))] | length),
     previews: ([.[] | select(any(.labels[]; .name == "agent:waiting-sdk-tag"))] | length)}
  end'); then
  echo "Could not verify available finding slots; refusing an incomplete count." >&2
  exit 1
fi
today=$(date -u +%F)
areas=$(SPEC_DOWNLOADED="$spec_ok" TODAY="$today" node - "$root" "$spec_path" "${MEMORY_PATH:?memory path required}" \
  "${GITHUB_EVENT_NAME:?event name required}" "${RUN_COMMAND:-}" "${RUN_AREA:-}" <<'NODE'
const fs = require("node:fs");
const { facts, prepareHandoff, dropdownInstructions } = require(process.argv[2] + "/agent/maintainer/area-rotation.cjs");
const result = facts({
  root: process.argv[2],
  specPath: process.env.SPEC_DOWNLOADED === "true" ? process.argv[3] : null,
  memoryPath: process.argv[4],
  event: process.argv[5],
  command: process.argv[6],
  requestedArea: process.argv[7],
  memoryRepairRequired: process.env.MIGRATED_APPROVALS_DIGEST === "repair-required",
  memoryRepairReason: process.env.MEMORY_REPAIR_REASON,
});
if (result.mode === "repair") {
  console.error(`::warning::Memory requires maintainer repair; publication and memory changes are blocked. ${result.repair_reason}`);
}
if (result.invalid_unfinished_areas && result.mode !== "repair") {
  console.error("::warning::Memory has unfinished entries with missing or invalid area IDs; repair the original entries before saving.");
}
if (result.invalid_history_entries.length && result.mode !== "repair") {
  console.error("::warning::Memory has malformed area history entries; repair them before saving.");
}
const warning = dropdownInstructions(result.dropdown);
if (warning) console.error(`::warning::${warning.replace(/\n/g, "%0A")}`);
if (result.scheduled_area_was_missing) {
  console.error("::warning::The saved next area is no longer available; scheduled discovery will use the first available area.");
}
if (result.mode !== "repair") {
  const memory = JSON.parse(fs.readFileSync(process.argv[4], "utf8"));
  result.handoff = prepareHandoff({ memory, areaFacts: result, today: process.env.TODAY });
  fs.writeFileSync(process.argv[4], JSON.stringify(memory, null, 2) + "\n");
  if (result.handoff.baseline_blocked) console.error(`::warning::${result.handoff.baseline_blocked}`);
} else {
  result.handoff = null;
}
process.stdout.write(JSON.stringify(result));
NODE
)

jq -n \
  --argjson sdk "$sdk" \
  --argjson spec_ok "$spec_ok" --arg spec_sha "$spec_sha" --arg spec_path "$spec_path" \
  --argjson open_prs "$open_prs" --argjson max_prs "${MAX_OPEN_PRS:?PR limit required}" \
  --argjson findings "$findings" --argjson max_findings "${MAX_OPEN_FINDINGS:?finding limit required}" \
  --arg today "$today" --argjson areas "$areas" --arg memory_base "${CHECKED_MEMORY_BLOB:-}" \
  '{
    today: $today, month: $today[0:7],
    memory_base: $memory_base,
    sdk_v9: $sdk,
    spec: { downloaded: $spec_ok, sha256: $spec_sha, path: $spec_path },
    areas: $areas,
    capacity: { open_agent_prs: $open_prs, max_open_prs: $max_prs, pr_allowed: ($open_prs < $max_prs),
                open_findings: $findings.actionable, max_open_findings: $max_findings,
                open_previews: $findings.previews, max_open_previews: 0,
                new_findings_allowed: ([0, ([3, ($max_findings - $findings.actionable)] | min)] | max),
                new_previews_allowed: 0 }
  }' > "$out/facts.json"
cat "$out/facts.json"

if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  node - "$areas" >> "$GITHUB_STEP_SUMMARY" <<'NODE'
const areaFacts = JSON.parse(process.argv[2]);
const trigger = {
  scheduled: "Daily rotation",
  manual: "Manual selection (rotation unchanged)",
  command: "Command run (area selector ignored)",
  repair: "Memory repair required (rotation and publication blocked)",
}[areaFacts.mode];
const selected = areaFacts.selected?.name ?? "No area selected";
process.stdout.write(`\n## Discovery area\n- Run type: ${trigger}\n- Assigned area: ${selected}\n`);
NODE
fi
