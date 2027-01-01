// Software views (L0189) in Figma Design. Fixtures are compiled L0189 test programs, as the
// language server answers /compile (see test/fixtures/README.md).
import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture, loadPlugin } from "./figma-mock.mjs";

const view = (name) => fixture(`software/${name}`).data;
const design = (options = {}) => loadPlugin({ editorType: "figma", ...options });
const of = (messages, type) => messages.filter((m) => m.type === type);
const frames = (page, itemId) =>
  page.children.filter((n) => n.type === "FRAME" && n.getPluginData("itemId") === itemId && n.getPluginData("kind") === "software-view");
const tagged = (page) => page.findAll((n) => n.getPluginData("source") === "graffiticode");
const byNode = (root, id) => root.findAll((n) => n.getPluginData("nodeId") === id);
const texts = (root) => root.findAll((n) => n.type === "TEXT").map((t) => t.characters);

test("a software view is one frame: its header, a frame per laid-out box, a vector per route", async () => {
  const { figma, messages, send } = design();
  const data = view("task-path");
  await send({ type: "draw", itemId: "sv", data, seq: 1 });
  assert.deepEqual(of(messages, "draw-failed"), []);
  assert.deepEqual(of(messages, "drawn").map((m) => m.seq), [1]);
  const [frame] = frames(figma.currentPage, "sv");
  assert.deepEqual([frame.width, frame.height], [data.layout.width, data.layout.height]);
  // Nothing of the item outside its frame.
  assert.ok(tagged(figma.currentPage).every((n) => n === frame || frame.findAll(() => true).includes(n)));
  const header = texts(frame).join("\n");
  for (const s of [data.snapshot.revision, data.snapshot.time, data.snapshot.repo, data.scope, "sv"]) assert.ok(header.includes(s), s);
  for (const b of data.layout.boxes) {
    const [f] = byNode(frame, b.id);
    assert.equal(f.type, "FRAME", b.id);
    const abs = f.absoluteBoundingBox;
    assert.deepEqual([abs.x - frame.x, abs.y - frame.y, f.width, f.height], [b.x, b.y, b.w, b.h], b.id);
    const n = data.nodes.find((x) => x.id === b.id);
    if (n.kind === "function") assert.ok(texts(f).includes(`${n.source.path}:${n.source.line}`), b.id);
  }
  for (const r of data.layout.routes) {
    const [v] = byNode(frame, r.edge);
    const edge = data.view.edges.find((e) => e.id === r.edge);
    assert.equal(v.type, "VECTOR");
    assert.deepEqual([...v.dashPattern], edge.inferred ? [6, 4] : []);
    assert.deepEqual(JSON.parse(v.getPluginData("calls")), edge.calls);
    const verts = v.vectorNetwork.vertices;
    assert.deepEqual(verts.map((p) => [p.x + v.x, p.y + v.y]), r.points);
    assert.equal(verts.at(-1).strokeCap, "ARROW_EQUILATERAL");
  }
});

test("a redraw reconciles in place: the same frame and nodes; a moved function keeps its node under its new owner", async () => {
  const { figma, send } = design();
  await send({ type: "draw", itemId: "sv", data: view("task-path-open-storage"), seq: 1 });
  const [first] = frames(figma.currentPage, "sv");
  first.x = 500;
  first.y = -120;
  const [fn] = byNode(first, "save-state");
  assert.equal(fn.parent.getPluginData("nodeId"), "storage");
  await send({ type: "draw", itemId: "sv", data: view("task-path-moved-display"), seq: 2 });
  assert.deepEqual(frames(figma.currentPage, "sv"), [first]);
  assert.deepEqual([first.x, first.y], [500, -120]);
  const [moved] = byNode(first, "save-state");
  assert.equal(moved, fn);
  assert.equal(moved.parent.getPluginData("nodeId"), "store");
  assert.ok(texts(moved).includes("packages/api/src/workflow-store.js:9"));
  // Exactly the new view's boxes and edges, each once.
  const d = view("task-path-moved-display");
  const ids = (kind) => first.findAll((n) => n.getPluginData("itemId") === "sv" && (kind === "edge" ? n.getPluginData("kind") === "edge" : n.type === "FRAME")).map((n) => n.getPluginData("nodeId")).sort();
  assert.deepEqual(ids("box"), d.layout.boxes.map((b) => b.id).sort());
  assert.deepEqual(ids("edge"), d.layout.routes.map((r) => r.edge).sort());
});

