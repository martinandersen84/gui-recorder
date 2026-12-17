// Tests for the panel's pure helpers. Run with: node --test tests/js/*.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildMemberIndex,
  effective,
  inherited,
  membersOf,
  previewBytes,
  search,
  splitDays,
} from "../../custom_components/keepwise/frontend/model.js";

const reg = {
  entities: {
    "sensor.cpu": { device_id: "nas", labels: ["noisy"] },
    "sensor.disk": { device_id: "nas", labels: [] },
    "sensor.outdoor": { device_id: "weather", area_id: "garden", labels: [] },
  },
  devices: { nas: { name: "NAS", area_id: "cellar", labels: [] }, weather: { name: "Weather station" } },
  areas: { cellar: { name: "Cellar" }, garden: { name: "Garden" } },
  labels: { noisy: { name: "Noisy" } },
  names: { "sensor.cpu": "CPU temperature" },
};
reg.memberIndex = buildMemberIndex(reg);

const settings = (exceptions = []) => ({ raw_days: 30, long_term_days: 0, exceptions });
const exc = (kind, id, raw_days = null, long_term_days = null) => ({ kind, id, raw_days, long_term_days });

test("splitDays picks the largest whole unit", () => {
  assert.deepEqual(splitDays(730), { count: 2, unit: "years" });
  assert.deepEqual(splitDays(14), { count: 2, unit: "weeks" });
  assert.deepEqual(splitDays(10), { count: 10, unit: "days" });
  assert.deepEqual(splitDays(2 / 24), { count: 2, unit: "hours" });
  assert.equal(splitDays(0), null);
});

test("members of devices, areas and labels", () => {
  assert.deepEqual(membersOf("device", "nas", reg).sort(), ["sensor.cpu", "sensor.disk"]);
  // Entities without their own area use their device's area.
  assert.deepEqual(membersOf("area", "cellar", reg).sort(), ["sensor.cpu", "sensor.disk"]);
  assert.deepEqual(membersOf("area", "garden", reg), ["sensor.outdoor"]);
  assert.deepEqual(membersOf("label", "noisy", reg), ["sensor.cpu"]);
});

test("precedence: entity, device, area, label, global", () => {
  const s = settings([exc("label", "noisy", 2), exc("area", "cellar", 7), exc("device", "nas", 60), exc("entity", "sensor.cpu", 1)]);
  assert.deepEqual(effective("sensor.cpu", "raw_days", s, reg), { days: 1, source: "entity" });
  assert.deepEqual(effective("sensor.disk", "raw_days", s, reg), { days: 60, source: "device" });
  assert.deepEqual(effective("sensor.outdoor", "raw_days", s, reg), { days: 30, source: "global" });
  assert.deepEqual(inherited("sensor.cpu", "raw_days", s, reg), { days: 60, source: "device" });
  // A field left empty falls through to the next level.
  assert.deepEqual(effective("sensor.cpu", "long_term_days", s, reg), { days: 0, source: "global" });
});

test("several labels: the longest duration wins, forever beats everything", () => {
  const r = { ...reg, entities: { ...reg.entities, "sensor.x": { labels: ["a", "b"] } } };
  assert.equal(effective("sensor.x", "raw_days", settings([exc("label", "a", 3), exc("label", "b", 90)]), r).days, 90);
  assert.equal(effective("sensor.x", "long_term_days", settings([exc("label", "a", null, 365), exc("label", "b", null, 0)]), r).days, 0);
});

test("preview shrinks with shorter durations", () => {
  const analysis = {
    entities: { "sensor.cpu": [9000, 0], "sensor.outdoor": [900, 700] },
    bytes_per_state: 100,
    bytes_per_stat: 50,
    raw_days_covered: 90,
    keep_days: 90,
    generated_at: 1000 * 86400,
    oldest_statistic_ts: 300 * 86400,
  };
  const now = previewBytes(analysis, { raw_days: 90, long_term_days: 0, exceptions: [] }, reg);
  assert.equal(now, 9900 * 100 + 700 * 50);
  const shorter = previewBytes(analysis, { raw_days: 30, long_term_days: 350, exceptions: [] }, reg);
  assert.equal(shorter, 3300 * 100 + 700 * 50 * 0.5);
});

test("search finds entities, devices, areas and labels and sorts by size", () => {
  const sizes = { "sensor.cpu": 5, "sensor.disk": 1, "sensor.outdoor": 3 };
  const { items } = search("e", reg, (id) => sizes[id] || 0, 30, "size");
  assert.ok(items.length >= 4);
  assert.ok(items.every((it, i) => i === 0 || items[i - 1].bytes >= it.bytes));
  assert.deepEqual(search("cpu temp", reg, () => 0).items.map((i) => i.id), ["sensor.cpu"]);
  assert.equal(search("   ", reg, () => 0).total, 0);
});
