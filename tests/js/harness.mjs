// Loads the panel in Node with just enough DOM to construct it, render it and
// drive its methods. No browser, no dependencies: run with `node --test tests/js`.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const PANEL_PATH = fileURLToPath(
  new URL("../../custom_components/gui_recorder/frontend/gui-recorder-panel.js", import.meta.url)
);

function makeElement() {
  return {
    dataset: {},
    classList: { contains: () => false },
    addEventListener() {},
    getAttribute: () => null,
    closest: () => null,
    focus() {},
    setSelectionRange() {},
  };
}

function makeShadowRoot() {
  return {
    innerHTML: "",
    activeElement: null,
    getElementById: () => null,
    querySelectorAll: () => [],
  };
}

export const SAMPLE_TREE = {
  devices: [
    {
      device_id: "dev1",
      name: "Kitchen <plug>",
      manufacturer: "Acme",
      model: "P1",
      record_count: 12,
      entities: [
        { entity_id: "sensor.kitchen_power", name: "Power", platform: "acme", domain: "sensor", device_id: "dev1", recorded: true, glob_hidden: false, record_count: 10, disabled_by: null, hidden_by: null },
        { entity_id: "switch.kitchen", name: "Switch", platform: "acme", domain: "switch", device_id: "dev1", recorded: false, glob_hidden: false, record_count: 2, disabled_by: null, hidden_by: null },
      ],
    },
  ],
  orphans: [
    { entity_id: "sun.sun", name: "Sun", platform: "sun", domain: "sun", device_id: null, recorded: true, glob_hidden: false, record_count: 5, disabled_by: null, hidden_by: null },
  ],
  obsolete: [
    { entity_id: "sensor.gone", name: "sensor.gone", platform: "sensor", domain: "sensor", device_id: null, recorded: true, glob_hidden: false, record_count: 7, obsolete: true },
  ],
  rescued_entities: [],
  pending_restart: false,
  purge_keep_days: 10,
  auto_purge: true,
  auto_repack: true,
  commit_interval: 5,
  auto_update_data: true,
  repack_after_manual_purge: false,
  repack_in_progress: false,
  stats: {
    entity_counts: { "sensor.kitchen_power": 10, "switch.kitchen": 2, "sun.sun": 5, "sensor.gone": 7 },
    generated_at: new Date().toISOString(),
    db_path: "/config/home-assistant_v2.db",
    total_rows: 24,
    db_size_bytes: 4096,
    error: null,
    current_rows: 17,
    obsolete_rows: 7,
    obsolete_entity_count: 1,
    configured_exclusions: 1,
    matched_exclusions: 1,
    unmatched_exclusions: 1,
  },
  migration: { gui_ready: true, gui_include_active: true, legacy_detected: false, legacy_active: false },
  matched_exclusions: ["switch.kitchen"],
  unmatched_exclusions: ["sensor.removed"],
  manual_exclusions_yaml: "",
  version: "test",
};

/**
 * Build a panel connected to a fake Home Assistant websocket.
 *
 * handlers: { "gui_recorder/<command>": (msg) => result } - commands without a
 *   handler resolve to { ok: true }. "gui_recorder/get_tree" defaults to `tree`.
 * confirm:  what window.confirm() answers (default true).
 * Returns { panel, sent, confirms } where `sent` lists every message sent and
 * `confirms` every confirm() prompt shown.
 */
export function createPanel({ tree = SAMPLE_TREE, handlers = {}, confirm = true } = {}) {
  const sent = [];
  const confirms = [];
  let defined = null;

  class HTMLElement {
    attachShadow() {
      this.shadowRoot = makeShadowRoot();
      return this.shadowRoot;
    }
    dispatchEvent() {}
  }

  const context = vm.createContext({
    HTMLElement,
    customElements: { define: (_name, cls) => { defined = cls; } },
    confirm: (text) => { confirms.push(text); return confirm; },
    CustomEvent: class {},
    setTimeout,
    clearTimeout,
    console,
    Intl,
    Date,
  });
  vm.runInContext(readFileSync(PANEL_PATH, "utf-8"), context, { filename: PANEL_PATH });

  const panel = new defined();
  const allHandlers = { "gui_recorder/get_tree": () => structuredClone(tree), ...handlers };
  panel._loaded = true; // tests call _load() themselves when they want it
  panel.hass = {
    connection: {
      sendMessagePromise: async (msg) => {
        sent.push(msg);
        const handler = allHandlers[msg.type];
        return handler ? handler(msg) : { ok: true };
      },
    },
  };
  return { panel, sent, confirms, makeElement };
}
