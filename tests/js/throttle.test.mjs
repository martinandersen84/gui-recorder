import assert from "node:assert/strict";
import { test } from "node:test";

import { SAMPLE_TREE, createPanel } from "./harness.mjs";

const COMMAND = "gui_recorder/create_throttled_sensor";

async function openPanel({ tree = SAMPLE_TREE, result } = {}) {
  const created = createPanel({ tree, handlers: result ? { [COMMAND]: () => result } : {} });
  await created.panel._load();
  created.panel._expanded.add("dev1");
  created.panel._render();
  return created;
}

test("only raw sensors offer the Throttle button", async () => {
  const tree = structuredClone(SAMPLE_TREE);
  const source = tree.devices[0].entities[0];
  const copy = "sensor.kitchen_power_throttled";
  source.filters = [{ entity_id: copy, title: "x", filter: "time_throttle", window_seconds: 90, disabled: false }];
  tree.orphans.push({ ...source, entity_id: copy, device_id: null, filters: [], filter_of: source.entity_id });
  const { panel } = await openPanel({ tree });
  const html = panel.shadowRoot.innerHTML;

  const buttons = [...html.matchAll(/data-throttle-entity="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(buttons, ["sensor.kitchen_power"]);
  assert.ok(html.includes(`→ <code>${copy}</code> (throttled every 1 min 30 s)`));
  assert.ok(html.includes("filtered copy of <code>sensor.kitchen_power</code>"));
});

test("submitting the dialog sends the chosen interval and closes it", async () => {
  const { panel, sent } = await openPanel({
    result: { ok: true, entity_id: "sensor.slow", name: "Slow", excluded_source: true, filtered_glob_hidden: true },
  });
  panel._openThrottleDialog("sensor.kitchen_power");
  Object.assign(panel._throttleDialog, { name: " Slow ", minutes: "2", seconds: "5" });
  await panel._submitThrottle();

  const msg = sent.find((m) => m.type === COMMAND);
  assert.equal(msg.entity_id, "sensor.kitchen_power");
  assert.equal(msg.name, "Slow");
  assert.equal(msg.window_seconds, 125);
  assert.equal(msg.exclude_source, true);
  assert.equal(panel._throttleDialog, null);
  assert.ok(panel._message.includes("left out by your manual include/exclude filters"));
});

test("an invalid interval is not sent and a backend error keeps the dialog open", async () => {
  const { panel, sent } = await openPanel({ result: { ok: false, error: "nope <b>" } });
  panel._openThrottleDialog("sensor.kitchen_power");
  Object.assign(panel._throttleDialog, { minutes: 0, seconds: 0 });
  await panel._submitThrottle();
  assert.equal(sent.filter((m) => m.type === COMMAND).length, 0);

  panel._throttleDialog.minutes = 1;
  await panel._submitThrottle();
  assert.equal(sent.filter((m) => m.type === COMMAND).length, 1);
  assert.equal(panel._throttleDialog.busy, false);
  assert.ok(panel.shadowRoot.innerHTML.includes("nope &lt;b&gt;"));
});
