#!/usr/bin/env bash
set -euo pipefail

sdk=github.com/UpCloudLtd/upcloud-go-api/v9
remote=https://github.com/UpCloudLtd/upcloud-go-api.git
export GOWORK=off GOFLAGS=-mod=readonly GIT_TERMINAL_PROMPT=0

fail() { echo "SDK v9: $*" >&2; exit 1; }

refs() {
  local result
  result=$(git ls-remote "$remote" "$@") || fail "could not query upstream refs"
  printf '%s\n' "$result"
}

selected() {
  local metadata
  metadata=$(go list -m -json "$sdk") || fail "could not resolve upctl's SDK module"
  jq -e --arg sdk "$sdk" 'select(.Path == $sdk and .Replace == null and (.Version | type == "string"))' \
    <<< "$metadata" || fail "expected an unreplaced SDK v9 module"
}

case "${1:-}" in
  check)
    if [[ -d vendor ]]; then fail "cannot verify an SDK built from a vendor directory"; fi
    metadata=$(selected)
    version=$(jq -er .Version <<< "$metadata")
    [[ "$version" =~ ^v9\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || fail "$version is not a v9 tag"
    tagged=$(refs "refs/tags/$version")
    [[ -n "$tagged" ]] || fail "$version has no exact upstream tag; do not publish"
    printf 'Verified SDK v9 dependency: %s\n' "$version"
    ;;
  facts)
    out=${2:?usage: sdk-v9.sh facts OUTPUT_DIRECTORY}
    mkdir -p "$out"
    current=$(selected)
    # Go lists published versions in semantic version order, including prereleases.
    versions=$(GOPROXY=direct go list -m -versions -json "$sdk") || fail "could not list upstream SDK versions"
    tag=$(jq -r '.Versions // [] | last // ""' <<< "$versions")
    current_version=$(jq -er .Version <<< "$current")
    tag_refs=$(refs "refs/tags/$current_version" "refs/tags/$current_version^{}" \
      "refs/tags/$tag" "refs/tags/$tag^{}")
    tag_commit() {
      local version=$1 raw peeled commit
      raw=$(awk -v ref="refs/tags/$version" '$2 == ref {print $1}' <<< "$tag_refs")
      [[ -n "$raw" ]] || return 1
      peeled=$(awk -v ref="refs/tags/$version^{}" '$2 == ref {print $1}' <<< "$tag_refs")
      commit=${peeled:-$raw}
      [[ "$raw" =~ ^[0-9a-f]{40}$ && "$commit" =~ ^[0-9a-f]{40}$ ]] ||
        fail "invalid upstream tag ref for $version"
      printf '%s\n' "$commit"
    }
    pin_tagged=false
    pin_commit=""
    if awk -v ref="refs/tags/$current_version" '$2 == ref {found=1} END {exit !found}' <<< "$tag_refs"; then
      pin_commit=$(tag_commit "$current_version") || fail "could not resolve pin tag $current_version"
      pin_tagged=true
    fi
    download_tag_source() (
      local version=$1 destination=$2 expected=$3 tmp actual
      tmp=$(mktemp -d) || fail "could not create temporary directory for $version"
      trap 'rm -rf -- "$tmp"' EXIT
      git init -q "$tmp/repo" || fail "could not initialize tag checkout for $version"
      git -C "$tmp/repo" fetch -q --depth=1 --no-tags "$remote" "refs/tags/$version" ||
        fail "could not fetch published tag $version"
      actual=$(git -C "$tmp/repo" rev-parse --verify 'FETCH_HEAD^{commit}') ||
        fail "could not resolve fetched tag $version"
      [[ "$actual" == "$expected" ]] ||
        fail "fetched tag $version commit $actual differs from upstream tag commit $expected"
      git -C "$tmp/repo" checkout -q --detach "$actual" || fail "could not check out tag $version"
      [[ -f "$tmp/repo/v9/go.mod" ]] && grep -Fxq "module $sdk" "$tmp/repo/v9/go.mod" ||
        fail "tag $version does not contain the expected SDK v9 module"
      cp -r -- "$tmp/repo/v9" "$destination"
    )
    download() {
      local download_info dir origin download_error
      if ! download_info=$(go mod download -json "$sdk@$1"); then
        download_error=$(jq -r '.Error // empty' <<< "$download_info") ||
          fail "could not download $1: invalid Go download response"
        if [[ "$download_error" == "$sdk@$1 requires go >= "*"; GOTOOLCHAIN=local)" ]]; then
          echo "SDK v9: $download_error; fetching the exact published tag for source inspection" >&2
          [[ ! -e "$2" ]] || fail "source destination already exists: $2"
          download_tag_source "$1" "$2" "$3" || fail "could not obtain verified source for $1"
          download_verified=true
          return
        fi
        fail "could not download $1${download_error:+: $download_error}"
      fi
      dir=$(jq -er '.Dir | select(type == "string" and length > 0)' <<< "$download_info") ||
        fail "missing source directory for $1"
      origin=$(jq -r '.Origin.Hash // ""' <<< "$download_info")
      download_verified=false
      if [[ -n "$origin" && "$origin" != "$3" ]]; then
        fail "downloaded $1 origin $origin differs from upstream tag commit $3"
      fi
      if [[ -n "$origin" ]]; then download_verified=true; fi
      if [[ -z "$origin" ]]; then
        echo "SDK v9: downloaded $1 has no Go origin hash; verify snapshot against tag commit $3 before citing it" >&2
      fi
      [[ ! -e "$2" ]] || fail "source destination already exists: $2"
      cp -r -- "$dir" "$2"
    }
    out=$(cd "$out" && pwd)
    pin_dir=""
    pin_verified=false
    if [[ "$pin_tagged" == true ]]; then
      download "$current_version" "$out/sdk-pin" "$pin_commit"
      pin_dir="$out/sdk-pin"
      pin_verified=$download_verified
    else
      echo "SDK v9: pin $current_version is untagged; its source is unavailable for discovery or implementation" >&2
    fi
    checkpoint=null
    if [[ -n "$tag" ]]; then
      tag_sha=$(tag_commit "$tag") || fail "listed version $tag has no upstream tag"
      tag_info=$(go list -m -json "$sdk@$tag") || fail "could not resolve tagged SDK $tag"
      if [[ "$tag" != "$current_version" ]]; then
        download "$tag" "$out/sdk-tag" "$tag_sha"
        tag_dir="$out/sdk-tag"
        tag_verified=$download_verified
      else
        tag_dir="$out/sdk-pin"
        tag_verified=$pin_verified
      fi
      checkpoint=$(jq -ec --arg dir "$tag_dir" --arg version "$tag" --arg commit "$tag_sha" --argjson verified "$tag_verified" \
        'select(.Version == $version and (.Time | type == "string")) | {version: .Version, time: .Time, dir: $dir, commit: $commit, origin_verified: $verified}' <<< "$tag_info") ||
        fail "invalid metadata for tag $tag"
    fi
    update_available=false
    if [[ -n "$tag" ]]; then
      update_available=$(node -e '
      const { compareVersions } = require(process.argv[1]);
      console.log(compareVersions(process.argv[2], process.argv[3]) > 0);
    ' "$(cd -- "$(dirname -- "$0")" && pwd)/sdk-v9-no-downgrade.cjs" "$tag" "$current_version") ||
        fail "could not compare SDK versions"
    fi
    jq -en --argjson pin "$current" --argjson tag "$checkpoint" \
      --argjson tagged "$pin_tagged" --argjson update "$update_available" --arg dir "$pin_dir" --arg commit "$pin_commit" --argjson verified "$pin_verified" '
      $pin | select(.Time | type == "string") |
      {pin: {version: .Version, time: .Time, tagged: $tagged, dir: (if $tagged then $dir else null end),
             commit: (if $tagged then $commit else null end), origin_verified: $verified}, tag: $tag,
       tagged_update_available: $update}' ||
      fail "invalid SDK pin metadata"
    ;;
  *) fail "usage: sdk-v9.sh check | facts OUTPUT_DIRECTORY" ;;
esac
