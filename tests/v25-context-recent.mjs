/**
 * 上下文组装：recent 段的裁剪方向。
 *
 * ## 为什么单独一套
 *
 * `readRecent` 返回的是「最新在前」（SQL 按 created_at_ms DESC）。
 * 早期实现的裁剪循环从数组尾部（= 最旧）开始装，装不下就 `break`。
 * 这在短对话里看不出来，但长对话里只要最新一轮稍长，就会：
 *
 *   - 先装满较早的短轮次，预算耗尽
 *   - 轮到最新一轮时 `cost > remaining`，触发 break
 *   - 结果：**最新的一轮被丢掉，留下的是更早的**
 *
 * 表现是「刚才说的全忘了」，比丢旧信息严重得多。
 *
 * ## 验什么
 *
 * 1. 最新一轮必须保住（哪怕它不是最长的）
 * 2. 单条装不下时只跳过该条，继续装更早的
 * 3. 拼出的消息仍是时间正序（先问后答）
 *
 * ## 约定
 *
 * 输入数组一律「最新在前」，与 `MemoryHandle.readRecent` 的返回一致。
 * 输出消息一律「时间正序」，因为模型读的是对话本身。
 */
import { check, summary, exitCodeForFailures } from './lib/harness.mjs'

const { assemblePrompt } = await import('../dist/scheduler/prompt.js')

// 人格用最小合法内容；本套件只关心 recent 段
const PERSONA = {
  files: {
    'IDENTITY.md': '我是 A。\n',
    'SPEECH_STYLE.md': '说话简短。\n',
    'CONDUCT.md': '守规矩。\n',
    'RELATIONSHIPS.md': '与老师。\n',
  },
  fingerprint: `sha256:${'0'.repeat(64)}`,
}

const ORDER = [
  'system',
  'identity',
  'speechStyle',
  'conduct',
  'relationships',
  'environment',
  'memory',
  'recent',
]

/** 只看 recent 段：非 system 角色的消息，去掉触发封套那条。 */
function recentContents(assembly) {
  return assembly.messages
    .filter((m) => m.role !== 'system')
    .map((m) => m.content)
    .filter((c) => !c.startsWith('[event:'))
}

function run(turns, budget) {
  return assemblePrompt({
    persona: PERSONA,
    assemblyOrder: ORDER,
    contextWindowTokens: budget,
    maxInputTokens: budget,
    trigger: { eventId: 'e-trigger', label: 'user', content: '现在' },
    environment: '',
    facts: [],
    recentTurns: turns,
  })
}

console.log('\n[上下文组装 · recent 裁剪]\n')

try {
  // ---- 场景 1：中间一条超长，最新的短轮必须保住 ----
  const a1 = run(
    [
      { turnId: 't0-newest', role: 'user', content: '最新短问' },
      { turnId: 't1-long', role: 'assistant', content: '长'.repeat(1800) },
      { turnId: 't2-older', role: 'user', content: '较早短问' },
      { turnId: 't3-oldest', role: 'assistant', content: '更早短答' },
    ],
    2000,
  )
  const kept1 = recentContents(a1)
  const recentSeg1 = a1.segments.find((s) => s.name === 'recent')

  check(
    '中间超长时，最新一轮仍在（不被 break 连带丢掉）',
    kept1.some((c) => c === '最新短问'),
    `保留内容：${JSON.stringify(kept1)}`,
  )
  check(
    '中间超长时，超长那条被跳过',
    !kept1.some((c) => [...c].length === 1800),
    `保留内容：${JSON.stringify(kept1.map((c) => [...c].length))}`,
  )
  check(
    '中间超长时，较早的短轮次仍能装进来',
    kept1.length >= 2,
    `实际保留 ${kept1.length} 条`,
  )
  check(
    'recent 段有产出（不是整段为空）',
    recentSeg1 !== undefined && recentSeg1.afterUnits > 0,
    `afterUnits=${recentSeg1?.afterUnits}`,
  )

  // ---- 场景 2：消息按时间正序 ----
  //
  // 输入最新在前（第二问 → 第一答 → 第一问），
  // 输出必须反过来，否则模型读到的是倒放的对话。
  const a2 = run(
    [
      { turnId: 'n', role: 'user', content: '第二问' },
      { turnId: 'm', role: 'assistant', content: '第一答' },
      { turnId: 'o', role: 'user', content: '第一问' },
    ],
    2000,
  )
  const kept2 = recentContents(a2)
  check(
    'recent 按时间正序（最早的在最前）',
    JSON.stringify(kept2) === JSON.stringify(['第一问', '第一答', '第二问']),
    `实际顺序：${JSON.stringify(kept2)}`,
  )

  // ---- 场景 3：最新一轮本身超长 ----
  //
  // 这一条装不下是合理的（预算真的不够），但不能因此把更早的也丢掉。
  const a3 = run(
    [
      { turnId: 'huge', role: 'user', content: '巨'.repeat(3000) },
      { turnId: 'small1', role: 'assistant', content: '短一' },
      { turnId: 'small2', role: 'user', content: '短二' },
    ],
    2000,
  )
  const kept3 = recentContents(a3)
  check(
    '最新一轮超长时被跳过',
    !kept3.some((c) => [...c].length === 3000),
    `保留长度：${JSON.stringify(kept3.map((c) => [...c].length))}`,
  )
  check(
    '最新一轮超长时，更早的短轮次仍能装进来',
    kept3.length >= 2,
    `实际保留 ${kept3.length} 条：${JSON.stringify(kept3)}`,
  )

  // ---- 场景 4：预算充裕时全部保留且顺序正确 ----
  //
  // 输入最新在前，所以「问二」是最后的；输出正序后它排最后。
  const a4 = run(
    [
      { turnId: 'c', role: 'user', content: '问二' },
      { turnId: 'b', role: 'assistant', content: '答一' },
      { turnId: 'a', role: 'user', content: '问一' },
    ],
    8192,
  )
  const kept4 = recentContents(a4)
  check('预算充裕时三轮全在', kept4.length === 3, `实际 ${kept4.length} 条：${JSON.stringify(kept4)}`)
  check(
    '预算充裕时顺序正确',
    JSON.stringify(kept4) === JSON.stringify(['问一', '答一', '问二']),
    `实际：${JSON.stringify(kept4)}`,
  )
} catch (err) {
  check('套件执行未抛异常', false, String(err?.stack ?? err))
}

process.exit(exitCodeForFailures(summary()))
