/**
 * 模型感知的动态上下文窗口——**集成侧**（依赖真实内核）。
 *
 * ## 与 `tests/model-context-window-unit.mjs` 的分工
 *
 * 纯函数断言（`validateModelParams` / `parseModelsPayload` / `resolveContextWindow` /
 * `parseProvidersDocumentValue` / `assembleLoopPrompt` 的预算行为）已拆到
 * `tests/model-context-window-unit.mjs`，那边不起内核，百毫秒级跑完。
 *
 * 本文件只留**必须起内核**的部分：
 *   §6   端到端预算边界（`spawnKernel` 子进程 + 重启往返）
 *   §6b2 30 轮 × 4000 单位的大上下文累积（在 §6 内，必须与该生命周期的实体同源）
 *   §7   policy 钳制优先于 1M（进程内 `Kernel`）
 *   §6b3b 自动模式 → 四级解析 → 用解析出的窗口做预算（进程内 `Kernel`）
 *   §8   步内换模型：提交预算钳到该步实际模型的窗口（进程内 `Kernel`）
 *   §9   ProviderService ModelView 能力透传 + projection 越界丢弃（进程内 `Kernel`）
 *
 * ## 断言数守恒
 *
 * 拆分前本套件 191 条断言。拆分后：
 *   `model-context-window-unit.mjs` = 125
 *   本文件                          = 66
 * 125 + 66 = 191。**不得**因拆分而少测。
 *
 * ## 为什么四个内核块并发
 *
 * §7 / §6b3b / §8 / §9 各自持有**独立的 `mkdtemp` dataDir**（见文件末尾的
 * `CONCURRENT_DATA_DIRS` 打印），彼此之间没有共享磁盘状态；它们原本是四段
 * 串行等待，现在 `Promise.all` 并发，并在 §6 之前就把它们**先发出去**，
 * 让 §6b2 那 30 轮（约 8s）与四个内核同时推进，而不是排在它后面白等。
 *
 * ## ⚠️ 红线：`user.send` 的 4096 码点硬上限
 *
 * `src/control/index.ts` 拦截 `> 4096` code points 的 `text`。所以 §6b2 **不能**
 * 靠"把每轮消息加长"来提速 —— 那会直接 `INVALID_PARAMS`。
 * 提速只能靠**并发**，`ROUNDS` 与每轮字数保持原值，验证强度不许降。
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  check,
  eq,
  summary,
  exitCodeForFailures,
  makeDataDir,
  writeLimits,
  cleanup,
  spawnKernel,
  PERSONA_OK,
} from './lib/harness.mjs';

const { Kernel } = await import('../dist/kernel/kernel.js');
const { MAX_CONTEXT_WINDOW_TOKENS, MAX_OUTPUT_TOKENS_LIMIT } = await import(
  '../dist/entity/schema.js'
);
const { PROBED_CONTEXT_WINDOW_MIN } = await import('../dist/provider-config/schema.js');
const { projectProviderView, projectModelsFetch } = await import(
  '../dist/desktop/projection.js'
);
const { assembleLoopPrompt } = await import('../dist/loop/prompt-assembler.js');

/**
 * §6b3b 用的「单次请求破 131K」夹具（真实例子人格 + 40 条 × 4000 单位历史）。
 *
 * 纯构造，不碰内核；`assembleLoopPrompt` 的裁剪行为本身已在单测侧
 * （`model-context-window-unit.mjs` 的 §6b3）测过，这里只用来证明
 * **解析出的窗口真的装得下**。
 */
async function buildHugePromptFixture() {
  const personaDir = join(import.meta.dirname, '..', 'examples', 'personas', 'arona');
  const personaFiles = {
    'IDENTITY.md': await readFile(join(personaDir, 'IDENTITY.md'), 'utf8'),
    'CONDUCT.md': await readFile(join(personaDir, 'CONDUCT.md'), 'utf8'),
    'SPEECH_STYLE.md': await readFile(join(personaDir, 'SPEECH_STYLE.md'), 'utf8'),
    'RELATIONSHIPS.md': await readFile(join(personaDir, 'RELATIONSHIPS.md'), 'utf8'),
  };
  const persona = {
    files: personaFiles,
    fingerprint: 'sha256:' + 'a'.repeat(64),
    bytes: Object.fromEntries(
      Object.entries(personaFiles).map(([k, v]) => [k, Buffer.byteLength(v, 'utf8')]),
    ),
  };
  const trigger = {
    eventId: 'ev-huge',
    sourceKind: 'ui-user',
    taskType: 'user',
    sourceActorId: 'teacher',
    content: '这条消息本身很短，真正的体积在多轮历史里',
    allowSilence: false,
    maxStepsPerTurn: 6,
    rootId: null,
    createdAtMs: 1_700_000_000_000,
    meta: {},
  };
  // 40 条 × 4000 CJK 字符 ≈ 160_000 单位，单次请求稳破 131_072
  const recentTurns = Array.from({ length: 40 }, (_v, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `第${i}轮：${'测'.repeat(4000)}`,
  }));
  return { persona, trigger, recentTurns };
}

