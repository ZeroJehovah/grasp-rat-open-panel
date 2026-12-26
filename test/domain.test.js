'use strict';

const assert = require('assert');
const crypto = require('crypto');
const { addDays, isDateRangeCovered, parseSnapshot, presetRangesForDates, resolveTickAnchor, tickToIso } = require('../domain/snapshot');
const { estimateRunAnchor, planDayRepair, planEventTimeRepair } = require('../commands/repair-event-times');
const { buildTickClock } = require('../domain/tick-clock');
const { ProjectionEngine } = require('../domain/projector');

assert.strictEqual(addDays('2024-02-28', 1), '2024-02-29');
assert.strictEqual(isDateRangeCovered({ from: '2026-08-21', to: '2026-08-23' }, ['2026-08-21', '2026-08-22', '2026-08-23']), true);
assert.strictEqual(isDateRangeCovered({ from: '2026-08-21', to: '2026-08-23' }, ['2026-08-21', '2026-08-23']), false);
assert.deepStrictEqual(presetRangesForDates('2026-08-23', [
  '2026-08-17', '2026-08-18', '2026-08-19', '2026-08-20', '2026-08-21', '2026-08-22', '2026-08-23'
]), {
  today: { from: '2026-08-23', to: '2026-08-23' },
  yesterday: { from: '2026-08-22', to: '2026-08-22' },
  'this-week': { from: '2026-08-17', to: '2026-08-23' },
  'last-week': null,
  'this-month': null,
  'last-month': null
});

function entity(overrides = {}) {
  return {
    entity_id: 11,
    user_id: 7,
    name: 'tester',
    x: 10,
    y: -20,
    vx: 0,
    vy: 0,
    cell: [0, 0],
    hp: 100,
    max_hp: 100,
    invulnerable_until_tick: 0,
    invulnerable_remaining_ticks: 0,
    invulnerable_remaining_secs: 0,
    stamina_5s_remaining_milli: 10000,
    stamina_1h_remaining_milli: 3000000,
    stamina_1d_remaining_milli: 20000000,
    stamina_5s_limit_milli: 10000,
    stamina_1h_limit_milli: 3000000,
    stamina_1d_limit_milli: 20000000,
    coins: 1000,
    death_drop_coins: 5,
    death_reward_preview: 1,
    death_loss_preview: 2,
    death_total_loss_preview: 3,
    daily_budget_day_key_utc8: 20687,
    external_balance_snapshot: 50000000,
    coin_value_snapshot: 1,
    reward_pool_limit: 10,
    reward_dropped_today: 0,
    reward_remaining_today: 10,
    death_loss_pool_limit: 10,
    death_lost_today: 0,
    death_loss_remaining_today: 10,
    active_join_count: 0,
    passive_join_count: 1,
    death_count: 0,
    waiting_revive_count: 0,
    waiting_revive: false,
    revive_at_tick: 0,
    active_join_ticks: [],
    passive_join_ticks: [1],
    death_ticks: [],
    visible: 'Visible',
    joined: 'InGame',
    current_join_mode: 'Passive',
    life: 'Alive',
    ...overrides
  };
}

function body(tick, overrides = {}, top = {}) {
  const entities = overrides.entities || [entity(overrides.entity || {})];
  return Buffer.from(JSON.stringify({
    type: 'snapshot', tick, total_entities: entities.length, in_game: entities.length, visible: entities.length,
    occupied_cells: entities.length, entities, bullets: [], coin_drops: [], messages: [], ...top
  }));
}

function observation(engine, value, time) {
  return engine.applyObservation(value, { observationId: `test-${time}`, observedAt: `2026-08-22T${time}+08:00`, statusCode: 200 });
}

(() => {
  const parsed = parseSnapshot(body(100), { observedAt: '2026-08-22T00:01:00+08:00', minSteadyEntities: 1 });
  assert.strictEqual(parsed.completeness, 'steady');
  assert.strictEqual(parsed.serverDay, '2026-08-22');
  assert.strictEqual(parsed.entities[0].user_id, 7);
  const warming = parseSnapshot(body(1, { entities: [] }), { observedAt: '2026-08-22T00:00:00+08:00', minSteadyEntities: 1 });
  assert.strictEqual(warming.completeness, 'warming_up');
  const invalid = parseSnapshot(Buffer.from('{bad'), { observedAt: '2026-08-22T00:00:00+08:00' });
  assert.strictEqual(invalid.completeness, 'invalid');
})();

