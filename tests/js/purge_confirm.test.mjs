// The whole-database purge runs with the SAVED purge_keep_days (see ws_purge_all),
// so the confirmation and the note under the button must state that value and
// not whatever is typed, unsaved, in the retention input box.
import assert from "node:assert/strict";
import { test } from "node:test";

import { SAMPLE_TREE, createPanel } from "./harness.mjs";

function treeWithRetention(days) {
  const tree = structuredClone(SAMPLE_TREE);
  tree.purge_keep_days = days;
  return tree;
}

// Same thing the "input" listener of #purge-keep-days does.
function typeRetention(panel, value) {
  panel._keepDaysValue = value;
}

function purgeNote(panel) {
  const html = panel.shadowRoot.innerHTML;
  const match = html.match(/Deletes recorder data older than[^<]*<strong>([^<]*)<\/strong>([^<]*)/);
  assert.ok(match, "purge note not rendered");
  return `${match[1]}${match[2]}`;
}

test("purge prompt states the saved retention, not the unsaved input", async () => {
  const { panel, confirms } = createPanel({ tree: treeWithRetention(1), confirm: false });
  await panel._load();
  typeRetention(panel, "30");

  await panel._purgeAll();

  assert.equal(confirms.length, 1);
  const prompt = confirms[0];
  assert.match(prompt, /global retention \(1 day\)/);
  // The unsaved value is mentioned, and only as unsaved.
  assert.match(prompt, /\b30\b/);
  assert.match(prompt, /not been saved/);
  assert.match(prompt, /will use the saved 1 day\b/);
  assert.doesNotMatch(prompt, /retention \(30/);
  assert.doesNotMatch(prompt, /30 days?/);
});

test("purge prompt is unchanged when the retention input was not edited", async () => {
  const { panel, confirms } = createPanel({ confirm: false });
  await panel._load();

  await panel._purgeAll();

  assert.deepEqual(confirms, [
    "This will purge recorder data older than the configured global retention (10 days). It will not delete recent data kept by the retention window. Continue?",
  ]);
});

test("purge prompt has no unsaved warning when the typed value equals the saved one", async () => {
  const { panel, confirms } = createPanel({ confirm: false });
  await panel._load();
  typeRetention(panel, "10"); // the input event delivers a string

  await panel._purgeAll();

  assert.match(confirms[0], /global retention \(10 days\)/);
  assert.doesNotMatch(confirms[0], /saved/);
});

test("purge prompt warns when the retention input was emptied", async () => {
  const { panel, confirms } = createPanel({ tree: treeWithRetention(7), confirm: false });
  await panel._load();
  typeRetention(panel, "");

  await panel._purgeAll();

  assert.match(confirms[0], /global retention \(7 days\)/);
  assert.match(confirms[0], /not been saved/);
  assert.match(confirms[0], /will use the saved 7 days\b/);
});

test("purge note shows the saved retention, not the unsaved input", async () => {
  const { panel } = createPanel({ tree: treeWithRetention(1) });
  await panel._load();
  assert.equal(purgeNote(panel), "1 day. Recent data inside that retention window is kept.");

  typeRetention(panel, "30");
  panel._render();
  assert.equal(purgeNote(panel), "1 day. Recent data inside that retention window is kept.");
  // The input box itself keeps what the user typed.
  assert.match(panel.shadowRoot.innerHTML, /id="purge-keep-days"[^>]*value="30"/);
});

test("purge note pluralises the saved retention", async () => {
  const { panel } = createPanel();
  await panel._load();
  typeRetention(panel, "1");
  panel._render();
  assert.equal(purgeNote(panel), "10 days. Recent data inside that retention window is kept.");
});

test("declining the purge prompt sends no purge_all", async () => {
  const { panel, sent, confirms } = createPanel({ tree: treeWithRetention(1), confirm: false });
  await panel._load();
  typeRetention(panel, "30");
  sent.length = 0;

  await panel._purgeAll();

  assert.equal(confirms.length, 1);
  assert.equal(sent.length, 0);
});

test("accepting the purge prompt sends exactly one purge_all without a retention", async () => {
  const tree = treeWithRetention(1);
  tree.auto_update_data = false; // keep the follow-up analysis out of the way
  const { panel, sent, confirms } = createPanel({ tree, confirm: true });
  await panel._load();
  typeRetention(panel, "30");
  sent.length = 0;

  await panel._purgeAll();

  assert.equal(confirms.length, 1);
  const purges = sent.filter((msg) => msg.type === "gui_recorder/purge_all");
  assert.equal(purges.length, 1);
  // The backend decides the retention; the panel must not pretend to send one.
  assert.equal(JSON.stringify(purges[0]), JSON.stringify({ type: "gui_recorder/purge_all" }));
});