// ===========================================================================
// 并发内核的 dataDir：**必须在起跑前各自 `mkdtemp` 出来**
// ===========================================================================
//
// 为什么要显式分开建：四个块原本各自在内部 `makeDataDir`，串行时看不出问题；
// 一旦并发，只要有任意两个共用同一个 dataDir，state / journal / providers.json
// 就会互相覆盖，出现"偶发失败"这种最难查的假红。
// `mkdtemp` 保证每个 kernel 拿到全局唯一的临时目录，这里把路径打印出来，
// 事后可从日志直接核对四者互不相同。
console.log('\n=== 并发内核 dataDir 独立性 ===');
const CONCURRENT_DATA_DIRS = {
  '§7 capKernel': await makeDataDir('wisp-ctxwin-cap-'),
  '§6b3b resolveKernel': await makeDataDir('wisp-ctxwin-resolve-'),
  '§8 overrideKernel': await makeDataDir('wisp-ctxwin-override-'),
  '§9 provKernel': await makeDataDir('wisp-mk20-prov-'),
};
for (const [label, dir] of Object.entries(CONCURRENT_DATA_DIRS)) {
  console.log(`  ${label.padEnd(22)} → ${dir}`);
}
{
  const unique = new Set(Object.values(CONCURRENT_DATA_DIRS));
  if (unique.size !== Object.keys(CONCURRENT_DATA_DIRS).length) {
    throw new Error(
      `并发内核的 dataDir 必须互不相同，实际 ${unique.size} 个不同目录 / ${Object.keys(CONCURRENT_DATA_DIRS).length} 个内核`,
    );
  }
}

// ===========================================================================
// 7. 策略钳制压得过 1M
// ===========================================================================
async function runCapKernel() {
  console.log('\n=== 7. policy 钳制优先于大窗口 ===');
  const capDir = CONCURRENT_DATA_DIRS['§7 capKernel'];
  let capKernel = null;
  try {
    capKernel = new Kernel({
      dataDir: capDir,
      testMode: true,
      limitsOverride: {
        global: { requestsPerMinute: 100, requestsPerHour: 100 },
        entityDefaults: { requestsPerMinute: 100, requestsPerHour: 100 },
        request: { maxInputTokens: 512 },
      },
    });
    await capKernel.start();
    const entity = await capKernel.createEntity({
      displayName: '1M 但被策略钳制',
      persona: PERSONA_OK,
      // 显式 1M：策略上限 512 必须仍然压得过它
      model: { params: { contextWindowTokens: 1_048_576 } },
    });
    let capErr = null;
    try {
      await capKernel.actor(entity.id).sendUserMessage('验'.repeat(2000));
    } catch (err) {
      capErr = err;
    }
    eq('1M 显式窗口 + policy 512 → 仍被拦截', capErr?.code, 'CONTEXT_BUDGET_FAILURE');
    eq('诊断归因为 policy（不是 entity）', capErr?.data?.budgetSource, 'policy');
    eq(
      '诊断记录实体窗口为 1M（不是被钳制后的值）',
      capErr?.data?.entityContextWindowTokens,
      1_048_576,
    );
    eq('诊断记录策略上限 512', capErr?.data?.policyMaxInputTokens, 512);
  } finally {
    if (capKernel !== null) await capKernel.stop().catch(() => undefined);
    await cleanup(capDir);
  }
}

// ===========================================================================
// 6b3b. 端到端把解析链接上
// ===========================================================================
//
// 单测侧已证明「汇编器在 1M 下装得下 163K」（字面量预算）。这一段补上缺的
// 那一跳：**自动模式 → 四级解析 → 用解析出的窗口做预算**。
// 用 gemini-2.5-pro（目录 1M）走内核解析，再把结果直接喂给汇编器，
// 断言它能装下超过旧 131_072 上限的输入。
//
// 解析链需要真实的 providers store 与 Kernel 装配，不能靠裸函数拼 —— 所以留在这里。
async function runResolveKernel() {
  console.log('\n=== 6b3b 端到端把解析链接上 ===');
  const resolveDir = CONCURRENT_DATA_DIRS['§6b3b resolveKernel'];
  const { persona, trigger, recentTurns } = await buildHugePromptFixture();
  let resolveKernel = null;
  try {
    resolveKernel = new Kernel({
      dataDir: resolveDir,
      testMode: true,
      stubMode: 'respond',
    });
    await resolveKernel.start();
    const resolvedForBig = await resolveKernel.control.dispatch('model.resolve-context', {
      modelId: 'gemini-2.5-pro',
      contextWindowTokens: null,
    });
    eq('6b3b 自动模式解析 gemini-2.5-pro 得到 1M', resolvedForBig.tokens, 1_048_576);
    eq('6b3b 解析来源为 model-catalog', resolvedForBig.source, 'model-catalog');

    const viaResolved = assembleLoopPrompt({
      persona,
      trigger,
      budgetTokens: resolvedForBig.tokens,
      recentTurns,
      includePersona: true,
      recentTurnsOrder: 'oldest-first',
    });
    check(
      '6b3b 用解析出的窗口做预算，单次请求装下 >131072 单位且零丢弃',
      viaResolved.totalTokens > 131_072 && viaResolved.stats.recentTurnsDropped === 0,
      `totalTokens=${String(viaResolved.totalTokens)} dropped=${String(viaResolved.stats.recentTurnsDropped)}`,
    );
    await resolveKernel.stop().catch(() => undefined);
    resolveKernel = null;
  } finally {
    if (resolveKernel !== null) await resolveKernel.stop().catch(() => undefined);
    await cleanup(resolveDir);
  }
}