// A shrinking population is not a restart. A large uncorroborated drop,
// on the other hand, must not immediately mark all missing users offline.
(() => {
  const engine = new ProjectionEngine();
  const users = Array.from({ length: 900 }, (_, i) => entity({ user_id: i + 1, entity_id: i + 1 }));
  const frame = (tick, count, overrides = {}) => body(tick, { entities: users.slice(0, count) }, { total_entities: 1229, ...overrides });
  observation(engine, frame(1009793, 900), '14:05:06');
  const below = observation(engine, frame(1010393, 897), '14:05:36');
  assert.strictEqual(below.status, 'projected');
  assert.deepStrictEqual(engine.lastClosedUsers, [898, 899, 900]);
  // Hydration loads the legacy version tail, including bigint ticks as strings.
  // Nineteen advancing versions plus the next valid frame confirm the low count.
  assert.strictEqual(observation(engine, frame(1400000, 778), '19:30:00').status, 'warming_up');
  assert.strictEqual(engine.players.get('779').online, true);
  for (let i = 1; i <= 18; i += 1) {
    engine.versions.push({ server_day: '2026-08-22', reset_generation: 0, server_tick: String(1400000 + i * 600),
      entity_count: 778 + i % 2, completeness: 'warming_up' });
  }
  const low = observation(engine, frame(1430589, 778), '19:56:51');
  assert.strictEqual(low.status, 'projected');
  assert.strictEqual(engine.currentStates.get('779').online, false);
  assert.strictEqual(engine.currentStates.get('778').online, true);
  assert.strictEqual(engine.onlineIntervals.filter(row => !row.online_to_at).length, 778);
  assert.strictEqual(engine.lastClosedUsers.length, 119);
  assert.strictEqual(observation(engine, frame(1, 1, { visible: 2 }), '19:57:00').status, 'invalid');
  const fewer = observation(engine, frame(1431200, 777), '19:57:21');
  assert.strictEqual(fewer.version.reset_generation, 0, 'invalid ticks cannot reset the run');
  assert.strictEqual(fewer.status, 'projected');
  assert.deepStrictEqual(engine.lastClosedUsers, [778]);
  assert.strictEqual(observation(engine, frame(1431800, 0), '19:57:51').status, 'warming_up');
  assert.strictEqual(observation(engine, frame(1432400, 50), '19:58:21').status, 'warming_up');
  assert.strictEqual(engine.players.get('777').online, true);
  assert.strictEqual(observation(engine, frame(1433000, 777), '19:58:51').status, 'projected');
  assert.strictEqual(observation(engine, frame(11, 777), '19:59:21').status, 'warming_up', 'midday tick reset');
})();

// A small new world needs corroboration. Duplicates, another day, a tiny
// world, or a long but still growing sequence cannot establish a plateau.
(() => {
  const engine = new ProjectionEngine();
  const users = Array.from({ length: 40 }, (_, i) => entity({ user_id: i + 1, entity_id: i + 1 }));
  const frame = (tick, count) => body(tick, { entities: users.slice(0, count) });
  for (let i = 1; i <= 20; i += 1) {
    assert.strictEqual(observation(engine, frame(i, i), '00:10:00').status, 'warming_up');
  }
  for (let i = 21; i <= 39; i += 1) {
    const payload = frame(i, 40 - i % 2);
    assert.strictEqual(observation(engine, payload, '00:20:00').status, 'warming_up');
    assert.strictEqual(observation(engine, payload, '00:20:30').status, 'duplicate');
  }
  assert.strictEqual(observation(engine, frame(40, 39), '00:21:00').status, 'projected');
  assert.deepStrictEqual(engine.lastClosedUsers, [40]);
  const nextDay = users.map(row => ({ ...row, daily_budget_day_key_utc8: 20688 }));
  assert.strictEqual(observation(engine, body(41, { entities: nextDay }), '00:21:30').status, 'warming_up');
  for (let i = 42; i <= 65; i += 1) {
    assert.strictEqual(observation(engine, frame(i, 3), '00:22:00').status, 'warming_up');
  }
})();

// The collector already computed this hash before enqueueing the body. A
// consecutive duplicate can therefore skip JSON parsing and projection work
// while still producing a durable queue terminal status.
(() => {
  const engine = new ProjectionEngine({ minSteadyEntities: 1 });
  const payload = body(100);
  const payloadHash = crypto.createHash('sha256').update(payload).digest('hex');
  const first = engine.applyObservation(payload, { observationId: 'hash-first', observedAt: '2026-08-22T00:01:00+08:00', payloadHash, statusCode: 200 });
  const duplicate = engine.applyObservation(payload, { observationId: 'hash-duplicate', observedAt: '2026-08-22T00:01:30+08:00', payloadHash, statusCode: 200 });
  assert.strictEqual(first.status, 'projected');
  assert.strictEqual(duplicate.status, 'duplicate');
  assert.strictEqual(duplicate.parsed.entities.length, 0, 'fast duplicate path must not parse entity rows');
  assert.strictEqual(engine.versions.length, 1);
  assert.strictEqual(engine.versions[0].duplicate_poll_count, 1);
  assert.strictEqual(engine.observations.length, 2);
})();

