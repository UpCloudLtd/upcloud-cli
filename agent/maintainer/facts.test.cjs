"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const root = path.join(__dirname, "../..");
const sdkTag = "v9.0.0-alpha.1";
const pin = "v9.0.0-20260101000000-aaaaaaaaaaaa";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-facts-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "source");
  fs.mkdirSync(source);
  for (const [command, contents] of Object.entries({
    gh: `
      case "$1" in
        api)
          if [[ "$*" == *"/issues?"* ]]; then
            printf '%s\\n' "\${FINDING_PAGES:-[]}"
            exit "\${FINDING_STATUS:-0}"
          fi
          printf '%s\\n' "$PAGES"; exit "\${GH_STATUS:-0}" ;;
        issue) printf '%s\\n' "$OPEN_FINDINGS" ;;
        *) exit 1 ;;
      esac`,
    curl: `
      [[ "$5" == -o ]] || exit 1
      if [[ -n "\${SPEC_BODY:-}" ]]; then printf '%s\\n' "$SPEC_BODY"; else printf '{"openapi":"3.1.0","tags":[],"paths":{}}\\n'; fi > "$6"
      exit "\${SPEC_STATUS:-0}"`,
    date: `[[ "$*" == "-u +%F" ]] && echo 2026-03-01`,
    git: `
      [[ "$*" != *refs/heads/* ]] || { echo "branch lookup forbidden" >&2; exit 1; }
      if [[ "$1" == init ]]; then mkdir -p "$3"; exit; fi
      if [[ "$1" == -C ]]; then
        case "$3" in
          fetch)
            [[ "$*" == *"refs/tags/$SDK_TAG"* ]] || { echo "non-tag fetch forbidden" >&2; exit 1; }
            exit "\${FETCH_STATUS:-0}" ;;
          rev-parse) echo "\${FETCH_HASH:-cccccccccccccccccccccccccccccccccccccccc}"; exit ;;
          checkout)
            mkdir -p "$2/v9"
            printf '%s\\n' "\${FETCH_MODULE:-module github.com/UpCloudLtd/upcloud-go-api/v9}" > "$2/v9/go.mod"
            exit ;;
          *) exit 1 ;;
        esac
      fi
      if [[ "$*" == *refs/tags/v9.0.0-alpha.1* ]]; then
        if [[ "$TAG_REFS" == failed ]]; then exit 1; fi
        if [[ "$TAG_REFS" == missing ]]; then exit 0; fi
        printf '%s\\trefs/tags/v9.0.0-alpha.1\\n' "\${TAG_HASH:-cccccccccccccccccccccccccccccccccccccccc}"
        if [[ "\${TAG_KIND:-lightweight}" == annotated && "$*" == *'refs/tags/v9.0.0-alpha.1^{}'* ]]; then
          printf '%s\\trefs/tags/v9.0.0-alpha.1^{}\\n' "\${PEELED_HASH:-dddddddddddddddddddddddddddddddddddddddd}"
        fi
      fi`,
    go: `
      if [[ "$1 $2" == "mod download" ]]; then
        [[ "$*" == *"@$SDK_TAG" ]] || { echo "untagged source download forbidden" >&2; exit 1; }
        if [[ -n "\${DOWNLOAD_ERROR:-}" ]]; then
          jq -n --arg error "$DOWNLOAD_ERROR" '{Error:$error}'
          exit 1
        fi
        if [[ "\${ORIGIN:-absent}" == absent ]]; then
          jq -n --arg dir "$SOURCE" '{Dir:$dir}'
        else
          jq -n --arg dir "$SOURCE" --arg hash "$ORIGIN" '{Dir:$dir, Origin:{Hash:$hash}}'
        fi
      elif [[ "$*" == *-versions* ]]; then
        if [[ "$TAG_LOOKUP" == failed ]]; then exit 1; fi
        printf '{"Versions":["v9.0.0-alpha.1"]}\\n'
      else
        case "$*" in
          *alpha.1*) version=v9.0.0-alpha.1; time=2026-02-01T00:00:00Z ;;
          *) version=$PIN; time=$PIN_TIME ;;
        esac
        jq -n --arg version "$version" --arg time "$time" --argjson replacement "\${REPLACEMENT:-null}" \\
          '{Path:"github.com/UpCloudLtd/upcloud-go-api/v9", Version:$version, Time:$time, Replace:$replacement}'
      fi`,
  })) fs.writeFileSync(path.join(dir, command), `#!/usr/bin/env bash\n${contents}\n`, { mode: 0o755 });
  const memory = path.join(dir, "notes.json");
  fs.writeFileSync(memory, JSON.stringify({
    areas: { next_area: "servers", retry_area: null, history: {}, unfinished: [], spec_operations: null },
  }));
  let runNumber = 0;
  return (script, args, env = {}) => spawnSync("bash", [path.join(root, script), ...args.map(arg =>
    arg === "%OUT%" ? path.join(dir, `out-${runNumber++}`) : arg)], {
    cwd: dir, encoding: "utf8", env: {
      ...process.env, PATH: `${dir}:${process.env.PATH}`, SOURCE: source, SDK_TAG: sdkTag, PIN: pin, PIN_TIME: "2026-01-01T00:00:00Z",
      MEMORY_PATH: memory, GITHUB_EVENT_NAME: "workflow_dispatch", RUN_AREA: "Servers", ...env,
    },
  });
}