// ===========================================================================
// 8. 步内换模型：提交预算必须钳到该步实际模型的窗口
// ===========================================================================
//
// 为什么必须单独立这一组：`step/pre-llm` 钩子可以把 `stepPreState.providerId`
// / `modelId` 改掉（生产上是 `@wisp/play` 的自主巡检 `autonomyModelOverride`）。
// 而**调度器的预算判定只读 `SchedulerSubmit.maxInputTokens`** ——
// `SchedulerSubmit.contextWindowTokens` 那个字段在调度器里根本不参与判定
// （`scheduler/index.ts` 只在类型声明处出现），只有 `assemblePrompt` 会读，
// 而生产路径不经过它。
//
// 所以「按实际模型解析窗口」这件事，如果只填 `contextWindowTokens`，是**无效**
// —— 会留下「注释说已修、行为仍旧」的假修复。这一组就是用来钉住这一点的：
// 用一个把模型 override 成极小窗口的钩子，断言提交出去的 `maxInputTokens`
// 必须被压到那个小窗口，否则该步的 prompt 会被真实放行到超限。
async function runOverrideKernel() {
  console.log('\n=== 8. 步内换模型：提交预算钳到该步窗口 ===');
  const overrideDir = CONCURRENT_DATA_DIRS['§8 overrideKernel'];
  const { DEFAULT_MAIN_LOOP_SPEC } = await import('../dist/core-plugin/index.js');
  let overrideKernel = null;
  try {
    overrideKernel = new Kernel({
      dataDir: overrideDir,
      testMode: true,
      stubMode: 'respond',
      limitsOverride: {
        global: { requestsPerMinute: 100, requestsPerHour: 100 },
        entityDefaults: { requestsPerMinute: 100, requestsPerHour: 100 },
      },
    });
    await overrideKernel.start();

    // 构造差异：实体**显式 1M**（explicit），钩子把本步模型切到按目录只有
    // 128K 的 `deepseek-flash`。
    // 期望：该步的 maxInputTokens 被钳到 128K，而不是放行 1M。
    const entity = await overrideKernel.createEntity({
      displayName: '步内换模型伙伴',
      persona: PERSONA_OK,
      model: {
        modelId: 'stub-v0',
        params: { contextWindowTokens: 1_048_576, timeoutMs: 120_000 },
      },
    });

    const scope = overrideKernel.cordisHost.entities.get(entity.id);
    check('8 前置：实体作用域已挂载', scope !== undefined, '');
    if (scope === undefined) throw new Error('作用域未挂载，无法继续');

    // 钩子把本步模型切到 `deepseek-flash`（目录 128K），而实体显式 1M。
    // 期望提交预算 = min(回合基线 1M, 本步窗口 128K) = 128K。
    //
    // 只挂到本实体作用域上（`scope.ctx`），不会影响另一个参照实体。
    scope.ctx.on('step/pre-llm', (s) => {
      s.modelId = 'deepseek-flash';
      return s;
    });

    // 抓 scheduler.submit 实参
    const submitted = [];
    const realSubmit = overrideKernel.scheduler.submit.bind(overrideKernel.scheduler);
    overrideKernel.scheduler.submit = (req) => {
      submitted.push({ maxInputTokens: req.maxInputTokens, contextWindowTokens: req.contextWindowTokens });
      return realSubmit(req);
    };

    await overrideKernel.actor(entity.id).sendUserMessage('步内换模型后预算应被钳制');

    check('8 至少发生了一次调度提交', submitted.length > 0, `${submitted.length} 次`);
    const first = submitted[0];
    check(
      '8 步内换模型后 maxInputTokens 被钳到该步模型窗口（128K），而不是实体的 1M',
      first !== undefined && first.maxInputTokens === 131_072,
      JSON.stringify(first ?? {}),
    );
    check(
      '8 contextWindowTokens 也按该步模型解析',
      first !== undefined && first.contextWindowTokens === 131_072,
      JSON.stringify(first ?? {}),
    );

    // 行为级断言（比"参数传对了"更强）：把受保护段撑到超过钳制后的窗口，
    // 必须**真的**抛 CONTEXT_BUDGET_FAILURE 且诊断里的预算等于钳制值。
    //
    // 为什么必须补这条：只断言 `submit` 实参的测试在「调度器改读别的字段」时
    // 仍会 PASS —— 那正是上一轮 P1「写进没人读的字段」能溜过去的原因。
    // 这里断言的是**调度器真的因为该预算拒绝**，字段换了就会失败。
    const bulkyPersona = {
      identity: `你是大受保护段伙伴。\n${'身份'.repeat(2000)}`,
      conduct: `先给结论。\n${'准则'.repeat(2000)}`,
      speechStyle: `说话简洁。你要看哪份文件呢？\n${'风格'.repeat(2000)}`,
      relationships: `对方是老朋友。\n${'关系'.repeat(1500)}`,
    };
    const bulkyEntity = await overrideKernel.createEntity({
      displayName: '受保护段超小窗口伙伴',
      persona: bulkyPersona,
      model: {
        modelId: 'stub-v0',
        params: { contextWindowTokens: 1_048_576, timeoutMs: 120_000 },
      },
    });
    const bulkyScope = overrideKernel.cordisHost.entities.get(bulkyEntity.id);
    if (bulkyScope !== undefined) {
      // 钩子把本步切到一个"极小窗口"的模型。用 `stub` 前缀之外的名字配合
      // 目录兜底不够精确，这里直接换到一个能命中显式尺寸后缀的 ID：
      // `xxx-8k` → 目录给出 8192，远小于受保护段，必被拒。
      bulkyScope.ctx.on('step/pre-llm', (s) => {
        s.modelId = 'any-model-8k';
        return s;
      });
    }
    let behaviorErr = null;
    try {
      await overrideKernel.actor(bulkyEntity.id).sendUserMessage('这一步应因预算被拒');
    } catch (err) {
      behaviorErr = err;
    }
    eq(
      '8 行为级：钳制后的预算真的让调度器抛 CONTEXT_BUDGET_FAILURE',
      behaviorErr?.code,
      'CONTEXT_BUDGET_FAILURE',
    );
    eq(
      '8 行为级：诊断里的预算等于该步模型的窗口（8192）',
      behaviorErr?.data?.budgetTokens,
      8_192,
    );

    // 反证：**另一个没有装钩子的实体**（同样显式 1M）预算应保持 1M。
    // 证明上面的钳制来自「本步模型被改」（而不是所有实体都被压成 128K）。
    //
    // 用独立实体而不是在同一个实体上撤钩子：`ctx.on()` 返回的注销函数当前
    // 没被保存，且钩子已绑在作用域的 Cordis fiber 上 —— 换实体是最干净的隔离。
    const plainEntity = await overrideKernel.createEntity({
      displayName: '未换模型对照',
      persona: PERSONA_OK,
      model: {
        modelId: 'stub-v0',
        params: { contextWindowTokens: 1_048_576, timeoutMs: 120_000 },
      },
    });
    const submittedNoHook = [];
    overrideKernel.scheduler.submit = (req) => {
      submittedNoHook.push({ maxInputTokens: req.maxInputTokens });
      return realSubmit(req);
    };
    await overrideKernel.actor(plainEntity.id).sendUserMessage('不换模型时应按 1M');
    const plain = submittedNoHook[0];
    check(
      '8 反证：未装钩子的实体 maxInputTokens 保持显式 1M',
      plain !== undefined && plain.maxInputTokens === 1_048_576,
      JSON.stringify(plain ?? {}),
    );

    // 8b P1 回归：spec.modelOverride 指向 8K 模型 + 实体显式 1M + 超 8K 近期历史 → Step 3 按 8K 裁剪，不误报 CONTEXT_BUDGET_FAILURE
    for (let i = 0; i < 4; i += 1) {
      await overrideKernel.actor(plainEntity.id).sendUserMessage(`历史垫片${i}：${'语'.repeat(2000)}`);
    }
    const plainScope = overrideKernel.cordisHost.entities.get(plainEntity.id);
    check('8b 实体作用域已挂载', plainScope !== undefined, plainEntity.id);
    if (plainScope !== undefined) {
      submittedNoHook.length = 0;
      const overrideDetail = await overrideKernel.loopRunner.executeTurnDetailed(
        plainScope,
        {
          ...DEFAULT_MAIN_LOOP_SPEC,
          loopId: 'override-step3-probe',
          commitMode: 'side-effect-only',
          modelOverride: { providerId: 'stub', modelId: 'any-model-8k' },
        },
        plainScope.ctx,
        {
          sourceKind: 'external',
          sourceActorId: 'tester',
          allowSilence: true,
          content: '验证 spec.modelOverride 在 Step 3 与 #stepBudget 使用同一 8K 裁剪上限',
        },
      );
      eq(
        '8b P1 回归：spec.modelOverride + 显式 1M 在超 8K 历史下正确裁剪并成功（不报 CONTEXT_BUDGET_FAILURE）',
        overrideDetail.outcome.errorCode ?? null,
        null,
      );
      eq('8b 回合状态为 responded', overrideDetail.outcome.status, 'responded');
      eq('8b 提交预算确实钳到 8192', submittedNoHook[0]?.maxInputTokens, 8_192);
    }

    await overrideKernel.stop().catch(() => undefined);
    overrideKernel = null;
  } finally {
    if (overrideKernel !== null) await overrideKernel.stop().catch(() => undefined);
    await cleanup(overrideDir);
  }
}