// 回归：世界重启后实体集要好几分钟才长回来。实时读必须跟着正在恢复的世界走，不能
// 钉在前一天最后一个稳定版本上；同时在线区间和 base/delta 链只能由稳定快照驱动。
(() => {
  const engine = new ProjectionEngine({ minSteadyEntities: 2 });
  const a = entity({ user_id: 7, entity_id: 11, name: 'a' });
  const b = entity({ user_id: 8, entity_id: 12, name: 'b' });
  const steady = observation(engine, body(5000, { entities: [a, b] }), '00:01:00');
  assert.strictEqual(steady.status, 'projected');
  const bases = engine.stateBases.length;
  const deltas = engine.stateDeltas.length;
  const intervals = engine.onlineIntervals.length;

  // tick 倒退：服务端重启了，世界正在重新填充。
  const nextA = entity({ user_id: 7, entity_id: 21, name: 'a', daily_budget_day_key_utc8: 20688 });
  const warming = observation(engine, body(11, { entities: [nextA] }), '00:02:00');
  assert.strictEqual(warming.status, 'warming_up');
  assert.strictEqual(warming.version.reset_generation, 1, '倒退的 tick 必须算作新一代');
  assert.strictEqual(warming.version.server_day, '2026-08-23');

  // 实时读跟随最新版本，而不是前一天最后一个稳定版本。
  assert.strictEqual(engine.getLatestVersion().snapshot_id, warming.version.snapshot_id);
  assert.strictEqual(engine.getLatestVersion().completeness, 'warming_up');
  assert.strictEqual(engine.getLatestStableVersion().snapshot_id, steady.version.snapshot_id);
  assert.strictEqual(engine.getRealtimeChat().serverDay, '2026-08-23', '实时聊天必须查当天，不能回落到前一天');
  assert.strictEqual(engine.currentStates.get('7').server_day, '2026-08-23');
  assert.strictEqual(engine.currentStates.get('7').entity_id, 21, '预热快照必须推进展示状态');
  assert.strictEqual(engine.players.get('7').online, true);
  assert.ok(engine.getAvailableDates().includes('2026-08-23'), '只有预热版本的当天也要出现在可选日期里');

  // 不完整的实体集不能碰计时和历史重建。
  assert.strictEqual(engine.onlineIntervals.length, intervals, '预热快照不能新开在线区间');
  assert.ok(engine.onlineIntervals.every(interval => interval.online_to_at === null), '预热快照不能关闭上一日的在线区间');
  assert.strictEqual(engine.stateBases.length, bases, '预热快照不能写 base');
  assert.strictEqual(engine.stateDeltas.length, deltas, '预热快照不能写 delta');
  assert.strictEqual(engine.verifyRebuild().ok, true);

  // 预热后的首个稳定快照要用整条 base 重新锚定历史，而不是去 diff 一个从未落库的状态。
  const nextB = entity({ user_id: 8, entity_id: 22, name: 'b', daily_budget_day_key_utc8: 20688 });
  const recovered = observation(engine, body(12000, { entities: [nextA, nextB] }), '00:12:00');
  assert.strictEqual(recovered.status, 'projected');
  assert.deepStrictEqual(engine.lastClosedUsers, [], '换代前的区间结束不能覆盖新一代在场的玩家');
  assert.strictEqual(engine.stateBases.length, bases + 2, '预热后的首个稳定快照要给两个玩家各写一条新 base');
  assert.strictEqual(engine.stateDeltas.length, deltas, '跨代恢复不能产生 delta');
  assert.strictEqual(engine.verifyRebuild().ok, true);
})();

(() => {
  const engine = new ProjectionEngine({ minSteadyEntities: 1 });
  const first = observation(engine, body(100), '00:01:00');
  const second = observation(engine, body(200, { entity: { death_drop_coins: 6 } }), '00:02:00');
  const duplicate = observation(engine, body(200, { entity: { death_drop_coins: 6 } }), '00:02:30');
  const third = observation(engine, body(300, { entity: { death_drop_coins: 4 } }), '00:03:00');
  assert.strictEqual(first.status, 'projected');
  assert.strictEqual(second.status, 'projected');
  assert.strictEqual(duplicate.status, 'duplicate');
  assert.strictEqual(third.status, 'projected');
  assert.strictEqual(engine.versions.length, 3);
  assert.strictEqual(engine.stateBases.length, 1);
  assert.strictEqual(engine.stateDeltas.length, 2);
  assert.strictEqual(engine.quotaCurrent.get('7').initial_quota, 100);
  assert.strictEqual(engine.quotaCurrent.get('7').quota_value, 100);
  const realtimePlayer = engine.getRealtimePlayers().players[0];
  assert.strictEqual(realtimePlayer.state.invulnerableRemainingSecs, 0);
  assert.strictEqual(realtimePlayer.state.loss, 2);
  assert.strictEqual(realtimePlayer.externalBalanceSnapshot, 50000000);
  assert.strictEqual(engine.onlineIntervals[0].online_to_snapshot_id, null);
  assert.strictEqual(engine.messages.size, 0);
  assert.strictEqual(engine.verifyRebuild().ok, true);
})();

(() => {
  const engine = new ProjectionEngine({ minSteadyEntities: 1 });
  const online = entity({ user_id: 7, name: 'online-today', death_drop_coins: 2, x: 10, y: 20 });
  const offline = entity({ user_id: 8, entity_id: 12, name: 'offline-today', death_drop_coins: 15, x: 30, y: 40 });
  observation(engine, body(100, { entities: [online, offline] }), '01:00:00');
  observation(engine, body(200, { entities: [online] }), '01:01:00');
  const realtime = engine.getRealtimePlayers();
  const offlineView = realtime.players.find(player => player.userId === 8);
  assert.strictEqual(offlineView.online, false);
  assert.strictEqual(offlineView.drop, 15);
  assert.strictEqual(offlineView.state.hp, 100);
  assert.deepStrictEqual({ x: offlineView.state.x, y: offlineView.state.y }, { x: 30, y: 40 });

  const nextDay = entity({ user_id: 7, name: 'online-next-day', daily_budget_day_key_utc8: 20688 });
  observation(engine, body(10, { entities: [nextDay] }), '01:02:00');
  const nextRealtime = engine.getRealtimePlayers();
  const noLoginToday = nextRealtime.players.find(player => player.userId === 8);
  assert.strictEqual(noLoginToday.online, false);
  assert.strictEqual(noLoginToday.drop, null);
  assert.strictEqual(noLoginToday.state, null);
})();

