// Pure helpers for the Keepwise panel: durations, groups, effective values, preview.
// No DOM here, so this file can be tested with plain Node.

export const RAW_OPTIONS = [1, 2, 3, 7, 10, 14, 30, 60, 90, 180, 365];
export const LONG_TERM_OPTIONS = [30, 90, 180, 365, 730, 1095, 1825, 3650, 0]; // 0 = forever
export const HA_DEFAULT = { raw_days: 10, long_term_days: 0 };
export const UNITS = { hours: 1 / 24, days: 1, weeks: 7, months: 30, years: 365 };
export const KINDS = ["entity", "device", "area", "label"];

// Stops of the history bars, in days (Infinity = forever).
export const FULL_STOPS = [1, 3, 7, 10, 14, 30, 60, 90, 180, 365, 730, 1095, 1825, 3650, Infinity];
export const LONG_TERM_STOPS = [7, 30, 90, 180, 365, 730, 1095, 1825, 3650, Infinity];

/** Split a number of days into the largest whole unit, e.g. 730 -> {count: 2, unit: "years"}. */
export function splitDays(days) {
  if (!days) return null;
  for (const unit of ["years", "months", "weeks", "days"]) {
    const count = days / UNITS[unit];
    if (count >= 1 && Math.abs(count - Math.round(count)) < 1e-6) return { count: Math.round(count), unit };
  }
  return { count: Math.max(1, Math.round(days * 24)), unit: "hours" };
}

export function exceptionKey(kind, id) {
  return `${kind}:${id}`;
}

/** Index exceptions by "kind:id". */
export function indexExceptions(settings) {
  const index = new Map();
  for (const exc of settings.exceptions || []) index.set(exceptionKey(exc.kind, exc.id), exc);
  return index;
}

/** Device, area and labels of an entity, as Home Assistant's registries see them. */
export function groupsOf(entityId, reg) {
  const entity = reg.entities?.[entityId] || {};
  const device = entity.device_id ? reg.devices?.[entity.device_id] : undefined;
  const area = entity.area_id || device?.area_id || null;
  const labels = [...new Set([...(entity.labels || []), ...(device?.labels || [])])];
  return { device: entity.device_id || null, area, labels };
}

/** Entity ids that belong to a device, area or label. */
export function membersOf(kind, id, reg) {
  if (kind === "entity") return [id];
  if (reg.memberIndex) return reg.memberIndex.get(exceptionKey(kind, id)) || [];
  return Object.keys(reg.entities || {}).filter((eid) => {
    const g = groupsOf(eid, reg);
    if (kind === "device") return g.device === id;
    if (kind === "area") return g.area === id;
    if (kind === "label") return g.labels.includes(id);
    return false;
  });
}

// Long-term 0 means forever, which is longer than any number of days.
const longer = (a, b) => (a === 0 || b === 0 ? 0 : Math.max(a, b));

/**
 * The duration that applies to an entity for one field ("raw_days" or "long_term_days"),
 * and where it comes from: entity, then device, area, label, finally global.
 */
export function effective(entityId, field, settings, reg, index = indexExceptions(settings)) {
  const own = index.get(exceptionKey("entity", entityId));
  if (own && own[field] != null) return { days: own[field], source: "entity" };
  const g = groupsOf(entityId, reg);
  const device = g.device && index.get(exceptionKey("device", g.device));
  if (device && device[field] != null) return { days: device[field], source: "device" };
  const area = g.area && index.get(exceptionKey("area", g.area));
  if (area && area[field] != null) return { days: area[field], source: "area" };
  let fromLabel = null;
  for (const label of g.labels) {
    const exc = index.get(exceptionKey("label", label));
    if (exc && exc[field] != null) fromLabel = fromLabel === null ? exc[field] : longer(fromLabel, exc[field]);
  }
  if (fromLabel !== null) return { days: fromLabel, source: "label" };
  return { days: settings[field], source: "global" };
}

/** What an entity would get if its own exception were removed (for "same as device · …"). */
export function inherited(entityId, field, settings, reg) {
  const without = { ...settings, exceptions: (settings.exceptions || []).filter((e) => !(e.kind === "entity" && e.id === entityId)) };
  return effective(entityId, field, without, reg);
}

/** Raw values kept this long (or longer) count as "forever". */
export const RAW_FOREVER = 36500;

/**
 * Estimated raw and long-term bytes once these settings are in effect (no leftover data).
 * Raw values kept forever keep what they have today and grow by growthPerDay.
 * With ids, only those entities are counted.
 */