// ===========================================================================
// 9. P1 回归：ProviderService ModelView 能力透传 + projection 越界丢弃
// ===========================================================================
async function runProvKernel() {
  console.log('\n=== 9. ProviderService / Projection 能力字段回归 ===');
  const modelsServer = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        data: [
          {
            id: 'cap-model',
            name: 'Cap Model',
            context_length: 262_144,
            max_completion_tokens: 16_384,
          },
          { id: 'plain-model' },
        ],
      }),
    );
  });
  await new Promise((resolve) => modelsServer.listen(0, '127.0.0.1', resolve));
  const port = modelsServer.address().port;
  const provDir = CONCURRENT_DATA_DIRS['§9 provKernel'];
  let provKernel = null;
  try {
    provKernel = new Kernel({ dataDir: provDir, testMode: true, stubMode: 'respond' });
    await provKernel.start();
    const created = await provKernel.providers.create({
      displayName: 'CapabilityPassthrough',
      protocol: 'openai-compatible',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      secret: { value: 'sk-test-capability-key-012345', acknowledgePlaintext: true },
    });
    const fetched = await provKernel.providers.fetchModels(created.provider.id);
    eq('9a fetchModels ModelView 保留 contextWindowTokens', fetched.models[0]?.contextWindowTokens, 262_144);
    eq('9a fetchModels ModelView 保留 maxOutputTokens', fetched.models[0]?.maxOutputTokens, 16_384);
    check('9a 无能力模型不塞 undefined', !('contextWindowTokens' in (fetched.models[1] ?? {})), JSON.stringify(fetched.models[1]));

    const { provider: detail } = provKernel.providers.get(created.provider.id);
    eq(
      '9b ProviderService.get modelsCache 保留 contextWindowTokens',
      detail.modelsCache?.models?.[0]?.contextWindowTokens,
      262_144,
    );
    eq(
      '9b ProviderService.get modelsCache 保留 maxOutputTokens',
      detail.modelsCache?.models?.[0]?.maxOutputTokens,
      16_384,
    );

    const projFetch = projectModelsFetch({
      ...fetched,
      models: [
        ...fetched.models,
        {
          id: 'oob-low',
          contextWindowTokens: PROBED_CONTEXT_WINDOW_MIN - 1,
          maxOutputTokens: 0,
        },
        {
          id: 'oob-high',
          contextWindowTokens: MAX_CONTEXT_WINDOW_TOKENS + 1,
          maxOutputTokens: MAX_OUTPUT_TOKENS_LIMIT + 1,
        },
      ],
    });
    eq('9c projectModelsFetch 保留合法模型能力', projFetch.models[0]?.contextWindowTokens, 262_144);
    eq('9c projectModelsFetch 保留合法 maxOutputTokens', projFetch.models[0]?.maxOutputTokens, 16_384);
    check(
      '9c projectModelsFetch 越界下限被丢弃但不丢模型',
      projFetch.models[2]?.id === 'oob-low' &&
        !('contextWindowTokens' in projFetch.models[2]) &&
        !('maxOutputTokens' in projFetch.models[2]),
      JSON.stringify(projFetch.models[2]),
    );
    check(
      '9c projectModelsFetch 越界上限被丢弃但不丢模型',
      projFetch.models[3]?.id === 'oob-high' &&
        !('contextWindowTokens' in projFetch.models[3]) &&
        !('maxOutputTokens' in projFetch.models[3]),
      JSON.stringify(projFetch.models[3]),
    );

    const projDetail = projectProviderView({
      ...detail,
      modelsCache: {
        fetchedAtMs: detail.modelsCache.fetchedAtMs,
        models: [
          ...detail.modelsCache.models,
          { id: 'bad-cap', contextWindowTokens: MAX_CONTEXT_WINDOW_TOKENS + 9, maxOutputTokens: MAX_OUTPUT_TOKENS_LIMIT + 9 },
        ],
      },
    });
    eq('9d projectProviderView 保留合法能力', projDetail.modelsCache?.models?.[0]?.contextWindowTokens, 262_144);
    check(
      '9d projectProviderView 丢弃越界能力字段',
      projDetail.modelsCache?.models?.[2]?.id === 'bad-cap' &&
        !('contextWindowTokens' in projDetail.modelsCache.models[2]) &&
        !('maxOutputTokens' in projDetail.modelsCache.models[2]),
      JSON.stringify(projDetail.modelsCache?.models?.[2]),
    );
  } finally {
    await provKernel?.stop().catch(() => undefined);
    await new Promise((resolve) => modelsServer.close(resolve));
    await cleanup(provDir);
  }
}

