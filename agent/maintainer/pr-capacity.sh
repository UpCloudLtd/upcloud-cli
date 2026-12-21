#!/usr/bin/env bash
set -euo pipefail

repo=${1:?usage: pr-capacity.sh OWNER/REPO PUBLISHER_ID}
publisher=${2:?publisher ID required}
[[ "$publisher" =~ ^[1-9][0-9]*$ ]] || { echo "Invalid publisher ID" >&2; exit 1; }

if ! count=$(gh api --paginate "repos/$repo/pulls?state=open&per_page=100" |
  jq -es --arg repo "$repo" --argjson publisher "$publisher" '
    if length == 0 or any(.[]; type != "array") then error("invalid pull request response") else
      [ .[][] | select(
        ((.head.repo.full_name // "" | ascii_downcase) == ($repo | ascii_downcase) and
          (.head.ref | test("^agent/[1-9][0-9]*-[a-z0-9]+(-[a-z0-9]+)*$"))) or
        (.user.id == $publisher and any(.labels[]; .name == "maintainer-agent"))
      ) ] | length
    end'); then
  echo "Could not verify available agent PR slots; refusing an incomplete count." >&2
  exit 1
fi
printf '%s\n' "$count"