test("a renderer failure partway leaves the current frame intact and nothing else drawn", async () => {
  const { figma, messages, send } = design();
  await send({ type: "draw", itemId: "sv", data: view("task-path"), seq: 1 });
  const [old] = frames(figma.currentPage, "sv");
  const before = tagged(figma.currentPage);
  const createVector = figma.createVector;
  let made = 0;
  figma.createVector = function () {
    if (++made === 2) throw new Error("injected failure");
    return createVector.call(this);
  };
  await send({ type: "draw", itemId: "sv", data: view("task-path-moved"), seq: 2 });
  figma.createVector = createVector;
  assert.match(of(messages, "draw-failed")[0].message, /injected failure/);
  assert.equal(of(messages, "draw-failed")[0].seq, 2);
  assert.deepEqual(frames(figma.currentPage, "sv"), [old]);
  assert.ok(!old.removed);
  assert.deepEqual(tagged(figma.currentPage), before);
  assert.equal(figma.currentPage.findAll((n) => n.type === "VECTOR" && n.parent === figma.currentPage).length, 0);
});

/** A mock whose font loads wait until the test releases them, one gate per draw. */
function gatedFonts() {
  const gates = [];
  let current = null;
  const open = () => {
    let release;
    current = { promise: new Promise((r) => (release = r)), release: () => release() };
    gates.push(current);
    return current;
  };
  return {
    gates,
    next: open,
    loadFont: () => (current ? current.promise : Promise.resolve()),
  };
}

for (const order of [["B", "A"], ["A", "B"]]) {
  test(`draws A then B, finishing ${order.join(" then ")}: B's frame is the one left`, async () => {
    const fonts = gatedFonts();
    const { figma, messages, send } = design({ loadFont: fonts.loadFont });
    const a = fonts.next();
    const drawA = send({ type: "draw", itemId: "sv", data: view("task-path"), seq: 1 });
    const b = fonts.next();
    const drawB = send({ type: "draw", itemId: "sv", data: view("task-path-moved"), seq: 2 });
    const gate = { A: a, B: b };
    const draws = { A: drawA, B: drawB };
    for (const k of order) {
      gate[k].release();
      await draws[k];
    }
    const all = frames(figma.currentPage, "sv");
    assert.equal(all.length, 1);
    assert.equal(byNode(all[0], "save-state")[0].parent.getPluginData("nodeId"), "store");
    assert.deepEqual(of(messages, "drawn").map((m) => m.seq), [2]);
    assert.deepEqual(of(messages, "draw-superseded").map((m) => m.seq), [1]);
    // The superseded draw left nothing behind.
    assert.ok(tagged(figma.currentPage).every((n) => n === all[0] || all[0].findAll(() => true).includes(n)));
  });
}

test("a font that does not load fails the draw, and nothing is drawn", async () => {
  const { figma, messages, send } = design({ loadFont: (f) => (f.style === "Semi Bold" ? Promise.reject(new Error("no")) : Promise.resolve()) });
  await send({ type: "draw", itemId: "sv", data: view("task-path"), seq: 1 });
  assert.match(of(messages, "draw-failed")[0].message, /Inter Semi Bold/);
  assert.equal(tagged(figma.currentPage).length, 0);
});

test("software views are drawn in Design only, and boards in FigJam only", async () => {
  const figjam = loadPlugin();
  await figjam.send({ type: "draw", itemId: "sv", data: view("task-path"), seq: 1 });
  assert.match(of(figjam.messages, "draw-failed")[0].message, /Figma Design/);
  assert.equal(tagged(figjam.figma.currentPage).length, 0);
  const d = design();
  await d.send({ type: "draw", itemId: "b", data: fixture("name-collision") });
  assert.match(of(d.messages, "error")[0].message, /FigJam/);
  assert.equal(tagged(d.figma.currentPage).length, 0);
});

test("removing the item removes its frame", async () => {
  const { figma, send } = design();
  await send({ type: "draw", itemId: "sv", data: view("task-path"), seq: 1 });
  await send({ type: "remove-item-nodes", itemId: "sv" });
  assert.equal(tagged(figma.currentPage).length, 0);
});