(() => {
  const engine = new ProjectionEngine({ minSteadyEntities: 1 });
  observation(engine, body(100, { entity: { death_drop_coins: 5, external_balance_snapshot: 1000000 } }), '00:20:00');
  observation(engine, body(200, { entity: { death_drop_coins: 4, external_balance_snapshot: 1000000 } }), '00:21:00');
  const quota = engine.quotaCurrent.get('7');
  assert.strictEqual(quota.initial_quota, 2);
  assert.strictEqual(quota.quota_value, 2);
  assert.strictEqual(engine.dailyQuota.get('2026-08-22:7').income, 0);
})();

(() => {
  const engine = new ProjectionEngine({ minSteadyEntities: 1 });
  observation(engine, body(600, { entity: { extra_first: 1, extra_second: 2 } }), '00:24:00');
  observation(engine, body(700, { entity: { extra_second: 2, extra_first: 1 } }), '00:25:00');
  assert.strictEqual(engine.stateDeltas.length, 0);
  assert.strictEqual(engine.verifyRebuild().ok, true);
})();

(() => {
  const engine = new ProjectionEngine({ minSteadyEntities: 1 });
  observation(engine, body(500, { entity: { death_drop_coins: 5, external_balance_snapshot: 30000000 } }), '00:22:00');
  const nextDay = observation(engine, body(10, { entity: { death_drop_coins: 3, external_balance_snapshot: 20000000, daily_budget_day_key_utc8: 20688 } }), '00:23:00');
  assert.strictEqual(nextDay.parsed.serverDay, '2026-08-23');
  assert.strictEqual(engine.quotaCurrent.get('7').initial_quota, 40);
  assert.strictEqual(engine.quotaCurrent.get('7').quota_value, 40);
  assert.strictEqual(engine.dailyQuota.get('2026-08-22:7').income, 0);
  engine.finalizeDay('2026-08-22', '2026-08-23T00:10:00.000Z');
  assert.ok(engine.dailyQuota.get('2026-08-22:7').finalized_at);
})();

(() => {
  const engine = new ProjectionEngine({ minSteadyEntities: 1 });
  observation(engine, body(500), '00:05:00');
  const warming = observation(engine, body(1, { entities: [] }), '00:05:30');
  assert.strictEqual(warming.status, 'warming_up');
  assert.strictEqual(engine.onlineIntervals[0].online_to_snapshot_id, null);
  const next = observation(engine, body(2, { entity: { daily_budget_day_key_utc8: 20688 } }), '00:06:00');
  assert.strictEqual(next.parsed.resetGeneration, 1);
  assert.strictEqual(engine.stateBases.length, 2);
  assert.notStrictEqual(engine.onlineIntervals[0].online_to_snapshot_id, null);
})();

(() => {
  const engine = new ProjectionEngine({ minSteadyEntities: 1 });
  const victim = entity({ user_id: 7, entity_id: 11, name: 'victim', x: 40, y: 50 });
  const killer = entity({ user_id: 8, entity_id: 12, name: 'killer', x: -10, y: -20 });
  observation(engine, body(100, { entities: [victim, killer] }), '00:10:00');
  observation(engine, body(200, { entities: [victim, killer] }, { messages: [{ id: 9001, tick: 150, kind: 'kill', user_id: 8, target_user_id: 7, text: 'killer killed victim' }] }), '00:10:30');
  const kill = engine.kills.get('9001');
  assert.strictEqual(kill.drop.amount, 5);
  assert.deepStrictEqual(kill.victim_position, { x: 40, y: 50 });
  assert.strictEqual(kill.victim_stamina_5s, 10000);
})();

// 回归：死亡证据是一个时点读数。它只能取自确实早于击杀 tick 的快照，而且一旦采到就不再
// 改写——后来的快照更完整，但离死亡更远。旧逻辑会在下一个稳定版本里把预热期采到的证据
// "升级"成复活之后的状态，掉落金额也跟着被顶掉。
(() => {
  const engine = new ProjectionEngine({ minSteadyEntities: 2 });
  const victim = entity({ user_id: 7, entity_id: 11, name: 'victim', x: 40, y: 50, death_drop_coins: 465 });
  const killer = entity({ user_id: 8, entity_id: 12, name: 'killer', x: -10, y: -20 });
  const respawned = entity({ user_id: 7, entity_id: 11, name: 'victim', x: 0, y: 0, death_drop_coins: 1 });
  const message = { id: 9002, tick: 150, kind: 'kill', user_id: 8, target_user_id: 7, text: 'killer killed victim' };
  // 世界刚重启，实体集还不完整，但受害者本人在里面：这就是他死前最后一次读数。
  const warming = observation(engine, body(100, { entities: [victim] }), '00:11:00');
  assert.strictEqual(warming.status, 'warming_up');
  observation(engine, body(200, { entities: [respawned, killer] }, { messages: [message] }), '00:11:30');
  const kill = engine.kills.get('9002');
  assert.strictEqual(kill.drop.amount, 465, '证据要取死前那一帧，不是当前实体集');
  assert.deepStrictEqual(kill.victim_position, { x: 40, y: 50 });
  assert.strictEqual(kill.evidence_snapshot_id, engine.versions[0].snapshot_id, '证据必须指向击杀之前的那个快照');
  // 同一条滚动消息再次出现时不许重新取证：tick 200 的状态已经是复活之后了。
  observation(engine, body(300, { entities: [respawned, killer] }, { messages: [message] }), '00:12:00');
  assert.strictEqual(engine.kills.get('9002').drop.amount, 465, '复活后的读数不能顶掉死前证据');
  assert.deepStrictEqual(engine.kills.get('9002').victim_position, { x: 40, y: 50 });
  assert.strictEqual(engine.kills.get('9002').evidence_snapshot_id, engine.versions[0].snapshot_id);
})();

