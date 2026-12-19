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
const JOB_STEPS = ["backup", "delete", "cleanup", "shrink"];
const ERRORS = ["integrations_failing", "analysis_old", "not_started", "busy", "no_backup"];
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
    keepRecent: lo.keep_recent !== false,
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
    leftover: { keep_recent: d.keepRecent, keep_dashboard: d.keepDash, kept: d.kept.slice(0, 20000) },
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
.root{--fd:#2F6BFF;--lt:#C93A86;--lo:#F0A22E;--ha:#18BCF2;--tx:#171C33;--tx2:#5A6179;--muted:#8E96B0;--page:#F3F5FA;--card:#FFFFFF;--hero:#FFFFFF;--dlg:#FFFFFF;--barE:#EDF0F7;
  --swOn:#171C33;--knobOn:#FFFFFF;--knobOff:#FFFFFF;--swOff:#A9B0C6;--swDis:#DDE1EC;--knobDis:#FFFFFF;--spin:#2F6BFF;--barBg:#E8EDFB;--save:#16A34A;--saveTx:#FFFFFF;--saveSh:rgba(22,163,74,.38);--halo:rgba(23,28,51,.08);--pill:#DFE4F2;--pillTx:#171C33;--r:var(--ha-card-border-radius,12px);--bd:#E9ECF4;--chip:#EDF0F7;--inp:#F1F3F9;--ringE:#D5DAE7;--cb:#8E96B0;
  --fdBg:#E6EDFF;--fdCo:#1B4FD1;--ltBg:#FBE6F1;--ltCo:#A3246A;--warnBg:#FDF0DB;--warnCo:#7A4700;--pri:#171C33;--priTx:#FFFFFF;--tipBg:#171C33;--tipTx:#FFFFFF;
  --sh:0 14px 48px rgba(38,50,104,.07);--pop:0 16px 56px rgba(23,28,51,.20);--overlay:rgba(23,28,51,.42);--dark:#171C33;--darkTx:#FFFFFF;
  container:page/inline-size;min-height:100vh;background:var(--page);color:var(--tx);font:400 14px Figtree,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.root.dark{--fd:#5F8FFF;--lt:#E56BB0;--lo:#F6B450;--tx:#F3F5FF;--tx2:#AEB6D3;--muted:#7C86AC;--page:#0E1120;--card:linear-gradient(160deg,#242A45 0%,#1A1F35 70%);
  --hero:radial-gradient(70% 130% at 0% 0%,rgba(66,92,196,.62) 0%,rgba(66,92,196,0) 70%),radial-gradient(60% 130% at 100% 100%,rgba(150,62,130,.5) 0%,rgba(150,62,130,0) 70%),#1E2440;
  --dlg:#2A3150;--barE:rgba(255,255,255,.10);--swOn:#D4D9EC;--knobOn:#1E2440;--knobOff:#7C86AC;--swOff:rgba(255,255,255,.12);--swDis:rgba(255,255,255,.06);--knobDis:#4A5276;--spin:#FFFFFF;--barBg:#2C3560;--save:#2BC46A;--saveTx:#06210F;--saveSh:rgba(43,196,106,.30);--halo:rgba(255,255,255,.10);--pill:rgba(255,255,255,.14);--pillTx:#F3F5FF;--bd:#2F3654;--chip:#343C5E;--inp:#12162A;--ringE:#48517A;--cb:#7C86AC;
  --fdBg:#2A3B74;--fdCo:#C3D4FF;--ltBg:#57294F;--ltCo:#FFC6E4;--warnBg:#453C3C;--warnCo:#FFD596;--pri:#F3F5FF;--priTx:#171C33;--tipBg:#3A4268;--tipTx:#F3F5FF;
  --sh:0 14px 48px rgba(0,0,0,.22);--pop:0 20px 64px rgba(0,0,0,.5);--overlay:rgba(6,8,18,.66);--dark:#F3F5FF;--darkTx:#171C33}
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
h1{font-size:20px;font-weight:600;letter-spacing:-.01em}
.titles{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.tagline{font-size:13px;color:var(--tx2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hamb{width:44px;height:44px;margin:0 -8px 0 -10px;border:0;background:transparent;display:flex;align-items:center;justify-content:center}
.pill{height:40px;border-radius:20px;font-size:14px;border:0;background:var(--pill);color:var(--pillTx);font-weight:500;padding:0 20px;display:flex;align-items:center;gap:10px;white-space:nowrap}
.pill.ic{padding-left:8px}
.pill>span,.btn>span.tx{position:relative;top:1px}
.btn,.handle{padding-top:1px}
.round{width:40px;height:40px;border-radius:20px;border:0;background:var(--dlg);font-weight:600;font-size:18px;display:inline-flex;align-items:center;justify-content:center;padding:0;line-height:1}
.round svg{display:block}
.rel{position:relative}
.pop{position:absolute;z-index:20;background:var(--dlg);border-radius:var(--r);box-shadow:var(--pop)}
.menu{right:0;top:52px;width:240px;padding:8px;display:flex;flex-direction:column}
.menu a,.menu button{display:flex;align-items:center;gap:8px;text-align:left;border:0;background:transparent;padding:10px 12px;border-radius:10px;font-weight:500;text-decoration:none}
.menu a:hover,.menu button:hover{background:var(--chip)}
.menu .ext{opacity:.6;flex:none}
.menu .ver{padding:10px 12px;font-size:13px;color:var(--tx2)}
.card{background:var(--card);border-radius:var(--r);box-shadow:var(--sh);padding:24px}
.hero{background:var(--hero);padding:28px;display:flex;flex-wrap:wrap;gap:40px;align-items:flex-start}
.ringcol{flex:none;display:flex;flex-direction:column;gap:14px;align-items:center;width:260px}
.ring{position:relative;width:260px;height:260px}
.ring svg{width:100%;height:100%;overflow:visible}
.seg{transition:stroke-dasharray 400ms,stroke 400ms,stroke-dashoffset 400ms,opacity 400ms}
.tip0{filter:drop-shadow(0 0 3px rgba(10,14,40,.55))}
.lapc{filter:drop-shadow(0 0 4px rgba(6,8,24,.75)) drop-shadow(0 0 1px rgba(6,8,24,.9))}
.lapc{transition:stroke-dasharray ${LAP_MS}ms linear,opacity 200ms}
.laptag rect{fill:var(--fd)}.laptag text{fill:#FFFFFF;font:700 13px Figtree,system-ui,sans-serif}
.laptag{transform-origin:130px 12px;animation:kwpop 500ms cubic-bezier(.3,1.6,.5,1)}
@keyframes kwpop{0%{transform:scale(.4);opacity:0}100%{transform:scale(1);opacity:1}}
@media (prefers-reduced-motion:reduce){.laptag{animation:none}.lapc{transition-delay:0ms!important}}
.ringmid{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;text-align:center}
.big{font-size:34px;font-weight:600;letter-spacing:-.02em;line-height:1;font-variant-numeric:tabular-nums}
.sub{font-size:13px;color:var(--tx2);max-width:150px}
.scaninfo{display:flex;flex-direction:column;gap:4px;text-align:center;font-size:13px;line-height:1.5;color:var(--tx2)}
.scaninfo b{font-size:14px;font-weight:500;color:var(--tx)}
.warnchip{background:var(--warnBg);color:var(--warnCo);border-radius:14px;padding:6px 14px;font-size:13px;font-weight:500}
.herocol{flex:1 1 380px;min-width:0;display:flex;flex-direction:column;gap:22px;align-self:flex-start}
.herocol .ttl{height:24px}.herocol .ttl h2{font-weight:500}
.ttl{display:flex;align-items:center;gap:8px}
h2{font-size:16px;font-weight:600}
.ringtitle{display:flex;align-items:center;justify-content:center;gap:8px;font-size:16px;font-weight:700;height:24px;align-self:stretch}
.spin{position:absolute;inset:0;border-radius:50%;pointer-events:none;background:conic-gradient(from 0deg,transparent 0deg,var(--spin) 45deg,transparent 90deg,transparent 360deg);opacity:.42;-webkit-mask:radial-gradient(closest-side,transparent 83.6%,#000 84.4%,#000 93.8%,transparent 94.6%);mask:radial-gradient(closest-side,transparent 83.6%,#000 84.4%,#000 93.8%,transparent 94.6%);animation:kwspin 2.6s linear infinite}
@keyframes kwspin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.spin{animation:none;opacity:0}}
.hw{position:relative;display:inline-flex}
.q{width:24px;height:24px;border-radius:12px;border:0;background:var(--chip);color:var(--tx2);font:600 12px Figtree,system-ui,sans-serif;padding:0}
.tip{white-space:normal;position:absolute;z-index:30;background:var(--tipBg);color:var(--tipTx);border-radius:14px;padding:16px 18px;box-shadow:var(--pop);font-size:14px;line-height:1.5;font-weight:400;text-align:left;left:50%;transform:translateX(-50%);top:36px;width:300px}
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
.handle{position:absolute;top:4px;height:36px;width:112px;border:0;border-radius:18px;background:#FFFFFF;color:#171C33;font-weight:500;font-size:14px;box-shadow:0 2px 8px rgba(16,20,45,.28);padding:0;white-space:nowrap;transition:left 260ms cubic-bezier(.22,1,.36,1),transform 160ms,box-shadow 150ms;cursor:grab;touch-action:none;user-select:none;-webkit-user-select:none}
.handle.drag{cursor:grabbing}
.handle .ar{color:#B4BACB}
.bubble{position:absolute;z-index:15;bottom:48px;transform:translateX(-50%);transition:left 260ms cubic-bezier(.22,1,.36,1);filter:drop-shadow(0 10px 18px rgba(16,20,45,.28));pointer-events:none}
.bubble>div{border-radius:14px;min-width:132px;display:flex;flex-direction:column;align-items:stretch;white-space:nowrap;background:#FFFFFF;color:#171C33;overflow:hidden;text-align:center}
.bubble .hd{display:flex;flex-direction:column;padding:7px 20px 6px}
.bubble .bd{display:flex;flex-direction:column;padding:8px 20px 12px}
.bubble .tg{font-size:13px;line-height:1.45;font-weight:600}
.bubble .bv{font-size:20px;line-height:1.4;font-weight:600}
.bubble .bn{font-size:14px}
.bubble svg{display:block;margin:-1px auto 0}
.edit{left:0;top:54px;transform:translateX(-50%);padding:14px;display:flex;gap:8px;align-items:center;z-index:16}
.edit::before{content:"";position:absolute;left:50%;top:-6px;width:16px;height:16px;margin-left:-8px;border-radius:3px;background:var(--dlg);transform:rotate(45deg)}
.in{height:44px;border:0;border-radius:10px;background:var(--inp);color:var(--tx);font:500 15px Figtree,system-ui,sans-serif;padding:0 10px}
.sel{appearance:none;-webkit-appearance:none;height:34px;border:0;border-radius:10px;font:500 14px Figtree,system-ui,sans-serif;padding:0 24px 0 10px;color:var(--tx);background-color:var(--inp);background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6' fill='none' stroke='%235A6179' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M1 1l4 4 4-4'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 9px center}
.sel option{background:var(--dlg);color:var(--tx)}
.sel.tall{height:44px;padding-left:12px;padding-right:26px}
.btn{height:44px;border:0;border-radius:22px;font-weight:500;font-size:14px;padding:0 16px;white-space:nowrap;background:var(--chip);color:var(--tx)}
.btn.pri{background:var(--pri);color:var(--priTx)}
.btn.lg{height:48px;border-radius:24px;font-size:15px;padding:0 24px}
.btn.pri:disabled{background:var(--chip);color:var(--tx2)}
.size{width:104px;flex:none;min-height:44px;display:flex;flex-direction:column;align-items:flex-end;justify-content:center}
.size .old{font-size:13px;color:var(--tx2);text-decoration:line-through}
.size .plus{font-size:13px;color:var(--tx2);font-weight:500}
.size .new{font-size:16px;font-weight:700;font-variant-numeric:tabular-nums;white-space:nowrap;min-width:64px;text-align:right;border-radius:8px}
.sk{background:var(--chip)}
.lobox{position:absolute;left:calc(60px + (100% - 120px) * .451 - 105px);width:210px;top:0;bottom:0;border-radius:22px;overflow:hidden}
.lobox .bg{position:absolute;inset:0;background:var(--lo);opacity:.28}
.lobox .lf{position:absolute;left:0;top:0;bottom:0;background-color:var(--lo);background-image:repeating-linear-gradient(120deg,rgba(255,255,255,.2) 0 6px,rgba(255,255,255,0) 6px 14px)}
.loswitch{position:absolute;left:calc(60px + (100% - 120px) * .451 - 66px);top:4px;width:132px;height:36px;border:0;border-radius:18px;background:#FFFFFF;color:#171C33;font-weight:500;box-shadow:0 2px 8px rgba(16,20,45,.28);display:flex;align-items:center;justify-content:center;gap:8px;padding:0}
.loswitch .mini{width:32px;height:20px;border-radius:10px;padding:3px;display:flex;justify-content:flex-start;background:#A9B0C6}
.loswitch .mini.on{justify-content:flex-end;background:#171C33}
.loswitch .mini span{width:14px;height:14px;border-radius:7px;background:#FFFFFF}
.axis{display:flex;gap:24px}
.axis>div{flex:1;container-type:inline-size;position:relative;height:18px;font-size:13px;color:var(--tx2)}
.axis>div>span{position:absolute;transform:translateX(-50%);white-space:nowrap}
.axis .pad{width:104px;flex:none}
@container (max-width:560px){.ax{display:none}}
.sw{width:48px;height:28px;border-radius:14px;border:0;background:var(--swOff);padding:3px;display:flex;justify-content:flex-start;flex:none}
.sw>span{width:22px;height:22px;border-radius:11px;background:var(--knobOff);box-shadow:0 1px 3px rgba(16,20,45,.25);display:flex;align-items:center;justify-content:center;color:var(--knobOn)}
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
.eyebrow{font-size:12px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--tx2)}
.storyhead{display:flex;flex-direction:column;gap:2px;margin-bottom:6px}
.storyhead h2{font-size:18px}
.storytext h3{margin:0;font-size:15px;font-weight:600}
.storytext p{font-size:15px;line-height:1.5;color:var(--tx2);min-height:46px;max-width:420px}
.nav{display:flex;align-items:center;gap:8px;margin-top:8px}
.nav .round{background:var(--chip)}
.muted{color:var(--tx2)}
.small{font-size:13px}
.boxes{display:flex;flex-wrap:wrap;gap:24px;align-items:stretch}
.exc{flex:2 1 640px;min-width:0;display:flex;flex-direction:column;gap:12px}
.left{flex:1 1 300px;display:flex;flex-direction:column;gap:20px;background:linear-gradient(var(--lo),var(--lo)) top/100% 4px no-repeat,var(--card)}
.exc{background:linear-gradient(90deg,var(--fd),var(--lt)) top/100% 4px no-repeat,var(--card)}
.c-fd{color:var(--fd);font-weight:600}.c-lt{color:var(--lt);font-weight:600}
.lsum{flex:1;text-align:right;font-size:16px;font-weight:600}
.bulk{display:flex;align-items:center;gap:10px;flex-wrap:wrap;background:var(--chip);border-radius:14px;padding:10px 14px}
.bulk .sel{background-color:var(--dlg);min-width:150px}
.bulk .btn{height:34px;border-radius:17px}
.t{border-collapse:separate;border-spacing:0;width:100%}
.t th,.t td{padding:10px 8px;border-bottom:1px solid var(--bd);font-size:14px;text-align:left;vertical-align:middle}
.t thead th{padding:8px;font-size:13px;font-weight:500;color:var(--tx2)}
.t tbody th{font-weight:500}
.tex{min-width:640px}
.tlo{min-width:720px}
.chip{padding:4px 8px;border-radius:6px;background:var(--chip);font-size:13px;white-space:nowrap}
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
.link.foot{margin-top:auto}
.swrow{display:flex;align-items:center;gap:12px;font-size:15px}
.swrow>span:nth-child(2){flex:1}
.rules{display:flex;flex-direction:column;gap:14px}
.ltotal{display:flex;align-items:baseline;gap:12px;border-top:1px solid var(--bd);padding-top:14px;font-weight:600}
.ltotal span:first-child{flex:1}
.left{position:relative}
.left.on::after{content:"";position:absolute;inset:0;border-radius:inherit;pointer-events:none;box-shadow:inset 0 0 0 2px var(--lo);background:linear-gradient(to bottom,rgba(246,180,80,0),rgba(246,180,80,.22),rgba(246,180,80,0)) no-repeat;background-size:100% 45%;opacity:0;animation:kwglow 1.3s ease-out}
@keyframes kwglow{0%{opacity:1;background-position:0 -80%}65%{opacity:1}100%{opacity:0;background-position:0 180%}}
@media (prefers-reduced-motion:reduce){.left.on::after{animation:none}}
.link .cnt{color:var(--tx2);font-weight:400}
.bar{position:relative;z-index:10;padding:16px 24px;display:flex;align-items:center;gap:32px;flex-wrap:wrap;background:var(--barBg)}
.bar.stick{position:sticky;bottom:16px}
.opt{display:flex;align-items:center;gap:12px}
.opt .two{display:flex;flex-direction:column;gap:2px}
.opt .two>span:first-child{display:flex;align-items:center;gap:8px;font-weight:500;white-space:nowrap}
.opt .two .small{max-width:180px}
.lockpop{left:-12px;bottom:44px;width:320px;padding:20px;display:flex;flex-direction:column;gap:12px;font-size:14px;line-height:1.5;border-radius:18px}
.lockpop::after,.diskpop::after{content:"";position:absolute;left:28px;bottom:-6px;width:16px;height:16px;border-radius:3px;background:var(--dlg);transform:rotate(45deg)}
.diskpop::after{background:var(--tipBg)}
.lockpop .btn{height:40px;border-radius:20px}
.diskbtn{border:0;background:transparent;padding:2px 0;display:flex;flex-direction:column;gap:8px;align-items:flex-start;font-size:13px;text-align:left;width:130px}
.diskbtn .df{align-self:stretch;text-align:right;color:var(--tx2)}
.diskbtn .df.short{color:var(--warnCo);font-weight:500}
.dbar .nd{background:repeating-linear-gradient(135deg,var(--tx2) 0 3px,transparent 3px 6px)}
.dbar .nd.short{background:repeating-linear-gradient(135deg,#E5484D 0 3px,transparent 3px 6px)}
.diskbtn .dt{font-size:14px;font-weight:500}
.dbar{display:flex;width:130px;height:12px;border-radius:6px;overflow:hidden;background:var(--barE)}
.dbar.wide{width:auto;height:16px;border-radius:8px}
.dbar .db{background:var(--dark)}
.dbar .ot{background:var(--muted)}
.diskpop{left:0;bottom:calc(100% + 14px);width:300px;padding:20px;display:flex;flex-direction:column;gap:12px;border-radius:14px;background:var(--tipBg);color:var(--tipTx);font-size:14px;--dark:var(--tipTx)}
.diskpop .dbar{background:rgba(255,255,255,.16)}
.diskpop .dbar .ot{background:rgba(255,255,255,.5)}
.diskpop .li{display:flex;align-items:center;gap:10px}
.diskpop .li span:nth-child(2){flex:1}
.btn.save{background:var(--save);color:var(--saveTx);font-weight:700;box-shadow:0 6px 18px var(--saveSh);padding:0 28px}
.btn.save:disabled{background:var(--chip);color:var(--tx2);box-shadow:none}
.summary{font-size:13px;font-weight:500;color:var(--tx2);white-space:nowrap;text-align:center;min-height:18px}
.undo{border:0;background:transparent;padding:0;font:inherit;color:var(--tx2);text-decoration:underline;text-underline-offset:2px}
.undo:hover{color:var(--tx)}
.savecol{margin-left:auto;display:flex;flex-direction:column;align-items:center;gap:6px}
.grp{display:flex;align-items:center;gap:20px;flex-wrap:wrap}
.grp .sep{width:1px;height:36px;background:var(--bd)}
.warnsub{color:var(--warnCo);font-weight:500}
.dbar .bk{background:repeating-linear-gradient(135deg,#6C97FF 0 3px,transparent 3px 6px)}
.dbar .bk.short{background:repeating-linear-gradient(135deg,#E5484D 0 3px,transparent 3px 6px)}
.summary.err{color:var(--warnCo);white-space:normal}
.busy{flex:1;display:flex;flex-direction:column;gap:10px}
.pbar{height:12px;border-radius:6px;background:var(--barE);display:flex}
.pbar span{border-radius:6px;background:var(--dark);transition:width 400ms}
.notice{background:var(--warnBg);color:var(--warnCo);border-radius:var(--r);padding:16px 22px;display:flex;align-items:center;gap:16px;flex-wrap:wrap;font-size:15px;line-height:1.45}
.notice span{flex:1 1 280px}
.mbar{position:sticky;bottom:12px;z-index:12;background:var(--barBg);border-radius:var(--r);box-shadow:var(--pop);padding:10px 10px 10px 20px;align-items:center;gap:12px}
.mbar span{flex:1;font-weight:500}
.listhead{display:flex;align-items:center;gap:16px;flex-wrap:wrap}
.listhead h2{flex:1}
.find{flex:0 1 320px;margin-left:auto;height:44px;border:0;border-radius:22px;background:var(--inp);color:var(--tx);font:400 15px Figtree,system-ui,sans-serif;padding:0 20px}
.find::placeholder,.in::placeholder{color:var(--tx2)}
.filters{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.filt{display:inline-flex;align-items:center;gap:12px}
.t .num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.mono{font-family:ui-monospace,Menlo,monospace;font-size:13px;word-break:break-word;font-weight:400}
.dim td,.dim th{color:var(--tx2)}
.listbar{position:sticky;bottom:16px;background:var(--dark);color:var(--darkTx);border-radius:var(--r);padding:18px 24px;display:flex;align-items:center;gap:20px;flex-wrap:wrap}
.listbar span{flex:1;font-size:16px;font-weight:500}
.listbar .btn{background:var(--darkTx);color:var(--dark)}
.overlay{position:fixed;inset:0;z-index:40;background:var(--overlay);overflow-y:auto;padding:60px 16px}
.dlg{margin:0 auto;background:var(--dlg);border-radius:calc(var(--r) + 4px);padding:28px;box-shadow:var(--pop);display:flex;flex-direction:column;gap:20px;max-width:560px}
.dlg h2{font-size:18px}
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
.addq input{flex:1;min-width:0;height:60px;border:0;background:var(--inp);color:var(--tx);border-radius:16px;font:400 17px Figtree,system-ui,sans-serif;padding:0 18px}
.addq button{width:60px;height:60px;border:0;border-radius:16px;background:var(--chip);font-size:20px}
.addlist{max-height:440px;overflow-y:auto;display:flex;flex-direction:column;gap:2px}
.addrow{display:flex;align-items:center;gap:12px;padding:10px 12px 10px 6px;border-radius:12px}
.addrow.kid{padding-left:48px}
.chev{width:28px;height:28px;flex:none;border:0;border-radius:14px;background:transparent;font-size:20px;line-height:1;color:var(--tx2);display:flex;align-items:center;justify-content:center;transition:transform 150ms}
button.chev:hover{background:var(--chip)}
.chev.open{transform:rotate(90deg)}
.addrow.kid .chev{display:none}
.addrow.on{background:var(--fdBg)}
.addrow .nm{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.addrow .nm span:first-child{font-weight:500}
.addrow .nm span:last-child{font-size:13px;color:var(--tx2);word-break:break-word}
.addrow .btn{height:34px;border-radius:17px}
.addrow .sz{font-size:14px;width:64px;text-align:right}
.addrow .chip{width:62px;text-align:center}
.addfoot{display:flex;align-items:center;gap:14px;flex-wrap:wrap;background:var(--inp);border-radius:16px;padding:14px 16px}
.addfoot>span{flex:1;font-weight:500}
.addfoot label{display:flex;align-items:center;gap:8px}
.addfoot .sel{background-color:var(--dlg)}
.storypic{height:220px;border-radius:18px;background:var(--inp);display:flex;align-items:center;justify-content:center}
.storypic svg{width:100%;max-width:420px;height:auto}
.dlg p.big2{font-size:16px;line-height:1.5;min-height:54px}
.details td.num{text-align:right;font-variant-numeric:tabular-nums}
.errcard{display:flex;flex-direction:column;gap:16px;align-items:flex-start}
.m{display:none!important}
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
  .bar,.bar.stick{position:relative;bottom:auto;gap:20px}.bar>div,.bar>span.rel{width:100%}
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
  .tex tr>*:nth-child(4)::before,.tex tr>*:nth-child(5)::before{display:block;font-size:13px;color:var(--tx2);padding:4px 0}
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
      pick: {}, open: {}, addD: "365", story: 0, done: "", error: "", restart: false, job: null,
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
    if (!last) return;
    if (last.error) {
      ui.error = String(last.error).startsWith("backup_failed") ? t("error.backup_failed") : t("error.cleanup_failed", { error: last.error });
      return;
    }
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
    const r = { last: null, available: true, configured: true, database: true };
    try {
      const info = await this._hass.callWS({ type: "backup/info" });
      for (const b of info.backups || []) {
        if (b.database_included === false) continue;
        const ts = Date.parse(b.date) / 1000;
        if (!Number.isNaN(ts) && (r.last === null || ts > r.last)) r.last = ts;
      }
      try {
        const config = await this._hass.callWS({ type: "backup/config/info" });
        const ids = config?.config?.create_backup?.agent_ids || [];
        r.configured = ids.length > 0;
        // A backup is always written to the Home Assistant disk first; it stays there for local locations.
        r.local = ids.some((id) => id.endsWith(".local"));
      } catch (e) {
        /* older Home Assistant */
      }
    } catch (err) {
      r.available = false;
    }
    this._backup = r;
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
      d.keepRecent !== s.keepRecent || d.keepDash !== s.keepDash || this._ui.clean;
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
      const total = blocks.length + 1;
      const i = blocks.indexOf(d.step);
      const done = i >= 0 ? i + Math.min(1, v.fraction) : d.step ? blocks.length + Math.min(1, v.fraction) : 0;
      v.busyW = `${Math.max(4, (done / total) * 100).toFixed(1)}%`;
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
    const target = !durs ? full : dr.fd === INF ? INF : Math.max(0, full + pD.raw - pS.raw);
    const targetLt = !durs ? lng : Math.max(0, lng + pD.longTerm - pS.longTerm);
    const perMonth = pD.growthPerDay * 30;
    const less = target !== INF && target < full - 5e5;
    const freedFull = less ? full - target : 0;
    const freedLt = Math.max(0, lng - targetLt);

    // Leftover data.
    const now = Date.now() / 1000;
    const rules = { keep_recent: dr.keepRecent, keep_dashboard: dr.keepDash, kept: dr.kept };
    const base = (u) => leftoverPicked(u, rules, now);
    const isOn = (u) => (u.entity_id in ui.over ? ui.over[u.entity_id] : base(u));
    const del = items.filter(isOn);
    const delB = del.reduce((n, u) => n + u.bytes, 0);
    const wipe = ui.clean && del.length > 0;
    const cut = wipe ? delB : 0;
    const leftA = Math.max(0, left - cut);
    Object.assign(v, { base, isOn, del, delB, wipe, cut, leftA, now, target, targetLt, perMonth, less, freedFull, freedLt });
    v.recentN = items.filter((u) => isRecent(u, now)).length;
    v.dashN = items.filter((u) => u.dashboard).length;

    const total = target === INF ? INF : target + targetLt + leftA;
    const changed = durs || wipe;
    const need = total === INF ? data : Math.min(total, data);
    // Backup first: compressed, roughly 40 % of the file (an estimate). It needs room first; a shrink
    // afterwards has to fit next to it if it stays on this disk.
    const bk = this._backup;
    const bkOn = !!dr.backupFirst && !!bk && bk.available && bk.configured !== false;
    const bkNeed = bkOn ? file * 0.4 : 0;
    const bkFits = !bkOn || bkNeed <= v.diskFree;
    const freeAfterBk = Math.max(0, v.diskFree - (bkOn && bk.local ? bkNeed : 0));
    const fits = need <= freeAfterBk;
    Object.assign(v, { bkOn, bkNeed, bkFits, freeAfterBk });
    const shr = dr.shrink && fits;
    const custom = dr.fd !== HA_RAW_DAYS || dr.lt !== INF || dr.exc.length > 0;
    const nightOn = dr.night || custom;
    const emptyBig = empty >= 1e9 || (file > 0 && empty >= 0.2 * file);
    const shrinkOnly = !changed && emptyBig && shr;
    const settingsDirty = durs || nightOn !== sv.night || dr.shrink !== sv.shrink || dr.backupFirst !== sv.backupFirst || dr.keepRecent !== sv.keepRecent || dr.keepDash !== sv.keepDash;
    const dirty = settingsDirty || ui.clean || shrinkOnly;
    const preview = changed && size(total) !== size(data);
    const shorter =
      less || dr.lt < sv.lt ||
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
    s.tbg = value === was ? color : "var(--ha)";
    s.tco = value === was ? "#FFFFFF" : "#171C33";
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
    morphChildren(this._root, tpl.content);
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
          ${v?.ready ? `<button data-a="details">${esc(t("menu.details"))}</button>` : ""}
          ${v && !v.scan && !v.busy && this._d?.recorder?.sqlite !== false ? `<button data-a="scan">${esc(t("menu.scan"))}</button>` : ""}
          ${v?.live && !v.busy ? `<button data-a="askReset">${esc(t("menu.reset"))}</button>` : ""}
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
    out.push(this._hero(v));
    if (v.scan || v.first) out.push(this._storyCard(v));
    if (v.live) {
      out.push(this._notices(v));
      out.push(`<div class="boxes" data-key="boxes">${this._exceptions(v)}${this._leftoverCard(v)}</div>`);
      out.push(this._bar(v));
      const mOn = !v.scan && (v.dirty || !!ui.done || v.busy);
      if (mOn) {
        const text = v.busy ? v.busyShort : ui.done && !v.dirty ? `✓ ${ui.done}` : v.preview && v.total !== INF ? `${size(v.file)} → ${size(v.total)}` : t("save.not_saved");
        out.push(`<div class="m mbar" data-key="mbar"><span role="status">${esc(text)}</span>${
          v.dirty && !v.busy ? `<button class="btn pri" data-a="save">${esc(v.needAsk ? t("save.clean") : t("save.save"))}</button>` : ""
        }</div>`);
      }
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
    const ringHtml = `<div class="ringtitle"><span>${esc(t("ring.title"))}</span>${this._help("db", t("ring.title"))}</div><div class="ring" role="img" aria-label="${esc(label)}"><svg viewBox="0 0 260 260"><g opacity="${v.outerOp ?? 1}">${circles(outer, 116)}</g><g>${circles(inner, 90)}</g><g>${circles(v.laps || [], 116)}</g>${lapTag}</svg>${spin}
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
      out.push(`<div class="notice" data-key="n-restart"><span>${esc(t("restart.text", { duration: dur(d.required_keep_days) }))}</span><button class="btn pri" data-a="restart">${esc(t("restart.now"))}</button></div>`);
    }
    if (ui.error) out.push(`<div class="notice" data-key="n-err"><span>${esc(ui.error)}</span><button class="btn" data-a="dismiss">${esc(t("notice.ok"))}</button></div>`);
    else if (d.error && !d.running) out.push(`<div class="notice" data-key="n-derr"><span>${esc(t("error.failed", { error: d.error }))}</span></div>`);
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
      bulk = `<div class="bulk"><b style="flex:1">${esc(t("exc.selected", { count: sel.length }))}</b>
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
    const all = !dr.keepRecent && !dr.keepDash;
    const row = (on, a, label, text, n) =>
      `<div class="swrow">${this._switch(on, `data-a="${a}" aria-label="${esc(label)}"`)}<span>${esc(text)}</span><span class="muted">${esc(n)}</span></div>`;
    return `<section class="card left on" data-key="left">${head}
      <div class="rules">
        ${row(all, "leftAll", t("left.all_label"), t("left.all"), num(leftN))}
        ${row(dr.keepRecent, "keepRecent", t("left.recent_label"), t("left.keep_recent"), num(v.recentN))}
        ${row(dr.keepDash, "keepDash", t("left.dash_label"), t("left.keep_dash"), num(v.dashN))}
      </div>
      <div class="ltotal"><span>${esc(t("left.total"))}</span><span>${esc(num(delN))}</span></div>
      <button class="link foot" data-a="openList">${esc(t("left.view_pick"))} <span class="cnt">· ${esc(num(leftN))}</span> →</button>
    </section>`;
  }

  _bar(v) {
    const ui = this._ui;
    const d = this._d;
    const dr = this._draft;
    const stick = (!v.scan && v.dirty) || v.busy;
    if (v.busy) {
      return `<div class="card bar stick" data-key="bar"><div class="busy" role="status"><span style="font-weight:500">${esc(v.busyT)}</span><span class="pbar"><span style="width:${v.busyW}"></span></span></div></div>`;
    }
    const lockWhy =
      dr.fd !== HA_RAW_DAYS
        ? dr.fd === INF ? t("lock.why_full_forever") : t("lock.why_full", { duration: dur(dr.fd) })
        : dr.exc.length ? tn("lock.why_exc", dr.exc.length) : t("lock.why_long", { duration: dur(dr.lt) });
    const lockPop = ui.lock && v.custom
      ? `<div class="pop lockpop" role="dialog" aria-label="${esc(t("lock.dialog"))}" data-keep><b style="font-size:15px">${esc(t("lock.title"))}</b><span>${esc(t("lock.text", { why: lockWhy }))}</span>
          <div class="btns" style="gap:8px"><button class="btn pri" data-a="closeLock" style="flex:none">${esc(t("lock.keep"))}</button><button class="btn" data-a="toDefaults" style="flex:none">${esc(t("lock.defaults"))}</button></div></div>`
      : "";
    const nightSub = v.custom ? t("night.required") : v.nightOn ? t("night.next", { time: d.nightly_at || "04:30" }) : t("night.ha");
    const night = `<div class="opt"><span class="rel" style="flex:none;display:flex">${this._switch(v.nightOn, `data-a="night" aria-label="${esc(t("night.title"))}"`, false, v.custom ? " lock" : "", v.custom ? LOCK : "")}${lockPop}</span>
      <div class="two"><span>${esc(t("night.title"))} ${this._help("night", t("night.title"), true)}</span><span class="small" style="color:${v.custom ? "var(--tx)" : "var(--tx2)"};font-weight:${v.custom ? 500 : 400}">${esc(nightSub)}</span></div></div>`;
    const noRoom = !v.scan && !v.fits;
    const warnSub = (text) => `<span class="small warnsub">${esc(text)}</span>`;
    const shrinkSub = v.scan ? `<span class="small muted">${esc(t("shrink.after"))}</span>`
      : noRoom ? warnSub(t("shrink.no_room"))
      : `<span class="small muted">${esc(v.shr ? t("shrink.free_after", { size: size(v.freeAfterBk) }) : t("shrink.keeps"))}</span>`;
    const shrink = `<div class="opt">${this._switch(v.scan ? dr.shrink : v.shr, `data-a="shrink" aria-label="${esc(t("shrink.title"))}"`, noRoom)}
      <div class="two"><span>${esc(t("shrink.title"))} ${this._help("shrink", t("shrink.title"), true)}</span>${shrinkSub}</div></div>`;
    const backup = this._backupOpt(v);
    const total = v.diskTotal || 1;
    const pc = (b) => `${Math.min(100, (b / total) * 100).toFixed(1)}%`;
    const other = Math.max(0, total - v.diskFree - v.file);
    const wantShrink = !v.scan && dr.shrink;
    const bkW = v.bkOn && !v.scan ? Math.min(v.bkNeed, v.diskFree) : 0;
    const ndW = wantShrink ? Math.min(v.need, Math.max(0, v.diskFree - bkW)) : 0;
    const segs = `<span class="db" style="width:${pc(v.file)}"></span><span class="ot" style="width:${pc(other)}"></span>${bkW ? `<span class="bk${v.bkFits ? "" : " short"}" style="width:${pc(bkW)}"></span>` : ""}${ndW ? `<span class="nd${noRoom ? " short" : ""}" style="width:${pc(ndW)}"></span>` : ""}`;
    const li = (bg, label, val) => `<span class="li"><span class="dot" style="background:${bg}"></span><span>${esc(label)}</span><b>${esc(val)}</b></span>`;
    const diskPop = ui.help === "disk"
      ? `<span class="pop diskpop" role="tooltip"><span style="display:flex;justify-content:space-between"><b>${esc(t("disk.title"))}</b><span>${esc(size(total))}</span></span>
          <span class="dbar wide">${segs}</span>
          ${li("var(--tipTx)", t("disk.db"), size(v.file))}${li("rgba(255,255,255,.5)", t("disk.other"), size(other))}${li("rgba(255,255,255,.16)", t("disk.free_row"), size(v.diskFree))}
          ${bkW ? li(v.bkFits ? "#8FB0FF" : "#E5484D", t("disk.backup_row"), `≈ ${size(v.bkNeed)}`) : ""}
          ${wantShrink ? li(noRoom ? "#E5484D" : "rgba(255,255,255,.5)", t("disk.need_row"), size(v.need)) : ""}</span>`
      : "";
    const disk = `<span class="rel" data-help="disk"><button class="diskbtn" data-a="help" data-help="disk" aria-label="${esc(t("disk.label"))}"><span class="dt">${esc(t("disk.title"))}</span><span class="dbar">${segs}</span></button>${diskPop}</span>`;
    let summary = "";
    if (v.scan) summary = t("save.after_scan");
    else if (ui.done && !v.dirty) summary = `✓ ${ui.done}`;
    else if (v.preview && v.total !== INF) summary = `${size(v.file)} → ${size(v.total)}`;
    else if (v.shrinkOnly) summary = t("save.shrink_now", { size: size(v.empty) });
    else if (v.dirty) summary = t("save.not_saved");
    const active = v.dirty && !v.scan;
    const saveT = v.needAsk && !v.scan ? t("save.clean") : t("save.save");
    return `<div class="card bar${stick ? " stick" : ""}" data-key="bar">
      <div class="grp">${backup}<span class="sep" aria-hidden="true"></span>${disk}${shrink}</div>
      ${night}
      <div class="savecol d"><button class="btn save lg" data-a="save" ${active ? "" : "disabled"}>${esc(saveT)}</button><span class="summary" role="status">${esc(summary)}${active ? ` · <button class="undo" data-a="discard">${esc(t("save.discard"))}</button>` : ""}</span></div></div>`;
  }

  /** Whether a backup can be made first: {ok, reason}. */
  _backupState() {
    const b = this._backup;
    if (!b) return { ok: false, reason: t("backup.checking") };
    if (!b.available || b.configured === false) return { ok: false, reason: t("backup.not_set_up") };
    return { ok: true };
  }

  _backupAge() {
    const b = this._backup;
    if (!b?.last) return { text: t("backup.none"), old: true };
    const days = Math.floor((Date.now() / 1000 - b.last) / DAY);
    return { text: days < 1 ? t("backup.last_today") : tn("backup.last_days", days), old: days >= 1 };
  }

  _backupOpt(v) {
    const dr = this._draft;
    const st = this._backupState();
    const age = this._backupAge();
    const on = st.ok && dr.backupFirst;
    const noRoom = on && v.ready && !v.scan && !v.bkFits;
    const sub = noRoom
      ? `<span class="small warnsub">${esc(t("backup.no_room"))}</span>`
      : `<span class="small muted" style="font-weight:${!st.ok || (age.old && !on) ? 500 : 400}">${esc(!st.ok ? st.reason : `${age.old ? "⚠ " : ""}${age.text}`)}</span>`;
    return `<div class="opt">${this._switch(on, `data-a="backupFirst" aria-label="${esc(t("backup.title"))}"`, !st.ok)}
      <div class="two"><span>${esc(t("backup.title"))} ${this._help("backup", t("backup.title"), true)}</span>${sub}</div></div>`;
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
      <div class="listhead"><button class="round" style="background:var(--chip)" data-a="goHome" aria-label="${esc(t("list.back"))}">←</button><span class="dot" style="background:var(--lo)"></span><h2>${esc(t("left.title"))}</h2><span class="small muted d">${esc(t("list.to_delete", { count: num(v.del.length) }))}</span><span style="font-size:16px;font-weight:600">${esc(size(v.delB))}</span></div>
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
    if (m === "ask" && v.ready) inner = this._askDialog(v);
    else if (m === "add" && v.ready) inner = this._addDialog(v);
    else if (m === "story") inner = this._storyDialog(v);
    else if (m === "details" && v.ready) inner = this._detailsDialog(v);
    else if (m === "reset" && v.ready) inner = `<div class="dlg" role="dialog" aria-modal="true" aria-label="${esc(t("reset.title"))}" data-keep><h2>${esc(t("reset.title"))}</h2><p style="line-height:1.5">${rich(t("reset.text"))}</p>
      <div class="btns"><button class="btn pri lg" data-a="doReset">${esc(t("reset.do"))}</button><button class="btn lg" data-a="close" style="flex:0 1 auto">${esc(t("ask.cancel"))}</button></div></div>`;
    if (!inner) return "";
    return `<div class="overlay" data-key="overlay" data-a="overlay">${inner}</div>`;
  }

  _askDialog(v) {
    const dr = this._draft;
    const sv = this._saved;
    const d = this._d;
    const lines = [];
    if (dr.fd !== sv.fd || v.less) lines.push(["var(--fd)", t("ask.full"), dr.fd === sv.fd ? t("ask.shorter_exc") : `${dur(sv.fd)} → ${dur(dr.fd)}`, v.less ? `−${size(v.freedFull)}` : v.target === INF || v.target > v.full ? t("ask.grows") : ""]);
    if (dr.lt !== sv.lt) lines.push(["var(--lt)", t("ask.long"), `${dur(sv.lt)} → ${dur(dr.lt)}`, v.freedLt > 5e5 ? `−${size(v.freedLt)}` : ""]);
    if (dr.exc.length) lines.push(["var(--muted)", t("ask.exc"), tn("ask.exc_kept", dr.exc.length), ""]);
    if (v.wipe) lines.push(["var(--lo)", t("ask.left"), t("ask.left_of", { count: num(v.del.length), total: num(v.items.length) }), `−${size(v.cut)}`]);
    if (v.custom) lines.push(["var(--dark)", t("ask.night"), t("ask.night_text", { time: d.nightly_at || "04:30" }), ""]);
    lines.push(["var(--dark)", t("ask.file"), v.shr ? t("ask.file_shrinks") : t("ask.file_keeps"), ""]);
    const sum = v.total === INF ? "" : v.shr ? `${size(v.file)} → ${size(v.total)}` : v.freeAll > 5e5 ? t("ask.reuse", { size: size(v.freeAll) }) : "";
    const st = this._backupState();
    const age = this._backupAge();
    const withBackup = st.ok && dr.backupFirst;
    const ui = this._ui;
    let backup;
    let blocked = false;
    if (withBackup && !v.bkFits) {
      blocked = true;
      backup = `<div class="warnbox"><b>${esc(t("ask.backup_no_room"))}</b><span>${esc(t("ask.backup_no_room_text", { need: size(v.bkNeed), free: size(v.diskFree) }))}</span><a href="/config/backup/settings" target="_top" style="font-weight:600">${esc(t("ask.backup_settings"))} →</a></div>`;
    } else if (withBackup) backup = `<div class="infobox"><b>${esc(t("ask.backup_first"))}</b><span>${esc(age.text)}</span></div>`;
    else backup = this._warnBox(st.ok ? t("ask.backup_skipped", { age: age.text }) : st.reason);
    const ack = blocked ? "" : `<label class="ack"><input class="cb" type="checkbox" data-in="ack" ${ui.ack ? "checked" : ""}><span>${esc(withBackup ? t("ask.ack") : t("ask.ack_nobackup"))}</span></label>`;
    const go = !blocked && ui.ack;
    return `<div class="dlg" role="dialog" aria-modal="true" aria-label="${esc(t("ask.title"))}" data-keep>
      <div style="display:flex;align-items:baseline;gap:16px"><h2 style="flex:1">${esc(t("ask.title"))}</h2><span style="font-size:15px;font-weight:500;white-space:nowrap">${esc(sum)}</span></div>
      <div class="asklines">${lines.map(([c, k, dd, val2]) => `<div class="askline"><span class="dot" style="background:${c}"></span><span class="k">${esc(k)}</span><span class="d">${esc(dd)}</span><span class="v">${esc(val2)}</span></div>`).join("")}</div>
      ${backup}${ack}
      <div class="btns"><button class="btn save lg" data-a="${withBackup ? "runBackup" : "runNow"}" ${go ? "" : "disabled"}>${esc(withBackup ? t("ask.run_backup") : t("ask.run_now"))}</button><button class="btn lg" data-a="close" style="flex:0 1 auto">${esc(t("ask.cancel"))}</button></div></div>`;
  }

  _warnBox(title) {
    return `<div class="warnbox"><b>${esc(title)}</b><span>${esc(t("ask.backup_text"))}</span></div>`;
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
    const matches = all.filter(hit);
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
    const addOpts = EXC_OPTIONS.filter((x) => x !== "g").map((x) => `<option value="${x}" ${x === ui.addD ? "selected" : ""}>${esc(dur(val(x, 0)))}</option>`).join("");
    return `<div class="dlg adddlg" role="dialog" aria-modal="true" aria-label="${esc(t("add.title"))}" data-keep>
      <div class="addq"><input type="search" data-in="aq" aria-label="${esc(t("add.search_label"))}" placeholder="${esc(t("add.search"))}" value="${esc(ui.aq)}"><button data-a="close" aria-label="${esc(t("add.close"))}">✕</button></div>
      <div class="addlist" data-key="addlist">${rows.join("")}${more}</div>
      <div class="addfoot"><span>${esc(picked.length ? t("add.picked", { count: picked.length }) : t("add.pick"))}</span>
        <label>${esc(t("add.full"))} <select class="sel tall" data-in="addD" data-value="${esc(ui.addD)}">${addOpts}</select></label>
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
      if (!inPopup && (ui.menu || ui.disk || ui.lock || ui.help || ui.edit)) {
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
        this._closePopups("help");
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
        changed();
        break;
      case "leftAll": {
        const all = !dr.keepRecent && !dr.keepDash;
        dr.keepRecent = all;
        dr.keepDash = all;
        ui.over = {};
        changed();
        break;
      }
      case "keepRecent":
        dr.keepRecent = !dr.keepRecent;
        ui.over = {};
        changed();
        break;
      case "keepDash":
        dr.keepDash = !dr.keepDash;
        ui.over = {};
        changed();
        break;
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
          this._closePopups("lock");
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
      case "save":
        this._onSave();
        return;
      case "runBackup":
        if (ui.ack) this._run(true);
        return;
      case "runNow":
        if (ui.ack) this._run(false);
        return;
      case "restart":
        ui.restart = false;
        this._hass.callService("homeassistant", "restart");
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
      dr.exc.push({ kind, id, fd: ui.addD, lt: "g" });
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
      case "ack":
        ui.ack = el.checked;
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
      case "addD":
        ui.addD = el.value;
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

  _onSave() {
    const v = this._view();
    if (!v.ready || v.scan || v.busy || !v.dirty) return;
    this._closePopups();
    if (v.needAsk) {
      this._ui.modal = "ask";
      this._ui.ack = false;
      this._backup = null;
      this._render();
      this._loadBackup();
      return;
    }
    if (v.shrinkOnly) this._run(false);
    else this._save();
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

  async _run(backup) {
    const v = this._view();
    const ui = this._ui;
    const dr = this._draft;
    const ids = v.wipe ? v.del.map((u) => u.entity_id) : [];
    if (v.wipe) {
      // Remember what was deliberately left out, so it is not picked again next time.
      const gone = new Set(ids);
      const kept = new Set(dr.kept.filter((x) => !gone.has(x)));
      for (const u of v.items) if (!v.isOn(u) && v.base(u)) kept.add(u.entity_id);
      dr.kept = [...kept];
    }
    ui.modal = null;
    ui.job = { started: Date.now() / 1000 };
    ui.done = "";
    ui.error = "";
    this._render();
    try {
      const r = await this._hass.callWS({ type: "keepwise/save", settings: toSettings(dr), clean_up: true, backup, leftover_ids: ids });
      this._saved = fromSettings(r.settings);
      this._draft = structuredClone(this._saved);
      Object.assign(ui, { restart: !!r.restart_needed, clean: false, over: {}, view: "home" });
      // The job runs in the background: follow it.
      this._d.running = true;
      this._d.steps = [...JOB_STEPS];
    } catch (err) {
      ui.job = null;
      ui.error = this._errorText(err);
    }
    await this._load();
  }
}

if (!customElements.get("keepwise-panel")) customElements.define("keepwise-panel", KeepwisePanel);
