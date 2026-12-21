"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const config = require("./areas.json");

const methods = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const validAreaId = value => typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,99}$/.test(value);
const validDate = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(`${value}T00:00:00Z`));
const validHistoryEntry = (area, visit) => validAreaId(area) && isObject(visit) &&
  Object.keys(visit).sort().join(",") === "incomplete_visits,last_visit,result" &&
  validDate(visit.last_visit) && ["complete", "incomplete"].includes(visit.result) &&
  Number.isInteger(visit.incomplete_visits) && visit.incomplete_visits >= 0 &&
  visit.incomplete_visits <= 100 &&
  (visit.result === "complete" ? visit.incomplete_visits === 0 : visit.incomplete_visits >= 1);
const normalized = value => value.toLowerCase().replace(/_/g, "-");
const slug = value => normalized(value).replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const title = value => value.split(/[-_]/).map(part =>
  part ? `${part[0].toUpperCase()}${part.slice(1)}` : "").join(" ");

function commandFolders(root) {
  const dir = path.join(root, "internal/commands");
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !config.ignoredCommands.includes(entry.name))
    .map(entry => entry.name).sort();
}

function operationIds(spec) {
  if (!isObject(spec?.paths)) throw new Error("OpenAPI spec has no paths object");
  const result = [];
  for (const [route, operations] of Object.entries(spec.paths)) {
    if (!isObject(operations)) continue;
    for (const [method, operation] of Object.entries(operations)) {
      if (methods.has(method.toLowerCase()) && isObject(operation)) {
        result.push(`${method.toUpperCase()} ${route}`);
      }
    }
  }
  return result.sort();
}

function operationTags(spec) {
  const result = new Map();
  if (!isObject(spec?.paths)) return result;
  for (const [route, operations] of Object.entries(spec.paths)) {
    if (!isObject(operations)) continue;
    for (const [method, operation] of Object.entries(operations)) {
      if (methods.has(method.toLowerCase()) && isObject(operation)) {
        result.set(`${method.toUpperCase()} ${route}`,
          Array.isArray(operation.tags) ? operation.tags.filter(tag => typeof tag === "string") : []);
      }
    }
  }
  return result;
}

function operationArea(tags, areas) {
  for (const tag of tags.map(normalized)) {
    const area = areas.find(candidate => (candidate.tags ?? []).map(normalized).includes(tag) ||
      (candidate.commands ?? []).map(normalized).includes(tag));
    if (area) return area.id;
  }
  return config.unclassified.id;
}

function discoverAreas(root, spec, unfinished = []) {
  const folders = commandFolders(root);
  const folderSet = new Set(folders);
  const assignedFolders = new Set();
  const areas = [];

  for (const group of config.groups) {
    const commands = group.commands.filter(command => folderSet.has(command));
    if (!commands.length) continue;
    commands.forEach(command => assignedFolders.add(command));
    areas.push({ id: group.id, name: group.name, commands, tags: group.tags });
  }

  for (const command of folders.filter(folder => !assignedFolders.has(folder))) {
    const id = `cli-${slug(command)}`;
    areas.push({ id, name: title(command), commands: [command], tags: [] });
  }

  const activeTagGroups = new Set(config.groups.filter(group => group.commands.some(command => folderSet.has(command)))
    .flatMap(group => group.tags.map(normalized)));
  const knownCommandNames = new Set(folders.map(normalized));
  const tags = Array.isArray(spec?.tags) ? spec.tags.map(tag => tag?.name).filter(name => typeof name === "string") : [];
  if (isObject(spec?.paths)) {
    for (const operations of Object.values(spec.paths)) {
      if (!isObject(operations)) continue;
      for (const [method, operation] of Object.entries(operations)) {
        if (methods.has(method.toLowerCase()) && Array.isArray(operation?.tags)) {
          tags.push(...operation.tags.filter(tag => typeof tag === "string"));
        }
      }
    }
  }
  const unmatchedTags = [...new Set(tags.filter(tag =>
    !activeTagGroups.has(normalized(tag)) && !knownCommandNames.has(normalized(tag))))].sort();
  const unclassified = { ...config.unclassified, tags: unmatchedTags, commands: [] };
  if (unclassified.tags.length) areas.push(unclassified);

  const manualAreas = [...areas, ...(areas.some(area => area.id === unclassified.id) ? [] : [unclassified])];
  const present = new Set(areas.map(area => area.id));
  const pendingAreas = [...new Set(unfinished.filter(item => isObject(item) && validAreaId(item.area))
    .map(item => item.area))].sort();
  for (const id of pendingAreas) {
    if (present.has(id)) continue;
    const known = config.groups.find(group => group.id === id) ??
      (id === config.unclassified.id ? config.unclassified : null);
    areas.push({ id, name: known?.name ?? `Unfinished: ${id}`, commands: [], tags: [], retained_for_unfinished: true });
  }

  return {
    areas,
    manualAreas,
    commandFolders: folders,
    unmatchedTags,
  };
}