// 回归：掉在地上的金币出自受害者的口袋，所以 coin_drops.source_user_id 是受害者而不是
// 凶手。按凶手匹配一条也对不上，受害者缺席时就连唯一剩下的证据也丢了。
(() => {
  const engine = new ProjectionEngine({ minSteadyEntities: 1 });
  const killer = entity({ user_id: 8, entity_id: 12, name: 'killer' });
  const message = { id: 9020, tick: 150, kind: 'kill', user_id: 8, target_user_id: 7, text: 'killer killed victim' };
  const drop = { drop_id: 33, source_user_id: 7, system_spawned: false, x: 1, y: 2, amount: 465, created_tick: 150 };
  observation(engine, body(200, { entities: [killer] }, { messages: [message], coin_drops: [drop] }), '00:15:00');
  const kill = engine.kills.get('9020');
  assert.strictEqual(kill.coin_drop.drop_id, 33);
  assert.strictEqual(kill.coin_drop.confidence, 'confirmed');
  assert.strictEqual(kill.drop.amount, 465, '受害者不在快照里时，掉落物就是唯一证据');
  assert.strictEqual(kill.drop.confidence, 'confirmed');
  assert.strictEqual(engine.drops.get('2026-08-22:33').kill_event_id, '9020');
  assert.strictEqual(engine.drops.get('2026-08-22:33').confidence, 'confirmed');
})();

// 回归：预热帧里的 external_balance_snapshot 是这个玩家自己的事实，实体集不完整并不能
// 说明在里面的人有什么问题。跳过这些帧会把当天基线锚到第一个稳定快照上，中间挣的钱
// 就凭空消失了。
(() => {
  const engine = new ProjectionEngine({ minSteadyEntities: 2 });
  const early = entity({ user_id: 7, entity_id: 11, name: 'a', external_balance_snapshot: 50_000_000 });
  const later = entity({ user_id: 7, entity_id: 11, name: 'a', external_balance_snapshot: 50_500_000 });
  const partner = entity({ user_id: 8, entity_id: 12, name: 'b' });
  const warming = observation(engine, body(10, { entities: [early] }), '00:00:30');
  assert.strictEqual(warming.status, 'warming_up');
  assert.strictEqual(engine.quotaCurrent.get('7').initial_quota, 100, '基线必须锚在当天第一次读数上');
  assert.strictEqual(engine.dailyQuota.get('2026-08-22:7').initial_quota, 100);
  observation(engine, body(200, { entities: [later, partner] }), '00:05:00');
  assert.strictEqual(engine.dailyQuota.get('2026-08-22:7').initial_quota, 100);
  assert.strictEqual(engine.dailyQuota.get('2026-08-22:7').closing_quota, 101);
  assert.strictEqual(engine.dailyQuota.get('2026-08-22:7').income, 1);
})();

(() => {
  const engine = new ProjectionEngine({ minSteadyEntities: 1 });
  const drop = { drop_id: 77, source_user_id: 7, system_spawned: false, x: 1, y: 2, amount: 5, created_tick: 100 };
  const message = { id: 9010, tick: 100, kind: 'chat', user_id: 7, target_user_id: null, text: 'hello' };
  observation(engine, body(100, {}, { coin_drops: [drop], messages: [message] }), '00:13:00');
  observation(engine, body(200, {}, { coin_drops: [drop], messages: [message] }), '00:13:30');
  assert.strictEqual(engine.messages.get('9010').last_observed_snapshot_id, engine.versions[1].snapshot_id);
  observation(engine, body(300, {}, { coin_drops: [], messages: [] }), '00:14:00');
  assert.strictEqual(engine.drops.get('2026-08-22:77').disappeared_at, '2026-08-21T16:14:00.000Z');
  assert.strictEqual(engine.lastTouchedDrops[0].drop_id, 77);
})();

