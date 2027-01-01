// L0189 R1 frames: the watch loop (src/watch.js) in frame mode against the built sandbox, with an
// in-memory stand-in for the app's frame records (graffiticode-app packages/core/src/software-frames.ts:
// display version = settings + acceptance seq; an ack's pins are merged, bumping settings, only
// while its display version is current). Brief checks 1, 3 and 4, plan decision 3 (duplicates).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { fixture, loadPlugin } from "./figma-mock.mjs";

const context = { AbortController };
vm.runInNewContext(readFileSync(new URL("../src/watch.js", import.meta.url), "utf8"), context);
const { createWatcher } = context;

const display = (name) => fixture(`software/${name}`).data;
const svFrames = (page, itemId) =>
  page.children.filter((n) => n.type === "FRAME" && n.getPluginData("itemId") === itemId && n.getPluginData("kind") === "software-view");
const byNode = (root, id) => root.findAll((n) => n.getPluginData("nodeId") === id);
const plain = (v) => JSON.parse(JSON.stringify(v));
const frameIdOf = (f) => f.getSharedPluginData("graffiticode", "frameId");

/** The app's side: one item, its frame records, and what each display shows. */
function server({ show = () => "task-path-display" } = {}) {
  const s = {
    taskId: "T1",
    seq: 1,
    records: {},
    acks: [],
    fetches: [],
    failAck: 0,
    error: null,
    show,
    record(frameId) {
      return (s.records[frameId] = s.records[frameId] || { viewId: "default", settings: 0, pins: {} });
    },
    version: (frameId) => s.record(frameId).settings + s.seq,
    async fetchItem() { return { data: display("task-path-display") }; },
    async fetchFrame(itemId, frameId) {
      s.fetches.push(frameId);
      const r = s.record(frameId);
      const out = { viewId: r.viewId, taskId: s.taskId, displayVersion: s.version(frameId), state: "pending" };
      if (s.error) return { ...out, data: null, error: s.error };
      return { ...out, data: JSON.stringify(display(s.show(r))), error: null };
    },
    async acknowledge(itemId, frameId, ack) {
      if (s.failAck > 0) { s.failAck--; throw new Error("Failed to fetch"); }
      s.acks.push({ frameId, ...ack });
      const r = s.record(frameId);
      if (ack.pins && ack.displayVersion === s.version(frameId)) {
        const merged = { ...r.pins, ...ack.pins };
        if (JSON.stringify(merged) !== JSON.stringify(r.pins)) { r.pins = merged; r.settings += 1; }
      }
      return { state: "current", pinsApplied: false };
    },
  };
  return s;
}

/** A watcher wired to a Design sandbox (or a reopened one) and to the server. */
function harness(srv, reopen) {
  const plugin = loadPlugin(reopen ? { reopen } : { editorType: "figma" });
  const sent = [];
  let pending = Promise.resolve();
  const watcher = createWatcher({
    setTimer: () => 0,
    clearTimer: () => {},
    now: () => 0,
    report: () => {},
    post: (msg) => {
      sent.push(msg);
      pending = pending.then(async () => {
        const from = plugin.messages.length;
        await plugin.send(msg);
        for (const m of plugin.messages.slice(from)) watcher.onMessage(m);
      });
    },
  });
  const io = { fetchItem: srv.fetchItem, fetchFrame: srv.fetchFrame, acknowledge: srv.acknowledge };
  // A poll, then the draws it sent, then the acknowledgments those sent.
  const poll = async () => {
    const r = await watcher.poll(["sv"], io);
    await pending;
    await new Promise((res) => setTimeout(res, 0));
    return [...r];
  };
  return { plugin, watcher, sent, poll, draws: () => sent.filter((m) => m.type === "draw") };
}

test("a first watch binds a frame: drawn, tagged with its UUID, acknowledged with exactly what was served", async () => {
  const srv = server();
  const h = harness(srv);
  assert.deepEqual(await h.poll(), ["sent"]);
  const [frame] = svFrames(h.plugin.figma.currentPage, "sv");
  const frameId = frameIdOf(frame);
  assert.match(frameId, /^[0-9a-f-]{36}$/);
  assert.equal(frame.getSharedPluginData("graffiticode", "boundNodeId"), frame.id);
  assert.deepEqual(srv.fetches, [frameId]);
  assert.deepEqual(srv.acks, [{ frameId, viewId: "default", taskId: "T1", displayVersion: 1, error: null, fileKey: null, nodeId: frame.id, pins: null }]);
  // Nothing changed: no draw, no acknowledgment.
  assert.deepEqual(await h.poll(), ["unchanged"]);
  assert.equal(h.draws().length, 1);
  assert.equal(srv.acks.length, 1);
});

test("a new display version with the same display is acknowledged without touching the canvas", async () => {
  const srv = server();
  const h = harness(srv);
  await h.poll();
  srv.record(Object.keys(srv.records)[0]).settings += 1; // e.g. the form switched views and back
  assert.deepEqual(await h.poll(), ["acknowledged"]);
  assert.equal(h.draws().length, 1);
  assert.equal(srv.acks.at(-1).displayVersion, 2);
  assert.deepEqual(await h.poll(), ["unchanged"]);
});

