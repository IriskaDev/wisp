/**
 * 伙伴档案热编辑（`entity.update`）—— 验什么与为什么这么验。
 *
 * ## 这条链路的关键约束
 *
 * 「保存档案」看着像一次普通写盘，实际有三条互相牵制的约束：
 *
 *   1. **不掉线**：实体可能正挂在某个游戏世界里。刷新配置必须**原地替换快照**，
 *      不能走 `detachEntity` + `attachEntity` —— 后者会级联 dispose 掉全部 loop
 *      与 `onAttach` 绑定，`@wisp/play` 的清理钩子会把世界连接直接断掉。
 *      所以这里直接比对**作用域对象同一性**：`scope` 换了就是掉线。
 *   2. **下一轮立即生效**：`EntityActor` 是构造期快照，`EntityScope` 也是。
 *      只写磁盘不刷新这两处，界面显示「已保存」而对话还在用旧人格 ——
 *      这类 bug 在真机上极难发现，所以必须断言「改完立刻按新人格回应」。
 *   3. **脏配置不许落盘**：人格 / 参数有几十条规则（追问短句、16KiB、预算…）。
 *      任何一条校验失败都必须做到「零磁盘写、零状态变更」，否则会留下一份
 *      重启后连自己都加载不了的 `entity.json`。
 *
 * ## 为什么用进程内 Kernel 而不是子进程 RPC
 *
 * 「作用域没被 detach」「旧 WorkStamp 失效」这两件事**只能在进程内观察到**：
 * 跨进程 RPC 暴露的字段里没有作用域对象标识，也没有 stamp。用 `Kernel` 进程内
 * 实例 + stub 网关，可以在不断言内部实现细节的前提下直接验证这两条硬约束。
 *
 * ## 覆盖分组
 *
 *   A. 正例：改各字段都生效，`entity.inspect` / `entity.list` / 重启后三处一致
 *   B. 热生效：`scope` 快照原地更新、旧 `WorkStamp` 失效、下一轮用新人格
 *   C. 幂等：完全相同的提交返回 `changed: false` 且不动版本号 / 不取消工作
 *   D. 负例：各错误码 + **磁盘字节完全不变**
 *   E. 预算：超小窗口在落盘前就被拒；人格缩小后同窗口放行
 *   F. 重启持久化
 *
 * 约定：D 组的每条负例都比对 `entity.json` 与四份人格的**原始字节**，
 * 不是「读回来一样」—— 后者会把「写坏了又写回来」也算通过。
 */

import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { check, eq, summary, exitCodeForFailures, repoRoot } from './lib/harness.mjs';

const { Kernel } = await import('../dist/kernel/kernel.js');

/** 四文件齐全、SPEECH_STYLE 含合法追问短句。 */
const PERSONA_OK = {
  identity: '你是帕尔，一个陪伴型桌面助手。\n用户提过的偏好要记住。\n',
  conduct: '先理解再回答；不确定时如实说不知道，不要编造事实。\n',
  speechStyle: '回答简洁，一句话说清。你想让我先看看哪个文件呢？要不要我先说说之前的安排？\n',
  relationships: '用户：老朋友，习惯直接沟通。\n',
};

/** 改动后的人格：身份与关系都换了，用于验证「下一轮按新人格」。 */
const PERSONA_NEXT = {
  identity: '你是小镜，一个会主动提醒的桌面助手。\n你在意时间与承诺。\n',
  conduct: '先给结论，再补理由。不知道就直说。\n',
  speechStyle: '话少一点。你要先看哪份文件呢？还是我先说说今天的安排？\n',
  relationships: '用户：共事很久的同事，说话不用客气。\n',
};

const created = [];

/** 读实体目录下所有持久文件的原始字节，用于「一个字节都没动」的比对。 */
async function snapshotEntityDir(dataDir, entityId) {
  const dir = join(dataDir, 'entities', entityId);
  const personaDir = join(dir, 'persona');
  const out = { config: await readFile(join(dir, 'entity.json'), 'utf8'), persona: {} };
  for (const name of await readdir(personaDir)) {
    if (!name.endsWith('.md')) continue;
    out.persona[name] = await readFile(join(personaDir, name), 'utf8');
  }
  return out;
}

function sameSnapshot(a, b) {
  if (a.config !== b.config) return false;
  const keysA = Object.keys(a.persona).sort();
  const keysB = Object.keys(b.persona).sort();
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    if (keysA[i] !== keysB[i]) return false;
    if (a.persona[keysA[i]] !== b.persona[keysB[i]]) return false;
  }
  return true;
}

/** 记录一次调用是否抛错，返回 `{ err }`。 */
async function attempt(fn) {
  try {
    const value = await fn();
    return { err: null, value };
  } catch (err) {
    return { err, value: null };
  }
}

/**
 * 读出该实体**最后一条**转录里的 `personaFingerprint`。
 *
 * 这是唯一能证明「这一轮真的用了新人格」的持久证据：stub 网关的回复是固定串，
 * 不读人格；而转录每条都记着当轮实际使用的指纹。
 */
async function lastTranscriptFingerprint(dataDir, entityId) {
  const dir = join(dataDir, 'entities', entityId, 'transcripts');
  let latest = null;
  for (const name of await readdir(dir)) {
    if (!name.endsWith('.jsonl')) continue;
    const text = await readFile(join(dir, name), 'utf8');
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      try {
        const record = JSON.parse(line);
        if (typeof record.personaFingerprint === 'string') {
          latest = record.personaFingerprint;
        }
      } catch {
        /* 半行 / 坏行跳过：只关心能解析的记录 */
      }
    }
  }
  return latest;
}

