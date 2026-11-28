// Issue #26: with "Auto-update data after purge" off, a purge must not start an
// analysis nor claim that one is running.
import assert from "node:assert/strict";
import { test } from "node:test";

import { SAMPLE_TREE, createPanel } from "./harness.mjs";

const ANALYZE = "gui_recorder/analyze_db";
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

function treeWith(autoUpdate) {
  const tree = structuredClone(SAMPLE_TREE);
  tree.auto_update_data = autoUpdate;
  return tree;
}

async function loadedPanel(autoUpdate, handlers) {
  const created = createPanel({
    tree: treeWith(autoUpdate),
    handlers: { [ANALYZE]: () => ({ ok: true, stats: { error: null } }), ...handlers },
  });
  await created.panel._load();
  created.sent.length = 0;
  return created;
}

const analyses = (sent) => sent.filter((msg) => msg.type === ANALYZE).length;

function assertManualRefreshMessage(panel, sent) {
  assert.equal(analyses(sent), 0);
  assert.doesNotMatch(panel._message, /refreshing/i);
  assert.match(panel._message, /purge(d| completed)/i);
  assert.match(panel._message, /update data/i);
  assert.equal(panel._refreshRecommended, true);
}

test("purging an entity with auto-update off sends no analysis and does not claim a refresh", async () => {
  const { panel, sent } = await loadedPanel(false, {
    "gui_recorder/purge_entity": () => ({ ok: true, refresh_required: true, stats: null }),
  });

  await panel._purgeEntity("sensor.kitchen_power", "dev1");
  await tick();

  assert.equal(sent[0].type, "gui_recorder/purge_entity");
  assertManualRefreshMessage(panel, sent);
  assert.ok(panel._message.includes("sensor.kitchen_power"));
});

test("purging an entity with auto-update on and no stats in the result starts an analysis", async () => {
  const { panel, sent } = await loadedPanel(true, {
    "gui_recorder/purge_entity": () => ({ ok: true, refresh_required: true, stats: null }),
  });

  await panel._purgeEntity("sensor.kitchen_power", "dev1");
  await tick();

  assert.equal(analyses(sent), 1);
});

test("purging an entity with stats in the result reloads the tree without a second analysis", async () => {
  const { panel, sent } = await loadedPanel(true, {
    "gui_recorder/purge_entity": () => ({ ok: true, refresh_required: true, stats: { error: null } }),
  });

  await panel._purgeEntity("sensor.kitchen_power", "dev1");
  await tick();

  assert.equal(analyses(sent), 0);
  assert.ok(sent.some((msg) => msg.type === "gui_recorder/get_tree"));
  assert.match(panel._message, /Data updated/);
  assert.equal(panel._refreshRecommended, false);
});

test("purging a device with auto-update off sends no analysis and does not claim a refresh", async () => {
  const { panel, sent } = await loadedPanel(false, {
    "gui_recorder/purge_device": () => ({ ok: true, refresh_required: true, purged_entities: 2, stats: null }),
  });

  await panel._purgeDevice("dev1");
  await tick();

  assert.equal(sent[0].type, "gui_recorder/purge_device");
  assertManualRefreshMessage(panel, sent);
  assert.ok(panel._message.includes("2 entities"));
});

test("purging a device with auto-update on and no stats in the result starts an analysis", async () => {
  const { panel, sent } = await loadedPanel(true, {
    "gui_recorder/purge_device": () => ({ ok: true, refresh_required: true, purged_entities: 2, stats: null }),
  });

  await panel._purgeDevice("dev1");
  await tick();

  assert.equal(analyses(sent), 1);
});

test("global purge with auto-update off does not claim a refresh", async () => {
  const { panel, sent } = await loadedPanel(false);

  await panel._purgeAll();
  await tick();

  assert.equal(sent[0].type, "gui_recorder/purge_all");
  assertManualRefreshMessage(panel, sent);
});

test("global purge with auto-update on starts an analysis", async () => {
  const { panel, sent } = await loadedPanel(true);

  await panel._purgeAll();
  await tick();

  assert.equal(analyses(sent), 1);
});

test("purging excluded entities with auto-update off does not claim a refresh", async () => {
  const { panel, sent } = await loadedPanel(false);

  await panel._purgeExcludedEntities();
  await tick();

  assert.equal(sent[0].type, "gui_recorder/purge_excluded_entities");
  assertManualRefreshMessage(panel, sent);
});

test("purging excluded entities with auto-update on starts an analysis", async () => {
  const { panel, sent } = await loadedPanel(true);

  await panel._purgeExcludedEntities();
  await tick();

  assert.equal(analyses(sent), 1);
});
