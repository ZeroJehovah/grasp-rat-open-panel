#!/usr/bin/env node
'use strict';

// Re-dates tick-derived event times from observation evidence.
//
// Two modes, both dry run unless `--apply` is given and neither ever moves an
// event into another business day:
//
//   --day YYYY-MM-DD   Rebuild the tick clock for the day from
//                      `panel_version_dedupe` (every stored version carries
//                      its own `server_tick` and `observed_at`) and interpolate
//                      each message's event time. This is the accurate mode:
//                      it follows the real tick rate of every run, including a
//                      mid-day restart or a clock jump.
//   --from/--to        Window mode, for when no version evidence is left. The
//                      anchor is estimated as `min(first_observed_at - tick *
//                      50ms)` over the rows in the window, so keep the window
//                      inside a single tick run.

const { Client } = require('pg');
const {
  TICK_MS,
  MAX_TICK_CLOCK_SKEW_MS,
  dateToUtcStart,
  localDateFromTimestamp
} = require('../domain/snapshot');
const { buildTickClock } = require('../domain/tick-clock');

const SAMPLE_LIMIT = 5;

function parseArgs(argv) {
  const options = { from: null, to: null, day: null, apply: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      if (index + 1 >= argv.length) throw new Error(`missing value for ${arg}`);
      index += 1;
      return argv[index];
    };
    if (arg === '--from') options.from = value();
    else if (arg === '--to') options.to = value();
    else if (arg === '--day') options.day = value();
    else if (arg === '--apply') options.apply = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (options.day !== null && !/^\d{4}-\d{2}-\d{2}$/.test(options.day)) throw new Error(`invalid --day: ${options.day}`);
  if (options.day !== null && options.from !== null) throw new Error('--day and --from are mutually exclusive');
  for (const field of ['from', 'to']) {
    if (options[field] === null) continue;
    const parsed = new Date(options[field]);
    if (Number.isNaN(parsed.getTime())) throw new Error(`invalid --${field}: ${options[field]}`);
    options[`${field}Ms`] = parsed.getTime();
  }
  if (!options.help && options.day === null && options.from === null) throw new Error('either --day or --from is required');
  if (options.day !== null) return options;
  if (options.to === null) {
    options.to = new Date().toISOString();
    options.toMs = Date.parse(options.to);
  }
  if (!options.help && options.toMs <= options.fromMs) throw new Error('--to must be later than --from');
  return options;
}

function usage() {
  return [
    'Usage: repair-event-times.js (--day YYYY-MM-DD | --from <ISO> [--to <ISO>]) [--apply]',
    '',
    '  --day <date>   Rebuild the day\'s tick clock from stored version evidence',
    '  --from <ISO>   Window mode: first observation timestamp of one tick run',
    '  --to <ISO>     Window mode: exclusive upper bound (default: now)',
    '  --apply        Write the repair (default: dry run)',
    '  -h, --help     Show this help'
  ].join('\n');
}

// The freshest observation of a tick gives the tightest reading of "when did this
// tick happen", so the minimum of `first_observed_at - tick * 50ms` over a run is
// the closest estimate of its tick 0. The spread of that estimate tells whether a
// window still mixes two runs (a restart), and how much the fixed 50ms step has
// drifted by the end of a long run.
function estimateRunAnchor(rows) {
  let anchorMs = null;
  let latestMs = null;
  for (const row of rows) {
    const tick = Number(row.tick);
    const observedAtMs = Number(row.firstObservedAtMs);
    if (!Number.isFinite(tick) || !Number.isFinite(observedAtMs)) continue;
    const estimatedMs = observedAtMs - (tick * TICK_MS);
    if (anchorMs === null || estimatedMs < anchorMs) anchorMs = estimatedMs;
    if (latestMs === null || estimatedMs > latestMs) latestMs = estimatedMs;
  }
  if (anchorMs === null) return null;
  return { anchorMs, latestMs, spreadMs: latestMs - anchorMs, driftMs: latestMs - anchorMs };
}

