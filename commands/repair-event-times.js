#!/usr/bin/env node
'use strict';

// Re-anchors tick-derived event times that were projected while the game
// server had restarted inside a business day (a deploy or a crash): the tick
// counter restarts at 0, `business day start + tick` then reports an event hours
// before it happened, and chat/kill rows land in the wrong part of the day.
// Projection now anchors such runs on their observation time, this command
// repairs rows that were already stored. It only rewrites `event_at`; the
// business day (`server_day` / `local_date`) never moves.
//
// usage: repair-event-times.js --from <ISO> [--to <ISO>] [--apply]
//
// `--from` must be tight enough to contain only the affected tick run: the
// anchor is estimated as `min(first_observed_at - tick * 50ms)` over the rows in
// the window, so a window that still contains the pre-restart run yields the
// business-day anchor and the command reports nothing to repair.

const { Client } = require('pg');
const {
  TICK_MS,
  MAX_TICK_CLOCK_SKEW_MS,
  dateToUtcStart,
  localDateFromTimestamp
} = require('../domain/snapshot');

const SAMPLE_LIMIT = 5;

function parseArgs(argv) {
  const options = { from: null, to: null, apply: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      if (index + 1 >= argv.length) throw new Error(`missing value for ${arg}`);
      index += 1;
      return argv[index];
    };
    if (arg === '--from') options.from = value();
    else if (arg === '--to') options.to = value();
    else if (arg === '--apply') options.apply = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  for (const field of ['from', 'to']) {
    if (options[field] === null) continue;
    const parsed = new Date(options[field]);
    if (Number.isNaN(parsed.getTime())) throw new Error(`invalid --${field}: ${options[field]}`);
    options[`${field}Ms`] = parsed.getTime();
  }
  if (!options.help && options.from === null) throw new Error('--from is required');
  if (options.to === null) {
    options.to = new Date().toISOString();
    options.toMs = Date.parse(options.to);
  }
  if (!options.help && options.toMs <= options.fromMs) throw new Error('--to must be later than --from');
  return options;
}

function usage() {
  return [
    'Usage: repair-event-times.js --from <ISO> [--to <ISO>] [--apply]',
    '',
    '  --from <ISO>   First observation timestamp of the affected tick run',
    '  --to <ISO>     Exclusive upper bound (default: now)',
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
    const rows = await loadRows(client, options);
    const plan = planEventTimeRepair(rows);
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
      from: new Date(options.fromMs).toISOString(),
      to: new Date(options.toMs).toISOString(),
      apply: options.apply,
      scanned: rows.length,
      corrected: plan.updates.length,
      skipped: plan.skipped.length,
      written,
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
  loadRows,
  applyUpdates
};
