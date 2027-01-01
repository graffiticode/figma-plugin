// The UI's watch loop (src/watch.js), driven against the built sandbox: what each poll sends,
// how a numbered draw's answer is recorded, retries, and per-item errors.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { fixture, loadPlugin } from "./figma-mock.mjs";

const context = { AbortController };
vm.runInNewContext(readFileSync(new URL("../src/watch.js", import.meta.url), "utf8"), context);
const { createWatcher } = context;

const answer = (name) => fixture(`software/${name}`);
const frames = (page, itemId) =>
  page.children.filter((n) => n.type === "FRAME" && n.getPluginData("itemId") === itemId && n.getPluginData("kind") === "software-view");

/** A watcher whose draws go to a Design sandbox, and whose answers come back to it. */
function harness() {
  const plugin = loadPlugin({ editorType: "figma" });
  let time = 0;
  const reports = [];
  const sent = [];
  let pending = Promise.resolve();
  // Fake timers: a fetch's time limit runs out only when a test calls expire().
  const timers = new Map();
  let nextTimer = 0;
  const watcher = createWatcher({
    setTimer: (fn, ms) => { timers.set(++nextTimer, { fn, ms }); return nextTimer; },
    clearTimer: (id) => timers.delete(id),
    now: () => time,
    report: (itemId, kind, text) => reports.push({ itemId, kind, text }),
    post: (msg) => {
      sent.push(msg);
      pending = pending.then(async () => {
        const from = plugin.messages.length;
        await plugin.send(msg);
        for (const m of plugin.messages.slice(from)) watcher.onMessage(m);
      });
    },
  });
  const settle = () => pending;
  const expire = () => { const live = [...timers.values()]; timers.clear(); for (const t of live) t.fn(); };
  return { plugin, watcher, reports, sent, settle, timers, expire, advance: (ms) => (time += ms) };
}

test("a draw that fails once is retried on a later poll with the same data, after its backoff", async () => {
  const h = harness();
  const { figma } = h.plugin;
  const createFrame = figma.createFrame;
  let fail = true;
  figma.createFrame = function () {
    if (fail) { fail = false; throw new Error("transient"); }
    return createFrame.call(this);
  };
  const fetch = async () => answer("task-path");
  await h.watcher.poll(["sv"], fetch);
  await h.settle();
  assert.equal(frames(figma.currentPage, "sv").length, 0);
  assert.match(h.reports.at(-1).text, /drawing failed \(1 try\): transient\. Retrying in 3s/);
  // Within the backoff: not resent.
  h.advance(1000);
  await h.watcher.poll(["sv"], fetch);
  assert.equal(h.sent.length, 1);
  // After it: the same payload again, drawn.
  h.advance(2500);
  await h.watcher.poll(["sv"], fetch);
  await h.settle();
  assert.equal(h.sent.length, 2);
  assert.equal(frames(figma.currentPage, "sv").length, 1);
  assert.equal(h.reports.at(-1).kind, "ok");
  // Drawn: an unchanged payload is not sent again.
  await h.watcher.poll(["sv"], fetch);
  assert.equal(h.sent.length, 2);
});

test("retries back off to one a minute", async () => {
  const h = harness();
  h.plugin.figma.createFrame = () => { throw new Error("always"); };
  const fetch = async () => answer("task-path");
  const waits = [];
  for (let i = 0; i < 7; i++) {
    await h.watcher.poll(["sv"], fetch);
    await h.settle();
    waits.push(Number(h.reports.at(-1).text.match(/Retrying in (\d+)s/)[1]));
    h.advance(waits.at(-1) * 1000);
  }
  assert.deepEqual(waits, [3, 6, 12, 24, 48, 60, 60]);
  assert.match(h.reports.at(-1).text, /7 tries/);
});

test("a compile error marks only its item, keeps its drawing and the watch; the next valid payload draws", async () => {
  const h = harness();
  const { figma } = h.plugin;
  const responses = { a: [answer("task-path"), answer("invalid-dangling-call"), answer("task-path-moved")], b: [answer("collapsed"), answer("function-level"), answer("collapsed")] };
  const fetch = async (id) => responses[id].shift();
  await h.watcher.poll(["a", "b"], fetch);
  await h.settle();
  const [a1] = frames(figma.currentPage, "a");
  const [b1] = frames(figma.currentPage, "b");
  await h.watcher.poll(["a", "b"], fetch);
  await h.settle();
  // a: the error is reported for a, and its frame is untouched.
  assert.ok(h.reports.some((r) => r.itemId === "a" && r.kind === "error" && /missing/.test(r.text)));
  assert.deepEqual(frames(figma.currentPage, "a"), [a1]);
  // b kept updating (in place: the same frame, now at function level).
  const boxIds = (f) => f.findAll((n) => n.getPluginData("kind") === "function").map((n) => n.getPluginData("nodeId")).sort();
  assert.deepEqual(frames(figma.currentPage, "b"), [b1]);
  assert.deepEqual(boxIds(b1), answer("function-level").data.layout.boxes.map((b) => b.id).filter((id) => answer("function-level").data.nodes.find((n) => n.id === id).kind === "function").sort());
  await h.watcher.poll(["a", "b"], fetch);
  await h.settle();
  const [a3] = frames(figma.currentPage, "a");
  assert.equal(a3, a1);
  assert.equal(a3.findAll((n) => n.getPluginData("nodeId") === "save-state")[0].parent.getPluginData("nodeId"), "store");
});

