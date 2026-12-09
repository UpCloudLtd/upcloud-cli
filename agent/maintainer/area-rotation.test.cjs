"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const {
  config, discoverAreas, operationIds, transition, validateMemoryTransition, dropdownInstructions, facts,
  memoryRepairReason, prepareHandoff,
} = require("./area-rotation.cjs");

// Rotation and history tests predate the handoff fields; fill them consistently so those tests stay focused.
// The handoff rules themselves are tested by calling validateMemoryTransition directly.
function validate({ memory, areaFacts, today }) {
  const areas = memory?.areas;
  let filledMemory = memory;
  if (areaFacts && typeof areas === "object" && areas !== null && !Object.hasOwn(areas, "run_result")) {
    const selected = areaFacts.selected?.id;
    let runResult = null;
    if (areaFacts.mode === "scheduled" && ["complete", "incomplete"].includes(areas.history?.[selected]?.result)) {
      runResult = { area: selected, result: areas.history[selected].result };
    } else if (areaFacts.mode === "manual" && selected) {
      const pending = Array.isArray(areas.unfinished) && areas.unfinished.some(item => item?.area === selected);
      runResult = { area: selected, result: pending ? "incomplete" : "complete" };
    }
    filledMemory = { ...memory, areas: { ...areas, run_result: runResult } };
  }
  const filledFacts = areaFacts && !Object.hasOwn(areaFacts, "handoff")
    ? { ...areaFacts, handoff: { spec_operations: areas?.spec_operations ?? null } } : areaFacts;
  return validateMemoryTransition({ memory: filledMemory, areaFacts: filledFacts, today });
}

function fixture(t, folders) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-areas-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const commands = path.join(root, "internal/commands");
  fs.mkdirSync(commands, { recursive: true });
  for (const folder of folders) fs.mkdirSync(path.join(commands, folder));
  return root;
}

test("known CLI folders are grouped into the configured areas", t => {
  const root = fixture(t, config.groups.flatMap(group => group.commands));
  const result = discoverAreas(root, {
    tags: config.groups.flatMap(group => group.tags.map(name => ({ name }))),
  });
  assert.deepEqual(result.areas.map(area => area.id), config.groups.map(group => group.id));
  assert.deepEqual(result.unmatchedTags, []);
});

test("new CLI resources become their own areas and unknown spec tags join the catch-all", t => {
  const root = fixture(t, ["server", "servergroup", "privatecloud"]);
  const result = discoverAreas(root, { tags: [{ name: "private-cloud-api" }, { name: "server" }] });
  assert.deepEqual(result.areas.map(area => area.id), ["servers", "cli-privatecloud", "not-in-cli"]);
  assert.deepEqual(result.unmatchedTags, ["private-cloud-api"]);
  assert.equal(result.areas[1].name, "Privatecloud");
  assert.deepEqual(result.manualAreas.map(area => area.name), [
    "Servers", "Privatecloud", "Not in the CLI yet",
  ]);
});

test("an OpenAPI resource whose CLI folder disappeared moves into the no-CLI area", t => {
  const root = fixture(t, ["storage"]);
  const result = discoverAreas(root, { tags: [{ name: "server" }, { name: "storage" }] });
  assert.deepEqual(result.areas.map(area => area.id), ["block-storage", "not-in-cli"]);
  assert.deepEqual(result.unmatchedTags, ["server"]);
});

test("operation tags are discovered even when not declared at the top level", t => {
  const root = fixture(t, ["server"]);
  const result = discoverAreas(root, {
    tags: [{ name: "server" }, { name: "unknown-api" }],
    paths: {
      "/unknown": { get: { tags: ["unknown-api", "undeclared-api", "server"] }, parameters: [{ tags: ["ignored"] }] },
    },
  });
  assert.deepEqual(result.unmatchedTags, ["undeclared-api", "unknown-api"]);
  assert.deepEqual(result.areas.map(area => area.id), ["servers", "not-in-cli"]);
});