// ===========================================================================
// 先把四个并发内核**发出去**，再跑 §6 —— 这样 §6b2 的 30 轮与四个内核同时推进
// ===========================================================================
//
// 顺序说明：四个块各自的 dataDir 已在上面 `mkdtemp` 好，互不共享；它们之间
// 也没有先后依赖。提前发起可让最长的 §8/§9 与 §6b2（约 8s）重叠。
//
// `p.catch(() => undefined)` 只是**预挂处理器**，避免 Node 在 §6 长时间运行期间
// 因「rejection 尚无 handler」触发 `unhandledRejection` 而整个进程崩掉；
// 真正的判定仍由下面的 `Promise.allSettled` 做。
const concurrentTasks = [runCapKernel(), runResolveKernel(), runOverrideKernel(), runProvKernel()];
for (const task of concurrentTasks) task.catch(() => undefined);

const CONCURRENT_LABELS = ['§7 capKernel', '§6b3b resolveKernel', '§8 overrideKernel', '§9 provKernel'];
const concurrentStartedAt = Date.now();
const concurrentDurations = new Map();
concurrentTasks.forEach((task, i) => {
  task.then(
    () => concurrentDurations.set(CONCURRENT_LABELS[i], Date.now() - concurrentStartedAt),
    () => concurrentDurations.set(CONCURRENT_LABELS[i], -1),
  );
});

// ===========================================================================
// 6. 端到端：自动模式大窗口 / 策略钳制 / 自动切换
// ===========================================================================
console.log('\n=== 6. 端到端预算边界 ===');