function initialState() {
  return {
    next_area: config.groups[0].id,
    retry_area: null,
    history: {},
    unfinished: [],
    spec_operations: null,
    run_result: null,
  };
}

function historyBaseline(history, available = []) {
  if (!isObject(history)) return { error: "Area history is not an object; a maintainer must restore the recoverable history." };
  if (Object.keys(history).length > 100) {
    return { error: "Area history exceeds its entry limit; a maintainer must reconcile it without discarding recoverable records." };
  }
  const entries = [];
  const repairs = [];
  const ids = new Set();
  const known = [...config.groups, config.unclassified, ...available];
  for (const [key, visit] of Object.entries(history)) {
    let id = key;
    if (!validAreaId(key)) {
      const matches = [...new Set(known.filter(area => area.name.toLowerCase() === key.toLowerCase())
        .map(area => area.id))];
      if (matches.length !== 1) {
        return { error: "A history key has no unambiguous area ID; a maintainer must repair it." };
      }
      [id] = matches;
      repairs.push({ from: key, to: id });
    }
    if (ids.has(id)) {
      return { error: "Multiple history keys refer to the same area; a maintainer must reconcile them without losing history." };
    }
    ids.add(id);
    entries.push([id, visit]);
  }
  return { history: Object.fromEntries(entries), repairs };
}

function chooseArea({ event, command, requestedArea, state, available, manualAreas }) {
  if (event === "schedule") {
    const next = typeof state.next_area === "string" ? state.next_area : available[0]?.id;
    const selected = available.find(area => area.id === next) ?? available[0];
    if (!selected) throw new Error("No CLI areas are available for scheduled discovery");
    return { mode: "scheduled", selected, scheduledAreaWasMissing: selected.id !== next };
  }
  if (event === "workflow_dispatch" && !String(command ?? "").trim()) {
    const selected = manualAreas.find(area => area.name === requestedArea);
    if (!selected) throw new Error(`Unknown manual area "${requestedArea ?? ""}". Choose one of the workflow dropdown areas.`);
    return { mode: "manual", selected, scheduledAreaWasMissing: false };
  }
  return { mode: "command", selected: null, scheduledAreaWasMissing: false };
}

function usableUnfinishedItems(state) {
  const unfinished = Array.isArray(state.unfinished) ? state.unfinished : [];
  return unfinished.filter(item => isObject(item) && validAreaId(item.area));
}

function areaStateRepairReason(memory, state, available) {
  if (Object.hasOwn(memory, "areas") && !isObject(memory.areas)) {
    return "Area memory is not an object; a maintainer must restore it.";
  }
  if (!validAreaId(state.next_area) || !(state.retry_area === null || validAreaId(state.retry_area)) ||
      (state.retry_area !== null && state.retry_area !== state.next_area)) {
    return "The saved rotation cursor is malformed; a maintainer must restore it.";
  }
  return historyBaseline(state.history, available).error ?? null;
}