test("a failed fetch for one item does not stop the others", async () => {
  const h = harness();
  const fetch = async (id) => { if (id === "a") throw new Error("Failed to fetch item data"); return answer("task-path"); };
  const results = await h.watcher.poll(["a", "b"], fetch);
  await h.settle();
  assert.deepEqual([...results], ["fetch-error", "sent"]);
  assert.equal(frames(h.plugin.figma.currentPage, "b").length, 1);
  assert.match(h.reports.find((r) => r.itemId === "a").text, /Failed to fetch item data \(still watching\)/);
});

test("no second fetch for an item while one is in flight", async () => {
  const h = harness();
  let release;
  let calls = 0;
  const fetch = () => { calls++; return new Promise((r) => (release = () => r(answer("task-path")))); };
  const first = h.watcher.pollItem("sv", fetch);
  assert.equal(await h.watcher.pollItem("sv", fetch), "skipped");
  release();
  assert.equal(await first, "sent");
  assert.equal(calls, 1);
});

test("a fixture goes through the same handler: an error envelope, then a valid one, recovers", async () => {
  const h = harness();
  assert.equal(h.watcher.handleResponse("fixture:demo", answer("invalid-dangling-call")), "compile-error");
  assert.equal(h.watcher.handleResponse("fixture:demo", answer("task-path")), "sent");
  await h.settle();
  assert.equal(frames(h.plugin.figma.currentPage, "fixture:demo").length, 1);
});

test("boards keep their earlier handling: recorded when sent, drawn in FigJam", async () => {
  const plugin = loadPlugin();
  const sent = [];
  const watcher = createWatcher({ now: () => 0, report: () => {}, post: (m) => sent.push(m) });
  const board = { data: fixture("name-collision") };
  assert.equal(watcher.handleResponse("x", board), "sent");
  assert.equal(watcher.handleResponse("x", board), "unchanged");
  assert.equal(sent[0].seq, undefined);
  await plugin.send(sent[0]);
  assert.equal(plugin.messages.filter((m) => m.type === "draw-complete").length, 1);
});

test("the release UI has no fixture loader; the dev UI has one", () => {
  const release = readFileSync(new URL("../dist/ui.html", import.meta.url), "utf8");
  assert.doesNotMatch(release, /Load fixture|fixture-load|DEV:start/);
  assert.match(release, /const DEV = false;/);
  assert.match(release, /function createWatcher/);
  assert.doesNotMatch(release, /@include/);
  const dir = mkdtempSync(join(tmpdir(), "figma-ui-"));
  try {
    const out = join(dir, "ui.html");
    execFileSync("node", [new URL("../scripts/build-ui.mjs", import.meta.url).pathname, "--dev", "--out", out]);
    const dev = readFileSync(out, "utf8");
    assert.match(dev, /Load fixture/);
    assert.match(dev, /const DEV = true;/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a fetch that never answers is given up after 20s: the item is polled again and draws", async () => {
  const h = harness();
  let signal;
  const hung = h.watcher.pollItem("sv", (_id, s) => { signal = s; return new Promise(() => {}); });
  assert.equal([...h.timers.values()][0].ms, 20000);
  h.expire();
  assert.equal(await hung, "fetch-error");
  assert.ok(signal.aborted, "the hung request is aborted");
  assert.match(h.reports.at(-1).text, /sv: no answer within 20s \(still watching\)/);
  assert.equal(await h.watcher.pollItem("sv", async () => answer("task-path")), "sent");
  await h.settle();
  assert.equal(frames(h.plugin.figma.currentPage, "sv").length, 1);
});

test("an answer that comes after the time limit is ignored", async () => {
  const h = harness();
  let late;
  const hung = h.watcher.pollItem("sv", () => new Promise((r) => (late = r)));
  h.expire();
  assert.equal(await hung, "fetch-error");
  late(answer("task-path"));
  await new Promise((r) => setImmediate(r));
  await h.settle();
  assert.equal(h.sent.length, 0);
  assert.equal(frames(h.plugin.figma.currentPage, "sv").length, 0);
});

test("a fetch that answers in time clears its time limit", async () => {
  const h = harness();
  assert.equal(await h.watcher.pollItem("sv", async () => answer("task-path")), "sent");
  assert.equal(await h.watcher.pollItem("other", async () => { throw new Error("offline"); }), "fetch-error");
  assert.equal(h.timers.size, 0);
});
