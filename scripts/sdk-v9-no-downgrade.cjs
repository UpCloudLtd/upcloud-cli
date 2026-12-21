"use strict";

const { execFileSync } = require("node:child_process");

const modulePath = "github.com/UpCloudLtd/upcloud-go-api/v9";

function parseVersion(version) {
  const match = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version);
  if (!match || match[1] !== "9" ||
      match[4]?.split(".").some(part => /^\d+$/.test(part) && part.length > 1 && part.startsWith("0"))) {
    throw new Error(`invalid SDK v9 semantic version: ${version}`);
  }
  return { numbers: match.slice(1, 4), prerelease: match[4]?.split(".") };
}

function compareNumbers(a, b) {
  return a.length === b.length ? (a === b ? 0 : a < b ? -1 : 1) : a.length < b.length ? -1 : 1;
}

function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    const result = compareNumbers(left.numbers[i], right.numbers[i]);
    if (result) return result;
  }
  if (!left.prerelease || !right.prerelease) {
    return left.prerelease ? -1 : right.prerelease ? 1 : 0;
  }
  for (let i = 0; i < Math.max(left.prerelease.length, right.prerelease.length); i++) {
    const x = left.prerelease[i];
    const y = right.prerelease[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) return compareNumbers(x, y);
    if (xn !== yn) return xn ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function selectedVersion(dir) {
  const output = execFileSync("go", ["list", "-m", "-json", modulePath], {
    cwd: dir, encoding: "utf8", env: { ...process.env, GOWORK: "off", GOFLAGS: "-mod=readonly" },
  });
  const metadata = JSON.parse(output);
  if (metadata.Path !== modulePath || metadata.Replace || typeof metadata.Version !== "string") {
    throw new Error(`cannot determine an unreplaced effective SDK v9 dependency in ${dir}`);
  }
  parseVersion(metadata.Version);
  return metadata.Version;
}

function check(base, proposed) {
  if (compareVersions(proposed, base) < 0) {
    throw new Error(`SDK v9 downgrade: target branch uses ${base}, but the proposed merge selects ${proposed}.\n` +
      `Update this branch with the target branch, resolve go.mod and go.sum using ${base} or a newer released SDK, ` +
      "and rerun the tests and this check. Intentional downgrades require a separately reviewed policy change.");
  }
}

function checkAgentUpgrade(base, proposed, finding, publisherID) {
  if (base === proposed) return;
  const labels = new Set((finding.labels ?? []).map(label => typeof label === "string" ? label : label.name));
  if (!/^[1-9]\d*$/.test(String(publisherID ?? "")) || String(finding.user?.id) !== String(publisherID) ||
      !labels.has("agent:finding") || !labels.has("sdk-v9") ||
      !/^Finding key: p2:sdk-v9:shared-upgrade\r?$/m.test(finding.body ?? "")) {
    throw new Error(`This agent PR changes the SDK from ${base} to ${proposed}, but its finding is not the shared SDK upgrade. ` +
      "Keep the target branch SDK version in feature PRs; approve and merge the shared SDK upgrade separately, then update this branch.");
  }
}

if (require.main === module) {
  try {
    if (process.argv.length !== 4) throw new Error("usage: node sdk-v9-no-downgrade.cjs BASE_DIRECTORY PROPOSED_MERGE_DIRECTORY");
    const base = selectedVersion(process.argv[2]);
    const proposed = selectedVersion(process.argv[3]);
    check(base, proposed);
    console.log(`SDK v9: proposed ${proposed} is not older than target ${base}.`);
  } catch (error) {
    console.error(`SDK v9 check failed: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { compareVersions, check, selectedVersion, checkAgentUpgrade };
