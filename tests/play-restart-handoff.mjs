/**
 * Verification suite for restart continuity:
 *   1. `PlayRestartHandoffStore` atomic save/load, TTL pruning, one-shot `drainPendingDistillBatches`,
 *      `clearWorld` & `clearEntity`;
 *   2. `PlayGoalStore.restoreSnapshot` + `reconcileBoundBody` (rejects completed goals, refreshes `updatedAtMs`);
 *   3. `SessionMemoryBuffer.snapshotAllActive` non-destructive snapshotting;
 *   4. End-to-end `play-restart-handoff` rendering & normal-leave cleanup.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const distUrl = (rel) => pathToFileURL(join(process.cwd(), 'dist', rel)).href;

const { PlayGoalStore } = await import(distUrl('play/goal-store.js'));
const { SessionMemoryBuffer } = await import(distUrl('memory/session-buffer.js'));
const {
  PlayRestartHandoffStore,
  renderRestartHandoffContext,
} = await import(distUrl('play/restart-handoff.js'));

let passed = 0;
async function runCase(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS  ${name}`);
}

const tempDir = mkdtempSync(join(tmpdir(), 'wisp-restart-handoff-'));
try {
  await runCase('1. SessionMemoryBuffer.snapshotAllActive 非破坏性拍摄活跃会话快照', () => {
    const buf = new SessionMemoryBuffer();
    buf.startSession({
      entityId: 'ent-1',
      pluginId: 'plug-a',
      gameId: 'game-a',
      saveKey: 's1',
      worldKey: 'w1',
      worldLabel: '测试世界',
      startedAtMs: 1000,
    });
    buf.record('ent-1', {
      eventId: 'ev-1',
      sourceKind: 'ui-user',
      sourceActorId: null,
      text: '用户：先画个设计图',
      timestampMs: 1001,
      salience: 'normal',
      isSpeech: true,
    });
    buf.record('ent-1', {
      eventId: 'ev-2',
      sourceKind: 'self',
      sourceActorId: null,
      text: '我回复：好呀，马上准备',
      timestampMs: 1002,
      salience: 'normal',
      isSpeech: true,
    });
    buf.record('ent-1', {
      eventId: 'ev-3',
      sourceKind: 'observation',
      sourceActorId: 'ent-1',
      text: '完成了阶段记录',
      timestampMs: 1003,
      salience: 'high',
      memoryHint: 'highlight',
    });

    const snaps = buf.snapshotAllActive(2000);
    assert.equal(snaps.length, 1);
    assert.equal(snaps[0].reason, 'disconnect');
    assert.equal(snaps[0].items.length, 3);
    assert.equal(buf.activeSession('ent-1') !== null, true, 'snapshotAllActive 不得清除活跃会话');
    assert.equal(buf.peekItems('ent-1').length, 3);
  });

  await runCase('2. PlayGoalStore.listActiveSnapshots 与 restoreSnapshot + reconcileBoundBody', () => {
    const goals = new PlayGoalStore({ now: () => 5000 });
    goals.setGoal({
      entityId: 'ent-1',
      pluginId: 'plug-a',
      goalId: 'g-active',
      title: '继续完善河边凉亭',
      source: 'self',
      steps: [
        { id: 's1', label: '整理材料', status: 'done' },
        { id: 's2', label: '搭起主体', status: 'in_progress' },
      ],
      nowMs: 1000,
    });
    goals.setGoal({
      entityId: 'ent-2',
      pluginId: 'plug-a',
      goalId: 'g-done',
      title: '已完成的小事',
      source: 'self',
      steps: [{ id: 's1', label: '搞定', status: 'done' }],
      nowMs: 1000,
    });

    const actives = goals.listActiveSnapshots();
    assert.equal(actives.length, 1);
    assert.equal(actives[0].goal.goalId, 'g-active');

    const freshGoals = new PlayGoalStore({ now: () => 90_000 });
    const restored = freshGoals.restoreSnapshot('ent-1', 'plug-a', actives[0].goal, 90_000);
    assert.ok(restored !== null);
    assert.equal(restored.updatedAtMs, 90_000, '恢复后 updatedAtMs 须刷新避免立即陈旧');
    assert.equal(restored.steps[1].status, 'in_progress');
    freshGoals.reconcileBoundBody('ent-1', 'plug-a', 'body-new');
    assert.equal(freshGoals.read('ent-1', 'plug-a')?.goalId, 'g-active');

    // 已完成目标不应被恢复
    const completedSnapshot = goals.read('ent-2', 'plug-a');
    assert.equal(freshGoals.restoreSnapshot('ent-2', 'plug-a', completedSnapshot, 90_000), null);
  });

  await runCase('3. PlayRestartHandoffStore 持久化、一次性消费、pendingDistill 与 TTL 清理', () => {
    let nowMs = 10_000;
    const store1 = new PlayRestartHandoffStore({ dataDir: tempDir, now: () => nowMs, ttlMs: 60_000 });
    const goal = {
      goalId: 'g-1',
      title: '推进未完企划',
      source: 'self',
      steps: [{ id: 's1', label: '第二步', status: 'pending' }],
      blocker: null,
      updatedAtMs: 9_000,
    };
    const batch = {
      entityId: 'ent-1',
      sessionId: 'sess-1',
      batchIndex: 0,
      pluginId: 'plug-a',
      gameId: 'game-a',
      saveKey: 's1',
      worldKey: 'w1',
      worldLabel: '测试世界',
      startedAtMs: 1000,
      endedAtMs: nowMs,
      reason: 'disconnect',
      items: [
        { eventId: 'e1', sourceKind: 'ui-user', sourceActorId: null, text: '用户：记得继续', timestampMs: 2000, salience: 'normal' },
        { eventId: 'e2', sourceKind: 'self', sourceActorId: null, text: '我回复：收到', timestampMs: 3000, salience: 'normal' },
        { eventId: 'e3', sourceKind: 'observation', sourceActorId: 'ent-1', text: '发现了新地点', timestampMs: 4000, salience: 'high' },
      ],
    };
    store1.saveInterruptSnapshots({
      goals: [{ entityId: 'ent-1', pluginId: 'plug-a', worldKey: 'w1', worldLabel: '测试世界', goal }],
      batches: [batch],
      includePendingDistill: true,
      nowMs,
    });

    // 模拟进程重启加载
    const store2 = new PlayRestartHandoffStore({ dataDir: tempDir, now: () => nowMs + 5_000, ttlMs: 60_000 });
    store2.loadSync();
    const drained1 = store2.drainPendingDistillBatches();
    assert.equal(drained1.length, 1);
    assert.equal(drained1[0].sessionId, 'sess-1');
    assert.equal(store2.drainPendingDistillBatches().length, 0, 'drainPendingDistillBatches 必须只消费一次');

    const consumed = store2.consumeHandoffForSession('ent-1', 'plug-a', 'w1', nowMs + 5_000);
    assert.ok(consumed !== null);
    assert.equal(consumed.pendingGoal?.title, '推进未完企划');
    assert.equal(consumed.recentSnippets.length, 3);
    const rendered = renderRestartHandoffContext(consumed);
    assert.ok(rendered !== null && rendered.includes('上次中断前衔接摘要') && rendered.includes('推进未完企划'));
    assert.equal(store2.consumeHandoffForSession('ent-1', 'plug-a', 'w1', nowMs + 5_000), null, '衔接记录应一次性消费');

    // 验证 TTL 过期清理与 clearWorld / clearEntity
    store2.saveInterruptSnapshots({
      goals: [{ entityId: 'ent-exp', pluginId: 'plug-a', worldKey: 'w1', worldLabel: '过期世界', goal }],
      batches: [],
      includePendingDistill: false,
      nowMs,
    });
    assert.equal(store2.consumeHandoffForSession('ent-exp', 'plug-a', 'w1', nowMs + 120_000), null);
    store2.saveInterruptSnapshots({
      goals: [{ entityId: 'ent-del', pluginId: 'plug-a', worldKey: 'w1', worldLabel: '待删世界', goal }],
      batches: [],
      includePendingDistill: false,
      nowMs,
    });
    store2.clearWorld('ent-del', 'plug-a', 'w1');
    assert.equal(store2.consumeHandoffForSession('ent-del', 'plug-a', 'w1', nowMs), null);
    store2.saveInterruptSnapshots({
      goals: [{ entityId: 'ent-del2', pluginId: 'plug-a', worldKey: 'w1', worldLabel: '待删实体', goal }],
      batches: [],
      includePendingDistill: false,
      nowMs,
    });
    store2.clearEntity('ent-del2');
    assert.equal(store2.consumeHandoffForSession('ent-del2', 'plug-a', 'w1', nowMs), null);
  });

  console.log(`\n[play-restart-handoff] 全部通过（PASS ${passed} / FAIL 0）`);
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
