'use strict';

// Evidence-based tick clock.
//
// The game reports a tick counter, not a timestamp. Projection no longer trusts
// a fixed "50ms per tick from the business-day start" (that assumption drifts by
// tens of minutes per day and breaks by hours whenever the server restarts
// mid-day). When historical rows have to be re-dated, the only trustworthy
// source is the observations themselves: every stored version carries
// `(server_tick, observed_at)`, so the mapping from tick to wall clock can be
// interpolated from that evidence instead of assumed.

const { TICK_MS } = require('./snapshot');

const MIN_TICK_MS = 30;
const MAX_TICK_MS = 120;

function clampTickMs(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms)) return TICK_MS;
  return Math.min(MAX_TICK_MS, Math.max(MIN_TICK_MS, ms));
}

function runKey(serverDay, resetGeneration) {
  return `${String(serverDay)}/${Number(resetGeneration) || 0}`;
}

function createTickClock() {
  const runs = new Map();

  function ensureRun(serverDay, resetGeneration) {
    const key = runKey(serverDay, resetGeneration);
    let run = runs.get(key);
    if (!run) {
      run = { key, serverDay: String(serverDay), resetGeneration: Number(resetGeneration) || 0, points: [], sorted: false };
      runs.set(key, run);
    }
    return run;
  }

  function sortRun(run) {
    if (run.sorted) return run;
    run.points.sort((left, right) => left.tick - right.tick || left.ms - right.ms);
    // A repeated tick was observed more than once (the game republishes the same
    // snapshot). The earliest observation is the closest reading of when that
    // tick happened, so that is the one the interpolation uses.
    const deduped = [];
    for (const point of run.points) {
      const previous = deduped[deduped.length - 1];
      if (previous && previous.tick === point.tick) continue;
      deduped.push(point);
    }
    run.points = deduped;
    run.sorted = true;
    return run;
  }

  function slopeBetween(left, right) {
    if (!left || !right || right.tick === left.tick) return TICK_MS;
    return clampTickMs((right.ms - left.ms) / (right.tick - left.tick));
  }

  function tickMsFor(run, tick) {
    const points = sortRun(run).points;
    if (points.length < 2) return TICK_MS;
    if (tick <= points[0].tick) return slopeBetween(points[0], points[1]);
    if (tick >= points[points.length - 1].tick) return slopeBetween(points[points.length - 2], points[points.length - 1]);
    let low = 0;
    let high = points.length - 1;
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if (points[middle].tick <= tick) low = middle;
      else high = middle;
    }
    return slopeBetween(points[low], points[high]);
  }

  const clock = {
    add(point = {}) {
      const serverDay = point.serverDay === undefined || point.serverDay === null ? null : String(point.serverDay);
      const tick = Number(point.tick);
      const ms = Number(point.observedAtMs);
      if (!serverDay || !Number.isFinite(tick) || !Number.isFinite(ms)) return null;
      const run = ensureRun(serverDay, point.resetGeneration);
      run.points.push({ tick, ms });
      run.sorted = false;
      return run.key;
    },

    run(serverDay, resetGeneration) {
      return runs.get(runKey(serverDay, resetGeneration)) || null;
    },

    // Wall-clock instant of `tick` inside one run. Interpolates between the two
    // bracketing observations and extrapolates with the local rate outside them.
    at(serverDay, resetGeneration, tick) {
      const run = clock.run(serverDay, resetGeneration);
      if (!run) return null;
      const value = Number(tick);
      if (!Number.isFinite(value)) return null;
      const points = sortRun(run).points;
      if (points.length === 0) return null;
      if (points.length === 1) return { ms: points[0].ms + ((value - points[0].tick) * TICK_MS), tickMs: TICK_MS, exact: value === points[0].tick };
      const first = points[0];
      const last = points[points.length - 1];
      if (value <= first.tick) {
        const tickMs = slopeBetween(first, points[1]);
        return { ms: first.ms - ((first.tick - value) * tickMs), tickMs, exact: value === first.tick };
      }
      if (value >= last.tick) {
        const tickMs = slopeBetween(points[points.length - 2], last);
        return { ms: last.ms + ((value - last.tick) * tickMs), tickMs, exact: value === last.tick };
      }
      let low = 0;
      let high = points.length - 1;
      while (high - low > 1) {
        const middle = (low + high) >> 1;
        if (points[middle].tick <= value) low = middle;
        else high = middle;
      }
      const left = points[low];
      const right = points[high];
      const tickMs = slopeBetween(left, right);
      return { ms: left.ms + ((value - left.tick) * tickMs), tickMs, exact: value === left.tick };
    },

    // The run that was live at `observedAtMs`: the last run whose first
    // observation is not later than that instant.
    runAt(observedAtMs) {
      const at = Number(observedAtMs);
      if (!Number.isFinite(at)) return null;
      let best = null;
      for (const run of runs.values()) {
        const points = sortRun(run).points;
        if (points.length === 0) continue;
        const first = points[0];
        const last = points[points.length - 1];
        const distance = at < first.ms ? first.ms - at : at > last.ms ? at - last.ms : 0;
        if (!best || distance < best.distance || (distance === best.distance && first.ms > best.run.points[0].ms)) {
          best = { run, distance };
        }
      }
      return best ? best.run : null;
    },

    summary() {
      return [...runs.values()].map(run => {
        const points = sortRun(run).points;
        const first = points[0] || null;
        const last = points[points.length - 1] || null;
        const tickMs = first && last && last.tick > first.tick ? clampTickMs((last.ms - first.ms) / (last.tick - first.tick)) : null;
        return {
          key: run.key,
          serverDay: run.serverDay,
          resetGeneration: run.resetGeneration,
          points: points.length,
          firstTick: first ? first.tick : null,
          lastTick: last ? last.tick : null,
          firstObservedAt: first ? new Date(first.ms).toISOString() : null,
          lastObservedAt: last ? new Date(last.ms).toISOString() : null,
          tickMs,
          ticksPerSecond: tickMs ? Number((1000 / tickMs).toFixed(3)) : null,
          anchorIso: first ? new Date(first.ms - (first.tick * (tickMs || TICK_MS))).toISOString() : null
        };
      }).sort((left, right) => String(left.firstObservedAt).localeCompare(String(right.firstObservedAt)));
    }
  };

  return clock;
}

function buildTickClock(points = []) {
  const clock = createTickClock();
  for (const point of points) clock.add(point);
  return clock;
}

module.exports = {
  MIN_TICK_MS,
  MAX_TICK_MS,
  clampTickMs,
  runKey,
  createTickClock,
  buildTickClock
};
