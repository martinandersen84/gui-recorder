// Keepwise panel: overview, settings (durations and exceptions) and deleting unused data.
// Texts come from translations.js, calculations from model.js.
// Uses Home Assistant's own elements (ha-card, ha-button, ha-alert, ha-expansion-panel)
// and theme variables. Own CSS only for layout and the blue/orange highlights.

const COLORS = { raw: "#1E63C8", longTerm: "#D9822B", unused: "#8E96A3" };

import { TRANSLATIONS } from "./translations.js";
import {
  HA_DEFAULT,
  LONG_TERM_OPTIONS,
  RAW_OPTIONS,
  UNITS,
  buildMemberIndex,
  effective,
  exceptionKey,
  indexExceptions,
  inherited,
  membersOf,
  previewBytes,
  search,
  splitDays,
} from "./model.js";

const clone = (o) => JSON.parse(JSON.stringify(o));
const REPO = "https://github.com/mooonbooot/keepwise-home-assistant";
const DAY = 86400;
const FIELDS = ["raw_days", "long_term_days"];

function fmtNum(n, lang, digits = 0) {
  return Number(n).toLocaleString(lang === "de" ? "de-DE" : "en-US", {
    maximumFractionDigits: digits,
    minimumFractionDigits: digits,
  });
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

const STYLE = `
  :host { display: block; }
  .page { max-width: 1180px; margin: 0 auto; padding: 16px; display: flex; flex-direction: column; gap: 16px; }
  .toolbar { display: flex; align-items: center; gap: 8px; min-height: 56px; padding: 0 8px; }
  .head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 16px; }
  .head > div { flex: 1 1 420px; }
  h1 { margin: 0 0 4px; font-size: 28px; font-weight: 400; }
  h2 { margin: 0 0 8px; font-size: 20px; font-weight: 500; }
  .muted { color: var(--secondary-text-color); }
  .row { display: flex; flex-wrap: wrap; gap: 16px; align-items: stretch; }
  .row > * { flex: 1 1 340px; }
  .grow2 { flex: 2 1 520px; }
  .content { padding: 16px; display: flex; flex-direction: column; gap: 12px; }
  .big { font-size: 34px; font-weight: 500; line-height: 1.1; }
  .raw { color: ${COLORS.raw}; font-weight: 500; }
  .lt { color: ${COLORS.longTerm}; font-weight: 500; }
  .panel { border: 1px solid var(--divider-color); border-radius: 8px; padding: 12px; }
  .panel.raw-bg { border-left: 4px solid ${COLORS.raw}; }
  .panel.lt-bg { border-left: 4px solid ${COLORS.longTerm}; }
  .bar { height: 8px; border-radius: 4px; background: var(--divider-color); overflow: hidden; display: flex; }
  .bar > span { display: block; height: 100%; }
  .bars { display: grid; grid-template-columns: auto 1fr auto; gap: 6px 12px; align-items: center; }
  .legend { display: grid; grid-template-columns: 12px 1fr auto; gap: 6px 10px; align-items: center; }
  .dot { width: 10px; height: 10px; border-radius: 5px; }
  table { width: 100%; border-collapse: collapse; }
  td { padding: 6px 0; border-bottom: 1px solid var(--divider-color); vertical-align: top; }
  td.num { text-align: right; white-space: nowrap; padding-left: 12px; }
  .mono { font-family: var(--code-font-family, monospace); font-size: 13px; word-break: break-all; }
  ol { margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 8px; }
  .chip { display: inline-block; padding: 2px 8px; border-radius: 10px; background: var(--secondary-background-color); font-size: 12px; }
  .ring { display: flex; justify-content: center; }
  .spin { width: 32px; height: 32px; border-radius: 50%; border: 4px solid var(--divider-color); border-top-color: var(--primary-color); animation: spin 1s linear infinite; flex: none; }
  @keyframes spin { to { transform: rotate(360deg); } }
  h3 { margin: 4px 0 0; font-size: 16px; font-weight: 500; }
  select, input[type="number"], input[type="search"] { font: inherit; color: var(--primary-text-color); background: var(--card-background-color); border: 1px solid var(--divider-color); border-radius: 4px; padding: 6px 8px; }
  input[type="number"] { width: 5em; }
  .custom { display: inline-flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .check { display: flex; gap: 10px; align-items: flex-start; }
  .searchbox { display: flex; flex-direction: column; gap: 4px; }
  .searchbox input { width: 100%; box-sizing: border-box; }
  .exlist { display: flex; flex-direction: column; }
  .exrow { display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: center; padding: 8px 0; border-bottom: 1px solid var(--divider-color); }
  .exname { flex: 1 1 200px; min-width: 0; }
  .members { display: flex; flex-direction: column; gap: 4px; margin: 0 0 8px 32px; padding: 8px; border-left: 2px solid var(--divider-color); }
  .member { display: grid; grid-template-columns: auto 1fr auto auto; gap: 8px; align-items: center; }
  div.member { grid-template-columns: 1fr auto auto auto; }
  .bulk { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 8px; border-radius: 8px; background: var(--secondary-background-color); }
  .resulthead { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; }
  .exhead { padding: 0 0 4px; border-bottom: none; font-size: 13px; }
  .exhead .raw, .exhead .lt { width: 190px; }
  .sel select { border-color: currentColor; border-width: 2px; }
  .exrow .sel select { width: 190px; }
  .saverow { display: flex; flex-wrap: wrap; gap: 16px; align-items: center; }
  .savings { flex: none; padding-right: 16px; border-right: 1px solid var(--divider-color); }
  .savings .big { color: var(--success-color, #2e7d32); }
  .confirm { display: flex; flex-direction: column; gap: 8px; padding: 12px; border-radius: 8px; border: 1px solid var(--error-color, #db4437); }
  .checklist { margin: 0; padding-left: 20px; max-height: 180px; overflow: auto; }
  .unusedhead { display: flex; flex-direction: column; gap: 6px; }
  .chip.warn { background: var(--warning-color, #ffa600); color: var(--text-primary-color, #fff); }
  .head a { color: var(--primary-color); }
  .pickedline { padding-left: 16px; border-left: 3px solid var(--error-color, #db4437); }
  .buttons.start { justify-content: flex-start; flex-wrap: nowrap; }
  .savebar { position: sticky; bottom: 8px; z-index: 2; box-shadow: var(--ha-card-box-shadow, 0 2px 8px rgba(0,0,0,.3)); }
  .buttons { display: flex; gap: 8px; justify-content: flex-end; }
  button.fallback { font: inherit; padding: 6px 14px; border-radius: 18px; border: 1px solid var(--divider-color); background: var(--card-background-color); color: var(--primary-color); cursor: pointer; }
`;

class KeepwisePanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._data = null;
    this._helpOpen = false;
    this._detailsOpen = false;
    this._poll = null;
    this._tick = null;
    this._saved = null; // settings as stored
    this._draft = null; // settings being edited
    this._custom = new Set(); // field keys showing the number + unit input
    this._units = {}; // field key -> chosen unit for custom values
    this._selected = new Set(); // selected exceptions ("kind:id")
    this._openGroups = new Set(); // expanded groups in the exception list
    this._openResults = new Set(); // expanded groups in the search results
    this._picks = new Set(); // checked members in expanded search results
    this._query = "";
    this._sort = "size";
    this._filter = "all";
    this._unusedSel = new Set(); // unused entities picked for deletion
    this._unusedAll = false; // "Select all" is on: the selection follows the filters
    this._confirm = false; // the save bar asks before deleting or shortening
    this._applyMode = false; // the confirm step is for "Apply and clean up"
    this._riskOk = false;
    this._backupChoice = "backup"; // "backup" or "none" when the last backup is old
    this._backupInfo = null; // {last: unix time | null, database: bool, available: bool}
    // Select all skips data that may still be needed.
    this._skip = { energy: true, dashboard: true, recent: true };
    this._labels = {};
    this._message = null;
    try {
      this._langChoice = window.localStorage?.getItem("keepwise.lang") || "en";
    } catch (e) {
      this._langChoice = "en";
    }
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (first) this._start();
    const menu = this.shadowRoot.querySelector("ha-menu-button");
    if (menu) menu.hass = hass;
  }

  set narrow(narrow) {
    this._narrow = narrow;
    const menu = this.shadowRoot.querySelector("ha-menu-button");
    if (menu) menu.narrow = narrow;
  }

  get _lang() {
    // English is the default. German only when chosen with the language button.
    const lang = this._langChoice || "en";
    return TRANSLATIONS[lang] ? lang : "en";
  }

  _t(key, vars) {
    let s = TRANSLATIONS[this._lang]?.[key] ?? TRANSLATIONS.en[key] ?? key;
    if (vars) for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(v);
    return s;
  }

  _bytes(b) {
    const lang = this._lang;
    const units = [["TB", 1e12], ["GB", 1e9], ["MB", 1e6], ["KB", 1e3]];
    for (const [u, f] of units) {
      if (Math.abs(b) >= f) {
        const v = b / f;
        return `${fmtNum(v, lang, Math.abs(v) < 10 ? 1 : 0)} ${u}`;
      }
    }
    return `${fmtNum(b, lang)} B`;
  }

  _days(d) {
    return this._duration(d);
  }

  _duration(days) {
    if (!days) return this._t("duration.forever");
    const { count, unit } = splitDays(days);
    return this._t(`duration.${unit}_${count === 1 ? "one" : "other"}`, { count: fmtNum(count, this._lang) });
  }

  _date(ts) {
    return new Date(ts * 1000).toLocaleString(this._lang === "de" ? "de-DE" : "en-US", {
      dateStyle: "medium",
      timeStyle: "short",
    });
  }

  async _start() {
    // Make sure ha-card and friends are loaded (they are loaded lazily by the frontend).
    try {
      if (window.loadCardHelpers) await window.loadCardHelpers();
    } catch (e) {
      /* ignore */
    }
    this.shadowRoot.addEventListener("click", (ev) => this._onClick(ev));
    for (const type of ["change", "selected"]) this.shadowRoot.addEventListener(type, (ev) => this._onChange(ev));
    this.shadowRoot.addEventListener("input", (ev) => this._onInput(ev));
    try {
      const labels = await this._hass.callWS({ type: "config/label_registry/list" });
      for (const l of labels || []) this._labels[l.label_id] = l;
    } catch (e) {
      /* labels are optional */
    }
    await this._load();
  }

  async _load() {
    try {
      this._data = await this._hass.callWS({ type: "keepwise/overview" });
      if (this._data.settings && (!this._saved || !this._dirty)) {
        this._saved = clone(this._data.settings);
        this._draft = clone(this._data.settings);
      }
    } catch (err) {
      this._data = { error: err.message || String(err) };
    }
    this._render();
    this._schedulePoll();
  }

  _schedulePoll() {
    clearTimeout(this._poll);
    const d = this._data;
    if (d?.running) this._poll = setTimeout(() => this._pollProgress(), 2000);
    // No calculation yet and none running: Home Assistant is still starting. Ask again.
    else if (d && !d.analysis && !d.error && d.recorder?.sqlite !== false) this._poll = setTimeout(() => this._load(), 5000);
  }

  /** While a job runs, fetch only its progress; the full data once it is done. */
  async _pollProgress() {
    try {
      const progress = await this._hass.callWS({ type: "keepwise/progress" });
      if (!progress.running) {
        await this._load();
        return;
      }
      Object.assign(this._data, progress);
      const bar = this.shadowRoot.querySelector("#pbar");
      if (bar) {
        // Only the numbers change, so the spinner keeps turning and nothing jumps.
        bar.value = progress.fraction || 0;
        this.shadowRoot.querySelector("#pstep").textContent = this._stepText(this._data);
        this.shadowRoot.querySelector("#ptext").textContent = this._progressText(this._data);
      } else this._render();
    } catch (err) {
      /* try again with the next poll */
    }
    this._schedulePoll();
  }

  async _recalculate(exact = false) {
    await this._hass.callWS({ type: "keepwise/analyze", exact });
    await this._load();
  }

  /** Last Home Assistant backup that contains the database, from the backup integration. */
  async _loadBackupInfo() {
    const result = { last: null, database: true, available: true };
    try {
      const info = await this._hass.callWS({ type: "backup/info" });
      for (const b of info.backups || []) {
        if (b.database_included === false) continue;
        const ts = Date.parse(b.date) / 1000;
        if (!Number.isNaN(ts) && (result.last === null || ts > result.last)) result.last = ts;
      }
      try {
        const config = await this._hass.callWS({ type: "backup/config/info" });
        result.database = config?.config?.create_backup?.include_database !== false;
        result.configured = (config?.config?.create_backup?.agent_ids || []).length > 0;
      } catch (e) {
        /* older Home Assistant */
      }
    } catch (err) {
      result.available = false;
    }
    this._backupInfo = result;
    this._backupChoice = this._backupNeeded() && result.available && result.configured !== false ? "backup" : "none";
    this._render();
  }

  _backupNeeded() {
    const b = this._backupInfo;
    return !b || b.last === null || Date.now() / 1000 - b.last > 86400;
  }

  _onClick(ev) {
    const target = ev.composedPath().find((el) => el.dataset && el.dataset.action);
    if (!target) return;
    const action = target.dataset.action;
    if (action === "help") {
      this._helpOpen = !this._helpOpen;
      this._render();
    } else if (action === "recalculate") {
      this._recalculate();
    } else if (action === "suggest") {
      const p = this._data.analysis.possible;
      this._draft.raw_days = p.raw_days;
      this._draft.long_term_days = p.long_term_days;
      this._custom.delete("g|raw_days");
      this._custom.delete("g|long_term_days");
      // Also pick unused data, but only what "Select all" would pick (the filters stay safe).
      this._unusedSel = new Set(this._selectable().map((u) => u.entity_id));
      this._unusedAll = true;
      this._message = null;
      this._render();
    } else if (action === "list") {
      this._custom.delete(target.dataset.field);
      this._render();
    } else if (action === "filter") {
      this._filter = target.dataset.filter;
      this._renderResults();
    } else if (action === "confirm" || action === "apply") {
      this._applyMode = action === "apply";
      if (this._applyMode && !this._shortening().length && !this._unusedPicked().length) {
        this._save(true); // nothing gets shorter: no need to ask
        return;
      }
      this._confirm = true;
      this._riskOk = false;
      this._render();
      this._loadBackupInfo();
    } else if (action === "check-add") {
      this._confirm = false;
      this._render();
      this.shadowRoot.querySelector("#exceptions")?.scrollIntoView({ behavior: "smooth" });
    } else if (action === "restart") {
      this._message = null;
      this._hass.callService("homeassistant", "restart");
      this._render();
    } else if (action === "repack") {
      this._repack();
    } else if (action === "measure") {
      this._recalculate(true);
    } else if (action === "cancel-confirm") {
      this._confirm = false;
      this._render();
    } else if (action === "sort") {
      this._sort = target.dataset.sort;
      this._renderResults();
    } else if (action === "add") {
      this._addExceptions([{ kind: target.dataset.kind, id: target.dataset.id }]);
    } else if (action === "add-picked") {
      const key = target.dataset.key;
      const picked = [...this._picks].filter((p) => p.startsWith(`${key}>`)).map((p) => p.split(">")[1]);
      this._addExceptions(picked.map((id) => ({ kind: "entity", id })));
      for (const p of [...this._picks]) if (p.startsWith(`${key}>`)) this._picks.delete(p);
    } else if (action === "toggle-result") {
      this._toggle(this._openResults, target.dataset.key);
      this._renderResults();
    } else if (action === "toggle-group") {
      this._toggle(this._openGroups, target.dataset.key);
      this._render();
    } else if (action === "own-values") {
      this._addExceptions([{ kind: "entity", id: target.dataset.id }]);
    } else if (action === "remove-selected") {
      this._draft.exceptions = this._draft.exceptions.filter((e) => !this._selected.has(exceptionKey(e.kind, e.id)));
      this._selected.clear();
      this._render();
    } else if (action === "discard") {
      this._draft = clone(this._saved);
      this._selected.clear();
      this._custom.clear();
      this._message = null;
      this._render();
    } else if (action === "save") {
      this._save(false);
    } else if (action === "save-apply") {
      this._save(true);
    } else if (action === "dismiss") {
      this._message = null;
      this._render();
    } else if (action === "language") {
      this._langChoice = this._lang === "en" ? "de" : "en";
      try {
        window.localStorage?.setItem("keepwise.lang", this._langChoice);
      } catch (e) {
        /* ignore */
      }
      this._render();
    }
  }

  /** Error codes from Home Assistant in plain words. */
  _errorText(error) {
    const [code, value] = String(error).split(":");
    if (code === "delete_incomplete") return this._t("error.delete_incomplete", { count: fmtNum(Number(value), this._lang) });
    return this._t("error.failed", { error });
  }

  /** Durations that get shorter with the draft, as check.change_* texts (empty: nothing gets shorter). */
  _shortening() {
    const s = this._saved, d = this._draft;
    if (!s || !d || !this._dirty) return [];
    const lt = (v) => (v === 0 ? Infinity : v); // 0 = forever
    const out = [];
    if (d.raw_days < s.raw_days) {
      const saved = this._durationSavings();
      const args = { from: this._duration(s.raw_days), to: this._duration(d.raw_days), size: this._bytes(saved) };
      out.push(this._t(saved > 0 ? "check.change_raw" : "check.change_raw_plain", args));
    }
    if (lt(d.long_term_days) < lt(s.long_term_days)) {
      out.push(this._t("check.change_longterm", { from: this._duration(s.long_term_days), to: this._duration(d.long_term_days) }));
    }
    if (!out.length && this._durationSavings() > 0) out.push(this._t("check.change_exceptions"));
    return out;
  }

  _durationSavings() {
    const a = this._data?.analysis;
    if (!a || !this._dirty) return 0;
    const reg = this._reg();
    const before = previewBytes(a, this._saved, reg), after = previewBytes(a, this._draft, reg);
    return before != null && after != null ? before - after : 0;
  }

  async _repack() {
    try {
      await this._hass.callWS({ type: "keepwise/repack" });
      this._message = { type: "success", text: this._t("repack.started") };
    } catch (err) {
      this._message = { type: "error", text: err.code === "no_space" ? this._t("repack.no_space") : this._t("error.failed", { error: err.message || String(err) }) };
    }
    this._render();
  }

  _toggle(set, key) {
    if (set.has(key)) set.delete(key);
    else set.add(key);
  }

  get _dirty() {
    return !!this._draft && !!this._saved && JSON.stringify(this._draft) !== JSON.stringify(this._saved);
  }

  _addExceptions(items) {
    const have = new Set(this._draft.exceptions.map((e) => exceptionKey(e.kind, e.id)));
    for (const item of items) {
      if (have.has(exceptionKey(item.kind, item.id))) continue;
      this._draft.exceptions.push({ kind: item.kind, id: item.id, raw_days: null, long_term_days: null });
    }
    this._message = null;
    this._render();
  }

  /** Whether "Select all" leaves this unused item out (energy, dashboard, recent). */
  _skipped(item) {
    const recent = item.last_seen && Date.now() / 1000 - item.last_seen < 30 * DAY;
    return (this._skip.energy && item.energy) || (this._skip.dashboard && item.dashboard) || (this._skip.recent && recent);
  }

  _selectable() {
    return (this._data?.analysis?.unused || []).filter((u) => !this._skipped(u));
  }

  /** Unused entities picked for deletion that are still in the current analysis. */
  _unusedPicked() {
    return (this._data?.analysis?.unused || []).filter((u) => this._unusedSel.has(u.entity_id));
  }

  /** Save settings; with apply, clean up right away. Picked unused data is deleted first. */
  async _save(apply) {
    const picked = this._unusedPicked();
    const backup = this._confirm && this._backupNeeded() && this._backupChoice === "backup";
    let restart = false;
    try {
      if (this._dirty) {
        const result = await this._hass.callWS({
          type: "keepwise/settings/save",
          settings: this._draft,
          apply: apply && !picked.length,
          backup: apply && !picked.length && backup,
        });
        this._saved = clone(result.settings);
        this._draft = clone(result.settings);
        restart = result.restart_needed && result.required_keep_days;
      }
      if (picked.length) {
        await this._hass.callWS({
          type: "keepwise/unused/delete",
          entity_ids: picked.map((u) => u.entity_id),
          include_energy: picked.some((u) => u.energy),
          backup,
          then_cleanup: apply,
        });
        this._unusedSel.clear();
        this._unusedAll = false;
      }
      const text = apply
        ? this._t("actionbar.saved")
        : picked.length
          ? this._t("unused.deleted")
          : this._t(this._saved.nightly ? "actionbar.saved_nightly" : "actionbar.saved_only");
      this._message = restart
        ? { type: "warning", text: `${text} ${this._t("restart.ask", { days: restart })}`, restart: true }
        : { type: "success", text };
    } catch (err) {
      const known = ["integrations_failing", "analysis_old", "not_started", "busy", "no_backup"];
      const text = known.includes(err.code)
        ? this._t(`error.${err.code}`, { names: err.message || "" })
        : this._t("actionbar.save_failed", { error: err.message || String(err) });
      this._message = { type: "error", text };
    }
    this._confirm = false;
    await this._load();
    if (this._message?.restart && this._data && !this._data.restart_needed) this._message.restart = false;
  }

  // Field keys: "g|<field>" for global values, "x|<kind>|<id>|<field>" for exceptions,
  // "b|<field>" for the bulk selects.
  _getField(key) {
    const parts = key.split("|");
    if (parts[0] === "g") return this._draft[parts[1]];
    if (parts[0] === "x") {
      const exc = this._draft.exceptions.find((e) => e.kind === parts[1] && e.id === parts[2]);
      return exc ? exc[parts[3]] : null;
    }
    return undefined;
  }

  _setField(key, days) {
    const parts = key.split("|");
    if (parts[0] === "g") {
      if (days === null) return;
      this._draft[parts[1]] = days;
    } else if (parts[0] === "x") {
      const exc = this._draft.exceptions.find((e) => e.kind === parts[1] && e.id === parts[2]);
      if (exc) exc[parts[3]] = days;
    } else if (parts[0] === "b") {
      for (const exc of this._draft.exceptions) {
        if (this._selected.has(exceptionKey(exc.kind, exc.id))) exc[parts[1]] = days;
      }
    }
    this._message = null;
  }

  _onChange(ev) {
    const el = ev.composedPath()[0];
    const target = ev.composedPath().find(
      (n) => n.dataset && (n.dataset.field || n.dataset.select || n.dataset.pick || n.dataset.unused || n.dataset.risk || n.dataset.skip || n.dataset.backup),
    );
    if (!target) return;
    if (target.dataset.select) {
      const key = target.dataset.select;
      if (key === "*") {
        const all = this._draft.exceptions.map((e) => exceptionKey(e.kind, e.id));
        const on = !all.every((k) => this._selected.has(k));
        this._selected = new Set(on ? all : []);
      } else this._toggle(this._selected, key);
      this._render();
      return;
    }
    if (target.dataset.unused) {
      const key = target.dataset.unused;
      const ids = (this._data?.analysis?.unused || []).map((u) => u.entity_id);
      if (key === "*") {
        this._unusedAll = !this._unusedAll;
        this._unusedSel = new Set(this._unusedAll ? this._selectable().map((u) => u.entity_id) : []);
      } else {
        this._toggle(this._unusedSel, key);
        if (!this._unusedSel.has(key)) this._unusedAll = false;
      }
      this._confirm = false;
      this._render();
      return;
    }
    if (target.dataset.skip) {
      this._skip[target.dataset.skip] = !!target.checked;
      if (this._unusedAll) {
        // "Select all" is on: select exactly what the filters now allow.
        this._unusedSel = new Set(this._selectable().map((u) => u.entity_id));
      } else {
        // Drop what the filter now skips from the selection.
        for (const id of [...this._unusedSel]) {
          const item = (this._data.analysis.unused || []).find((u) => u.entity_id === id);
          if (item && this._skipped(item)) this._unusedSel.delete(id);
        }
      }
      this._render();
      return;
    }
    if (target.dataset.backup) {
      this._backupChoice = target.value;
      this._render();
      return;
    }
    if (target.dataset.risk) {
      this._riskOk = !!target.checked;
      this._render();
      return;
    }
    if (target.dataset.pick) {
      this._toggle(this._picks, target.dataset.pick);
      this._renderResults();
      return;
    }
    const key = target.dataset.field;
    if (key === "nightly") {
      this._draft.nightly = !!target.checked;
      this._message = null;
      this._render();
      return;
    }
    const part = target.dataset.part;
    const value = target.value ?? el.value;
    if (value === undefined || value === null || value === "") return;
    if (part === "count" || part === "unit") {
      const box = this.shadowRoot.querySelector(`[data-custom="${CSS.escape(key)}"]`);
      const count = Number(box?.querySelector('[data-part="count"]')?.value);
      const unit = box?.querySelector('[data-part="unit"]')?.value || "days";
      this._units[key] = unit;
      if (count > 0 && UNITS[unit]) this._setField(key, count * UNITS[unit]);
      this._render();
      return;
    }
    if (value === "custom") {
      if (this._custom.has(key)) return;
      this._custom.add(key);
      this._render();
      return;
    }
    const days = value === "inherit" ? null : Number(value);
    if (key.startsWith("b|")) {
      if (value === "none") return;
      this._setField(key, days);
      this._render();
      return;
    }
    if (this._getField(key) === days) return; // ha-select also fires when it is rendered
    this._setField(key, days);
    this._render();
  }

  _onInput(ev) {
    const target = ev.composedPath().find((n) => n.dataset && n.dataset.search);
    if (!target) return;
    this._query = target.value || "";
    this._renderResults();
  }

  disconnectedCallback() {
    clearTimeout(this._poll);
    clearInterval(this._tick);
  }

  _button(label, action, extra = "") {
    if (customElements.get("ha-button")) {
      return `<ha-button data-action="${action}" ${extra}>${esc(label)}</ha-button>`;
    }
    return `<button class="fallback" data-action="${action}" ${extra}>${esc(label)}</button>`;
  }

  _alert(type, text) {
    if (customElements.get("ha-alert")) return `<ha-alert alert-type="${type}">${esc(text)}</ha-alert>`;
    return `<div class="panel">${esc(text)}</div>`;
  }

  _expander(title, body, open) {
    if (customElements.get("ha-expansion-panel")) {
      return `<ha-expansion-panel outlined header="${esc(title)}" ${open ? "expanded" : ""}><div class="content">${body}</div></ha-expansion-panel>`;
    }
    return `<details ${open ? "open" : ""}><summary>${esc(title)}</summary><div class="content">${body}</div></details>`;
  }

  _render() {
    const d = this._data || {};
    const a = d.analysis;
    const rec = d.recorder || {};
    const parts = [];

    parts.push(`
      <div class="head">
        <div>
          <h1>${esc(this._t("app.tagline"))}</h1>
          <div class="muted">${esc(this._t("app.description"))}</div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          ${this._button(this._t("help.button"), "help")}
          ${this._button(this._t("language.switch"), "language")}
          <a href="${REPO}#readme" target="_blank" rel="noopener">${esc(this._t("links.docs"))}</a>
          <a href="${REPO}/issues/new/choose" target="_blank" rel="noopener">${esc(this._t("links.issue"))}</a>
          ${d.version ? `<span class="muted">${esc(this._t("app.version", { version: d.version }))}</span>` : ""}
        </div>
      </div>`);

    if (this._helpOpen) parts.push(this._helpCard());

    if (rec.sqlite === false) parts.push(this._alert("warning", this._t("error.not_sqlite")));
    if (d.error && d.error !== "not_sqlite") parts.push(this._alert("error", this._errorText(d.error)));

    if (d.running) parts.push(`<div id="progress">${this._progressCard(d, !a)}</div>`);
    else if (this._data && !a && !d.error && rec.sqlite !== false) parts.push(this._waitingCard());
    parts.push(...this._statusAlerts(d, rec));
    if (a) {
      if (a.auto_purge === false) parts.push(this._alert("warning", this._t("forecast.no_auto_purge", { size: this._bytes(a.forecast.raw_per_day_bytes * 30) })));
      parts.push(this._possibleCard(a));
      parts.push(`<div class="row">${this._durationsCard(a, rec)}${this._spaceCard(a, d)}</div>`);
      parts.push(this._exceptionsCard(a));
      parts.push(this._unusedCard(a));
    }
    if (this._message) {
      const buttons = this._message.restart
        ? `${this._button(this._t("restart.later"), "dismiss")}${this._button(this._t("restart.now"), "restart", 'variant="brand" appearance="filled"')}`
        : this._button(this._t("common.ok"), "dismiss");
      parts.push(`<div>${this._alert(this._message.type, this._message.text)}<div class="buttons start">${buttons}</div></div>`);
    }
    if (a && !d.running && (this._dirty || this._unusedPicked().length)) parts.push(this._saveBar(a));


    this.shadowRoot.innerHTML = `
      <style>${STYLE}</style>
      ${this._narrow ? `<div class="toolbar"><ha-menu-button></ha-menu-button><span>Keepwise</span></div>` : ""}
      <div class="page">${parts.join("")}</div>`;
    const menu = this.shadowRoot.querySelector("ha-menu-button");
    if (menu) {
      menu.hass = this._hass;
      menu.narrow = this._narrow;
    }
    this._renderResults();
    const exp = this.shadowRoot.querySelector("#details");
    if (exp) {
      exp.addEventListener("expanded-changed", (e) => (this._detailsOpen = e.detail.expanded));
      exp.addEventListener("toggle", () => (this._detailsOpen = exp.open));
    }
  }

  _clock(seconds) {
    const s = Math.max(0, Math.floor(seconds));
    const m = Math.floor(s / 60);
    return `${m}:${String(s % 60).padStart(2, "0")}`;
  }

  _progressText(d) {
    const p = d.fraction || 0;
    let text = this._t("progress.percent", { percent: fmtNum(Math.floor(p * 100), this._lang) });
    const elapsed = d.now - d.running_since;
    if (p >= 0.03 && elapsed > 5) {
      text += ` · ${this._t("progress.remaining", { time: this._clock((elapsed * (1 - p)) / p) })}`;
    }
    return text;
  }

  _spinner() {
    if (customElements.get("ha-spinner")) return `<ha-spinner size="medium"></ha-spinner>`;
    if (customElements.get("ha-circular-progress")) return `<ha-circular-progress indeterminate size="medium"></ha-circular-progress>`;
    return `<span class="spin" aria-hidden="true"></span>`;
  }

  _stepText(d) {
    const steps = d.steps || [];
    const index = steps.indexOf(d.step);
    return index < 0
      ? this._t("progress.starting")
      : this._t("progress.step", { current: index + 1, total: steps.length, name: this._t(`progress.${d.step}`) });
  }

  _progressCard(d, firstRun) {
    // Started at: the server's start time, shown in the browser's clock.
    const started = d.running_since ? Date.now() / 1000 - (d.now - d.running_since) : null;
    const time = started ? new Date(started * 1000).toLocaleTimeString(this._lang === "de" ? "de-DE" : "en-US", { hour: "2-digit", minute: "2-digit" }) : "";
    return `
      <ha-card>
        <div class="content" role="status" aria-live="polite">
          <div style="display:flex;align-items:center;gap:16px">
            ${this._spinner()}
            <div>
              <div><b>${esc(firstRun ? this._t("details.first_run") : this._t("details.calculating"))}</b></div>
              <div id="pstep">${esc(this._stepText(d))}</div>
              <div class="muted">${esc(time ? this._t("progress.started", { time }) : "")}</div>
            </div>
          </div>
          <progress id="pbar" max="1" value="${d.fraction || 0}" style="width:100%;accent-color:var(--primary-color)"></progress>
          <div class="muted" id="ptext">${esc(this._progressText(d))}</div>
          <div class="muted">${esc(this._t("progress.can_close"))}</div>
        </div>
      </ha-card>`;
  }

  /** Waiting for Home Assistant to finish starting before the first calculation. */
  _waitingCard() {
    return `
      <ha-card>
        <div class="content" role="status">
          <div style="display:flex;align-items:center;gap:16px">
            ${this._spinner()}
            <div><b>${esc(this._t("details.first_run"))}</b><div class="muted">${esc(this._t("progress.waiting"))}</div></div>
          </div>
        </div>
      </ha-card>`;
  }

  _helpCard() {
    const t = (k) => esc(this._t(k));
    const raw = `<span class="raw">${t("raw.title")}</span>`;
    const lt = `<span class="lt">${t("longterm.title")}</span>`;
    const term = (k, html) => t(k).replace("{term}", html);
    return `
      <ha-card>
        <div class="content">
          <h2>${t("help.title")}</h2>
          <ol>
            <li><b>${t("help.records.title")}</b> ${t("help.records.text")}</li>
            <li><b>${t("help.kinds.title")}</b> ${term("help.kinds.raw", raw)} ${term("help.kinds.longterm", lt)}</li>
            <li><b>${t("help.purpose.title")}</b> ${t("help.purpose.text")}</li>
          </ol>
          <div class="panel">
            <h2>${t("help.steps.title")}</h2>
            <ol>
              <li><b>${term("help.steps.raw.title", raw)}</b> ${t("help.steps.raw.text")}</li>
              <li><b>${term("help.steps.longterm.title", lt)}</b> ${t("help.steps.longterm.text")}</li>
              <li><b>${t("help.steps.exceptions.title")}</b> ${t("help.steps.exceptions.text")}</li>
              <li><b>${t("help.steps.unused.title")}</b> ${t("help.steps.unused.text")}</li>
              <li><b>${t("help.steps.run.title")}</b> ${t("help.steps.run.text")}</li>
            </ol>
          </div>
          <div>${this._button(this._t("help.close"), "help")}</div>
        </div>
      </ha-card>`;
  }

  _possibleCard(a) {
    const now = a.file_bytes;
    const possible = Math.min(now, a.possible.bytes);
    const pct = now ? Math.round((1 - possible / now) * 100) : 0;
    const width = now ? Math.max(2, Math.round((possible / now) * 100)) : 0;
    const vars = {
      suggested: this._duration(a.possible.raw_days),
      current: this._duration(a.keep_days),
      longterm: this._duration(a.possible.long_term_days),
    };
    const text = this._t("forecast.possible.summary_capped", vars);
    const filled = this._draft && this._draft.raw_days === a.possible.raw_days && this._draft.long_term_days === a.possible.long_term_days;
    return `
      <ha-card>
        <div class="content">
          <div class="muted">${esc(this._t("forecast.possible.title"))}</div>
          <div><span class="big">${esc(this._bytes(possible))}</span> <span class="chip">−${pct} %</span></div>
          <div class="bars">
            <span>${esc(this._t("forecast.possible.now"))}</span><div class="bar"><span style="width:100%;background:var(--secondary-text-color)"></span></div><span>${esc(this._bytes(now))}</span>
            <span>${esc(this._t("forecast.possible.possible"))}</span><div class="bar"><span style="width:${width}%;background:var(--success-color, #43a047)"></span></div><span>${esc(this._bytes(possible))}</span>
          </div>
          <div class="muted">${esc(text)}</div>
          <div>${this._button(this._t(filled ? "suggestion.filled" : "suggestion.fill"), "suggest", filled ? "disabled" : "")}</div>
          <div class="muted">${esc(this._t("suggestion.hint"))}</div>
        </div>
      </ha-card>`;
  }

  _durationsCard(a, rec) {
    return this._draft ? this._settingsCard(a, rec) : "";
  }

  // ----- Settings -----

  /** Registries in the shape model.js expects; rebuilt only when Home Assistant's change. */
  _reg() {
    const h = this._hass;
    if (this._regCache && this._regCache.src === h.entities && this._regCache.labels === this._labels) return this._regCache.reg;
    const names = {};
    for (const eid of Object.keys(h.entities || {})) {
      names[eid] = h.states?.[eid]?.attributes?.friendly_name || h.entities[eid].name || eid;
    }
    const reg = { entities: h.entities || {}, devices: h.devices || {}, areas: h.areas || {}, labels: this._labels, names };
    reg.memberIndex = buildMemberIndex(reg);
    this._regCache = { src: h.entities, labels: this._labels, reg };
    return reg;
  }

  _sizeOf(eid) {
    const a = this._data?.analysis;
    const e = a?.entities?.[eid];
    return e ? e[0] * a.bytes_per_state + e[1] * a.bytes_per_stat : 0;
  }

  _name(kind, id) {
    const reg = this._reg();
    if (kind === "entity") return reg.names[id] || id;
    if (kind === "device") return reg.devices[id]?.name_by_user || reg.devices[id]?.name || id;
    if (kind === "area") return reg.areas[id]?.name || id;
    return reg.labels[id]?.name || id;
  }

  /** A duration picker: list of options, or number + unit for custom values. */
  _durationSelect(key, value, options, { inherit = null, label = "" } = {}) {
    if (this._custom.has(key)) {
      const split = value ? splitDays(value) : { count: 1, unit: this._units[key] || "days" };
      const unit = this._units[key] && value && Math.abs((value / UNITS[this._units[key]]) % 1) < 1e-6 ? this._units[key] : split.unit;
      const count = value ? Math.round((value / UNITS[unit]) * 1000) / 1000 : "";
      const units = Object.keys(UNITS)
        .map((u) => `<option value="${u}" ${u === unit ? "selected" : ""}>${esc(this._t(`units.${u}`))}</option>`)
        .join("");
      return `<span class="custom" data-custom="${esc(key)}">
          <input type="number" min="1" step="1" value="${count}" data-field="${esc(key)}" data-part="count" aria-label="${esc(label)}">
          <select data-field="${esc(key)}" data-part="unit" aria-label="${esc(this._t("duration.unit_label"))}">${units}</select>
          ${this._button(this._t("duration.back_to_list"), "list", `data-field="${esc(key)}" title="${esc(this._t("duration.back_to_list_tooltip"))}"`)}
        </span>`;
    }
    // A custom value and the inherited value stay visible as their own entries, in order.
    const order = (x, y) => (x === 0 ? Infinity : x) - (y === 0 ? Infinity : y);
    for (const extra of [value, inherit?.days]) {
      if (extra != null && !options.includes(extra)) options = [...options, extra].sort(order);
    }
    const opts = [];
    if (key.startsWith("b|")) opts.push(`<option value="none" selected>${esc(label)}</option>`);
    for (const o of options) {
      if (inherit && o === inherit.days) {
        // The value this exception would get anyway: marked in place, picking it means "inherit".
        const selected = value == null || value === o;
        opts.push(`<option value="inherit" ${selected ? "selected" : ""} style="font-weight:bold">${esc(inherit.text)}</option>`);
        continue;
      }
      const text = o === HA_DEFAULT[key.split("|").pop()] && key.startsWith("g|")
        ? this._t("duration.ha_default_suffix", { duration: this._duration(o) })
        : this._duration(o);
      opts.push(`<option value="${o}" ${value === o ? "selected" : ""}>${esc(text)}</option>`);
    }
    opts.push(`<option value="custom">${esc(this._t("duration.custom"))}</option>`);
    return `<select data-field="${esc(key)}" aria-label="${esc(label)}">${opts.join("")}</select>`;
  }

  _settingsCard(a, rec) {
    const t = (k, v) => esc(this._t(k, v));
    const dr = this._draft;
    const haKeep = rec.keep_days ?? a.keep_days;
    return `
      <ha-card class="grow2">
        <div class="content">
          <h2>${t("global.title")}</h2>
          <div class="muted">${t("global.description")}</div>
          <div class="row">
            <div class="panel raw-bg">
              <div class="raw">${t("raw.title")}</div>
              <div>${this._durationSelect("g|raw_days", dr.raw_days, RAW_OPTIONS, { label: this._t("raw.title") })}</div>
              <p>${t("raw.description")}</p>
              ${haKeep !== dr.raw_days ? `<div class="muted">${t("raw.ha_current", { duration: this._duration(haKeep) })}</div>` : ""}
            </div>
            <div class="panel lt-bg">
              <div class="lt">${t("longterm.title")}</div>
              <div>${this._durationSelect("g|long_term_days", dr.long_term_days, LONG_TERM_OPTIONS, { label: this._t("longterm.title") })}</div>
              <p>${t("longterm.description")}</p>
            </div>
          </div>
          <div class="muted">${t("global.no_longterm_hint")}</div>
          <label class="check"><input type="checkbox" data-field="nightly" ${dr.nightly ? "checked" : ""}>
            <span><b>${t("nightly.title")}</b><br><span class="muted">${t("nightly.description")}</span><br><span class="muted">${esc(this._lastCleanupText(this._data))}</span></span>
          </label>
        </div>
      </ha-card>`;
  }

  _exceptionsCard(a) {
    if (!this._draft) return "";
    const t = (k, v) => esc(this._t(k, v));
    const reg = this._reg();
    const excs = this._draft.exceptions;
    const plural = (base, n) => this._t(`${base}_${n === 1 ? "one" : "other"}`, { count: fmtNum(n, this._lang) });
    const rows = excs.map((exc) => this._exceptionRow(exc, reg, plural)).join("");
    const nSel = excs.filter((e) => this._selected.has(exceptionKey(e.kind, e.id))).length;
    const allSel = excs.length > 0 && nSel === excs.length;
    const bulk = nSel
      ? `<div class="bulk">
          <b>${t("exceptions.selected", { count: fmtNum(nSel, this._lang) })}</b>
          <span class="raw sel">${this._durationSelect("b|raw_days", null, RAW_OPTIONS, { label: this._t("exceptions.bulk_raw") })}</span>
          <span class="lt sel">${this._durationSelect("b|long_term_days", null, LONG_TERM_OPTIONS, { label: this._t("exceptions.bulk_longterm") })}</span>
          ${this._button(this._t("exceptions.remove"), "remove-selected")}
        </div>`
      : "";
    return `
      <ha-card id="exceptions">
        <div class="content">
          <h2>${t("exceptions.title")}</h2>
          <div class="muted">${t("exceptions.description")}</div>
          <label class="searchbox"><span>${t("exceptions.search_label")}</span>
            <input type="search" data-search="1" value="${esc(this._query)}" placeholder="${t("exceptions.search_placeholder")}">
          </label>
          <div id="results"></div>
          <h3>${t("exceptions.list_title", { count: fmtNum(excs.length, this._lang) })}</h3>
          ${excs.length
            ? `<label class="check"><input type="checkbox" data-select="*" ${allSel ? "checked" : ""}><span class="muted">${t("exceptions.select_label", { name: "" }).trim()}</span></label>
               ${bulk}<div class="exlist"><div class="exrow exhead"><span class="exname"></span><span class="raw">${t("raw.title")}</span><span class="lt">${t("longterm.title")}</span></div>${rows}</div>`
            : `<div class="muted">${t("exceptions.empty")}</div>`}
          <div class="muted">${t("exceptions.precedence")}</div>
        </div>
      </ha-card>`;
  }

  _exceptionRow(exc, reg, plural) {
    const key = exceptionKey(exc.kind, exc.id);
    const name = this._name(exc.kind, exc.id);
    const members = membersOf(exc.kind, exc.id, reg);
    const bytes = members.reduce((n, eid) => n + this._sizeOf(eid), 0);
    const inheritOf = (field) => {
      const inh = exc.kind === "entity" ? inherited(exc.id, field, this._draft, reg) : { days: this._draft[field], source: "global" };
      const text = inh.source === "global"
        ? this._t("duration.global_suffix", { duration: this._duration(inh.days) })
        : this._t(`exceptions.same_as_${inh.source}`, { duration: this._duration(inh.days) });
      return { days: inh.days, text };
    };
    const sel = (field, options) =>
      this._durationSelect(`x|${exc.kind}|${exc.id}|${field}`, exc[field], options, {
        inherit: inheritOf(field),
        label: this._t(field === "raw_days" ? "raw.title" : "longterm.title"),
      });
    const open = this._openGroups.has(key);
    let memberList = "";
    if (exc.kind !== "entity" && open) {
      const index = indexExceptions(this._draft);
      memberList = `<div class="members"><div class="muted">${esc(this._t("exceptions.members"))}</div>${members
        .slice()
        .sort((x, y) => this._sizeOf(y) - this._sizeOf(x))
        .slice(0, 200)
        .map((eid) => {
          const own = index.has(exceptionKey("entity", eid));
          const raw = effective(eid, "raw_days", this._draft, reg, index);
          const lt = effective(eid, "long_term_days", this._draft, reg, index);
          return `<div class="member"><span>${esc(this._name("entity", eid))}<br><span class="mono muted">${esc(eid)}</span></span>
            <span class="muted">${esc(this._duration(raw.days))} · ${esc(this._duration(lt.days))}</span>
            <span>${esc(this._bytes(this._sizeOf(eid)))}</span>
            <span>${own ? `<span class="chip">${esc(this._t("exceptions.member_own"))}</span>` : this._button(this._t("exceptions.follows_" + exc.kind), "own-values", `data-id="${esc(eid)}"`)}</span></div>`;
        })
        .join("")}</div>`;
    }
    const toggle = exc.kind !== "entity"
      ? this._button(this._t(open ? "exceptions.collapse" : "exceptions.expand", { name: plural("exceptions.entity_count", members.length) }), "toggle-group", `data-key="${esc(key)}"`)
      : "";
    return `
      <div class="exrow">
        <input type="checkbox" data-select="${esc(key)}" ${this._selected.has(key) ? "checked" : ""} aria-label="${esc(this._t("exceptions.select_label", { name }))}">
        <span class="chip">${esc(this._t(`kind.${exc.kind}`))}</span>
        <span class="exname">${esc(name)}${exc.kind === "entity" ? `<br><span class="mono muted">${esc(exc.id)}</span>` : ""}</span>
        <span class="num">${esc(this._bytes(bytes))}</span>
        <span class="raw sel">${sel("raw_days", RAW_OPTIONS)}</span>
        <span class="lt sel">${sel("long_term_days", LONG_TERM_OPTIONS)}</span>
        ${toggle}
      </div>${memberList}`;
  }

  /** Only the search results are redrawn while typing, so the search field keeps its focus. */
  _renderResults() {
    const box = this.shadowRoot?.querySelector("#results");
    if (!box || !this._draft) return;
    if (!this._query.trim()) {
      box.innerHTML = "";
      return;
    }
    const reg = this._reg();
    const limit = 30;
    const all = search(this._query, reg, (eid) => this._sizeOf(eid), 100000, this._sort).items;
    const filtered = this._filter === "all" ? all : all.filter((it) => it.kind === this._filter);
    const items = filtered.slice(0, limit);
    const total = filtered.length;
    const have = indexExceptions(this._draft);
    const lang = this._lang;
    const count = total === 0 ? this._t("exceptions.results_none") : this._t(total === 1 ? "exceptions.results_one" : "exceptions.results_other", { count: fmtNum(total, lang) });
    const sortBtn = (s, k) => this._button(this._t(k), "sort", `data-sort="${s}" ${this._sort === s ? "disabled" : ""}`);
    const rows = items
      .map((it) => {
        const key = exceptionKey(it.kind, it.id);
        const already = have.has(key);
        const addLabel = it.kind === "entity" ? "exceptions.add" : `exceptions.add_${it.kind}`;
        const n = it.members.length;
        const open = this._openResults.has(key);
        let sub = "";
        if (it.kind !== "entity" && open) {
          const picked = [...this._picks].filter((p) => p.startsWith(`${key}>`)).length;
          sub = `<div class="members">${it.members
            .slice()
            .sort((x, y) => this._sizeOf(y) - this._sizeOf(x))
            .slice(0, 200)
            .map((eid) => {
              const own = have.has(exceptionKey("entity", eid));
              return `<label class="member"><input type="checkbox" data-pick="${esc(`${key}>${eid}`)}" ${this._picks.has(`${key}>${eid}`) ? "checked" : ""} ${own ? "disabled" : ""}>
                <span>${esc(this._name("entity", eid))}<br><span class="mono muted">${esc(eid)}</span></span>
                <span>${esc(this._bytes(this._sizeOf(eid)))}</span></label>`;
            })
            .join("")}
            <div>${picked ? this._button(this._t("exceptions.add_selected", { count: fmtNum(picked, lang) }), "add-picked", `data-key="${esc(key)}"`) : `<span class="muted">${esc(this._t("exceptions.check_to_add"))}</span>`}</div></div>`;
        }
        return `<div class="exrow">
            <span class="chip">${esc(this._t(`kind.${it.kind}`))}</span>
            <span class="exname">${esc(it.name)}${it.kind === "entity" ? `<br><span class="mono muted">${esc(it.id)}</span>` : `<br><span class="muted">${esc(this._t(n === 1 ? "exceptions.entity_count_one" : "exceptions.entity_count_other", { count: fmtNum(n, lang) }))}</span>`}</span>
            <span class="num">${esc(this._bytes(it.bytes))}</span>
            ${it.kind !== "entity" && n ? this._button(this._t(open ? "exceptions.collapse" : "exceptions.expand", { name: it.name }), "toggle-result", `data-key="${esc(key)}"`) : ""}
            ${already ? `<span class="muted">${esc(this._t("exceptions.already"))}</span>` : this._button(this._t(addLabel), "add", `data-kind="${it.kind}" data-id="${esc(it.id)}"`)}
          </div>${sub}`;
      })
      .join("");
    box.innerHTML = `
      <div class="resulthead"><span class="muted">${esc(count)}</span>
        <span>${esc(this._t("exceptions.filter"))} ${["all", "entity", "device", "area", "label"].map((k) => this._button(this._t(`exceptions.filter_${k}`), "filter", `data-filter="${k}" ${this._filter === k ? "disabled" : ""}`)).join(" ")}</span>
        <span>${esc(this._t("exceptions.sort"))} ${sortBtn("size", "exceptions.sort_size")} ${sortBtn("name", "exceptions.sort_name")}</span></div>
      <div class="exlist">${rows}</div>
      ${total > limit ? `<div class="muted">${esc(this._t("exceptions.more_results", { count: limit }))}</div>` : ""}`;
  }

  /** Restart needed, settings Keepwise cannot edit, nightly or repack off. */
  _statusAlerts(d, rec) {
    const out = [];
    const days = d.required_keep_days;
    const current = rec.keep_days != null ? Math.round(rec.keep_days) : "?";
    if (d.restart_needed && d.config?.state === "managed" && !this._message?.restart) {
      out.push(`<div>${this._alert("warning", this._t("restart.needed", { days, current }))}
        <div class="buttons start">${this._button(this._t("restart.now"), "restart", 'variant="brand" appearance="filled"')}</div></div>`);
    }
    if (d.config?.state === "manual" && days != null && current !== days) {
      out.push(this._alert("warning", this._t("config.manual", { days, current, reason: d.config.reason || "", file: d.config.file })));
    }
    if (d.settings_saved && d.settings && !d.settings.nightly) out.push(this._alert("info", this._t("warning.nightly_off")));
    if (rec.auto_repack === false) out.push(this._alert("info", this._t("warning.auto_repack_off")));
    return out;
  }

  _lastCleanupText(d) {
    const c = d.last_cleanup;
    if (!c) return this._t("cleanup.none", { time: d.nightly_at || "04:30" });
    if (c.error) return this._t("cleanup.failed", { date: this._date(c.finished_at), error: c.error });
    return this._t("cleanup.last", { date: this._date(c.finished_at), size: this._bytes(c.freed_bytes || 0) });
  }

  _saveBar(a) {
    const s = this._saved, d = this._draft;
    const lang = this._lang;
    const changes = [];
    if (s.raw_days !== d.raw_days) changes.push(this._t("actionbar.change_raw", { from: this._duration(s.raw_days), to: this._duration(d.raw_days) }));
    if (s.long_term_days !== d.long_term_days) changes.push(this._t("actionbar.change_longterm", { from: this._duration(s.long_term_days), to: this._duration(d.long_term_days) }));
    if (JSON.stringify(s.exceptions) !== JSON.stringify(d.exceptions)) changes.push(this._t("actionbar.change_exceptions"));
    if (s.nightly !== d.nightly) changes.push(this._t("nightly.title"));
    const picked = this._unusedPicked();
    const unusedBytes = picked.reduce((n, u) => n + u.bytes, 0);
    if (picked.length) changes.push(this._t("actionbar.change_unused", { count: fmtNum(picked.length, lang), size: this._bytes(unusedBytes) }));

    // Savings: unused data now, plus what the new durations remove once the cleanup runs.
    const durations = this._durationSavings();
    const total = unusedBytes + Math.max(0, durations);
    const notes = [];
    if (picked.length) notes.push(this._t("actionbar.savings_unused", { size: this._bytes(unusedBytes) }));
    if (durations > 0) notes.push(this._t("actionbar.savings_durations", { size: this._bytes(durations) }));
    if (durations < 0) notes.push(this._t("actionbar.savings_larger", { size: this._bytes(-durations) }));

    let buttons;
    if (this._confirm) {
      const b = this._backupInfo;
      const energyCount = picked.filter((u) => u.energy).length;
      let backupHtml = `<div class="muted">${esc(this._t("backup.checking"))}</div>`;
      let ready = false;
      if (b) {
        const last = b.last ? this._t("backup.last", { date: this._date(b.last) }) : this._t("backup.last_none");
        if (!this._backupNeeded()) {
          backupHtml = `<div>${esc(last)}</div>`;
          ready = true;
        } else {
          const canBackup = b.available && b.configured !== false;
          backupHtml = `
            <b>${esc(this._t("backup.title_old"))}</b>
            <div class="muted">${esc(last)}</div>
            ${b.database ? "" : this._alert("warning", this._t("backup.no_database"))}
            <label class="check"><input type="radio" name="backup" data-backup="1" value="backup" ${this._backupChoice === "backup" ? "checked" : ""} ${canBackup ? "" : "disabled"}>
              <span><b>${esc(this._t("backup.full.title"))}</b><br><span class="muted">${esc(this._t(canBackup ? "backup.auto.text" : "backup.unavailable"))}</span></span></label>
            <label class="check"><input type="radio" name="backup" data-backup="1" value="none" ${this._backupChoice === "none" ? "checked" : ""}>
              <span><b>${esc(this._t("backup.none.title"))}</b><br><span class="muted">${esc(this._t("backup.none.text"))}</span></span></label>
            ${this._backupChoice === "none"
              ? `<label class="check"><input type="checkbox" data-risk="1" ${this._riskOk ? "checked" : ""}><span>${esc(this._t("backup.confirm_risk"))}</span></label>`
              : ""}`;
          ready = this._backupChoice === "backup" ? canBackup : this._riskOk;
        }
      }
      const shortening = this._applyMode ? this._shortening() : [];
      const label = b && this._backupNeeded() && this._backupChoice === "backup"
        ? "backup.backup_continue"
        : this._applyMode ? "actionbar.apply" : "unused.delete";
      const reasons = [];
      if (shortening.length) reasons.push(this._t("backup.reason_apply"));
      if (picked.length) reasons.push(this._t("backup.reason_unused", { count: fmtNum(picked.length, lang), size: this._bytes(unusedBytes) }));
      buttons = `
        <div class="confirm">
          ${shortening.length ? this._checkSection(shortening) : `<b>${esc(this._t("unused.confirm_title"))}</b>`}
          <div>${esc(reasons.join(" "))} ${esc(this._t("backup.question"))}</div>
          ${energyCount ? this._alert("warning", this._t("unused.energy_warning", { count: fmtNum(energyCount, lang) })) : ""}
          ${backupHtml}
          <div class="buttons">${this._button(this._t("common.cancel"), "cancel-confirm")}${this._button(this._t(label), this._applyMode ? "save-apply" : "save", `variant="danger" appearance="filled" ${ready ? "" : "disabled"}`)}</div>
        </div>`;
    } else if (this._dirty) {
      // Save: applied tonight. Apply and clean up: right away (asks first when something gets shorter).
      const saveLabel = picked.length ? "actionbar.save_delete" : "actionbar.save";
      buttons = `<div class="buttons">${this._button(this._t("actionbar.discard"), "discard")}${this._button(this._t(saveLabel), picked.length ? "confirm" : "save")}${this._button(this._t("actionbar.apply"), "apply", 'variant="brand" appearance="filled"')}</div>`;
    } else {
      buttons = `<div class="buttons">${this._button(this._t("unused.delete"), "confirm", 'variant="danger" appearance="filled"')}</div>`;
    }
    return `
      <ha-card class="savebar">
        <div class="content">
          <div class="saverow">
            ${total > 0 ? `<div class="savings"><div class="muted">${esc(this._t("actionbar.savings_title"))}</div><div class="big">${esc(this._bytes(total))}</div></div>` : ""}
            <div style="flex:1 1 300px">
              <div><b>${esc(this._t("actionbar.unsaved"))}</b></div>
              <div>${changes.map((c) => esc(c)).join("<br>")}</div>
              ${notes.length ? `<div class="muted">${notes.map((n) => esc(n)).join("<br>")}</div>` : ""}
              ${this._dirty ? `<div class="muted">${esc(this._t(d.nightly ? "actionbar.save_hint" : "actionbar.save_hint_manual", { time: this._data?.nightly_at || "04:30" }))}</div>` : ""}
            </div>
          </div>
          ${buttons}
        </div>
      </ha-card>`;
  }

  /** "Have you added all exceptions?" before durations get shorter. */
  _checkSection(changes) {
    const joined = changes.length > 1 ? `${changes.slice(0, -1).join(", ")} ${this._t("check.joiner")} ${changes.at(-1)}` : changes[0];
    const longer = this._draft.exceptions.filter((e) => e.raw_days != null || e.long_term_days != null);
    const dur = (v, field) => (v == null ? this._t("duration.global_suffix", { duration: this._duration(this._draft[field]) }) : this._duration(v));
    const items = longer
      .map((e) => `<li><b>${esc(this._name(e.kind, e.id))}</b> · <span class="muted">${esc(this._t("check.item", { raw: dur(e.raw_days, "raw_days"), longterm: dur(e.long_term_days, "long_term_days") }))}</span></li>`)
      .join("");
    return `
      <b>${esc(this._t("check.title"))}</b>
      <div>${esc(this._t("check.shortening", { changes: joined }))}</div>
      <div><b>${esc(this._t("check.kept_longer", { count: fmtNum(longer.length, this._lang) }))}</b></div>
      ${items ? `<ul class="checklist">${items}</ul>` : `<div class="muted">${esc(this._t("check.empty"))}</div>`}
      <div class="muted">${esc(this._t("check.reminder"))}</div>
      <div class="buttons start">${this._button(this._t("check.add"), "check-add")}</div>`;
  }

  _ring(segments, total) {
    const r = 70, c = 2 * Math.PI * r;
    let offset = 0;
    const arcs = segments
      .filter((s) => s.value > 0)
      .map((s) => {
        const len = (s.value / total) * c;
        const arc = `<circle cx="90" cy="90" r="${r}" fill="none" stroke="${s.color}" stroke-width="22"
          stroke-dasharray="${len} ${c - len}" stroke-dashoffset="${-offset}" transform="rotate(-90 90 90)"></circle>`;
        offset += len;
        return arc;
      })
      .join("");
    return `
      <div class="ring">
        <svg viewBox="0 0 180 180" width="180" height="180" role="img">
          <circle cx="90" cy="90" r="${r}" fill="none" stroke="var(--divider-color)" stroke-width="22"></circle>
          ${arcs}
          <text x="90" y="92" text-anchor="middle" font-size="24" font-weight="600" fill="var(--primary-text-color)">${esc(this._bytes(total))}</text>
          <text x="90" y="114" text-anchor="middle" font-size="12" fill="var(--secondary-text-color)">${esc(this._t("storage.total"))}</text>
        </svg>
      </div>`;
  }

  _spaceCard(a, d) {
    const segments = [
      { name: this._t("storage.segment.raw", { duration: this._days(a.keep_days) }), color: COLORS.raw, value: Math.max(0, a.raw_bytes - a.unused_raw_bytes) },
      { name: this._t("storage.segment.longterm", { duration: this._t("duration.forever") }), color: COLORS.longTerm, value: Math.max(0, a.long_term_bytes - a.unused_long_term_bytes) },
      { name: this._t("storage.segment.unused"), color: COLORS.unused, value: a.unused_bytes },
    ];
    const used = segments.reduce((n, s) => n + s.value, 0) || 1;
    const legend = segments
      .map((s) => `<span class="dot" style="background:${s.color}"></span><span>${esc(s.name)}</span><b>${esc(this._bytes(s.value))}</b>`)
      .join("");

    let diskHtml = "";
    if (d.disk) {
      const total = d.disk.total_bytes, free = d.disk.free_bytes, db = a.file_bytes;
      const rest = Math.max(0, total - free - db);
      const pct = (v) => `${((v / total) * 100).toFixed(1)}%`;
      diskHtml = `
        <div style="display:flex;justify-content:space-between"><b>${esc(this._t("disk.title"))}</b><span class="muted">${esc(this._t("disk.total", { size: this._bytes(total) }))}</span></div>
        <div class="bar"><span style="width:${pct(db)};background:${COLORS.raw}"></span><span style="width:${pct(rest)};background:${COLORS.unused}"></span></div>
        <div class="legend">
          <span class="dot" style="background:${COLORS.raw}"></span><span>${esc(this._t("disk.database"))}</span><b>${esc(this._bytes(db))}</b>
          <span class="dot" style="background:${COLORS.unused}"></span><span>${esc(this._t("disk.other"))}</span><b>${esc(this._bytes(rest))}</b>
          <span class="dot" style="background:var(--divider-color)"></span><span>${esc(this._t("disk.free"))}</span><b>${esc(this._bytes(free))}</b>
        </div>`;
    }

    return `
      <ha-card>
        <div class="content">
          <h2>${esc(this._t("storage.title"))}</h2>
          ${this._ring(segments, used)}
          <div class="legend">${legend}</div>
          ${diskHtml}
          ${this._detailsExpander(a, d)}
        </div>
      </ha-card>`;
  }

  _detailsExpander(a, d) {
    const lang = this._lang;
    const rows = [
      [this._t("details.entries"), fmtNum(a.state_rows, lang)],
      [this._t("details.longterm_entries"), fmtNum(a.stat_rows, lang)],
      [this._t("details.entities_with_history"), fmtNum(a.entities_with_history, lang)],
      [this._t("details.entries_unused"), fmtNum(a.unused_state_rows, lang)],
      [this._t("details.oldest"), a.oldest_state_ts ? this._date(a.oldest_state_ts) : "–"],
      [this._t("details.file_size"), this._bytes(a.file_bytes)],
      [this._t("details.empty_in_file"), this._bytes(a.free_in_file_bytes)],
      [this._t("details.last_cleanup"), this._lastCleanupText(d)],
      [this._t("details.sizes"), this._t(`details.sizes_${a.sizes_method || "estimated"}`)],
      [this._t("details.location"), `<span class="mono">${esc(d.recorder?.db_path || "")}</span>`],
      [this._t("details.duration"), `${fmtNum(a.duration_s, lang, 1)} s`],
    ];
    const table = `<table>${rows.map(([k, v]) => `<tr><td>${esc(k)}</td><td class="num">${String(v).startsWith("<span") ? v : esc(v)}</td></tr>`).join("")}</table>`;
    const largest = (a.largest || [])
      .map((e) => `<tr><td><span class="mono">${esc(e.entity_id)}</span><br><span class="muted">${esc(this._t("unused.entries", { count: fmtNum(e.state_rows + e.stat_rows, lang) }))}</span></td><td class="num">${esc(this._bytes(e.bytes))}</td></tr>`)
      .join("");
    const status = `<div class="muted">${esc(this._t("details.calculated", { date: this._date(a.generated_at) }))}</div>`;
    // Offer to shrink the file when much of it is empty (Home Assistant also does it once a month).
    const shrink = a.free_in_file_bytes >= 1e9 || (a.file_bytes && a.free_in_file_bytes >= 0.2 * a.file_bytes);
    const body = `
      ${table}
      ${largest ? `<b>${esc(this._t("details.largest"))}</b><table>${largest}</table>` : ""}
      ${status}
      <div class="buttons start">${this._button(this._t("details.recalculate"), "recalculate", d.running ? "disabled" : "")}${this._button(this._t("details.measure_exactly"), "measure", d.running ? "disabled" : "")}</div>
      ${shrink ? `<div class="muted">${esc(this._t("repack.hint", { size: this._bytes(a.free_in_file_bytes) }))}</div>
        <div class="buttons start">${this._button(this._t("repack.button"), "repack", d.running ? "disabled" : "")}</div>` : ""}`;
    return this._expander(this._t("details.title"), body, this._detailsOpen).replace("<ha-expansion-panel", '<ha-expansion-panel id="details"').replace("<details", '<details id="details"');
  }

  _unusedCard(a) {
    const lang = this._lang;
    const items = a.unused || [];
    const picked = this._unusedPicked();
    const selectable = this._selectable();
    const allOn = this._unusedAll && selectable.length > 0;
    const pickedBytes = picked.reduce((n, u) => n + u.bytes, 0);
    const now = Date.now() / 1000;
    const seen = (ts) => {
      if (!ts) return this._t("unused.never");
      const days = Math.floor((now - ts) / DAY);
      if (days < 1) return this._t("unused.seen_today");
      return days <= 60 ? this._t("unused.seen_ago", { duration: this._duration(days) }) : this._date(ts);
    };
    const list = items
      .map((e) => {
        const chips = [
          e.energy ? `<span class="chip warn">${esc(this._t("unused.chip_energy"))}</span>` : "",
          e.dashboard ? `<span class="chip warn">${esc(this._t("unused.chip_dashboard"))}</span>` : "",
        ].join(" ");
        return `<label class="exrow"><input type="checkbox" data-unused="${esc(e.entity_id)}" ${this._unusedSel.has(e.entity_id) ? "checked" : ""}>
          <span class="exname"><span class="mono">${esc(e.entity_id)}</span> ${chips}<br>
            <span class="muted">${esc(this._t("unused.entries", { count: fmtNum(e.state_rows + e.stat_rows, lang) }))} · ${esc(this._t("unused.last_seen", { when: seen(e.last_seen) }))}</span></span>
          <span class="num">${esc(this._bytes(e.bytes))}</span></label>`;
      })
      .join("");
    const count = (pred) => items.filter(pred).length;
    const skip = (key, n) =>
      n ? `<label class="check"><input type="checkbox" data-skip="${key}" ${this._skip[key] ? "checked" : ""}><span>${esc(this._t(`unused.skip_${key}`, { count: fmtNum(n, lang) }))}</span></label>` : "";
    const head = items.length
      ? `<div class="unusedhead">
          <label class="check"><input type="checkbox" data-unused="*" ${allOn ? "checked" : ""}>
            <span>${esc(this._t("unused.select_all"))}</span></label>
          ${skip("energy", count((u) => u.energy))}
          ${skip("dashboard", count((u) => u.dashboard))}
          ${skip("recent", count((u) => u.last_seen && now - u.last_seen < 30 * DAY))}
        </div>`
      : "";
    return `
      <ha-card>
        <div class="content">
          <h2>${esc(this._t("unused.title"))} · ${esc(this._bytes(a.unused_bytes))}</h2>
          <div class="muted">${esc(this._t("unused.description"))} ${esc(this._t("unused.summary", { count: fmtNum(items.length, lang), size: this._bytes(a.unused_bytes) }))}</div>
          ${picked.length ? `<div class="pickedline"><div class="muted">${esc(this._t("unused.to_delete"))}</div><div class="big">${esc(this._bytes(pickedBytes))}</div><div class="muted">${esc(this._t("unused.picked_count", { count: fmtNum(picked.length, lang) }))}</div></div>` : ""}
          ${list ? `${head}<div class="exlist">${list}</div>` : `<div>${esc(this._t("unused.empty"))}</div>`}
          ${list ? `<div class="muted">${esc(this._t("unused.delete_hint"))} ${esc(this._t("unused.space_note"))}</div>` : ""}
        </div>
      </ha-card>`;
  }
}

customElements.define("keepwise-panel", KeepwisePanel);
