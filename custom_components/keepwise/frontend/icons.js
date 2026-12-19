// The Keepwise logo as an icon set, so the sidebar can show "keepwise:logo".
// Single colour: Home Assistant colours sidebar icons itself.
const bar = (y, w) => `M5 ${y - 1.75}h${w}a1.75 1.75 0 0 1 0 3.5h-${w}a1.75 1.75 0 0 1 0-3.5z`;
const ICONS = { logo: bar(6.5, 14) + bar(12, 8) + bar(17.5, 2) };
window.customIcons = window.customIcons || {};
window.customIcons.keepwise = {
  getIcon: async (name) => ({ path: ICONS[name] || ICONS.logo, viewBox: "0 0 24 24" }),
  getIconList: async () => Object.keys(ICONS).map((name) => ({ name })),
};
