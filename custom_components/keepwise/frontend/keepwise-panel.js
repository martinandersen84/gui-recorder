// Keepwise panel: one page with the history bars, exceptions, leftover data and one save button.
// Plain web component, no build step. Texts live in translations/keepwise.csv.

import { TRANSLATIONS } from "./translations.js";
import {
  FULL_STOPS,
  LONG_TERM_STOPS,
  RAW_FOREVER,
  buildMemberIndex,
  bytesNow,
  isRecent,
  leftoverItems,
  leftoverPicked,
  membersOf,
  nearestStop,
  posOf,
  previewParts,
  stopsWith,
} from "./model.js";

const REPO = "https://github.com/mooonbooot/keepwise-home-assistant";
const STATIC = "/keepwise_static";
const INF = Infinity;
const DAY = 86400;
const HA_RAW_DAYS = 10; // Home Assistant's default purge_keep_days
const LIST_LIMIT = 100; // rows on the leftover page
const ADD_LIMIT = 60; // rows in the "+ New" dialog
const JOB_STEPS = ["old_backups", "backup", "delete", "cleanup", "shrink"];
// Rough share of the time each step takes, for the progress bar; "after" is the new calculation.
const STEP_WEIGHT = { old_backups: 1, backup: 4, delete: 3, cleanup: 5, shrink: 4, after: 2 };
// Relative time per byte, to turn the sizes of a plan into progress shares.
const PER_BYTE = { delete: 1, fast: 0.25, backup: 0.5, shrink: 0.4 };
const ERRORS = ["analysis_old", "not_started", "busy", "no_backup", "no_backup_location"];
const EXC_OPTIONS = ["g", "1", "7", "10", "30", "90", "365", "730", "1095", "1825", "3650", "inf"];
const MAX_LAPS = 6; // extra laps drawn on the ring when the database grows
const LAP_MS = 550;
const UNITS = [["1", "unit.days"], ["7", "unit.weeks"], ["30", "unit.months"], ["365", "unit.years"]];

// ----- Small helpers -----

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const t = (key, vars) => {
  let s = TRANSLATIONS.en?.[key] ?? key;
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(v);
  return s;
};
/** Plural: key_one / key_other. */
const tn = (key, count, vars = {}) => t(`${key}_${count === 1 ? "one" : "other"}`, { count: num(count), ...vars });
/** Escaped text with **bold** and line breaks. */
const rich = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/\n/g, "<br>");
const num = (n) => Number(n).toLocaleString("en-US");

const size = (b) => {
  if (b === INF) return t("ring.no_limit");
  const g = b / 1e9;
  if (g >= 9.95) return `${num(Math.round(g))} GB`;
  if (g >= 0.95) return `${g.toFixed(1)} GB`;
  const m = b / 1e6;
  if (m >= 9.95) return `${Math.round(m)} MB`;
  if (m >= 0.95) return `${m.toFixed(1)} MB`;
  return b > 0 ? "< 1 MB" : "0 MB";
};

const dur = (d) => {
  if (d === INF) return t("dur.forever");
  if (d < 1) return tn("dur.hour", Math.max(1, Math.round(d * 24)));
  if (d % 365 === 0) return tn("dur.year", d / 365);
  if (d >= 30 && d % 30 === 0) return tn("dur.month", d / 30);
  if (d % 7 === 0) return tn("dur.week", d / 7);
  return tn("dur.day", Math.round(d * 10) / 10);
};

/** Exception value ("g" = global, "inf" = forever, else days) as days. */
const val = (x, global) => (x === "g" ? global : x === "inf" ? INF : Number(x));
const at = (p, e) => `calc(${60 + e}px + (100% - 120px) * ${p.toFixed(4)})`;
const keyOf = (e) => `${e.kind}:${e.id}`;

/** Settings as stored -> what the page edits (Infinity = forever). */
function fromSettings(s) {
  const lo = s.leftover || {};
  return {
    fd: s.raw_days >= RAW_FOREVER ? INF : s.raw_days,
    lt: s.long_term_days === 0 ? INF : s.long_term_days,
    exc: (s.exceptions || []).map((e) => ({
      kind: e.kind,
      id: e.id,
      fd: e.raw_days == null ? "g" : e.raw_days >= RAW_FOREVER ? "inf" : String(e.raw_days),
      lt: e.long_term_days == null ? "g" : e.long_term_days === 0 ? "inf" : String(e.long_term_days),
    })),
    night: s.nightly !== false,
    shrink: s.shrink !== false,
    backupFirst: s.backup_first !== false,
    loNone: lo.pick_none === true,
    keepRecent: lo.keep_recent === true,
    keepDash: !!lo.keep_dashboard,
    kept: [...(lo.kept || [])],
  };
}

function toSettings(d) {
  const raw = (x) => (x === "g" ? null : x === "inf" ? RAW_FOREVER : Number(x));
  const lt = (x) => (x === "g" ? null : x === "inf" ? 0 : Number(x));
  return {
    raw_days: d.fd === INF ? RAW_FOREVER : d.fd,
    long_term_days: d.lt === INF ? 0 : d.lt,
    nightly: d.night,
    shrink: d.shrink,
    backup_first: d.backupFirst,
    leftover: { pick_none: d.loNone, keep_recent: d.keepRecent, keep_dashboard: d.keepDash, kept: d.kept.slice(0, 20000) },
    exceptions: d.exc.map((e) => ({ kind: e.kind, id: e.id, raw_days: raw(e.fd), long_term_days: lt(e.lt) })),
  };
}

const sameExc = (a, b) => a.length === b.length && a.every((x, i) => keyOf(x) === keyOf(b[i]) && x.fd === b[i].fd && x.lt === b[i].lt);

/** Ring segments: parts [[bytes, colour]], radius, share of the circle. */
function ring(parts, r, share) {
  const C = 2 * Math.PI * r;
  const gap = 20;
  const p = parts.filter((x) => x[0] > 0 && x[0] !== INF);
  const tot = p.reduce((n, x) => n + x[0], 0);
  const out = [];
  const av = Math.max(p.length * 3, C * share - gap * p.length);
  const ls = p.map((x) => Math.max(3, (av * x[0]) / tot));
  if (ls.length) ls[0] = Math.max(3, ls[0] - (ls.reduce((a, b) => a + b, 0) - av));
  let pos = gap / 2;
  for (let i = 0; i < 4; i++) {
    if (i < p.length) {
      out.push({ c: p[i][1], w: 14, d: `${ls[i].toFixed(1)} ${(C - ls[i]).toFixed(1)}`, o: (-pos).toFixed(1) });
      pos += ls[i] + gap;
    } else out.push({ c: "none", w: 0, d: "0 999", o: 0 });
  }
  return out;
}

// Story pictures, drawn in a 420 x 160 box.
const CY = (x) => Math.round((80 + 36 * Math.sin(x / 46) + 13 * Math.sin(x / 15)) * 10) / 10;
const line = (a, b) => Array.from({ length: Math.floor((b - a) / 5) + 1 }, (_, i) => `${i ? "L" : "M"}${a + i * 5} ${CY(a + i * 5)}`).join("");
const dots = (a, b, k) => Array.from({ length: Math.floor((b - a) / k) + 1 }, (_, i) => `M${a + i * k} ${CY(a + i * k)}h.1`).join("");
const box = (x, y, w, h) => `M${x} ${y}h${w}v${h}h${-w}z`;
const L = (d, c, w, o = 1, dash = "none") => ({ d, c, w, o, dash });
const STORY_LINES = [
  [L("M20 25h380M20 62h380M20 98h380M20 135h380", "var(--bd)", 2), L(line(20, 340), "var(--tx)", 5), L(`M340 ${CY(340)}h.1`, "var(--tx)", 18), L(line(340, 400), "var(--muted)", 3, 0.7, "1 9")],
  [L(dots(20, 400, 7), "var(--fd)", 6)],
  [L(line(20, 400), "var(--lt)", 3, 0.3), L(dots(20, 400, 38), "var(--lt)", 17)],
  [L(line(20, 230), "var(--lo)", 6), L(`M230 ${CY(230) - 11}v22`, "var(--lo)", 6), L(`M252 ${CY(230)}H400`, "var(--muted)", 3, 0.7, "1 11")],
  [
    L(box(22, 28, 104, 104), "var(--ringE)", 4), L("M42 52h64M42 80h64M42 108h64", "var(--fd)", 15), L("M58 80h.1M90 108h.1", "var(--lo)", 15),
    L("M140 80h14m-6-6l6 6-6 6", "var(--muted)", 4), L(box(170, 28, 104, 104), "var(--ringE)", 4), L("M190 52h64M190 108h26", "var(--fd)", 15),
    L("M288 80h14m-6-6l6 6-6 6", "var(--muted)", 4), L(box(318, 46, 80, 68), "var(--ringE)", 4), L("M336 68h44M336 94h26", "var(--fd)", 15),
  ],
];

const LOGO = `<svg class="logo" aria-hidden="true" width="40" height="40" viewBox="0 0 44 44"><rect width="44" height="44" rx="13" fill="#171C33"></rect><g stroke-width="6" stroke-linecap="round"><path d="M12 13.5h20" stroke="#6C97FF"></path><path d="M12 22h13" stroke="#EE7DB8"></path><path d="M12 30.5h6" stroke="#FFC061"></path></g></svg>`;
const STORY_ICON = `<svg aria-hidden="true" width="30" height="30" viewBox="0 0 36 36"><circle cx="18" cy="18" r="18" fill="#2A3152"></circle><g fill="none" stroke-width="4.5" stroke-linecap="round"><path d="M18 8A10 10 0 1 1 10.3 24.4" stroke="#6C97FF"></path><path d="M8 18.5L8 18" stroke="#EE7DB8"></path><path d="M10.3 11.6A10 10 0 0 1 12 10" stroke="#FFC061"></path></g></svg>`;
const LOCK = `<svg aria-hidden="true" width="12" height="13" viewBox="0 0 12 13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 5.5V4a2.5 2.5 0 0 1 5 0v1.5"></path><path d="M2 5.8h8v5.7H2z" fill="currentColor"></path></svg>`;
const SVG = (d, w = 18) => `<svg aria-hidden="true" width="${w}" height="${w}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" style="flex:none;display:block">${d}</svg>`;
const ICONS = {
  old: '<path d="M4 8h16v11a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z"/><path d="M3 4h18v4H3z"/><path d="M10 12h4"/>',
  copy: '<path d="M9 9h11v11H9z"/><path d="M15 9V4H4v11h5"/>',
  nas: '<path d="M3 13h18v6H3zM3 13l3-8h12l3 8M7 16h.01"/>',
  warn: '<path d="M12 4L2.5 20h19zM12 10v4.5M12 17.3h.01"/>',
  shr: '<path d="M3 12h6M6 9l3 3-3 3M21 12h-6M18 9l-3 3 3 3M12 4v16"/>',
  clean: '<path d="M12 7v5l-3.5 2M4.5 8A8.5 8.5 0 1 1 3.5 12.5M4 4v4.5h4.5"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5"/>',
  moon: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>',
  set: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  log: '<path d="M6 3h9l4 4v14H6z"/><path d="M9 11h7M9 15h7M9 7h3"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1"/>',
  restart: '<path d="M20 12a8 8 0 1 1-2.3-5.6M20 4v4.5h-4.5"/>',
  fast: '<path d="M13 3L5 13h6l-1 8 8-10h-6z"/>',
};
const icon = (k) => SVG(ICONS[k] || "");
const CHECK = SVG('<path d="M5 12.5l4.5 4.5L19 7.5"/>', 18).replace('stroke-width="1.7"', 'stroke-width="2.2"');
const CROSS = SVG('<path d="M6 6l12 12M18 6L6 18"/>', 18).replace('stroke-width="1.7"', 'stroke-width="2.2"');
const BULB = SVG('<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z"/>', 15);
const DOTS = `<svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="currentColor"><circle cx="4" cy="10" r="1.9"></circle><circle cx="10" cy="10" r="1.9"></circle><circle cx="16" cy="10" r="1.9"></circle></svg>`;
const EXT = `<svg class="ext" aria-hidden="true" width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2h4v4M12 2L6.5 7.5M10.5 8.5V11a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1h2.5"></path></svg>`;
const MENU_ICON = `<svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"></path></svg>`;

// ----- Updating the page without replacing what did not change -----
// Keeps focus, pointer capture and CSS transitions working while the page re-renders.

function sameNode(a, b) {
  return a.nodeType === b.nodeType && (a.nodeType !== 1 || a.tagName === b.tagName);
}

function morphChildren(from, to) {
  const keyed = new Map();
  for (const c of from.childNodes) if (c.nodeType === 1 && c.dataset?.key) keyed.set(c.dataset.key, c);
  const news = [...to.childNodes];
  news.forEach((n, i) => {
    const key = n.nodeType === 1 ? n.dataset?.key : undefined;
    const cur = from.childNodes[i] || null;
    let match = null;
    if (key) {
      const old = keyed.get(key);
      if (old && sameNode(old, n)) match = old;
      keyed.delete(key);
    } else if (cur && !(cur.nodeType === 1 && cur.dataset?.key) && sameNode(cur, n)) match = cur;
    if (!match) {
      from.insertBefore(n, cur);
      return;
    }
    if (match !== cur) from.insertBefore(match, cur);
    morphNode(match, n);
  });
  while (from.childNodes.length > news.length) from.removeChild(from.lastChild);
}

function morphNode(o, n) {
  if (o.nodeType !== 1) {
    if (o.nodeValue !== n.nodeValue) o.nodeValue = n.nodeValue;
    return;
  }
  for (const { name } of [...o.attributes]) if (!n.hasAttribute(name)) o.removeAttribute(name);
  for (const { name, value } of [...n.attributes]) if (o.getAttribute(name) !== value) o.setAttribute(name, value);
  morphChildren(o, n);
  if (o.tagName === "INPUT") {
    if (o.type === "checkbox") o.checked = n.hasAttribute("checked");
    else if (o.getRootNode().activeElement !== o && o.value !== (n.getAttribute("value") ?? "")) o.value = n.getAttribute("value") ?? "";
  } else if (o.tagName === "SELECT") {
    const v = n.getAttribute("data-value") ?? "";
    if (o.value !== v) o.value = v;
  }
}

// ----- Fonts: Figtree, bundled (Shadow DOM cannot declare @font-face itself) -----

function loadFonts() {
  if (document.getElementById("keepwise-fonts")) return;
  const faces = [];
  for (const w of [400, 500, 600]) {
    faces.push(`@font-face{font-family:Figtree;font-style:normal;font-weight:${w};font-display:swap;src:url(${STATIC}/fonts/figtree-latin-ext-${w}-normal.woff2) format("woff2");unicode-range:U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF}`);
    faces.push(`@font-face{font-family:Figtree;font-style:normal;font-weight:${w};font-display:swap;src:url(${STATIC}/fonts/figtree-latin-${w}-normal.woff2) format("woff2");unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}`);
  }
  const style = document.createElement("style");
  style.id = "keepwise-fonts";
  style.textContent = faces.join("\n");
  document.head.appendChild(style);
}