test("PR capacity reads every page and rejects partial results", t => {
  const run = fixture(t);
  const pr = n => ({ head: { ref: `agent/${n}-work`, repo: { full_name: "test/repo" } }, user: { id: 8 }, labels: [] });
  const other = { ...pr(9), head: { ...pr(9).head, repo: { full_name: "outside/repo" } } };
  const first = JSON.stringify(Array(100).fill(other));
  const count = (n, env) => run("agent/maintainer/pr-capacity.sh", ["test/repo", "10"], {
    PAGES: [first, JSON.stringify(Array.from({ length: n }, (_, i) => pr(i + 1)))].join("\n"), ...env,
  });
  for (const n of [4, 5]) {
    const result = count(n);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(Number(result.stdout), n);
  }
  const failed = count(4, { GH_STATUS: "1" });
  assert.notEqual(failed.status, 0);
  assert.equal(failed.stdout, "");
  assert.match(failed.stderr, /incomplete count/);
  const legacy = { ...other, user: { id: 10 }, labels: [{ name: "maintainer-agent" }] };
  const unrelated = { ...legacy, user: { id: 11 } };
  const mixed = run("agent/maintainer/pr-capacity.sh", ["test/repo", "10"], {
    PAGES: [first, JSON.stringify([pr(1), legacy, unrelated])].join("\n"),
  });
  assert.equal(mixed.status, 0, mixed.stderr);
  assert.equal(Number(mixed.stdout), 2);
});