test("an acknowledgment that fails is sent again on the next poll, without a redraw", async () => {
  const srv = server();
  srv.failAck = 1;
  const h = harness(srv);
  await h.poll();
  assert.equal(srv.acks.length, 0);
  assert.deepEqual(await h.poll(), ["acknowledged"]);
  assert.equal(srv.acks.length, 1);
  assert.equal(h.draws().length, 1);
});

test("check 3: a moved, annotated module is pinned; refreshes and a reopen keep its place and note, with no duplicates", async () => {
  const srv = server({ show: (r) => (r.pins.storage ? "task-path-pinned" : "task-path-display") });
  const h = harness(srv);
  await h.poll();
  const page = h.plugin.figma.currentPage;
  const [frame] = svFrames(page, "sv");
  const [storage] = byNode(frame, "storage");
  // The user drags the module and writes a note on it, and another in the frame.
  storage.x = 920;
  storage.y = 400;
  const note = h.plugin.figma.createText();
  note.characters = "owns task state";
  storage.appendChild(note);
  const loose = h.plugin.figma.createText();
  loose.characters = "ask about retries";
  frame.appendChild(loose);
  // The next poll reports the move, and only the move.
  assert.deepEqual(await h.poll(), ["moved"]);
  assert.deepEqual(plain(srv.acks.at(-1).pins), { storage: [920, 400] });
  // The app lays out around the pin: the redraw puts the box where the user did, and reports nothing.
  assert.deepEqual(await h.poll(), ["sent"]);
  assert.equal(srv.acks.at(-1).pins, null);
  assert.deepEqual([storage.x, storage.y], [920, 400]);
  assert.deepEqual(await h.poll(), ["unchanged"]);
  assert.deepEqual(await h.poll(), ["unchanged"]);
  // Close the plugin and open it again on the same file.
  const again = harness(srv, h.plugin);
  assert.deepEqual(await again.poll(), ["sent"]);
  assert.deepEqual(svFrames(page, "sv"), [frame]);
  assert.equal(byNode(frame, "storage")[0], storage);
  assert.deepEqual([storage.x, storage.y], [920, 400]);
  assert.equal(note.parent, storage);
  assert.equal(loose.parent, frame);
  for (const b of display("task-path-pinned").layout.boxes) assert.equal(byNode(frame, b.id).length, 1, b.id);
  assert.equal(srv.acks.at(-1).pins, null);
  assert.equal(new Set(srv.acks.map((a) => a.frameId)).size, 1);
});

test("a move made while a new display arrives keeps the user's place and is reported with the draw", async () => {
  let name = "task-path-display";
  const srv = server({ show: (r) => (r.pins.storage ? "task-path-pinned" : name) });
  const h = harness(srv);
  await h.poll();
  const [frame] = svFrames(h.plugin.figma.currentPage, "sv");
  const [api] = byNode(frame, "api");
  api.x = 60;
  api.y = 700;
  name = "task-path-open-storage";
  srv.seq += 1;
  assert.deepEqual(await h.poll(), ["sent"]);
  assert.deepEqual([api.x, api.y], [60, 700]);
  assert.deepEqual(plain(srv.acks.at(-1).pins), { api: [60, 700] });
});

test("check 1: a function moved between modules keeps its node and its calls' ids", async () => {
  let name = "task-path-open-storage";
  const srv = server({ show: () => name });
  const h = harness(srv);
  await h.poll();
  const [frame] = svFrames(h.plugin.figma.currentPage, "sv");
  const [fn] = byNode(frame, "save-state");
  name = "task-path-moved-display";
  srv.seq += 1;
  await h.poll();
  assert.equal(byNode(frame, "save-state")[0], fn);
  assert.equal(fn.parent.getPluginData("nodeId"), "store");
  const d = display("task-path-moved-display");
  for (const r of d.layout.routes) {
    const [v] = byNode(frame, r.edge);
    assert.deepEqual(JSON.parse(v.getPluginData("calls")), d.view.edges.find((e) => e.id === r.edge).calls);
  }
});

test("check 4: collapsing a module removes its function boxes only, and keeps the user's note from inside one", async () => {
  let name = "task-path-open-storage";
  const srv = server({ show: () => name });
  const h = harness(srv);
  await h.poll();
  const page = h.plugin.figma.currentPage;
  const [frame] = svFrames(page, "sv");
  const [fn] = byNode(frame, "save-state");
  const note = h.plugin.figma.createText();
  note.characters = "see retry path";
  fn.appendChild(note);
  note.x = 5;
  note.y = 6;
  const where = note.absoluteBoundingBox;
  name = "task-path-display";
  srv.seq += 1;
  await h.poll();
  assert.ok(fn.removed);
  assert.equal(byNode(frame, "save-state").length, 0);
  assert.equal(note.parent, frame);
  assert.deepEqual([note.absoluteBoundingBox.x, note.absoluteBoundingBox.y], [where.x, where.y]);
  const boxes = frame.findAll((n) => n.type === "FRAME" && n.getPluginData("itemId") === "sv").map((n) => n.getPluginData("nodeId")).sort();
  assert.deepEqual(boxes, display("task-path-display").layout.boxes.map((b) => b.id).sort());
});