const section6StartedAt = Date.now();
{
  const dataDir = await makeDataDir('wisp-ctxwin-');
  let kernel = null;

  try {
    const limits = await writeLimits(dataDir, {
      global: { requestsPerMinute: 100, requestsPerHour: 100 },
      entityDefaults: { requestsPerMinute: 100, requestsPerHour: 100 },
    });
    kernel = await spawnKernel({ dataDir, limitsFile: limits, testMode: true, stubMode: 'respond' });

    // ---- 6a. 默认创建（省略 contextWindowTokens）→ 自动 + catalog 解析 ----
    const autoEntity = await kernel.must('entity.create', {
      displayName: '自动窗口伙伴',
      persona: PERSONA_OK,
      model: { params: { timeoutMs: 120_000 } },
    });
    const autoInspect = await kernel.must('entity.inspect', { entityId: autoEntity.id });
    eq(
      '省略 contextWindowTokens 创建 → 配置值为 null（自动）',
      autoInspect.model.params.contextWindowTokens,
      null,
    );
    eq(
      '自动模式有效窗口由目录解析（stub 基线 65536）',
      autoInspect.model.effectiveContextWindowTokens,
      65_536,
    );
    eq('自动模式窗口来源为 model-catalog', autoInspect.model.contextWindowSource, 'model-catalog');

    const autoSend = await kernel.must('user.send', {
      entityId: autoEntity.id,
      text: '自动窗口下正常回应',
    });
    eq('自动模式对话成功', autoSend.resultCode, 'ok');

    // ---- 6b. 显式 1M：超过旧 128K 的预算真实跑通 ----
    //
    // 旧实现里 131_072 是硬上限，这类配置根本存不进去。现在既存得进去，
    // 也要真的能在运行期按这个大预算组装提示词（不是只把数字写进 json）。
    const bigEntity = await kernel.must('entity.create', {
      displayName: '1M 窗口伙伴',
      persona: PERSONA_OK,
      model: { params: { contextWindowTokens: 1_048_576, timeoutMs: 120_000 } },
    });
    const bigInspect = await kernel.must('entity.inspect', { entityId: bigEntity.id });
    eq('显式 1M 可创建并持久化', bigInspect.model.params.contextWindowTokens, 1_048_576);
    eq(
      '显式窗口的来源标为 explicit（不降级解析）',
      bigInspect.model.contextWindowSource,
      'explicit',
    );

    const bigSend = await kernel.must('user.send', {
      entityId: bigEntity.id,
      text: '一兆窗口下正常回应',
    });
    eq('显式 1M 窗口对话成功', bigSend.resultCode, 'ok');

    // ---- 6b2. 超过旧 131_072 单位的真实大输入 ----
    //
    // 上面那条只证明了「数字存得进去」。本次改造的**收益本身**是
    // 「长人格 + 多工具 Schema + 多步累积时不再虚假 CONTEXT_BUDGET_FAILURE」，
    // 所以必须真拿一份**超过旧硬上限**的预算跑通一次，否则看不出预算是否真的放开。
    //
    // 构造方式：`user.send.text` 上限 4096 code points（`control/index.ts:448`），
    // 单条塞不满 131K。所以用**大 persona + 多轮大输入**累积：
    //   - 每份人格上限 16KiB（`PERSONA_MAX_BYTES`），四份 ~64KiB ≈ 16K 单位
    //   - 每轮输入 4000 CJK 字符 ≈ 4000 单位，跑 ~30 轮 ≈ 120K 单位
    //   - 再加系统约束 / 工具 Schema / 触发封套，稳定超过 131_072
    //
    // 这个规模同时覆盖了**受保护段**（64KiB 人格）与**可裁剪段**（近期对话）两条
    // 预算路径 —— 旧实现里正是这两者叠加时撞 64K/128K 上限。
    // 每份人格上限 16KiB（`PERSONA_MAX_BYTES`）。CJK 每字 3 字节，所以每份最多
    // 约 5000 字 = 5000 单位；四份合计 ~64KiB ≈ 20K 单位。留出余量按 4500 字写。
    const bigPersona = {
      identity: `你是大窗口测试伙伴。\n${'身份'.repeat(2000)}`,
      conduct: `先给结论。\n${'准则'.repeat(2000)}`,
      speechStyle: `说话简洁。你要看哪份文件呢？\n${'风格'.repeat(2000)}`,
      relationships: `对方是老朋友。\n${'关系'.repeat(1500)}`,
    };

    const hugeEntity = await kernel.must('entity.create', {
      displayName: '大上下文伙伴',
      persona: bigPersona,
      model: { params: { contextWindowTokens: 1_048_576, timeoutMs: 120_000 } },
    });
    const hugeInspect = await kernel.must('entity.inspect', { entityId: hugeEntity.id });
    eq(
      '6b2 大 persona 实体按显式 1M 生效',
      hugeInspect.model.effectiveContextWindowTokens,
      1_048_576,
    );

    // 每轮 ~4000 CJK 字符（≈4000 单位），跑 30 轮累积 ~120K。
    //
    // ⚠️ 红线：`user.send.text` 有 4096 码点硬上限（`src/control/index.ts:476`
    // 拦截 >4096 code points）。**不要**为了提速把 FILLER 加长到 18000 字之类，
    // 那会直接触发 INVALID_PARAMS，让这条本该验证「累积预算」的用例变成假红。
    // 提速只能靠与另外四个内核块并发（见文件顶部的 `concurrentTasks`）。
    const ROUNDS = 30;
    const FILLER = '测'.repeat(4000);
    let hugeRoundsOk = 0;
    let hugeFirstFailure = null;
    for (let round = 0; round < ROUNDS; round += 1) {
      const sent = await kernel.call('user.send', {
        entityId: hugeEntity.id,
        text: `${FILLER}#${round}`,
      });
      if (sent.error !== undefined) {
        hugeFirstFailure = `${sent.error.data.code} @ round ${round}: ${sent.error.message}`;
        break;
      }
      if (sent.result.resultCode === 'ok') {
        hugeRoundsOk += 1;
      } else {
        hugeFirstFailure = `${sent.result.resultCode} @ round ${round}`;
        break;
      }
    }
    eq(
      `6b2 ${ROUNDS} 轮 × 4000 单位的大上下文全部跑通`,
      hugeRoundsOk,
      ROUNDS,
    );
    check(
      '6b2 全程没有 CONTEXT_BUDGET_FAILURE',
      hugeFirstFailure === null,
      hugeFirstFailure ?? '',
    );

    // 硬核验：这轮累积的**实际**输入规模确实超过旧 131_072 上限。
    //
    // ⚠️ 这条断言只证明「多轮累积的总量很大」，**不能**证明单次请求破过 131K
    // —— 提示词只注入最近 `recentLimit=20` 条，第 10 轮起就饱和了（实测单次
    // 请求峰值约 60K）。真正的判别性证据在单测侧的 §6b3（用
    // `assembleLoopPrompt` 直接构造**单次请求**超过 131K 的组装）。
    const recentTurns = await kernel.must('memory.read-recent', {
      entityId: hugeEntity.id,
      limit: 100,
    });
    const accumulatedUnits = recentTurns.turns.reduce(
      (sum, turn) => sum + [...turn.content].length,
      0,
    );
    const personaUnits = Object.values(bigPersona).reduce(
      (sum, text) => sum + [...text].length,
      0,
    );
    check(
      '6b2 多轮累积上下文（对话 + 人格）超过旧 131072 单位（多轮稳定性，非单次请求规模）',
      accumulatedUnits + personaUnits > 131_072,
      `对话 ${accumulatedUnits} + 人格 ${personaUnits} = ${accumulatedUnits + personaUnits} 单位`,
    );

    // 反证：同一份大 persona 把窗口调到装不下时，`entity.update` 必须拒。
    //
    // 为什么走 update 而不是 create：`entity.create` **刻意不做**预算预检
    // （见 `entity/index.ts` 的既有注释与 `tests/entity-update.mjs` E8/E9 ——
    // 允许先建后调，存量配置也可能本来就装不下）。预检的唯一入口是 update。
    // 没有这条反证，上面「跑通了 30 轮」也可能只是预算根本没检查。
    const tooSmall = await kernel.call('entity.update', {
      entityId: hugeEntity.id,
      model: { params: { contextWindowTokens: 4096 } },
    });
    eq(
      '6b2 反证：同样的大 persona 把窗口调到 4K 被 CONTEXT_BUDGET_FAILURE 拦下（证明预算确实在算）',
      tooSmall.error?.data?.code,
      'CONTEXT_BUDGET_FAILURE',
    );
    // 拒绝后必须仍是原来的 1M（失败是原子的）
    const afterReject = await kernel.must('entity.inspect', { entityId: hugeEntity.id });
    eq(
      '6b2 反证：预算拒绝后窗口保持 1M（失败原子性）',
      afterReject.model.params.contextWindowTokens,
      1_048_576,
    );

    // ---- 6c. 2M 上限边界可写入，2M+1 被拒 ----
    const twoM = await kernel.must('entity.create', {
      displayName: '2M 窗口伙伴',
      persona: PERSONA_OK,
      model: { params: { contextWindowTokens: 2_097_152 } },
    });
    check('2M（上限）可创建', typeof twoM.id === 'string' && twoM.id.length > 0, '');

    const overCap = await kernel.call('entity.create', {
      displayName: '超额伙伴',
      persona: PERSONA_OK,
      model: { params: { contextWindowTokens: 2_097_153 } },
    });
    eq(
      '2M+1 被拒为 INVALID_PARAMS',
      overCap.error?.data?.code,
      'INVALID_PARAMS',
    );

    // ---- 6d. 自动模式下 maxOutputTokens 与解析窗口的交叉校验 ----
    //
    // 自动 + 输出 200K，而 `stub` 解析出来只有 64K：这是自相矛盾的配置，
    // 必须在保存前拒掉，而不是等到第一次调用被上游拒。
    const contradictory = await kernel.call('entity.create', {
      displayName: '自相矛盾伙伴',
      persona: PERSONA_OK,
      model: { params: { maxOutputTokens: 200_000 } },
    });
    eq(
      '自动模式 + 超大输出上限被拒（解析窗口更小）',
      contradictory.error?.data?.code,
      'INVALID_PARAMS',
    );
    check(
      '拒绝诊断带上解析出的有效窗口',
      contradictory.error?.data?.resolvedContextWindowTokens === 65_536,
      JSON.stringify(contradictory.error?.data ?? {}),
    );

    // ---- 6d2. **同一约束走 entity.update**：只改输出上限也必须被拦 ----
    //
    // 这是盲审抓到的真实缺陷（update 的触发条件只统计「预算输入」，
    // 漏了 `maxOutputTokens` 本身变化）：窗口留自动、只把输出上限改成 200000，
    // 那次提交 `budgetInputsChanged` 为 false，交叉校验被整段跳过，
    // 于是写进一份「每轮都必然被上游拒」的配置。create 拒、update 放行 ——
    // 两条路径判定必须一致，否则用户换个入口就绕过去了。
    const updateOutput = await kernel.call('entity.update', {
      entityId: autoEntity.id,
      model: { params: { maxOutputTokens: 200_000 } },
    });
    eq(
      '6d2 只改 maxOutputTokens（窗口仍自动）也被拒',
      updateOutput.error?.data?.code,
      'INVALID_PARAMS',
    );

    // 拒绝必须原子：输出上限保持原值（初始是 null）
    const afterOutputReject = await kernel.must('entity.inspect', { entityId: autoEntity.id });
    eq(
      '6d2 拒绝后 maxOutputTokens 保持 null（失败原子性）',
      afterOutputReject.model.params.maxOutputTokens,
      null,
    );
    eq(
      '6d2 拒绝后窗口仍为自动',
      afterOutputReject.model.params.contextWindowTokens,
      null,
    );

    // 对照：同样自动窗口下，输出上限**装得下**时必须放行（不能一刀切拒绝）
    const okOutput = await kernel.must('entity.update', {
      entityId: autoEntity.id,
      model: { params: { maxOutputTokens: 32_000 } },
    });
    eq('6d2 对照：自动窗口下 32K 输出上限（< 64K 窗口）可以保存', okOutput.changed, true);

    // ---- 6e. 从固定数字切回自动，以及自动模式换绑模型 ----
    const switchBack = await kernel.must('entity.update', {
      entityId: bigEntity.id,
      model: { params: { contextWindowTokens: null } },
    });
    eq('显式 1M → null 视为有效变更', switchBack.changed, true);
    const afterSwitch = await kernel.must('entity.inspect', { entityId: bigEntity.id });
    eq('切回自动后配置值为 null', afterSwitch.model.params.contextWindowTokens, null);
    eq(
      '切回自动后有效窗口重新按目录解析',
      afterSwitch.model.effectiveContextWindowTokens,
      65_536,
    );

    // 自动模式下换绑到"小窗口模型"不会拒绝（stub 都解析成 64K），
    // 但要保证换绑本身成功且解析跟着走。
    const rebind = await kernel.must('entity.update', {
      entityId: bigEntity.id,
      model: { modelId: 'deepseek-flash' },
    });
    eq('自动模式下换绑模型成功', rebind.changed, true);
    const afterRebind = await kernel.must('entity.inspect', { entityId: bigEntity.id });
    eq(
      '换绑后有效窗口跟着新模型解析（deepseek → 128K）',
      afterRebind.model.effectiveContextWindowTokens,
      131_072,
    );
    eq(
      '换绑后的来源仍是 model-catalog',
      afterRebind.model.contextWindowSource,
      'model-catalog',
    );

    // ---- 6f. model.resolve-context 只读 RPC ----
    const resolved = await kernel.must('model.resolve-context', {
      modelId: 'gemini-2.5-pro',
    });
    eq('resolve-context 返回 1M', resolved.tokens, 1_048_576);
    eq('resolve-context 来源正确', resolved.source, 'model-catalog');

    const resolvedNullProvider = await kernel.must('model.resolve-context', {
      providerId: null,
      modelId: 'gemini-2.5-pro',
    });
    eq('resolve-context 接受 providerId: null 并查离线目录', resolvedNullProvider.tokens, 1_048_576);
    eq('resolve-context providerId: null 来源为 model-catalog', resolvedNullProvider.source, 'model-catalog');

    const resolvedExplicit = await kernel.must('model.resolve-context', {
      modelId: 'anything-at-all',
      contextWindowTokens: 1_048_576,
    });
    eq('resolve-context 尊重显式值', resolvedExplicit.tokens, 1_048_576);
    eq('resolve-context 显式来源正确', resolvedExplicit.source, 'explicit');

    const resolvedBad = await kernel.call('model.resolve-context', {
      modelId: 'x',
      contextWindowTokens: 2_097_153,
    });
    eq('resolve-context 拒绝超上限值', resolvedBad.error?.data?.code, 'INVALID_PARAMS');

    // ---- 6g. 重启往返：null 与数字都不被改写 ----
    await kernel.gracefulStop();
    kernel = null;

    kernel = await spawnKernel({ dataDir, limitsFile: limits, testMode: true, stubMode: 'respond' });
    const afterRestartAuto = await kernel.must('entity.inspect', { entityId: autoEntity.id });
    eq(
      '重启后自动（null）往返一致',
      afterRestartAuto.model.params.contextWindowTokens,
      null,
    );
    const afterRestart2M = await kernel.must('entity.inspect', { entityId: twoM.id });
    eq(
      '重启后显式 2M 往返一致',
      afterRestart2M.model.params.contextWindowTokens,
      2_097_152,
    );

    // 磁盘上的 entity.json 必须真的写着 null（而不是被静默改成数字）
    const entityJson = JSON.parse(
      await readFile(join(dataDir, 'entities', autoEntity.id, 'entity.json'), 'utf8'),
    );
    check(
      'entity.json 里 contextWindowTokens 键存在且为 null',
      Object.prototype.hasOwnProperty.call(entityJson.model.params, 'contextWindowTokens') &&
        entityJson.model.params.contextWindowTokens === null,
      JSON.stringify(entityJson.model.params),
    );

    await kernel.gracefulStop();
    kernel = null;
  } finally {
    if (kernel !== null) await kernel.hardKill().catch(() => undefined);
    await cleanup(dataDir);
  }
}

