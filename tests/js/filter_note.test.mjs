import assert from "node:assert/strict";
import { test } from "node:test";

import { SAMPLE_TREE, createPanel } from "./harness.mjs";

// glob_hidden means "your manual domain/glob filters keep this entity out of the
// recorder". That can be an exclude filter or an include filter that does not
// match it (allow-list), so the note must not blame an exclude glob.
function treeWith({ recorded }) {
  const tree = structuredClone(SAMPLE_TREE);
  tree.manual_exclusions_yaml = "include:\n  domains:\n    - sensor\n";
  tree.devices[0].entities[1] = { ...tree.devices[0].entities[1], recorded, glob_hidden: true };
  tree.orphans[0] = { ...tree.orphans[0], recorded, glob_hidden: true };
  tree.obsolete[0] = { ...tree.obsolete[0], recorded, glob_hidden: true };
  return tree;
}

async function render(tree) {
  const { panel } = createPanel({ tree });
  await panel._load();
  panel._expanded.add("dev1");
  panel._render();
  return panel.shadowRoot.innerHTML;
}

function count(html, text) {
  return html.split(text).length - 1;
}

test("an entity left out by the manual filters is not blamed on an exclude glob", async () => {
  const html = await render(treeWith({ recorded: false }));

  // Device entity, orphan and obsolete row each carry the note.
  assert.equal(count(html, "left out by your manual include/exclude filters"), 3);
  assert.equal(count(html, "switch it on here to record it anyway"), 3);
  assert.ok(!html.includes("hidden by one of your manual exclude globs/domains"));
});

test("a rescued entity is explained without assuming an exclude glob", async () => {
  const html = await render(treeWith({ recorded: true }));

  assert.equal(count(html, "kept by include.entities, which overrides your manual include/exclude filters"), 3);
  assert.ok(!html.includes("above your exclude glob"));
  assert.ok(!html.includes("left out by your manual"));
});

test("entities the manual filters let through carry no note", async () => {
  const html = await render(SAMPLE_TREE);

  assert.ok(!html.includes("left out by your manual"));
  assert.ok(!html.includes("kept by include.entities"));
});
