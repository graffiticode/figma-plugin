// The UI's watch loop, kept free of the DOM so the tests can drive it (test/watch.test.mjs).
// scripts/build-ui.mjs inlines it into dist/ui.html.
//
// Every watched item has its own state: one fetch at a time, its own last-drawn payload, its own
// error. A compile error, or a failed fetch, for one item marks only that item and keeps its
// drawing; every item keeps being polled. A fetch that has not answered within `fetchTimeout` is
// aborted and counts as failed, so one request that never returns cannot stop an item's polling
// while the UI still says it is watching; its answer, if it ever comes, is ignored.
//
// Software views (L0189): each draw carries a sequence number, and the sandbox answers `drawn`,
// `draw-failed` or `draw-superseded` for it. A payload counts as drawn only on `drawn`. A failed
// draw is retried on later polls with the same payload, backing off to one retry a minute.
//
// Frames (L0189 R1): with a frame source (`io.fetchFrame`), an item found to be a software view
// is watched per frame. The sandbox lists the item's frames on the page (`frames`: their UUIDs,
// a copy already given its own), each frame is fetched with `softwareFrame` (the display computed
// for its view, revision and display version), drawn when its display changed, and acknowledged
// with exactly the values it was fetched with: after `drawn` (with the frame's node id, the file
// key and any pins of boxes the user moved), after `draw-failed` (with the error), and when only
// the display version moved on and the canvas needs no update. An acknowledgment that fails is
// sent again on the next poll. Between draws, each poll asks the sandbox for moved boxes
// (`moves`) and reports new ones. A fetch error (no accepted revision, baseline unavailable)
// keeps the last drawing.
// Boards (FigJam) keep their earlier handling: the payload is recorded when sent, and a renderer
// error stops the watch (handled by ui.html).
(function (root) {
  const RETRY_BASE = 3000;
  const RETRY_MAX = 60000;
  const FETCH_TIMEOUT = 20000;

  function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
  }

  // Compile/stored responses use the standard { data, errors } envelope, and the compiler may
  // additionally wrap the value in a `_` node. Both wrappers can nest in either order, so peel
  // them until an unwrapped value remains, collecting any errors seen along the way. A payload
  // with neither wrapper (legacy raw value) is used as the data model.
  function unwrapEnvelope(resp) {
    let value = resp;
    const errors = [];
    for (let i = 0; i < 10 && isPlainObject(value); i++) {
      // A renderable value is never a wrapper, even if it carries a `data` field of its own.
      if (typeof value.type === 'string') break;
      if ('data' in value || 'errors' in value) {
        if (Array.isArray(value.errors)) errors.push(...value.errors);
        value = value.data;
        continue;
      }
      if ('_' in value && Object.keys(value).length === 1) {
        value = value._;
        continue;
      }
      break;
    }
    return { data: value, errors };
  }

  function isSoftwareView(data) {
    return isPlainObject(data) && data.type === 'software-view' && data.version === 1;
  }

  const backoff = (count) => Math.min(RETRY_BASE * Math.pow(2, count - 1), RETRY_MAX);

  /**
   * post(msg): sends a message to the sandbox. now(): the time in ms.
   * report(itemId, kind, text): kind is 'ok', 'error' or 'info'.
   * fetchTimeout: ms before an item's fetch is given up. setTimer/clearTimer: the timer functions
   * (the globals by default).
   */
  const stampKey = (s) => s.viewId + ' ' + s.taskId + ' ' + s.displayVersion;

  /**
   * post(msg): sends a message to the sandbox. now(): the time in ms.
   * report(itemId, kind, text): kind is 'ok', 'error' or 'info'.
   * fetchTimeout: ms before an item's fetch is given up. setTimer/clearTimer: the timer functions
   * (the globals by default).
   *
   * poll(itemIds, io) and pollItem(itemId, io) take either fetchItem(itemId, signal) (items only)
   * or { fetchItem, fetchFrame(itemId, frameId, signal), acknowledge(itemId, frameId, ack) }.
   */
  function createWatcher({ post, now, report, fetchTimeout = FETCH_TIMEOUT, setTimer, clearTimer }) {
    const startTimer = setTimer || ((fn, ms) => setTimeout(fn, ms));
    const stopTimer = clearTimer || ((t) => clearTimeout(t));
    const states = {};
    const frames = {};
    const replies = {};
    let seq = 0;
    let reqs = 0;
    let lastIo = null;
    const stateOf = (id) => (states[id] = states[id] || { inFlight: false, drawnJson: null, legacyJson: null, pending: null, failed: null, mode: null });
    const frameOf = (itemId, frameId) => {
      const key = itemId + ' ' + frameId;
      return (frames[key] = frames[key] || { itemId, frameId, drawnJson: null, drawnStamp: null, acked: null, pending: null, failed: null, moves: null });
    };
    const ioOf = (io) => (typeof io === 'function' ? { fetchItem: io } : io || {});

    /** One fetched (or fixture) response for an item, whatever it holds. */
    function handleResponse(itemId, raw, options) {
      const st = stateOf(itemId);
      const { data, errors } = unwrapEnvelope(raw);
      if (errors.length > 0) {
        const first = errors[0];
        const message = (first && (first.message || first.str)) || 'Compile error';
        report(itemId, 'error', itemId + ': ' + message + ' (keeping the last drawing; still watching)');
        return 'compile-error';
      }
      const json = JSON.stringify(data);
      if (!isSoftwareView(data)) {
        if (json === st.legacyJson) return 'unchanged';
        st.legacyJson = json;
        post({ type: 'draw', data, itemId });
        return 'sent';
      }
      if (options && options.frames) {
        st.mode = 'frames';
        return 'frames';
      }
      if (json === st.drawnJson && !st.pending) return 'unchanged';
      if (st.pending && st.pending.json === json) return 'in-flight';
      if (st.failed && st.failed.json === json && now() < st.failed.retryAt) return 'backing-off';
      seq += 1;
      st.pending = { seq, json };
      post({ type: 'draw', data, itemId, seq });
      return 'sent';
    }

    /** A request to the sandbox, answered by a `reply` with the same `reqId`. */
    function request(msg) {
      reqs += 1;
      const reqId = reqs;
      return new Promise((resolve) => {
        replies[reqId] = resolve;
        post({ ...msg, reqId });
      });
    }

    /**
     * fetch(signal), with a time limit: rejects after `fetchTimeout`, aborting the request
     * through `signal` where AbortController exists.
     */
    function within(fetch) {
      const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = startTimer(() => {
          // Rejected before the abort, so the race reports the timeout, not the abort's error.
          reject(new Error('no answer within ' + Math.round(fetchTimeout / 1000) + 's'));
          if (ctl) ctl.abort();
        }, fetchTimeout);
      });
      const fetched = Promise.resolve().then(() => fetch(ctl ? ctl.signal : undefined));
      fetched.catch(() => {}); // a late failure after the timeout is not unhandled
      return Promise.race([fetched, timeout]).finally(() => stopTimer(timer));
    }

    /** Acknowledges what a frame shows; a failure is sent again on the next poll. */
    async function acknowledge(fs, stamp, extra) {
      const io = lastIo;
      if (!io || !io.acknowledge) return false;
      const key = stampKey(stamp) + (extra.error ? ' !' + extra.error : '');
      try {
        await within(() => io.acknowledge(fs.itemId, fs.frameId, { ...stamp, error: extra.error || null, fileKey: extra.fileKey || null, nodeId: extra.nodeId || null, pins: extra.pins && Object.keys(extra.pins).length ? extra.pins : null }));
        fs.acked = key;
        return true;
      } catch (err) {
        fs.acked = null;
        report(fs.itemId, 'error', fs.itemId + ': could not report the drawing (' + (err && err.message ? err.message : String(err)) + '); trying again');
        return false;
      }
    }

    /** Polls one frame of a software-view item. */
    async function pollFrame(itemId, frameId, io) {
      const fs = frameOf(itemId, frameId);
      let resp;
      try {
        resp = await within((signal) => io.fetchFrame(itemId, frameId, signal));
      } catch (err) {
        report(itemId, 'error', itemId + ': ' + (err && err.message ? err.message : String(err)) + ' (still watching)');
        return 'fetch-error';
      }
      if (resp.error) {
        report(itemId, 'error', itemId + ': ' + frameError(resp.error) + ' (keeping the last drawing; still watching)');
        return 'frame-error';
      }
      const { data } = unwrapEnvelope(typeof resp.data === 'string' ? JSON.parse(resp.data) : resp.data);
      const stamp = { viewId: resp.viewId, taskId: resp.taskId, displayVersion: resp.displayVersion };
      const json = JSON.stringify(data);
      if (fs.pending && fs.pending.json === json) {
        fs.pending.stamp = stamp;
        return 'in-flight';
      }
      if (json === fs.drawnJson && !fs.pending) {
        // The canvas already shows this display: only what it is acknowledged as, and the user's
        // moves, may be news.
        fs.drawnStamp = stamp;
        const moved = await within(() => request({ type: 'moves', itemId, frameId }));
        const pins = moved && moved.pins ? moved.pins : {};
        const pinsJson = JSON.stringify(pins);
        const news = Object.keys(pins).length > 0 && pinsJson !== fs.moves;
        if (fs.acked !== stampKey(stamp) || news) {
          const ok = await acknowledge(fs, stamp, { pins: news ? pins : null, nodeId: moved && moved.nodeId, fileKey: moved && moved.fileKey });
          if (ok && news) fs.moves = pinsJson;
          return news ? 'moved' : 'acknowledged';
        }
        return 'unchanged';
      }
      if (fs.failed && fs.failed.json === json && now() < fs.failed.retryAt) return 'backing-off';
      seq += 1;
      fs.pending = { seq, json, stamp };
      post({ type: 'draw', data, itemId, frameId, seq });
      return 'sent';
    }

    /** Polls one item, unless a fetch for it is already in flight. */
    async function pollItem(itemId, ioIn) {
      const io = ioOf(ioIn);
      lastIo = io;
      const st = stateOf(itemId);
      if (st.inFlight) return 'skipped';
      st.inFlight = true;
      try {
        let listed = null;
        if (io.fetchFrame && !st.mode) {
          // Frames already on the page say what the item is, whatever its current revision.
          listed = await within(() => request({ type: 'frames', itemId }));
          if (listed.existing) st.mode = 'frames';
        }
        if (st.mode !== 'frames') {
          const result = handleResponse(itemId, await within((signal) => io.fetchItem(itemId, signal)), { frames: !!io.fetchFrame });
          if (result !== 'frames') return result;
          listed = null;
        }
        if (!listed) listed = await within(() => request({ type: 'frames', itemId }));
        const results = [];
        for (const frameId of listed.frameIds) results.push(await pollFrame(itemId, frameId, io));
        for (const key of Object.keys(frames)) {
          if (frames[key].itemId === itemId && !listed.frameIds.includes(frames[key].frameId)) delete frames[key];
        }
        return results.length === 1 ? results[0] : results.join(',');
      } catch (err) {
        report(itemId, 'error', itemId + ': ' + (err && err.message ? err.message : String(err)) + ' (still watching)');
        return 'fetch-error';
      } finally {
        st.inFlight = false;
      }
    }

    /** Polls every item, independently: one item's failure never stops another's. */
    function poll(itemIds, io) {
      return Promise.all(itemIds.map((id) => pollItem(id, io)));
    }

    /** A failed draw's retry time and report. */
    function failed(st, msg) {
      const count = (st.failed && st.failed.json === st.pending.json ? st.failed.count : 0) + 1;
      const wait = backoff(count);
      st.failed = { json: st.pending.json, count, retryAt: now() + wait };
      report(msg.itemId, 'error', msg.itemId + ': drawing failed (' + count + (count === 1 ? ' try' : ' tries') + '): ' +
        msg.message + '. Retrying in ' + Math.round(wait / 1000) + 's; the last drawing is kept.');
    }

    /** The sandbox's answer to a numbered draw or a request. Returns whether the message was one. */
    function onMessage(msg) {
      if (msg && msg.type === 'reply') {
        const resolve = replies[msg.reqId];
        delete replies[msg.reqId];
        if (resolve) resolve(msg);
        return true;
      }
      if (!msg || !['drawn', 'draw-failed', 'draw-superseded'].includes(msg.type)) return false;
      if (msg.frameId && frames[msg.itemId + ' ' + msg.frameId]) {
        const fs = frames[msg.itemId + ' ' + msg.frameId];
        if (!fs.pending || fs.pending.seq !== msg.seq) return true; // an older draw: superseded
        const { stamp } = fs.pending;
        if (msg.type === 'drawn') {
          fs.drawnJson = fs.pending.json;
          fs.drawnStamp = stamp;
          fs.pending = null;
          fs.failed = null;
          report(msg.itemId, 'ok', 'Drew ' + msg.count + ' from ' + msg.itemId);
          const pins = msg.pins && Object.keys(msg.pins).length ? msg.pins : null;
          // Moves count as reported once an acknowledgment carrying them gets through.
          acknowledge(fs, stamp, { nodeId: msg.nodeId, fileKey: msg.fileKey, pins }).then((ok) => {
            if (ok && pins) fs.moves = JSON.stringify(pins);
          });
        } else if (msg.type === 'draw-failed') {
          failed(fs, msg);
          fs.pending = null;
          acknowledge(fs, stamp, { error: msg.message });
        } else {
          fs.pending = null;
        }
        return true;
      }
      const st = stateOf(msg.itemId);
      if (!st.pending || st.pending.seq !== msg.seq) return true; // an older draw: superseded
      if (msg.type === 'drawn') {
        st.drawnJson = st.pending.json;
        st.pending = null;
        st.failed = null;
        report(msg.itemId, 'ok', 'Drew ' + msg.count + ' from ' + msg.itemId);
      } else if (msg.type === 'draw-failed') {
        failed(st, msg);
        st.pending = null;
      } else {
        st.pending = null;
      }
      return true;
    }

    /** Watching again redraws everything; forgetting an item drops its state. */
    function reset() {
      for (const id of Object.keys(states)) {
        states[id].drawnJson = null;
        states[id].legacyJson = null;
        states[id].failed = null;
      }
      for (const key of Object.keys(frames)) {
        frames[key].drawnJson = null;
        frames[key].acked = null;
        frames[key].failed = null;
        frames[key].moves = null;
      }
    }
    function forget(itemId) {
      delete states[itemId];
      for (const key of Object.keys(frames)) if (frames[key].itemId === itemId) delete frames[key];
    }

    return {
      handleResponse, poll, pollItem, onMessage, reset, forget,
      state: (id) => states[id],
      frame: (itemId, frameId) => frames[itemId + ' ' + frameId],
    };
  }

  /** What a frame fetch's error means to the user. */
  function frameError(code) {
    return ({
      'no-accepted-revision': 'no revision has compiled yet',
      'baseline-unavailable': 'the baseline chosen for this frame is no longer available; reset it in the form',
      'display-rejected': 'the view settings were rejected',
      'display-unavailable': 'the display could not be computed',
    })[code] || code;
  }

  root.unwrapEnvelope = unwrapEnvelope;
  root.createWatcher = createWatcher;
})(typeof globalThis !== 'undefined' ? globalThis : this);
