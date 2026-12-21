// Issue #32: the device switch and the bulk buttons only touch what the filter
// shows. Issue #30: purging every obsolete record at once.
import assert from "node:assert/strict";
import { test } from "node:test";

import { SAMPLE_TREE, createPanel } from "./harness.mjs";

// The harness has no DOM. Hand the panel fake controls so that the listeners
// _render() attaches can be fired, with the entity lists they were given.
async function rendered({ filter = "", tree, handlers, confirm } = {}) {
  const created = createPanel({ tree, handlers, confirm });
  const { panel, sent, confirms } = created;
  await panel._load();
  const byId = {};
  const deviceSwitch = {
    dataset: {},
    checked: false,
    closest: () => null,
    getAttribute: () => "dev1",
    addEventListener(_type, listener) { this.listener = listener; },
  };
  panel.shadowRoot.getElementById = (id) => {
    if (id === "filter" || !panel.shadowRoot.innerHTML.includes(`id="${id}"`)) return null;
    return { addEventListener: (_type, listener) => { byId[id] = listener; } };
  };
  panel.shadowRoot.querySelectorAll = (selector) => (selector === "input[data-kind='device']" ? [deviceSwitch] : []);
  panel._filter = filter;
  panel._render();
  sent.length = 0;
  confirms.length = 0;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
  return {
    ...created,
    html: () => panel.shadowRoot.innerHTML,
    click: async (id) => { byId[id](); await settle(); },
    toggleDevice: async (checked) => {
      deviceSwitch.checked = checked;
      deviceSwitch.listener({ currentTarget: deviceSwitch });
      await settle();
    },
  };
}

const same = (actual, expected) => assert.equal(JSON.stringify(actual), JSON.stringify(expected));

test("without a filter the device switch changes the whole device", async () => {
  const { toggleDevice, sent } = await rendered();
  await toggleDevice(false);
  same(sent[0], { type: "gui_recorder/set_device", device_id: "dev1", recorded: false });
});

test("with a filter the device switch only changes the matching entities", async () => {
  const { toggleDevice, sent, html } = await rendered({ filter: "power" });
  assert.ok(html().includes("Applies only to the 1 of 2 entities matching the filter"));
  await toggleDevice(false);
  same(sent[0], { type: "gui_recorder/set_entities_bulk", entity_ids: ["sensor.kitchen_power"], recorded: false });
});

test("a filter that only matches the device itself keeps the switch on the whole device", async () => {
  const { toggleDevice, sent, html } = await rendered({ filter: "acme p1" });
  assert.ok(!html().includes("Applies only to"));
  await toggleDevice(true);
  same(sent[0], { type: "gui_recorder/set_device", device_id: "dev1", recorded: true });
});

test("purging a device warns about entities the filter hides", async () => {
  const { panel, confirms } = await rendered({ filter: "power", confirm: false });
  await panel._purgeDevice("dev1");
  assert.match(confirms[0], /ALL entities of "Kitchen <plug>", including 1 hidden by the current filter/);

  const unfiltered = await rendered({ confirm: false });
  await unfiltered.panel._purgeDevice("dev1");
  assert.doesNotMatch(unfiltered.confirms[0], /hidden/);
});

test("the filter card acts on devices and unassigned entities together", async () => {
  const tree = structuredClone(SAMPLE_TREE);
  tree.orphans.push({ ...tree.orphans[0], entity_id: "sensor.solar_power", name: "Solar", platform: "template", domain: "sensor", recorded: false });
  const { click, sent, confirms, html } = await rendered({ tree, filter: "power" });
  assert.ok(html().includes("2 filtered entities · 1 recorded"));

  await click("filtered-deselect-all");
  assert.equal(confirms.length, 1);
  same(sent[0], { type: "gui_recorder/set_entities_bulk", entity_ids: ["sensor.kitchen_power", "sensor.solar_power"], recorded: false });
});

test("the filter card has no bulk buttons without a filter", async () => {
  const { html } = await rendered();
  assert.ok(!html().includes("filtered-select-all"));
});

function treeWithObsolete() {
  const tree = structuredClone(SAMPLE_TREE);
  tree.obsolete.push({ ...tree.obsolete[0], entity_id: "sensor.old_plug", name: "sensor.old_plug", record_count: 3 });
  return tree;
}

const PURGED = { "gui_recorder/purge_obsolete_entities": (msg) => ({ ok: true, purged_entities: msg.entity_ids.length, skipped_entities: 0, stats: { error: null } }) };

test("purging all obsolete records confirms once and sends the list shown", async () => {
  const { click, sent, confirms, panel } = await rendered({ tree: treeWithObsolete(), handlers: PURGED });
  await click("purge-obsolete");

  assert.equal(confirms.length, 1);
  assert.match(confirms[0], /10 records\) of 2 obsolete entities\./);
  same(sent[0], { type: "gui_recorder/purge_obsolete_entities", entity_ids: ["sensor.gone", "sensor.old_plug"] });
  assert.ok(sent.some((msg) => msg.type === "gui_recorder/get_tree"));
  assert.ok(!sent.some((msg) => msg.type === "gui_recorder/analyze_db"));
  assert.match(panel._message, /Purge completed for 2 obsolete entities\. Data updated\./);
  assert.equal(panel._isPurgeBusy(), false);
});

test("with a filter only the matching obsolete records are purged", async () => {
  const { click, sent, confirms, html } = await rendered({ tree: treeWithObsolete(), handlers: PURGED, filter: "old_plug" });
  assert.ok(html().includes("Purge all filtered"));
  await click("purge-obsolete");
  assert.match(confirms[0], /1 obsolete entity matching the current filter/);
  same(sent[0].entity_ids, ["sensor.old_plug"]);
});

test("declining the prompt purges nothing", async () => {
  const { click, sent } = await rendered({ tree: treeWithObsolete(), confirm: false });
  await click("purge-obsolete");
  assert.equal(sent.length, 0);
});

test("entities left alone are reported, and a missing analysis asks for a manual refresh", async () => {
  const { click, panel } = await rendered({
    tree: treeWithObsolete(),
    handlers: { "gui_recorder/purge_obsolete_entities": () => ({ ok: true, purged_entities: 1, skipped_entities: 1, stats: null }) },
  });
  await click("purge-obsolete");
  assert.match(panel._message, /Purge completed for 1 obsolete entity\. 1 left alone/);
  assert.match(panel._message, /Update data/);
  assert.equal(panel._refreshRecommended, true);
});

test("a refused purge shows the reason and frees the buttons", async () => {
  const { click, panel } = await rendered({
    tree: treeWithObsolete(),
    handlers: { "gui_recorder/purge_obsolete_entities": () => { throw new Error("Home Assistant is still starting"); } },
  });
  await click("purge-obsolete");
  assert.match(panel._message, /Error purging obsolete entities: Home Assistant is still starting/);
  assert.equal(panel._isPurgeBusy(), false);
});