// The spec only adds the catch-all area, whose name is always known, so this matches facts().
function memoryRepairReason({ root, memory }) {
  if (!isObject(memory)) return "Area rotation memory must be a JSON object; a maintainer must restore it.";
  const state = isObject(memory.areas) ? memory.areas : initialState();
  return areaStateRepairReason(memory, state, discoverAreas(root, null, usableUnfinishedItems(state)).areas);
}

function facts({ root, specPath, memoryPath, event, command, requestedArea, memoryRepairRequired = false,
  memoryRepairReason: migratedRepairReason = "" }) {
  const spec = specPath ? JSON.parse(fs.readFileSync(specPath, "utf8")) : null;
  if (!spec && event === "schedule" && !memoryRepairRequired) {
    throw new Error("OpenAPI spec is unavailable; scheduled rotation cannot safely advance. Retry after the spec is available.");
  }
  let memory;
  if (memoryRepairRequired) {
    memory = {};
  } else {
    try {
      memory = JSON.parse(fs.readFileSync(memoryPath, "utf8"));
    } catch (error) {
      throw new Error(`Cannot read area rotation memory: ${error.message}`);
    }
    if (!isObject(memory)) throw new Error("Area rotation memory must be a JSON object");
  }
  const state = isObject(memory.areas) ? memory.areas : initialState();
  const usableUnfinished = usableUnfinishedItems(state);
  const invalidUnfinishedAreas = !Array.isArray(state.unfinished) ||
    usableUnfinished.length !== state.unfinished.length;
  const discovered = discoverAreas(root, spec, usableUnfinished);
  const baseline = historyBaseline(state.history, discovered.areas);
  const repairReason = memoryRepairRequired
    ? (String(migratedRepairReason ?? "").trim() || "Legacy approval records could not be verified.")
    : areaStateRepairReason(memory, state, discovered.areas);
  const selected = repairReason ? { mode: "repair", selected: null, scheduledAreaWasMissing: false } : chooseArea({
    event, command, requestedArea, state,
    available: discovered.areas, manualAreas: discovered.manualAreas,
  });
  const currentOperations = spec ? operationIds(spec) : null;
  const previousOperations = Array.isArray(state.spec_operations) ? state.spec_operations : null;
  const previousSet = previousOperations ? new Set(previousOperations) : null;
  const newOperations = currentOperations && previousSet
    ? currentOperations.filter(operation => !previousSet.has(operation)) : null;
  const knownDropdown = config.groups.map(group => group.name).concat(config.unclassified.name);
  const discoveredNames = discovered.manualAreas.map(area => area.name);
  const missingDropdown = discoveredNames.filter(name => !knownDropdown.includes(name));
  const obsoleteDropdown = knownDropdown.filter(name => !discoveredNames.includes(name) &&
    name !== config.unclassified.name);
  const before = {
    next_area: state.next_area,
    retry_area: state.retry_area,
    history: state.history,
  };
  return {
    mode: selected.mode,
    selected: selected.selected && { id: selected.selected.id, name: selected.selected.name },
    scheduled_area_was_missing: selected.scheduledAreaWasMissing,
    order: discovered.areas.map(area => area.id),
    available: discovered.areas,
    command_folders: discovered.commandFolders,
    unmatched_spec_tags: discovered.unmatchedTags,
    current_spec_operations: currentOperations,
    previous_spec_operations_available: previousOperations !== null,
    new_spec_operations: newOperations,
    new_spec_operation_areas: newOperations
      ? Object.fromEntries(newOperations.map(operation =>
        [operation, operationArea(operationTags(spec).get(operation) ?? [], discovered.areas)]))
      : null,
    rotation_before: memoryRepairRequired ? null : before,
    repair_reason: repairReason,
    history_key_repairs: baseline.repairs ?? [],
    previous_unfinished: usableUnfinished,
    invalid_unfinished_areas: invalidUnfinishedAreas,
    invalid_history_container: !isObject(before.history),
    invalid_history_entries: Object.entries(isObject(before.history) ? before.history : {})
      .filter(([area, visit]) => !validHistoryEntry(area, visit)).map(([area]) => area),
    dropdown: { missing: missingDropdown, obsolete: obsoleteDropdown },
  };
}