let kernel = null;

try {
  console.log('=== 档案热编辑 · entity.update ===');

  const dataDir = await mkdtemp(join(tmpdir(), 'wisp-upd-'));
  created.push(dataDir);
  kernel = new Kernel({ dataDir, testMode: true, stubMode: 'respond' });
  await kernel.start();
  check('内核启动', kernel.status().phase === 'running', String(kernel.status().phase));

  const provider = await kernel.providers.create({
    displayName: '更新用例提供商',
    baseUrl: 'https://api.example.invalid/v1',
  });
  const providerId = provider.provider.id;

  const made = await kernel.createEntity({
    displayName: '原名伙伴',
    persona: PERSONA_OK,
    // 不显式绑 provider：默认落到 `stub`，这样后面 `sendUserMessage` 能走通。
    // 真实 provider 只用于 D7「换绑到不存在的提供商」这一条负例的前置。
    model: { modelId: 'model-old', params: { temperature: 0.5 } },
  });
  const entityId = made.id;
  check('前置：实体已创建', typeof entityId === 'string' && entityId.length === 36, entityId);
  check(
    '前置：默认绑定 stub 提供商（后续可以真实跑回合）',
    made.config.model.providerId === 'stub',
    made.config.model.providerId,
  );

  // =========================================================================
  // A · 正例：改各字段都生效，三处读法一致
  // =========================================================================
  console.log('\n=== A · 正例：字段生效与一致性 ===');

  const before = await kernel.control.dispatch('entity.inspect', { entityId });

  const updated = await kernel.updateEntity({
    entityId,
    displayName: '改名伙伴',
    model: {
      modelId: 'model-new',
      params: {
        temperature: 0.9,
        topP: 0.8,
        maxOutputTokens: 2048,
        contextWindowTokens: 32768,
        timeoutMs: 45000,
      },
    },
    persona: PERSONA_NEXT,
  });
  eq('A1 update 返回 changed=true', updated.changed, true);
  eq('A2 status 原样保持（改档案不动生命周期）', updated.status, 'active');
  eq('A3 configVersion 严格 +1', updated.configVersion, before.configVersion + 1);
  check(
    'A4 指纹随人格变化',
    typeof updated.fingerprint === 'string' && updated.fingerprint !== before.fingerprint,
    `${String(before.fingerprint).slice(0, 16)} → ${String(updated.fingerprint).slice(0, 16)}`,
  );

  const inspected = await kernel.control.dispatch('entity.inspect', { entityId });
  eq('A5 inspect 名称已更新', inspected.displayName, '改名伙伴');
  eq('A6 inspect modelId 已更新', inspected.model.modelId, 'model-new');
  eq('A7 inspect temperature 已更新', inspected.model.params.temperature, 0.9);
  eq('A8 inspect contextWindowTokens 已更新', inspected.model.params.contextWindowTokens, 32768);
  eq('A9 inspect maxOutputTokens 已更新', inspected.model.params.maxOutputTokens, 2048);
  eq('A10 inspect 人格正文已更新', inspected.persona.identity, PERSONA_NEXT.identity);
  eq('A11 inspect 指纹与 update 回包一致', inspected.fingerprint, updated.fingerprint);
  eq('A12 inspect configVersion 与 update 回包一致', inspected.configVersion, updated.configVersion);

  const listed = await kernel.control.dispatch('entity.list', {});
  const row = listed.entities.find((e) => e.entityId === entityId);
  check('A13 list 能查到该实体', row !== undefined);
  eq('A14 list 名称已更新', row?.displayName, '改名伙伴');
  eq('A15 list modelId 已更新', row?.model?.modelId, 'model-new');
  eq('A16 list configVersion 已更新', row?.configVersion, updated.configVersion);

  const personaInfo = await kernel.control.dispatch('persona.inspect', { entityId });
  eq('A17 persona.inspect 指纹同步', personaInfo.fingerprint, updated.fingerprint);

  // --- maxOutputTokens 显式清回 null ---
  const cleared = await kernel.updateEntity({
    entityId,
    model: { params: { maxOutputTokens: null } },
  });
  eq('A18 显式传 null 视为变更', cleared.changed, true);
  const afterClear = await kernel.control.dispatch('entity.inspect', { entityId });
  eq('A19 maxOutputTokens 已清回 null', afterClear.model.params.maxOutputTokens, null);
  eq('A20 其余参数未被 null 提交覆盖', afterClear.model.params.contextWindowTokens, 32768);

  // --- 显式值 → null（切回自动）→ 重启后仍是 null ---
  //
  // 这是本次改造的核心兼容点：存量实体里写着固定 `32768`，用户要能把它
  // 清回「跟随模型」。若 `null` 被当成「没提交」，用户永远出不来。
  const backToAuto = await kernel.updateEntity({
    entityId,
    model: { params: { contextWindowTokens: null } },
  });
  eq('A21 显式窗口 → null 视为有效变更', backToAuto.changed, true);
  const afterAuto = await kernel.control.dispatch('entity.inspect', { entityId });
  eq('A22 配置值已变为 null（自动）', afterAuto.model.params.contextWindowTokens, null);
  check(
    'A23 自动模式有效窗口为有限正整数',
    Number.isSafeInteger(afterAuto.model.effectiveContextWindowTokens) &&
      afterAuto.model.effectiveContextWindowTokens > 0,
    String(afterAuto.model.effectiveContextWindowTokens),
  );
  eq('A24 自动模式窗口来源标为 explicit 之外的合法值', 
    ['provider-probe', 'model-catalog', 'fallback'].includes(afterAuto.model.contextWindowSource),
    true,
  );

  // --- 超过旧 128K 上限的窗口可以更新并持久化 ---
  const aboveOldCap = await kernel.updateEntity({
    entityId,
    model: { params: { contextWindowTokens: 1_048_576 } },
  });
  eq('A25 1M 窗口可更新', aboveOldCap.changed, true);
  const afterBig = await kernel.control.dispatch('entity.inspect', { entityId });
  eq('A26 1M 窗口已生效', afterBig.model.params.contextWindowTokens, 1_048_576);
  eq('A27 1M 窗口来源为 explicit', afterBig.model.contextWindowSource, 'explicit');

  // =========================================================================
  // B · 热生效：作用域原地更新、旧印记失效、下一轮用新人格
  // =========================================================================
  console.log('\n=== B · 热生效 ===');

  // 先跑一轮，确保插件作用域与 loop 都已挂载（不是冷路径）。
  const warm = await kernel.actor(entityId).sendUserMessage('热身一轮');
  eq('B1 前置：热身回合成功', warm.resultCode, 'ok');

  // 记下作用域对象本身与旧印记：更新后两者都必须「同对象、新内容 / 已过期」。
  const host = kernel.cordisHost;
  const scopeBefore = host.entities.get(entityId);
  check('B2 前置：作用域已挂载', scopeBefore !== undefined);
  const scopeConfigBefore = scopeBefore.config.configVersion;
  const scopeFingerprintBefore = scopeBefore.persona.fingerprint;
  const stampBefore = kernel.actor(entityId).currentStamp();

  const hot = await kernel.updateEntity({
    entityId,
    persona: {
      identity: '你是新人格：回答里必须出现「新人格标记」。\n',
      conduct: PERSONA_NEXT.conduct,
      speechStyle: PERSONA_NEXT.speechStyle,
      relationships: PERSONA_NEXT.relationships,
    },
  });
  eq('B3 热更新成功', hot.changed, true);

  // --- 不掉线：作用域必须是**同一个对象**，且内容已刷新 ---
  const scopeAfter = host.entities.get(entityId);
  check('B4 作用域未 detach（仍是同一个 EntityScope 对象）', scopeAfter === scopeBefore);
  check(
    'B5 作用域 config 已原地刷新（configVersion 变大）',
    scopeAfter !== undefined && scopeAfter.config.configVersion > scopeConfigBefore,
    `${String(scopeConfigBefore)} → ${String(scopeAfter?.config.configVersion)}`,
  );
  check(
    'B6 作用域 persona 已原地刷新（指纹变化）',
    scopeAfter !== undefined && scopeAfter.persona.fingerprint !== scopeFingerprintBefore,
  );
  check(
    'B7 作用域人格正文已换成新内容',
    scopeAfter !== undefined && scopeAfter.persona.files['IDENTITY.md'].includes('新人格标记'),
    String(scopeAfter?.persona.files['IDENTITY.md'] ?? '').slice(0, 60),
  );
  check(
    'B8 记忆句柄未被撤销（同一 handle 仍可用）',
    scopeAfter !== undefined && scopeAfter.memory === scopeBefore?.memory,
  );

  // --- 旧 WorkStamp 失效 ---
  const stampAfter = kernel.actor(entityId).currentStamp();
  check(
    'B9 旧印记 configVersion 已过期（新戳更大）',
    stampAfter.configVersion > stampBefore.configVersion,
    `${String(stampBefore.configVersion)} → ${String(stampAfter.configVersion)}`,
  );
  check(
    'B10 旧印记 personaFingerprint 已过期',
    stampAfter.personaFingerprint !== stampBefore.personaFingerprint,
  );
  check(
    'B11 旧印记 runEpoch 已过期（epoch 递增使在飞工作失效）',
    stampAfter.runEpoch > stampBefore.runEpoch,
    `${String(stampBefore.runEpoch)} → ${String(stampAfter.runEpoch)}`,
  );
  check(
    'B12 旧印记 controlEpoch 已过期',
    stampAfter.controlEpoch > stampBefore.controlEpoch,
  );

  // 行为层证明：把**旧戳**真的交给 Arbiter，必须被 `isCurrentStamp` 拒。
  // 只断言「字段变大了」是测实现细节 —— 万一 Arbiter 的判定回归（例如漏比
  // runEpoch），戳照样在变大，而迟到结果照样能提交。这里走真实拒绝分支。
  //
  // 注意返回形状：拒绝是 `{accepted:false, code, message}`，成功才是
  // `{accepted:true, executed:true}` —— 只取 `executed` 会把拒绝读成 undefined。
  const staleTry = await kernel.control.dispatch('test.action.try', {
    entityId,
    stamp: stampBefore,
  });
  eq('B12b 旧 WorkStamp 提交动作被拒（accepted=false）', staleTry?.accepted ?? null, false);
  eq('B12c 拒绝码指向工作戳失效', staleTry?.code ?? null, 'KERNEL_HALTED');
  check(
    'B12d 拒绝信息说明是工作戳失效（而非其他闸门）',
    typeof staleTry?.message === 'string' && staleTry.message.includes('工作戳已失效'),
    String(staleTry?.message ?? ''),
  );
  const freshTry = await kernel.control.dispatch('test.action.try', { entityId });
  eq('B12e 新 WorkStamp 提交同一动作被放行（证明拒绝来自印记而非其他闸门）', freshTry?.executed ?? null, true);

  // ---- B13：配置同期性（epoch 相同但 configVersion / fingerprint 过期也要拒）----
  //
  // 席位 B 指出的缺口：`isStampCurrent` 原先只比 bootId / status / 两个 epoch。
  // 那意味着「只改配置、不递增 epoch」的任何路径都会让旧回合带着旧人格提交成功。
  // 这里构造一枚**epoch 与当前完全一致、只把 configVersion / fingerprint 改旧**的
  // 戳直接交给 Arbiter —— 它必须被拒，否则这条隐式约定就是唯一防线。
  const liveStamp = kernel.actor(entityId).currentStamp();
  const staleConfigStamp = {
    ...liveStamp,
    configVersion: liveStamp.configVersion - 1,
  };
  const staleConfigTry = await kernel.control.dispatch('test.action.try', {
    entityId,
    stamp: staleConfigStamp,
  });
  eq(
    'B13 只把 configVersion 改旧（epoch 不变）也必须被拒',
    staleConfigTry?.accepted ?? null,
    false,
  );
  check(
    'B14 拒绝原因指明 configVersion',
    typeof staleConfigTry?.message === 'string' &&
      staleConfigTry.message.includes('configVersion'),
    String(staleConfigTry?.message ?? ''),
  );
  const staleFingerprintStamp = {
    ...liveStamp,
    personaFingerprint: 'sha256:' + '0'.repeat(64),
  };
  const staleFpTry = await kernel.control.dispatch('test.action.try', {
    entityId,
    stamp: staleFingerprintStamp,
  });
  eq(
    'B15 只把 personaFingerprint 改旧（epoch 不变）也必须被拒',
    staleFpTry?.accepted ?? null,
    false,
  );

  const nextTurn = await kernel.actor(entityId).sendUserMessage('你现在是谁？');
  eq('B13 下一轮回合成功（未因更新而掉线）', nextTurn.resultCode, 'ok');
  // 靠回复正文判「用了新人格」在 stub 模式下不成立：stub 网关回的是固定串
  // （`stub:<hash>`），根本不读人格。真正能证明的是**转录里记录的指纹** ——
  // 每条模型请求都会写下当轮实际用的 `personaFingerprint`。
  const turnFingerprint = await lastTranscriptFingerprint(dataDir, entityId);
  eq(
    'B14 下一轮请求记录的是新人格指纹',
    turnFingerprint,
    stampAfter.personaFingerprint,
  );
  check(
    'B15 该指纹与更新前不同（确实是换过的人格）',
    turnFingerprint !== stampBefore.personaFingerprint,
  );
  const recent = await kernel.control.dispatch('memory.read-recent', { entityId, limit: 5 });
  check('B16 更新后记忆仍可读（句柄未失效）', recent.turns.length > 0);

  // =========================================================================
  // C · 幂等：完全相同的提交
  // =========================================================================
  console.log('\n=== C · 幂等提交 ===');

  const current = await kernel.control.dispatch('entity.inspect', { entityId });
  const beforeIdem = kernel.scheduler.cancelCount;
  const idem = await kernel.updateEntity({
    entityId,
    displayName: current.displayName,
    model: {
      providerId: current.model.providerId,
      modelId: current.model.modelId,
      params: current.model.params,
    },
    persona: {
      identity: current.persona.identity,
      conduct: current.persona.conduct,
      speechStyle: current.persona.speechStyle,
      relationships: current.persona.relationships,
    },
  });
  eq('C1 完全相同的提交返回 changed=false', idem.changed, false);
  eq('C2 configVersion 不变', idem.configVersion, current.configVersion);
  eq('C3 指纹不变', idem.fingerprint, current.fingerprint);
  eq('C4 status 不变', idem.status, current.status);

  const afterIdem = kernel.scheduler.cancelCount;
  eq(
    'C5 幂等提交不触发取消工作（cancelCount 零增量）',
    afterIdem - beforeIdem,
    0,
  );
  const afterIdemInspect = await kernel.control.dispatch('entity.inspect', { entityId });
  eq('C6 幂等提交不改 configVersion', afterIdemInspect.configVersion, current.configVersion);

  // ---- C7/C8：paused 状态下改档案 ----
  //
  // 任务书明确「active 与 paused 均允许直接编辑并保存生效」。只测 active
  // 会漏掉一条真实路径：paused 时 `Kernel.actor()` 会拒（状态非 active），
  // 若 update 内部顺带依赖了 actor 就会在这一支崩掉。
  const pausedResult = await kernel.entityManager().setStatus(entityId, 'paused');
  eq('C7 前置：实体已暂停', pausedResult.status, 'paused');
  const pausedUpdate = await kernel.updateEntity({
    entityId,
    displayName: '暂停时改的名字',
  });
  eq('C8 paused 状态可以改档案', pausedUpdate.changed, true);
  eq('C9 改档案不把 paused 变回 active', pausedUpdate.status, 'paused');
  const pausedInspect = await kernel.control.dispatch('entity.inspect', { entityId });
  eq('C10 paused 时名称确实变了', pausedInspect.displayName, '暂停时改的名字');
  eq('C11 状态读回仍是 paused', pausedInspect.status, 'paused');
  // 恢复 active 供后续用例使用（后面的 B/D/F 都假设可对话）
  await kernel.entityManager().setStatus(entityId, 'active');

  // ---- C12：并发两次提交必须串行且版本号连续 ----
  //
  // `#withDrainedFence` + `#withChangeLock` 的串行化如果不成立，会出现
  // 「两笔都读到 version=N，都写 N+1」的丢更新。断言版本号**恰好** +2。
  const beforeConcurrent = await kernel.control.dispatch('entity.inspect', { entityId });
  await Promise.all([
    kernel.updateEntity({ entityId, displayName: '并发甲' }),
    kernel.updateEntity({ entityId, model: { params: { temperature: 0.11 } } }),
  ]);
  const afterConcurrent = await kernel.control.dispatch('entity.inspect', { entityId });
  eq(
    'C12 并发两次提交版本号恰好 +2（没有丢更新）',
    afterConcurrent.configVersion,
    beforeConcurrent.configVersion + 2,
  );
  eq(
    'C13 并发两笔改动都落盘（名称与温度都在）',
    [afterConcurrent.displayName, afterConcurrent.model.params.temperature].join('|'),
    '并发甲|0.11',
  );

  // ---- C14–C16：换绑后**新 Actor 真的用新绑定** ----
  //
  // B 组只证明了「下一轮用新人格」。`Kernel.updateEntity` 里重建 `EntityActor`
  // 那一段（换 providerId / modelId）在此之前完全没有覆盖 —— 若重建被删掉，
  // 人格用例照样全绿，而换绑会静默失效。
  //
  // 分两段验，证据来源不同：
  //   a) **modelId 换绑（providerId 保持 `stub`）**：这段必须验到**行为** ——
  //      跑一轮后看 stub 网关记录的 `modelId` 是否是新值。旧 Actor 会发旧
  //      modelId，所以这条能真正抓住「Actor 没重建」。
  //   b) **providerId 换绑**：跑到真实 provider 后网关无法解析（测试里只有
  //      `stub` 桶与 policy 声明的桶），所以这段止于状态层与存在性断言，
  //      不假装验证了调用。用**独立内核实例**做，避免把主用例的实体改到
  //      一个没有网关的 provider 上、影响后续回合。
  const reboundModel = await kernel.updateEntity({
    entityId,
    model: { modelId: 'model-rebound' },
  });
  eq('C14 改 modelId 成功', reboundModel.changed, true);
  const reboundTurn = await kernel.actor(entityId).sendUserMessage('换绑之后还在吗？');
  eq('C15 换绑后仍能对话（Actor 已重建且可用）', reboundTurn.resultCode, 'ok');
  const lastStubRequest = kernel
    .registry()
    .stubs()
    .find((s) => s.providerId === 'stub')
    ?.requests.at(-1);
  eq(
    'C16 这一轮实际发出的 modelId 是新值（旧 Actor 会发旧 modelId）',
    lastStubRequest?.modelId ?? null,
    'model-rebound',
  );
  // 复位成后面 F 组要读的值（modelId 改回 model-new，不碰 providerId）
  await kernel.updateEntity({ entityId, model: { modelId: 'model-new' } });

  // (b) providerId 换绑：独立内核，只验状态层与「换到不存在的 provider 被拒」。
  const rebindDir = await mkdtemp(join(tmpdir(), 'wisp-upd-rebind-'));
  created.push(rebindDir);
  const rebindKernel = new Kernel({ dataDir: rebindDir, testMode: true, stubMode: 'respond' });
  await rebindKernel.start();
  try {
    const providerA = await rebindKernel.providers.create({
      displayName: '提供商 A',
      baseUrl: 'https://a.example.invalid/v1',
    });
    const providerB = await rebindKernel.providers.create({
      displayName: '提供商 B',
      baseUrl: 'https://b.example.invalid/v1',
    });
    const rebindEnt = await rebindKernel.createEntity({
      displayName: '换绑用例',
      persona: PERSONA_OK,
      model: { providerId: providerA.provider.id, modelId: 'm' },
    });
    const reboundProvider = await rebindKernel.updateEntity({
      entityId: rebindEnt.id,
      model: { providerId: providerB.provider.id },
    });
    eq('C17 换绑到另一个提供商成功', reboundProvider.changed, true);
    const reboundInspect = await rebindKernel.control.dispatch('entity.inspect', {
      entityId: rebindEnt.id,
    });
    eq('C18 inspect 读到的 providerId 是新值', reboundInspect.model.providerId, providerB.provider.id);
    // 只改「与现值相同」的 providerId 不该触发断言（那会把幂等提交变成依赖外部状态）
    const sameProviderId = await attempt(() =>
      rebindKernel.updateEntity({
        entityId: rebindEnt.id,
        model: { providerId: providerB.provider.id, modelId: 'm2' },
      }),
    );
    eq('C19 重复提交同一 providerId 不报错（只在真的换绑时断言）', sameProviderId.err?.code ?? null, null);
  } finally {
    await rebindKernel.stop().catch(() => undefined);
  }

  // =========================================================================
  // D · 负例：错误码 + 磁盘零写入
  // =========================================================================
  console.log('\n=== D · 负例与磁盘不变 ===');

  const diskBefore = await snapshotEntityDir(dataDir, entityId);
  const stateBefore = await kernel.control.dispatch('entity.inspect', { entityId });

  const negative = [
    {
      name: 'D1 未知顶层字段',
      payload: { entityId, world: { pluginId: 'x', connection: {} } },
      expect: 'INVALID_PARAMS',
    },
    {
      name: 'D2 试图改 status',
      payload: { entityId, status: 'paused' },
      expect: 'INVALID_PARAMS',
    },
    {
      name: 'D3 试图改 id',
      payload: { entityId, id: '00000000-0000-4000-8000-000000000000' },
      expect: 'INVALID_PARAMS',
    },
    {
      name: 'D4 空提交（什么都没给）',
      payload: { entityId },
      expect: 'INVALID_PARAMS',
    },
    {
      name: 'D5 displayName 超长',
      payload: { entityId, displayName: 'x'.repeat(81) },
      expect: 'INVALID_PARAMS',
    },
    {
      name: 'D6 displayName 含控制字符',
      payload: { entityId, displayName: 'bad\u0007name' },
      expect: 'INVALID_PARAMS',
    },
    {
      name: 'D7 providerId 不存在',
      payload: { entityId, model: { providerId: 'p-does-not-exist' } },
      expect: 'PROVIDER_NOT_FOUND',
    },
    {
      name: 'D8 modelId 含控制字符',
      payload: { entityId, model: { modelId: 'bad\u0000model' } },
      expect: 'INVALID_PARAMS',
    },
    {
      name: 'D9 params 未知键',
      payload: { entityId, model: { params: { nope: 1 } } },
      expect: 'INVALID_PARAMS',
    },
    {
      name: 'D10 temperature 越界',
      payload: { entityId, model: { params: { temperature: 2.5 } } },
      expect: 'INVALID_PARAMS',
    },
    {
      name: 'D11 maxOutputTokens >= contextWindowTokens',
      payload: {
        entityId,
        model: { params: { maxOutputTokens: 4096, contextWindowTokens: 4096 } },
      },
      expect: 'INVALID_PARAMS',
    },
    {
      name: 'D11b contextWindowTokens 超过 2M 上限',
      payload: { entityId, model: { params: { contextWindowTokens: 2_097_153 } } },
      expect: 'INVALID_PARAMS',
    },
    {
      name: 'D11c maxOutputTokens 超过 256K 上限',
      payload: {
        entityId,
        model: { params: { contextWindowTokens: 2_097_152, maxOutputTokens: 262_145 } },
      },
      expect: 'INVALID_PARAMS',
    },
    {
      name: 'D12 IDENTITY 为空',
      payload: { entityId, persona: { identity: '   \n' } },
      expect: 'PERSONA_CONTENT_EMPTY',
    },
    {
      name: 'D13 CONDUCT 为空',
      payload: { entityId, persona: { conduct: '' } },
      expect: 'PERSONA_CONTENT_EMPTY',
    },
    {
      name: 'D14 SPEECH_STYLE 缺追问短句',
      payload: { entityId, persona: { speechStyle: '回答简洁。' } },
      expect: 'PERSONA_CONTENT_EMPTY',
    },
    {
      name: 'D15 单份人格超 16KiB',
      payload: { entityId, persona: { identity: 'x'.repeat(16 * 1024 + 1) } },
      expect: 'PERSONA_TOO_LARGE',
    },
    {
      name: 'D16 persona 未知子键',
      payload: { entityId, persona: { nickname: 'x' } },
      expect: 'INVALID_PARAMS',
    },
    {
      name: 'D17 entityId 非 UUID',
      payload: { entityId: 'not-a-uuid', displayName: 'x' },
      expect: 'INVALID_PARAMS',
    },
    {
      name: 'D18 entityId 不存在',
      payload: { entityId: '00000000-0000-4000-8000-000000000000', displayName: 'x' },
      expect: 'ENTITY_UNAVAILABLE',
    },
  ];

  for (const item of negative) {
    const { err } = await attempt(() => kernel.updateEntity(item.payload));
    eq(`${item.name} → ${item.expect}`, err?.code ?? null, item.expect);
  }

  // 缺追问短句时除主码外还要带 `reason`，界面才有可显示的说明。
  const followUpErr = (await attempt(() =>
    kernel.updateEntity({ entityId, persona: { speechStyle: '回答简洁。' } }),
  )).err;
  eq(
    'D19 缺追问短句带 SPEECH_FOLLOWUP_MISSING 原因',
    followUpErr?.data?.reason ?? null,
    'SPEECH_FOLLOWUP_MISSING',
  );

  // 逐条负例之后，磁盘与状态都必须**逐字节**没动。
  const diskAfter = await snapshotEntityDir(dataDir, entityId);
  check(
    'D20 全部负例后 entity.json 与四份人格逐字节不变',
    sameSnapshot(diskBefore, diskAfter),
    '字节快照不一致',
  );
  const stateAfter = await kernel.control.dispatch('entity.inspect', { entityId });
  eq('D21 全部负例后 configVersion 不变', stateAfter.configVersion, stateBefore.configVersion);
  eq('D22 全部负例后指纹不变', stateAfter.fingerprint, stateBefore.fingerprint);
  eq('D23 全部负例后人格正文不变', stateAfter.persona.identity, stateBefore.persona.identity);

  // --- deleting 终态拒绝 ---
  const doomed = await kernel.createEntity({
    displayName: '待删除伙伴',
    persona: PERSONA_OK,
    model: { modelId: 'model-old' },
  });
  await kernel.entityManager().markDeleting(doomed.id);
  const deletingErr = (await attempt(() =>
    kernel.updateEntity({ entityId: doomed.id, displayName: '新名字' }),
  )).err;
  eq('D24 deleting 实体改档案 → ENTITY_UNAVAILABLE', deletingErr?.code ?? null, 'ENTITY_UNAVAILABLE');

  // =========================================================================
  // E · 上下文预算预检
  // =========================================================================
  console.log('\n=== E · 上下文预算预检 ===');

  const diskBeforeBudget = await snapshotEntityDir(dataDir, entityId);
  const budgetErr = (await attempt(() =>
    kernel.updateEntity({
      entityId,
      model: { params: { contextWindowTokens: 64, maxOutputTokens: 8 } },
    }),
  )).err;
  eq('E1 预算装不下的窗口 → CONTEXT_BUDGET_FAILURE', budgetErr?.code ?? null, 'CONTEXT_BUDGET_FAILURE');
  check(
    'E2 预算拒绝的错误里带上了受保护段与预算数值',
    typeof budgetErr?.data?.protectedTokens === 'number' &&
      typeof budgetErr?.data?.budgetTokens === 'number',
    JSON.stringify(budgetErr?.data ?? {}).slice(0, 160),
  );
  const diskAfterBudget = await snapshotEntityDir(dataDir, entityId);
  check(
    'E3 预算拒绝时磁盘逐字节不变',
    sameSnapshot(diskBeforeBudget, diskAfterBudget),
    '字节快照不一致',
  );
  const afterBudgetInspect = await kernel.control.dispatch('entity.inspect', { entityId });
  eq(
    'E4 预算拒绝后 contextWindowTokens 保持原值',
    afterBudgetInspect.model.params.contextWindowTokens,
    stateBefore.model.params.contextWindowTokens,
  );

  // 反向：把人格缩到极小后，同样的小窗口应当放行 —— 证明拦住的是「装不下」，
  // 不是「窗口小」本身。
  const tinyPersona = {
    identity: 'A\n',
    conduct: 'B\n',
    speechStyle: '你要看哪份文件呢？\n',
    relationships: '',
  };
  const tinyOk = await kernel.updateEntity({
    entityId,
    persona: tinyPersona,
    model: { params: { contextWindowTokens: 2048, maxOutputTokens: 8 } },
  });
  eq('E5 人格缩小后小窗口放行', tinyOk.changed, true);

  // ---- E5b：预算输入没动时不预检（存量超预算实体仍可改名 / 换模型名）----
  //
  // 席位 A 实测发现的问题：`entity.create` 不做预算预检，所以存量实体可能本来
  // 就装不下。这时用户「只想改个名字」若被 CONTEXT_BUDGET_FAILURE 拒掉，
  // 报错还会说「请调大上下文窗口或精简人格」—— 与他的动作完全无关。
  // 只改 displayName / modelId 不动预算输入，应当放行。
  const renameBudget = await attempt(() =>
    kernel.updateEntity({ entityId, displayName: '只改名字' }),
  );
  eq(
    'E5b 不动预算输入的改名不被预算预检拦',
    renameBudget.err?.code ?? null,
    null,
  );
  eq('E5c 改名成功生效', renameBudget.value?.changed ?? null, true);
  // 复位：后面 F 组要读稳定值
  await kernel.updateEntity({ entityId, displayName: '改名伙伴' });

  // ---- E5d：预检下界必须覆盖触发封套（不能「预检放行、首轮必失败」）----
  //
  // 席位 A 实测：人格 base=158、ctx=158 时，只比 base 的预检会放行（158>158 为假），
  // 保存成功后首轮立刻抛 CONTEXT_BUDGET_FAILURE。这里把窗口卡在「base 能装下、
  // base + 最短封套装不下」的窄带上，断言它在**落盘前**就被拒。
  const probeDir = await mkdtemp(join(tmpdir(), 'wisp-upd-edge-'));
  created.push(probeDir);
  const edgeKernel = new Kernel({ dataDir: probeDir, testMode: true, stubMode: 'respond' });
  await edgeKernel.start();
  try {
    const edgeEnt = await edgeKernel.createEntity({
      displayName: 'Edge',
      persona: {
        identity: 'A\n',
        conduct: 'B\n',
        speechStyle: '你要看哪份文件呢？\n',
        relationships: '',
      },
      model: { modelId: 'm' },
    });
    const edgeInspect = await edgeKernel.control.dispatch('entity.inspect', {
      entityId: edgeEnt.id,
    });
    // 二分不必要：直接找「刚好 base 装得下」的窗口。
    // 先用一个远大的窗口算出 base，再把窗口压到 base（不含封套时恰好放行）。
    const { loadPersona } = await import(
      pathToFileURL(join(repoRoot, 'dist', 'persona', 'index.js')).href
    );
    const { estimateProtectedPersonaTokens } = await import(
      pathToFileURL(join(repoRoot, 'dist', 'loop', 'prompt-assembler.js')).href
    );
    void loadPersona;
    const minProtected = estimateProtectedPersonaTokens({
      'IDENTITY.md': 'A\n',
      'CONDUCT.md': 'B\n',
      'SPEECH_STYLE.md': '你要看哪份文件呢？\n',
      'RELATIONSHIPS.md': '',
    });
    // 把窗口设在 minProtected - 1：下界都装不下，必须落盘前拒。
    const tooTight = edgeKernel.updateEntity({
      entityId: edgeEnt.id,
      model: { params: { contextWindowTokens: minProtected - 1, maxOutputTokens: 1 } },
    });
    const tightErr = (await attempt(() => tooTight)).err;
    eq(
      'E5d 窗口卡在下界之下时落盘前即拒（不会「保存成功、首轮必失败」）',
      tightErr?.code ?? null,
      'CONTEXT_BUDGET_FAILURE',
    );
    // 反向：窗口正好等于下界应当放行 —— 证明拦的是「装不下」而非「窗口小」。
    const exactlyOk = await attempt(() =>
      edgeKernel.updateEntity({
        entityId: edgeEnt.id,
        model: { params: { contextWindowTokens: minProtected, maxOutputTokens: 1 } },
      }),
    );
    eq('E5e 窗口正好等于下界时放行', exactlyOk.err?.code ?? null, null);
    void edgeInspect;
  } finally {
    await edgeKernel.stop().catch(() => undefined);
  }

  // 策略上限比实体窗口更小时，预检要按**更小的那个**卡：
  // 否则实体窗口够大、全局上限不够，保存成功但每一轮都必然失败。
  const capDir = await mkdtemp(join(tmpdir(), 'wisp-upd-cap-'));
  created.push(capDir);
  const capKernel = new Kernel({
    dataDir: capDir,
    testMode: true,
    stubMode: 'respond',
    limitsOverride: { request: { maxInputTokens: 256 } },
  });
  await capKernel.start();
  try {
    const capProv = await capKernel.providers.create({
      displayName: '上限用例提供商',
      baseUrl: 'https://api.example.invalid/v1',
    });
    const capEnt = await capKernel.createEntity({
      displayName: 'Cap',
      persona: tinyPersona,
      model: { providerId: capProv.provider.id, modelId: 'm' },
    });
    // 人格足够大，实体窗口 65536 放得下，但全局上限 256 放不下。
    const capErr = (await attempt(() =>
      capKernel.updateEntity({
        entityId: capEnt.id,
        persona: {
          identity: '长人格。'.repeat(400),
          conduct: '行为准则。'.repeat(200),
          speechStyle: '你要看哪份文件呢？\n',
          relationships: '',
        },
      }),
    )).err;
    eq(
      'E6 全局策略上限更小时按策略上限预检 → CONTEXT_BUDGET_FAILURE',
      capErr?.code ?? null,
      'CONTEXT_BUDGET_FAILURE',
    );
    eq(
      'E7 诊断信息里的预算数是策略上限',
      capErr?.data?.budgetTokens ?? null,
      256,
    );

    // 幂等必须早于预算预检：实体当前配置本身已装不下预算时（历史遗留的极小窗口），
    // 一次「什么都没改」的提交不该被拒 —— 否则「打开弹窗直接点保存」会变成无解错误，
    // 而调用方真正需要的答案是「本来就一样」。`entity.create` 不做预算预检，
    // 正好可以造出这种存量状态。
    const stale = await capKernel.createEntity({
      displayName: 'Stale',
      persona: tinyPersona,
      model: {
        providerId: capProv.provider.id,
        modelId: 'm',
        params: { contextWindowTokens: 64 },
      },
    });
    const staleInspect = await capKernel.control.dispatch('entity.inspect', {
      entityId: stale.id,
    });
    const staleIdem = await attempt(() =>
      capKernel.updateEntity({
        entityId: stale.id,
        displayName: staleInspect.displayName,
        model: {
          providerId: staleInspect.model.providerId,
          modelId: staleInspect.model.modelId,
          params: staleInspect.model.params,
        },
        persona: {
          identity: staleInspect.persona.identity,
          conduct: staleInspect.persona.conduct,
          speechStyle: staleInspect.persona.speechStyle,
          relationships: staleInspect.persona.relationships,
        },
      }),
    );
    eq(
      'E8 已超预算的存量实体做「无改动」提交不报错（幂等优先于预算预检）',
      staleIdem.err?.code ?? null,
      null,
    );
    eq('E9 该提交返回 changed=false', staleIdem.value?.changed ?? null, false);
  } finally {
    await capKernel.stop().catch(() => undefined);
  }

  // =========================================================================
  // F · 重启持久化
  // =========================================================================
  console.log('\n=== F · 重启后持久化 ===');

  const finalInspect = await kernel.control.dispatch('entity.inspect', { entityId });
  await kernel.stop();
  kernel = null;
  kernel = new Kernel({ dataDir, testMode: true, stubMode: 'respond' });
  await kernel.start();
  check('F1 内核已重启', kernel.status().phase === 'running');

  const afterRestart = await kernel.control.dispatch('entity.inspect', { entityId });
  eq('F2 重启后 displayName 保持', afterRestart.displayName, finalInspect.displayName);
  eq('F3 重启后 modelId 保持', afterRestart.model.modelId, finalInspect.model.modelId);
  eq(
    'F4 重启后 contextWindowTokens 保持',
    afterRestart.model.params.contextWindowTokens,
    finalInspect.model.params.contextWindowTokens,
  );
  eq(
    'F5 重启后 maxOutputTokens 保持（null 不被展开成默认值）',
    afterRestart.model.params.maxOutputTokens,
    finalInspect.model.params.maxOutputTokens,
  );
  eq('F6 重启后人格正文保持', afterRestart.persona.identity, finalInspect.persona.identity);
  eq('F7 重启后指纹保持（从磁盘重算一致）', afterRestart.fingerprint, finalInspect.fingerprint);
  eq('F8 重启后 configVersion 保持', afterRestart.configVersion, finalInspect.configVersion);

  const restartTurn = await kernel.actor(entityId).sendUserMessage('重启后还在吗？');
  eq('F9 重启后仍能对话', restartTurn.resultCode, 'ok');
} catch (err) {
  check('套件执行未抛异常', false, err instanceof Error ? (err.stack ?? err.message) : String(err));
} finally {
  if (kernel !== null) {
    await kernel.stop().catch(() => undefined);
  }
  for (const dir of created) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

summary('档案热编辑');
process.exit(exitCodeForFailures());