(() => {
  const engine = new ProjectionEngine({ minSteadyEntities: 1 });
  engine.lastStableVersion = { server_day: '2026-08-23' };
  for (let userId = 1; userId <= 150; userId += 1) {
    const quotaValue = userId <= 50 ? 2_000 - userId : 0;
    const drop = userId > 50 && userId <= 100 ? 2_000 - userId : 0;
    const income = userId > 100 ? 2_000 - userId : 0;
    engine.players.set(String(userId), { user_id: userId, current_name: `player-${String(userId).padStart(3, '0')}`, last_seen_at: '2026-08-23T00:00:00.000Z', current_entity_id: userId, online: true });
    engine.currentStates.set(String(userId), { user_id: userId, server_day: '2026-08-23', online: true, death_drop_coins: drop, hp: 100, x: 0, y: 0, entity_id: userId, snapshot_id: 'scale', observed_at: '2026-08-23T00:00:00.000Z' });
    engine.dailyQuota.set(`2026-08-23:${userId}`, { user_id: userId, local_date: '2026-08-23', initial_quota: quotaValue - income, closing_quota: quotaValue, income, finalized_at: null });
  }
  const history = engine.getHistory({ from: '2026-08-23', to: '2026-08-23' });
  assert.strictEqual(history.players.length, 150);
  assert.ok(history.players.some(player => player.userId === 1));
  assert.ok(history.players.some(player => player.userId === 51));
  assert.ok(history.players.some(player => player.userId === 101));
})();

(() => {
  // The first frames of a new day can report external_balance_snapshot = 0
  // before the game refills the per-day fields; they must not become the daily
  // baseline, or the restored balance reads as a full day of income.
  const engine = new ProjectionEngine({ minSteadyEntities: 1 });
  observation(engine, body(100, { entity: { external_balance_snapshot: 50000000 } }), '00:30:00');
  observation(engine, body(200, { entity: { external_balance_snapshot: 0, death_drop_coins: 0, daily_budget_day_key_utc8: 20688 } }), '00:30:15');
  observation(engine, body(300, { entity: { external_balance_snapshot: 0, death_drop_coins: 0, daily_budget_day_key_utc8: 20688 } }), '00:30:30');
  assert.strictEqual(engine.dailyQuota.get('2026-08-23:7'), undefined);
  assert.strictEqual(engine.quotaCurrent.get('7').quota_day, '2026-08-22');
  observation(engine, body(400, { entity: { external_balance_snapshot: 50000000, daily_budget_day_key_utc8: 20688 } }), '00:40:00');
  assert.strictEqual(engine.quotaCurrent.get('7').quota_day, '2026-08-23');
  assert.strictEqual(engine.quotaCurrent.get('7').initial_quota, 100);
  assert.strictEqual(engine.dailyQuota.get('2026-08-23:7').initial_quota, 100);
  assert.strictEqual(engine.dailyQuota.get('2026-08-23:7').income, 0);
  // Once the day has a baseline a real drop to zero is recorded straight away.
  observation(engine, body(500, { entity: { external_balance_snapshot: 0, daily_budget_day_key_utc8: 20688 } }), '00:41:00');
  assert.strictEqual(engine.dailyQuota.get('2026-08-23:7').income, -100);
})();

(() => {
  // A player who really starts a day at zero must still be recorded, so the
  // hold above expires instead of masking the balance for the whole day.
  const engine = new ProjectionEngine({ minSteadyEntities: 1 });
  observation(engine, body(100, { entity: { external_balance_snapshot: 50000000 } }), '00:50:00');
  observation(engine, body(200, { entity: { external_balance_snapshot: 0, daily_budget_day_key_utc8: 20688 } }), '00:50:15');
  assert.strictEqual(engine.quotaCurrent.get('7').quota_day, '2026-08-22');
  observation(engine, body(300, { entity: { external_balance_snapshot: 0, daily_budget_day_key_utc8: 20688 } }), '01:25:00');
  assert.strictEqual(engine.quotaCurrent.get('7').quota_day, '2026-08-23');
  assert.strictEqual(engine.quotaCurrent.get('7').quota_value, 0);
  assert.strictEqual(engine.dailyQuota.get('2026-08-23:7').initial_quota, 0);
  assert.strictEqual(engine.dailyQuota.get('2026-08-23:7').income, 0);
})();

// 回归：世界重启后实体集在 warming 阶段缓慢爬回 900。这个阶段上过线、但在首次稳定快照
// 到达前就消失的玩家，之前会带着 online=true 残留在玩家表和实时地图上——因为首跳稳定时
// lastStableUsers 还是空集，关闭逻辑永远匹配不到他们。
(() => {
  const engine = new ProjectionEngine({ minSteadyEntities: 2 });
  const ghost = entity({ user_id: 7, entity_id: 11, name: 'ghost', death_drop_coins: 76, x: -8863, y: -20881 });
  const warming = observation(engine, body(100, { entities: [ghost] }), '00:01:00');
  assert.strictEqual(warming.status, 'warming_up', '单实体世界必须先进入预热');
  assert.strictEqual(engine.players.get('7').online, true, '预热阶段该玩家确实在线');

  // 世界补满到稳定，但 ghost 已经不在里面，换成另外两个玩家。
  const a = entity({ user_id: 8, entity_id: 12, name: 'a' });
  const b = entity({ user_id: 9, entity_id: 13, name: 'b' });
  const steady = observation(engine, body(200, { entities: [a, b] }), '00:02:00');
  assert.strictEqual(steady.status, 'projected');
  assert.strictEqual(engine.players.get('7').online, false, '预热期消失的玩家在首跳稳定时必须被关闭');
  const map = engine.getRealtimeMap();
  assert.ok(!map.players.some(player => player.userId === 7), '实时地图不得含预热期残留的幽灵玩家');
  assert.ok(map.players.some(player => player.userId === 8), '稳定快照里确实在线的玩家保留');
  assert.strictEqual(engine.currentStates.get('7').online, false);
})();