test("SDK facts expose only published source, never query branches, and report failures explicitly", t => {
  const run = fixture(t);
  const call = env => run("scripts/sdk-v9.sh", ["facts", "%OUT%"], env);
  const facts = env => {
    const result = call(env);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const info = facts();
  assert.equal(info.pin.tagged, false);
  assert.equal(info.tag.version, sdkTag);
  assert.equal(info.pin.dir, null);
  assert.equal(info.pin.commit, null);
  assert.equal(info.pin.origin_verified, false);
  assert.equal(info.tag.commit, "c".repeat(40));
  assert.equal(info.tag.origin_verified, false);
  assert.equal(Object.hasOwn(info, "head"), false);
  assert.equal(fs.existsSync(path.join(info.tag.dir, "../sdk-head")), false);
  assert.equal(fs.existsSync(path.join(info.tag.dir, "../sdk-pin")), false);
  assert.match(call().stderr, /untagged; its source is unavailable/);
  assert.match(call().stderr, /no Go origin hash/);
  const tagged = facts({ PIN: sdkTag });
  assert.equal(tagged.pin.tagged, true);
  assert.equal(tagged.pin.dir, tagged.tag.dir);
  assert.equal(tagged.pin.commit, "c".repeat(40));
  assert.equal(tagged.pin.origin_verified, false);
  assert.ok(fs.existsSync(tagged.pin.dir));
  const annotated = facts({ PIN: sdkTag, TAG_KIND: "annotated", ORIGIN: "d".repeat(40) });
  assert.equal(annotated.tag.commit, "d".repeat(40));
  assert.equal(annotated.pin.commit, annotated.tag.commit);
  assert.equal(annotated.pin.origin_verified, true);
  assert.equal(annotated.tag.origin_verified, true);
  assert.equal(facts({ ORIGIN: "c".repeat(40) }).tag.origin_verified, true);
  assert.equal(info.tagged_update_available, true);
  assert.equal(facts({ PIN_TIME: "2026-04-01T00:00:00Z" }).tagged_update_available, true);
  assert.equal(facts({ PIN: "v9.1.0", PIN_TIME: "2026-01-01T00:00:00Z" }).tagged_update_available, false);
  for (const [env, diagnostic] of [
    [{ TAG_LOOKUP: "failed" }, /could not list upstream SDK versions/],
    [{ TAG_REFS: "failed" }, /could not query upstream refs/],
    [{ TAG_REFS: "missing" }, /listed version .* has no upstream tag/],
    [{ TAG_HASH: "invalid" }, /invalid upstream tag ref/],
    [{ PIN: sdkTag, TAG_HASH: "invalid" }, /invalid upstream tag ref/],
    [{ TAG_KIND: "annotated", PEELED_HASH: "invalid" }, /invalid upstream tag ref/],
    [{ ORIGIN: "e".repeat(40) }, /origin .* differs from upstream tag commit/],
  ]) {
    const failed = call(env);
    assert.notEqual(failed.status, 0);
    assert.equal(failed.stdout, "");
    assert.match(failed.stderr, diagnostic);
  }
});

test("SDK facts inspect a verified tag when its Go requirement exceeds the local toolchain", t => {
  const run = fixture(t);
  const error = `github.com/UpCloudLtd/upcloud-go-api/v9@${sdkTag} requires go >= 1.26.11 (running go 1.25.7; GOTOOLCHAIN=local)`;
  const call = env => run("scripts/sdk-v9.sh", ["facts", "%OUT%"], { DOWNLOAD_ERROR: error, ...env });
  const result = call({});
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.tag.commit, "c".repeat(40));
  assert.equal(data.tag.origin_verified, true);
  assert.equal(fs.readFileSync(path.join(data.tag.dir, "go.mod"), "utf8").trim(),
    "module github.com/UpCloudLtd/upcloud-go-api/v9");
  assert.match(result.stderr, /requires go >= 1\.26\.11.*fetching the exact published tag/);
  const pinResult = call({ PIN: sdkTag });
  assert.equal(pinResult.status, 0, pinResult.stderr);
  assert.equal(JSON.parse(pinResult.stdout).pin.origin_verified, true);
  const annotated = call({ TAG_KIND: "annotated", PEELED_HASH: "d".repeat(40), FETCH_HASH: "d".repeat(40) });
  assert.equal(annotated.status, 0, annotated.stderr);
  assert.equal(JSON.parse(annotated.stdout).tag.commit, "d".repeat(40));
  for (const [env, diagnostic] of [
    [{ FETCH_STATUS: "1" }, /could not fetch published tag/],
    [{ FETCH_HASH: "e".repeat(40) }, /fetched tag .* differs from upstream tag commit/],
    [{ FETCH_MODULE: "module other" }, /does not contain the expected SDK v9 module/],
    [{ DOWNLOAD_ERROR: "proxy is unavailable" }, /could not download .*proxy is unavailable/],
  ]) {
    const failed = call(env);
    assert.notEqual(failed.status, 0);
    assert.equal(failed.stdout, "");
    assert.match(failed.stderr, diagnostic);
  }
});

test("the workflow facts collector writes the SDK, spec and capacity at both limits", t => {
  const run = fixture(t);
  const unrelated = { head: { ref: "agent/42-work", repo: { full_name: "fork/repo" } }, user: { id: 8 }, labels: [] };
  const first = JSON.stringify(Array(100).fill(unrelated));
  for (const [prs, findings, prAllowed, newFindings, specStatus] of [
    [4, 0, true, 3, 0],
    [4, 8, true, 2, 0],
    [5, 10, false, 0, 0],
    [6, 11, false, 0, 22],
  ]) {
    const second = JSON.stringify(Array.from({ length: prs }, (_, i) => ({
      ...unrelated, head: { ref: `agent/${i + 1}-work`, repo: { full_name: "test/repo" } },
    })));
    const result = run("agent/maintainer/collect-facts.sh", ["%OUT%"], {
      PAGES: `${first}\n${second}`, FINDING_PAGES: JSON.stringify(Array.from({ length: findings }, () => ({ labels: [] }))),
      GITHUB_REPOSITORY: "test/repo", PUBLISHER_ID: "10", SPEC_URL: "https://example.invalid/spec",
      MAX_OPEN_PRS: "5", MAX_OPEN_FINDINGS: "10", SPEC_STATUS: String(specStatus),
    });
    assert.equal(result.status, 0, result.stderr);
    const facts = JSON.parse(result.stdout);
    assert.equal(facts.today, "2026-03-01");
    assert.equal(facts.month, "2026-03");
    assert.equal(facts.sdk_v9.tag.version, sdkTag);
    const downloaded = specStatus === 0;
    assert.equal(facts.spec.downloaded, downloaded);
    assert.equal(fs.existsSync(facts.spec.path), downloaded);
    assert.equal(facts.spec.sha256, downloaded ? createHash("sha256").update(fs.readFileSync(facts.spec.path)).digest("hex") : "");
    assert.deepEqual(facts.capacity, {
      open_agent_prs: prs, max_open_prs: 5, pr_allowed: prAllowed,
      open_findings: findings, max_open_findings: 10, new_findings_allowed: newFindings,
      open_previews: 0, max_open_previews: 0, new_previews_allowed: 0,
    });
    assert.equal(fs.readFileSync(path.join(path.dirname(facts.spec.path), "facts.json"), "utf8"), result.stdout);
  }
});

