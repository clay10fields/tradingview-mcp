/**
 * Chart-readiness probes.
 *
 * Two primitives:
 *   - `barsReady()` — single-shot probe, returns a state object describing
 *      whether the price series actually has loaded data. Cheap; safe to
 *      call as a guard before any data extraction.
 *   - `waitForChartReady()` — polls `barsReady()` until the chart has
 *      stable, matching, non-empty data, with optional symbol/resolution
 *      validation.
 *
 * History note (2026-04-26): the previous implementation polled
 * `document.querySelectorAll('[class*="bar"]').length` for "stability". That
 * matched any DOM element with "bar" in its class (toolbars, scrollbars,
 * sidebars), so it stabilised on UI chrome and never actually verified the
 * price series had loaded. Downstream calls to `data_get_ohlcv` then threw
 * "chart may still be loading" because `mainSeries().bars()` was empty even
 * though `waitForChartReady` reported success. The new version probes the
 * real bars data path so the readiness signal actually means something.
 */
import { evaluate, KNOWN_PATHS } from './connection.js';

const DEFAULT_TIMEOUT_MS = 12000;
const POLL_INTERVAL_MS = 250;
const STABLE_SAMPLES_REQUIRED = 3;

/**
 * Single-shot probe of the chart's price series.
 *
 * Returns:
 *   {
 *     ok: boolean,                // true iff bars exist and look valid
 *     reason: string|null,        // why ok is false ('no_api', 'no_bars', 'empty_bars', etc.)
 *     symbol: string|null,        // chart's current symbol (raw, e.g. 'BINANCE:BTCUSDT')
 *     resolution: string|null,    // chart's current resolution (e.g. '60', 'D')
 *     totalBars: number,          // bars().size()
 *     firstIndex: number|null,
 *     lastIndex: number|null,
 *     lastBarValid: boolean,      // bars.valueAt(lastIndex) returned a non-null tuple
 *     loadingSpinner: boolean,    // a TV loading spinner is currently visible
 *   }
 */
export async function barsReady() {
  const state = await evaluate(`
    (function() {
      var out = {
        ok: false, reason: null,
        symbol: null, resolution: null,
        totalBars: 0, firstIndex: null, lastIndex: null,
        lastBarValid: false, loadingSpinner: false,
      };
      try {
        var spinner = document.querySelector('[class*="loadingIndicator"]')
          || document.querySelector('[data-name="loading-indicator"]')
          || document.querySelector('[class*="chart-loading-screen"]');
        out.loadingSpinner = !!(spinner && spinner.offsetParent !== null);
      } catch(e) {}
      var api;
      try {
        api = ${KNOWN_PATHS.chartApi};
      } catch(e) {
        out.reason = 'no_api: ' + (e.message || 'undefined');
        return out;
      }
      if (!api) { out.reason = 'no_api'; return out; }
      try { out.symbol = api.symbol(); } catch(e) {}
      try { out.resolution = api.resolution(); } catch(e) {}
      var bars;
      try {
        bars = ${KNOWN_PATHS.mainSeriesBars};
      } catch(e) {
        out.reason = 'no_bars_accessor: ' + (e.message || 'undefined');
        return out;
      }
      if (!bars || typeof bars.lastIndex !== 'function' || typeof bars.firstIndex !== 'function') {
        out.reason = 'bars_accessor_missing_methods';
        return out;
      }
      try { out.totalBars = bars.size ? bars.size() : 0; } catch(e) {}
      try { out.firstIndex = bars.firstIndex(); } catch(e) {}
      try { out.lastIndex = bars.lastIndex(); } catch(e) {}
      if (out.firstIndex == null || out.lastIndex == null || out.lastIndex < out.firstIndex) {
        out.reason = 'empty_bars';
        return out;
      }
      try {
        var v = bars.valueAt(out.lastIndex);
        // valueAt returns [time, open, high, low, close, volume?] when bar exists
        out.lastBarValid = !!(v && v.length >= 5 && v[1] != null && v[4] != null);
      } catch(e) {
        out.reason = 'value_at_threw: ' + (e.message || 'unknown');
        return out;
      }
      if (!out.lastBarValid) { out.reason = 'last_bar_null'; return out; }
      out.ok = true;
      return out;
    })()
  `);
  return state || { ok: false, reason: 'eval_returned_null', totalBars: 0 };
}