function planEventTimeRepair(rows, options = {}) {
  const maxSkewMs = Number.isFinite(Number(options.maxSkewMs)) ? Number(options.maxSkewMs) : MAX_TICK_CLOCK_SKEW_MS;
  const byDay = new Map();
  for (const row of rows) {
    if (!byDay.has(row.serverDay)) byDay.set(row.serverDay, []);
    byDay.get(row.serverDay).push(row);
  }
  const days = [];
  const updates = [];
  const skipped = [];
  for (const [serverDay, dayRows] of [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const dayStartMs = dateToUtcStart(serverDay);
    const clock = estimateRunAnchor(dayRows);
    const day = {
      serverDay,
      rows: dayRows.length,
      dayStartMs,
      anchorMs: clock ? clock.anchorMs : null,
      anchorIso: clock ? new Date(clock.anchorMs).toISOString() : null,
      skewMs: clock && Number.isFinite(dayStartMs) ? clock.anchorMs - dayStartMs : null,
      spreadMs: clock ? clock.spreadMs : null,
      driftMs: clock ? clock.driftMs : null,
      status: 'repaired'
    };
    if (!clock || !Number.isFinite(dayStartMs)) {
      day.status = 'no-anchor';
      days.push(day);
      skipped.push(...dayRows.map(row => row.messageId));
      continue;
    }
    if (clock.spreadMs > maxSkewMs) {
      throw new Error(`observation window spans more than one tick run on ${serverDay} (spread ${Math.round(clock.spreadMs / 60000)} minutes); pass a tighter --from/--to`);
    }
    if (Math.abs(day.skewMs) <= maxSkewMs) {
      day.status = 'already-anchored';
      days.push(day);
      continue;
    }
    let corrected = 0;
    let unchanged = 0;
    for (const row of dayRows) {
      const eventAtMs = clock.anchorMs + (Number(row.tick) * TICK_MS);
      // A message cannot be newer than the snapshot that first reported it.
      const boundedEventAtMs = Math.min(eventAtMs, row.firstObservedAtMs);
      const localDate = localDateFromTimestamp(boundedEventAtMs);
      if (localDate !== serverDay) {
        throw new Error(`repair would move message ${row.messageId} out of ${serverDay} to ${localDate}; refusing to rewrite`);
      }
      if (row.eventAtMs !== null && Math.abs(row.eventAtMs - boundedEventAtMs) < 1000) {
        unchanged += 1;
        continue;
      }
      corrected += 1;
      updates.push({ serverDay, messageId: row.messageId, tick: Number(row.tick), beforeMs: row.eventAtMs, afterMs: boundedEventAtMs });
    }
    day.corrected = corrected;
    day.unchanged = unchanged;
    days.push(day);
  }
  return { days, updates, skipped };
}

async function loadRows(client, options) {
  const result = await client.query(`SELECT server_day::text AS server_day, message_id, tick, event_at, first_observed_at
    FROM panel_message_events
    WHERE first_observed_at >= $1::timestamptz AND first_observed_at < $2::timestamptz
    ORDER BY first_observed_at, message_id`, [options.from, options.to]);
  return result.rows.map(row => ({
    serverDay: row.server_day,
    messageId: String(row.message_id),
    tick: Number(row.tick),
    eventAtMs: row.event_at === null ? null : new Date(row.event_at).getTime(),
    firstObservedAtMs: new Date(row.first_observed_at).getTime()
  }));
}

async function applyUpdates(client, updates) {
  if (updates.length === 0) return { messages: 0, kills: 0 };
  const payload = JSON.stringify(updates.map(update => ({
    server_day: update.serverDay,
    message_id: Number(update.messageId),
    event_at: new Date(update.afterMs).toISOString()
  })));
  const messages = await client.query(`WITH data AS (
      SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(server_day date, message_id bigint, event_at timestamptz)
    )
    UPDATE panel_message_events m SET event_at = data.event_at
    FROM data
    WHERE m.server_day = data.server_day AND m.message_id = data.message_id AND m.event_at IS DISTINCT FROM data.event_at`, [payload]);
  // Kills carry their own copy of the event time. Mirror it from the repaired
  // message rows so chat and kill history agree on when a kill happened.
  const kills = await client.query(`WITH data AS (
      SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(server_day date, message_id bigint, event_at timestamptz)
    )
    UPDATE panel_kill_events ke SET event_at = data.event_at
    FROM data
    WHERE ke.server_day = data.server_day AND ke.message_id = data.message_id::text AND ke.event_at IS DISTINCT FROM data.event_at`, [payload]);
  return { messages: messages.rowCount, kills: kills.rowCount };
}

async function loadVersionPoints(client, serverDay) {
  const result = await client.query(`SELECT server_day::text AS server_day, reset_generation, server_tick, observed_at
    FROM panel_version_dedupe
    WHERE server_day = $1::date
    ORDER BY observed_at, server_tick`, [serverDay]);
  return result.rows.map(row => ({
    serverDay: row.server_day,
    resetGeneration: Number(row.reset_generation),
    tick: Number(row.server_tick),
    observedAtMs: new Date(row.observed_at).getTime()
  }));
}

function percentile(values, ratio) {
  if (values.length === 0) return null;
  const sorted = values.slice().sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))];
}

