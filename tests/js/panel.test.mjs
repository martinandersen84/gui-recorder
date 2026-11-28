import assert from "node:assert/strict";
import { test } from "node:test";

import { SAMPLE_TREE, createPanel } from "./harness.mjs";

test("panel loads the tree and renders every section", async () => {
  const { panel, sent } = createPanel();
  await panel._load();
  panel._expanded.add("dev1"); // device rows only list their entities when expanded
  panel._render();

  assert.equal(sent[0].type, "gui_recorder/get_tree");
  const html = panel.shadowRoot.innerHTML;
  for (const text of ["sensor.kitchen_power", "switch.kitchen", "sun.sun", "sensor.gone", "sensor.removed"]) {
    assert.ok(html.includes(text), `missing ${text}`);
  }
});

test("names coming from Home Assistant are HTML-escaped", async () => {
  const { panel } = createPanel();
  await panel._load();

  const html = panel.shadowRoot.innerHTML;
  assert.ok(html.includes("Kitchen &lt;plug&gt;"));
  assert.ok(!html.includes("Kitchen <plug>"));
});

test("the filter narrows the rendered entities", async () => {
  const { panel } = createPanel();
  await panel._load();

  panel._filter = "sun";
  panel._render();
  const html = panel.shadowRoot.innerHTML;
  assert.ok(html.includes("sun.sun"));
  assert.ok(!html.includes("sensor.kitchen_power"));
});

test("toggling an entity sends set_entity and reloads the tree", async () => {
  const { panel, sent } = createPanel();
  await panel._load();
  sent.length = 0;

  await panel._setEntity("switch.kitchen", true, "dev1");
  // The message object is created inside the panel's VM context, so compare by value.
  assert.equal(JSON.stringify(sent[0]), JSON.stringify({ type: "gui_recorder/set_entity", entity_id: "switch.kitchen", recorded: true }));
  assert.ok(sent.some((msg) => msg.type === "gui_recorder/get_tree"));
});

test("purging an entity asks for confirmation and does nothing when declined", async () => {
  const { panel, sent, confirms } = createPanel({ confirm: false });
  await panel._load();
  sent.length = 0;

  await panel._purgeEntity("sensor.kitchen_power", "dev1");
  assert.equal(confirms.length, 1);
  assert.equal(sent.length, 0);
});

test("stale statistics trigger an analysis on load", async () => {
  const tree = structuredClone(SAMPLE_TREE);
  tree.stats.generated_at = null;
  const { panel, sent } = createPanel({
    tree,
    handlers: { "gui_recorder/analyze_db": () => ({ ok: true, stats: { error: null } }) },
  });
  await panel._load();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(sent.some((msg) => msg.type === "gui_recorder/analyze_db"));
});