test("finding capacity counts all issue pages separately and fails on partial responses", t => {
  const run = fixture(t);
  const issue = preview => ({ labels: preview ? [{ name: "agent:waiting-sdk-tag" }] : [] });
  const env = {
    PAGES: "[]", GITHUB_REPOSITORY: "test/repo", PUBLISHER_ID: "10",
    SPEC_URL: "https://example.invalid/spec", MAX_OPEN_PRS: "5", MAX_OPEN_FINDINGS: "10",
    FINDING_PAGES: `${JSON.stringify(Array(100).fill({ ...issue(false), pull_request: {} }))}\n${JSON.stringify([
      ...Array(9).fill(issue(false)), ...Array(10).fill(issue(true)),
    ])}`,
  };
  const result = run("agent/maintainer/collect-facts.sh", ["%OUT%"], env);
  assert.equal(result.status, 0, result.stderr);
  const capacity = JSON.parse(result.stdout).capacity;
  assert.equal(capacity.open_findings, 9);
  assert.equal(capacity.new_findings_allowed, 1);
  assert.equal(capacity.open_previews, 10);
  assert.equal(capacity.new_previews_allowed, 0);
  const failed = run("agent/maintainer/collect-facts.sh", ["%OUT%"], { ...env, FINDING_STATUS: "1" });
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /incomplete count/);
});

test("facts collection preserves invalid memory in repair mode and blocks scheduled rotation without spec", t => {
  const run = fixture(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-facts-repair-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const memory = path.join(dir, "notes.json");
  const original = '{"approvals":[{"issue":1,"comment_id":2}],';
  fs.writeFileSync(memory, original);
  const env = {
    PAGES: "[]", GITHUB_REPOSITORY: "test/repo", PUBLISHER_ID: "10",
    SPEC_URL: "https://example.invalid/spec", MAX_OPEN_PRS: "5", MAX_OPEN_FINDINGS: "10",
    MEMORY_PATH: memory, GITHUB_EVENT_NAME: "schedule", SPEC_STATUS: "1",
  };
  const result = run("agent/maintainer/collect-facts.sh", ["%OUT%"], {
    ...env, MIGRATED_APPROVALS_DIGEST: "repair-required",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).areas.mode, "repair");
  assert.match(result.stderr, /Memory requires maintainer repair/);
  assert.equal(fs.readFileSync(memory, "utf8"), original);
  fs.writeFileSync(memory, JSON.stringify({ areas: {
    next_area: "not-in-cli", retry_area: null, history: {}, unfinished: [], spec_operations: null,
  } }));
  const failed = run("agent/maintainer/collect-facts.sh", ["%OUT%"], env);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /scheduled rotation cannot safely advance/);
});

