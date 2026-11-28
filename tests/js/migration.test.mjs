import assert from "node:assert/strict";
import { test } from "node:test";

import { SAMPLE_TREE, createPanel } from "./harness.mjs";

const PARSE_ERROR =
  "The recorder configuration in /config/configuration.yaml cannot be imported: it uses YAML tags " +
  "that GUI Recorder cannot carry over and does not resolve (db_url: !secret). Replace each tagged value " +
  "with a literal value in your recorder configuration, then import again.";

function legacyStatus(overrides = {}) {
  return {
    gui_ready: false,
    gui_include_active: false,
    legacy_detected: true,
    legacy_active: true,
    legacy_source_type: "inline",
    legacy_source_path: "/config/configuration.yaml",
    legacy_summary: { exclude_entities_count: 0 },
    legacy_parse_error: null,
    legacy_message: null,
    legacy_imported_at: null,
    ...overrides,
  };
}

function panelWithStatus(status, handlers = {}) {
  const tree = { ...structuredClone(SAMPLE_TREE), migration: status };
  return createPanel({
    tree,
    handlers: { "gui_recorder/get_migration_status": () => structuredClone(status), ...handlers },
  });
}

function buttonTag(html, id) {
  const match = html.match(new RegExp(`<button[^>]*id="${id}"[^>]*>`));
  assert.ok(match, `button ${id} not rendered`);
  return match[0];
}

test("the migration card shows why the legacy config cannot be imported", async () => {
  const { panel } = panelWithStatus(legacyStatus({ legacy_parse_error: PARSE_ERROR }));
  await panel._load();

  const html = panel.shadowRoot.innerHTML;
  assert.ok(html.includes("cannot be imported yet"));
  assert.ok(html.includes("db_url: !secret"));
  assert.ok(html.includes("then import again"));
  // Steps 2 and 3 stay locked; the import button stays usable as a retry.
  assert.ok(buttonTag(html, "migration-disable").includes("disabled"));
  assert.ok(buttonTag(html, "migration-enable").includes("disabled"));
  assert.ok(!buttonTag(html, "migration-import").includes("disabled"));
});

test("the parse error is HTML-escaped", async () => {
  const { panel } = panelWithStatus(
    legacyStatus({ legacy_parse_error: "bad file <img src=x onerror=alert(1)> & 'more'" })
  );
  await panel._load();

  const html = panel.shadowRoot.innerHTML;
  assert.ok(html.includes("bad file &lt;img src=x onerror=alert(1)&gt; &amp; &#039;more&#039;"));
  assert.ok(!html.includes("<img src=x"));
});

test("a status that only carries legacy_message is displayed too", async () => {
  const { panel } = panelWithStatus(
    legacyStatus({ legacy_source_type: "include", legacy_source_path: "recorder.yaml", legacy_message: "Included file does not exist: recorder.yaml" })
  );
  await panel._load();

  assert.ok(panel.shadowRoot.innerHTML.includes("Included file does not exist: recorder.yaml"));
});

test("a readable legacy config shows no parse error", async () => {
  const { panel } = panelWithStatus(legacyStatus({ legacy_summary: { exclude_entities_count: 2, purge_keep_days: 30 } }));
  await panel._load();

  const html = panel.shadowRoot.innerHTML;
  assert.ok(!html.includes("cannot be imported yet"));
  assert.ok(html.includes("purge_keep_days: 30"));
});

test("a refused import reports the backend error and keeps the card locked", async () => {
  const status = legacyStatus({ legacy_parse_error: PARSE_ERROR });
  const { panel, sent } = panelWithStatus(status, {
    "gui_recorder/import_legacy": () => ({ ok: false, error: PARSE_ERROR }),
  });
  await panel._load();
  sent.length = 0;

  await panel._migrationAction("gui_recorder/import_legacy");

  assert.equal(sent[0].type, "gui_recorder/import_legacy");
  assert.equal(panel._message, PARSE_ERROR);
  const html = panel.shadowRoot.innerHTML;
  assert.ok(html.includes("cannot be imported yet"));
  assert.ok(buttonTag(html, "migration-disable").includes("disabled"));
  assert.ok(buttonTag(html, "migration-enable").includes("disabled"));
});