// Every stored version is a sample of the game's tick clock, so a message's time
// is interpolated between the two versions whose ticks bracket its own instead
// of being derived from a fixed millisecond-per-tick guess. Messages the buffer
// carried over from a previous run cannot be attributed by tick; they keep the
// tightest bound available, which is the observation that reported them.
function planDayRepair(rows, clock) {
  const updates = [];
  const perDay = new Map();
  const skipped = [];
  for (const row of rows) {
    if (!perDay.has(row.serverDay)) {
      perDay.set(row.serverDay, { serverDay: row.serverDay, rows: 0, corrected: 0, unchanged: 0, carriedOver: 0, residuals: [] });
    }
    const day = perDay.get(row.serverDay);
    day.rows += 1;
    const run = clock.runAt(row.firstObservedAtMs);
    if (!run) {
      skipped.push(row.messageId);
      continue;
    }
    const mapped = clock.at(run.serverDay, run.resetGeneration, row.tick);
    if (!mapped || !Number.isFinite(mapped.ms)) {
      skipped.push(row.messageId);
      continue;
    }
    // A tick whose interpolated time is later than the observation that carried it
    // cannot belong to this run: the buffer still held messages from the previous
    // one. The observation stays the tightest bound for those.
    if (mapped.ms > row.firstObservedAtMs + 1000) day.carriedOver += 1;
    const boundedMs = Math.min(mapped.ms, row.firstObservedAtMs);
    const localDate = localDateFromTimestamp(boundedMs);
    if (localDate !== row.serverDay) {
      // Extrapolation for a tick far outside the run can leave the business day.
      skipped.push(row.messageId);
      continue;
    }
    day.residuals.push((row.firstObservedAtMs - boundedMs) / 1000);
    if (row.eventAtMs !== null && Math.abs(row.eventAtMs - boundedMs) < 1000) {
      day.unchanged += 1;
      continue;
    }
    day.corrected += 1;
    updates.push({ serverDay: row.serverDay, messageId: row.messageId, tick: Number(row.tick), beforeMs: row.eventAtMs, afterMs: boundedMs });
  }
  const days = [...perDay.values()].map(day => ({
    serverDay: day.serverDay,
    rows: day.rows,
    corrected: day.corrected,
    unchanged: day.unchanged,
    carriedOver: day.carriedOver,
    residualMedianS: percentile(day.residuals, 0.5),
    residualMaxS: day.residuals.length ? Math.max(...day.residuals) : null
  }));
  return { days, updates, skipped };
}

async function loadDayRows(client, serverDay) {
  const result = await client.query(`SELECT server_day::text AS server_day, message_id, tick, event_at, first_observed_at
    FROM panel_message_events
    WHERE server_day = $1::date
    ORDER BY first_observed_at, message_id`, [serverDay]);
  return result.rows.map(row => ({
    serverDay: row.server_day,
    messageId: String(row.message_id),
    tick: Number(row.tick),
    eventAtMs: row.event_at === null ? null : new Date(row.event_at).getTime(),
    firstObservedAtMs: new Date(row.first_observed_at).getTime()
  }));
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return;
  }
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query('BEGIN');
    const dayMode = options.day !== null;
    const rows = dayMode ? await loadDayRows(client, options.day) : await loadRows(client, options);
    let plan;
    let clockSummary = null;
    if (dayMode) {
      const points = await loadVersionPoints(client, options.day);
      if (points.length === 0) throw new Error(`no stored versions for ${options.day}; use --from/--to window mode instead`);
      const clock = buildTickClock(points);
      clockSummary = clock.summary();
      plan = planDayRepair(rows, clock);
    } else {
      plan = planEventTimeRepair(rows);
    }
    const samples = plan.updates.slice(0, SAMPLE_LIMIT).map(update => ({
      serverDay: update.serverDay,
      messageId: update.messageId,
      tick: update.tick,
      before: update.beforeMs === null ? null : new Date(update.beforeMs).toISOString(),
      after: new Date(update.afterMs).toISOString()
    }));
    let written = { messages: 0, kills: 0 };
    if (options.apply) written = await applyUpdates(client, plan.updates);
    if (options.apply) await client.query('COMMIT');
    else await client.query('ROLLBACK');
    console.log(JSON.stringify({
      type: 'event-times-repaired',
      mode: dayMode ? 'day' : 'window',
      day: options.day,
      from: dayMode ? null : new Date(options.fromMs).toISOString(),
      to: dayMode ? null : new Date(options.toMs).toISOString(),
      apply: options.apply,
      scanned: rows.length,
      corrected: plan.updates.length,
      skipped: plan.skipped.length,
      written,
      clock: clockSummary,
      days: plan.days,
      samples
    }));
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(error?.stack || error);
    process.exitCode = 1;
  });
}

module.exports = {
  parseArgs,
  estimateRunAnchor,
  planEventTimeRepair,
  planDayRepair,
  loadRows,
  loadDayRows,
  loadVersionPoints,
  applyUpdates
};
