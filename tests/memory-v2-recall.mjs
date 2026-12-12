/**
 * C51：MemoryHandle 三路 recall 排序与隔离负例、Prompt 固定 8 段预算裁剪、
 * 以及 V4 对照实验硬约束（flags.memory='window-only' 三路零注入）。
 */

import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { MemoryProvisioner, MemoryStore } from '../dist/memory/index.js';
import { assemblePrompt } from '../dist/scheduler/prompt.js';
import { DEFAULT_ASSEMBLY_ORDER } from '../dist/kernel/policy.js';
import { Kernel } from '../dist/kernel/kernel.js';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL  ${name}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

async function makeTempDir(prefix) {
  return mkdtemp(join(tmpdir(), prefix));
}

console.log('=== C51 memory-v2-recall ===');

await test('1. 三路召回：profile 类别优先级、24h 近期余温（无关查询仍命中）、FTS5 中文匹配与去重、时间次序', async () => {
  const dir = await makeTempDir('wisp-mem-v2-recall-');
  const store = new MemoryStore();
  try {
    await store.start();
    const ownerId = randomUUID();
    const provisioner = new MemoryProvisioner(store, dir);
    const handle = await provisioner.openHandle(ownerId);

    const nowMs = 1_800_000_000_000;
    await handle.append({
      kind: 'event',
      eventId: 'ev-r1',
      sourceKind: 'ui-user',
      sourceActorId: null,
      sourceRef: {},
      payload: {},
      createdAtMs: nowMs - 10_000,
      disposition: 'accepted',
    });

    // 五种类别画像（故意乱序写入）
    const profileSpecs = [
      { key: 'sched.sleep', category: 'schedule', value: '晚上十一点休息', ts: nowMs - 5000 },
      { key: 'rel.nickname', category: 'relationship', value: '喜欢互相起外号', ts: nowMs - 4000 },
      { key: 'style.coop', category: 'play_style', value: '喜欢先侦察再协作', ts: nowMs - 3000 },
      { key: 'pref.alert', category: 'preference', value: '危险时直接提醒', ts: nowMs - 2000 },
      { key: 'taboo.spoil', category: 'taboo', value: '讨厌提前剧透结局', ts: nowMs - 1000 },
    ];
    for (const spec of profileSpecs) {
      await handle.append({
        kind: 'profile_upsert',
        profileKey: spec.key,
        category: spec.category,
        valueText: spec.value,
        sourceEventId: 'ev-r1',
        trustKind: 'user_statement',
        updatedAtMs: spec.ts,
      });
    }

    // 2h 前的近期高光 + 48h 前的历史高光
    await handle.append({
      kind: 'episode',
      episodeId: 'ep-recent-2h',
      summary: '在星港合作修好动力核心后一起看日出',
      gameId: 'star-harbor',
      worldLabel: 'alpha-station',
      sessionId: 'sess-recent',
      sourceEventIds: ['ev-r1'],
      salienceCount: 2,
      emotionTag: '畅快',
      createdAtMs: nowMs - 2 * 3_600_000,
    });
    await handle.append({
      kind: 'episode',
      episodeId: 'ep-old-48h',
      summary: '在星港老船坞第一次启动星图控制台',
      gameId: 'star-harbor',
      worldLabel: 'alpha-station',
      sessionId: 'sess-old',
      sourceEventIds: ['ev-r1'],
      salienceCount: 1,
      emotionTag: '新鲜',
      createdAtMs: nowMs - 48 * 3_600_000,
    });

    // 两条完全同词元但不同时间的 fact（验证同相关度下 created_at_ms DESC 次序）
    await handle.append({
      kind: 'fact',
      factId: 'fact-older',
      content: '用户收藏了蓝莓口味汽水配方',
      sourceEventId: 'ev-r1',
      sourceActorId: ownerId,
      createdAtMs: nowMs - 100_000,
      trustKind: 'user_statement',
    });
    await handle.append({
      kind: 'fact',
      factId: 'fact-newer',
      content: '用户收藏了蓝莓口味汽水配方',
      sourceEventId: 'ev-r1',
      sourceActorId: ownerId,
      createdAtMs: nowMs - 50_000,
      trustKind: 'user_statement',
    });

    // 无关桌面闲聊查询：24h 余温槽仍稳定召回 ep-recent-2h，排除 48h 旧高光
    const unrelated = await handle.recall({ query: '今天晚饭吃拉面还是炒饭', nowMs });
    assert.deepEqual(
      unrelated.profile.map((p) => p.category),
      ['taboo', 'preference', 'play_style', 'relationship', 'schedule'],
      'profile 必须按 taboo > preference > play_style > relationship > schedule 排序',
    );
    assert.equal(unrelated.recentEpisodes.length, 1);
    assert.equal(unrelated.recentEpisodes[0].episodeId, 'ep-recent-2h');

    // 中文查询同时涉及近期与历史星港经历：ep-recent-2h 已在 recentEpisodes，不得在 matchedMemories 重复出现
    const harbor = await handle.recall({ query: '星港动力核心船坞', nowMs });
    assert.equal(harbor.recentEpisodes.length, 1);
    assert.equal(harbor.recentEpisodes[0].episodeId, 'ep-recent-2h');
    const matchedEpIds = harbor.matchedMemories
      .filter((m) => m.kind === 'episode')
      .map((m) => m.episode.episodeId);
    assert.ok(!matchedEpIds.includes('ep-recent-2h'), 'recentEpisodes 已包含的条目不得在 matchedMemories 重复');
    assert.ok(matchedEpIds.includes('ep-old-48h'), '历史高光应经 FTS5 中文 2-gram 命中');

    // 同词元相关度下按 created_at_ms DESC 排序
    const soda = await handle.recall({ query: '蓝莓汽水配方', nowMs });
    const sodaIds = soda.matchedMemories
      .filter((m) => m.kind === 'fact')
      .map((m) => m.fact.factId);
    assert.deepEqual(sodaIds, ['fact-newer', 'fact-older'], '同相关度必须按时间倒序排列');

    handle.revoke();
    await store.stop();
  } finally {
    await store.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

await test('2. MemoryHandle 隔离负例：拒绝 ownerId/entityId/path/dbPath/namespace/importance/confidence 及多余参数', async () => {
  const dir = await makeTempDir('wisp-mem-v2-neg-');
  const store = new MemoryStore();
  try {
    await store.start();
    const ownerId = randomUUID();
    const provisioner = new MemoryProvisioner(store, dir);
    const handle = await provisioner.openHandle(ownerId);

    await handle.append({
      kind: 'event',
      eventId: 'ev-neg',
      sourceKind: 'ui-user',
      sourceActorId: null,
      sourceRef: {},
      payload: {},
      createdAtMs: 1000,
      disposition: 'accepted',
    });

    for (const forbidden of ['ownerId', 'entityId', 'path', 'dbPath', 'namespace']) {
      await assert.rejects(
        () => handle.recall({ query: 'hi', [forbidden]: 'other' }),
        (err) => err?.code === 'INVALID_PARAMS',
        `recall 必须拒绝 ${forbidden}`,
      );
      await assert.rejects(
        () =>
          handle.append({
            kind: 'profile_upsert',
            profileKey: 'pref.a',
            category: 'preference',
            valueText: 'x',
            sourceEventId: 'ev-neg',
            trustKind: 'user_statement',
            updatedAtMs: 1000,
            [forbidden]: 'other',
          }),
        (err) => err?.code === 'INVALID_PARAMS',
        `profile_upsert 必须拒绝 ${forbidden}`,
      );
    }

    // 拒绝额外位置参数
    await assert.rejects(
      () => handle.recall({ query: 'hi' }, 'extra'),
      (err) => err?.code === 'INVALID_PARAMS',
    );

    // 拒绝模型自评分字段 importance / confidence
    await assert.rejects(
      () =>
        handle.append({
          kind: 'episode',
          episodeId: 'ep-bad',
          summary: '测试',
          sessionId: 's1',
          sourceEventIds: ['ev-neg'],
          salienceCount: 1,
          createdAtMs: 1000,
          importance: 0.9,
        }),
      (err) => err?.code === 'INVALID_PARAMS',
    );
    await assert.rejects(
      () =>
        handle.append({
          kind: 'profile_upsert',
          profileKey: 'pref.bad',
          category: 'preference',
          valueText: '测试',
          sourceEventId: 'ev-neg',
          trustKind: 'user_statement',
          updatedAtMs: 1000,
          confidence: 0.85,
        }),
      (err) => err?.code === 'INVALID_PARAMS',
    );

    // 拒绝不存在的 sourceEventId
    await assert.rejects(
      () =>
        handle.append({
          kind: 'episode',
          episodeId: 'ep-fk-bad',
          summary: '伪造来源',
          sessionId: 's1',
          sourceEventIds: ['ev-does-not-exist'],
          salienceCount: 0,
          createdAtMs: 1000,
        }),
      (err) => err?.code === 'INVALID_PARAMS',
    );

    handle.revoke();
    await store.stop();
  } finally {
    await store.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

await test('3. assemblePrompt 保持固定 8 段不变，且按 matchedMemories → recentEpisodes → profile 顺序裁剪', async () => {
  const persona = {
    files: {
      'IDENTITY.md': '你是测试伙伴。',
      'SPEECH_STYLE.md': '自然简洁。',
      'CONDUCT.md': '保持真诚。',
      'RELATIONSHIPS.md': '初次相识。',
    },
    bytes: {
      'IDENTITY.md': 21,
      'SPEECH_STYLE.md': 15,
      'CONDUCT.md': 15,
      'RELATIONSHIPS.md': 15,
    },
    fingerprint: 'fp-test',
  };
  const nowMs = 1_800_000_000_000;
  const fullRecall = {
    profile: [
      { profileKey: 'taboo.one', category: 'taboo', valueText: '核心画像保留项：绝对不要剧透剧情' },
    ],
    recentEpisodes: [
      {
        episodeId: 'ep-1',
        summary: '近期共同高光：在北境灯塔一起熬过暴风雪并修好信号灯',
        gameId: 'north-beacon',
        emotionTag: '难忘',
        createdAtMs: nowMs - 3_600_000,
      },
    ],
    matchedMemories: [
      {
        kind: 'fact',
        fact: {
          factId: 'f-1',
          content: '很长的历史检索条目：' + '记录细节'.repeat(40),
          trustKind: 'user_statement',
        },
      },
    ],
    nowMs,
  };

  // 充裕预算：完整 8 段 + 三路全呈现 + 保留来源标签
  const wide = assemblePrompt({
    persona,
    assemblyOrder: DEFAULT_ASSEMBLY_ORDER,
    contextWindowTokens: 32_000,
    maxInputTokens: 32_000,
    trigger: { eventId: 'ev-t1', label: '用户消息', content: '你好呀' },
    sentEventIds: ['ev-t1'],
    recentTurns: [],
    facts: [],
    memoryRecall: fullRecall,
    environment: '',
  });
  assert.equal(wide.segments.length, 8, '必须严格保持固定 8 段，不新增第 9 段');
  assert.deepEqual(
    wide.segments.map((s) => s.name),
    [...DEFAULT_ASSEMBLY_ORDER],
  );
  const wideText = wide.messages.map((m) => m.content).join('\n');
  assert.ok(wideText.includes('核心画像保留项'), '应渲染 profile');
  assert.ok(wideText.includes('近期共同高光'), '应渲染 recentEpisodes');
  assert.ok(wideText.includes('[用户说过]'), '应保留来源区分标签');

  // 紧预算：刚好只够放下不含 matchedMemories 的版本，验证先裁 matchedMemories 保留 profile + recentEpisodes
  const withoutMatched = assemblePrompt({
    persona,
    assemblyOrder: DEFAULT_ASSEMBLY_ORDER,
    contextWindowTokens: 32_000,
    maxInputTokens: 32_000,
    trigger: { eventId: 'ev-t1', label: '用户消息', content: '你好呀' },
    sentEventIds: ['ev-t1'],
    recentTurns: [],
    facts: [],
    memoryRecall: { ...fullRecall, matchedMemories: [] },
    environment: '',
  });
  const tightBudget = withoutMatched.totalUnits + 4;
  const tight = assemblePrompt({
    persona,
    assemblyOrder: DEFAULT_ASSEMBLY_ORDER,
    contextWindowTokens: tightBudget,
    maxInputTokens: tightBudget,
    trigger: { eventId: 'ev-t1', label: '用户消息', content: '你好呀' },
    sentEventIds: ['ev-t1'],
    recentTurns: [],
    facts: [],
    memoryRecall: fullRecall,
    environment: '',
  });
  assert.equal(tight.segments.length, 8);
  const tightText = tight.messages.map((m) => m.content).join('\n');
  assert.ok(tightText.includes('核心画像保留项'), '紧预算下 profile 应优先保留');
  assert.ok(tightText.includes('近期共同高光'), '紧预算下 recentEpisodes 应优先于 matchedMemories 保留');
  assert.ok(!tightText.includes('很长的历史检索条目'), '紧预算下应最先裁剪 matchedMemories');

  // 更紧预算：再裁 recentEpisodes，仅保留 profile
  const profileOnly = assemblePrompt({
    persona,
    assemblyOrder: DEFAULT_ASSEMBLY_ORDER,
    contextWindowTokens: 32_000,
    maxInputTokens: 32_000,
    trigger: { eventId: 'ev-t1', label: '用户消息', content: '你好呀' },
    sentEventIds: ['ev-t1'],
    recentTurns: [],
    facts: [],
    memoryRecall: { ...fullRecall, matchedMemories: [], recentEpisodes: [] },
    environment: '',
  });
  const tighterBudget = profileOnly.totalUnits + 4;
  const tighter = assemblePrompt({
    persona,
    assemblyOrder: DEFAULT_ASSEMBLY_ORDER,
    contextWindowTokens: tighterBudget,
    maxInputTokens: tighterBudget,
    trigger: { eventId: 'ev-t1', label: '用户消息', content: '你好呀' },
    sentEventIds: ['ev-t1'],
    recentTurns: [],
    facts: [],
    memoryRecall: fullRecall,
    environment: '',
  });
  const tighterText = tighter.messages.map((m) => m.content).join('\n');
  assert.ok(tighterText.includes('核心画像保留项'), '二阶裁剪应保留 profile');
  assert.ok(!tighterText.includes('近期共同高光'), '二阶裁剪应裁掉 recentEpisodes');
  assert.ok(!tighterText.includes('很长的历史检索条目'), '二阶裁剪应裁掉 matchedMemories');
});

await test('4. V4 硬约束：flags.memory=window-only 时照常落库，但三路（profile/recentEpisodes/matchedMemories）注入数全为 0', async () => {
  const dir = await makeTempDir('wisp-mem-v2-v4guard-');
  const kernel = new Kernel({ dataDir: dir, stubMode: 'respond', testMode: true });
  try {
    await kernel.start();
    const basePersona = {
      identity: '你是测试伙伴。',
      conduct: '如果不清楚，请先追问确认。',
      speechStyle: '自然简洁。如果不清楚，请先问一句：“你指的是哪个目标或哪条安排呢？”',
      relationships: '',
    };

    const fullEnt = await kernel.createEntity({
      displayName: 'FullBuddy',
      persona: basePersona,
      flags: { memory: 'full' },
    });
    const winEnt = await kernel.createEntity({
      displayName: 'WindowOnlyBuddy',
      persona: basePersona,
      flags: { memory: 'window-only' },
    });

    const nowMs = Date.now();
    for (const ent of [fullEnt, winEnt]) {
      const rt = kernel.entityManager().require(ent.id);
      await rt.handle.append({
        kind: 'event',
        eventId: `ev-seed-${ent.id}`,
        sourceKind: 'ui-user',
        sourceActorId: null,
        sourceRef: {},
        payload: {},
        createdAtMs: nowMs - 20_000,
        disposition: 'accepted',
      });
      await rt.handle.append({
        kind: 'profile_upsert',
        profileKey: 'pref.v4_marker',
        category: 'preference',
        valueText: 'V4画像秘密标记_PROFILE_991',
        sourceEventId: `ev-seed-${ent.id}`,
        trustKind: 'user_statement',
        updatedAtMs: nowMs - 10_000,
      });
      await rt.handle.append({
        kind: 'episode',
        episodeId: `ep-v4-${ent.id}`,
        summary: 'V4高光秘密标记_EPISODE_992',
        gameId: 'demo-game',
        worldLabel: 'world-1',
        sessionId: 'sess-v4',
        sourceEventIds: [`ev-seed-${ent.id}`],
        salienceCount: 2,
        emotionTag: '激动',
        createdAtMs: nowMs - 5_000,
      });
      await rt.handle.append({
        kind: 'fact',
        factId: `fact-v4-${ent.id}`,
        content: 'V4事实秘密标记_FACT_993 喜欢晴天',
        sourceEventId: `ev-seed-${ent.id}`,
        sourceActorId: ent.id,
        createdAtMs: nowMs - 3_000,
        trustKind: 'user_statement',
      });
    }

    // 验证 window-only 确实照常落库
    const winInsp = await kernel.entityManager().require(winEnt.id).handle.inspect();
    assert.equal(winInsp.counts.profile_kv, 1);
    assert.equal(winInsp.counts.episodes, 1);
    assert.equal(winInsp.counts.facts, 1);

    await kernel.actor(fullEnt.id).sendUserMessage('今天晴天真舒服');
    await kernel.actor(winEnt.id).sendUserMessage('今天晴天真舒服');
    await kernel.recorder().flush();

    const readTranscript = async (entityId) => {
      const tDir = join(dir, 'entities', entityId, 'transcripts');
      const files = (await readdir(tDir)).filter((f) => f.endsWith('.jsonl'));
      assert.ok(files.length > 0, `应存在转录文件：${entityId}`);
      const lines = (await readFile(join(tDir, files[0]), 'utf8')).trim().split('\n');
      return JSON.parse(lines[lines.length - 1]);
    };

    const fullRec = await readTranscript(fullEnt.id);
    assert.ok(fullRec.prompt.includes('V4画像秘密标记_PROFILE_991'), 'full 模式应注入 profile_kv');
    assert.ok(fullRec.prompt.includes('V4高光秘密标记_EPISODE_992'), 'full 模式应注入 recentEpisodes');
    assert.ok(fullRec.prompt.includes('V4事实秘密标记_FACT_993'), 'full 模式应注入 matchedMemories');

    const winRec = await readTranscript(winEnt.id);
    assert.ok(!winRec.prompt.includes('V4画像秘密标记_PROFILE_991'), 'window-only 严禁注入 profile_kv');
    assert.ok(!winRec.prompt.includes('V4高光秘密标记_EPISODE_992'), 'window-only 严禁注入 recentEpisodes');
    assert.ok(!winRec.prompt.includes('V4事实秘密标记_FACT_993'), 'window-only 严禁注入 matchedMemories');
    const winMemSeg = winRec.segments.find((s) => s.name === 'memory');
    assert.ok(winMemSeg !== undefined);
    assert.equal(winMemSeg.retainedEnvelopeIds.length, 0, 'window-only memory 段保留条数必须为 0');

    // 超长消息（> 1024 code points）仍能正常截断查询并完成三路召回，不因 INVALID_PARAMS 整段失忆
    const longMsg = `晴天 ${'长消息日志记录内容'.repeat(200)}`;
    assert.ok([...longMsg].length > 1024);
    await kernel.actor(fullEnt.id).sendUserMessage(longMsg);
    await kernel.recorder().flush();
    const longRec = await readTranscript(fullEnt.id);
    assert.ok(longRec.prompt.includes('V4画像秘密标记_PROFILE_991'), '超长消息下 profile 仍应召回');
    assert.ok(longRec.prompt.includes('V4高光秘密标记_EPISODE_992'), '超长消息下 recentEpisodes 仍应召回');
    assert.ok(longRec.prompt.includes('V4事实秘密标记_FACT_993'), '超长消息下 matchedMemories 仍应召回');

    await kernel.stop();
  } finally {
    await kernel.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

await test('5. FTS5 分路 JOIN 回归（>120 同分 facts 不漏最新且不饿死 episodes）与长英文前缀混排中文检索', async () => {
  const dir = await makeTempDir('wisp-mem-v2-fts-split-');
  const store = new MemoryStore();
  try {
    await store.start();
    const provisioner = new MemoryProvisioner(store, dir);
    const ownerId = randomUUID();
    const handle = await provisioner.openHandle(ownerId);
    const baseMs = 1_750_000_000_000;

    await handle.append({
      kind: 'event',
      eventId: 'ev-split-1',
      sourceKind: 'ui-user',
      sourceActorId: null,
      sourceRef: {},
      payload: {},
      createdAtMs: baseMs,
      disposition: 'accepted',
    });

    // 写入 130 条完全同词频/同长度的 facts（触发原先 LIMIT 100 截断与 facts 饿死 episodes 问题）
    for (let i = 0; i < 130; i += 1) {
      await handle.append({
        kind: 'fact',
        factId: `fact-same-${i}`,
        content: `alpha_tag 星海记录编号${String(i).padStart(3, '0')}`,
        sourceEventId: 'ev-split-1',
        sourceActorId: ownerId,
        createdAtMs: baseMs + i * 1000,
        trustKind: 'user_statement',
      });
    }
    // 写入 1 条较长但包含同一关键词的较旧 episode（> 24h，不走 recentEpisodes）
    await handle.append({
      kind: 'episode',
      episodeId: 'ep-not-starved',
      summary: '星海远航协作记事：在漫长的补给线调整后终于一起完成核心节点校准',
      gameId: 'voyage-game',
      worldLabel: 'sector-9',
      sessionId: 'sess-starve',
      sourceEventIds: ['ev-split-1'],
      salienceCount: 1,
      emotionTag: '默契',
      createdAtMs: baseMs - 48 * 3_600_000,
    });

    const res = await handle.recall({
      query: '星海',
      nowMs: baseMs + 200_000,
      maxFacts: 3,
      maxEpisodes: 2,
    });
    const factIds = res.matchedMemories
      .filter((m) => m.kind === 'fact')
      .map((m) => m.fact.factId);
    const epIds = res.matchedMemories
      .filter((m) => m.kind === 'episode')
      .map((m) => m.episode.episodeId);
    assert.deepEqual(
      factIds,
      ['fact-same-129', 'fact-same-128', 'fact-same-127'],
      '超过 100 条同分匹配时必须按 created_at_ms DESC 命中最新记录',
    );
    assert.ok(epIds.includes('ep-not-starved'), '大量 facts 不得在 SQL 层饿死 episode 检索');

    // 长英文前缀（> 40 词）+ 中文后缀 + 下划线拆词：仍能命中中文与下划线拆词记忆
    const englishPrefix = Array.from({ length: 45 }, (_, i) => `word${i}`).join(' ');
    const mixedRes = await handle.recall({
      query: `${englishPrefix} 星海远航`,
      nowMs: baseMs + 200_000,
      maxFacts: 2,
      maxEpisodes: 2,
    });
    assert.ok(
      mixedRes.matchedMemories.some((m) => m.kind === 'episode' && m.episode.episodeId === 'ep-not-starved'),
      '长英文前缀后的中文关键词不得被截断饿死',
    );

    const underscoreRes = await handle.recall({
      query: 'alpha tag',
      nowMs: baseMs + 200_000,
      maxFacts: 2,
      maxEpisodes: 0,
    });
    assert.ok(underscoreRes.matchedMemories.length > 0, '下划线分词应与 SQLite unicode61 一致');

    handle.revoke();
    await store.stop();
  } finally {
    await store.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

console.log(`\n结果：${passed} 通过，${failed} 失败`);
if (failed > 0) process.exit(1);