// ===========================================================================
// 收束：等四个并发内核全部跑完
// ===========================================================================
const settled = await Promise.allSettled(concurrentTasks);
const firstRejection = settled.find((r) => r.status === 'rejected');
if (firstRejection !== undefined) {
  // 保持原有语义：任一并发块抛错即整套失败（断言记录已进 records，汇总里可见）。
  throw firstRejection.reason;
}
console.log('\n=== 四个并发内核块全部结束 ===');
console.log(
  `  并发块耗时：${CONCURRENT_LABELS.map((l) => `${l}=${String(concurrentDurations.get(l))}ms`).join(' / ')}`,
);
console.log(
  `  §6 主体耗时：${Date.now() - section6StartedAt}ms；四个并发块与 §6 并行推进（总墙钟取两者较大者）`,
);

process.exitCode = exitCodeForFailures();
summary('模型感知的动态上下文窗口');

// ---------------------------------------------------------------------------
// 退出
// ---------------------------------------------------------------------------
//
// 这里曾经需要显式 `process.exit()` 来绕开 `tests/lib/harness.mjs` 里
// `gracefulStop()` / `hardKill()` 未清除的兜底 `setTimeout(resolve, 15_000)`
// （那个句柄会让进程在断言跑完后多挂 15s：工作 1.8s，墙钟 16.9s）。
// 该泄漏已在 harness 内根治（退出时 `clearTimeout`），本套件不再需要绕。
process.exit(exitCodeForFailures());
