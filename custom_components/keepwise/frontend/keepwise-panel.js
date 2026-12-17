// Keepwise panel, stage 1: read-only overview. Texts come from translations.js.
// Uses Home Assistant's own elements (ha-card, ha-button, ha-alert, ha-expansion-panel)
// and theme variables. Own CSS only for layout and the blue/orange highlights.

const COLORS = { raw: "#1E63C8", longTerm: "#D9822B", unused: "#8E96A3" };

import { TRANSLATIONS } from "./translations.js";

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
    const n = Math.round(d);
    return this._t(n === 1 ? "duration.days_one" : "duration.days_other", { count: fmtNum(n, this._lang) });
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
    await this._load();
  }

  async _load() {
    try {
      this._data = await this._hass.callWS({ type: "keepwise/overview" });
    } catch (err) {
      this._data = { error: err.message || String(err) };
    }
    this._render();
    clearTimeout(this._poll);
    if (this._data?.running) this._poll = setTimeout(() => this._load(), 2000);
  }

  async _recalculate() {
    await this._hass.callWS({ type: "keepwise/analyze" });
    await this._load();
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
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          ${this._button(this._t("help.button"), "help")}
          ${this._button(this._t("language.switch"), "language")}
        </div>
      </div>`);

    if (this._helpOpen) parts.push(this._helpCard());

    if (rec.sqlite === false) parts.push(this._alert("warning", this._t("error.not_sqlite")));
    if (d.error && d.error !== "not_sqlite") parts.push(this._alert("error", this._t("error.failed", { error: d.error })));

    if (d.running) parts.push(this._progressCard(d, !a));
    if (a) {
      parts.push(`<div class="row">${this._forecastCard(a)}${this._possibleCard(a)}</div>`);
      parts.push(`<div class="row">${this._durationsCard(a, rec)}${this._spaceCard(a, d)}</div>`);
      parts.push(this._unusedCard(a));
    }

    clearInterval(this._tick);
    this._tick = null;
    if (d.running && d.running_since) {
      // Count the elapsed time locally between polls; the server sends its own clock.
      const startLocal = Date.now() / 1000 - (d.now - d.running_since);
      const update = () => {
        const el = this.shadowRoot.querySelector("#elapsed");
        if (el) el.textContent = this._t("progress.elapsed", { time: this._clock(Date.now() / 1000 - startLocal) });
      };
      this._tick = setInterval(update, 1000);
      queueMicrotask(update);
    }

    this.shadowRoot.innerHTML = `
      <style>${STYLE}</style>
      ${this._narrow ? `<div class="toolbar"><ha-menu-button></ha-menu-button><span>Keepwise</span></div>` : ""}
      <div class="page">${parts.join("")}</div>`;
    const menu = this.shadowRoot.querySelector("ha-menu-button");
    if (menu) {
      menu.hass = this._hass;
      menu.narrow = this._narrow;
    }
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

  _spinner() {
    if (customElements.get("ha-spinner")) return `<ha-spinner size="medium"></ha-spinner>`;
    if (customElements.get("ha-circular-progress")) return `<ha-circular-progress indeterminate size="medium"></ha-circular-progress>`;
    return `<span class="spin" aria-hidden="true"></span>`;
  }

  _progressCard(d, firstRun) {
    const steps = d.steps || [];
    const index = steps.indexOf(d.step);
    const stepText = index < 0
      ? this._t("progress.starting")
      : this._t("progress.step", { current: index + 1, total: steps.length, name: this._t(`progress.${d.step}`) });
    return `
      <ha-card>
        <div class="content" role="status" aria-live="polite">
          <div style="display:flex;align-items:center;gap:16px">
            ${this._spinner()}
            <div>
              <div><b>${esc(firstRun ? this._t("details.first_run") : this._t("details.calculating"))}</b></div>
              <div>${esc(stepText)}</div>
              <div class="muted" id="elapsed"></div>
            </div>
          </div>
          <progress max="${steps.length || 1}" value="${Math.max(0, index) + 0.5}" style="width:100%"></progress>
          <div class="muted">${esc(this._t("progress.can_close"))}</div>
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

  _forecastCard(a) {
    const now = a.file_bytes;
    const year = Math.max(0, a.forecast.in_one_year_bytes + (now - a.raw_bytes - a.long_term_bytes));
    const perMonth = a.forecast.per_month_bytes;
    const growthText = perMonth >= 0
      ? this._t("forecast.unchanged.growth", { size: this._bytes(perMonth) })
      : this._t("forecast.unchanged.shrink", { size: this._bytes(-perMonth) });
    // Simple line from today to one year, scaled to the larger value.
    const max = Math.max(now, year) || 1;
    const y = (v) => (60 - (v / max) * 50).toFixed(1);
    const line = `M0 ${y(now)} L200 ${y(year)}`;
    return `
      <ha-card>
        <div class="content">
          <div class="muted">${esc(this._t("forecast.unchanged.title"))}</div>
          <div class="big">${esc(this._bytes(year))}</div>
          <div class="muted">${esc(growthText)}</div>
          <svg viewBox="0 0 200 64" preserveAspectRatio="none" style="width:100%;height:72px" role="img" aria-label="${esc(this._t("forecast.chart_label", { today: this._bytes(now), year: this._bytes(year) }))}">
            <path d="${line} L200 64 L0 64 Z" fill="${COLORS.raw}" opacity="0.12"></path>
            <path d="${line}" stroke="${COLORS.raw}" stroke-width="2" fill="none" vector-effect="non-scaling-stroke"></path>
          </svg>
          <div style="display:flex;justify-content:space-between" class="muted">
            <span>${esc(this._t("forecast.today", { size: this._bytes(now) }))}</span>
            <span>${esc(this._t("forecast.in_12_months", { size: this._bytes(year) }))}</span>
          </div>
        </div>
      </ha-card>`;
  }

  _possibleCard(a) {
    const now = a.file_bytes;
    const possible = Math.min(now, a.possible.bytes);
    const pct = now ? Math.round((1 - possible / now) * 100) : 0;
    const width = now ? Math.max(2, Math.round((possible / now) * 100)) : 0;
    const vars = { suggested: this._days(a.possible.raw_days), current: this._days(a.keep_days) };
    const text = this._t(a.unused_bytes > 0 ? "forecast.possible.summary_with_unused" : "forecast.possible.summary", vars);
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
        </div>
      </ha-card>`;
  }

  _durationsCard(a, rec) {
    const t = (k) => esc(this._t(k));
    const keep = rec.keep_days ?? a.keep_days;
    return `
      <ha-card class="grow2">
        <div class="content">
          <h2>${t("global.title_current")}</h2>
          <div class="muted">${t("global.description")}</div>
          <div class="row">
            <div class="panel raw-bg">
              <div class="raw">${t("raw.title")}</div>
              <div class="big">${esc(this._days(keep))}</div>
              <p>${t("raw.description")}</p>
              <div class="muted">${t("raw.source")}</div>
            </div>
            <div class="panel lt-bg">
              <div class="lt">${t("longterm.title")}</div>
              <div class="big">${t("duration.forever")}</div>
              <p>${t("longterm.description")}</p>
              <div class="muted">${t("longterm.source")}</div>
            </div>
          </div>
          <div class="muted">${t("global.no_longterm_hint_short")}</div>
          ${this._alert("info", this._t("app.read_only"))}
        </div>
      </ha-card>`;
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
      [this._t("details.sizes"), a.sizes_exact ? this._t("details.sizes_measured") : this._t("details.sizes_estimated")],
      [this._t("details.location"), `<span class="mono">${esc(d.recorder?.db_path || "")}</span>`],
      [this._t("details.duration"), `${fmtNum(a.duration_s, lang, 1)} s`],
    ];
    const table = `<table>${rows.map(([k, v]) => `<tr><td>${esc(k)}</td><td class="num">${String(v).startsWith("<span") ? v : esc(v)}</td></tr>`).join("")}</table>`;
    const largest = (a.largest || [])
      .map((e) => `<tr><td><span class="mono">${esc(e.entity_id)}</span><br><span class="muted">${esc(this._t("unused.entries", { count: fmtNum(e.state_rows + e.stat_rows, lang) }))}</span></td><td class="num">${esc(this._bytes(e.bytes))}</td></tr>`)
      .join("");
    const status = `<div class="muted">${esc(this._t("details.calculated", { date: this._date(a.generated_at) }))}</div>`;
    const body = `
      ${table}
      ${largest ? `<b>${esc(this._t("details.largest"))}</b><table>${largest}</table>` : ""}
      ${status}
      <div>${this._button(this._t("details.recalculate"), "recalculate", d.running ? "disabled" : "")}</div>`;
    return this._expander(this._t("details.title"), body, this._detailsOpen).replace("<ha-expansion-panel", '<ha-expansion-panel id="details"').replace("<details", '<details id="details"');
  }

  _unusedCard(a) {
    const lang = this._lang;
    const list = (a.unused || [])
      .map((e) => `<tr><td><span class="mono">${esc(e.entity_id)}</span><br><span class="muted">${esc(this._t("unused.entries", { count: fmtNum(e.state_rows + e.stat_rows, lang) }))}</span></td><td class="num">${esc(this._bytes(e.bytes))}</td></tr>`)
      .join("");
    return `
      <ha-card>
        <div class="content">
          <h2>${esc(this._t("unused.title"))} <span class="chip">${esc(this._bytes(a.unused_bytes))}</span></h2>
          <div class="muted">${esc(this._t("unused.description"))}</div>
          ${list ? `<table>${list}</table>` : `<div>${esc(this._t("unused.empty"))}</div>`}
          ${list ? `<div class="muted">${esc(this._t("unused.delete_later"))}</div>` : ""}
        </div>
      </ha-card>`;
  }
}

customElements.define("keepwise-panel", KeepwisePanel);