/**
 * Compare a chart symbol against an expected ticker.
 *
 * TV's `chart.symbol()` returns the fully-qualified form ("BINANCE:BTCUSDT")
 * or the bare ticker depending on how the chart was loaded. We match
 * permissively in either direction so callers can pass either form.
 */
function symbolMatches(actual, expected) {
  if (!expected) return true;
  if (!actual) return false;
  const a = String(actual).toUpperCase();
  const e = String(expected).toUpperCase();
  return a.includes(e) || e.includes(a);
}

/**
 * Poll `barsReady()` until the chart has valid, stable data matching the
 * expected symbol/resolution.
 *
 * Preserves the legacy boolean return type so existing tool responses
 * (`chart_ready: <bool>`) keep their wire format. Callers that need
 * structured diagnostics should call `waitForBars()` instead, or call
 * `barsReady()` directly for a single-shot probe.
 *
 * @param {string|null} expectedSymbol  optional ticker (substring match either way)
 * @param {string|null} expectedTf      optional resolution ('60', 'D', etc.)
 * @param {number}      timeoutMs       max wait
 * @returns {Promise<boolean>}
 */
export async function waitForChartReady(expectedSymbol = null, expectedTf = null, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const r = await waitForBars(expectedSymbol, expectedTf, timeoutMs);
  return r.ready;
}

/**
 * Same poll loop as waitForChartReady, but returns the rich state.
 * Useful for getOhlcv-style callers that want to surface why readiness
 * timed out (no_api, empty_bars, symbol_mismatch, etc.).
 */
export async function waitForBars(expectedSymbol = null, expectedTf = null, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const start = Date.now();
  let lastTotal = -1;
  let stableSamples = 0;
  let lastState = null;
  let lastSymbolOk = false;
  let lastTfOk = false;

  while (Date.now() - start < timeoutMs) {
    const state = await barsReady();
    lastState = state;

    // Fail-fast on errors that won't fix themselves on a retry.
    if (state.reason && state.reason.startsWith('no_api')) {
      return { ready: false, state, elapsedMs: Date.now() - start, reason: state.reason };
    }

    const symbolOk = symbolMatches(state.symbol, expectedSymbol);
    const tfOk = !expectedTf || String(state.resolution || '') === String(expectedTf);
    lastSymbolOk = symbolOk;
    lastTfOk = tfOk;

    if (state.ok && symbolOk && tfOk && !state.loadingSpinner) {
      // Require two consecutive stable samples (bar count not changing)
      // before declaring ready — avoids racing a partial render where
      // bars[lastIndex] has just appeared but more are streaming in.
      if (state.totalBars === lastTotal && state.totalBars > 0) {
        stableSamples++;
        if (stableSamples >= STABLE_SAMPLES_REQUIRED) {
          return { ready: true, state, elapsedMs: Date.now() - start, reason: null };
        }
      } else {
        stableSamples = 0;
        lastTotal = state.totalBars;
      }
    } else {
      stableSamples = 0;
      lastTotal = state.totalBars;
    }

    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }

  // Build a useful timeout reason
  let reason = 'timeout';
  if (lastState) {
    if (!lastSymbolOk && expectedSymbol) reason = `symbol_mismatch: chart=${lastState.symbol} expected=${expectedSymbol}`;
    else if (!lastTfOk && expectedTf) reason = `tf_mismatch: chart=${lastState.resolution} expected=${expectedTf}`;
    else if (lastState.loadingSpinner) reason = 'still_loading_after_timeout';
    else if (lastState.reason) reason = `bars_not_ready: ${lastState.reason}`;
  }
  return { ready: false, state: lastState || { ok: false }, elapsedMs: Date.now() - start, reason };
}