// 回归：游戏在营业日中途重启时 tick 计数器归零，但业务日不变。按"业务日 00:00 + tick"
// 换算，重启之后的事件会整体提前十几个小时——面板聊天里新消息排在当天凌晨、最新一条却
// 停在重启前。锚点必须跟着观测时间走，且只影响重启后的那些运行段。
(() => {
  // 日内漂移不容小觊：这一天的 tick 时钟并不能当作"业务日零点 + tick×50ms"来用。
  const normal = resolveTickAnchor({ serverDay: '2026-08-22', serverTick: 20000, observedAt: '2026-08-22T00:20:00+08:00' });
  assert.strictEqual(normal.mode, 'observed');
  assert.strictEqual(normal.anchorMs, Date.parse('2026-08-22T00:03:20+08:00'));
  assert.strictEqual(normal.skewMs, 200_000, '日初换算与实际观测的偏差只作为证据上报');
  // 无锚点调用仍然走业务日映射：那是留给上一轮缓冲消息的。
  assert.strictEqual(tickToIso('2026-08-22', 100), '2026-08-21T16:00:05.000Z');

  const restarted = resolveTickAnchor({ serverDay: '2026-08-22', serverTick: 100, observedAt: '2026-08-22T17:20:00+08:00' });
  assert.strictEqual(restarted.mode, 'observed');
  assert.strictEqual(restarted.anchorMs, Date.parse('2026-08-22T17:19:55+08:00'));
  assert.ok(restarted.skewMs > 17 * 60 * 60 * 1000);
  assert.strictEqual(tickToIso('2026-08-22', 90, restarted.anchorMs), '2026-08-22T09:19:59.500Z');

  const parsed = parseSnapshot(body(100), { observedAt: '2026-08-22T17:20:00+08:00', minSteadyEntities: 1 });
  assert.strictEqual(parsed.tickAnchor, 'observed');
  assert.strictEqual(parsed.tickAnchorMs, Date.parse('2026-08-22T17:19:55+08:00'));
  assert.strictEqual(parsed.serverDay, '2026-08-22');

  // 正常日的帧也以观测为锚点：消息时间不再随 tick 频率漂移累积。
  const steadyDay = parseSnapshot(body(72000), { observedAt: '2026-08-22T01:01:30+08:00', minSteadyEntities: 1 });
  assert.strictEqual(steadyDay.tickAnchor, 'observed');
  assert.strictEqual(steadyDay.serverDay, '2026-08-22');

  const engine = new ProjectionEngine({ minSteadyEntities: 1 });
  const restartMessage = { id: 9100, tick: 90, kind: 'kill', user_id: 8, target_user_id: 7, text: 'killer killed tester' };
  observation(engine, body(100, { entity: { user_id: 7 } }, { messages: [restartMessage] }), '17:20:00');
  const message = engine.messages.get('9100');
  assert.strictEqual(message.event_at, '2026-08-22T09:19:59.500Z', '重启后的消息时间按观测锚点换算');
  assert.strictEqual(message.local_date, '2026-08-22', '锚点修正不能把事件挪到别的业务日');
  assert.strictEqual(engine.kills.get('9100').event_at, message.event_at);

  // 重启后滚动消息缓冲里还留着上一轮的消息：它的 tick 比快照 tick 还大，套用本轮观测锚点
  // 会把它算到“未来”，所以它继续走业务日映射。
  const leftover = { id: 9101, tick: 1500, kind: 'kill', user_id: 8, target_user_id: 7, text: 'killer killed tester' };
  observation(engine, body(110, { entity: { user_id: 7 } }, { messages: [leftover] }), '17:21:00');
  const leftoverMessage = engine.messages.get('9101');
  assert.strictEqual(leftoverMessage.event_at, '2026-08-21T16:01:15.000Z');
  assert.ok(Date.parse(leftoverMessage.event_at) < Date.parse('2026-08-22T09:21:00.000Z'), '事件时间不得晚于观测时间');
})();

