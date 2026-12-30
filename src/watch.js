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
  function createWatcher({ post, now, report, fetchTimeout = FETCH_TIMEOUT, setTimer, clearTimer }) {
    const startTimer = setTimer || ((fn, ms) => setTimeout(fn, ms));
    const stopTimer = clearTimer || ((t) => clearTimeout(t));
    const states = {};
    let seq = 0;
    const stateOf = (id) => (states[id] = states[id] || { inFlight: false, drawnJson: null, legacyJson: null, pending: null, failed: null });

    /** One fetched (or fixture) response for an item, whatever it holds. */
    function handleResponse(itemId, raw) {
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
      if (json === st.drawnJson && !st.pending) return 'unchanged';
      if (st.pending && st.pending.json === json) return 'in-flight';
      if (st.failed && st.failed.json === json && now() < st.failed.retryAt) return 'backing-off';
      seq += 1;
      st.pending = { seq, json };
      post({ type: 'draw', data, itemId, seq });
      return 'sent';
    }

    /**
     * fetchItem(itemId, signal), with a time limit: rejects after `fetchTimeout`, aborting the
     * request through `signal` where AbortController exists.
     */
    function fetchWithin(itemId, fetchItem) {
      const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = startTimer(() => {
          // Rejected before the abort, so the race reports the timeout, not the abort's error.
          reject(new Error('no answer within ' + Math.round(fetchTimeout / 1000) + 's'));
          if (ctl) ctl.abort();
        }, fetchTimeout);
      });
      const fetched = Promise.resolve().then(() => fetchItem(itemId, ctl ? ctl.signal : undefined));
      fetched.catch(() => {}); // a late failure after the timeout is not unhandled
      return Promise.race([fetched, timeout]).finally(() => stopTimer(timer));
    }

    /** Polls one item, unless a fetch for it is already in flight. */
    async function pollItem(itemId, fetchItem) {
      const st = stateOf(itemId);
      if (st.inFlight) return 'skipped';
      st.inFlight = true;
      try {
        return handleResponse(itemId, await fetchWithin(itemId, fetchItem));
      } catch (err) {
        report(itemId, 'error', itemId + ': ' + (err && err.message ? err.message : String(err)) + ' (still watching)');
        return 'fetch-error';
      } finally {
        st.inFlight = false;
      }
    }

    /** Polls every item, independently: one item's failure never stops another's. */
    function poll(itemIds, fetchItem) {
      return Promise.all(itemIds.map((id) => pollItem(id, fetchItem)));
    }

    /** The sandbox's answer to a numbered draw. Returns whether the message was one. */
    function onMessage(msg) {
      if (!msg || !['drawn', 'draw-failed', 'draw-superseded'].includes(msg.type)) return false;
      const st = stateOf(msg.itemId);
      if (!st.pending || st.pending.seq !== msg.seq) return true; // an older draw: superseded
      if (msg.type === 'drawn') {
        st.drawnJson = st.pending.json;
        st.pending = null;
        st.failed = null;
        report(msg.itemId, 'ok', 'Drew ' + msg.count + ' from ' + msg.itemId);
      } else if (msg.type === 'draw-failed') {
        const count = (st.failed && st.failed.json === st.pending.json ? st.failed.count : 0) + 1;
        const wait = backoff(count);
        st.failed = { json: st.pending.json, count, retryAt: now() + wait };
        st.pending = null;
        report(msg.itemId, 'error', msg.itemId + ': drawing failed (' + count + (count === 1 ? ' try' : ' tries') + '): ' +
          msg.message + '. Retrying in ' + Math.round(wait / 1000) + 's; the last drawing is kept.');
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
    }
    function forget(itemId) {
      delete states[itemId];
    }

    return { handleResponse, poll, pollItem, onMessage, reset, forget, state: (id) => states[id] };
  }

  root.unwrapEnvelope = unwrapEnvelope;
  root.createWatcher = createWatcher;
})(typeof globalThis !== 'undefined' ? globalThis : this);