test("facts collection warns about invalid unfinished areas and preserves those entries for repair", t => {
  const run = fixture(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-facts-invalid-area-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const memory = path.join(dir, "notes.json");
  const original = JSON.stringify({ areas: {
    next_area: "servers", retry_area: null, history: {}, unfinished: [null, { area: "Network peering" }],
    spec_operations: null,
  } });
  fs.writeFileSync(memory, original);
  const result = run("agent/maintainer/collect-facts.sh", ["%OUT%"], {
    PAGES: "[]", GITHUB_REPOSITORY: "test/repo", PUBLISHER_ID: "10",
    SPEC_URL: "https://example.invalid/spec", MAX_OPEN_PRS: "5", MAX_OPEN_FINDINGS: "10",
    MEMORY_PATH: memory, GITHUB_EVENT_NAME: "schedule",
  });
  assert.equal(result.status, 0, result.stderr);
  const areas = JSON.parse(result.stdout).areas;
  assert.equal(areas.invalid_unfinished_areas, true);
  assert.equal(areas.selected.id, "servers");
  assert.match(result.stderr, /unfinished entries with missing or invalid area IDs/);
  const saved = JSON.parse(fs.readFileSync(memory, "utf8"));
  assert.deepEqual(saved.areas.unfinished, JSON.parse(original).areas.unfinished);
  assert.equal(saved.areas.next_area, "servers");
  assert.equal(saved.areas.run_result, null);
  assert.deepEqual(saved.areas.spec_operations, [], "the trusted step still records the first baseline");
});

test("facts collection saves new-operation leads and the baseline in memory before the AI starts", t => {
  const run = fixture(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-facts-handoff-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const memory = path.join(dir, "notes.json");
  fs.writeFileSync(memory, JSON.stringify({ version: 1, areas: {
    next_area: "servers", retry_area: null, history: {}, unfinished: [], spec_operations: ["GET /old"],
    run_result: { area: "servers", result: "complete" },
  } }));
  const env = {
    PAGES: "[]", GITHUB_REPOSITORY: "test/repo", PUBLISHER_ID: "10",
    SPEC_URL: "https://example.invalid/spec", MAX_OPEN_PRS: "5", MAX_OPEN_FINDINGS: "10",
    MEMORY_PATH: memory, GITHUB_EVENT_NAME: "workflow_dispatch", RUN_AREA: "Servers",
    SPEC_BODY: '{"openapi":"3.1.0","tags":[{"name":"server"}],"paths":{"/old":{"get":{}},"/server/{uuid}/rebuild":{"post":{"tags":["server"]}}}}',
  };
  const result = run("agent/maintainer/collect-facts.sh", ["%OUT%"], env);
  assert.equal(result.status, 0, result.stderr);
  const areas = JSON.parse(result.stdout).areas;
  const saved = JSON.parse(fs.readFileSync(memory, "utf8"));
  assert.equal(saved.version, 1, "other memory fields are kept");
  assert.equal(saved.areas.run_result, null);
  assert.deepEqual(saved.areas.spec_operations, ["GET /old", "POST /server/{uuid}/rebuild"]);
  assert.equal(saved.areas.unfinished.length, 1);
  assert.equal(saved.areas.unfinished[0].area, "servers");
  assert.equal(saved.areas.unfinished[0].source_operation, "POST /server/{uuid}/rebuild");
  assert.equal(saved.areas.unfinished[0].noticed_at, "2026-03-01");
  assert.deepEqual(areas.handoff, {
    spec_operations: saved.areas.spec_operations, added_unfinished: [saved.areas.unfinished[0].id], baseline_blocked: null,
  });

  const failed = run("agent/maintainer/collect-facts.sh", ["%OUT%"], { ...env, SPEC_STATUS: "1" });
  assert.equal(failed.status, 0, failed.stderr);
  assert.match(failed.stderr, /spec was unavailable/);
  assert.deepEqual(JSON.parse(fs.readFileSync(memory, "utf8")).areas.spec_operations, saved.areas.spec_operations);
});

test("facts collection reports malformed history containers without replacing recoverable data", t => {
  const run = fixture(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-facts-history-container-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const memory = path.join(dir, "notes.json");
  const original = JSON.stringify({ areas: {
    next_area: "servers", retry_area: null,
    history: [["servers", { last_visit: "2026-03-01", result: "complete", incomplete_visits: 0 }]],
    unfinished: [], spec_operations: null,
  } });
  fs.writeFileSync(memory, original);
  const result = run("agent/maintainer/collect-facts.sh", ["%OUT%"], {
    PAGES: "[]", GITHUB_REPOSITORY: "test/repo", PUBLISHER_ID: "10",
    SPEC_URL: "https://example.invalid/spec", MAX_OPEN_PRS: "5", MAX_OPEN_FINDINGS: "10",
    MEMORY_PATH: memory, GITHUB_EVENT_NAME: "schedule",
  });
  assert.equal(result.status, 0, result.stderr);
  const areas = JSON.parse(result.stdout).areas;
  assert.equal(areas.mode, "repair");
  assert.equal(areas.invalid_history_container, true);
  assert.deepEqual(areas.rotation_before.history, JSON.parse(original).areas.history);
  assert.match(result.stderr, /Area history is not an object/);
  assert.equal(fs.readFileSync(memory, "utf8"), original);
});

test("release validator accepts an exact alpha tag, not a pseudo-version or replacement", t => {
  const run = fixture(t);
  const check = env => run("scripts/sdk-v9.sh", ["check"], env);
  assert.equal(check({ PIN: sdkTag }).status, 0);
  assert.match(check().stderr, /has no exact upstream tag/);
  assert.match(check({ PIN: sdkTag, TAG_REFS: "failed" }).stderr, /could not query upstream refs/);
  assert.notEqual(check({ PIN: sdkTag, REPLACEMENT: '{"Path":"../fake"}' }).status, 0);
});