// 修复命令：把已经入库的重启段事件时间重算一遍。锚点取该段里最"新鲜"的那次观测
// (first_observed_at - tick*50ms 的最小值)，业务日不许变，窗口混入两段时直接报错。
(() => {
  const anchor = Date.parse('2026-12-21T17:12:24+08:00');
  const row = (messageId, tick, observedAtIso, eventAtIso) => ({
    serverDay: '2026-12-21',
    messageId: String(messageId),
    tick,
    firstObservedAtMs: Date.parse(observedAtIso),
    eventAtMs: Date.parse(eventAtIso)
  });
  const rows = [
    row(101, 120, '2026-12-21T17:12:30+08:00', '2026-12-21T00:00:06+08:00'),
    row(102, 900, '2026-12-21T17:13:09+08:00', '2026-12-21T00:00:45+08:00'),
    row(103, 1800, '2026-12-21T17:13:54+08:00', '2026-12-21T00:01:30+08:00')
  ];
  const estimate = estimateRunAnchor(rows);
  assert.strictEqual(estimate.anchorMs, anchor);
  assert.strictEqual(estimate.spreadMs, 0);
  const plan = planEventTimeRepair(rows);
  assert.strictEqual(plan.updates.length, 3);
  assert.strictEqual(plan.days[0].status, 'repaired');
  assert.strictEqual(new Date(plan.updates[0].afterMs).toISOString(), '2026-12-21T09:12:30.000Z');
  assert.strictEqual(new Date(plan.updates[2].afterMs).toISOString(), '2026-12-21T09:13:54.000Z');

  // 已经按业务日锚定的行不用动。
  const healthy = [row(201, 60000, '2026-12-21T00:51:00+08:00', '2026-12-21T00:50:00+08:00')];
  const healthyPlan = planEventTimeRepair(healthy);
  assert.strictEqual(healthyPlan.updates.length, 0);
  assert.strictEqual(healthyPlan.days[0].status, 'already-anchored');

  // 窗口里混进重启前的一段时，锚点估计会被拉回日初，必须报错而不是乱改。
  const mixed = rows.concat([row(301, 1_100_000, '2026-12-21T15:20:00+08:00', '2026-12-21T15:16:40+08:00')]);
  assert.throws(() => planEventTimeRepair(mixed), /spans more than one tick run/);

  // 消息不可能比首次看到它的快照还新：算出来的时间要封顶在观测时刻。
  const clamped = planEventTimeRepair([
    row(401, 0, '2026-12-21T17:12:30+08:00', '2026-12-21T00:00:00+08:00'),
    row(402, 2000, '2026-12-21T17:12:40+08:00', '2026-12-21T00:01:40+08:00')
  ]);
  assert.strictEqual(clamped.updates[1].afterMs, Date.parse('2026-12-21T17:12:40+08:00'), '不得晚于观测时刻');
})();

// 根治：tick 时钟由证据拟合，而不是假设。每个入库版本都带着 (server_tick,
// observed_at)，所以插值能跟上真实的 tick 频率、中途重启和时钟跳变。
(() => {
  const point = (tick, iso, resetGeneration = 3) => ({ serverDay: '2026-12-21', resetGeneration, tick, observedAtMs: Date.parse(iso) });
  const clock = buildTickClock([
    point(36000, '2026-12-21T00:30:50+08:00'),
    point(0, '2026-12-21T00:00:10+08:00'),
    point(72000, '2026-12-21T01:01:50+08:00'),
    // 同一个 tick 被多次观测：以最早那次为准，那是 tick 发生时刻的上界。
    point(36000, '2026-12-21T00:31:20+08:00')
  ]);
  assert.strictEqual(clock.at('2026-12-21', 3, 36000).ms, Date.parse('2026-12-21T00:30:50+08:00'));
  assert.strictEqual(clock.at('2026-12-21', 3, 0).ms, Date.parse('2026-12-21T00:00:10+08:00'));
  const middle = clock.at('2026-12-21', 3, 54000);
  assert.ok(middle.ms > Date.parse('2026-12-21T00:30:50+08:00') && middle.ms < Date.parse('2026-12-21T01:01:50+08:00'), '中点落在两个锚点之间');
  assert.ok(Math.abs(middle.tickMs - 51) < 1.5, '局部速率来自证据而不是 50ms 常数');
  const summary = clock.summary();
  assert.strictEqual(summary.length, 1);
  assert.strictEqual(summary[0].points, 3, '重复 tick 去重');
  assert.ok(summary[0].ticksPerSecond > 18 && summary[0].ticksPerSecond < 22);

  const rows = [
    { serverDay: '2026-12-21', messageId: '501', tick: 36000, firstObservedAtMs: Date.parse('2026-12-21T00:30:50+08:00'), eventAtMs: Date.parse('2026-12-21T00:08:20+08:00') },
    { serverDay: '2026-12-21', messageId: '502', tick: 54000, firstObservedAtMs: Date.parse('2026-12-21T00:46:40+08:00'), eventAtMs: Date.parse('2026-12-21T00:08:20+08:00') },
    // tick 远大于本轮证据：属于上一轮缓冲消息，不得被挪出业务日。
    { serverDay: '2026-12-21', messageId: '503', tick: 3_000_000, firstObservedAtMs: Date.parse('2026-12-21T00:31:00+08:00'), eventAtMs: Date.parse('2026-12-21T00:31:00+08:00') }
  ];
  const plan = planDayRepair(rows, clock);
  assert.strictEqual(plan.updates.length, 2);
  assert.strictEqual(plan.updates[0].afterMs, Date.parse('2026-12-21T00:30:50+08:00'));
  assert.ok(plan.updates[1].afterMs >= Date.parse('2026-12-21T00:46:00+08:00') && plan.updates[1].afterMs <= Date.parse('2026-12-21T00:46:40+08:00'), '插值结果落在两个版本锚点之间，且不晚于观测');
  assert.strictEqual(plan.days[0].corrected, 2);
  assert.strictEqual(plan.days[0].carriedOver, 1, '跨轮残留由观测时间兑底并跳过');
})();

console.log('domain tests passed');