export function previewParts(analysis, settings, reg, ids = null) {
  const out = { raw: 0, longTerm: 0, growthPerDay: 0 };
  if (!analysis?.entities) return out;
  const index = indexExceptions(settings);
  const covered = analysis.raw_days_covered || analysis.keep_days || 1;
  const longTermSpan = analysis.oldest_statistic_ts
    ? Math.max(1, (analysis.generated_at - analysis.oldest_statistic_ts) / 86400)
    : 1;
  const list = ids ? ids.filter((id) => analysis.entities[id]).map((id) => [id, analysis.entities[id]]) : Object.entries(analysis.entities);
  for (const [entityId, [rawRows, ltRows]] of list) {
    const rawDays = effective(entityId, "raw_days", settings, reg, index).days;
    const perDay = (rawRows * analysis.bytes_per_state) / covered;
    if (rawDays >= RAW_FOREVER) {
      out.raw += perDay * covered;
      out.growthPerDay += perDay;
    } else out.raw += perDay * rawDays;
    const ltDays = effective(entityId, "long_term_days", settings, reg, index).days;
    const lt = ltRows * analysis.bytes_per_stat;
    out.longTerm += ltDays === 0 ? lt : lt * Math.min(1, ltDays / longTermSpan);
  }
  return out;
}

/** Estimated database size once these settings are in effect (raw + long-term, no unused data). */
export function previewBytes(analysis, settings, reg) {
  if (!analysis?.entities) return null;
  const p = previewParts(analysis, settings, reg);
  return p.raw + p.longTerm;
}

/** Bytes an entity uses today (raw + long-term). */
export function bytesNow(analysis, entityId) {
  const rows = analysis?.entities?.[entityId];
  return rows ? rows[0] * analysis.bytes_per_state + rows[1] * analysis.bytes_per_stat : 0;
}

/** Leftover entities that may be cleaned up: never data the Energy dashboard uses. */
export function leftoverItems(analysis) {
  return (analysis?.unused || []).filter((u) => !u.energy);
}

/**
 * Whether a leftover entity is picked by the "Keep if" rules alone.
 * rules: {pick_none, keep_recent, keep_dashboard, kept: [ids]}; now in unix seconds.
 * pick_none: no rule picks anything; entities are picked by hand only.
 */
export function leftoverPicked(item, rules, now) {
  if (rules.pick_none) return false;
  if ((rules.kept || []).includes(item.entity_id)) return false;
  if (rules.keep_recent && isRecent(item, now)) return false;
  if (rules.keep_dashboard && item.dashboard) return false;
  return true;
}

export function isRecent(item, now) {
  return !!item.last_seen && now - item.last_seen < 30 * 86400;
}

/** Slider stops: the fixed list plus the saved value, sorted (Infinity = forever). */
export function stopsWith(list, saved) {
  return [...new Set([...list, saved])].sort((a, b) => a - b);
}

// Position on the log scale of the history bars (0 = today, 1 = forever).
export const TICKS = [[1, 0.128], [7, 0.266], [30, 0.404], [90, 0.541], [365, 0.697], [1095, 0.844], [10950, 0.96]];

export function posOf(days) {
  if (days === Infinity) return 1;
  if (days <= 1) return 0.128 * Math.max(0, days);
  for (let i = 1; i < TICKS.length; i++) {
    if (days <= TICKS[i][0]) {
      const [a, p] = TICKS[i - 1];
      const [b, r] = TICKS[i];
      return p + ((r - p) * Math.log(days / a)) / Math.log(b / a);
    }
  }
  return 0.96;
}

/** The stop nearest to a position on the bar. */
export function nearestStop(stops, pos) {
  return stops.reduce((a, b) => (Math.abs(posOf(b) - pos) < Math.abs(posOf(a) - pos) ? b : a));
}

/** Search entities, devices, areas and labels. Returns {kind, id, name, info, members, bytes}. */
export function search(query, reg, sizeOf, limit = 30, sort = "size") {
  const q = query.trim().toLowerCase();
  if (!q) return { items: [], total: 0 };
  const items = [];
  const add = (kind, id, name, haystack) => {
    if (!haystack.toLowerCase().includes(q)) return;
    const members = membersOf(kind, id, reg);
    const bytes = members.reduce((n, eid) => n + sizeOf(eid), 0);
    items.push({ kind, id, name, members, bytes });
  };
  for (const [eid, e] of Object.entries(reg.entities || {})) add("entity", eid, reg.names?.[eid] || eid, `${eid} ${reg.names?.[eid] || ""}`);
  for (const [id, d] of Object.entries(reg.devices || {})) add("device", id, d.name_by_user || d.name || id, `${d.name_by_user || ""} ${d.name || ""}`);
  for (const [id, a] of Object.entries(reg.areas || {})) add("area", id, a.name || id, a.name || "");
  for (const [id, l] of Object.entries(reg.labels || {})) add("label", id, l.name || id, l.name || "");
  items.sort(sort === "name" ? (a, b) => a.name.localeCompare(b.name) : (a, b) => b.bytes - a.bytes);
  return { items: items.slice(0, limit), total: items.length };
}

/** Build "kind:id" -> [entity ids] for all devices, areas and labels in one pass. */
export function buildMemberIndex(reg) {
  const index = new Map();
  const push = (key, eid) => {
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(eid);
  };
  for (const eid of Object.keys(reg.entities || {})) {
    const g = groupsOf(eid, reg);
    if (g.device) push(exceptionKey("device", g.device), eid);
    if (g.area) push(exceptionKey("area", g.area), eid);
    for (const label of g.labels) push(exceptionKey("label", label), eid);
  }
  return index;
}