const LEAD_NEXT_ACTION = "Check this operation against the official spec, the pinned published SDK, the current CLI " +
  "and existing issues. Remove this item once resolved; otherwise replace this text with the specific remaining check.";

// Runs before the AI. The trusted step, not the agent, owns the operation baseline: it saves every new-operation
// lead as an unfinished item first, so advancing the baseline can never lose a lead.
function prepareHandoff({ memory, areaFacts, today }) {
  if (areaFacts?.mode === "repair") return null;
  if (!isObject(memory) || !isObject(memory.areas)) throw new Error("Area memory must be initialized before the handoff");
  if (!validDate(today)) throw new Error("A valid date is required for the handoff");
  const state = memory.areas;
  state.run_result = null;
  const previous = state.spec_operations === null || Array.isArray(state.spec_operations) ? state.spec_operations : null;
  const current = areaFacts.current_spec_operations;
  const newOperations = areaFacts.new_spec_operations ?? [];
  const added = [];
  let blocked = null;
  if (!Array.isArray(current)) {
    blocked = "The OpenAPI spec was unavailable; the saved operation baseline was kept.";
  } else if (current.length > 2000 || current.some(operation => operation.length > 300)) {
    blocked = "The OpenAPI operation inventory exceeds the memory limits; the saved baseline was kept.";
  } else if (!Array.isArray(state.unfinished)) {
    blocked = "Unfinished items are not a list, so new-operation leads could not be saved; the saved baseline was kept.";
  } else if (newOperations.length) {
    const tracked = new Set(state.unfinished.filter(isObject).map(item => item.source_operation));
    const ids = new Set(state.unfinished.filter(isObject).map(item => item.id));
    const leads = newOperations.filter(operation => !tracked.has(operation)).map(operation => ({
      id: `new-op-${crypto.createHash("sha256").update(operation).digest("hex").slice(0, 16)}`,
      area: areaFacts.new_spec_operation_areas?.[operation] ?? config.unclassified.id,
      summary: `New operation in the OpenAPI spec: ${operation}`,
      next_action: LEAD_NEXT_ACTION,
      noticed_at: today,
      source_operation: operation,
    }));
    if (state.unfinished.length + leads.length > 100) {
      blocked = `Saving ${leads.length} new-operation leads would exceed the 100 unfinished-item limit; the saved baseline was kept.`;
    } else if (leads.some(item => ids.has(item.id))) {
      blocked = "A new-operation lead ID collides with an existing unfinished item; the saved baseline was kept.";
    } else {
      state.unfinished.push(...leads);
      added.push(...leads.map(item => item.id));
    }
  }
  state.spec_operations = blocked ? previous : [...current];
  return { spec_operations: state.spec_operations, added_unfinished: added, baseline_blocked: blocked };
}

function nextArea(order, current) {
  if (!order.length) throw new Error("Cannot advance an empty area rotation");
  const index = order.indexOf(current);
  return order[(index < 0 ? 0 : index + 1) % order.length];
}

function transition({ order, before, selectedArea, result }) {
  if (!["complete", "incomplete"].includes(result)) throw new Error("Area result must be complete or incomplete");
  const retrying = before.retry_area === selectedArea;
  if (result === "complete" || retrying) {
    return { next_area: nextArea(order, selectedArea), retry_area: null };
  }
  return { next_area: selectedArea, retry_area: selectedArea };
}