test("disappeared areas remain scheduled until their unfinished work is resolved", t => {
  const root = fixture(t, ["server", "newresource"]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-retired-area-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const memoryPath = path.join(dir, "notes.json");
  const specPath = path.join(dir, "spec.json");
  fs.writeFileSync(specPath, JSON.stringify({
    tags: [{ name: "server" }, { name: "newresource" }], paths: {},
  }));
  const pending = area => ({
    id: `check-${area}`, area, summary: "Check remaining work",
    next_action: "Investigate the current implementation", noticed_at: "2026-03-01", source_operation: null,
  });
  for (const [area, expectedName] of [
    ["not-in-cli", "Not in the CLI yet"],
    ["block-storage", "Block storage"],
    ["cli-removedresource", "Unfinished: cli-removedresource"],
    ["removed-group", "Unfinished: removed-group"],
  ]) {
    const state = {
      next_area: area, retry_area: area, history: {}, unfinished: [pending(area)], spec_operations: null,
    };
    fs.writeFileSync(memoryPath, JSON.stringify({ areas: state }));
    const result = facts({ root, specPath, memoryPath, event: "schedule" });
    assert.deepEqual(result.selected, { id: area, name: expectedName });
    assert.equal(result.scheduled_area_was_missing, false);
    assert.equal(result.available.find(entry => entry.id === area).retained_for_unfinished, true);
    assert.equal(result.order.filter(id => id === area).length, 1);
    fs.writeFileSync(memoryPath, JSON.stringify({ areas: { ...state, unfinished: [] } }));
    const resolved = facts({ root, specPath, memoryPath, event: "schedule" });
    assert.ok(!resolved.order.includes(area));
  }
});

test("malformed unfinished area entries are excluded from selection without modifying memory", t => {
  const root = fixture(t, ["server", "network"]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-unfinished-repair-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const memoryPath = path.join(dir, "notes.json");
  const specPath = path.join(dir, "spec.json");
  const valid = {
    id: "valid", area: "network-peering", summary: "Check", next_action: "Investigate",
    noticed_at: "2026-03-01", source_operation: null,
  };
  const original = JSON.stringify({ areas: {
    next_area: "servers", retry_area: null, history: {}, spec_operations: null,
    unfinished: [null, { ...valid, id: "invalid", area: "Network peering" }, valid],
  } });
  fs.writeFileSync(memoryPath, original);
  fs.writeFileSync(specPath, JSON.stringify({ tags: [], paths: {} }));
  for (const [event, requestedArea] of [["schedule", ""], ["workflow_dispatch", "Servers"]]) {
    const result = facts({ root, specPath, memoryPath, event, requestedArea });
    assert.equal(result.invalid_unfinished_areas, true);
    assert.ok(!result.order.includes("Network peering"));
    assert.ok(result.order.includes("network-peering"));
    assert.deepEqual(result.previous_unfinished, [valid]);
    assert.equal(fs.readFileSync(memoryPath, "utf8"), original);
  }
});

test("scheduled discovery refuses to advance when the spec is unavailable", t => {
  const root = fixture(t, ["server", "storage"]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-area-spec-failure-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const memoryPath = path.join(dir, "notes.json");
  const specPath = path.join(dir, "spec.json");
  fs.writeFileSync(specPath, JSON.stringify({
    tags: [{ name: "unmatched" }], paths: {},
  }));
  for (const nextArea of ["not-in-cli", "block-storage"]) {
    const original = JSON.stringify({ areas: {
      next_area: nextArea, retry_area: null, history: {}, unfinished: [], spec_operations: null,
    } });
    fs.writeFileSync(memoryPath, original);
    assert.throws(() => facts({ root, specPath: null, memoryPath, event: "schedule" }),
      /scheduled rotation cannot safely advance/);
    assert.equal(fs.readFileSync(memoryPath, "utf8"), original);
    const restored = facts({ root, specPath, memoryPath, event: "schedule" });
    assert.equal(restored.selected.id, nextArea);
    if (nextArea === "block-storage") {
      assert.equal(transition({
        order: restored.order, before: restored.rotation_before, selectedArea: nextArea, result: "complete",
      }).next_area, "not-in-cli");
    }
  }
  const manual = facts({ root, specPath: null, memoryPath, event: "workflow_dispatch", requestedArea: "Servers" });
  assert.equal(manual.mode, "manual");
});

test("unreadable memory enters repair mode without changing or inventing a rotation", t => {
  const root = fixture(t, ["server"]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-area-repair-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const memoryPath = path.join(dir, "notes.json");
  const original = '{"approvals":[{"issue":1,"comment_id":2}],';
  fs.writeFileSync(memoryPath, original);
  assert.throws(() => facts({ root, specPath: null, memoryPath, event: "workflow_dispatch", requestedArea: "Servers" }),
    /Cannot read area rotation memory/);
  const repair = facts({ root, specPath: null, memoryPath, event: "schedule", memoryRepairRequired: true });
  assert.equal(repair.mode, "repair");
  assert.equal(repair.selected, null);
  assert.equal(repair.rotation_before, null);
  assert.equal(fs.readFileSync(memoryPath, "utf8"), original);
  assert.throws(() => validate({ memory: {}, areaFacts: repair, today: "2026-03-01" }),
    /maintainer repair/);
});

test("facts assign the saved area, preserve manual selection, and report newly added operations", t => {
  const root = fixture(t, config.groups.flatMap(group => group.commands));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-area-facts-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const memoryPath = path.join(dir, "notes.json");
  const specPath = path.join(dir, "spec.json");
  fs.writeFileSync(memoryPath, JSON.stringify({
    areas: {
      next_area: "networking", retry_area: null, history: {}, unfinished: [],
      spec_operations: ["GET /existing"],
    },
  }));
  fs.writeFileSync(specPath, JSON.stringify({
    tags: [{ name: "network" }],
    paths: { "/existing": { get: {} }, "/added": { post: {} } },
  }));
  const scheduled = facts({
    root, specPath, memoryPath, event: "schedule", command: "", requestedArea: "",
  });
  assert.equal(scheduled.mode, "scheduled");
  assert.deepEqual(scheduled.selected, { id: "networking", name: "Networking" });
  assert.deepEqual(scheduled.new_spec_operations, ["POST /added"]);
  assert.equal(scheduled.previous_spec_operations_available, true);
  const manual = facts({
    root, specPath, memoryPath, event: "workflow_dispatch", command: "", requestedArea: "Load balancers",
  });
  assert.equal(manual.mode, "manual");
  assert.deepEqual(manual.selected, { id: "load-balancers", name: "Load balancers" });
  const command = facts({
    root, specPath, memoryPath, event: "workflow_dispatch", command: "find a feature", requestedArea: "Servers",
  });
  assert.equal(command.mode, "command");
  assert.equal(command.selected, null);
});

test("a missing OpenAPI baseline is distinct from an empty baseline", t => {
  const root = fixture(t, config.groups.flatMap(group => group.commands));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-area-baseline-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const memoryPath = path.join(dir, "notes.json");
  const specPath = path.join(dir, "spec.json");
  fs.writeFileSync(memoryPath, JSON.stringify({}));
  fs.writeFileSync(specPath, JSON.stringify({ paths: { "/existing": { get: {} } } }));
  const first = facts({
    root, specPath, memoryPath, event: "schedule", command: "", requestedArea: "",
  });
  assert.equal(first.previous_spec_operations_available, false);
  assert.equal(first.new_spec_operations, null);
});

test("OpenAPI operation inventory includes only HTTP operations and sorts deterministically", () => {
  assert.deepEqual(operationIds({ paths: {
    "/b": { parameters: [], post: {}, get: {} },
    "/a": { delete: {}, summary: "not an operation" },
  } }), ["DELETE /a", "GET /b", "POST /b"]);
  assert.throws(() => operationIds({}), /no paths object/);
});

test("a first incomplete area gets one extra run, then rotation advances", () => {
  const order = ["servers", "storage", "networking"];
  const first = transition({
    order, before: { next_area: "servers", retry_area: null }, selectedArea: "servers", result: "incomplete",
  });
  assert.deepEqual(first, { next_area: "servers", retry_area: "servers" });
  const retry = transition({
    order, before: { next_area: "servers", retry_area: "servers" }, selectedArea: "servers", result: "incomplete",
  });
  assert.deepEqual(retry, { next_area: "storage", retry_area: null });
  const completed = transition({
    order, before: { next_area: "storage", retry_area: "storage" }, selectedArea: "storage", result: "complete",
  });
  assert.deepEqual(completed, { next_area: "networking", retry_area: null });
});

test("trusted rotation validation accepts the first retry and rejects cursor tampering", () => {
  const areaFacts = {
    mode: "scheduled",
    selected: { id: "servers", name: "Servers" },
    order: ["servers", "storage"],
    rotation_before: { next_area: "servers", retry_area: null, history: {} },
  };
  const item = {
    id: "check-server-option", area: "servers", summary: "Check an option",
    next_action: "Read SDK v9 request types", noticed_at: "2026-03-01", source_operation: null,
  };
  const first = {
    areas: {
      next_area: "servers", retry_area: "servers",
      history: { servers: { last_visit: "2026-03-01", result: "incomplete", incomplete_visits: 1 } },
      unfinished: [item], spec_operations: null,
    },
  };
  assert.equal(validate({ memory: first, areaFacts, today: "2026-03-01" }), true);
  for (const badArea of ["Network peering", "x/y", "", "-invalid", "a".repeat(101)]) {
    assert.throws(() => validate({
      memory: { areas: { ...first.areas, unfinished: [{ ...item, area: badArea }] } },
      areaFacts, today: "2026-03-01",
    }), /unfinished area item/);
  }
  assert.throws(() => validate({
    memory: { ...first, areas: { ...first.areas, next_area: "storage", retry_area: null } },
    areaFacts, today: "2026-03-01",
  }), /one-retry rule/);
  assert.throws(() => validate({
    memory: { ...first, areas: { ...first.areas, unfinished: [] } },
    areaFacts, today: "2026-03-01",
  }), /must retain at least one item/);
  const lead = { ...item, id: "check-network", area: "networking", source_operation: "POST /networks" };
  const crossArea = { ...first, areas: { ...first.areas, unfinished: [lead] } };
  assert.equal(validate({
    memory: crossArea, areaFacts: { ...areaFacts, new_spec_operations: ["POST /networks"] }, today: "2026-03-01",
  }), true);
  assert.equal(validate({
    memory: crossArea, areaFacts: { ...areaFacts, previous_unfinished: [lead] }, today: "2026-03-01",
  }), true);
  const retryFacts = {
    ...areaFacts, previous_unfinished: [lead], rotation_before: crossArea.areas,
  };
  const retry = { areas: {
    ...crossArea.areas, next_area: "storage", retry_area: null,
    history: { servers: { last_visit: "2026-03-02", result: "incomplete", incomplete_visits: 2 } },
  } };
  assert.equal(validate({ memory: retry, areaFacts: retryFacts, today: "2026-03-02" }), true);
  assert.throws(() => validate({ memory: crossArea, areaFacts, today: "2026-03-01" }),
    /must retain at least one item/);
  const manualFacts = {
    mode: "manual", selected: { id: "storage", name: "Block storage" },
    rotation_before: first.areas,
  };
  assert.equal(validate({ memory: first, areaFacts: manualFacts, today: "2026-03-02" }), true);
  assert.throws(() => validate({
    memory: { ...first, areas: { ...first.areas, retry_area: null } },
    areaFacts: manualFacts, today: "2026-03-02",
  }), /must not move/);
});

test("consecutive incomplete visits saturate at 100 and completion resets the count", () => {
  const item = {
    id: "check-server", area: "servers", summary: "Check server", next_action: "Investigate",
    noticed_at: "2026-03-01", source_operation: null,
  };
  for (const [previousCount, expectedCount] of [[99, 100], [100, 100]]) {
    for (const retry of [false, true]) {
      const before = {
        next_area: "servers", retry_area: retry ? "servers" : null,
        history: { servers: { last_visit: "2026-03-01", result: "incomplete", incomplete_visits: previousCount } },
      };
      const areaFacts = { mode: "scheduled", selected: { id: "servers" }, order: ["servers", "storage"], rotation_before: before };
      const incomplete = { areas: {
        ...transition({ order: areaFacts.order, before, selectedArea: "servers", result: "incomplete" }),
        history: { servers: { last_visit: "2026-03-02", result: "incomplete", incomplete_visits: expectedCount } },
        unfinished: [item], spec_operations: null,
      } };
      assert.equal(validate({ memory: incomplete, areaFacts, today: "2026-03-02" }), true);
      assert.throws(() => validate({
        memory: { areas: { ...incomplete.areas, history: {
          servers: { ...incomplete.areas.history.servers, incomplete_visits: 101 },
        } } },
        areaFacts, today: "2026-03-02",
      }), /malformed/);
      const complete = { areas: {
        ...transition({ order: areaFacts.order, before, selectedArea: "servers", result: "complete" }),
        history: { servers: { last_visit: "2026-03-02", result: "complete", incomplete_visits: 0 } },
        unfinished: [], spec_operations: null,
      } };
      assert.equal(validate({ memory: complete, areaFacts, today: "2026-03-02" }), true);
    }
  }
});

test("malformed history can be repaired while valid history and rotation remain protected", t => {
  const root = fixture(t, ["server", "network"]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-history-repair-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const memoryPath = path.join(dir, "notes.json");
  const specPath = path.join(dir, "spec.json");
  fs.writeFileSync(specPath, JSON.stringify({ tags: [], paths: {} }));
  const valid = { last_visit: "2026-03-01", result: "complete", incomplete_visits: 0 };
  const invalid = { ...valid, incomplete_visits: -1 };
  const state = {
    next_area: "servers", retry_area: null, history: { networking: invalid, storage: valid },
    unfinished: [], spec_operations: null,
  };
  const original = JSON.stringify({ areas: state });
  fs.writeFileSync(memoryPath, original);
  for (const [event, mode] of [["schedule", "scheduled"], ["workflow_dispatch", "manual"], ["issue_comment", "command"]]) {
    const areaFacts = facts({
      root, specPath, memoryPath, event, requestedArea: "Servers", command: event === "issue_comment" ? "check" : "",
    });
    assert.equal(areaFacts.mode, mode);
    assert.deepEqual(areaFacts.invalid_history_entries, ["networking"]);
    assert.equal(fs.readFileSync(memoryPath, "utf8"), original);
    const repaired = {
      ...state, history: { networking: valid, storage: valid },
      ...(mode === "scheduled" ? {
        next_area: "networking",
        history: { networking: valid, storage: valid, servers: { ...valid, last_visit: "2026-03-02" } },
      } : {}),
    };
    assert.equal(validate({ memory: { areas: repaired }, areaFacts, today: "2026-03-02" }), true);
    assert.throws(() => validate({
      memory: { areas: { ...repaired, history: { ...repaired.history, networking: invalid } } },
      areaFacts, today: "2026-03-02",
    }), /history entry.*malformed/);
    const changedValid = { ...repaired.history, storage: { ...valid, last_visit: "2026-02-01" } };
    assert.throws(() => validate({
      memory: { areas: { ...repaired, history: changedValid } }, areaFacts, today: "2026-03-02",
    }), /history/);
    const deleted = { ...repaired.history };
    delete deleted.networking;
    assert.throws(() => validate({
      memory: { areas: { ...repaired, history: deleted } }, areaFacts, today: "2026-03-02",
    }), /history/);
    const renamed = { ...repaired.history, "network-peering": valid };
    delete renamed.networking;
    assert.throws(() => validate({
      memory: { areas: { ...repaired, history: renamed } }, areaFacts, today: "2026-03-02",
    }), /history/);
  }
});

test("malformed history keys can be repaired without changing other valid history", () => {
  const visit = { last_visit: "2026-03-01", result: "complete", incomplete_visits: 0 };
  const before = { next_area: "servers", retry_area: null, history: { "Network peering": visit, servers: visit } };
  const areaFacts = { mode: "manual", selected: { id: "networking", name: "Networking" }, rotation_before: before };
  const memory = { areas: {
    next_area: "servers", retry_area: null, history: { "network-peering": visit, servers: visit },
    unfinished: [], spec_operations: null,
  } };
  assert.equal(validate({ memory, areaFacts, today: "2026-03-02" }), true);
});

test("malformed selected history starts a new incomplete count without changing retry rules", () => {
  const before = {
    next_area: "servers", retry_area: "servers",
    history: { servers: { last_visit: "2026-03-01", result: "incomplete", incomplete_visits: -1 } },
  };
  const areaFacts = { mode: "scheduled", selected: { id: "servers" }, order: ["servers", "storage"], rotation_before: before };
  const memory = { areas: {
    next_area: "storage", retry_area: null,
    history: { servers: { last_visit: "2026-03-02", result: "incomplete", incomplete_visits: 1 } },
    unfinished: [{ id: "task", area: "servers", summary: "Check", next_action: "Investigate",
      noticed_at: "2026-03-01", source_operation: null }],
    spec_operations: null,
  } };
  assert.equal(validate({ memory, areaFacts, today: "2026-03-02" }), true);
});

test("malformed history containers and ambiguous keys require repair without replacing the baseline", t => {
  const root = fixture(t, ["server"]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-history-container-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const memoryPath = path.join(dir, "notes.json");
  const specPath = path.join(dir, "spec.json");
  fs.writeFileSync(specPath, JSON.stringify({ tags: [], paths: {} }));
  const visit = { last_visit: "2026-03-01", result: "complete", incomplete_visits: 0 };
  const histories = [
    [["servers", visit]], [visit], null, undefined, "recoverable", 7, false,
    { Servers: visit, servers: visit }, { "Unknown area": visit },
    Object.fromEntries(Array.from({ length: 101 }, (_, index) => [`area-${index}`, visit])),
  ];
  for (const history of histories) {
    const original = JSON.stringify({ areas: {
      next_area: "servers", retry_area: null, history, unfinished: [], spec_operations: null,
    } });
    fs.writeFileSync(memoryPath, original);
    for (const event of ["schedule", "workflow_dispatch", "issue_comment"]) {
      const areaFacts = facts({ root, specPath, memoryPath, event, requestedArea: "Servers" });
      assert.equal(areaFacts.mode, "repair");
      assert.equal(areaFacts.selected, null);
      assert.ok(areaFacts.repair_reason);
      assert.deepEqual(areaFacts.rotation_before.history, history);
      assert.equal(areaFacts.invalid_history_container, !history || typeof history !== "object" || Array.isArray(history));
      assert.equal(memoryRepairReason({ root, memory: JSON.parse(original) }), areaFacts.repair_reason);
      assert.equal(fs.readFileSync(memoryPath, "utf8"), original);
      for (const replacement of [{}, { servers: visit }]) {
        assert.throws(() => validate({
          memory: { areas: { next_area: "servers", retry_area: null, history: replacement, unfinished: [], spec_operations: null } },
          areaFacts, today: "2026-03-02",
        }), /maintainer repair/);
      }
    }
  }
});

test("malformed area containers and cursors do not become a fresh rotation", t => {
  const root = fixture(t, ["server"]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-cursor-repair-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const memoryPath = path.join(dir, "notes.json");
  const valid = { next_area: "servers", retry_area: null, history: {}, unfinished: [], spec_operations: null };
  for (const areas of [
    null, [], "old state",
    { ...valid, next_area: "Servers" },
    { ...valid, retry_area: "networking" },
    { ...valid, retry_area: undefined },
  ]) {
    const original = JSON.stringify({ areas });
    fs.writeFileSync(memoryPath, original);
    const result = facts({ root, memoryPath, event: "workflow_dispatch", requestedArea: "Servers" });
    assert.equal(result.mode, "repair");
    assert.equal(result.selected, null);
    assert.equal(memoryRepairReason({ root, memory: JSON.parse(original) }), result.repair_reason);
    assert.equal(fs.readFileSync(memoryPath, "utf8"), original);
  }
});

test("the pre-approval repair check agrees with facts on valid and repairable memory", t => {
  const root = fixture(t, ["server", "network", "new_thing"]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-early-repair-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const memoryPath = path.join(dir, "notes.json");
  const specPath = path.join(dir, "spec.json");
  fs.writeFileSync(specPath, JSON.stringify({ tags: [{ name: "server" }], paths: {
    "/x": { get: { tags: ["Undeclared"] } },
  } }));
  const visit = { last_visit: "2026-03-01", result: "complete", incomplete_visits: 0 };
  const valid = { next_area: "servers", retry_area: null, history: {}, unfinished: [], spec_operations: null };
  const memories = [
    {},
    { approvals: [] },
    { areas: valid },
    { areas: { ...valid, next_area: "networking", retry_area: "networking" } },
    { areas: { ...valid, history: { Servers: visit, "New Thing": visit, "Not in the CLI yet": visit } } },
    { areas: { ...valid, history: { servers: { last_visit: "bad" } } } },
    { areas: { ...valid, next_area: "kubernetes", history: { Kubernetes: visit },
      unfinished: [{ id: "k", area: "kubernetes", summary: "s", next_action: "n", noticed_at: "2026-03-01", source_operation: null }] } },
    { areas: { ...valid, unfinished: [null, { area: "Network peering" }] } },
    { areas: { ...valid, unfinished: "broken" } },
  ];
  for (const memory of memories) {
    fs.writeFileSync(memoryPath, JSON.stringify(memory));
    for (const spec of [specPath, null]) {
      const event = spec ? "schedule" : "workflow_dispatch";
      const areaFacts = facts({ root, specPath: spec, memoryPath, event, requestedArea: "Servers" });
      assert.notEqual(areaFacts.mode, "repair", JSON.stringify(memory));
      assert.equal(memoryRepairReason({ root, memory }), null, JSON.stringify(memory));
    }
  }
  for (const memory of [null, [], "x"]) assert.ok(memoryRepairReason({ root, memory }));
});

test("a reason from the pre-approval check is reported by facts", t => {
  const root = fixture(t, ["server"]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-migrated-reason-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const memoryPath = path.join(dir, "notes.json");
  fs.writeFileSync(memoryPath, JSON.stringify({ areas: { history: [] } }));
  const reason = "Area history is not an object; a maintainer must restore the recoverable history.";
  const result = facts({ root, memoryPath, event: "schedule", memoryRepairRequired: true, memoryRepairReason: reason });
  assert.equal(result.mode, "repair");
  assert.equal(result.repair_reason, reason);
  assert.equal(facts({ root, memoryPath, event: "schedule", memoryRepairRequired: true }).repair_reason,
    "Legacy approval records could not be verified.");
});

test("repairing the selected display-name key preserves its prior count and supports today's transition", t => {
  const root = fixture(t, ["server", "network"]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-selected-key-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const memoryPath = path.join(dir, "notes.json");
  const specPath = path.join(dir, "spec.json");
  fs.writeFileSync(specPath, JSON.stringify({ tags: [], paths: {} }));
  const networkVisit = { last_visit: "2026-03-01", result: "complete", incomplete_visits: 0 };
  for (const count of [4, 100]) {
    for (const retry of [false, true]) {
      const state = {
        next_area: "servers", retry_area: retry ? "servers" : null,
        history: {
          Servers: { last_visit: "2026-03-01", result: "incomplete", incomplete_visits: count },
          networking: networkVisit,
        },
        unfinished: [], spec_operations: null,
      };
      fs.writeFileSync(memoryPath, JSON.stringify({ areas: state }));
      for (const mode of ["scheduled", "manual", "command"]) {
        const areaFacts = facts({
          root, specPath, memoryPath,
          event: mode === "scheduled" ? "schedule" : mode === "manual" ? "workflow_dispatch" : "issue_comment",
          requestedArea: "Servers",
        });
        assert.equal(areaFacts.mode, mode);
        assert.deepEqual(areaFacts.history_key_repairs, [{ from: "Servers", to: "servers" }]);
        for (const result of ["complete", "incomplete"]) {
          const scheduled = mode === "scheduled";
          const memory = { areas: {
            ...state,
            ...(scheduled ? transition({ order: areaFacts.order, before: state, selectedArea: "servers", result }) : {}),
            history: {
              servers: scheduled
                ? { last_visit: "2026-03-02", result, incomplete_visits: result === "complete" ? 0 : Math.min(count + 1, 100) }
                : state.history.Servers,
              networking: { incomplete_visits: 0, result: "complete", last_visit: "2026-03-01" },
            },
            unfinished: scheduled && result === "incomplete" ? [{
              id: "task", area: "servers", summary: "Check", next_action: "Investigate",
              noticed_at: "2026-03-01", source_operation: null,
            }] : [],
          } };
          assert.equal(validate({ memory, areaFacts, today: "2026-03-02" }), true);
          assert.throws(() => validate({
            memory: { areas: { ...memory.areas, history: { ...memory.areas.history,
              networking: { ...networkVisit, last_visit: "2026-02-01" },
            } } }, areaFacts, today: "2026-03-02",
          }), /history/);
        }
      }
    }
  }
});

test("manual dropdown names are readable and do not include a current-area option", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../.github/workflows/maintainer-agent.md"), "utf8");
  const root = path.join(__dirname, "../..");
  const areaInput = source.match(/^\s{6}area:\n([\s\S]*?)(?=^\s{6}[a-z_-]+:|^\s{2}slash_command:)/m)?.[1];
  assert.ok(areaInput, "area dropdown input exists");
  const options = [...areaInput.matchAll(/^\s{10}- (.+)$/gm)].map(match => match[1].replace(/^["']|["']$/g, ""));
  assert.deepEqual(options, config.groups.map(group => group.name).concat(config.unclassified.name));
  assert.ok(!options.some(option => /current/i.test(option)));
  const discovered = discoverAreas(root, { tags: [] }).manualAreas.map(area => area.name);
  const mismatch = {
    missing: discovered.filter(name => !options.includes(name)),
    obsolete: options.filter(name => !discovered.includes(name) && name !== config.unclassified.name),
  };
  assert.deepEqual(mismatch, { missing: [], obsolete: [] },
    dropdownInstructions(mismatch) || "Manual area dropdown is out of sync.");
  const dynamic = dropdownInstructions({ missing: ["Private cloud"], obsolete: ["Servers"] });
  assert.match(dynamic, /Add "Private cloud"/);
  assert.match(dynamic, /Remove "Servers"/);
  assert.match(dynamic, /gh aw compile maintainer-agent maintainer-agent-discuss/);
  assert.match(dynamic, /node --test agent\/maintainer\/\*\.test\.cjs/);
});

test("facts map each new operation to the area of its spec tag", t => {
  const root = fixture(t, config.groups.flatMap(group => group.commands));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintainer-area-op-map-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const memoryPath = path.join(dir, "notes.json");
  const specPath = path.join(dir, "spec.json");
  fs.writeFileSync(memoryPath, JSON.stringify({ areas: {
    next_area: "servers", retry_area: null, history: {}, unfinished: [], spec_operations: ["GET /old"],
  } }));
  fs.writeFileSync(specPath, JSON.stringify({ tags: [{ name: "server" }], paths: {
    "/old": { get: {} },
    "/server/{uuid}/rebuild": { post: { tags: ["server"] } },
    "/brand-new": { get: { tags: ["brand-new-api"] } },
    "/untagged": { delete: {} },
  } }));
  const result = facts({ root, specPath, memoryPath, event: "workflow_dispatch", command: "", requestedArea: "Servers" });
  assert.deepEqual(result.new_spec_operation_areas, {
    "DELETE /untagged": "not-in-cli",
    "GET /brand-new": "not-in-cli",
    "POST /server/{uuid}/rebuild": "servers",
  });
});

test("the trusted handoff establishes the first baseline without inventing leads", () => {
  const memory = { areas: {
    next_area: "servers", retry_area: null, history: {}, unfinished: [], spec_operations: null,
    run_result: { area: "servers", result: "complete" },
  } };
  const handoff = prepareHandoff({ memory, today: "2026-03-01", areaFacts: {
    mode: "manual", current_spec_operations: ["GET /a", "POST /b"], new_spec_operations: null,
  } });
  assert.deepEqual(handoff, { spec_operations: ["GET /a", "POST /b"], added_unfinished: [], baseline_blocked: null });
  assert.deepEqual(memory.areas.spec_operations, ["GET /a", "POST /b"]);
  assert.deepEqual(memory.areas.unfinished, []);
  assert.equal(memory.areas.run_result, null, "every run starts without a reported result");
});

test("the trusted handoff saves every new operation as a lead before advancing the baseline", () => {
  const existing = {
    id: "already-tracked", area: "networking", summary: "Saved earlier", next_action: "Keep checking",
    noticed_at: "2026-02-01", source_operation: "POST /networks",
  };
  const memory = { areas: {
    next_area: "servers", retry_area: null, history: {}, unfinished: [existing], spec_operations: ["GET /a"],
  } };
  const areaFacts = {
    mode: "scheduled",
    current_spec_operations: ["GET /a", "POST /networks", "POST /server/{uuid}/rebuild"],
    new_spec_operations: ["POST /networks", "POST /server/{uuid}/rebuild"],
    new_spec_operation_areas: { "POST /networks": "networking", "POST /server/{uuid}/rebuild": "servers" },
  };
  const handoff = prepareHandoff({ memory, areaFacts, today: "2026-03-01" });
  assert.equal(handoff.baseline_blocked, null);
  assert.deepEqual(memory.areas.spec_operations, areaFacts.current_spec_operations);
  assert.equal(memory.areas.unfinished.length, 2, "an operation already tracked is not duplicated");
  const [, lead] = memory.areas.unfinished;
  assert.deepEqual(Object.keys(lead).sort(), ["area", "id", "next_action", "noticed_at", "source_operation", "summary"]);
  assert.match(lead.id, /^new-op-[a-f0-9]{16}$/);
  assert.equal(lead.area, "servers");
  assert.equal(lead.source_operation, "POST /server/{uuid}/rebuild");
  assert.equal(lead.noticed_at, "2026-03-01");
  assert.deepEqual(handoff.added_unfinished, [lead.id]);
  const again = structuredClone(memory);
  prepareHandoff({ memory: again, areaFacts, today: "2026-03-02" });
  assert.deepEqual(again.areas.unfinished, memory.areas.unfinished, "rerunning the handoff is idempotent");
});

test("the trusted handoff keeps the old baseline when leads cannot be saved", () => {
  const base = () => ({ areas: {
    next_area: "servers", retry_area: null, history: {}, unfinished: [], spec_operations: ["GET /a"],
  } });
  const unavailable = base();
  assert.match(prepareHandoff({ memory: unavailable, today: "2026-03-01", areaFacts: {
    mode: "scheduled", current_spec_operations: null, new_spec_operations: null,
  } }).baseline_blocked, /spec was unavailable/);
  assert.deepEqual(unavailable.areas.spec_operations, ["GET /a"]);

  const full = base();
  full.areas.unfinished = Array.from({ length: 100 }, (_, index) => ({
    id: `item-${index}`, area: "servers", summary: "s", next_action: "n", noticed_at: "2026-01-01", source_operation: null,
  }));
  const blocked = prepareHandoff({ memory: full, today: "2026-03-01", areaFacts: {
    mode: "scheduled", current_spec_operations: ["GET /a", "GET /b"], new_spec_operations: ["GET /b"],
    new_spec_operation_areas: { "GET /b": "servers" },
  } });
  assert.match(blocked.baseline_blocked, /100 unfinished-item limit/);
  assert.equal(full.areas.unfinished.length, 100);
  assert.deepEqual(full.areas.spec_operations, ["GET /a"]);
  assert.deepEqual(blocked.spec_operations, ["GET /a"]);

  const malformed = base();
  malformed.areas.unfinished = { not: "a list" };
  assert.match(prepareHandoff({ memory: malformed, today: "2026-03-01", areaFacts: {
    mode: "manual", current_spec_operations: ["GET /a", "GET /b"], new_spec_operations: ["GET /b"],
  } }).baseline_blocked, /not a list/);
  assert.deepEqual(malformed.areas.spec_operations, ["GET /a"]);

  const repair = base();
  const snapshot = structuredClone(repair);
  assert.equal(prepareHandoff({ memory: repair, today: "2026-03-01", areaFacts: { mode: "repair" } }), null);
  assert.deepEqual(repair, snapshot, "repair mode never changes memory");
});

test("a discovery run must report its result consistently with the work it leaves behind", () => {
  const before = { next_area: "servers", retry_area: null, history: {} };
  const manualFacts = {
    mode: "manual", selected: { id: "servers", name: "Servers" }, rotation_before: before,
    handoff: { spec_operations: ["GET /a"] },
  };
  const item = {
    id: "servers-create-flags", area: "servers", summary: "Compare create flags",
    next_action: "Check the remaining request fields", noticed_at: "2026-03-01", source_operation: null,
  };
  const areas = { ...before, unfinished: [], spec_operations: ["GET /a"], run_result: null };
  const check = (changes, facts = manualFacts) =>
    () => validateMemoryTransition({ memory: { areas: { ...areas, ...changes } }, areaFacts: facts, today: "2026-03-01" });

  // Run 46389864111: an incomplete manual Servers run published findings but saved no result or item.
  assert.throws(check({}), /did not record its area result/);
  assert.throws(check({ run_result: { area: "servers", result: "incomplete" } }), /must retain at least one item/);
  assert.equal(check({ run_result: { area: "servers", result: "incomplete" }, unfinished: [item] })(), true);
  assert.equal(check({ run_result: { area: "servers", result: "complete" } })(), true);
  assert.throws(check({ run_result: { area: "servers", result: "complete" }, unfinished: [item] }),
    /completed area cannot retain/);
  assert.throws(check({ run_result: { area: "networking", result: "complete" } }), /did not record its area result/);
  for (const bad of [{ area: "servers" }, { area: "Servers", result: "complete" },
    { area: "servers", result: "done" }, { area: "servers", result: "complete", extra: 1 }, "complete"]) {
    assert.throws(check({ run_result: bad }), /run_result must be null or exactly/);
  }
  assert.throws(check({ run_result: { area: "servers", result: "complete" }, spec_operations: ["GET /a", "GET /b"] }),
    /baseline differs/);
  assert.throws(check({ run_result: { area: "servers", result: "complete" }, spec_operations: null }), /baseline differs/);
  const { handoff, ...withoutHandoff } = manualFacts;
  assert.ok(handoff);
  assert.throws(check({ run_result: { area: "servers", result: "complete" } }, withoutHandoff), /handoff facts are missing/);

  const commandFacts = { ...manualFacts, mode: "command", selected: null };
  assert.equal(check({}, commandFacts)(), true);
  assert.throws(check({ run_result: { area: "servers", result: "complete" } }, commandFacts), /must stay null/);

  const scheduledFacts = { ...manualFacts, mode: "scheduled", order: ["servers", "networking"] };
  const visit = { servers: { last_visit: "2026-03-01", result: "complete", incomplete_visits: 0 } };
  const scheduled = { next_area: "networking", retry_area: null, history: visit };
  assert.equal(check({ ...scheduled, run_result: { area: "servers", result: "complete" } }, scheduledFacts)(), true);
  assert.throws(check(scheduled, scheduledFacts), /did not record its area result/);
  assert.throws(check({ ...scheduled, run_result: { area: "servers", result: "incomplete" }, unfinished: [item] },
    scheduledFacts), /must match the scheduled area's recorded result/);
});