const CSS = `
:host{display:block;min-height:100vh}
.root{--fs1:12px;--fs2:13px;--fs3:14px;--fs4:16px;--fs5:20px;--fd:#2F6BFF;--lt:#C93A86;--lo:#F0A22E;--ha:#18BCF2;--tx:#171C33;--tx2:#5A6179;--muted:#8E96B0;--page:#F3F5FA;--card:#FFFFFF;--hero:#FFFFFF;--dlg:#FFFFFF;--barE:#EDF0F7;
  --swOn:#171C33;--knobOn:#FFFFFF;--knobOff:#FFFFFF;--swOff:#A9B0C6;--swDis:#DDE1EC;--knobDis:#FFFFFF;--spin:#2F6BFF;--barBg:#E8EDFB;--save:#16A34A;--saveTx:#FFFFFF;--saveSh:rgba(22,163,74,.38);--halo:rgba(23,28,51,.08);--pill:#DFE4F2;--pillTx:#171C33;--r:var(--ha-card-border-radius,12px);--bd:#E9ECF4;--chip:#EDF0F7;--inp:#F1F3F9;--ringE:#D5DAE7;--cb:#8E96B0;
  --fdBg:#E6EDFF;--fdCo:#1B4FD1;--ltBg:#FBE6F1;--ltCo:#A3246A;--warnBg:#FDF0DB;--warnCo:#7A4700;--pri:#171C33;--priTx:#FFFFFF;--tipBg:#171C33;--tipTx:#FFFFFF;
  --sh:0 14px 48px rgba(38,50,104,.07);--pop:0 16px 56px rgba(23,28,51,.20);--overlay:rgba(23,28,51,.42);--dark:#171C33;--darkTx:#FFFFFF;
  --blkBg:#F6F8FD;--blk:#E1E6F2;--blkTx:#5A6179;--blkLit:#C3CDEB;--blkLitTx:#171C33;--blkE:#EDF0F8;--blkDash:rgba(90,97,121,.45);--db:linear-gradient(100deg,#2F6BFF,#4A7DFF);--red:#D64560;--badTx:#C42B47;--goodTx:#13804A;--wayBg:rgba(255,255,255,.55);--wayBd:#D6DCEC;--wayOn:#FFFFFF;--hintBg:#E0E8FF;--hintTx:#1B4FD1;--bd2:#C9CFDF;--orange:#E8962A;--orangeTx:#241401;--well:#E4E8F3;--tone:#F8FAFE;--toneTx:#5A6179;--toneOn:#C3CDEB;--toneOnTx:#171C33;--dbFr:#D9E3FF;--dash:rgba(90,97,121,.45);--dashOn:rgba(23,28,51,.8);--redOff:#F5C6CF;--redOn:#D64560;--redTx:#7A1426;--redBd:rgba(196,43,71,.5);--optHot:rgba(98,114,184,.14);--cap:#6B7391;--hintHov:#CFDBFF;--achip:#D5DCEE;
  container:page/inline-size;min-height:100vh;background:var(--page);color:var(--tx);font:400 var(--fs3) Figtree,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.root.dark{--fd:#5F8FFF;--lt:#E56BB0;--lo:#F6B450;--tx:#F3F5FF;--tx2:#AEB6D3;--muted:#7C86AC;--page:#0E1120;--card:linear-gradient(160deg,#242A45 0%,#1A1F35 70%);
  --hero:radial-gradient(70% 130% at 0% 0%,rgba(66,92,196,.62) 0%,rgba(66,92,196,0) 70%),radial-gradient(60% 130% at 100% 100%,rgba(150,62,130,.5) 0%,rgba(150,62,130,0) 70%),#1E2440;
  --dlg:#2A3150;--barE:rgba(255,255,255,.10);--swOn:#D4D9EC;--knobOn:#1E2440;--knobOff:#7C86AC;--swOff:rgba(255,255,255,.12);--swDis:rgba(255,255,255,.06);--knobDis:#4A5276;--spin:#FFFFFF;--barBg:linear-gradient(160deg,#242A45 0%,#1A1F35 70%);--save:#2BC46A;--saveTx:#06210F;--saveSh:rgba(43,196,106,.30);--halo:rgba(255,255,255,.10);--pill:rgba(255,255,255,.14);--pillTx:#F3F5FF;--bd:#2F3654;--chip:#343C5E;--inp:#12162A;--ringE:#48517A;--cb:#7C86AC;
  --fdBg:#2A3B74;--fdCo:#C3D4FF;--ltBg:#57294F;--ltCo:#FFC6E4;--warnBg:#453C3C;--warnCo:#FFD596;--pri:#F3F5FF;--priTx:#171C33;--tipBg:#3A4268;--tipTx:#F3F5FF;
  --sh:0 14px 48px rgba(0,0,0,.22);--pop:0 20px 64px rgba(0,0,0,.5);--overlay:rgba(6,8,18,.66);--dark:#F3F5FF;--darkTx:#171C33;
  --blkBg:#12162B;--blk:#1E2442;--blkTx:#8C96BD;--blkLit:#4A5790;--blkLitTx:#F3F5FF;--blkE:#18203F;--blkDash:rgba(200,208,238,.34);--db:linear-gradient(100deg,#2F5ED0,#3C6BDC);--red:#B5384C;--badTx:#FF8A97;--goodTx:#6FE0B4;--wayBg:rgba(32,39,74,.5);--wayBd:#313A60;--wayOn:#2B3354;--hintBg:#26346B;--hintTx:#BCD0FF;--bd2:#59628A;--orange:#F6B450;--orangeTx:#241401;--well:#0B0E1C;--tone:#171C32;--toneTx:#7F8AB3;--toneOn:#4A5790;--toneOnTx:#F3F5FF;--dbFr:#16214A;--dash:rgba(200,208,238,.34);--dashOn:rgba(243,245,255,.85);--redOff:#74283A;--redOn:#B5384C;--redTx:#F8D3D9;--redBd:rgba(255,200,208,.45);--optHot:rgba(98,114,184,.20);--cap:#7F8AB3;--hintBg:#34406A;--hintTx:#C3D4FF;--hintHov:#42507F;--achip:#343C5E}
*{box-sizing:border-box}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
b{font-weight:600}
button{font:inherit;color:inherit}
button:not(:disabled){cursor:pointer}
button:disabled{cursor:not-allowed}
button:focus-visible,a:focus-visible,input:focus-visible,select:focus-visible{outline:3px solid #2F6BFF;outline-offset:3px}
a{color:inherit}
h1,h2,p{margin:0}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
@media (hover:hover){
  .q:hover,.sw:not(:disabled):hover,.round:hover,.loswitch:hover{box-shadow:0 0 0 5px var(--halo)}
  .pill:hover,.btn:not(:disabled):hover{filter:brightness(1.07)}
  .root:not(.dark) .pill:hover,.root:not(.dark) .btn:not(.pri):not(.save):not(:disabled):hover{filter:brightness(.96)}
  .handle:not(.drag):hover{box-shadow:0 0 0 5px rgba(255,255,255,.22),0 2px 10px rgba(16,20,45,.32)}
  .link:not(:disabled):hover{text-decoration:underline;text-underline-offset:3px}
  .diskbtn:hover .dbar{box-shadow:0 0 0 4px var(--halo)}
  .btn.save:not(:disabled):hover{filter:brightness(1.06);transform:translateY(-1px);box-shadow:0 10px 24px var(--saveSh)}
}
.q,.sw,.round,.loswitch,.pill,.btn,.handle,.dbar{transition:box-shadow 150ms,filter 150ms,transform 150ms}
.main{max-width:1280px;margin:0 auto;padding:32px;display:flex;flex-direction:column;gap:24px}
header{display:flex;align-items:center;gap:14px;flex-wrap:wrap}
h1{font-size:var(--fs5);font-weight:600;letter-spacing:-.01em}
.titles{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.tagline{font-size:var(--fs2);color:var(--tx2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hamb{width:44px;height:44px;margin:0 -8px 0 -10px;border:0;background:transparent;display:flex;align-items:center;justify-content:center}
.pill{height:40px;border-radius:20px;font-size:var(--fs3);border:0;background:var(--pill);color:var(--pillTx);font-weight:500;padding:0 20px;display:flex;align-items:center;gap:10px;white-space:nowrap}
.pill.ic{padding-left:8px}
.pill>span,.btn>span.tx{position:relative;top:1px}
.btn,.handle{padding-top:1px}
.round{width:40px;height:40px;border-radius:20px;border:0;background:var(--dlg);font-weight:600;font-size:var(--fs5);display:inline-flex;align-items:center;justify-content:center;padding:0;line-height:1}
.round svg{display:block}
.rel{position:relative}
.pop{position:absolute;z-index:20;background:var(--dlg);border-radius:var(--r);box-shadow:var(--pop)}
.menu{right:0;top:52px;width:240px;padding:8px;display:flex;flex-direction:column}
.menu a,.menu button{display:flex;align-items:center;gap:8px;text-align:left;border:0;background:transparent;padding:10px 12px;border-radius:10px;font-weight:500;text-decoration:none}
.menu a:hover,.menu button:hover{background:var(--chip)}
.menu .ext{opacity:.6;flex:none}
.menu hr{border:0;border-top:1px solid color-mix(in srgb,var(--bd) 72%,var(--bd2));margin:6px 4px}
.menu .ver{padding:10px 12px;font-size:var(--fs2);color:var(--tx2)}
.card{background:var(--card);border-radius:var(--r);box-shadow:var(--sh);padding:24px}
.hero{background:var(--hero);padding:28px;display:flex;flex-wrap:wrap;gap:40px;align-items:flex-start}
.ringcol{flex:none;display:flex;flex-direction:column;gap:14px;align-items:center;width:260px}
.ring{position:relative;width:260px;height:260px}
.ring svg{width:100%;height:100%;overflow:visible}
.seg{transition:stroke-dasharray 400ms,stroke 400ms,stroke-dashoffset 400ms,opacity 400ms}
.tip0{filter:drop-shadow(0 0 3px rgba(10,14,40,.55))}
.lapc{filter:drop-shadow(0 0 4px rgba(6,8,24,.75)) drop-shadow(0 0 1px rgba(6,8,24,.9))}
.lapc{transition:stroke-dasharray ${LAP_MS}ms linear,opacity 200ms}
.laptag rect{fill:var(--fd)}.laptag text{fill:#FFFFFF;font:700 var(--fs2) Figtree,system-ui,sans-serif}
.laptag{transform-origin:130px 12px;animation:kwpop 500ms cubic-bezier(.3,1.6,.5,1)}
@keyframes kwpop{0%{transform:scale(.4);opacity:0}100%{transform:scale(1);opacity:1}}
@media (prefers-reduced-motion:reduce){.laptag{animation:none}.lapc{transition-delay:0ms!important}}
.ringmid{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;text-align:center}
.big{font-size:34px;font-weight:600;letter-spacing:-.02em;line-height:1;font-variant-numeric:tabular-nums}
.sub{font-size:var(--fs2);color:var(--tx2);max-width:150px}
.scaninfo{display:flex;flex-direction:column;gap:4px;text-align:center;font-size:var(--fs2);line-height:1.5;color:var(--tx2)}
.scaninfo b{font-size:var(--fs3);font-weight:500;color:var(--tx)}
.warnchip{background:var(--warnBg);color:var(--warnCo);border-radius:14px;padding:6px 14px;font-size:var(--fs2);font-weight:500}
.herocol{flex:1 1 380px;min-width:0;display:flex;flex-direction:column;gap:22px;align-self:flex-start}
.herocol .ttl{height:24px}.herocol .ttl h2{font-weight:500}
.ttl{display:flex;align-items:center;gap:8px}
h2{font-size:var(--fs4);font-weight:600}
.ringtitle{display:flex;align-items:center;justify-content:center;gap:8px;padding-left:32px;font-size:var(--fs4);font-weight:700;height:24px;align-self:stretch}
.spin{position:absolute;inset:0;border-radius:50%;pointer-events:none;background:conic-gradient(from 0deg,transparent 0deg,var(--spin) 45deg,transparent 90deg,transparent 360deg);opacity:.42;-webkit-mask:radial-gradient(closest-side,transparent 83.6%,#000 84.4%,#000 93.8%,transparent 94.6%);mask:radial-gradient(closest-side,transparent 83.6%,#000 84.4%,#000 93.8%,transparent 94.6%);animation:kwspin 2.6s linear infinite}
@keyframes kwspin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.spin{animation:none;opacity:0}}
.hw{position:relative;display:inline-flex}
.q{width:24px;height:24px;border-radius:12px;border:0;background:var(--chip);color:var(--tx2);font:600 var(--fs1) Figtree,system-ui,sans-serif;padding:0}
.tip{white-space:normal;position:absolute;z-index:30;background:var(--tipBg);color:var(--tipTx);border-radius:14px;padding:16px 18px;box-shadow:var(--pop);font-size:var(--fs3);line-height:1.5;font-weight:400;text-align:left;left:50%;transform:translateX(-50%);top:36px;width:300px}
.tip::before{content:"";position:absolute;left:50%;top:-6px;width:16px;height:16px;margin-left:-8px;border-radius:3px;background:var(--tipBg);transform:rotate(45deg)}
.tip.up{top:auto;bottom:36px}.tip.up::before{top:auto;bottom:-6px}
.row{display:flex;align-items:flex-end;gap:24px}
.rowmain{flex:1;min-width:0;display:flex;flex-direction:column;gap:10px}
.lab{display:flex;align-items:center;gap:8px;font-weight:500}
.dot{width:12px;height:12px;border-radius:6px;flex:none}
.track{position:relative;height:44px;border-radius:22px;background:var(--barE)}
.was,.fill{position:absolute;left:0;top:0;bottom:0;border-radius:22px}
.fill{transition:width 260ms cubic-bezier(.22,1,.36,1)}
.was{opacity:.28}
.fill-fd{background-color:var(--fd);background-image:repeating-linear-gradient(90deg,rgba(255,255,255,.2) 0 2px,rgba(255,255,255,0) 2px 7px)}
.fill-lt{background-color:var(--lt);background-image:repeating-linear-gradient(90deg,rgba(255,255,255,.28) 0 2px,rgba(255,255,255,0) 2px 28px)}
.handle{position:absolute;top:4px;height:36px;width:112px;border:0;border-radius:18px;background:#FFFFFF;color:#171C33;font-weight:500;font-size:var(--fs3);box-shadow:0 2px 8px rgba(16,20,45,.28);padding:0;white-space:nowrap;transition:left 260ms cubic-bezier(.22,1,.36,1),transform 160ms,box-shadow 150ms;cursor:grab;touch-action:none;user-select:none;-webkit-user-select:none}
.handle.drag{cursor:grabbing}
.handle .ar{color:#B4BACB}
.bubble{position:absolute;z-index:15;bottom:48px;transform:translateX(-50%);transition:left 260ms cubic-bezier(.22,1,.36,1);filter:drop-shadow(0 10px 18px rgba(16,20,45,.28));pointer-events:none}
.bubble>div{border-radius:14px;min-width:132px;display:flex;flex-direction:column;align-items:stretch;white-space:nowrap;background:#FFFFFF;color:#171C33;overflow:hidden;text-align:center}
.bubble .hd{display:flex;flex-direction:column;padding:7px 20px 6px}
.bubble .bd{display:flex;flex-direction:column;padding:8px 20px 12px}
.bubble .tg{font-size:var(--fs2);line-height:1.45;font-weight:600}
.bubble .bv{font-size:var(--fs5);line-height:1.4;font-weight:600}
.bubble .bn{font-size:var(--fs3)}
.bubble svg{display:block;margin:-1px auto 0}
.edit{left:0;top:54px;transform:translateX(-50%);padding:14px;display:flex;gap:8px;align-items:center;z-index:16}
.edit::before{content:"";position:absolute;left:50%;top:-6px;width:16px;height:16px;margin-left:-8px;border-radius:3px;background:var(--dlg);transform:rotate(45deg)}
.in{height:44px;border:0;border-radius:10px;background:var(--inp);color:var(--tx);font:500 var(--fs3) Figtree,system-ui,sans-serif;padding:0 10px}
.sel{appearance:none;-webkit-appearance:none;height:34px;border:0;border-radius:10px;font:500 var(--fs3) Figtree,system-ui,sans-serif;padding:0 24px 0 10px;color:var(--tx);background-color:var(--inp);background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6' fill='none' stroke='%235A6179' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M1 1l4 4 4-4'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 9px center}
.sel option{background:var(--dlg);color:var(--tx)}
.sel.tall{height:44px;padding-left:12px;padding-right:26px}
.btn{height:44px;border:0;border-radius:22px;font-weight:500;font-size:var(--fs3);padding:0 16px;white-space:nowrap;background:var(--chip);color:var(--tx)}
.btn.pri{background:var(--pri);color:var(--priTx)}
.btn.lg{height:48px;border-radius:24px;font-size:var(--fs4);padding:0 24px}
.btn.pri:disabled{background:var(--chip);color:var(--tx2)}
.size{width:104px;flex:none;min-height:44px;display:flex;flex-direction:column;align-items:flex-end;justify-content:center}
.size .old{font-size:var(--fs2);color:var(--tx2);text-decoration:line-through}
.size .plus{font-size:var(--fs2);color:var(--tx2);font-weight:500}
.size .new{font-size:var(--fs4);font-weight:700;font-variant-numeric:tabular-nums;white-space:nowrap;min-width:64px;text-align:right;border-radius:8px}
.sk{background:var(--chip)}
.lobox{position:absolute;left:calc(60px + (100% - 120px) * .451 - 105px);width:210px;top:0;bottom:0;border-radius:22px;overflow:hidden}
.lobox .bg{position:absolute;inset:0;background:var(--lo);opacity:.28}
.lobox .lf{position:absolute;left:0;top:0;bottom:0;background-color:var(--lo);background-image:repeating-linear-gradient(120deg,rgba(255,255,255,.2) 0 6px,rgba(255,255,255,0) 6px 14px)}
.loswitch{position:absolute;left:calc(60px + (100% - 120px) * .451 - 66px);top:4px;width:132px;height:36px;border:0;border-radius:18px;background:#FFFFFF;color:#171C33;font-weight:500;box-shadow:0 2px 8px rgba(16,20,45,.28);display:flex;align-items:center;justify-content:center;gap:8px;padding:0}
.loswitch .mini{width:32px;height:20px;border-radius:10px;padding:3px;display:flex;justify-content:flex-start;background:#A9B0C6}
.loswitch .mini.on{justify-content:flex-end;background:#171C33}
.loswitch .mini span{width:14px;height:14px;border-radius:7px;background:#FFFFFF}
.axis{display:flex;gap:24px}
.axis>div{flex:1;container-type:inline-size;position:relative;height:18px;font-size:var(--fs2);color:var(--tx2)}
.axis>div>span{position:absolute;transform:translateX(-50%);white-space:nowrap}
.axis .pad{width:104px;flex:none}
@container (max-width:560px){.ax{display:none}}
.sw{width:42px;height:24px;border-radius:12px;border:0;background:var(--swOff);padding:3px;display:flex;justify-content:flex-start;flex:none}
.sw>span{width:18px;height:18px;border-radius:9px;background:var(--knobOff);box-shadow:0 1px 3px rgba(16,20,45,.25);display:flex;align-items:center;justify-content:center;color:var(--knobOn)}
.sw.on{background:var(--swOn);justify-content:flex-end}
.sw.on>span{background:var(--knobOn);color:var(--swOn)}
.sw:disabled{background:var(--swDis)}
.sw:disabled>span{background:var(--knobDis)}
.sw.lock>span{background:var(--knobOn);color:var(--swOn)}
.dark .sw>span{box-shadow:none}
.story{padding:20px;display:flex;flex-wrap:wrap;gap:32px;align-items:center}
.pic{flex:1 1 320px;min-width:0;height:260px;border-radius:var(--r);background:var(--inp);display:flex;align-items:center;justify-content:center}
.pic svg{width:100%;max-width:420px;height:auto}
.storytext{flex:1 1 300px;min-width:0;display:flex;flex-direction:column;gap:10px;padding:8px 12px 8px 0}
.eyebrow{font-size:var(--fs1);font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--tx2)}
.storyhead{display:flex;flex-direction:column;gap:2px;margin-bottom:6px}
.storyhead h2{font-size:var(--fs5)}
.storytext h3{margin:0;font-size:var(--fs4);font-weight:600}
.storytext p{font-size:var(--fs4);line-height:1.5;color:var(--tx2);min-height:46px;max-width:420px}
.nav{display:flex;align-items:center;gap:8px;margin-top:8px}
.nav .round{background:var(--chip)}
.muted{color:var(--tx2)}
.small{font-size:var(--fs2)}
.boxes{display:flex;flex-wrap:wrap;gap:24px;align-items:stretch}
.exc{flex:2 1 640px;min-width:0;display:flex;flex-direction:column;gap:12px}
.left{flex:1 1 300px;display:flex;flex-direction:column;gap:20px;background:linear-gradient(var(--lo),var(--lo)) top/100% 4px no-repeat,var(--card)}
.exc{background:linear-gradient(90deg,var(--fd),var(--lt)) top/100% 4px no-repeat,var(--card)}
.c-fd{color:var(--fd);font-weight:600}.c-lt{color:var(--lt);font-weight:600}
.lsum{flex:1;text-align:right;font-size:var(--fs4);font-weight:600}
.bulk{display:flex;align-items:center;gap:10px;flex-wrap:wrap;background:var(--chip);border-radius:14px;padding:10px 14px}
.bulk .sel{background-color:var(--dlg);min-width:150px}
.bulk .btn{height:34px;border-radius:17px}
.bulk .clr{width:28px;height:28px;border-radius:14px;border:0;padding:0;background:transparent;color:var(--tx2);font-size:var(--fs3);display:inline-flex;align-items:center;justify-content:center;margin-left:-6px;transition:background 150ms,color 150ms}
.bulk .clr:hover{background:var(--dlg);color:var(--tx)}
.t{border-collapse:separate;border-spacing:0;width:100%}
.t th,.t td{padding:10px 8px;border-bottom:1px solid var(--bd);font-size:var(--fs3);text-align:left;vertical-align:middle}
.t thead th{padding:8px;font-size:var(--fs2);font-weight:500;color:var(--tx2)}
.t tbody th{font-weight:500}
.tex{min-width:640px}
.tlo{min-width:720px}
.chip{padding:4px 8px;border-radius:6px;background:var(--chip);font-size:var(--fs2);white-space:nowrap}
.vchip{display:inline-flex;align-items:center;gap:2px;border-radius:10px;padding-left:10px;font-weight:600}
.vchip .sel{background-color:transparent;padding-left:6px;color:inherit}
.vchip .sel:focus-visible{outline:none}
.vchip:focus-within{outline:3px solid #2F6BFF;outline-offset:3px}
.vchip.lt:focus-within{outline-color:var(--lt)}
.vchip.g{padding-left:0}
.cb{appearance:none;-webkit-appearance:none;width:20px;height:20px;margin:0;flex:none;border-radius:6px;border:2px solid var(--cb);background:transparent center/12px 10px no-repeat;vertical-align:middle;cursor:pointer}
.cb:checked{border-color:var(--pri);background-color:var(--pri);background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='10' fill='none' stroke='%23FFFFFF' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M1.5 5.2l3 3 6-6.7'/%3E%3C/svg%3E")}
.dark .cb:checked{background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='10' fill='none' stroke='%23171C33' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M1.5 5.2l3 3 6-6.7'/%3E%3C/svg%3E")}
.cb:disabled{opacity:.4;cursor:not-allowed}
.link{align-self:flex-start;height:40px;border:0;background:transparent;font-weight:500;padding:0 8px;margin-left:-8px}
.link:disabled{opacity:.5}
.link.foot{margin-top:auto;white-space:nowrap}
.swrow{display:flex;align-items:center;gap:12px;font-size:var(--fs4)}
.swrow>span:nth-child(2){flex:1}
.rules{display:flex;flex-direction:column;gap:14px}
.ltotal{display:flex;align-items:baseline;gap:12px;border-top:1px solid var(--bd);padding-top:14px;font-weight:600}
.ltotal span:first-child{flex:1}
.left{position:relative}
.left.on::after{content:"";position:absolute;inset:0;border-radius:inherit;padding:2px;pointer-events:none;background:linear-gradient(to bottom,transparent,var(--lo) 45%,var(--lo) 55%,transparent) no-repeat;background-size:100% 55%;-webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);-webkit-mask-composite:xor;mask-composite:exclude;opacity:0;animation:kwedge 1.5s ease-in-out}
@keyframes kwedge{0%{opacity:1;background-position:0 -130%}85%{opacity:1}100%{opacity:0;background-position:0 230%}}
@media (prefers-reduced-motion:reduce){.left.on::after{animation:none}}
.link .cnt{color:var(--tx2);font-weight:400}
.bar{position:relative;z-index:10;padding:16px 24px;display:flex;align-items:center;gap:32px;flex-wrap:wrap;background:var(--barBg)}
.bar.stick{position:sticky;bottom:16px;box-shadow:0 0 0 16px var(--page),var(--sh)}
.opt{display:flex;align-items:center;gap:12px}
.opt .two{display:flex;flex-direction:column;gap:2px}
.opt .two>span:first-child{display:flex;align-items:center;gap:8px;font-weight:500;white-space:nowrap}
.opt .two .small{max-width:180px}
.lockpop{left:-12px;bottom:44px;width:320px;padding:20px;display:flex;flex-direction:column;gap:12px;font-size:var(--fs3);line-height:1.5;border-radius:18px}
.lockpop::after,.diskpop::after{content:"";position:absolute;left:28px;bottom:-6px;width:16px;height:16px;border-radius:3px;background:var(--dlg);transform:rotate(45deg)}
.diskpop::after{background:var(--tipBg)}
.lockpop .btn{height:40px;border-radius:20px}
.diskbtn{border:0;background:transparent;padding:2px 0;display:flex;flex-direction:column;gap:8px;align-items:flex-start;font-size:var(--fs2);text-align:left;width:130px}
.diskbtn .df{align-self:stretch;text-align:right;color:var(--tx2)}
.diskbtn .df.short{color:var(--warnCo);font-weight:500}
.dbar .nd{background:repeating-linear-gradient(135deg,var(--tx2) 0 3px,transparent 3px 6px)}
.dbar .nd.short{background:repeating-linear-gradient(135deg,#E5484D 0 3px,transparent 3px 6px)}
.diskbtn .dt{font-size:var(--fs3);font-weight:500}
.dbar{display:flex;width:130px;height:12px;border-radius:6px;overflow:hidden;background:var(--barE)}
.dbar.wide{width:auto;height:16px;border-radius:8px}
.dbar .db{background:var(--dark)}
.dbar .ot{background:var(--muted)}
.diskpop{left:0;bottom:calc(100% + 14px);width:300px;padding:20px;display:flex;flex-direction:column;gap:12px;border-radius:14px;background:var(--tipBg);color:var(--tipTx);font-size:var(--fs3);--dark:var(--tipTx)}
.diskpop .dbar{background:rgba(255,255,255,.16)}
.diskpop .dbar .ot{background:rgba(255,255,255,.5)}
.diskpop .li{display:flex;align-items:center;gap:10px}
.diskpop .li span:nth-child(2){flex:1}
.btn.save{background:var(--save);color:var(--saveTx);font-weight:700;box-shadow:0 6px 18px var(--saveSh);padding:0 28px}
.btn.save:disabled{background:var(--chip);color:var(--tx2);box-shadow:none}
.summary{font-size:var(--fs2);font-weight:500;color:var(--tx2);white-space:nowrap;text-align:center;min-height:18px}
.undo{border:0;background:transparent;padding:0;font:inherit;color:var(--tx2);text-decoration:underline;text-underline-offset:2px}
.undo:hover{color:var(--tx)}
.savecol{margin-left:auto;display:flex;flex-direction:column;align-items:center;gap:6px}
.grp{display:flex;align-items:center;gap:20px;flex-wrap:wrap}
.grp .sep{width:1px;height:36px;background:var(--bd)}
.warnsub{color:var(--warnCo);font-weight:500}
.step.ack{cursor:pointer;border-top:1px solid var(--bd);padding-top:14px}
.step.ack .cb{width:22px;height:22px;flex:none;margin:0 7px}
.step.ack .st,.step.ack .small{color:var(--warnCo)}
.step.todo .sic{background:var(--fd);color:#fff}
.step.todo.s-now .st{font-weight:600}
.step.fastl .sw{margin-left:auto}
.fastt{display:inline-flex;align-items:center;gap:6px}
.evlog{font:12px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--chip);border-radius:8px;padding:8px 12px;height:120px;overflow-y:auto;color:var(--tx2);white-space:pre-wrap;word-break:break-word}
.evlog .evt{color:var(--muted);margin-right:10px}
.gtk{background:var(--chip);border-radius:var(--r);padding:12px 16px;font-size:var(--fs3);line-height:1.5}
.gtk ul{margin:4px 0 0;padding-left:18px;color:var(--tx2)}
.gtk li.warnsub{color:var(--warnCo)}
.notice.good{background:color-mix(in srgb,var(--goodTx) 16%,transparent);color:var(--tx)}
.notice.info{background:var(--chip);color:var(--tx);padding:9px 18px;font-size:var(--fs3)}
.nstat{display:flex;align-items:center;gap:10px;font-size:var(--fs3);color:var(--tx2)}
.nstat.bad{color:var(--badTx)}
.nsic{display:flex;width:18px;height:18px}
.nsic svg{width:18px;height:18px}
.nstat .lnk{background:none;border:0;padding:0;color:inherit;text-decoration:underline;cursor:pointer;font:inherit}
.warnic{background:var(--warnBg);color:var(--orange)}
.dbar .bk{background:repeating-linear-gradient(135deg,#6C97FF 0 3px,transparent 3px 6px)}
.dbar .bk.short{background:repeating-linear-gradient(135deg,#E5484D 0 3px,transparent 3px 6px)}
.summary.err{color:var(--warnCo);white-space:normal}
.busy{flex:1;display:flex;flex-direction:column;gap:10px}
.pbar{height:12px;border-radius:6px;background:var(--barE);display:flex}
.pbar span{border-radius:6px;background:var(--dark);transition:width 400ms}
.notice{background:var(--warnBg);color:var(--warnCo);border-radius:var(--r);padding:16px 22px;display:flex;align-items:center;gap:16px;flex-wrap:wrap;font-size:var(--fs4);line-height:1.45}
.notice span{flex:1 1 280px}
.mbar{position:sticky;bottom:12px;z-index:12;background:var(--barBg);border-radius:var(--r);box-shadow:var(--pop);padding:10px 10px 10px 20px;align-items:center;gap:12px}
.mbar span{flex:1;font-weight:500}
.listhead{display:flex;align-items:center;gap:16px;flex-wrap:wrap}
.listhead h2{flex:1}
.find{flex:0 1 320px;margin-left:auto;height:44px;border:0;border-radius:22px;background:var(--inp);color:var(--tx);font:400 var(--fs3) Figtree,system-ui,sans-serif;padding:0 20px}
.find::placeholder,.in::placeholder{color:var(--tx2)}
.filters{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.filt{display:inline-flex;align-items:center;gap:12px}
.t .num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.mono{font-family:ui-monospace,Menlo,monospace;font-size:var(--fs2);word-break:break-word;font-weight:400}
.dim td,.dim th{color:var(--tx2)}
.listbar{position:sticky;bottom:16px;background:var(--dark);color:var(--darkTx);border-radius:var(--r);padding:18px 24px;display:flex;align-items:center;gap:20px;flex-wrap:wrap}
.listbar span{flex:1;font-size:var(--fs4);font-weight:500}
.listbar .btn{background:var(--darkTx);color:var(--dark)}
.overlay{position:fixed;inset:0;z-index:40;background:var(--overlay);overflow-y:auto;padding:60px 16px}
.dlg{margin:0 auto;background:var(--dlg);border-radius:calc(var(--r) + 4px);padding:28px;box-shadow:var(--pop);display:flex;flex-direction:column;gap:20px;max-width:560px}
.dlg h2{font-size:var(--fs5)}
.asklines{display:flex;flex-direction:column}
.askline{display:flex;align-items:center;gap:12px;padding:13px 0;border-bottom:1px solid var(--bd)}
.askline .k{width:124px;flex:none;font-weight:600}
.askline .d{flex:1;color:var(--tx2)}
.askline .v{font-weight:600;white-space:nowrap}
.ack{display:flex;align-items:flex-start;gap:12px;line-height:1.45;cursor:pointer}
.ack .cb{margin-top:1px}
.warnbox{background:var(--warnBg);border-radius:16px;padding:18px 20px;display:flex;flex-direction:column;gap:4px;line-height:1.5}
.infobox{background:var(--inp);border-radius:16px;padding:18px 20px;display:flex;flex-direction:column;gap:4px;line-height:1.5}
.btns{display:flex;gap:12px;flex-wrap:wrap}
.btns .btn{flex:1}
.adddlg{max-width:720px;padding:20px;gap:14px}
.addq{display:flex;gap:10px}
.addq input{flex:1;min-width:0;height:60px;border:0;background:var(--inp);color:var(--tx);border-radius:16px;font:400 var(--fs4) Figtree,system-ui,sans-serif;padding:0 18px}
.addq .asort{height:60px;border-radius:16px;flex:0 0 auto;min-width:170px}
.addq button{width:60px;height:60px;border:0;border-radius:16px;background:var(--chip);font-size:var(--fs5)}
.addlist{max-height:440px;overflow-y:auto;display:flex;flex-direction:column;gap:2px}
.addrow{display:flex;align-items:center;gap:12px;padding:10px 12px 10px 6px;border-radius:12px}
.addrow.kid{padding-left:48px}
.chev{width:28px;height:28px;flex:none;border:0;border-radius:14px;background:transparent;font-size:var(--fs5);line-height:1;color:var(--tx2);display:flex;align-items:center;justify-content:center;transition:transform 150ms}
button.chev:hover{background:var(--chip)}
.chev.open{transform:rotate(90deg)}
.addrow.kid .chev{display:none}
.addrow.on{background:var(--fdBg)}
.addrow .nm{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.addrow .nm span:first-child{font-weight:500}
.addrow .nm span:last-child{font-size:var(--fs2);color:var(--tx2);word-break:break-word}
.addrow .btn{height:34px;border-radius:17px}
.addrow .sz{font-size:var(--fs3);width:64px;text-align:right}
.addrow .chip{width:62px;text-align:center}
.addfoot{display:flex;align-items:center;justify-content:flex-end;gap:14px;flex-wrap:wrap;padding:4px 0 0}
.addfoot>span{flex:1;font-weight:500}
.addfoot label{display:flex;align-items:center;gap:8px}
.addfoot .sel{background-color:var(--dlg)}
.storypic{height:220px;border-radius:18px;background:var(--inp);display:flex;align-items:center;justify-content:center}
.storypic svg{width:100%;max-width:420px;height:auto}
.dlg p.big2{font-size:var(--fs4);line-height:1.5;min-height:54px}
.details td.num{text-align:right;font-variant-numeric:tabular-nums}
.errcard{display:flex;flex-direction:column;gap:16px;align-items:flex-start}
.m{display:none!important}
/* Bar at the bottom (0.12) */
.bar{gap:20px 28px}
.bar .calm{display:flex;align-items:center;gap:24px;width:100%;flex-wrap:wrap}
.bar .acts{margin-left:auto;display:flex;gap:12px;align-items:center}
.bar .acts.col{flex-direction:column;align-items:stretch;align-self:flex-end}
.big{font-size:var(--fs5);font-weight:500;line-height:1.25}
.one{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}
.two{display:flex;flex-direction:column;gap:2px;min-width:0}
.bad{color:var(--badTx)}.good{color:var(--goodTx)}
.btn.out{background:transparent;box-shadow:inset 0 0 0 1.5px var(--bd2)}
.btn.orange{background:var(--orange);color:var(--orangeTx);font-weight:700;padding:0 24px}
.btn.orange:disabled{opacity:.45;box-shadow:none;cursor:not-allowed}
.ways{flex:1;min-width:0}
.wq{display:block;font-weight:500;font-size:var(--fs4);margin-bottom:12px}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:12px}
.way{display:flex;flex-direction:column;gap:8px;text-align:left;border:0;border-radius:16px;padding:14px 16px 16px;background:var(--wayBg);box-shadow:inset 0 0 0 1.5px var(--wayBd);color:var(--tx2);min-height:100px;transition:box-shadow 150ms,background 150ms}
.way.on{background:var(--wayOn);box-shadow:inset 0 0 0 2px var(--swOn);color:var(--tx)}
.wn{display:flex;justify-content:space-between;align-items:center;font-size:var(--fs5);font-weight:500;margin-bottom:2px}
.wl{display:flex;gap:8px;align-items:center;font-size:var(--fs2)}
.wl.warn{color:var(--warnCo)}
.radio{width:20px;height:20px;border-radius:50%;box-shadow:inset 0 0 0 2px var(--cb);flex:none;transition:box-shadow 150ms}
.way.on .radio,.orow.on .radio{box-shadow:inset 0 0 0 6px var(--swOn)}
.adv{width:100%;display:flex;gap:24px;padding-bottom:7px;padding-top:5px}
.aleft{flex:1;min-width:0;display:flex;flex-direction:column;gap:18px;transition:padding .3s}
.adv.hints .aleft{padding-bottom:44px}
.adisk{position:relative;height:50px;margin:23px 0 5px}
.awell{position:absolute;left:-5px;top:-5px;height:60px;border-radius:15px;background:var(--well);transition:width .45s cubic-bezier(.3,.8,.3,1)}
.abcap{position:absolute;left:0;top:-23px;font-size:var(--fs1);line-height:14px;color:var(--cap);white-space:nowrap}
.ab{position:absolute;z-index:2;top:0;padding:0 1.5px;box-sizing:border-box;transition:left .45s cubic-bezier(.3,.8,.3,1),width .45s cubic-bezier(.3,.8,.3,1),opacity .3s}
.abi{height:50px;border-radius:10px;background:var(--tone);color:var(--toneTx);display:flex;align-items:center;padding:0 9px;box-sizing:border-box;overflow:hidden;transition:background .25s,color .25s}
.ab.on .abi{background:var(--toneOn);color:var(--toneOnTx)}
.ab.tiny .abi,.ab.tiny .abf,.ab.tiny .abf.sk .abd{border-radius:7px}
.ab.tiny .abi{padding:0}
.ab.dash .abi{box-shadow:inset 0 0 0 1.5px transparent;outline:1.5px dashed var(--dash);outline-offset:-1.5px}
.ab.dash.on .abi{outline-color:var(--dashOn)}
.abt{display:block;font-size:var(--fs1);line-height:16px;white-space:nowrap;transition:opacity .3s}
.abt>span:first-child{font-weight:500}
.abt b{font-weight:600}
.abf{height:50px;border-radius:10px;background:var(--dbFr);overflow:hidden;display:flex;transition:background .25s}
.abf.sk{background:transparent}
.abd{min-width:0;display:flex;gap:2px;overflow:hidden}
.abf.sk .abd{border-radius:10px}
.abfd{min-width:4px;background:var(--db);display:flex;align-items:center;padding-left:8px;box-sizing:border-box;color:#FFFFFF;overflow:hidden}
.ablt{flex:none;width:4px;background:var(--lt)}
.ablo{min-width:5px;background:var(--lo)}
.abgap{flex:none;display:flex;align-items:center;padding:0 8px;box-sizing:border-box;border:1.5px dashed transparent;border-radius:10px;background:var(--dbFr);color:var(--cap);overflow:hidden;transition:background .25s,color .25s,border-color .25s,margin-left .25s}
.abgap.sk{margin-left:3px;border-color:var(--dash);background:var(--tone)}
.abgap.on{background:var(--toneOn);color:var(--toneOnTx)}
.abgap.sk.on{border-color:var(--dashOn)}
.abrk{position:absolute;top:-23px;height:16px;display:flex;align-items:flex-start;gap:7px;font-size:var(--fs1);line-height:14px;white-space:nowrap;color:var(--cap);transition:width .45s cubic-bezier(.3,.8,.3,1),color .25s}
.abrk.on{color:var(--toneOnTx)}
.abrk>span{flex:1;height:8px;margin-top:7px;border:solid currentColor;border-width:1px 0 0 1px;border-radius:4px 0 0 0;box-sizing:border-box}
.abrk>span:last-child{border-width:1px 1px 0 0;border-radius:0 4px 0 0}
.ared{position:absolute;z-index:8;inset:0;pointer-events:none}
.abr{isolation:isolate;position:absolute;top:0;height:50px;box-sizing:border-box;border:1.5px dashed transparent;border-radius:10px;background:var(--redOff);color:var(--redTx);display:flex;align-items:center;padding:0 7.5px;overflow:hidden;font-size:var(--fs1);line-height:16px;white-space:nowrap;transition:left .45s cubic-bezier(.3,.8,.3,1),width .45s cubic-bezier(.3,.8,.3,1),background .25s}
.abr>span>span{font-weight:500}
.abr.dash{border-color:var(--redBd)}
.abr.on{background:var(--redOn);color:#FFFFFF}
.abr::after{content:"";position:absolute;inset:-1.5px;z-index:-1;border-radius:inherit;background:var(--red);opacity:0;animation:kwalarm 2s ease-in-out infinite}
@keyframes kwalarm{50%{opacity:.65}}
.abx{position:absolute;right:0;top:-5px;height:60px;border-radius:15px;background:var(--well);padding:5px;box-sizing:border-box;transition:opacity .3s}
.abx .abcap{left:5px;top:-18px}
.abxi{height:100%;border-radius:10px;background:var(--tone);color:var(--toneTx);display:flex;align-items:center;padding:0 8px;box-sizing:border-box;font-size:var(--fs1);line-height:16px;white-space:nowrap;overflow:hidden;transition:background .25s,color .25s}
.abxi>span>span{font-weight:500}
.abxi.on{background:var(--toneOn);color:var(--toneOnTx)}
.aopts{position:relative;z-index:20;display:flex;gap:16px 52px;flex-wrap:wrap}
.aopt{box-sizing:content-box;position:relative;isolation:isolate;width:max-content;display:flex;align-items:center;gap:8px;height:28px;margin:-6px -8px -20px;padding:6px 8px 20px}
.aglow{position:absolute;z-index:-1;left:0;right:0;top:0;bottom:14px;border-radius:12px;background:var(--optHot);opacity:0;transition:opacity .25s}
.aopt.tipped .aglow{bottom:-30px}
.aopt.hot .aglow{opacity:1}
.arow{position:relative;display:flex;align-items:center;gap:10px;height:28px}
.alab{font-size:var(--fs3);font-weight:500;white-space:nowrap;color:var(--tx2);transition:color .2s}
.alab.on{color:var(--tx)}
.chip{height:28px;border-radius:9px;border:0;background:var(--chip);color:var(--tx);padding:0 10px;font-size:var(--fs2);font-weight:500;display:flex;align-items:center;gap:7px;white-space:nowrap}
.chip svg{color:var(--tx2)}
.adv .chip{background:var(--achip)}
.tip2{position:absolute;left:0;right:0;top:43px;height:26px;border:0;border-radius:13px;padding:0 8px 0 13px;display:flex;align-items:center;gap:5px;font-size:var(--fs2);font-weight:500;white-space:nowrap;color:var(--hintTx);background:var(--hintBg);transition:background .2s}
.tip2 .tri{position:absolute;left:13px;top:-7px;fill:var(--hintBg);transition:fill .2s}
.tip2:hover{background:var(--hintHov)}.tip2:hover .tri{fill:var(--hintHov)}
.tip2 svg:not(.tri){width:15px;height:15px;flex:none}
.aright{width:124px;flex:none;display:flex;flex-direction:column;position:relative;justify-content:flex-end;margin-bottom:2px}
.aright .btn{width:100%;height:44px;justify-content:center}
.ainfo{position:absolute;right:0;top:23px;height:50px;display:flex;flex-direction:column;align-items:flex-end;justify-content:center;white-space:nowrap}
.ainfo s{font-size:var(--fs2)}
.ainf{font-size:var(--fs5);font-weight:500;font-variant-numeric:tabular-nums}
.hint{display:inline-flex;gap:6px;align-items:center;border:0;background:var(--hintBg);color:var(--hintTx);border-radius:15px;height:30px;padding:0 12px;font-size:var(--fs2);font-weight:500;width:max-content}
.phead{display:flex;align-items:center;justify-content:space-between;gap:12px}
.phead .tip{right:0;left:auto}
.apop .link{display:inline-flex;align-items:center;gap:6px}
.apop{left:0;bottom:calc(100% + 10px);width:380px;max-width:calc(100vw - 40px);padding:24px;display:flex;flex-direction:column;gap:10px;white-space:normal;font-weight:400}
.orow{display:flex;align-items:center;gap:12px;padding:8px 6px;border:0;background:transparent;text-align:left;width:100%;color:inherit;border-radius:10px}
.orow .two{flex:1}
.orow.tgt:not(:disabled):hover{background:var(--chip)}
.orow:disabled{opacity:.5}
.olist{max-height:240px;overflow:auto;display:flex;flex-direction:column}
.ofoot{display:flex;align-items:center;gap:12px;font-size:var(--fs2);flex-wrap:wrap}
.ofoot .btn{margin-left:auto;height:36px}
.apop .link{font-weight:600;font-size:var(--fs3);text-decoration:none;color:var(--fdCo)}
.bn{display:none}
.mini{display:flex;align-items:center;gap:12px;width:100%}
.minitap{flex:1;display:flex;flex-direction:column;align-items:flex-start;gap:2px;border:0;background:transparent;text-align:left;padding:0;min-width:0;font-size:var(--fs4)}
.minitap .small{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}
.menu{width:290px}
.nitem{justify-content:space-between;gap:12px}
.nitem .sw{pointer-events:none}
.lockin{display:flex;flex-direction:column;gap:8px;padding:2px 12px 10px;line-height:1.45}
.lockin .btn{height:36px;align-self:flex-start}
.win{max-width:600px;gap:18px}
.whead{display:flex;align-items:baseline;gap:16px;flex-wrap:wrap}
.whead h2{flex:1;display:flex;gap:8px;align-items:center;font-size:var(--fs5)}
.wfree{font-size:var(--fs4);color:var(--tx2)}
.wfree b{color:var(--tx);font-weight:600}
.okc{color:var(--goodTx);display:flex}
.steps{display:flex;flex-direction:column;gap:14px}
.steps.sepl{border-top:1px solid var(--bd);padding-top:16px}
.step{display:flex;gap:14px;align-items:center}
.sic{width:36px;height:36px;border-radius:18px;background:var(--chip);display:flex;align-items:center;justify-content:center;flex:none}
.step .st{font-weight:500;font-size:var(--fs4)}
.step .small{color:var(--tx2)}
.step.s-wait{opacity:.5}
.step.s-bad .small{color:var(--badTx)}
.smark{margin-left:auto;display:flex;color:var(--goodTx)}
.step.s-bad .smark{color:var(--badTx)}
.spin2{width:18px;height:18px;border-radius:50%;border:2px solid var(--tx2);border-right-color:transparent;animation:kwspin 900ms linear infinite}
.wfoot{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.wprog{display:flex;flex-direction:column;gap:6px}
.wprog .pbar,.bprog .pbar{height:8px;border-radius:4px}
.wprog .pbar span,.bprog .pbar span{border-radius:4px;background:var(--save)}
.step.s-warn .small{color:var(--warnCo)}
.calm.run{flex-wrap:wrap;row-gap:12px}
.calm .grow,.mini .grow{flex:1;min-width:0}
.spin2.big{width:22px;height:22px;flex:none}
.bprog{flex-basis:100%;display:flex;flex-direction:column;gap:6px}
.pbar.thin{flex-basis:100%;height:4px;border-radius:2px;background:var(--barE);display:flex}
.pbar.thin span{border-radius:2px;background:var(--save);transition:width 400ms}
.mini{flex-wrap:wrap}
b.good{color:var(--goodTx)}
.wfree b.bad{color:var(--badTx)}
.wfoot>span.small{flex:1;min-width:180px}
.wbtns{display:flex;gap:12px;margin-left:auto}
.overlay.sheet .dlg{animation:kwfade 200ms ease-out}
@keyframes kwfade{from{opacity:0;transform:translateY(6px)}}
@keyframes kwup{from{transform:translateY(100%)}}
.sheetdlg{max-width:600px}
.sheetdlg .calm{display:flex;flex-direction:column;align-items:stretch;gap:16px}
.sheetdlg .acts{margin:0;display:flex;gap:12px}
.sheetdlg .acts .btn{flex:1}
.sheetdlg .ways{display:flex;flex-direction:column}
.sheetdlg .cards{grid-template-columns:1fr}
.sheetdlg .acts.col{flex-direction:row;align-self:stretch;margin-top:16px}
.sheetdlg .adv{flex-direction:column}
.sheetdlg .abt,.sheetdlg .abr>span,.sheetdlg .abxi>span{display:none}
.sheetdlg .aopts{flex-direction:column;gap:22px}
.sheetdlg .adv.hints .aleft{padding-bottom:0}
.sheetdlg .tip2{position:static;margin-top:10px;width:max-content}
.sheetdlg .tip2 .tri{display:none}
.sheetdlg .aopt{height:auto;flex-wrap:wrap;margin:0;padding:0}
.sheetdlg .aglow{display:none}
.sheetdlg .arow{flex-wrap:wrap;height:auto}
.sheetdlg .aright{width:100%;margin:0}
.sheetdlg .ainfo{position:static;height:auto;align-items:flex-start;margin-bottom:12px}
.sheetdlg .apop{position:static;width:auto;box-shadow:none;padding:12px 0 0;background:transparent}
@media (prefers-reduced-motion:reduce){.abr::after{animation:none}.ab,.awell{transition:none}.spin2{animation-duration:3s}.overlay.sheet .dlg{animation:none}}
@container page (max-width:899px){
  .bw{display:none!important}.bn{display:flex!important}
  .bar.bn{padding:12px 12px 12px 20px}
  .overlay.sheet{display:flex;align-items:flex-end;justify-content:center;padding:0}
  .overlay.sheet .dlg{width:100%;max-width:600px;border-radius:24px 24px 0 0;max-height:92vh;overflow:auto;animation:kwup 250ms cubic-bezier(.22,1,.36,1)}
}
@container page (max-width:700px){
  .m{display:flex!important}.d{display:none!important}
  .main{padding:8px 16px 16px;gap:16px}
  .logo{width:32px;height:32px}
  .card{padding:18px}
  .hero{padding:20px}
  .ringcol{width:100%}.ring{width:208px;height:208px}
  .boxes{gap:16px}.row{position:relative}
  .size{position:absolute;right:0;top:0;width:auto;min-height:0;height:24px;flex-direction:row;align-items:center;gap:8px}
  .edit{left:0!important;right:0;transform:none;flex-wrap:wrap;justify-content:center}.edit::before{display:none}
  .tip{width:280px}
  .bar{gap:20px}
  .diskpop{left:0}
  .dlg{padding:20px}.askline .k{width:92px}.btns .btn{flex:1 1 100%}
  .heroscan{display:none!important}.find{flex-basis:100%;margin-left:0}.filt{width:100%}
  .pic{height:200px;flex-basis:100%}
  .tex,.tlo{min-width:0}.tex,.tex tbody,.tlo,.tlo tbody{display:block}.tex thead,.tlo thead{display:none}
  .tex tr,.tlo tr{display:grid;border-bottom:1px solid var(--bd);padding:12px 0;align-items:center}
  .tex td,.tex th,.tlo td,.tlo th{border:0!important;padding:4px 0!important}
  .tex tr{grid-template-columns:34px 1fr 1fr;column-gap:8px}
  .tex tr>*:nth-child(2){grid-column:2/4}
  .tex tr>*:nth-child(3){grid-column:2}.tex tr>*:nth-child(6){grid-column:3;grid-row:2}
  .tex tr>*:nth-child(4){grid-column:2;grid-row:3}.tex tr>*:nth-child(5){grid-column:3;grid-row:3}
  .tex tr>*:nth-child(4)::before,.tex tr>*:nth-child(5)::before{display:block;font-size:var(--fs2);color:var(--tx2);padding:4px 0}
  .tex tr>*:nth-child(4)::before{content:attr(data-label)}.tex tr>*:nth-child(5)::before{content:attr(data-label)}
  .tlo tr{grid-template-columns:34px 1fr auto;column-gap:8px}
  .tlo tr>*:nth-child(2){grid-column:2/4}.tlo tr>*:nth-child(3){grid-column:2}.tlo tr>*:nth-child(4){display:none}
}
`;

class KeepwisePanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._d = null; // overview from the server
    this._saved = null; // settings as stored (page form)
    this._draft = null; // settings being edited (page form)
    this._ui = {
      view: "home", modal: null, help: null, helpHover: false, menu: false, disk: false, lock: false,
      drag: null, edit: null, editN: "1", editU: "30", clean: false, over: {}, sel: {}, lq: "", aq: "",
      pick: {}, open: {}, story: 0, done: "", error: "", restart: false, job: null,
      adv: localStorage.getItem("keepwise.adv") === "1", bar: { bk: false, to: "in", agent: null, sk: false, delOn: false, chosen: false, sig: null },
      oldOn: {}, pop: null, hot: null, plan: null, phase: null, failStep: null, failText: "", barDone: false, barFail: "",
    };
    this._backup = null;
    this._grab = null;
    this._poll = null;
    this._memo = {};
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (first) this._start();
    else if (this._root && this._dark() !== this._root.classList.contains("dark")) this._render();
  }

  set narrow(narrow) {
    this._narrow = narrow;
    this._render();
  }

  disconnectedCallback() {
    clearTimeout(this._poll);
    this._poll = null;
  }

  connectedCallback() {
    if (this._hass && this._d && !this._poll) this._schedule();
  }

  _dark() {
    return !!this._hass?.themes?.darkMode;
  }

  _start() {
    loadFonts();
    this.shadowRoot.innerHTML = `<style>${CSS}</style><div class="root"></div>`;
    this._root = this.shadowRoot.querySelector(".root");
    const sr = this.shadowRoot;
    sr.addEventListener("click", (e) => this._onClick(e));
    sr.addEventListener("input", (e) => this._onInput(e));
    sr.addEventListener("change", (e) => this._onInput(e));
    sr.addEventListener("keydown", (e) => this._onKey(e));
    sr.addEventListener("pointerdown", (e) => this._onDown(e));
    sr.addEventListener("pointermove", (e) => this._onMove(e));
    sr.addEventListener("pointerup", (e) => this._onUp(e));
    sr.addEventListener("pointercancel", () => this._onCancel());
    sr.addEventListener("mouseover", (e) => this._onHover(e, true));
    sr.addEventListener("mouseout", (e) => this._onHover(e, false));
    this._render();
    this._load();
    this._loadBackup();
  }

  // ----- Data from the server -----

  async _load() {
    const before = this._d;
    try {
      const d = await this._hass.callWS({ type: "keepwise/overview" });
      this._d = d;
      if (d.settings) {
        const saved = fromSettings(d.settings);
        const keep = this._draft && this._dirtyEdits();
        this._saved = saved;
        if (!keep) this._draft = structuredClone(saved);
      }
      this._memo = {};
      if (before?.running && !d.running) this._finished(before);
    } catch (err) {
      this._d = { loadError: err.message || String(err) };
    }
    this._render();
    this._schedule();
  }

  /** A job just ended: say how it went. */
  _finished(before) {
    const ui = this._ui;
    const wasJob = (before.steps || []).some((s) => JOB_STEPS.includes(s));
    if (!wasJob) {
      ui.done = this._d.error ? "" : t("done.scan");
      return;
    }
    const last = this._d.last_cleanup;
    ui.job = null;
    this._resetBar();
    this._loadBackup();
    if (!last) return;
    if (last.error) {
      const err = String(last.error);
      Object.assign(ui, { phase: "fail", failStep: last.step || null, failText: this._jobError(err) });
      ui.barFail = ui.failText;
      return;
    }
    Object.assign(ui, { phase: "done", barDone: true, barFail: "" });
    const freed = last.freed_bytes || 0;
    ui.done = freed < 5e5 ? t("done.saved") : last.shrunk ? t("done.freed", { size: size(freed) }) : t("done.reuse", { size: size(freed) });
  }

  _schedule() {
    clearTimeout(this._poll);
    this._poll = null;
    if (!this.isConnected) return;
    const d = this._d;
    if (d?.running) this._poll = setTimeout(() => this._pollProgress(), 1000);
    // No analysis yet and none running: Home Assistant is still starting. Ask again.
    else if (d && !d.loadError && !d.analysis && !d.error && d.recorder?.sqlite !== false) this._poll = setTimeout(() => this._load(), 5000);
  }

  async _pollProgress() {
    try {
      const p = await this._hass.callWS({ type: "keepwise/progress" });
      if (!p.running) {
        await this._load();
        return;
      }
      Object.assign(this._d, p);
      this._render();
    } catch (err) {
      /* try again with the next poll */
    }
    this._schedule();
  }

  async _scan(exact = false) {
    Object.assign(this._ui, { menu: false, modal: null, view: "home", done: "", error: "" });
    try {
      await this._hass.callWS({ type: "keepwise/analyze", exact });
    } catch (err) {
      this._ui.error = err.message || String(err);
    }
    await this._load();
  }

  async _loadBackup() {
    let r;
    try {
      r = await this._hass.callWS({ type: "keepwise/backups" });
    } catch (err) {
      r = { available: false, agents: [], local: [], local_agent: null, last_ts: null };
    }
    this._backup = r;
    const ids = new Set((r.local || []).map((b) => b.id));
    for (const k of Object.keys(this._ui.oldOn)) if (!ids.has(k)) delete this._ui.oldOn[k];
    this._ui.bar.sig = null;
    this._render();
  }

  // ----- Registry and sizes -----

  _reg() {
    const h = this._hass;
    if (this._memo.regFor !== h.entities) {
      const reg = { entities: h.entities || {}, devices: h.devices || {}, areas: h.areas || {} };
      reg.memberIndex = buildMemberIndex(reg);
      this._memo.reg = reg;
      this._memo.regFor = h.entities;
    }
    return this._memo.reg;
  }

  _parts(draft) {
    const key = JSON.stringify([draft.fd, draft.lt, draft.exc]);
    this._memo.parts ||= new Map();
    if (!this._memo.parts.has(key)) {
      if (this._memo.parts.size > 50) this._memo.parts.clear();
      this._memo.parts.set(key, previewParts(this._d.analysis, toSettings(draft), this._reg()));
    }
    return this._memo.parts.get(key);
  }

  _excName(e) {
    const h = this._hass;
    if (e.kind === "entity") return h.states?.[e.id]?.attributes?.friendly_name || h.entities?.[e.id]?.name || e.id;
    if (e.kind === "device") {
      const d = h.devices?.[e.id];
      return d?.name_by_user || d?.name || e.id;
    }
    if (e.kind === "area") return h.areas?.[e.id]?.name || e.id;
    return e.id;
  }

  _members(e) {
    return membersOf(e.kind, e.id, this._reg());
  }

  // ----- Working out what the page shows -----

  _dirtyEdits() {
    const s = this._saved;
    const d = this._draft;
    if (!s || !d) return false;
    return d.fd !== s.fd || d.lt !== s.lt || !sameExc(d.exc, s.exc) || d.night !== s.night || d.shrink !== s.shrink || d.backupFirst !== s.backupFirst ||
      d.loNone !== s.loNone || d.keepRecent !== s.keepRecent || d.keepDash !== s.keepDash || this._ui.clean;
  }

  _view() {
    const d = this._d;
    const ui = this._ui;
    const a = d.analysis;
    const dr = this._draft;
    const sv = this._saved;
    const v = { ui, d, a };
    const running = !!d.running;
    const job = running && (d.steps || []).some((s) => JOB_STEPS.includes(s));
    v.busy = job || !!ui.job;
    v.scan = running && !job;
    v.first = !a;
    v.ready = !!a && !!dr;
    v.live = v.ready && !v.scan; // settings can be changed (not while scanning)
    // Long-term values never go shorter than full detail.
    if (dr && dr.lt < dr.fd) dr.lt = dr.fd;
    v.fraction = d.fraction || 0;

    if (v.busy) {
      const steps = d.steps || [];
      const blocks = steps.filter((s) => JOB_STEPS.includes(s));
      const parts = ["settings", ...blocks, "after"];
      const w = ui.plan?.w || {};
      const share = (k) => w[k] ?? (k === "settings" ? 0.5 : STEP_WEIGHT[k]);
      const total = parts.reduce((n, k) => n + share(k), 0);
      // The settings are saved before the job starts.
      const i = d.step ? (blocks.includes(d.step) ? blocks.indexOf(d.step) + 1 : parts.length - 1) : 1;
      const done = parts.slice(0, i).reduce((n, k) => n + share(k), 0) + (d.step ? share(parts[i]) * Math.min(1, v.fraction) : 0);
      v.jobP = Math.min(0.9999, done / total);
      v.busyW = `${Math.max(1, v.jobP * 100).toFixed(2)}%`;
      const deleting = d.rows_left != null && (d.step === "delete" || d.step === "cleanup");
      const rows = deleting ? tn("busy.rows_left", d.rows_left) : "";
      // Data deleted so far, from the entries and the average size of one entry.
      const per = this._d.analysis?.bytes_per_state || 0;
      const gb = (n) => (n / 1e9).toFixed(3);
      const sizeT = deleting && d.rows_total && per ? t("busy.gb_done", { done: gb(Math.max(0, d.rows_total - d.rows_left) * per), total: gb(d.rows_total * per) }) : "";
      // Time left: only once there is something to go by, and smoothed so it does not jump around.
      const elapsed = d.running_since && d.now ? d.now - d.running_since : 0;
      if (v.jobP >= 0.05 && elapsed >= 120) {
        if (ui.etaAt !== d.now) {
          const raw = (elapsed * (1 - v.jobP)) / v.jobP;
          ui.eta = ui.eta == null ? raw : 0.85 * Math.max(0, ui.eta - (d.now - ui.etaAt)) + 0.15 * raw;
          ui.etaAt = d.now;
        }
        v.jobLeft = tn("scan.left", Math.max(1, Math.ceil(ui.eta / 60)));
      } else v.jobLeft = t("scan.estimating");
      v.progT = [`${(v.jobP * 100).toFixed(2)} %`, sizeT, rows, v.jobLeft].filter(Boolean).join(" · ");
      v.busyT = d.step === "backup" ? t("busy.backup") : t("busy.clean");
      v.busyShort = d.step === "backup" ? t("busy.backup") : t("busy.clean_short");
    }

    const fileNow = a?.file_bytes ?? d.db_file_bytes ?? 0;
    v.fileT = fileNow ? size(fileNow) : "";
    v.diskFree = d.disk?.free_bytes ?? 0;
    v.diskTotal = d.disk?.total_bytes ?? 0;

    if (!v.ready) return v;

    // Sizes today.
    const items = leftoverItems(a);
    const energyLeft = (a.unused || []).filter((u) => u.energy).reduce((n, u) => n + u.bytes, 0);
    const file = a.file_bytes;
    const empty = a.free_in_file_bytes || 0;
    const full = Math.max(0, a.raw_bytes - a.unused_raw_bytes);
    const lng = Math.max(0, a.long_term_bytes - a.unused_long_term_bytes) + energyLeft;
    const left = items.reduce((n, u) => n + u.bytes, 0);
    const data = full + lng + left;
    Object.assign(v, { items, file, empty, full, lng, left, data });
    // Long-term values grow about evenly: what is there, spread over the time it covers.
    const ltDays = a.oldest_statistic_ts ? (a.generated_at - a.oldest_statistic_ts) / DAY : 0;
    v.ltPerYear = ltDays >= 14 ? (lng / ltDays) * 365 : 0;

    // Sizes with the edited settings.
    const durs = dr.fd !== sv.fd || dr.lt !== sv.lt || !sameExc(dr.exc, sv.exc);
    const pD = this._parts(dr);
    const pS = this._parts(sv);
    // Still in the database although the saved durations say it goes (an interrupted cleanup).
    const due = d.due || {};
    const dueRaw = Math.min(full, (due.raw_rows || 0) * (a.bytes_per_state || 0));
    const dueLt = Math.min(lng, (due.long_term_rows || 0) * (a.bytes_per_stat || 0));
    const pending = dueRaw + dueLt >= Math.max(1e8, 0.02 * (full + lng)) ? dueRaw + dueLt : 0;
    const fullNow = pending ? full - dueRaw : full;
    const lngNow = pending ? lng - dueLt : lng;
    const target = !durs ? fullNow : dr.fd === INF ? INF : Math.max(0, fullNow + pD.raw - pS.raw);
    const targetLt = !durs ? lngNow : Math.max(0, lngNow + pD.longTerm - pS.longTerm);
    const perMonth = pD.growthPerDay * 30;
    const less = target !== INF && target < full - 5e5;
    const freedFull = less ? full - target : 0;
    const freedLt = Math.max(0, lng - targetLt);

    // Leftover data.
    const now = Date.now() / 1000;
    const rules = { pick_none: dr.loNone, keep_recent: dr.keepRecent, keep_dashboard: dr.keepDash, kept: dr.kept };
    const base = (u) => leftoverPicked(u, rules, now);
    const isOn = (u) => (u.entity_id in ui.over ? ui.over[u.entity_id] : base(u));
    const del = items.filter(isOn);
    const delB = del.reduce((n, u) => n + u.bytes, 0);
    const wipe = ui.clean && del.length > 0;
    const cut = wipe ? delB : 0;
    const leftA = Math.max(0, left - cut);
    Object.assign(v, { base, isOn, del, delB, wipe, cut, leftA, now, target, targetLt, perMonth, less, freedFull, freedLt, pending });
    v.recentN = items.filter((u) => isRecent(u, now)).length;
    v.dashN = items.filter((u) => u.dashboard).length;

    const total = target === INF ? INF : target + targetLt + leftA;
    const changed = durs || wipe || !!pending;
    const need = total === INF ? data : Math.min(total, data);
    const fits = need <= v.diskFree;
    // The ring says "file stays" unless a shrink is chosen in the bar.
    const shr = !!ui.bar.sk;
    const custom = dr.fd !== HA_RAW_DAYS || dr.lt !== INF || dr.exc.length > 0;
    const nightOn = dr.night || custom;
    const emptyBig = empty >= 1e9 || (file > 0 && empty >= 0.2 * file);
    const shrinkOnly = !changed && emptyBig && shr;
    const settingsDirty = durs || nightOn !== sv.night || dr.shrink !== sv.shrink || dr.backupFirst !== sv.backupFirst || dr.loNone !== sv.loNone || dr.keepRecent !== sv.keepRecent || dr.keepDash !== sv.keepDash;
    const dirty = settingsDirty || ui.clean || !!pending;
    const preview = changed && size(total) !== size(data);
    const shorter =
      !!pending || less || dr.lt < sv.lt ||
      dr.exc.some((e) => {
        const o = sv.exc.find((x) => keyOf(x) === keyOf(e));
        return val(e.fd, dr.fd) < val(o ? o.fd : "g", sv.fd) || val(e.lt, dr.lt) < val(o ? o.lt : "g", sv.lt);
      }) ||
      sv.exc.some((o) => !dr.exc.find((x) => keyOf(x) === keyOf(o)) && (val(o.fd, sv.fd) > dr.fd || val(o.lt, sv.lt) > dr.lt));
    const needAsk = wipe || shorter;
    const freeAll = freedFull + freedLt + cut;
    Object.assign(v, { durs, total, changed, need, fits, shr, custom, nightOn, emptyBig, shrinkOnly, dirty, preview, shorter, needAsk, freeAll });

    // Ring.
    const parts = (f, l, lo, e) => [[f, "var(--fd)"], [l, "var(--lt)"], [lo, "var(--lo)"], [e, "var(--ringE)"]];
    const fin = total === INF ? file * 3 : total;
    const grow = fin > file;
    const show = preview && !v.scan;
    v.outer = this._ringOuter(v, () => (preview && grow ? ring(parts(Math.max(0, fin - targetLt - leftA), targetLt, leftA, 0), 116, 1) : ring(parts(full, lng, left, empty), 116, 1)));
    v.inner = show
      ? ring(grow ? parts(full, lng, left, 0) : parts(target, targetLt, leftA, 0), 90, Math.min(1, grow ? file / fin : fin / file))
      : ring([], 90, 1);
    v.outerOp = show ? 0.3 : 1;
    // Growing: a full circle is today's size; what comes on top runs on as extra laps, drawn one after another.
    const C1 = 2 * Math.PI * 116;
    v.laps = [];
    v.times = 0;
    const growing = show && grow && total !== INF;
    const extra = growing ? fin / file - 1 : 0;
    for (let k = 0; k < MAX_LAPS; k++) {
      const f = Math.max(0, Math.min(1, extra - k));
      v.laps.push({ c: "var(--fd)", w: 14, d: `${(C1 * f).toFixed(1)} ${C1.toFixed(1)}`, o: 0, op: f > 0 ? Math.min(1, 0.5 + 0.12 * k) : 0, lap: k, tip: f > 0 && (f < 1 || k === MAX_LAPS - 1 || extra - k - 1 <= 0) });
    }
    if (growing) {
      v.outer = ring(parts(full, lng, left, empty), 116, 1);
      v.inner = ring([], 90, 1);
      v.outerOp = 0.35;
      v.times = fin / file;
    }
    const months = Math.max(1, Math.round((dr.fd === INF ? 0 : dr.fd - sv.fd) / 30));
    let sub = empty >= 5e7 ? t("ring.empty", { size: size(empty) }) : t("ring.today");
    if (preview) {
      sub = total === INF ? t("ring.per_month", { size: size(perMonth) }) : grow ? tn("ring.in_months", months) : shr ? t("ring.instead", { size: size(file) }) : t("ring.file_stays", { size: size(file) });
    }
    v.big = preview ? (total === INF ? t("ring.no_limit") : size(total)) : size(file);
    v.sub = sub;
    v.tooBig = !v.scan && changed && total !== INF && total > file + v.diskFree;
    return v;
  }

  _ringOuter(v, normal) {
    if (!v.scan && !v.first) return normal();
    const C0 = 2 * Math.PI * 116;
    const arc = C0 * Math.min(1, v.fraction);
    const none = { c: "none", w: 0, d: "0 999", o: 0 };
    return [{ c: "var(--ringE)", w: 14, d: `${C0.toFixed(1)} 0`, o: 0 }, { c: "var(--dark)", w: arc > 0 ? 14 : 0, d: `${arc.toFixed(1)} ${(C0 - arc).toFixed(1)}`, o: 0 }, none, none];
  }

  _slider(v, key) {
    const ui = this._ui;
    const dr = this._draft;
    const value = dr[key];
    const was = this._saved[key];
    const list = key === "fd" ? FULL_STOPS : LONG_TERM_STOPS;
    const def = key === "fd" ? HA_RAW_DAYS : INF;
    const color = key === "fd" ? "var(--fd)" : "var(--lt)";
    // Long-term values never go shorter than full detail.
    const stops = stopsWith(list, was);
    const near = nearestStop(stops, posOf(value));
    const s = {
      key, value, was, stops, val: dur(value), pos: posOf(value), wasPos: posOf(was),
      drag: ui.drag === key, edit: ui.edit === key, idx: stops.indexOf(near), max: stops.length - 1,
    };
    s.tags = [...(value === was ? [t("tag.current")] : []), ...(value === def ? [t("tag.default")] : [])];
    s.tbg = color;
    s.tco = "#FFFFFF";
    if (v.scan || !v.ready) {
      s.size = "\u00a0";
      s.old = "";
      s.oldCls = "old";
      s.note = t("note.after_scan");
    } else if (key === "fd") {
      s.size = v.target === INF ? size(v.full) : size(v.target);
      Object.assign(s, v.target === INF ? { old: t("size.per_month", { size: size(v.perMonth) }), oldCls: "plus" } : this._delta(v.full, v.target));
      s.note = v.target === INF ? t("note.per_month", { size: size(v.perMonth) }) : t("note.about", { size: size(v.target) });
    } else {
      s.size = size(v.targetLt);
      Object.assign(s, value === INF && v.ltPerYear ? { old: t("size.per_month", { size: size(v.ltPerYear / 12) }), oldCls: "plus" } : this._delta(v.lng, v.targetLt));
      s.note = value !== INF ? t("note.about", { size: size(v.targetLt) }) : v.ltPerYear ? t("note.lt_forever", { size: size(v.targetLt), grow: size(v.ltPerYear) }) : t("note.lt_forever_plain", { size: size(v.targetLt) });
    }
    return s;
  }

  // ----- Rendering -----

  _render() {
    if (!this._root) return;
    this._root.classList.toggle("dark", this._dark());
    const tpl = document.createElement("template");
    tpl.innerHTML = this._html();
    // The live log follows its newest line, unless it was scrolled up to read.
    const log = this._root.querySelector(".evlog");
    const follow = !log || log.scrollHeight - log.scrollTop - log.clientHeight < 24;
    morphChildren(this._root, tpl.content);
    const now = this._root.querySelector(".evlog");
    if (now && follow) now.scrollTop = now.scrollHeight;
  }

  _html() {
    const d = this._d;
    if (!d) return `<div class="main">${this._header(null)}<div class="card muted">${esc(t("loading"))}</div></div>`;
    if (d.loadError) return `<div class="main">${this._header(null)}<div class="card errcard"><span>${esc(t("error.load", { error: d.loadError }))}</span></div></div>`;
    const v = this._view();
    if (d.recorder?.sqlite === false) return `<div class="main">${this._header(v)}<div class="card errcard"><span>${esc(t("error.not_sqlite"))}</span></div></div>`;
    const ui = this._ui;
    let body = "";
    if (v.first && !v.scan && d.error) {
      body = `<div class="card errcard" data-key="err"><span>${esc(t("error.failed", { error: d.error }))}</span><button class="btn pri lg" data-a="scan">${esc(t("menu.scan"))}</button></div>`;
    } else if (ui.view === "list" && v.ready) {
      body = this._listView(v);
    } else {
      body = this._homeView(v);
    }
    return `<div class="main" data-key="main">${this._header(v)}${body}</div>${this._modal(v)}`;
  }

  _header(v) {
    const ui = this._ui;
    const ready = v?.ready && !v.scan;
    const storyBtn = ready
      ? `<button class="pill ic d" data-a="story">${STORY_ICON}<span>${esc(t("header.story", { size: v.fileT }))}</span></button>`
      : "";
    const menu = ui.menu
      ? `<div class="pop menu" data-keep>
          ${v?.live && !v.busy ? `${this._nightItem(v)}<hr>` : ""}
          ${v?.live && !v.busy ? `${this._dirtyEdits() ? `<button data-a="discard">${esc(t("save.discard"))}</button>` : ""}<button data-a="askReset">${esc(t("menu.reset"))}</button><hr>` : ""}
          ${v && !v.scan && !v.busy && this._d?.recorder?.sqlite !== false ? `<button data-a="scan">${esc(t("menu.scan"))}</button>` : ""}
          ${v?.ready ? `<button data-a="details">${esc(t("menu.details"))}</button>` : ""}
          ${this._d?.last_cleanup?.log ? `<button data-a="logOpen">${esc(t("menu.log"))}</button>` : ""}
          ${v?.live && !v.busy ? `<button data-a="advToggle">${esc(ui.adv ? t("menu.simple") : t("menu.advanced"))}</button>` : ""}
          ${v?.ready ? "<hr>" : ""}
          <a href="${REPO}#readme" target="_blank" rel="noopener"><span>${esc(t("menu.docs"))}</span>${EXT}<span class="sr">${esc(t("menu.new_tab"))}</span></a>
          <a href="${REPO}/issues/new/choose" target="_blank" rel="noopener"><span>${esc(t("menu.issue"))}</span>${EXT}<span class="sr">${esc(t("menu.new_tab"))}</span></a>
          <span class="ver">${esc(t("menu.version", { version: this._d?.version || "" }))}</span>
        </div>`
      : "";
    return `<header data-key="header">
      ${this._narrow ? `<button class="hamb" data-a="hamb" aria-label="${esc(t("menu.ha"))}">${MENU_ICON}</button>` : ""}
      ${LOGO}<div class="titles"><h1>${esc(t("app.name"))}</h1><span class="tagline">${esc(t("app.tagline"))}</span></div>${storyBtn}
      <span class="rel"><button class="round" data-a="menu" aria-label="${esc(t("menu.more"))}" aria-expanded="${ui.menu}">${DOTS}</button>${menu}</span>
    </header>`;
  }

  _nightItem(v) {
    const ui = this._ui;
    const dr = this._draft;
    const why = dr.fd !== HA_RAW_DAYS
      ? dr.fd === INF ? t("lock.why_full_forever") : t("lock.why_full", { duration: dur(dr.fd) })
      : dr.exc.length ? tn("lock.why_exc", dr.exc.length) : t("lock.why_long", { duration: dur(dr.lt) });
    const sub = v.custom ? t("night.required") : v.nightOn ? t("night.next", { time: this._d.nightly_at || "04:30" }) : t("night.ha");
    const item = `<button class="nitem" data-a="night" role="switch" aria-checked="${v.nightOn}"><span class="two"><span>${esc(t("night.title"))}</span><span class="small muted">${esc(sub)}</span></span><span class="sw${v.nightOn ? " on" : ""}${v.custom ? " lock" : ""}" aria-hidden="true"><span>${v.custom ? LOCK : ""}</span></span></button>`;
    const pop = ui.lock && v.custom
      ? `<div class="lockin"><span class="small">${esc(t("lock.text", { why }))}</span><button class="btn" data-a="toDefaults">${esc(t("lock.defaults"))}</button></div>`
      : "";
    return item + pop;
  }

  _help(key, label, up = false) {
    const on = this._ui.help === key;
    return `<span class="hw"><button class="q" data-a="help" data-help="${key}" aria-label="${esc(t("help.label", { name: label }))}">?</button>${
      on ? `<span role="tooltip" class="tip${up ? " up" : ""}">${rich(t(`help.${key}`))}</span>` : ""
    }</span>`;
  }

  _switch(on, attrs, disabled = false, extra = "", inner = "") {
    return `<button role="switch" class="sw${on ? " on" : ""}${extra}" aria-checked="${on}" ${disabled ? "disabled" : ""} ${attrs}><span>${inner}</span></button>`;
  }

  _homeView(v) {
    const ui = this._ui;
    const d = this._d;
    const out = [];
    out.push(this._notices(v));
    out.push(this._hero(v));
    if (v.scan || v.first) out.push(this._storyCard(v));
    if (v.live) {
      out.push(`<div class="boxes" data-key="boxes">${this._exceptions(v)}${this._leftoverCard(v)}</div>`);
      out.push(this._bar(v));
    } else if (!v.ready && !d.running) {
      out.push(`<div class="card muted" data-key="wait">${esc(t("scan.starting"))}</div>`);
    }
    return out.join("");
  }

  _hero(v) {
    const ui = this._ui;
    const d = this._d;
    const scanning = v.scan || v.first;
    let big = v.big;
    let sub = v.sub;
    let label = t("ring.label", { size: v.fileT });
    let scanInfo = "";
    if (scanning) {
      const pct = Math.min(100, v.fraction * 100);
      big = d.running ? `${pct.toFixed(2)}%` : "…";
      sub = v.fileT ? t("ring.reading", { size: v.fileT }) : t("ring.reading_plain");
      label = t("ring.label_scan", { percent: pct.toFixed(0) });
      const elapsed = d.running_since && d.now ? d.now - d.running_since : 0;
      let left = t("scan.estimating");
      if (!d.running) left = t("scan.starting");
      else if (v.fraction >= 0.02 && elapsed >= 20) left = tn("scan.left", Math.max(1, Math.ceil((elapsed * (1 - v.fraction)) / v.fraction / 60)));
      scanInfo = `<div class="scaninfo" role="status"><b>${esc(left)}</b><span>${rich(t("scan.close"))}</span></div>`;
    }
    // Laps animate one after another: forwards when growing, backwards when shrinking back.
    const lapF = (x, k) => Math.max(0, Math.min(1, (x ? x - 1 : 0) - k));
    const now = v.times || 0;
    const before = this._lastTimes || 0;
    this._lastTimes = now;
    const moving = [];
    for (let k = 0; k < MAX_LAPS; k++) if (lapF(now, k) !== lapF(before, k)) moving.push(k);
    if (now < before) moving.reverse();
    const lapDelay = (k) => Math.max(0, moving.indexOf(k)) * LAP_MS;
    const circles = (list, r) =>
      list.map((c) => `<circle class="seg${c.lap != null ? " lapc" : ""}${c.tip ? " tip0" : ""}" cx="130" cy="130" r="${r}" fill="none" stroke-width="${c.w}" stroke-linecap="${c.lap != null ? "butt" : "round"}" stroke-dasharray="${c.d}" stroke-dashoffset="${c.o}" transform="rotate(-90 130 130)" style="stroke:${c.c}${c.op != null ? `;opacity:${c.op}` : ""}${c.lap != null ? `;transition-delay:${lapDelay(c.lap)}ms` : ""}"></circle>`).join("");
    const lapTag = v.times ? `<g class="laptag" data-key="lt-${v.times.toFixed(1)}"><rect x="88" y="0" width="84" height="24" rx="12"></rect><text x="130" y="16.5" text-anchor="middle">${esc(t("ring.times_short", { x: v.times.toFixed(1) }))}</text></g>` : "";
    const outer = v.outer || this._ringOuter(v, () => []);
    const inner = v.inner || ring([], 90, 1);
    // While scanning, a faint highlight circles the ring so it never looks stuck.
    const spin = scanning && d.running ? `<div class="spin" aria-hidden="true"></div>` : "";
    const ringHtml = `<div class="ringtitle"><span>${esc(v.scan ? t("ring.reading") : t("ring.title"))}</span>${this._help("db", t("ring.title"))}</div><div class="ring" role="img" aria-label="${esc(label)}"><svg viewBox="0 0 260 260"><g opacity="${v.outerOp ?? 1}">${circles(outer, 116)}</g><g>${circles(inner, 90)}</g><g>${circles(v.laps || [], 116)}</g>${lapTag}</svg>${spin}
      <div class="ringmid"><span class="big">${esc(big)}</span><span class="sub">${esc(sub)}</span></div></div>`;
    const storyBtn = v.ready && !v.scan ? `<button class="pill m" data-a="story"><span>${esc(t("header.story", { size: v.fileT }))}</span></button>` : "";
    const ringCol = `<div class="ringcol">${ringHtml}${scanInfo}${storyBtn}${v.tooBig ? `<span class="warnchip">${esc(t("toofull"))}</span>` : ""}</div>`;

    const rows = [this._sliderRow(v, "fd"), this._sliderRow(v, "lt"), this._leftoverRow(v)].join("");
    const axis = [
      [0, "axis.today", ""], [0.128, "axis.day", "ax"], [0.266, "axis.week", "ax"], [0.404, "axis.month", ""],
      [0.541, "axis.3months", "ax"], [0.697, "axis.year", "ax"], [0.844, "axis.3years", "ax"], [1, "axis.forever", ""],
    ].map(([p, k, c]) => `<span class="${c}" style="left:${at(p, 0)}">${esc(t(k))}</span>`).join("");
    const col = `<div class="herocol${scanning ? " heroscan" : ""}">
      <div class="ttl"><h2>${esc(t("keep.title"))}</h2>${this._help("keep", t("keep.title"))}</div>
      ${rows}
      <div class="axis"><div>${axis}</div><span class="pad d"></span></div>
    </div>`;
    void ui;
    return `<section class="card hero" data-key="hero">${ringCol}${col}</section>`;
  }

  /** Smaller: old size struck through. Larger: what comes on top, as "+X". */
  _delta(now, then) {
    if (then === INF) return { old: "", oldCls: "old" };
    if (size(then) === size(now)) return { old: "", oldCls: "old" };
    return then < now ? { old: size(now), oldCls: "old" } : { old: `+${size(then - now)}`, oldCls: "plus" };
  }

  _sliderRow(v, key) {
    const s = this._slider(v, key);
    const label = key === "fd" ? t("bar.full") : t("bar.long");
    const ready = v.live;
    let inside = "";
    if (ready) {
      inside = `<div class="was" style="width:${at(s.wasPos, 60)};background:var(--${key})"></div><div class="fill fill-${key}" style="width:${at(s.pos, 60)}"></div>
        <button class="handle${s.drag ? " drag" : ""}" data-key="h-${key}" role="slider" data-slider="${key}" aria-label="${esc(label)}" aria-valuemin="0" aria-valuemax="${s.max}" aria-valuenow="${s.idx}" aria-valuetext="${esc(s.val)}" style="left:${at(s.pos, -56)};transform:scale(${s.drag ? 1.06 : 1})"><span class="ar">‹</span>&nbsp; ${esc(s.val)} &nbsp;<span class="ar">›</span></button>`;
      if (s.drag) {
        inside += `<div class="bubble" role="tooltip" style="left:${at(s.pos, 0)}"><div>${s.tags.length ? `<span class="hd" style="background:${s.tbg};color:${s.tco}">${s.tags.map((g) => `<span class="tg">${esc(g)}</span>`).join("")}</span>` : ""}<span class="bd"><span class="bv">${esc(s.val)}</span><span class="bn">${esc(s.note)}</span></span></div><svg aria-hidden="true" width="36" height="15" viewBox="0 0 28 12"><path d="M0 0h28c-5 0-7 3-9 6l-2.5 4c-1.3 2-3.7 2-5 0L9 6C7 3 5 0 0 0z" style="fill:#FFFFFF"></path></svg></div>`;
      }
      if (s.edit) {
        const ui = this._ui;
        inside += `<div class="pop edit" data-keep style="left:${at(s.pos, 0)}">
          <input class="in" type="number" min="1" style="width:72px" aria-label="${esc(t("edit.number"))}" data-in="editN" value="${esc(ui.editN)}">
          <select class="sel tall" aria-label="${esc(t("edit.unit"))}" data-in="editU" data-value="${esc(ui.editU)}">${UNITS.map(([u, k]) => `<option value="${u}" ${u === ui.editU ? "selected" : ""}>${esc(t(k))}</option>`).join("")}</select>
          <button class="btn pri" data-a="editSet">${esc(t("edit.set"))}</button><button class="btn" data-a="editForever">${esc(t("edit.forever"))}</button>
        </div>`;
      }
    }
    return `<div class="row" data-key="row-${key}"><div class="rowmain"><div class="lab"><span class="dot" style="background:var(--${key})"></span><span>${esc(label)}</span></div>
      <div class="track" data-track="${key}">${inside}</div></div>
      <div class="size"><span class="${s.oldCls}">${esc(s.old)}</span><span class="new${!ready ? " sk" : ""}">${esc(s.size)}</span></div></div>`;
  }

  _leftoverRow(v) {
    const ui = this._ui;
    let inside = "";
    let old = "";
    let now = "\u00a0";
    if (v.live) {
      const w = v.scan ? 100 : v.left > 0 ? (v.leftA / v.left) * 100 : 0;
      inside = `<div class="lobox"><div class="bg"></div><div class="lf" style="width:${w.toFixed(1)}%"></div></div>
        <button class="loswitch" role="switch" aria-checked="${ui.clean}" aria-label="${esc(t("left.switch_label"))}" data-a="clean"><span class="mini${ui.clean ? " on" : ""}"><span></span></span>${esc(t("left.switch"))}</button>`;
      if (!v.scan) {
        old = v.cut > 0 ? size(v.left) : "";
        now = size(v.leftA);
      }
    }
    return `<div class="row" data-key="row-lo"><div class="rowmain"><div class="lab"><span class="dot" style="background:var(--lo)"></span><span>${esc(t("bar.left"))}</span></div>
      <div class="track">${inside}</div></div>
      <div class="size"><span class="old">${esc(old)}</span><span class="new${!v.live ? " sk" : ""}">${esc(now)}</span></div></div>`;
  }

  _storyCard(v) {
    const i = this._ui.story;
    const st = this._storyText(v, i);
    return `<section class="card story" aria-label="${esc(t("scan.wait_label"))}" data-key="storycard">
      <div class="pic">${this._storySvg(i)}</div>
      <div class="storytext"><div class="storyhead"><span class="eyebrow">${esc(t("story.eyebrow"))}</span><h2>${esc(t("story.heading"))}</h2></div><h3>${esc(st.t)}</h3><p>${esc(st.b)}</p>
        <div class="nav"><button class="round" data-a="cardBack" aria-label="${esc(t("story.prev_label"))}">‹</button><button class="round" data-a="cardNext" aria-label="${esc(t("story.next_label"))}">›</button><span class="small muted" style="padding-left:8px">${esc(t("story.n", { n: i + 1 }))}</span></div>
      </div></section>`;
  }

  _storyText(v, i) {
    const n = i + 1;
    const known = v.ready && !v.scan;
    const vars = known ? { full: size(v.full), file: size(v.file), long: size(v.lng), left: size(v.left) } : {};
    const body = known || !TRANSLATIONS.en[`story.${n}.w`] ? t(`story.${n}.b`, vars) : t(`story.${n}.w`);
    return { t: t(`story.${n}.t`), b: body };
  }

  _storySvg(i) {
    return `<svg viewBox="0 0 420 160" aria-hidden="true">${STORY_LINES[i]
      .map((l) => `<path d="${l.d}" fill="none" stroke-width="${l.w}" stroke-linecap="round" stroke-linejoin="round" opacity="${l.o}" stroke-dasharray="${l.dash}" style="stroke:${l.c}"></path>`)
      .join("")}</svg>`;
  }

  _notices(v) {
    const d = this._d;
    const ui = this._ui;
    const out = [];
    if (d.config?.state === "manual" && d.required_keep_days) {
      out.push(`<div class="notice" data-key="n-manual"><span>${esc(t("config.manual", { reason: d.config.reason || "", days: d.required_keep_days, current: d.recorder?.keep_days ?? "–" }))}</span></div>`);
    } else if ((ui.restart || d.restart_needed) && d.required_keep_days && !v.busy) {
      out.push(`<div class="notice" data-key="n-restart"><span>${esc(t("restart.text"))}</span><button class="btn pri" data-a="restart">${esc(t("restart.now"))}</button></div>`);
    } else if (d.settings_active_at && !d.restart_needed) {
      let seen = 0;
      try {
        seen = Number(localStorage.getItem("keepwise-active-seen") || 0);
      } catch (_e) {
        /* private mode */
      }
      if (seen < d.settings_active_at) out.push(`<div class="notice good" data-key="n-active"><span>${esc(t("restart.active"))}</span><button class="btn" data-a="activeOk">${esc(t("notice.ok"))}</button></div>`);
    }
    if (v.pending && !v.busy && !v.scan) out.push(`<div class="notice" data-key="n-due"><span>${esc(t("due.text", { size: size(v.pending) }))}</span></div>`);
    if (v.scan) out.push(`<div class="notice info" data-key="n-scan"><span>${esc(t("scan.banner"))}</span></div>`);
    if (ui.error) out.push(`<div class="notice" data-key="n-err"><span>${esc(ui.error)}</span><button class="btn" data-a="dismiss">${esc(t("notice.ok"))}</button></div>`);
    else if (d.error && !d.running) out.push(`<div class="notice" data-key="n-derr"><span>${esc(t("error.failed", { error: d.error }))}</span></div>`);
    const night = d.last_nightly;
    if (night && !v.scan) {
      const when = new Date(night.finished_at * 1000).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
      const res = night.error ? t("night.status_bad", { error: this._jobError(String(night.error)) }) : t("night.status_ok");
      out.push(`<div class="nstat${night.error ? " bad" : ""}" data-key="n-night"><span class="nsic">${icon(night.error ? "warn" : "gear")}</span><span>${esc(t("night.status", { when }))} · ${esc(res)}</span><button class="lnk" data-a="nightLog">${esc(t("bar.log"))}</button></div>`);
    }
    return out.join("");
  }

  _exceptions(v) {
    const ui = this._ui;
    const dr = this._draft;
    const sel = dr.exc.filter((e) => ui.sel[keyOf(e)]);
    const opts = (cur, withEmpty, label) => {
      const list = withEmpty ? ["", ...EXC_OPTIONS] : [...EXC_OPTIONS];
      if (cur && !list.includes(cur)) list.splice(list.length - 1, 0, cur);
      return list.map((x) => `<option value="${x}" ${x === cur ? "selected" : ""}>${esc(x === "" ? label : x === "g" ? t("exc.global") : dur(val(x, 0)))}</option>`).join("");
    };
    let bulk = "";
    if (sel.length) {
      bulk = `<div class="bulk"><button class="clr" data-a="clearSel" aria-label="${esc(t("exc.clear"))}" title="${esc(t("exc.clear"))}">✕</button><b style="flex:1">${esc(t("exc.selected", { count: sel.length }))}</b>
        <select class="sel" data-in="bulkFd" data-value="" aria-label="${esc(t("exc.bulk_full_label"))}">${opts("", true, t("exc.bulk_full"))}</select>
        <select class="sel" data-in="bulkLt" data-value="" aria-label="${esc(t("exc.bulk_long_label"))}">${opts("", true, t("exc.bulk_long"))}</select>
        <button class="btn pri" data-a="removeSel">${esc(t("exc.remove"))}</button></div>`;
    }
    let table = `<p class="muted" style="margin:8px 0;line-height:1.5">${t("exc.empty", { full: `<span class="c-fd">${esc(t("exc.empty_full"))}</span>`, long: `<span class="c-lt">${esc(t("exc.empty_long"))}</span>` })}</p>`;
    if (dr.exc.length) {
      const rows = dr.exc.map((e) => {
        const k = keyOf(e);
        const name = this._excName(e);
        const fdv = val(e.fd, dr.fd);
        const df = e.fd !== "g" && fdv !== dr.fd;
        const dl = e.lt !== "g" && val(e.lt, dr.lt) !== dr.lt;
        const arrow = df ? (fdv > dr.fd ? "↑" : "↓") : "";
        const ltv = val(e.lt, dr.lt);
        const ltArrow = dl ? (ltv > dr.lt ? "↑" : "↓") : "";
        const members = this._members(e);
        const kind = e.kind === "device" ? t("kind.device_n", { count: members.length }) : t(`kind.${e.kind}`);
        let sz = "…";
        if (!v.scan) {
          const now = members.reduce((n, id) => n + bytesNow(this._d.analysis, id), 0);
          const pD = previewParts(this._d.analysis, toSettings(dr), this._reg(), members);
          const pS = previewParts(this._d.analysis, toSettings(this._saved), this._reg(), members);
          const after = fdv === INF && e.fd !== "g" ? INF : Math.max(0, now + pD.raw + pD.longTerm - pS.raw - pS.longTerm);
          const a = this._d.analysis;
          const ltDays = a.oldest_statistic_ts ? Math.max(1, (a.generated_at - a.oldest_statistic_ts) / DAY) : 0;
          const ltNow = members.reduce((n, id) => n + (a.entities?.[id]?.[1] || 0) * a.bytes_per_stat, 0);
          const perMonth = pD.growthPerDay * 30 + (ltv === INF && ltDays ? (ltNow / ltDays) * 30 : 0);
          sz = after === INF ? `${size(now)} ↗ ${t("size.grows_month", { size: size(perMonth) })}` : size(after) === size(now) ? size(now) : `${size(now)} ${after > now ? "↗" : "↘"} ${size(after)}`;
        }
        return `<tr data-key="x-${esc(k)}"><td><input class="cb" type="checkbox" aria-label="${esc(t("exc.select", { name }))}" data-in="excSel" data-id="${esc(k)}" ${ui.sel[k] ? "checked" : ""}></td>
          <th scope="row">${esc(name)}</th><td><span class="chip">${esc(kind)}</span></td>
          <td data-label="${esc(t("exc.col_full"))}"><span class="vchip${df ? "" : " g"}" style="background:${df ? "var(--fdBg)" : "transparent"};color:${df ? "var(--fdCo)" : "var(--tx2)"}">${arrow}<select class="sel" data-in="excFd" data-id="${esc(k)}" data-value="${esc(e.fd)}" aria-label="${esc(t("exc.full_for", { name }))}">${opts(e.fd, false)}</select></span></td>
          <td data-label="${esc(t("exc.col_long"))}"><span class="vchip lt${dl ? "" : " g"}" style="background:${dl ? "var(--ltBg)" : "transparent"};color:${dl ? "var(--ltCo)" : "var(--tx2)"}">${ltArrow}<select class="sel ltsel" data-in="excLt" data-id="${esc(k)}" data-value="${esc(e.lt)}" aria-label="${esc(t("exc.long_for", { name }))}">${opts(e.lt, false)}</select></span></td>
          <td style="white-space:nowrap">${esc(sz)}</td></tr>`;
      });
      table = `<div style="overflow-x:auto"><table class="t tex"><thead><tr>
        <th scope="col" style="width:5%"><input class="cb" type="checkbox" aria-label="${esc(t("exc.select_all"))}" data-in="excAll" ${sel.length === dr.exc.length ? "checked" : ""}></th>
        <th scope="col" style="width:31%">${esc(t("exc.col_name"))}</th><th scope="col" style="width:13%">${esc(t("exc.col_type"))}</th>
        <th scope="col" style="width:17%">${esc(t("exc.col_full"))}</th><th scope="col" style="width:15%">${esc(t("exc.col_long"))}</th><th scope="col" style="width:19%">${esc(t("exc.col_size"))}</th>
        </tr></thead><tbody>${rows.join("")}</tbody></table></div>`;
    }
    return `<section class="card exc" data-key="exc"><div class="ttl"><h2>${esc(t("exc.title"))}</h2>${this._help("exc", t("exc.title"))}</div>
      ${bulk}${table}<button class="link foot" data-a="openAdd">${esc(t("exc.new"))}</button></section>`;
  }

  _leftoverCard(v) {
    const ui = this._ui;
    const dr = this._draft;
    const leftN = v.items.length;
    const delN = v.del.length;
    const head = `<div class="ttl"><span class="dot" style="background:var(--lo)"></span><h2>${esc(t("left.title"))}</h2>${this._help("left", t("left.title"))}</div>`;
    if (!ui.clean || !leftN) {
      // Small until "Clean up" is switched on at the bar above.
      const note = !leftN ? t("left.note_clean") : t("left.note_off");
      return `<section class="card left" data-key="left">${head}<span class="muted" style="line-height:1.45">${esc(note)}</span></section>`;
    }
    const all = !dr.loNone && !dr.keepRecent && !dr.keepDash;
    const row = (on, a, label, text, n) =>
      `<div class="swrow">${this._switch(on, `data-a="${a}" aria-label="${esc(label)}"`)}<span>${esc(text)}</span><span class="muted">${esc(n)}</span></div>`;
    return `<section class="card left on" data-key="left">${head}
      <div class="rules">
        ${row(all, "leftAll", t("left.all_label"), t("left.all"), num(leftN))}
        ${row(dr.keepRecent, "keepRecent", t("left.recent_label"), t("left.keep_recent"), num(v.recentN))}
        ${row(dr.keepDash, "keepDash", t("left.dash_label"), t("left.keep_dash"), num(v.dashN))}
      </div>
      <div class="ltotal"><span>${esc(t("left.total"))}</span><span>${esc(num(delN))}</span></div>
      <button class="link foot" data-a="openList">${esc(t("left.view_pick_n", { count: num(leftN) }))} ›</button>
    </section>`;
  }

  // ----- The bar at the bottom: how the new settings are applied -----

  /** Sizes and ways for the bar. All sizes in bytes. */
  _barModel(v) {
    const ui = this._ui;
    const B = this._backup || { available: false, agents: [], local: [], local_agent: null };
    const st = ui.bar;
    const SPACE = v.diskTotal || 0;
    const file = v.file;
    const data = v.data;
    const changed = v.dirty;
    const tot = !v.changed ? data : v.total === INF ? data + v.perMonth * 12 : v.total;
    const c = Math.min(tot, data);
    const gap = Math.max(0, file - c);
    const shr = gap >= Math.max(1e8, 0.02 * file);
    const bkG = file * 0.5;
    const old = (B.local || []).map((b) => ({ ...b, on: !!ui.oldOn[b.id] }));
    const oldSum = old.reduce((n, b) => n + (b.bytes || 0), 0);
    const rest = Math.max(0, SPACE - v.diskFree - file - oldSum);
    const disks = (B.agents || []).filter((a) => a.kind === "disk");
    const canBk = !!B.available && !!B.local_agent;
    // Room needed: during the work (the file stays until it is shrunk, a shrink needs up to
    // twice what is left for a moment) and afterwards (with growth when more is kept).
    const fit = (o) => {
      const bkIn = o.bk && o.to === "in" ? bkG : 0;
      const base = rest + oldSum - o.del + bkIn;
      const peak = base + file + (o.sk ? 2 * c : 0);
      const after = base + (o.sk ? tot : Math.max(file, tot));
      const need = Math.max(peak, after);
      return { need, after, free: SPACE - after, over: Math.max(0, need - SPACE) };
    };
    // The first card asks for the least, every next one gives more room. Only if a backup and a shrink
    // do not fit together come the ways that lose something: no backup, or delete all old backups.
    const way = (n, bk, sk) => {
      const f = fit({ del: n ? oldSum : 0, bk, to: "in", sk });
      return f.over > 0 ? null : { n, bk, to: "in", sk, free: f.free };
    };
    const best = (n, bk) => (shr && way(n, bk, true)) || way(n, bk, false);
    let ways = [];
    if (changed && SPACE) {
      if (canBk) {
        const both = shr && way(0, true, true);
        const plain = way(0, true, false);
        const lossy = both || (plain && !shr) ? [] : [best(0, false), old.length ? best(old.length, true) : null];
        ways = [plain, both, ...lossy];
      } else ways = [way(0, false, false), shr ? way(0, false, true) : null];
      const seen = new Set();
      ways = ways.filter((w) => w && !seen.has(`${w.n}${w.bk}${w.sk}`) && seen.add(`${w.n}${w.bk}${w.sk}`)).sort((x, y) => x.free - y.free);
    }
    const loses = !!v.needAsk;
    const lossy = (w) => w.n > 0 || (!w.bk && loses && canBk);
    const isWay = (w) => !!st.bk === w.bk && (!w.bk || st.to === "in") && !!st.sk === w.sk && old.every((b) => (st.delOn && b.on) === (w.n > 0));
    const setWay = (w) => {
      Object.assign(st, { chosen: true, bk: w.bk, to: "in", agent: null, sk: w.sk, delOn: w.n > 0 });
      ui.oldOn = Object.fromEntries(old.map((b) => [b.id, w.n > 0]));
    };
    const startRow = () => {
      const w = ways[0];
      if (w && !lossy(w)) setWay(w);
      else {
        Object.assign(st, { chosen: false, bk: false, to: "in", agent: null, sk: false, delOn: false });
        ui.oldOn = {};
      }
    };
    // The sizes changed: work out the ways again. A chosen way stays if it is still there;
    // ways that lose something are never taken over.
    const sig = [changed, Math.round(file / 1e6), Math.round(c / 1e6), Math.round(tot / 1e6), old.length, Math.round(oldSum / 1e6), SPACE].join("|");
    if (st.sig !== sig) {
      const was = st.sig !== null;
      st.sig = sig;
      if (ui.adv) {
        if (!changed) st.bk = false;
        if (!shr) st.sk = false;
      } else {
        const keep = was && st.chosen && st.bk && !st.delOn && ways.find((w) => w.bk && !w.n && w.sk === !!st.sk);
        if (keep) setWay(keep);
        else startRow();
      }
    }
    if (!old.length) st.delOn = false;
    const gone = st.delOn ? old.filter((b) => ui.oldOn[b.id]) : [];
    const del = gone.reduce((n, b) => n + (b.bytes || 0), 0);
    const bk = !!st.bk && changed && canBk;
    const sk = !!st.sk && shr;
    const cur = fit({ del, bk, to: st.to, sk });
    const now = SPACE - (rest + oldSum + file);
    const picked = st.chosen ? ways.findIndex(isWay) : -1;
    const own = picked < 0 && !cur.over && (bk || sk || del > 0);
    const minNeed = Math.min(fit({ del: oldSum, bk: false, sk: false }).need, shr ? fit({ del: oldSum, bk: false, sk: true }).need : Infinity);
    const dead = changed && minNeed > SPACE;
    const noRoom = changed && !dead && !ways.length;
    const dirty = changed || del > 0 || sk;
    const can = !v.busy && !!SPACE && dirty && !cur.over && (ui.adv ? true : picked >= 0 || own);
    const agent = bk ? (st.to === "in" ? B.local_agent : st.agent || disks[0]?.id || null) : null;
    return { SPACE, file, data, tot, c, gap, shr, bkG, old, oldSum, rest, disks, canBk, changed, loses, ways, lossy, setWay, startRow, picked, own, gone, del, bk, sk, cur, now, dead, deadOver: minNeed - SPACE, noRoom, dirty, can, agent, fit, B };
  }

  /** What one way does, as lines: only what really happens, in the order it happens. */
  _wayLines(m, w, names) {
    const out = [];
    const n = names.length;
    if (n) out.push(["old", n === m.old.length && n > 1 ? t("bar.del_all") : n === 1 ? t("bar.del_one", { name: names[0] }) : t("bar.del_n", { count: n })]);
    if (m.changed && m.canBk) out.push(!w.bk ? ["warn", t("bar.no_backup")] : w.to !== "in" ? ["nas", t("bar.backup_other")] : ["copy", t("bar.backup")]);
    if (w.sk) out.push(["shr", t("bar.shrink")]);
    return out;
  }

  _bar(v) {
    if (!v.diskTotal) return "";
    const m = this._barModel(v);
    const ui = this._ui;
    const stick = v.dirty || v.busy || !!ui.barDone;
    return `<div class="card bar bw${stick ? " stick" : ""}" data-key="bar">${this._barInner(v, m, false)}</div>
      <div class="card bar bn${stick ? " stick" : ""}" data-key="barn">${this._barMini(v, m)}</div>`;
  }

  /** Content of the bar, also used in the sheet on phones. */
  _barInner(v, m, sheet) {
    const ui = this._ui;
    if (v.busy) {
      const w = this._winSteps(v);
      const nowStep = w.steps.find((s) => s.now) || w.steps[w.steps.length - 1];
      const pct = Math.round((v.jobP || 0) * 100);
      return `<div class="calm run"><span class="spin2 big" aria-hidden="true"></span><div class="two grow"><b>${esc(nowStep ? nowStep.t : t("busy.clean_short"))}</b><span class="small muted">${esc(t("bar.step_of", { n: Math.min(w.at + 1, w.steps.length), total: w.steps.length }))} · ${esc(v.progT || "")}</span></div>
        <div class="acts"><button class="btn lg" data-a="winShow">${esc(t("bar.show"))}</button></div>
        <div class="bprog"><div class="pbar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><span style="width:${v.busyW}"></span></div><span class="small muted">${esc(t("busy.notify"))}</span></div></div>`;
    }
    if (ui.barFail && !v.dirty) {
      return `<div class="calm"><div class="two grow"><b class="big bad">✕ ${esc(t("bar.failed"))}</b><span class="small muted">${esc(ui.barFail)}</span></div>
        <div class="acts"><button class="btn lg out" data-a="logOpen">${esc(t("bar.log"))}</button><button class="btn lg" data-a="winShow">${esc(t("bar.show"))}</button></div></div>`;
    }
    if (ui.adv) return this._barAdv(v, m, sheet);
    const advBtn = `<button class="btn lg out" data-a="advOn">${esc(t("bar.advanced"))}</button>`;
    const apply = `<button class="btn save lg" data-a="apply" ${m.can ? "" : "disabled"}>${esc(t("bar.apply"))}</button>`;
    if (m.ways.length || m.own) {
      const cards = m.ways.map((w, k) => this._wayCard(m, w, k === m.picked, k, m.old.slice(m.old.length - w.n).map((b) => this._bkName(b))));
      if (m.own) cards.push(this._wayCard(m, { bk: m.bk, to: ui.bar.to, sk: m.sk, free: m.cur.free }, true, -1, m.gone.map((b) => this._bkName(b))));
      return `<div class="ways"><span class="wq">${esc(t("bar.question"))}</span><div class="cards" role="radiogroup" aria-label="${esc(t("bar.question"))}">${cards.join("")}</div></div>
        <div class="acts col">${advBtn}${apply}</div>`;
    }
    let left;
    if (m.dead) left = `<div class="two"><b class="big bad">${esc(t("bar.over", { size: size(m.deadOver) }))}</b><span class="small muted">${esc(t("bar.dead"))}</span></div>`;
    else if (m.noRoom) left = `<div class="two"><b class="big">${esc(t("bar.no_room"))}</b><span class="small muted">${esc(t("bar.no_room_sub"))}</span></div>`;
    else if (ui.barDone && !v.dirty) left = `<div class="two"><b class="big good">✓ ${esc(ui.done || t("bar.done"))}</b><span class="small muted">${esc(t("bar.free_of", { free: size(v.diskFree), total: size(m.SPACE) }))}</span></div>`;
    else left = `<div class="one"><b class="big">${esc(t("bar.free", { size: size(m.cur.free) }))}</b><span class="small muted">${esc(m.del ? this._delLine(m) : t("bar.of_disk", { total: size(m.SPACE) }))}</span></div>`;
    const logBtn = ui.barDone && !v.dirty && this._d.last_cleanup?.log ? `<button class="btn lg out" data-a="logOpen">${esc(t("bar.log"))}</button>` : advBtn;
    return `<div class="calm">${left}<div class="acts">${logBtn}${apply}</div></div>`;
  }

  _bkName(b) {
    if (!b.ts) return b.name;
    return new Date(b.ts * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "long" });
  }

  _delLine(m) {
    const n = m.gone.length;
    return n === 1 ? t("bar.del_one", { name: this._bkName(m.gone[0]) }) : n === m.old.length && n > 1 ? t("bar.del_all") : t("bar.del_n", { count: n });
  }

  _wayCard(m, w, on, k, names) {
    const lines = this._wayLines(m, w, names);
    return `<button class="way${on ? " on" : ""}" role="radio" aria-checked="${on}" data-a="way" data-id="${k}" ${k < 0 ? "tabindex=\"-1\"" : ""}>
      <span class="wn"><span>${esc(t("bar.free", { size: size(w.free) }))}</span><span class="radio" aria-hidden="true"></span></span>
      ${lines.map(([ic, text]) => `<span class="wl${ic === "warn" ? " warn" : ""}">${icon(ic)}<span>${esc(text)}</span></span>`).join("")}</button>`;
  }

  /** Phones: one line with the free space, the chosen way in short and one button. */
  _barMini(v, m) {
    const ui = this._ui;
    if (v.busy) {
      const w = this._winSteps(v);
      const nowStep = w.steps.find((s) => s.now) || w.steps[w.steps.length - 1];
      return `<div class="mini"><span class="spin2" aria-hidden="true"></span><div class="two grow"><b>${esc(nowStep ? nowStep.t : "")}</b><span class="small muted">${esc(v.progT || "")}</span></div><button class="btn" data-a="winShow">${esc(t("bar.show"))}</button><div class="pbar thin"><span style="width:${v.busyW}"></span></div></div>`;
    }
    const lines = m.picked >= 0 || m.own ? this._wayLines(m, { bk: m.bk, to: ui.bar.to, sk: m.sk }, m.gone.map((b) => this._bkName(b))).map((x) => x[1]) : [];
    const head = m.dead ? t("bar.over", { size: size(m.deadOver) }) : ui.barDone && !v.dirty ? `✓ ${t("bar.done")}` : t("bar.free", { size: size(m.cur.free) });
    const sub = m.dead ? t("bar.dead_short") : lines.length ? lines.join(" · ") : m.noRoom ? t("bar.no_room") : t("bar.of_disk", { total: size(m.SPACE) });
    const choose = !ui.adv && m.changed && m.ways.length && m.picked < 0 && !m.own;
    const btn = choose ? `<button class="btn save" data-a="sheetOpen">${esc(t("bar.choose"))}</button>` : `<button class="btn save" data-a="apply" ${m.can ? "" : "disabled"}>${esc(t("bar.apply"))}</button>`;
    return `<div class="mini"><button class="minitap" data-a="sheetOpen"><b class="${m.dead ? "bad" : ""}">${esc(head)}</b><span class="small muted">${esc(sub)}</span></button>${btn}</div>`;
  }

  _barAdv(v, m, sheet) {
    const ui = this._ui;
    const st = ui.bar;
    // The option under the pointer lights up with its part of the disk. A part shows only once its switch is on.
    const hot = v.busy ? null : ui.hot || { del: "del", to: "bk" }[ui.pop] || null;
    const vbk = m.bk;
    const vsk = m.sk;
    const vin = vbk && st.to === "in";
    const kept = m.oldSum - m.del;
    const grows = m.tot > m.file;
    const frame = Math.max(m.file, m.tot);
    const dbData = grows ? m.tot : m.c;
    const gap = Math.max(0, frame - dbData);
    const temp = vsk ? 2 * m.c : 0;
    const used = m.rest + kept + (vin ? m.bkG : 0) + frame + temp;
    const vover = Math.max(0, m.fit({ del: m.del, bk: vbk, to: st.to, sk: vsk }).over);
    // The disk takes 76 % of the width; the rest is room for what runs over, or for the other disk.
    const W = used > m.SPACE * 1.3 ? (100 * m.SPACE) / used : 76;
    const p = (g) => (Math.max(0, g) / m.SPACE) * W;
    const pc = (g) => `${p(g).toFixed(3)}%`;
    const big = (g) => g / m.SPACE >= 0.07;
    // Every part is at least 15 px wide, so even a tiny one stays visible.
    const sizes = [m.rest, kept, vin ? m.bkG : 0, frame, temp];
    const wx = (g) => (g > 0 ? `max(15px, ${pc(g)})` : "0px");
    const L = (i) => `calc(${sizes.slice(0, i).map(wx).join(" + ") || "0px"})`;
    let x = 0;
    const slot = (g) => { const at = x; x += g; return at; };
    const aRest = slot(m.rest), aOld = slot(kept), aNew = slot(vin ? m.bkG : 0), aDb = slot(frame), aTemp = slot(temp);
    const tiny = (g) => (g > 0 && g / m.SPACE < 0.04 ? " tiny" : "");
    const blk = (key, i, g, name, sub, cls, on, ghost) =>
      `<div class="ab${cls}${tiny(g)}${on ? " on" : ""}" data-key="${key}" style="left:${L(i)};width:${wx(g)};opacity:${g > 0 ? (ghost ? 0.7 : 1) : 0}"><div class="abi"><span class="abt" style="opacity:${big(g) ? 1 : 0}"><span>${esc(name)}</span><br>${esc(sub)}</span></div></div>`;
    const lo = Math.min(dbData, v.changed ? v.leftA : v.left);
    const dbSub = grows ? t("bar.b_grow", { size: size(m.tot) }) : size(dbData);
    const parts = [
      blk("a-rest", 0, m.rest, t("bar.b_rest"), size(m.rest), " rest", false, false),
      blk("a-old", 1, kept, t("bar.b_old"), m.del ? `${size(kept)}, ${size(m.del)} ${t("bar.less")}` : size(kept), "", hot === "del", false),
      blk("a-new", 2, vin ? m.bkG : 0, t("bar.b_new"), size(m.bkG), "", hot === "bk", !m.bk),
      `<div class="ab db${tiny(frame)}" data-key="a-db" style="left:${L(3)};width:${wx(frame)}"><div class="abf${vsk ? " sk" : ""}">
        <span class="abd" style="flex:${dbData} 1 0"><span class="abfd" style="flex:${Math.max(0.1, dbData - lo)} 1 0"><span class="abt" style="opacity:${big(dbData) ? 1 : 0}"><b>${esc(t("bar.b_db"))}</b><br>${esc(dbSub)}</span></span><span class="ablt"></span>${lo > 0 ? `<span class="ablo" style="flex:${lo} 1 0"></span>` : ""}</span>
        ${gap > 0 ? `<span class="abgap${vsk ? " sk" : ""}${hot === "sk" ? " on" : ""}" style="width:calc(${((gap / frame) * 100).toFixed(2)}% - ${vsk ? 3 : 0}px)"><span class="abt" style="opacity:${big(gap) ? 1 : 0}"><span>${esc(t("bar.b_empty"))}</span><br>${esc(size(gap))}</span></span>` : ""}</div></div>`,
      blk("a-temp", 4, temp, t("bar.b_temp"), size(temp), " dash", hot === "sk", !m.sk),
    ];
    // What runs past the edge of the disk is drawn again in red.
    const red = [];
    const redOf = (key, at, g, name, sub, on, dash, left) => {
      if (!(g > 0 && at + g > m.SPACE)) return;
      red.push(`<div class="abr${on ? " on" : ""}${dash ? " dash" : ""}" data-key="${key}" style="left:calc(${left} + 1.5px);width:calc(${wx(g)} - 3px)"><span><span>${esc(name)}</span><br>${esc(sub)}</span></div>`);
    };
    redOf("r-old", aOld, kept, t("bar.b_old"), size(kept), hot === "del", false, L(1));
    redOf("r-new", aNew, vin ? m.bkG : 0, t("bar.b_new"), size(m.bkG), hot === "bk", false, L(2));
    redOf("r-db", aDb, dbData, t("bar.b_db"), dbSub, false, false, L(3));
    redOf("r-gap", aDb + dbData, gap, t("bar.b_empty"), size(gap), hot === "sk", vsk, `${L(3)} + ${pc(dbData)}`);
    redOf("r-temp", aTemp, temp, t("bar.b_temp"), size(temp), hot === "sk", true, L(4));
    const dataEnd = m.rest + kept + (vin ? m.bkG : 0) + m.c;
    const bracket = vsk && !vover && !grows
      ? `<div class="abrk${hot === "sk" ? " on" : ""}" style="right:${(100 - W).toFixed(3)}%;width:calc(${(W - p(dataEnd)).toFixed(3)}% - 1.5px)"><span></span>${esc(t("bar.free_after"))}<span></span></div>` : "";
    const ext = vbk && st.to !== "in"
      ? `<div class="abx" style="width:${Math.max(12, Math.min(20.5, 100 - W - p(vover) - 2)).toFixed(2)}%;opacity:${m.bk ? 1 : 0.7}"><span class="abcap">${esc(t("bar.other_disk"))}</span><div class="abxi${hot === "bk" ? " on" : ""}"><span><span>${esc(t("bar.b_new"))}</span><br>${esc(size(m.bkG))}</span></div></div>` : "";
    const disk = `<div class="adisk">
      <div class="awell" style="width:calc(${W.toFixed(3)}% + 10px)"></div>
      <span class="abcap">${esc(t("bar.disk", { total: size(m.SPACE) }))}</span>${bracket}
      ${parts.join("")}
      <div class="ared" style="clip-path:inset(0 0 0 calc(${W.toFixed(3)}% + 5px))">${red.join("")}</div>${ext}</div>`;

    const fix = (o) => m.cur.over > 0 && m.fit({ del: m.del, bk: m.bk, to: st.to, sk: m.sk, ...o }).over === 0;
    const hint = (text, a) => `<button class="tip2" data-a="${a}"><svg class="tri" aria-hidden="true" width="16" height="8" viewBox="0 0 16 8"><path d="M0 8L6.6 1.2a2 2 0 0 1 2.8 0L16 8z"/></svg>${BULB}<span>${esc(text)}</span></button>`;
    const UP = `<svg aria-hidden="true" width="9" height="6" viewBox="0 0 10 6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M1 5l4-4 4 4"/></svg>`;
    let hints = 0;
    const opt = (k, on, a, label, dis, after, tip) => {
      if (tip) hints++;
      return `<div class="aopt${hot === k ? " hot" : ""}${tip ? " tipped" : ""}" data-hot="${k}" style="${dis ? "opacity:.45" : ""}"><span class="aglow" aria-hidden="true"></span>
        <span class="arow">${this._switch(on, `data-a="${a}" aria-label="${esc(label)}"`, dis)}<span class="alab${on ? " on" : ""}">${esc(label)}</span>${tip || ""}</span>${after}</div>`;
    };
    const opts = [];
    const delPop = ui.pop === "del" ? this._oldPop(m) : "";
    opts.push(opt("del", st.delOn, "delOn", t("bar.o_del"), !m.old.length,
      st.delOn ? `<span class="rel"><button class="chip" data-a="popDel" aria-expanded="${ui.pop === "del"}">${esc(t("bar.select"))}${UP}</button>${delPop}</span>` : "",
      m.oldSum && fix({ del: m.oldSum }) ? hint(t("bar.h_del", { size: size(m.cur.over + m.del) }), "fixDel") : ""));
    if (m.changed && m.canBk) {
      const toPop = ui.pop === "to" ? this._toPop(m) : "";
      const toT = st.to === "in" ? t("bar.this_disk") : (m.disks.find((d) => d.id === st.agent) || m.disks[0])?.name || t("bar.other_disk");
      opts.push(opt("bk", !!st.bk, "bkOn", t("bar.o_bk"), false,
        st.bk ? `<span class="rel"><button class="chip" data-a="popTo" aria-expanded="${ui.pop === "to"}">${esc(toT)}${UP}</button>${toPop}</span>` : "",
        st.bk && st.to === "in" && fix({ to: "out" }) ? hint(t("bar.h_to"), "fixTo") : ""));
    }
    if (m.shr || st.sk) {
      opts.push(opt("sk", !!st.sk, "skOn", t("bar.o_sk"), false, this._help("shrink", t("bar.o_sk"), true),
        st.sk && fix({ sk: false }) ? hint(t("bar.h_sk"), "fixSk") : ""));
    }
    const info = m.cur.over > 0
      ? `<b class="ainf bad">${esc(t("bar.over", { size: size(m.cur.over) }))}</b>`
      : ui.barDone && !v.dirty ? `<span class="small good">✓ ${esc(ui.done || t("bar.done"))}</span><b class="ainf">${esc(t("bar.free", { size: size(v.diskFree) }))}</b>`
      : m.dirty ? `${Math.abs(m.now - m.cur.free) > 5e7 ? `<s class="small muted">${esc(size(m.now))}</s>` : ""}<b class="ainf">${esc(t("bar.free", { size: size(m.cur.free) }))}</b>` : "";
    return `<div class="adv${hints ? " hints" : ""}"><div class="aleft">${disk}<div class="aopts">${opts.join("")}</div></div>
      <div class="aright"><div class="ainfo" role="status">${info}</div>${ui.barDone && !v.dirty && this._d.last_cleanup?.log && !sheet
        ? `<button class="btn lg out" data-a="logOpen">${esc(t("bar.log"))}</button>`
        : `<button class="btn save lg" data-a="apply" ${m.can ? "" : "disabled"}>${esc(t("bar.apply"))}</button>`}</div></div>`;
  }

  _oldPop(m) {
    const ui = this._ui;
    const all = m.old.length && m.old.every((b) => ui.oldOn[b.id]);
    const sel = m.old.filter((b) => ui.oldOn[b.id]).reduce((n, b) => n + b.bytes, 0);
    const f = m.fit({ del: sel, bk: m.bk, to: ui.bar.to, sk: m.sk });
    const need = f.over > 0 ? t("bar.still_needed", { size: size(f.over) }) : m.changed ? t("bar.fits") : t("bar.free_then", { size: size(f.free) });
    const rows = m.old.map((b) => `<label class="orow"><input class="cb" type="checkbox" data-in="old" data-id="${esc(b.id)}" ${ui.oldOn[b.id] ? "checked" : ""}>
      <span class="two"><span>${esc(this._bkName(b))}</span><span class="small muted">${esc([b.name, b.elsewhere.length ? t("bar.also_on", { names: b.elsewhere.join(", ") }) : ""].filter(Boolean).join(" · "))}</span></span><b>${esc(size(b.bytes))}</b></label>`).join("");
    return `<div class="pop apop" role="dialog" aria-label="${esc(t("bar.old_title"))}" data-keep><div class="phead"><b>${esc(t("bar.old_title"))}</b>${this._help("old_backups", t("bar.old_title"))}</div><span class="small muted">${esc(t("bar.old_text"))}</span>
      ${m.old.length > 1 ? `<label class="orow"><input class="cb" type="checkbox" data-in="oldAll" ${all ? "checked" : ""}><span class="two"><span>${esc(t("bar.all"))}</span></span><b>${esc(size(m.oldSum))}</b></label>` : ""}
      <div class="olist">${rows}</div>
      <div class="ofoot"><span>${esc(t("bar.selected", { size: size(sel) }))}</span><span class="${f.over > 0 ? "bad" : "good"}">${esc(need)}</span><button class="btn" data-a="closePop">${esc(t("bar.done_btn"))}</button></div></div>`;
  }

  _toPop(m) {
    const ui = this._ui;
    const st = ui.bar;
    const row = (on, a, id, title, sub, dis = false) => `<button class="orow tgt${on ? " on" : ""}" data-a="${a}" ${id ? `data-id="${esc(id)}"` : ""} ${dis ? "disabled" : ""} role="radio" aria-checked="${on}"><span class="radio" aria-hidden="true"></span><span class="two"><span>${esc(title)}</span><span class="small muted">${esc(sub)}</span></span></button>`;
    const disks = m.disks.length
      ? m.disks.map((x) => row(st.to !== "in" && (st.agent || m.disks[0].id) === x.id, "toDisk", x.id, x.name, t("bar.another_disk"))).join("")
      : row(false, "", "", t("bar.another_disk"), t("bar.another_sub"), true);
    return `<div class="pop apop" role="dialog" aria-label="${esc(t("bar.to_title"))}" data-keep><div class="phead"><b>${esc(t("bar.to_title"))}</b>${this._help("backup_to", t("bar.to_title"))}</div><span class="small muted">${esc(t("bar.to_text"))}</span>
      ${row(st.to === "in", "toIn", "", t("bar.this_disk"), t("bar.takes", { size: size(m.bkG) }))}${disks}
      <a class="link" href="/config/storage" data-a="openStorage">${esc(t("bar.connect"))}${EXT}<span class="sr">${esc(t("bar.new_window"))}</span></a></div>`;
  }

  // ----- The window after Apply -----

  /** What will happen, step by step, from what is chosen in the bar. */
  _plan(v, m) {
    const ui = this._ui;
    const dr = this._draft;
    const sv = this._saved;
    const items = [{ key: "settings", ic: "set", t: t("win.settings"), d: t("win.settings_d") }];
    const n = m.gone.length;
    if (n) items.push({ key: "old_backups", ic: "trash", t: n === 1 ? t("win.del_one") : n === m.old.length && n > 1 ? t("win.del_all", { count: n }) : t("win.del_n", { count: n }), d: n < 4 ? m.gone.map((b) => this._bkName(b)).join(", ") : `${this._bkName(m.gone[n - 1])} – ${this._bkName(m.gone[0])}` });
    if (m.bk) items.push({ key: "backup", ic: ui.bar.to === "in" ? "copy" : "nas", t: t("win.backup"), d: ui.bar.to === "in" ? t("win.backup_here", { size: size(m.bkG) }) : t("win.backup_other", { size: size(m.bkG), name: (m.disks.find((x) => x.id === m.agent) || {}).name || t("bar.another_disk") }) });
    if (v.wipe) items.push({ key: "delete", ic: "trash", t: t("win.left"), d: t("win.left_d", { count: num(v.del.length), size: size(v.cut) }) });
    if (v.durs || v.pending) {
      const say = !v.durs ? t("win.finish", { size: size(v.pending) }) : dr.fd !== sv.fd ? t("win.fd", { from: dur(sv.fd), to: dur(dr.fd) }) : dr.lt !== sv.lt ? t("win.lt", { from: dur(sv.lt), to: dur(dr.lt) }) : t("win.exc");
      items.push({ key: "cleanup", ic: v.shorter ? "trash" : "clean", t: v.shorter ? t("win.shorter") : t("win.longer"), d: say });
    }
    if (m.sk) items.push({ key: "shrink", ic: "shr", t: t("win.shrink"), d: t("win.shrink_d", { from: size(m.file), to: size(m.c) }) });
    // Home Assistant keeps full detail as long as the longest duration; a change only counts after a restart.
    const longest = Math.max(dr.fd, ...dr.exc.map((e) => (e.fd === "g" ? dr.fd : e.fd === "inf" ? INF : Number(e.fd))));
    const need = Math.max(1, Math.ceil((longest === INF ? RAW_FOREVER : longest) - 1e-9));
    const kd = this._d.recorder?.keep_days;
    const restart = kd != null && Math.round(kd) !== need && this._d.config?.state !== "manual";
    const deletes = !!v.wipe || !!((v.durs || v.pending) && v.shorter);
    return { items, free: m.cur.free, grows: m.tot > m.file + 5e8, night: v.custom, naked: m.loses && !m.bk && m.canBk, gone: n, restart, deletes,
      sizes: { old: n, backup: m.bk ? m.bkG : 0, delete: v.wipe ? v.cut : 0, cleanup: (v.durs || v.pending) && v.shorter ? (v.freedFull || 0) + (v.freedLt || 0) : 0, shrink: m.sk ? m.c : 0 },
      send: { backup_to: m.agent, delete_backups: m.gone.map((b) => b.id), shrink: m.sk } };
  }

  /** Progress shares from the sizes in the plan: settings 5 %, 1 % per old backup, the rest by size. */
  _weights(p, fast) {
    const z = p.sizes || {};
    const del = fast ? PER_BYTE.fast : PER_BYTE.delete;
    const w = { backup: (z.backup || 0) * PER_BYTE.backup, delete: (z.delete || 0) * del, cleanup: (z.cleanup || 0) * del, shrink: (z.shrink || 0) * PER_BYTE.shrink };
    const work = Object.values(w).reduce((a, b) => a + b, 0) || 1;
    w.after = 0.04 * work;
    const rest = Math.max(0.5, 1 - 0.05 - 0.01 * (z.old || 0));
    for (const k of Object.keys(w)) w[k] = (w[k] / (work * 1.04)) * rest;
    // A step that has nothing to measure still gets a small share.
    for (const k of ["backup", "delete", "cleanup", "shrink"]) if (!w[k]) w[k] = 0.02;
    w.settings = 0.05;
    w.old_backups = 0.01 * (z.old || 0);
    return w;
  }

  /** Steps with their state: in the window, and in the bar while it runs. */
  _winSteps(v) {
    const ui = this._ui;
    const d = this._d;
    const p = ui.plan || this._planFromJob();
    const phase = this._phase(v);
    const keys = p.items.map((x) => x.key);
    let at = phase === "ask" ? -1 : phase === "done" ? keys.length : 0;
    if (phase === "run") {
      const i = keys.indexOf(d.step);
      at = i >= 0 ? i : JOB_STEPS.includes(d.step) || !d.step ? 0 : keys.length - 1;
      if (!JOB_STEPS.includes(d.step) && d.step) at = keys.length - 1;
    }
    if (phase === "fail") at = Math.max(0, keys.indexOf(ui.failStep));
    // The settings are saved before anything runs.
    if (phase === "run" && keys[0] === "settings" && this._d.running) at = Math.max(at, 1);
    const steps = p.items.map((x, k) => {
      const state = phase === "ask" ? "plain" : phase === "done" || k < at ? "ok" : k === at ? (phase === "fail" ? "bad" : "now") : "wait";
      let dd = state === "bad" ? ui.failText || x.d : x.d;
      if (x.key === "settings" && state === "ok") dd = this._settingsLine();
      return { ...x, state, now: state === "now", d: dd, warn: x.key === "settings" && state === "ok" && this._settingsWarn() };
    });
    return { p, phase, steps, at };
  }

  /** What the settings step says once it is done. */
  _settingsLine() {
    const d = this._d;
    const days = d.required_keep_days;
    if (d.config?.state === "manual") return t("win.settings_manual", { days: dur(days || 10) });
    return t("win.settings_saved");
  }

  _settingsWarn() {
    return this._d.config?.state === "manual";
  }

  /** Whether Home Assistant still has to restart to use the saved settings. */
  _needsRestart() {
    const d = this._d;
    return d.config?.state !== "manual" && !!(this._ui.restart || d.restart_needed);
  }

  _planFromJob() {
    const names = { old_backups: ["trash", t("win.del_some")], backup: ["copy", t("win.backup")], delete: ["trash", t("win.left")], cleanup: ["trash", t("win.shorter")], shrink: ["shr", t("win.shrink")] };
    const items = [{ key: "settings", ic: "set", t: t("win.settings"), d: "" },
      ...(this._d.steps || []).filter((s) => JOB_STEPS.includes(s)).map((s) => ({ key: s, ic: names[s][0], t: names[s][1], d: "" }))];
    return { items, free: null, night: false, naked: false, gone: 0, send: {} };
  }

  _phase(v) {
    const ui = this._ui;
    if (v.busy) return "run";
    return ui.phase || "done";
  }

  _applyWin(v) {
    const ui = this._ui;
    const d = this._d;
    const w = this._winSteps(v);
    const { p, phase } = w;
    const title = { ask: t("win.ask"), run: t("win.run"), done: t("win.done"), fail: ui.failStep === "backup" ? t("win.fail_backup") : t("win.fail") }[phase];
    const freeNow = d.disk?.free_bytes ?? 0;
    const freeT = phase === "fail" ? "" : phase === "done" ? `<b>${esc(t("bar.free", { size: size(freeNow) }))}</b>`
      : p.free == null ? "" : `<b>${esc(t("bar.free", { size: size(p.free) }))}</b> ${esc(p.grows ? t("win.over_time") : t("win.afterwards"))}`;
    const steps = phase === "done" ? "" : w.steps.map((s) => `<div class="step s-${s.state}${s.warn ? " s-warn" : ""}"><span class="sic">${icon(s.ic)}</span><span class="two"><span class="st">${esc(s.t)}</span><span class="small">${esc(s.d)}</span></span><span class="smark">${s.state === "ok" ? CHECK : s.state === "now" ? '<span class="spin2"></span>' : s.state === "bad" ? CROSS : ""}</span></div>`).join("");
    const prog = phase === "run" && v.busyW ? `<div class="wprog" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round((v.jobP || 0) * 100)}"><div class="pbar"><span style="width:${v.busyW}"></span></div><span class="small muted">${esc(v.progT || "")}</span></div>` : "";
    const row = (cls, ic, title2, sub, mark = "") => `<div class="step ${cls}"><span class="sic">${icon(ic)}</span><span class="two"><span class="st">${esc(title2)}</span><span class="small">${esc(sub)}</span></span><span class="smark">${mark}</span></div>`;
    const nightSet = phase !== "ask";
    const night = p.night && phase !== "fail" ? row(nightSet ? "s-ok" : "s-plain", "gear", t("win.night", { time: d.nightly_at || "04:30" }), phase === "done" ? t("win.night_next") : t("win.night_d"), nightSet ? CHECK : "") : "";
    // Restart: the last step, and the user's own.
    const restartOn = phase === "ask" ? p.restart : phase !== "fail" && (this._needsRestart() || (phase === "run" && p.restart));
    const restart = restartOn ? row(`todo${phase === "done" ? " s-now" : phase === "run" ? " s-wait" : " s-plain"}`, "restart", t("win.restart"), phase === "done" ? t("win.restart_now_d") : t("win.restart_d")) : "";
    const ack = phase === "ask" && p.naked
      ? `<label class="step s-plain ack"><input class="cb" type="checkbox" data-in="ack" ${ui.ack ? "checked" : ""}><span class="sic warnic">${icon("warn")}</span><span class="two"><span class="st">${esc(t("win.ack_t"))}</span><span class="small">${esc(t("win.ack_d"))}</span></span></label>` : "";
    const fast = phase === "ask" && p.deletes
      ? `<div class="step s-plain fastl"><span class="sic">${icon("fast")}</span><span class="two"><span class="st fastt">${esc(t("win.fast"))}${this._help("fast", t("win.fast"))}</span><span class="small">${esc(ui.fast ? t("win.fast_on") : t("win.fast_off"))}</span></span>${this._switch(!!ui.fast, `data-a="fastOn" aria-label="${esc(t("win.fast"))}"`)}</div>` : "";
    const evs = phase === "run" ? d.events || [] : [];
    const tm = (ts) => new Date(ts * 1000).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const evlog = evs.length ? `<div class="evlog" data-key="evlog" aria-live="off">${evs.map((e) => `<div><span class="evt">${tm(e.t)}</span>${esc(e.x)}</div>`).join("")}</div>` : "";
    const gtk = phase === "run" ? `<div class="gtk"><b>${esc(t("win.gtk"))}</b><ul><li>${esc(t("win.gtk_bg"))}</li><li>${esc(t("win.gtk_notify"))}</li><li>${esc(t("win.gtk_back"))}</li><li class="warnsub">${esc(t("win.gtk_restart"))}</li></ul></div>` : "";
    const firstFail = phase === "fail" && w.at === 0;
    const reuse = phase === "done" && d.last_cleanup && !d.last_cleanup.shrunk && (d.last_cleanup.freed_bytes || 0) >= 5e5;
    const note = phase === "ask" ? (p.naked ? "" : p.gone ? t("win.gone") : "") : phase === "fail" ? (firstFail ? t("win.nothing") : t("win.rest_skipped")) : reuse ? t("win.reuse") : "";
    const goT = phase === "fail" ? t("win.retry") : p.naked ? t("win.go_naked") : t("win.go");
    const hasGo = phase === "ask" || (phase === "fail" && ui.plan);
    const restartBtn = phase === "done" && restart;
    const left = phase === "ask" ? t("win.cancel") : restartBtn ? t("win.later") : t("win.close");
    const logBtn = (phase === "done" || phase === "fail") && d.last_cleanup?.log && ui.plan?.items?.some((x) => x.key !== "settings") ? `<button class="btn lg out" data-a="logOpen">${esc(t("bar.log"))}</button>` : "";
    const after = night || restart ? `<div class="steps${phase === "done" ? "" : " sepl"}">${night}${restart}</div>` : "";
    return `<div class="dlg win" role="dialog" aria-modal="true" aria-label="${esc(title)}" data-keep>
      <div class="whead"><h2 class="${phase === "fail" ? "bad" : ""}">${phase === "done" ? `<span class="okc">${CHECK}</span>` : ""}${esc(title)}</h2><span class="wfree">${freeT}</span></div>
      ${steps || ack ? `<div class="steps">${steps}${ack}</div>` : ""}${prog}${fast ? `<div class="steps sepl">${fast}</div>` : ""}${after}${gtk}${evlog}
      <div class="wfoot"><span class="small ${phase === "ask" && p.naked ? "warnsub" : "muted"}">${esc(note)}</span><span class="wbtns">${logBtn}<button class="btn lg out" data-a="winClose">${esc(left)}</button>${hasGo ? `<button class="btn lg ${p.naked && phase === "ask" ? "orange" : "save"}" data-a="winGo" ${phase === "ask" && p.naked && !ui.ack ? "disabled" : ""}>${esc(goT)}</button>` : ""}${restartBtn ? `<button class="btn lg pri" data-a="restart">${esc(t("restart.now"))}</button>` : ""}</span></div></div>`;
  }

  async _go() {
    const v = this._view();
    const ui = this._ui;
    const dr = this._draft;
    const p = ui.plan;
    if (!p || v.busy) return;
    // A second try sends the same as the first one (the settings are saved by then).
    const ids = p.ids || (v.wipe ? v.del.map((u) => u.entity_id) : []);
    p.ids = ids;
    if (v.wipe && ui.phase === "ask") {
      // Remember what was deliberately left out, so it is not picked again next time.
      const gone = new Set(ids);
      const kept = new Set(dr.kept.filter((x) => !gone.has(x)));
      for (const u of v.items) if (!v.isOn(u) && v.base(u)) kept.add(u.entity_id);
      dr.kept = [...kept];
    }
    Object.assign(ui, { phase: "run", failStep: null, failText: "", done: "", error: "", barDone: false, barFail: "" });
    if (!p.items.some((x) => x.key !== "settings")) {
      // Only settings changed: save them, nothing to run.
      await this._save();
      ui.phase = ui.error ? "fail" : "done";
      if (!ui.error) ui.barDone = true;
      this._resetBar();
      this._render();
      return;
    }
    ui.job = { started: Date.now() / 1000 };
    p.w = this._weights(p, !!ui.fast);
    Object.assign(ui, { eta: null, etaAt: null });
    this._render();
    try {
      const r = await this._hass.callWS({ type: "keepwise/save", settings: toSettings(dr), clean_up: true, leftover_ids: ids, fast_delete: !!ui.fast, ...p.send });
      this._saved = fromSettings(r.settings);
      this._draft = structuredClone(this._saved);
      Object.assign(ui, { restart: !!r.restart_needed, clean: false, over: {}, view: "home" });
      this._d.running = true;
      this._d.steps = p.items.map((x) => x.key);
    } catch (err) {
      ui.job = null;
      // A check before the start: show it at the step it belongs to.
      const at = { analysis_old: "delete", no_backup: "backup", no_backup_location: "backup" }[err?.code];
      const keys = p.items.map((x) => x.key);
      Object.assign(ui, { phase: "fail", failStep: keys.includes(at) ? at : keys[0], failText: this._errorText(err) });
    }
    await this._load();
  }

  _resetBar() {
    Object.assign(this._ui.bar, { bk: false, to: "in", agent: null, sk: false, delOn: false, chosen: false, sig: null });
    this._ui.oldOn = {};
    this._ui.pop = null;
  }

  _listView(v) {
    const ui = this._ui;
    const dr = this._draft;
    const q = ui.lq.trim().toLowerCase();
    const found = q ? v.items.filter((u) => u.entity_id.toLowerCase().includes(q)) : v.items;
    const shown = found.slice(0, LIST_LIMIT);
    const rows = shown.map((u) => {
      const on = v.isOn(u);
      const kept = !on && !(u.entity_id in ui.over) ? t("list.kept") : "";
      return `<tr data-key="l-${esc(u.entity_id)}" class="${on ? "" : "dim"}"><td><input class="cb" type="checkbox" aria-label="${esc(t("list.delete", { id: u.entity_id }))}" data-in="over" data-id="${esc(u.entity_id)}" ${on ? "checked" : ""}></td>
        <th scope="row" class="mono">${esc(u.entity_id)}</th><td class="small">${esc(this._ago(u.last_seen, v.now) + kept)}</td>
        <td class="small num">${esc(num((u.state_rows || 0) + (u.stat_rows || 0)))}</td><td class="num">${esc(size(u.bytes))}</td></tr>`;
    });
    const foot = q ? t("list.found", { count: num(found.length), total: num(v.items.length) }) : t("list.showing", { shown: num(shown.length), total: num(v.items.length) });
    return `<section class="card" aria-label="${esc(t("left.title"))}" data-key="list" style="display:flex;flex-direction:column;gap:22px">
      <div class="listhead"><button class="round" style="background:var(--chip)" data-a="goHome" aria-label="${esc(t("list.back"))}">←</button><span class="dot" style="background:var(--lo)"></span><h2>${esc(t("left.title"))}</h2><span class="small muted d">${esc(t("list.to_delete", { count: num(v.del.length) }))}</span><span style="font-size:var(--fs4);font-weight:600">${esc(size(v.delB))}</span></div>
      <div class="filters"><span class="muted">${esc(t("left.keep_if"))}</span>
        <span class="filt">${this._switch(dr.keepRecent, `data-a="keepRecent" aria-label="${esc(t("left.recent_label"))}"`)}${esc(t("left.recent"))}</span>
        <span class="filt">${this._switch(dr.keepDash, `data-a="keepDash" aria-label="${esc(t("left.dash_label"))}"`)}${esc(t("left.dashboard"))}</span>
        <input class="find" type="search" data-in="lq" aria-label="${esc(t("list.search_label"))}" placeholder="${esc(t("list.search"))}" value="${esc(ui.lq)}"></div>
      <div style="overflow-x:auto"><table class="t tlo"><thead><tr><th scope="col" style="width:5%"></th><th scope="col">${esc(t("list.col_name"))}</th><th scope="col" style="width:16%">${esc(t("list.col_last"))}</th><th scope="col" class="num" style="width:10%">${esc(t("list.col_entries"))}</th><th scope="col" class="num" style="width:10%">${esc(t("list.col_size"))}</th></tr></thead>
        <tbody>${rows.join("")}</tbody></table></div><span class="small muted">${esc(foot)}</span></section>
      <div class="listbar" data-key="listbar"><span role="status">${esc(t("list.sum", { count: num(v.del.length), size: size(v.delB) }))}</span><button class="btn lg" data-a="listDone">${esc(ui.clean ? t("list.done") : t("list.add"))}</button></div>`;
  }

  _ago(ts, now) {
    if (!ts) return t("list.never");
    const days = Math.floor((now - ts) / DAY);
    if (days < 1) return t("list.today");
    if (days < 60) return tn("list.days_ago", days);
    const date = new Date(ts * 1000);
    const sameYear = date.getFullYear() === new Date(now * 1000).getFullYear();
    return date.toLocaleDateString("en-US", sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
  }

  // ----- Dialogs -----

  _modal(v) {
    const m = this._ui.modal;
    if (!m) return "";
    let inner = "";
    if (m === "apply" && v.ready) inner = this._applyWin(v);
    else if (m === "sheet" && v.ready) inner = `<div class="dlg sheetdlg" role="dialog" aria-modal="true" aria-label="${esc(t("bar.question"))}" data-keep>${this._barInner(v, this._barModel(v), true)}</div>`;
    else if (m === "add" && v.ready) inner = this._addDialog(v);
    else if (m === "story") inner = this._storyDialog(v);
    else if (m === "details" && v.ready) inner = this._detailsDialog(v);
    else if (m === "log") inner = this._logDialog();
    else if (m === "reset" && v.ready) inner = `<div class="dlg" role="dialog" aria-modal="true" aria-label="${esc(t("reset.title"))}" data-keep><h2>${esc(t("reset.title"))}</h2><p style="line-height:1.5">${rich(t("reset.text"))}</p>
      <div class="btns"><button class="btn pri lg" data-a="doReset">${esc(t("reset.do"))}</button><button class="btn lg" data-a="close" style="flex:0 1 auto">${esc(t("ask.cancel"))}</button></div></div>`;
    if (!inner) return "";
    const sheet = m === "apply" || m === "sheet";
    return `<div class="overlay${sheet ? " sheet" : ""}" data-key="overlay" data-a="overlay">${inner}</div>`;
  }

  /** Entities and devices for the "+ New" dialog, largest first. */
  _candidates() {
    if (this._memo.cand) return this._memo.cand;
    const a = this._d.analysis;
    const reg = this._reg();
    const h = this._hass;
    const list = [];
    const ids = new Set([...Object.keys(a.entities || {}), ...Object.keys(h.states || {})]);
    for (const id of ids) {
      const name = h.states?.[id]?.attributes?.friendly_name || h.entities?.[id]?.name || id;
      list.push({ kind: "entity", id, name, bytes: bytesNow(a, id), hay: `${name} ${id}`.toLowerCase() });
    }
    for (const [id, dev] of Object.entries(reg.devices || {})) {
      const kids = reg.memberIndex.get(`device:${id}`) || [];
      if (!kids.length) continue;
      const name = dev.name_by_user || dev.name || id;
      list.push({ kind: "device", id, name, kids, bytes: kids.reduce((n, k) => n + bytesNow(a, k), 0), hay: name.toLowerCase() });
    }
    list.sort((x, y) => y.bytes - x.bytes);
    this._memo.cand = list;
    return list;
  }

  _addDialog() {
    const ui = this._ui;
    const dr = this._draft;
    const have = new Set(dr.exc.map(keyOf));
    const q = ui.aq.trim().toLowerCase();
    const all = this._candidates();
    const byId = new Map(all.map((c) => [keyOf(c), c]));
    const hit = (c) => !q || c.hay.includes(q) || (c.kids || []).some((k) => byId.get(`entity:${k}`)?.hay.includes(q));
    const sorts = {
      size: null,
      name: (x, y) => x.name.localeCompare(y.name),
      id: (x, y) => x.id.localeCompare(y.id),
      kind: (x, y) => (x.kind === y.kind ? y.bytes - x.bytes : x.kind === "device" ? -1 : 1),
    };
    const sort = ui.asort || "size";
    let matches = all.filter(hit);
    if (sort === "entities") matches = matches.filter((c) => c.kind === "entity");
    else if (sort === "devices") matches = matches.filter((c) => c.kind === "device");
    else if (sorts[sort]) matches = [...matches].sort(sorts[sort]);
    const rows = [];
    const row = (c, kid, parent) => {
      const k = keyOf(c);
      const inh = parent && ui.pick[keyOf(parent)];
      const dis = have.has(k) || !!inh;
      const on = dis || !!ui.pick[k];
      const sub = c.kind === "device" ? tn("add.entities", c.kids.length) : have.has(k) ? `${c.id}${t("add.already")}` : c.id;
      const kind = c.kind === "device" ? t("kind.device") : t("kind.entity");
      // Keys must be unique: an entity can show up on its own and under its device.
      const rowKey = kid ? `ak-${parent.id}-${k}` : `a-${k}`;
      const open = c.kind === "device" && ui.open[c.id];
      const chev = c.kind === "device"
        ? `<button class="chev${open ? " open" : ""}" data-a="openDev" data-id="${esc(c.id)}" aria-expanded="${!!open}" aria-label="${esc(open ? t("add.hide") : t("add.show"))}">›</button>`
        : `<span class="chev"></span>`;
      rows.push(`<div class="addrow${kid ? " kid" : ""}${on && !dis ? " on" : ""}" data-key="${esc(rowKey)}">${chev}<input class="cb" type="checkbox" aria-label="${esc(c.name)}" data-in="pick" data-id="${esc(k)}" ${on ? "checked" : ""} ${dis ? "disabled" : ""}>
        <span class="nm"><span>${esc(c.name)}</span><span>${esc(sub)}</span></span>
        <span class="sz d">${esc(size(c.bytes))}</span><span class="chip">${esc(kind)}</span></div>`);
      if (c.kind === "device" && ui.open[c.id]) {
        for (const kidId of c.kids) {
          const e = byId.get(`entity:${kidId}`) || { kind: "entity", id: kidId, name: kidId, bytes: 0 };
          row(e, true, c);
        }
      }
    };
    for (const c of matches.slice(0, ADD_LIMIT)) row(c, false, null);
    const picked = Object.keys(ui.pick).filter((k) => {
      if (!ui.pick[k] || have.has(k)) return false;
      const [kind, id] = [k.slice(0, k.indexOf(":")), k.slice(k.indexOf(":") + 1)];
      if (kind !== "entity") return true;
      // Leave out entities of a picked device: the device covers them.
      const dev = this._hass.entities?.[id]?.device_id;
      return !(dev && ui.pick[`device:${dev}`]);
    });
    const more = matches.length > ADD_LIMIT ? `<span class="small muted" style="padding:8px 12px">${esc(t("add.more", { count: num(matches.length - ADD_LIMIT) }))}</span>` : "";
    const sortOpts = ["size", "name", "id", "kind", "entities", "devices"].map((x) => `<option value="${x}" ${x === sort ? "selected" : ""}>${esc(t(`add.sort_${x}`))}</option>`).join("");
    return `<div class="dlg adddlg" role="dialog" aria-modal="true" aria-label="${esc(t("add.title"))}" data-keep>
      <div class="addq"><input type="search" data-in="aq" aria-label="${esc(t("add.search_label"))}" placeholder="${esc(t("add.search"))}" value="${esc(ui.aq)}"><select class="sel tall asort" data-in="asort" data-value="${esc(sort)}" aria-label="${esc(t("add.sort_label"))}">${sortOpts}</select><button data-a="close" aria-label="${esc(t("add.close"))}">✕</button></div>
      <div class="addlist" data-key="addlist">${rows.join("")}${more}</div>
      <div class="addfoot">${picked.length ? `<span>${esc(t("add.picked", { count: picked.length }))}</span>` : ""}
        <button class="btn pri lg" data-a="add" ${picked.length ? "" : "disabled"}>${esc(t("add.add"))}</button></div></div>`;
  }

  _storyDialog(v) {
    const i = this._ui.story;
    const st = this._storyText(v, i);
    return `<div class="dlg" role="dialog" aria-modal="true" aria-label="${esc(t("story.title_dialog"))}" data-keep style="max-width:600px">
      <div class="storypic">${this._storySvg(i)}</div><h2>${esc(st.t)}</h2><p class="big2">${esc(st.b)}</p>
      <div style="display:flex;align-items:center;gap:12px"><span class="muted" style="flex:1">${esc(t("story.n", { n: i + 1 }))}</span>
        <button class="btn lg" data-a="stBack">${esc(i ? t("story.back") : t("story.close"))}</button><button class="btn pri lg" data-a="stNext">${esc(i < 4 ? t("story.next") : t("story.got"))}</button></div></div>`;
  }

  /** What the last cleanup did, step by step. */
  _logDialog() {
    const last = this._ui.logOf === "nightly" ? this._d.last_nightly : this._d.last_cleanup;
    const date = (ts) => new Date(ts * 1000).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
    const ic = { settings: "set", old_backups: "old", backup: "copy", delete: "trash", cleanup: "clean", shrink: "shr" };
    const line = (e) => {
      let title = "";
      let sub = "";
      if (!e.ok && e.error) {
        const names = { old_backups: "win.del_some", backup: "win.backup", delete: "win.left", cleanup: "win.shorter", shrink: "win.shrink" };
        title = t(names[e.step] || "log.failed");
        sub = this._jobError(e.error);
      } else if (e.step === "settings") {
        title = t("log.settings");
        sub = !e.managed ? t("win.settings_manual", { days: dur(e.keep_days || 10) }) : e.restart ? t("win.settings_restart", { days: dur(e.keep_days || 10) }) : t("win.settings_ok", { days: dur(e.keep_days || 10) });
      } else if (e.step === "old_backups") {
        title = t("log.old_backups");
        sub = tn("log.old_backups_d", e.count || 0);
      } else if (e.step === "backup") {
        title = t("log.backup");
        sub = e.agent || "";
      } else if (e.step === "delete") {
        title = t("log.delete");
        sub = tn("log.entities", e.entities || 0) + (e.rows_left ? ` · ${t("log.left", { rows: num(e.rows_left) })}` : "");
      } else if (e.step === "cleanup") {
        title = t("log.cleanup");
        sub = t("log.cleanup_d", { rows: num(e.raw_rows || 0), count: num(e.raw_entities || 0), lt: num(e.long_term_rows || 0) }) + (e.raw_rows_left ? ` · ${t("log.left", { rows: num(e.raw_rows_left) })}` : "");
      } else if (e.step === "shrink") {
        title = e.ok ? t("log.shrink") : t("log.shrink_skipped");
        sub = e.ok ? "" : e.skipped === "not_done" ? t("log.not_done") : t("win.err_room");
      }
      const state = !e.ok && e.error ? "bad" : e.ok ? "ok" : "skip";
      return `<div class="step s-${state === "ok" ? "ok" : state === "bad" ? "bad" : "wait"}"><span class="sic">${icon(ic[e.step] || "log")}</span><span class="two"><span class="st">${esc(title)}</span><span class="small">${esc(sub)}</span></span><span class="smark">${state === "ok" ? CHECK : state === "bad" ? CROSS : ""}</span></div>`;
    };
    const body = last?.log?.length ? `<div class="steps">${last.log.map(line).join("")}</div>` : `<p class="muted">${esc(t("log.none"))}</p>`;
    const when = last ? t(last.nightly ? "log.when_night" : "log.when", { date: date(last.finished_at) }) : "";
    const result = !last ? "" : last.error ? t("bar.failed") : (last.freed_bytes || 0) >= 1e8 ? t("log.freed", { size: size(last.freed_bytes) }) : t("bar.done");
    return `<div class="dlg win" role="dialog" aria-modal="true" aria-label="${esc(t("log.title"))}" data-keep>
      <div class="whead"><h2>${esc(t("log.title"))}</h2><span class="wfree"><b class="${last?.error ? "bad" : ""}">${esc(result)}</b></span></div>
      <span class="small muted">${esc(when)}</span>${body}${last && !last.error && !last.shrunk && (last.freed_bytes || 0) >= 5e5 ? `<span class="small muted">${esc(t("win.reuse"))}</span>` : ""}
      <div class="wfoot"><span class="small muted"></span><span class="wbtns"><button class="btn lg pri" data-a="close">${esc(t("win.close"))}</button></span></div></div>`;
  }

  _detailsDialog(v) {
    const a = v.a;
    const d = this._d;
    const date = (ts) => new Date(ts * 1000).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
    const last = d.last_cleanup;
    const lastText = !last ? "–" : last.error ? t("details.cleanup_failed", { date: date(last.finished_at) }) : t("details.cleanup_done", { date: date(last.finished_at), size: size(last.freed_bytes || 0) });
    const rows = [
      [t("details.file_size"), size(a.file_bytes)],
      [t("details.empty_in_file"), size(a.free_in_file_bytes || 0)],
      [t("details.entries"), num(a.state_rows)],
      [t("details.longterm_entries"), num(a.stat_rows)],
      [t("details.entities_with_history"), num(a.entities_with_history)],
      [t("details.entries_unused"), num(a.unused_state_rows)],
      [t("details.oldest"), a.oldest_state_ts ? date(a.oldest_state_ts) : "–"],
      [t("details.keep_days"), d.recorder?.keep_days != null ? dur(d.recorder.keep_days) : "–"],
      [t("details.last_cleanup"), lastText],
      [t("details.sizes"), t(`details.sizes_${a.sizes_method || "estimated"}`)],
      [t("details.duration"), `${num(a.duration_s)} s`],
      [t("details.location"), d.recorder?.db_path || ""],
    ];
    const largest = (a.largest || []).slice(0, 10).map((e) => `<tr><th scope="row" class="mono">${esc(e.entity_id)}</th><td class="num">${esc(size(e.bytes))}</td></tr>`).join("");
    return `<div class="dlg details" role="dialog" aria-modal="true" aria-label="${esc(t("menu.details"))}" data-keep style="max-width:640px">
      <h2>${esc(t("menu.details"))}</h2>
      <table class="t">${rows.map(([k, x]) => `<tr><td>${esc(k)}</td><td class="num">${esc(x)}</td></tr>`).join("")}</table>
      ${largest ? `<b>${esc(t("details.largest"))}</b><table class="t">${largest}</table>` : ""}
      <span class="small muted">${esc(t("details.calculated", { date: date(a.generated_at) }))}</span>
      <div class="btns"><button class="btn lg" data-a="measure" ${d.running ? "disabled" : ""}>${esc(t("details.measure_exactly"))}</button><button class="btn pri lg" data-a="close">${esc(t("details.close"))}</button></div></div>`;
  }

  // ----- Events -----

  _closePopups(except) {
    const ui = this._ui;
    for (const k of ["menu", "disk", "lock"]) if (k !== except) ui[k] = false;
    if (except !== "pop") ui.pop = null;
    if (except !== "help") ui.help = null;
    if (except !== "edit") ui.edit = null;
  }

  _onClick(e) {
    const path = e.composedPath();
    const el = path.find((n) => n.dataset && n.dataset.a);
    // A tap on a slider handle is handled by the pointer events (it opens the edit popup).
    if (path.some((n) => n.dataset && n.dataset.slider)) return;
    const inPopup = path.some((n) => n.dataset && "keep" in n.dataset);
    const ui = this._ui;
    const a = el?.dataset.a;
    if (!el || (a === "overlay" && inPopup)) {
      if (!inPopup && (ui.menu || ui.disk || ui.lock || ui.help || ui.edit || ui.pop)) {
        this._closePopups();
        this._render();
      }
      return;
    }
    const id = el.dataset.id;
    const dr = this._draft;
    const changed = () => {
      ui.done = "";
      ui.error = "";
      ui.barDone = false;
      ui.barFail = "";
    };
    switch (a) {
      case "hamb":
        this.dispatchEvent(new Event("hass-toggle-menu", { bubbles: true, composed: true }));
        return;
      case "menu":
        this._closePopups("menu");
        ui.menu = !ui.menu;
        break;
      case "help": {
        const k = el.dataset.help;
        const pop = inPopup ? ui.pop : null;
        this._closePopups("help");
        ui.pop = pop;
        ui.help = ui.help === k && !ui.helpHover ? null : k;
        ui.helpHover = false;
        break;
      }
      case "disk":
        this._closePopups("disk");
        ui.disk = !ui.disk;
        break;
      case "story":
        this._closePopups();
        Object.assign(ui, { modal: "story", story: 0 });
        break;
      case "details":
        this._closePopups();
        ui.modal = "details";
        break;
      case "askReset":
        this._closePopups();
        ui.modal = "reset";
        break;
      case "doReset": {
        // Home Assistant's defaults; deliberately kept entities stay remembered.
        const kept = dr.kept;
        this._draft = { ...fromSettings({ raw_days: HA_RAW_DAYS, long_term_days: 0 }), kept };
        Object.assign(ui, { modal: null, clean: false, over: {}, sel: {}, lock: false });
        changed();
        break;
      }
      case "discard":
        this._draft = structuredClone(this._saved);
        Object.assign(ui, { clean: false, over: {}, sel: {}, lock: false });
        changed();
        break;
      case "scan":
        this._scan(false);
        return;
      case "measure":
        this._scan(true);
        return;
      case "cardBack":
        ui.story = (ui.story + 4) % 5;
        break;
      case "cardNext":
        ui.story = (ui.story + 1) % 5;
        break;
      case "stBack":
        if (ui.story) ui.story -= 1;
        else ui.modal = null;
        break;
      case "stNext":
        if (ui.story < 4) ui.story += 1;
        else ui.modal = null;
        break;
      case "close":
      case "overlay":
        if (ui.modal === "apply" && ui.phase !== "run" && !this._d.running) Object.assign(ui, { plan: null, phase: null });
        ui.modal = null;
        break;
      case "editSet": {
        const n = Math.round(Number(ui.editN) * Number(ui.editU));
        if (n > 0 && ui.edit) {
          this._setDur(ui.edit, ui.edit === "lt" ? Math.max(7, n) : n);
          changed();
        }
        ui.edit = null;
        break;
      }
      case "editForever":
        if (ui.edit) this._setDur(ui.edit, INF);
        changed();
        ui.edit = null;
        break;
      case "clean":
        ui.clean = !ui.clean;
        // Switched on: start with all orphaned data; switched off: back to the saved rules.
        dr.loNone = ui.clean ? false : this._saved.loNone;
        dr.keepRecent = ui.clean ? false : this._saved.keepRecent;
        dr.keepDash = ui.clean ? false : this._saved.keepDash;
        ui.over = {};
        changed();
        break;
      case "leftAll":
        // On: every orphaned entity. Off: none, so they can be picked by hand.
        dr.loNone = !dr.loNone && !dr.keepRecent && !dr.keepDash;
        dr.keepRecent = false;
        dr.keepDash = false;
        ui.over = {};
        changed();
        break;
      case "keepRecent":
      case "keepDash": {
        const k = a;
        dr[k] = !dr[k];
        // Switching the last "Keep" rule off leaves every switch off, not "All".
        dr.loNone = !dr.keepRecent && !dr.keepDash;
        ui.over = {};
        changed();
        break;
      }
      case "openList":
        Object.assign(ui, { view: "list", lq: "" });
        this._closePopups();
        window.scrollTo?.(0, 0);
        break;
      case "goHome":
        ui.view = "home";
        break;
      case "listDone":
        Object.assign(ui, { view: "home", clean: true });
        changed();
        break;
      case "night": {
        const custom = dr.fd !== HA_RAW_DAYS || dr.lt !== INF || dr.exc.length > 0;
        if (custom) {
          ui.lock = !ui.lock;
        } else {
          dr.night = !dr.night;
          changed();
        }
        break;
      }
      case "closeLock":
        ui.lock = false;
        break;
      case "toDefaults":
        Object.assign(dr, { fd: HA_RAW_DAYS, lt: INF, exc: [] });
        Object.assign(ui, { lock: false, sel: {} });
        changed();
        break;
      case "shrink":
        dr.shrink = !dr.shrink;
        changed();
        break;
      case "backupFirst":
        dr.backupFirst = !dr.backupFirst;
        changed();
        break;
      case "clearSel":
        ui.sel = {};
        break;
      case "removeSel":
        dr.exc = dr.exc.filter((x) => !ui.sel[keyOf(x)]);
        ui.sel = {};
        changed();
        break;
      case "openAdd":
        Object.assign(ui, { modal: "add", aq: "", pick: {}, open: {} });
        this._closePopups();
        break;
      case "openDev":
        ui.open = { ...ui.open, [id]: !ui.open[id] };
        break;
      case "add":
        this._addPicked();
        changed();
        break;
      case "apply": {
        const v = this._view();
        if (!v.ready || v.scan || v.busy) return;
        const m = this._barModel(v);
        if (!m.can) return;
        this._closePopups();
        Object.assign(ui, { plan: this._plan(v, m), phase: "ask", modal: "apply", pop: null, ack: false, fast: false });
        break;
      }
      case "winGo":
        if (ui.phase === "ask" && ui.plan?.naked && !ui.ack) return;
        if (ui.phase === "ask" || ui.phase === "fail") this._go();
        return;
      case "winClose":
        ui.modal = null;
        if (ui.phase !== "run" && !(this._d.running)) Object.assign(ui, { plan: null, phase: null });
        break;
      case "winShow":
        ui.modal = "apply";
        break;
      case "logOpen":
        Object.assign(ui, { modal: "log", logOf: null, menu: false });
        break;
      case "sheetOpen":
        ui.modal = "sheet";
        break;
      case "advOn":
      case "advToggle": {
        ui.adv = a === "advOn" ? true : !ui.adv;
        localStorage.setItem("keepwise.adv", ui.adv ? "1" : "0");
        ui.menu = false;
        ui.pop = null;
        const v = this._view();
        if (v.ready) {
          const m = this._barModel(v);
          if (ui.adv && m.changed && !m.dead && m.picked < 0 && !m.own) Object.assign(ui.bar, { bk: m.canBk, to: m.noRoom && m.disks.length ? "out" : "in", agent: m.disks[0]?.id || null });
          if (!ui.adv && m.cur.over > 0) { ui.bar.sig = null; }
          if (!ui.adv) ui.bar.chosen = true;
        }
        break;
      }
      case "way": {
        const v = this._view();
        const m = this._barModel(v);
        const w = m.ways[Number(id)];
        if (w) m.setWay(w);
        break;
      }
      case "openStorage":
        e.preventDefault();
        window.open("/config/storage", "keepwise_storage", "popup=yes,width=1100,height=800");
        return;
      case "delOn":
        if (!this._backup?.local?.length) return;
        ui.bar.delOn = !ui.bar.delOn;
        ui.pop = null;
        ui.bar.chosen = true;
        break;
      case "bkOn":
        ui.bar.bk = !ui.bar.bk;
        ui.pop = null;
        ui.bar.chosen = true;
        break;
      case "skOn":
        ui.bar.sk = !ui.bar.sk;
        ui.pop = null;
        ui.bar.chosen = true;
        break;
      case "popDel":
        ui.pop = ui.pop === "del" ? null : "del";
        break;
      case "popTo":
        ui.pop = ui.pop === "to" ? null : "to";
        break;
      case "closePop":
        ui.pop = null;
        if (ui.bar.delOn && !Object.values(ui.oldOn).some(Boolean)) ui.bar.delOn = false;
        break;
      case "toIn":
        Object.assign(ui.bar, { to: "in", agent: null });
        ui.pop = null;
        break;
      case "toDisk":
        Object.assign(ui.bar, { to: "out", agent: id });
        ui.pop = null;
        break;
      case "fixDel":
        ui.bar.delOn = true;
        ui.oldOn = Object.fromEntries((this._backup?.local || []).map((b) => [b.id, true]));
        ui.pop = "del";
        break;
      case "fixTo":
        Object.assign(ui.bar, { to: "out", agent: this._backup?.agents?.find((x) => x.kind === "disk")?.id || null });
        ui.pop = "to";
        break;
      case "fixSk":
        ui.bar.sk = false;
        break;
      case "restart":
        Object.assign(ui, { restart: false, modal: null, plan: null, phase: null, restarting: true });
        this._hass.callService("homeassistant", "restart");
        break;
      case "fastOn":
        ui.fast = !ui.fast;
        break;
      case "activeOk":
        try {
          localStorage.setItem("keepwise-active-seen", String(this._d.settings_active_at || 0));
        } catch (_e) {
          /* private mode */
        }
        break;
      case "nightLog":
        Object.assign(ui, { modal: "log", logOf: "nightly", menu: false });
        break;
      case "dismiss":
        ui.error = "";
        break;
      default:
        return;
    }
    this._render();
  }

  _addPicked() {
    const ui = this._ui;
    const dr = this._draft;
    const have = new Set(dr.exc.map(keyOf));
    for (const k of Object.keys(ui.pick)) {
      if (!ui.pick[k] || have.has(k)) continue;
      const i = k.indexOf(":");
      const kind = k.slice(0, i);
      const id = k.slice(i + 1);
      if (kind === "entity") {
        const dev = this._hass.entities?.[id]?.device_id;
        if (dev && ui.pick[`device:${dev}`]) continue;
      }
      dr.exc.push({ kind, id, fd: "g", lt: "g" });
    }
    ui.modal = null;
    ui.pick = {};
  }

  _onInput(e) {
    const el = e.composedPath()[0];
    const k = el?.dataset?.in;
    if (!k) return;
    const ui = this._ui;
    const dr = this._draft;
    const id = el.dataset.id;
    const typing = e.type === "input";
    // Selects and checkboxes act on "change"; text fields on every keystroke.
    if (typing && (el.tagName === "SELECT" || el.type === "checkbox")) return;
    if (!typing && el.tagName === "INPUT" && el.type !== "checkbox") {
      if (k === "editN") ui.editN = el.value;
      return;
    }
    switch (k) {
      case "old":
        ui.oldOn = { ...ui.oldOn, [id]: el.checked };
        ui.bar.chosen = true;
        break;
      case "oldAll":
        ui.oldOn = Object.fromEntries((this._backup?.local || []).map((b) => [b.id, el.checked]));
        ui.bar.chosen = true;
        break;
      case "editN":
        ui.editN = el.value;
        return; // no re-render needed while typing
      case "editU":
        ui.editU = el.value;
        break;
      case "lq":
        ui.lq = el.value;
        break;
      case "aq":
        ui.aq = el.value;
        break;
      case "asort":
        ui.asort = el.value;
        break;
      case "ack":
        ui.ack = el.checked;
        break;
      case "pick":
        ui.pick = { ...ui.pick, [id]: el.checked };
        break;
      case "over":
        ui.over = { ...ui.over, [id]: el.checked };
        break;
      case "excSel":
        ui.sel = { ...ui.sel, [id]: el.checked };
        break;
      case "excAll":
        ui.sel = el.checked ? Object.fromEntries(dr.exc.map((x) => [keyOf(x), true])) : {};
        break;
      case "excFd":
      case "excLt": {
        const field = k === "excFd" ? "fd" : "lt";
        dr.exc = dr.exc.map((x) => (keyOf(x) === id ? { ...x, [field]: el.value } : x));
        ui.done = "";
        break;
      }
      case "bulkFd":
      case "bulkLt": {
        if (!el.value) return;
        const field = k === "bulkFd" ? "fd" : "lt";
        dr.exc = dr.exc.map((x) => (ui.sel[keyOf(x)] ? { ...x, [field]: el.value } : x));
        ui.done = "";
        break;
      }
      default:
        return;
    }
    this._render();
  }

  _onKey(e) {
    const el = e.composedPath()[0];
    const ui = this._ui;
    if (e.key === "Escape") {
      if (ui.modal) ui.modal = null;
      else this._closePopups();
      this._render();
      return;
    }
    if (el?.dataset?.in === "editN" && e.key === "Enter") {
      ui.editN = el.value;
      this._onClick({ composedPath: () => [{ dataset: { a: "editSet" } }] });
      return;
    }
    const key = el?.dataset?.slider;
    if (!key) return;
    const step = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[e.key];
    if (step) {
      e.preventDefault();
      const s = this._slider(this._view(), key);
      const i = Math.max(0, Math.min(s.stops.length - 1, s.idx + step));
      this._setDur(key, s.stops[i]);
      ui.done = "";
      this._render();
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      this._openEdit(key);
      this._render();
    }
  }

  /** Set a duration; full detail and long-term pull each other along (long-term is never shorter). */
  _setDur(key, value) {
    const dr = this._draft;
    dr[key] = value;
    if (key === "fd" && dr.lt < value) dr.lt = value;
    if (key === "lt" && dr.fd > value) dr.fd = value;
  }

  _openEdit(key) {
    const ui = this._ui;
    const d = this._draft[key];
    const u = d === INF ? 365 : [365, 30, 7, 1].find((x) => d % x === 0) || 1;
    this._closePopups("edit");
    Object.assign(ui, { edit: key, editU: String(u), editN: String(d === INF ? 1 : Math.round((d / u) * 100) / 100) });
  }

  _onDown(e) {
    const el = e.composedPath()[0]?.closest?.("[data-slider]");
    if (!el || e.button > 0) return;
    const key = el.dataset.slider;
    this._grab = { key, x: e.clientX, moved: false, el };
    try {
      el.setPointerCapture(e.pointerId);
    } catch (err) {
      /* not captured */
    }
    this._closePopups();
    this._ui.drag = key;
    this._render();
  }

  _onMove(e) {
    const g = this._grab;
    if (!g) return;
    if (!g.moved && Math.abs(e.clientX - g.x) < 5) return;
    g.moved = true;
    const track = g.el.parentElement;
    const r = track.getBoundingClientRect();
    const k = r.width / (track.offsetWidth || r.width);
    const pos = (e.clientX - r.left - 60 * k) / (r.width - 120 * k);
    const s = this._slider(this._view(), g.key);
    const v = nearestStop(s.stops, pos);
    if (v !== this._draft[g.key]) {
      this._setDur(g.key, v);
      this._ui.done = "";
      this._render();
    }
  }

  _onUp() {
    const g = this._grab;
    if (!g) return;
    this._grab = null;
    this._ui.drag = null;
    if (!g.moved) this._openEdit(g.key);
    this._render();
  }

  _onCancel() {
    if (!this._grab) return;
    this._grab = null;
    this._ui.drag = null;
    this._render();
  }

  _onHover(e, over) {
    if (!window.matchMedia?.("(hover: hover)").matches) return;
    const hotEl = e.composedPath()[0]?.closest?.("[data-hot]");
    if (hotEl || this._ui.hot) {
      const k = over && hotEl ? hotEl.dataset.hot : null;
      if (!over && hotEl && hotEl.contains(e.relatedTarget)) {
        /* still inside */
      } else if (this._ui.hot !== k) {
        this._ui.hot = k;
        this._render();
      }
    }
    const el = e.composedPath()[0]?.closest?.("[data-help]");
    if (!el) return;
    const ui = this._ui;
    const k = el.dataset.help;
    if (over && ui.help !== k) {
      ui.help = k;
      ui.helpHover = true;
      this._render();
    } else if (!over && ui.helpHover && ui.help === k && !el.contains(e.relatedTarget)) {
      ui.help = null;
      ui.helpHover = false;
      this._render();
    }
  }

  // ----- Saving -----

  /** Why a cleanup step failed, from the error the job stored. */
  _jobError(err) {
    err = String(err);
    return err.startsWith("backup_failed") ? t("win.err_backup") : err === "shrink_no_room" ? t("win.err_room") : err.startsWith("delete_backup_failed") ? t("win.err_delete") : t("win.err_other", { error: err });
  }

  _errorText(err) {
    return ERRORS.includes(err.code) ? t(`error.${err.code}`, { names: err.message || "" }) : t("error.save_failed", { error: err.message || String(err) });
  }

  async _save() {
    const ui = this._ui;
    try {
      const r = await this._hass.callWS({ type: "keepwise/save", settings: toSettings(this._draft) });
      this._saved = fromSettings(r.settings);
      this._draft = structuredClone(this._saved);
      Object.assign(ui, { done: t("done.saved"), error: "", restart: !!r.restart_needed, clean: false, over: {} });
    } catch (err) {
      ui.error = this._errorText(err);
    }
    await this._load();
  }

}

if (!customElements.get("keepwise-panel")) customElements.define("keepwise-panel", KeepwisePanel);