function validateMemoryTransition({ memory, areaFacts, today }) {
  if (areaFacts?.mode === "repair") {
    throw new Error(`Memory requires maintainer repair; publication and memory changes are blocked. ${areaFacts.repair_reason ?? "Restore and verify the original memory."}`);
  }
  const state = memory?.areas;
  const before = areaFacts?.rotation_before;
  const baseline = historyBaseline(before?.history, areaFacts?.available);
  if (baseline.error) throw new Error(`Memory requires maintainer repair; ${baseline.error}`);
  const validText = (value, limit) => typeof value === "string" && value.length > 0 && value.length <= limit;
  if (!isObject(state) || !isObject(before) || !isObject(before.history) ||
      typeof areaFacts.mode !== "string" || !validAreaId(state.next_area) ||
      !(state.retry_area === null || validAreaId(state.retry_area)) ||
      (state.retry_area !== null && state.retry_area !== state.next_area) ||
      !isObject(state.history) || Object.keys(state.history).length > 100 ||
      !Array.isArray(state.unfinished) || state.unfinished.length > 100 ||
      !(state.spec_operations === null || (Array.isArray(state.spec_operations) &&
        state.spec_operations.length <= 2000 &&
        state.spec_operations.every(value => validText(value, 300)) &&
        new Set(state.spec_operations).size === state.spec_operations.length))) {
    throw new Error("trusted area facts or prepared area memory are malformed");
  }
  const handoff = areaFacts.handoff;
  if (!isObject(handoff) || !(handoff.spec_operations === null || Array.isArray(handoff.spec_operations))) {
    throw new Error("trusted handoff facts are missing; blocking publication");
  }
  if (JSON.stringify(state.spec_operations) !== JSON.stringify(handoff.spec_operations)) {
    throw new Error("the OpenAPI operation baseline differs from the one the trusted step saved; the agent must not change it");
  }
  const runResult = state.run_result;
  if (!(runResult === null || (isObject(runResult) && Object.keys(runResult).sort().join(",") === "area,result" &&
      validAreaId(runResult.area) && ["complete", "incomplete"].includes(runResult.result)))) {
    throw new Error("areas.run_result must be null or exactly { area, result }");
  }
  for (const [area, visit] of Object.entries(state.history)) {
    if (!validHistoryEntry(area, visit)) {
      throw new Error(`area history entry for "${area}" is malformed`);
    }
  }
  const itemIDs = new Set();
  for (const item of state.unfinished) {
    if (!isObject(item) || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(item.id) ||
        itemIDs.has(item.id) || !validAreaId(item.area) || !validText(item.summary, 500) ||
        !validText(item.next_action, 500) || !validDate(item.noticed_at) ||
        !(item.source_operation === null || validText(item.source_operation, 300))) {
      throw new Error("an unfinished area item is malformed or duplicated");
    }
    itemIDs.add(item.id);
  }
  const historyPreservedOrRepaired = selected => {
    const oldEntries = Object.entries(baseline.history).filter(([area]) => area !== selected);
    const newKeys = Object.keys(state.history).filter(area => area !== selected);
    if (newKeys.length !== oldEntries.length) return false;
    if (oldEntries.some(([area]) => !Object.hasOwn(state.history, area))) return false;
    return oldEntries.filter(([area, visit]) => validHistoryEntry(area, visit)).every(([area, visit]) =>
      ["last_visit", "result", "incomplete_visits"].every(field => visit[field] === state.history[area][field]));
  };
  // Discovery runs must say how they ended, and that answer must agree with the unfinished work they leave behind.
  const checkReportedResult = selected => {
    if (runResult === null || runResult.area !== selected) {
      throw new Error("this discovery run did not record its area result in areas.run_result; blocking publication");
    }
    if (runResult.result === "complete" && state.unfinished.some(item => item.area === selected)) {
      throw new Error("a completed area cannot retain unfinished items");
    }
    const newOperations = new Set(areaFacts.new_spec_operations ?? []);
    const priorOperations = new Set((areaFacts.previous_unfinished ?? [])
      .filter(item => item.source_operation !== null)
      .map(item => item.source_operation));
    if (runResult.result === "incomplete" && !state.unfinished.some(item =>
      item.area === selected || (item.source_operation !== null &&
        (newOperations.has(item.source_operation) || priorOperations.has(item.source_operation))))) {
      throw new Error("an incomplete area must retain at least one item and its next action");
    }
  };
  if (areaFacts.mode === "scheduled") {
    const selected = areaFacts.selected?.id;
    const order = areaFacts.order;
    if (typeof selected !== "string" || !Array.isArray(order) || !order.includes(selected)) {
      throw new Error("scheduled area selection is missing or not in the trusted rotation");
    }
    const visit = state.history?.[selected];
    if (!visit || visit.last_visit !== today || !["complete", "incomplete"].includes(visit.result)) {
      throw new Error("scheduled area must record today's completed or incomplete result");
    }
    const oldVisit = Object.hasOwn(baseline.history, selected) ? baseline.history[selected] : null;
    const previousVisit = validHistoryEntry(selected, oldVisit) ? oldVisit : null;
    const previousCount = previousVisit?.incomplete_visits ?? 0;
    const expectedCount = visit.result === "complete" ? 0 :
      (previousVisit?.result === "incomplete" ? Math.min(previousCount + 1, 100) : 1);
    if (visit.incomplete_visits !== expectedCount) {
      throw new Error("scheduled area's incomplete-visit count is inconsistent");
    }
    if (!historyPreservedOrRepaired(selected)) throw new Error("scheduled run rewrote another area's valid history or discarded a malformed entry");
    checkReportedResult(selected);
    if (runResult.result !== visit.result) {
      throw new Error("areas.run_result must match the scheduled area's recorded result");
    }
    const expected = transition({
      order, before, selectedArea: selected, result: visit.result,
    });
    if (state.retry_area !== expected.retry_area || state.next_area !== expected.next_area) {
      throw new Error("scheduled area rotation did not follow the one-retry rule");
    }
  } else if (areaFacts.mode === "manual" || areaFacts.mode === "command") {
    if (state.next_area !== before.next_area || state.retry_area !== before.retry_area ||
        !historyPreservedOrRepaired(null)) {
      throw new Error("manual and command runs must not move or rewrite scheduled rotation history");
    }
    if (areaFacts.mode === "manual") {
      const selected = areaFacts.selected?.id;
      if (!validAreaId(selected)) throw new Error("manual area selection is missing");
      checkReportedResult(selected);
    } else if (runResult !== null) {
      throw new Error("command runs do not review an area; areas.run_result must stay null");
    }
  } else {
    throw new Error("unknown area-selection mode");
  }
  return true;
}

function dropdownInstructions({ missing, obsolete }) {
  const changes = [];
  for (const name of missing) {
    changes.push(`- Add "${name}" to the area options in .github/workflows/maintainer-agent.md.`);
  }
  for (const name of obsolete) {
    changes.push(`- Remove "${name}" from the area options in .github/workflows/maintainer-agent.md.`);
  }
  if (!changes.length) return "";
  return [
    "Manual area dropdown is out of date:",
    ...changes,
    "For a new CLI folder, first decide whether it belongs in an existing group in agent/maintainer/areas.json. If so, add it to that group's commands and do not create a separate dropdown entry. Otherwise add a new group and add its display name to the workflow options. Remove obsolete dropdown entries and stale group mappings when an area disappears.",
    "Then run `gh aw compile maintainer-agent maintainer-agent-discuss`.",
    "Run `node --test agent/maintainer/*.test.cjs` and fix any failures.",
    "Commit the workflow source, generated maintainer-agent.lock.yml, and areas.json if changed; push and merge through review.",
  ].join("\n");
}

module.exports = {
  config, commandFolders, operationIds, discoverAreas, initialState, facts, prepareHandoff, transition, nextArea,
  validateMemoryTransition, dropdownInstructions, memoryRepairReason,
};