test("a duplicated frame gets its own UUID and record, and both frames are watched", async () => {
  const srv = server();
  const h = harness(srv);
  await h.poll();
  const page = h.plugin.figma.currentPage;
  const [original] = svFrames(page, "sv");
  const copy = original.clone();
  copy.x += 2000;
  const r = await h.poll();
  assert.deepEqual(r, ["unchanged,sent"]);
  assert.notEqual(frameIdOf(copy), frameIdOf(original));
  assert.equal(copy.getSharedPluginData("graffiticode", "boundNodeId"), copy.id);
  assert.deepEqual(Object.keys(srv.records).sort(), [frameIdOf(original), frameIdOf(copy)].sort());
  const last = srv.acks.at(-1);
  assert.equal(last.frameId, frameIdOf(copy));
  assert.equal(last.nodeId, copy.id);
  assert.equal(svFrames(page, "sv").length, 2);
});

test("a frame fetch error keeps the drawing and is not acknowledged", async () => {
  const srv = server();
  const h = harness(srv);
  await h.poll();
  srv.error = "baseline-unavailable";
  srv.seq += 1;
  assert.deepEqual(await h.poll(), ["frame-error"]);
  assert.equal(h.draws().length, 1);
  assert.equal(srv.acks.length, 1);
});

test("a failed draw is acknowledged with its error, and the frame is left as it was", async () => {
  let name = "task-path-display";
  const srv = server({ show: () => name });
  const h = harness(srv);
  await h.poll();
  const [frame] = svFrames(h.plugin.figma.currentPage, "sv");
  const before = frame.findAll(() => true);
  const props = [frame.name, frame.width, frame.height, frame.x, frame.y];
  const { figma } = h.plugin;
  const createFrame = figma.createFrame;
  figma.createFrame = () => { throw new Error("injected failure"); };
  name = "task-path-open-storage";
  srv.seq += 1;
  await h.poll();
  figma.createFrame = createFrame;
  assert.match(srv.acks.at(-1).error, /injected failure/);
  assert.equal(srv.acks.at(-1).displayVersion, 2);
  assert.deepEqual(frame.findAll(() => true), before);
  assert.deepEqual([frame.name, frame.width, frame.height, frame.x, frame.y], props);
});

test("a move whose acknowledgment fails is reported again on the next poll", async () => {
  const srv = server();
  const h = harness(srv);
  await h.poll();
  const [frame] = svFrames(h.plugin.figma.currentPage, "sv");
  const [storage] = byNode(frame, "storage");
  storage.x = 900;
  srv.failAck = 1;
  assert.deepEqual(await h.poll(), ["moved"]);
  assert.equal(srv.acks.length, 1);
  assert.deepEqual(await h.poll(), ["moved"]);
  assert.deepEqual(plain(srv.acks.at(-1).pins), { storage: [900, storage.y] });
});

test("a move reported with a draw whose acknowledgment fails is reported again", async () => {
  let name = "task-path-display";
  const srv = server({ show: () => name });
  const h = harness(srv);
  await h.poll();
  const [frame] = svFrames(h.plugin.figma.currentPage, "sv");
  const [api] = byNode(frame, "api");
  api.y = 700;
  name = "task-path-open-storage";
  srv.seq += 1;
  srv.failAck = 1;
  await h.poll();
  assert.equal(srv.acks.length, 1);
  assert.deepEqual(await h.poll(), ["moved"]);
  assert.deepEqual(plain(srv.acks.at(-1).pins), { api: [api.x, 700] });
  assert.equal(srv.acks.at(-1).displayVersion, 2);
});

test("a frame drawn before frames were bound (R0) is adopted once: a UUID, its texts rebuilt, nothing doubled", async () => {
  const srv = server();
  const h = harness(srv);
  await h.poll();
  const page = h.plugin.figma.currentPage;
  const [frame] = svFrames(page, "sv");
  // As R0 left it: no binding, no reconcile mark, texts without parts.
  frame.sharedPluginData = {};
  delete frame.pluginData.reconciled;
  for (const t of frame.findAll((n) => n.type === "TEXT")) delete t.pluginData.part;
  const count = frame.findAll(() => true).length;
  const again = harness(srv, h.plugin);
  assert.deepEqual(await again.poll(), ["sent"]);
  assert.deepEqual(svFrames(page, "sv"), [frame]);
  assert.match(frameIdOf(frame), /^[0-9a-f-]{36}$/);
  assert.equal(frame.findAll(() => true).length, count);
  assert.equal(frame.findAll((n) => n.type === "TEXT" && !n.getPluginData("part")).length, 0);
});
