/**
 * Phase 2-B-1 契约测试（E12）：记忆 v2 检视与撤回 / 世界功能笔记。
 *
 * 这一单**动了内核**（与 2-A 的「零内核改动」不同），所以要盯两侧：
 *
 *   A. **内核侧**：`retract` 现在支持三张表、三条 `list*` 只回有效行、
 *      `limit` 边界（0/负数/超上限）、FTS 清理按表区分。
 *   B. **契约侧**：投影层逐字段重建、只放行已知信任来源、时间戳缺失不编造、
 *      内部字段（sourceEventId / dbPath / workerPath）不出境。
 *   C. **渲染层**：记忆页签的三分区渲染、关键词本地筛选、遗忘二次确认、
 *      世界笔记只读渲染（无写入入口）。
 *
 * 为什么这些必须测：
 *   - `retract` 是**不可逆**操作，早先只覆盖 `facts`；扩到三张表后，
 *     参数拼错就会静默撤不回（返回 `retracted:false` 而不是报错）。
 *   - `list*` 若误含已撤回的行，用户点了「遗忘」却还在列表里看到，
 *     会以为功能坏了并反复点。
 *   - 记忆正文是**自由文本**，可能包含用户说过的长串；要验它不会击穿 U1。
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';

import {
  projectMemoryEpisodes,
  projectMemoryFacts,
  projectMemoryProfile,
  projectWorldNotes,
} from '../dist/desktop/projection.js';
import { MemoryProvisioner, MemoryStore } from '../dist/memory/index.js';
import { repoRoot, waitForCondition } from './lib/harness.mjs';

const dtoSrc = await readFile(join(repoRoot, 'src/desktop/dto.ts'), 'utf8');
const mainSrc = await readFile(join(repoRoot, 'src/desktop/main.ts'), 'utf8');
const preloadSrc = await readFile(join(repoRoot, 'src/desktop/preload.cjs'), 'utf8');
const htmlSrc = await readFile(join(repoRoot, 'src/desktop/renderer/index.html'), 'utf8');
const workerSrc = await readFile(join(repoRoot, 'src/memory/worker.ts'), 'utf8');
const memorySrc = await readFile(join(repoRoot, 'src/memory/index.ts'), 'utf8');
const playControlSrc = await readFile(join(repoRoot, 'src/play/control.ts'), 'utf8');

async function readDistRenderer(name) {
  const fullPath = join(repoRoot, 'dist/desktop/renderer', name);
  try {
    return await readFile(fullPath, 'utf8');
  } catch (err) {
    throw new Error(`缺少构建产物 ${fullPath}，请先运行 npm run build（${String(err)}）`);
  }
}

let checks = 0;
let failures = 0;

/**
 * 已启动的沙箱登记表。
 *
 * 陪伴空间视图有 4s 条件式轮询；测试里 `showView('companions')` 之后，
 * 如果不停表，进程会带着定时器活着 —— `node` 不会自然退出，
 * 整套件在 CI 里表现为「跑完但挂住」，只能被上层超时杀掉。
 *
 * 每个 `check()` 结束时统一清理，保证「一条用例失败不影响后面，
 * 也不留下活动的定时器」。
 *
 * 声明必须在 `check()` 之前 —— 否则 `check` 首次被调用时
 * 会踩到 TDZ（`Cannot access before initialization`）。
 */
const LIVE_SANDBOXES = [];

function cleanupAllSandboxes() {
  for (const sandbox of LIVE_SANDBOXES.splice(0)) {
    try {
      // 先切走视图（会停表），再触发一次 store 变更让 syncPlayPoll 评估
      sandbox.__wisp.showView('providers');
    } catch {
      /* 视图切换失败不影响清理 */
    }
  }
}

async function check(name, fn) {
  checks += 1;
  try {
    await fn();
    console.log('  PASS ' + name);
  } catch (err) {
    failures += 1;
    console.log('  FAIL ' + name + ': ' + (err instanceof Error ? err.message : String(err)));
  } finally {
    cleanupAllSandboxes();
  }
}

console.log('=== E12 · Phase 2-B-1 契约（记忆 v2 / 世界笔记） ===');

// ---------------------------------------------------------------------------
// A. 内核侧
// ---------------------------------------------------------------------------

await check('内核 retract 支持 facts / episodes / profile_kv 三张表', async () => {
  // 早先只有 `retractFact` —— `episodes.status` 与 `profile_kv.status`
  // 两列虽然存在，却没有任何代码路径能写它们。
  for (const stmt of ['retractFact', 'retractEpisode', 'retractProfile']) {
    assert.ok(
      workerSrc.includes(`retract${stmt.slice('retract'.length)}: db.prepare(`) ||
        workerSrc.includes(`${stmt}: db.prepare(`),
      `缺 statement：${stmt}`,
    );
  }
  // 三条语句都必须带 `status = 'valid'` 守卫，否则会把已撤回的再撤一次
  const retractBlocks = workerSrc.match(/retract(?:Fact|Episode|Profile): db\.prepare\([\s\S]*?\),/g) || [];
  assert.ok(retractBlocks.length >= 3, `应有 3 条 retract 语句，实际 ${retractBlocks.length}`);
  for (const block of retractBlocks) {
    assert.ok(
      block.includes("status = 'valid'"),
      `retract 语句必须带 valid 守卫（幂等）：${block.slice(0, 80)}`,
    );
  }
});

await check('内核 retract 的 kind 分发正确映射到对应参数名', async () => {
  // `what` → 参数名：fact→factId / episode→episodeId / profile→profileKey
  // 拼错就会「校验通过但撤不回」，返回 retracted:false 而不是报错。
  const retractSection = workerSrc.slice(
    workerSrc.indexOf("case 'retract': {"),
    workerSrc.indexOf("case 'listFacts': {"),
  );
  assert.ok(retractSection.length > 100, '应能定位 retract case');
  assert.ok(retractSection.includes("a['factId']"), 'fact 分支应读 factId');
  assert.ok(retractSection.includes("a['episodeId']"), 'episode 分支应读 episodeId');
  assert.ok(retractSection.includes("a['profileKey']"), 'profile 分支应读 profileKey');
  assert.ok(
    retractSection.includes('conn.retractFact') &&
      retractSection.includes('conn.retractEpisode') &&
      retractSection.includes('conn.retractProfile'),
    '三个分支必须各自调用对应的 statement',
  );
});

await check('内核三条 list 只回有效行（撤回后不再出现）', async () => {
  for (const [name, table] of [
    ['listFacts', 'facts'],
    ['listEpisodes', 'episodes'],
    ['listProfile', 'profile_kv'],
  ]) {
    const idx = workerSrc.indexOf(`${name}: db.prepare(`);
    assert.ok(idx >= 0, `缺 statement：${name}`);
    const block = workerSrc.slice(idx, idx + 700);
    assert.ok(
      block.includes("status = 'valid'"),
      `${name} 必须只回 status='valid'（否则遗忘后仍显示，用户会以为功能坏了）`,
    );
    assert.ok(block.includes(`FROM ${table}`), `${name} 应查 ${table}`);
  }
});

await check('FTS 清理按表区分：三张表都要清索引（episodes 也在 memory_fts 里）', async () => {
  // ⚠️ 这条断言最初写反了：它断言 `ftsKind = null` 并附「episodes 从未进过索引」，
  // 而那与 `appendEpisode` 里的 `insertFts('episode', ...)` 直接矛盾。
  // 测试跟着错误注释走，成了缺陷的帮凶。
  //
  // 事实：`memory_fts` 索引 fact / episode / profile 三类
  // （见 `appendEvent`/`appendFact`/`appendEpisode` 里的 insertFts 调用）。
  const retractSection = workerSrc.slice(
    workerSrc.indexOf("case 'retract': {"),
    workerSrc.indexOf("case 'listFacts': {"),
  );
  assert.ok(retractSection.includes("ftsKind = 'fact'"), "fact 分支应设 ftsKind='fact'");
  assert.ok(retractSection.includes("ftsKind = 'profile'"), "profile 分支应设 ftsKind='profile'");
  assert.ok(
    retractSection.includes("ftsKind = 'episode'"),
    "episode 分支应设 ftsKind='episode'（episodes 确实进过 memory_fts）",
  );
  // 只看**代码行**里的赋值（去掉注释、去掉类型声明 `let ftsKind: string | null`）
  const codeLines = retractSection
    .split('\n')
    .filter((line) => {
      const t = line.trim();
      return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
    })
    .filter((line) => !/let\s+ftsKind\s*:/.test(line))
    .join('\n');

  const assignments = codeLines.match(/ftsKind\s*=\s*'[a-z]+'/g) ?? [];
  assert.strictEqual(
    assignments.length,
    3,
    `应有三个分支各给 ftsKind 赋实际表名，实际 ${JSON.stringify(assignments)}`,
  );
  for (const expected of ["ftsKind = 'fact'", "ftsKind = 'episode'", "ftsKind = 'profile'"]) {
    assert.ok(codeLines.includes(expected), `缺赋值：${expected}`);
  }

  // 反向证据：episodes 写入时确实进了索引（按下一个 case 定位边界，避免切片太短）
  const appendIdx = workerSrc.indexOf("case 'appendEpisode': {");
  assert.ok(appendIdx >= 0, '应能定位 appendEpisode');
  const nextCase = workerSrc.indexOf("case '", appendIdx + 10);
  const appendBlock = workerSrc.slice(appendIdx, nextCase > appendIdx ? nextCase : appendIdx + 4000);
  assert.ok(
    appendBlock.includes("insertFts?.run('episode'"),
    'reverse check：appendEpisode 里应有 insertFts(episode) —— 若这条不成立，上面要求清 episode 索引才是错的',
  );
});

await check('内核 limit 拒绝 0 与负数（LIMIT 0 会静默返回空）', async () => {
  assert.ok(
    workerSrc.includes('raw < 1'),
    'clampLimit 必须拒绝 < 1（LIMIT 0 会静默返回空列表，看起来像「没有记忆」）',
  );
  assert.ok(workerSrc.includes('LIST_MAX_LIMIT'), '应有硬上限常量');
});

await check('memory 对外接口：retractItem 支持三 kind、三条 list 均存在', async () => {
  for (const m of ['retractItem', 'listProfile', 'listEpisodes', 'listFacts']) {
    assert.ok(memorySrc.includes(`async ${m}(`), `MemoryHandle 缺方法：${m}`);
  }
  // 旧签名必须保留（有调用方）
  assert.ok(
    memorySrc.includes('async retract(factId: string)'),
    '旧 retract(factId) 签名必须保留（有既有调用方）',
  );
});

await check('控制面注册了 4 个 memory.* 方法，且都在 switch 里', async () => {
  const controlSrc = await readFile(join(repoRoot, 'src/control/index.ts'), 'utf8');
  for (const m of ['memory.profile.list', 'memory.episodes.list', 'memory.facts.list', 'memory.retract']) {
    assert.ok(controlSrc.includes(`case '${m}': {`), `控制面缺方法：${m}`);
  }
});

await check('play.notes.list 是只读：没有任何写入 RPC', async () => {
  // 笔记只能由内核在身体回合内提炼 —— 人工写入会绕过
  // 「只在同一身体回合可见」的隔离设计。
  assert.ok(
    playControlSrc.includes("handlers.set('play.notes.list'"),
    '应有 play.notes.list handler',
  );
  for (const banned of ['play.notes.set', 'play.notes.write', 'play.notes.upsert', 'play.notes.remove']) {
    assert.ok(
      !playControlSrc.includes(`'${banned}'`),
      `不得提供写入通道：${banned}`,
    );
  }
});

// ---------------------------------------------------------------------------
// B. 契约与投影
// ---------------------------------------------------------------------------

await check('通道：memoryOverview / memoryRetract / memoryFilter / playNotesList 四条齐全', async () => {
  const whitelistIdx = dtoSrc.indexOf('export const IPC_CHANNELS');
  const whitelist = dtoSrc.slice(whitelistIdx, whitelistIdx + 5000);
  for (const [channel, key] of [
    ['wisp:memory:overview', 'memoryOverview'],
    ['wisp:memory:retract', 'memoryRetract'],
    ['wisp:memory:filter', 'memoryFilter'],
    ['wisp:play:notes-list', 'playNotesList'],
  ]) {
    assert.ok(dtoSrc.includes(`'${channel}'`), `缺通道定义：${channel}`);
    assert.ok(whitelist.includes(`IPC.${key}`), `白名单缺：IPC.${key}`);
    assert.ok(mainSrc.includes(`handle(IPC.${key}`), `主进程缺处理器：IPC.${key}`);
  }
});

await check('wisp:memory:* 也没有通用转发通道（A 席指出的覆盖缺口）', async () => {
  // E7 的「无通用转发通道」启发式只扫 `wisp:play:*`。
  // 新增的 `wisp:memory:*` 同样是一条 RPC 形通道（入参直达内核），
  // 必须**也**接受同样的反向断言，否则将来它退化成 `wisp:memory:call`
  // 这种形态不会被任何测试抓到。
  const banned = /^wisp:memory:(rpc|exec|invoke|call|request|send|dispatch|proxy)$/;
  const declared = dtoSrc.match(/'wisp:memory:[a-z-]+'/g) ?? [];
  assert.ok(declared.length >= 3, `应至少声明 3 条 wisp:memory:*，实际 ${declared.length}`);
  for (const ch of declared) {
    const name = ch.replace(/'/g, '');
    assert.ok(!banned.test(name), `不得出现通用转发通道：${name}`);
  }
  // 正向：每条都必须是具体动作（overview / retract / filter）
  const names = declared.map((c) => c.replace(/'/g, ''));
  for (const expected of ['wisp:memory:overview', 'wisp:memory:retract', 'wisp:memory:filter']) {
    assert.ok(names.includes(expected), `缺具体动作通道：${expected}`);
  }
});

await check('retract 的 kind 是**可选**键（旧调用 retract({factId}) 必须仍能用）', async () => {
  // 实测踩过的回归：把四个键都写成 required，旧调用方
  // `retract({ factId })` 会抛「操作参数缺少键：kind」，
  // memory worker 里炸掉 —— V4 套件直接崩。
  //
  // `enforceKeys(required, optional)` 的第二个参数才是可选键。
  const retractIdx = workerSrc.indexOf("case 'retract': {");
  assert.ok(retractIdx >= 0);
  const block = workerSrc.slice(retractIdx, retractIdx + 1200);
  assert.ok(
    /enforceKeys\(a, \[\], \[[^\]]*'kind'/.test(block),
    "kind 必须放在 enforceKeys 的**可选**参数里（否则旧的 retract({factId}) 会抛缺键）",
  );
  assert.ok(
    !/enforceKeys\(a, \[[^\]]*'kind'[^\]]*\],/.test(block),
    'kind 不得放进 required',
  );
});

await check('三条 list 的 limit 也是可选键（不传 limit 应正常工作）', async () => {
  for (const name of ['listFacts', 'listEpisodes', 'listProfile']) {
    const idx = workerSrc.indexOf(`case '${name}': {`);
    assert.ok(idx >= 0, `应能定位 ${name}`);
    const block = workerSrc.slice(idx, idx + 400);
    assert.ok(
      /enforceKeys\(a, \[\], \['limit'\]\)/.test(block),
      `${name} 的 limit 必须是可选键，实际 ${block.slice(0, 200)}`,
    );
  }
});

await check('play.notes.list 挑「最近世界」用的是真实字段（lastJoinedAt 等，不是 updatedAtMs）', async () => {
  // ⚠️ 实测踩过的缺陷：`PlayWorldRecord` **没有** `updatedAtMs`。
  // 它的时间字段是三个 ISO 字符串：firstSeenAt / lastJoinedAt / lastJoinAttemptAt。
  // 早先读不存在的 `updatedAtMs` 恒得 0，排序退化成「文件顺序的第一个世界」——
  // 看着能跑，但挑错了世界。
  const idx = playControlSrc.indexOf("handlers.set('play.notes.list'");
  assert.ok(idx >= 0, '应能定位 play.notes.list');
  const block = playControlSrc.slice(idx, idx + 3000);

  // 只看**代码行**，不扫注释（注释里会解释「为什么不用 updatedAtMs」）
  const codeOnly = block
    .split('\n')
    .filter((line) => {
      const t = line.trim();
      return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
    })
    .join('\n');
  assert.ok(
    !codeOnly.includes('updatedAtMs'),
    'play.notes.list 的**代码**不得读 updatedAtMs（PlayWorldRecord 没有这个字段）',
  );
  for (const field of ['lastJoinedAt', 'lastJoinAttemptAt', 'firstSeenAt']) {
    assert.ok(codeOnly.includes(field), `应按 ${field} 排序挑最近世界`);
  }
});

await check('WorldNoteView 与 v2 WorldNoteEntry 对齐（pinned? / tags? 可选，不伪造空数组）', async () => {
  const idx = dtoSrc.indexOf('export interface WorldNoteView');
  assert.ok(idx >= 0, '应能定位 WorldNoteView');
  const block = dtoSrc.slice(idx, idx + 500);
  assert.ok(/\bpinned\?\s*:\s*boolean/.test(block), 'WorldNoteView 应声明可选 pinned?: boolean');
  assert.ok(/\btags\?\s*:\s*readonly string\[\]/.test(block), 'WorldNoteView 应声明可选 tags?: readonly string[]');

  const worldNotesSrc = await readFile(join(repoRoot, 'src/play/world-notes.ts'), 'utf8');
  const entryIdx = worldNotesSrc.indexOf('export interface WorldNoteEntry');
  const entryBlock = worldNotesSrc.slice(entryIdx, entryIdx + 400);
  assert.ok(/\bpinned\?\s*:\s*boolean/.test(entryBlock), 'WorldNoteEntry 应声明可选 pinned?: boolean');
  assert.ok(/\btags\?\s*:\s*readonly string\[\]/.test(entryBlock), 'WorldNoteEntry 应声明可选 tags?: readonly string[]');
});

// ---------------------------------------------------------------------------
// A2. 真执行 SQL（不是源码文本断言）
//
// B 席指出：上面那些 `workerSrc.includes(...)` 断言只能验「代码里有没有写这
// 个字串」，验不出「SQL 列名对不对、rowid 可用不可用、status 守卫是否生效」。
// 这里建一个真 SQLite 库，把**同一份 DDL 与同一份 SQL 字面量**跑一遍，
// 用真实行为验收。
//
// 为什么把 SQL 复制过来而不是 import：`worker.ts` 的语句是 worker 内部
// 私有构造的，不导出。这里的做法是「从源码里抽出 SQL 文本再执行」——
// 两边不一致时测试会红，这正是我们要的。
// ---------------------------------------------------------------------------

await check('真执行：三条 list 的 SQL 在真实表上可用（列名 / rowid / status 守卫）', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');

  // 从源码抽出真实 DDL 与真实 SQL —— 不手抄，避免与实现漂移
  const extract = (pattern, what) => {
    const m = pattern.exec(workerSrc);
    if (m === null) throw new Error(`源码里找不到 ${what}`);
    return m[1];
  };

  const episodesDdl = extract(
    /(CREATE TABLE IF NOT EXISTS episodes \([\s\S]*?\));/,
    'episodes DDL',
  );
  const profileDdl = extract(
    /(CREATE TABLE IF NOT EXISTS profile_kv \([\s\S]*?\));/,
    'profile_kv DDL',
  );
  // `facts` 在 v1 legacy DDL 里（没有 IF NOT EXISTS，且 status 多一个 corrected）
  const factsDdl = extract(/(CREATE TABLE facts \(\s*[\s\S]*?\));/, 'facts DDL');
  // events 只作为 facts/profile_kv 的外键目标存在，最小建表即可
  const eventsDdl =
    'CREATE TABLE events (event_id TEXT PRIMARY KEY, created_at_ms INTEGER NOT NULL)';

  db.exec(eventsDdl);
  db.exec(factsDdl);
  db.exec(episodesDdl);
  db.exec(profileDdl);

  // 取三条 list 的真实 SQL 文本
  const listSql = (name, table) => {
    const m = new RegExp(
      `${name}: db\\.prepare\\(\\s*\`([\\s\\S]*?FROM ${table}[\\s\\S]*?)\`,\\s*\\)`,
    ).exec(workerSrc);
    if (m === null) throw new Error(`找不到 ${name} 的 SQL`);
    return m[1];
  };

  // 插数据：一有效 + 一已撤回，验证守卫真的过滤
  db.prepare("INSERT INTO events (event_id, created_at_ms) VALUES ('e1', 1000)").run();
  db.prepare(
    "INSERT INTO facts (fact_id, content, source_event_id, source_actor_id, created_at_ms, status, trust_kind, game_id) VALUES ('f1','有效事实','e1','a',1000,'valid','user_statement',NULL)",
  ).run();
  db.prepare(
    "INSERT INTO facts (fact_id, content, source_event_id, source_actor_id, created_at_ms, status, trust_kind, game_id) VALUES ('f2','已撤回事实','e1','a',2000,'retracted','user_statement',NULL)",
  ).run();
  db.prepare(
    "INSERT INTO episodes (episode_id, summary, session_id, source_event_ids_json, created_at_ms, status) VALUES ('ep1','有效经历','s1','[]',1000,'valid')",
  ).run();
  db.prepare(
    "INSERT INTO episodes (episode_id, summary, session_id, source_event_ids_json, created_at_ms, status) VALUES ('ep2','已撤回经历','s1','[]',2000,'retracted')",
  ).run();
  db.prepare(
    "INSERT INTO profile_kv (profile_key, category, value_text, source_event_id, trust_kind, updated_at_ms, status) VALUES ('k1','preference','有效画像','e1','user_statement',1000,'valid')",
  ).run();
  db.prepare(
    "INSERT INTO profile_kv (profile_key, category, value_text, source_event_id, trust_kind, updated_at_ms, status) VALUES ('k2','preference','已撤回画像','e1','user_statement',2000,'retracted')",
  ).run();

  // 三条 list 真执行
  const facts = db.prepare(listSql('listFacts', 'facts')).all(200);
  const episodes = db.prepare(listSql('listEpisodes', 'episodes')).all(200);
  const profile = db.prepare(listSql('listProfile', 'profile_kv')).all(200);

  assert.deepStrictEqual(
    facts.map((r) => r.fact_id),
    ['f1'],
    `listFacts 应只回有效行，实际 ${JSON.stringify(facts.map((r) => r.fact_id))}`,
  );
  assert.deepStrictEqual(
    episodes.map((r) => r.episode_id),
    ['ep1'],
    'listEpisodes 应只回有效行',
  );
  assert.deepStrictEqual(
    profile.map((r) => r.profile_key),
    ['k1'],
    'listProfile 应只回有效行',
  );

  // 三条 retract 真执行 + 幂等
  const retractSql = (name, table) => {
    const m = new RegExp(
      `retract${name}: db\\.prepare\\(\\s*"([^"]*UPDATE ${table}[^"]*)"`,
    ).exec(workerSrc);
    if (m === null) throw new Error(`找不到 retract${name} 的 SQL`);
    return m[1];
  };
  const rFact = db.prepare(retractSql('Fact', 'facts'));
  const rEp = db.prepare(retractSql('Episode', 'episodes'));
  const rProf = db.prepare(retractSql('Profile', 'profile_kv'));

  assert.strictEqual(Number(rFact.run('f1').changes), 1, '撤回有效事实应改 1 行');
  assert.strictEqual(Number(rFact.run('f1').changes), 0, '重复撤回应改 0 行（幂等守卫）');
  assert.strictEqual(Number(rEp.run('ep1').changes), 1, '撤回有效经历应改 1 行');
  assert.strictEqual(Number(rProf.run('k1').changes), 1, '撤回有效画像应改 1 行');

  // 撤回后三条 list 都应为空
  assert.deepStrictEqual(db.prepare(listSql('listFacts', 'facts')).all(200), []);
  assert.deepStrictEqual(db.prepare(listSql('listEpisodes', 'episodes')).all(200), []);
  assert.deepStrictEqual(db.prepare(listSql('listProfile', 'profile_kv')).all(200), []);

  db.close();
});

await check('真执行：已撤回的画像不会被 upsertProfile 复活（否则遗忘退化成「下次再说」）', async () => {
  // A 席盲审发现：`upsertProfile` 的 ON CONFLICT 原本无条件写 status='valid'。
  // 用户点「忘掉」之后，下一轮提炼只要再出现同一个 profile_key，
  // 这条就原地变回有效 —— 遗忘功能形同虚设。
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');

  const extract = (pattern, what) => {
    const m = pattern.exec(workerSrc);
    if (m === null) throw new Error(`源码里找不到 ${what}`);
    return m[1];
  };
  db.exec('CREATE TABLE events (event_id TEXT PRIMARY KEY, created_at_ms INTEGER NOT NULL)');
  db.exec(extract(/(CREATE TABLE facts \(\s*[\s\S]*?\));/, 'facts DDL'));
  db.exec(extract(/(CREATE TABLE IF NOT EXISTS profile_kv \([\s\S]*?\));/, 'profile_kv DDL'));
  db.prepare("INSERT INTO events (event_id, created_at_ms) VALUES ('e1', 1000)").run();

  // 取真实的 upsertProfile SQL
  const upsertSql = extract(/upsertProfile: db\.prepare\(\s*`([\s\S]*?)`,\s*\)/, 'upsertProfile SQL');
  const upsert = db.prepare(upsertSql);
  const put = (value) => upsert.run('k1', 'preference', value, 'e1', 'user_statement', 1000);

  // 先写入并撤回
  put('原始内容');
  db.prepare("UPDATE profile_kv SET status = 'retracted' WHERE profile_key = 'k1'").run();
  assert.strictEqual(
    db.prepare("SELECT status FROM profile_kv WHERE profile_key = 'k1'").get().status,
    'retracted',
  );

  // 提炼再次 upsert 同一个 key —— 状态必须仍是 retracted
  put('提炼改进后的内容');
  const after = db.prepare("SELECT status, value_text FROM profile_kv WHERE profile_key = 'k1'").get();
  assert.strictEqual(
    after.status,
    'retracted',
    `已撤回的画像不得被复活，实际 status=${after.status}`,
  );
  // 内容仍可更新（提炼可以改进描述），只是状态不变
  assert.strictEqual(after.value_text, '提炼改进后的内容', '内容本身仍应更新');

  // 反向：未撤回的条目仍能正常更新（别把正常路径写坏）
  put('k2-via-upsert');
  upsert.run('k2', 'preference', '正常内容', 'e1', 'user_statement', 1000);
  upsert.run('k2', 'preference', '正常内容v2', 'e1', 'user_statement', 2000);
  const normal = db.prepare("SELECT status, value_text FROM profile_kv WHERE profile_key = 'k2'").get();
  assert.strictEqual(normal.status, 'valid', '未撤回的条目必须保持 valid');
  assert.strictEqual(normal.value_text, '正常内容v2', '未撤回的条目内容应更新');

  db.close();
});

await check('profile_kv 真的进了 memory_fts（否则画像分区在 FTS 下恒零命中）', async () => {
  // 真执行验证覆盖三条路径：
  // 1. 存量库从 v2 迁移至 v3（缺 memory_fts）时 backfillFts 只回填 status='valid' 的 profile_kv；
  // 2. 在线 upsertProfile 写入 memory_fts，且同 key 覆盖写清理旧词元不重复建行；
  // 3. 已有 memory_fts 缺失 profile 条目时，reconcileFtsOnOpen 启动自愈。
  const dir = await mkdtemp(join(tmpdir(), 'wisp-e12-profile-fts-'));
  const ownerId = randomUUID();
  const dbPath = MemoryProvisioner.ownerDbPath(dir, ownerId);
  await mkdir(dirname(dbPath), { recursive: true });

  let store1 = null;
  let handle1 = null;
  let store2 = null;
  let handle2 = null;
  try {
    // 1. 构造标准 v2 存量库（刻意不建 memory_fts）
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        CREATE TABLE owner_meta (id INTEGER PRIMARY KEY CHECK (id = 1), owner_id TEXT NOT NULL, schema_version INTEGER NOT NULL);
        CREATE TABLE events (event_id TEXT PRIMARY KEY, source_kind TEXT NOT NULL, source_actor_id TEXT, source_ref_json TEXT NOT NULL, payload_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL, disposition TEXT NOT NULL);
        CREATE TABLE turns (turn_id TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES events(event_id), role TEXT NOT NULL CHECK (role IN ('user', 'assistant')), content TEXT NOT NULL, created_at_ms INTEGER NOT NULL, request_id TEXT, turn_kind TEXT NOT NULL DEFAULT 'chat' CHECK (turn_kind IN ('chat', 'body_event', 'play_event')));
        CREATE TABLE facts (fact_id TEXT PRIMARY KEY, content TEXT NOT NULL, source_event_id TEXT NOT NULL REFERENCES events(event_id), source_actor_id TEXT NOT NULL, created_at_ms INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'corrected', 'retracted')), trust_kind TEXT NOT NULL CHECK (trust_kind IN ('user_statement', 'self_observation', 'peer_statement')), game_id TEXT);
        CREATE TABLE episodes (episode_id TEXT PRIMARY KEY, summary TEXT NOT NULL, game_id TEXT, world_label TEXT, session_id TEXT NOT NULL, source_event_ids_json TEXT NOT NULL, salience_count INTEGER NOT NULL DEFAULT 0 CHECK (salience_count >= 0), emotion_tag TEXT, created_at_ms INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'retracted')));
        CREATE TABLE profile_kv (profile_key TEXT PRIMARY KEY, category TEXT NOT NULL CHECK (category IN ('preference', 'play_style', 'schedule', 'taboo', 'relationship')), value_text TEXT NOT NULL, source_event_id TEXT NOT NULL REFERENCES events(event_id), trust_kind TEXT NOT NULL CHECK (trust_kind IN ('user_statement', 'self_observation', 'peer_statement')), updated_at_ms INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'retracted')));
        PRAGMA user_version = 2;
      `);
      db.prepare('INSERT INTO owner_meta (id, owner_id, schema_version) VALUES (1, ?, 2)').run(ownerId);
      db.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        'ev-legacy-1',
        'ui-user',
        null,
        '{}',
        '{}',
        2000,
        'accepted',
      );
      db.prepare('INSERT INTO profile_kv VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        'pref.legacy_coffee',
        'preference',
        '存量老画像 latte771',
        'ev-legacy-1',
        'user_statement',
        2001,
        'valid',
      );
      db.prepare('INSERT INTO profile_kv VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        'pref.retracted_tea',
        'preference',
        '已撤回画像 oolong882',
        'ev-legacy-1',
        'user_statement',
        2002,
        'retracted',
      );
    } finally {
      db.close();
    }

    store1 = new MemoryStore();
    await store1.start();
    const provisioner1 = new MemoryProvisioner(store1, dir);
    handle1 = await provisioner1.openHandle(ownerId);

    const insp1 = await handle1.inspect();
    assert.strictEqual(insp1.userVersion, 4, 'v2 存量库应迁移至 v4');
    assert.strictEqual(insp1.counts.profile_kv, 2, 'inspect.counts.profile_kv 统计总行数（含 valid 与 retracted）');

    const fts5Enabled = insp1.fts5Enabled;
    if (fts5Enabled) {
      assert.strictEqual(
        insp1.ftsCount,
        1,
        'backfillFts 只应回填 status=valid 的 profile_kv，不得把 retracted 写进 memory_fts',
      );
      const hitLegacy = await handle1.filterIds('latte771');
      assert.strictEqual(hitLegacy.mode, 'fts');
      assert.ok(
        hitLegacy.profileKeys.includes('pref.legacy_coffee'),
        '存量 valid profile_kv 应被 backfillFts 回填并在 FTS 下命中',
      );
      const missRetracted = await handle1.filterIds('oolong882');
      assert.strictEqual(missRetracted.mode, 'fts');
      assert.deepStrictEqual(missRetracted.profileKeys, [], '已撤回 profile_kv 不得在 FTS 下命中');
    } else {
      const hitLegacyLike = await handle1.filterIds('latte771');
      assert.strictEqual(hitLegacyLike.mode, 'like');
      assert.ok(
        hitLegacyLike.profileKeys.includes('pref.legacy_coffee'),
        '无 FTS5 环境降级 LIKE 时存量 valid profile_kv 也应命中',
      );
      const missRetractedLike = await handle1.filterIds('oolong882');
      assert.strictEqual(missRetractedLike.mode, 'like');
      assert.deepStrictEqual(missRetractedLike.profileKeys, [], '已撤回 profile_kv 不得在 LIKE 下命中');
    }

    // 2. 在线 upsertProfile 写入 memory_fts，且覆盖更新同一 profileKey 时先清旧索引防重复
    await handle1.append({
      kind: 'profile_upsert',
      profileKey: 'pref.new_drink',
      category: 'preference',
      valueText: '新增画像 matcha993',
      sourceEventId: 'ev-legacy-1',
      trustKind: 'user_statement',
      updatedAtMs: 3000,
    });
    const hitNew = await handle1.filterIds('matcha993');
    assert.ok(
      hitNew.profileKeys.includes('pref.new_drink'),
      '在线 upsertProfile 写入的 profile_kv 应可在索引下命中',
    );
    if (fts5Enabled) {
      assert.strictEqual((await handle1.inspect()).ftsCount, 2, '新增有效 profile 后 ftsCount 应为 2');
    }

    await handle1.append({
      kind: 'profile_upsert',
      profileKey: 'pref.new_drink',
      category: 'preference',
      valueText: '更新画像 espresso994',
      sourceEventId: 'ev-legacy-1',
      trustKind: 'user_statement',
      updatedAtMs: 3100,
    });
    const hitUpdated = await handle1.filterIds('espresso994');
    assert.ok(
      hitUpdated.profileKeys.includes('pref.new_drink'),
      '覆盖更新同一 profileKey 后新内容应可命中',
    );
    const missStale = await handle1.filterIds('matcha993');
    assert.deepStrictEqual(missStale.profileKeys, [], '覆盖更新同一 profileKey 后旧词元索引必须被清掉');
    if (fts5Enabled) {
      assert.strictEqual((await handle1.inspect()).ftsCount, 2, '覆盖写不得产生重复 memory_fts 行');
    }

    handle1.revoke();
    handle1 = null;
    await store1.stop();
    store1 = null;

    // 3. 已有 memory_fts 缺失 profile 条目时的 reconcileFtsOnOpen 启动自愈
    if (fts5Enabled) {
      const dbRepair = new DatabaseSync(dbPath);
      try {
        dbRepair.exec("DELETE FROM memory_fts WHERE item_kind = 'profile'");
      } finally {
        dbRepair.close();
      }

      store2 = new MemoryStore();
      await store2.start();
      handle2 = await new MemoryProvisioner(store2, dir).openHandle(ownerId);

      assert.strictEqual(
        (await handle2.inspect()).ftsCount,
        2,
        'reconcileFtsOnOpen 应在重新打开库时自动补齐缺失的 profile 索引',
      );
      assert.ok(
        (await handle2.filterIds('latte771')).profileKeys.includes('pref.legacy_coffee'),
        'reconcileFtsOnOpen 后存量 valid profile_kv 应重新命中',
      );
      assert.ok(
        (await handle2.filterIds('espresso994')).profileKeys.includes('pref.new_drink'),
        'reconcileFtsOnOpen 后在线更新的 profile_kv 应重新命中',
      );

      handle2.revoke();
      handle2 = null;
      await store2.stop();
      store2 = null;
    }
  } finally {
    try {
      handle1?.revoke();
    } catch {
      /* 已吊销 */
    }
    try {
      handle2?.revoke();
    } catch {
      /* 已吊销 */
    }
    await store1?.stop().catch(() => undefined);
    await store2?.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

await check('profile_kv 的「先清后插」防重复索引', async () => {
  const upsertIdx = workerSrc.indexOf("case 'upsertProfile': {");
  const nextCase = workerSrc.indexOf("case '", upsertIdx + 10);
  const block = workerSrc.slice(upsertIdx, nextCase > upsertIdx ? nextCase : upsertIdx + 3000);
  const delAt = block.indexOf("deleteFts?.run('profile'");
  const insAt = block.indexOf("insertFts?.run('profile'");
  assert.ok(delAt >= 0, '覆盖写之前必须清掉旧索引条目');
  assert.ok(insAt >= 0, '应插入新索引条目');
  assert.ok(delAt < insAt, '清理必须在插入之前，否则会产生重复索引行');
});

await check('projectMemoryProfile 逐字段重建 + 只放行已知信任来源', async () => {
  const out = projectMemoryProfile([
    {
      profileKey: 'pref.coffee',
      category: 'preference',
      valueText: '喜欢黑咖啡',
      trustKind: 'user_statement',
      updatedAtMs: 1_700_000_000_000,
      // 以下字段不该出现在输出里
      sourceEventId: 'ev-SECRET',
      source_event_id: 'ev-SECRET2',
    },
    {
      profileKey: 'p2',
      category: 'taboo',
      valueText: 'x',
      trustKind: 'MADE_UP_TRUST',
      updatedAtMs: 0,
    },
  ]);
  assert.strictEqual(out.length, 2);
  assert.deepStrictEqual({ ...out[0] }, {
    profileKey: 'pref.coffee',
    category: 'preference',
    valueText: '喜欢黑咖啡',
    trustKind: 'user_statement',
    updatedAtMs: 1_700_000_000_000,
  });
  assert.strictEqual(out[1].trustKind, 'unknown', '未知信任来源必须归 unknown，不编造');
  assert.strictEqual(out[1].updatedAtMs, null, '0 时间戳应视为缺失，不是 1970 年');

  const s = JSON.stringify(out);
  assert.ok(!s.includes('SECRET'), `不得透传 sourceEventId，实际 ${s}`);
});

await check('projectMemoryEpisodes：salienceCount 有下限、时间缺失为 0 而非 NaN', async () => {
  const out = projectMemoryEpisodes([
    {
      episodeId: 'ep1',
      summary: '一起挖了矿',
      gameId: 'minecraft',
      worldLabel: '世界A',
      salienceCount: 3,
      emotionTag: '开心',
      createdAtMs: 1_700_000_000_000,
      sourceEventIds: ['ev1', 'ev2'],
      sessionId: 's-SECRET',
    },
    { episodeId: 'ep2', summary: '空' },
  ]);
  assert.strictEqual(out[0].salienceCount, 3);
  assert.strictEqual(out[0].createdAtMs, 1_700_000_000_000);
  assert.strictEqual(out[1].salienceCount, 0, '缺 salienceCount 应为 0');
  assert.ok(Number.isFinite(out[1].createdAtMs), 'createdAtMs 必须是有限数，不能是 NaN');
  assert.strictEqual(out[1].createdAtMs, 0);
  assert.ok(!JSON.stringify(out).includes('SECRET'), '不得透传 sessionId');
});

await check('projectMemoryFacts：内容是自由文本，超长被截断而非抛错', async () => {
  const longContent = 'X'.repeat(5000);
  const out = projectMemoryFacts([{ factId: 'f1', content: longContent, trustKind: 'self_observation' }]);
  assert.strictEqual(out.length, 1);
  assert.ok(out[0].content.length <= 4096, `内容应截断到 4096，实际 ${out[0].content.length}`);
  assert.strictEqual(out[0].trustKind, 'self_observation');
});

await check('projectMemory* 对畸形输入不抛错（界面不能因为一条脏数据全空）', async () => {
  for (const fn of [projectMemoryProfile, projectMemoryEpisodes, projectMemoryFacts]) {
    assert.deepStrictEqual([...fn([])], [], '空数组应返回空');
  }
  // 非对象元素应被拒绝（这是硬边界，不能静默吞掉类型错误）
  assert.throws(() => projectMemoryProfile([null]), /结构不符合契约/);
});

await check('projectWorldNotes：只留 key/value/updatedAt，剥掉 updatedAtMs', async () => {
  const view = projectWorldNotes({
    entityId: 'e',
    saveKey: 's',
    worldKey: 'w',
    worldLabel: '世界A',
    notes: [
      { key: 'base.pos', value: '基地在 x=100', updatedAt: '2026-11-27', updatedAtMs: 1_700_000_000_000 },
      { key: 'plan.next', value: '下一步造熔炉', updatedAt: null, updatedAtMs: 0 },
    ],
  });
  assert.strictEqual(view.worldLabel, '世界A');
  assert.strictEqual(view.notes.length, 2);
  assert.deepStrictEqual({ ...view.notes[0] }, {
    key: 'base.pos',
    value: '基地在 x=100',
    updatedAt: '2026-11-27',
  });
  assert.strictEqual(view.notes[1].updatedAt, null);
  assert.ok(!JSON.stringify(view).includes('updatedAtMs'), '不得透传 updatedAtMs');
});

await check('projectWorldNotes：世界名为 null 时允许（没笔记的正常状态）', async () => {
  const view = projectWorldNotes({ entityId: 'e', saveKey: null, worldKey: null, notes: [] });
  assert.strictEqual(view.worldLabel, null);
  assert.deepStrictEqual([...view.notes], []);
});

await check('projectWorldNotes v2：透传 pinned/非空 tags、不伪造 tags:[]，兼容 >64 条与 64 字符分级 key', async () => {
  const key64 = `${'base/'.repeat(10)}end_0123456789`;
  assert.strictEqual(key64.length, 64);
  const notesInput = Array.from({ length: 80 }, (_, i) => ({
    key: i === 0 ? key64 : `zone/${String(i).padStart(3, '0')}`,
    value: `笔记值 ${i}`,
    updatedAt: '2026-12-05T00:00:00.000Z',
    updatedAtMs: 1_700_000_000_000 + i,
    pinned: i < 2,
    tags: i === 0 ? ['anchor', 'safe'] : [],
  }));
  const view = projectWorldNotes({
    entityId: 'e',
    saveKey: 's',
    worldKey: 'w',
    worldLabel: '世界V2',
    notes: notesInput,
  });
  assert.strictEqual(view.notes.length, 80, '应兼容超过 64 条世界笔记（上限 2000）');
  assert.strictEqual(view.notes[0].key, key64, '应兼容 64 字符分级 key');
  assert.strictEqual(view.notes[0].pinned, true);
  assert.deepStrictEqual([...view.notes[0].tags], ['anchor', 'safe']);
  assert.strictEqual(view.notes[1].pinned, true);
  assert.strictEqual('tags' in view.notes[1], false, '空 tags 数组不得伪造输出');
  assert.deepStrictEqual({ ...view.notes[2] }, {
    key: 'zone/002',
    value: '笔记值 2',
    updatedAt: '2026-12-05T00:00:00.000Z',
  });
  assert.throws(
    () =>
      projectWorldNotes({
        worldLabel: null,
        notes: [{ key: 'a'.repeat(65), value: 'x', updatedAt: null }],
      }),
    /符合契约/,
    '超过 64 字符 key 应拒收',
  );
  assert.throws(
    () =>
      projectWorldNotes({
        worldLabel: null,
        notes: [{ key: 'ok/key', value: 'x', updatedAt: null, tags: Array.from({ length: 9 }, (_, i) => `t${i}`) }],
      }),
    /符合契约/,
    '超过 8 个 tags 应拒收',
  );
  assert.throws(
    () =>
      projectWorldNotes({
        worldLabel: null,
        notes: [{ key: 'ok/key', value: 'x', updatedAt: null, tags: ['x'.repeat(33)] }],
      }),
    /符合契约/,
    '单个 tag 超过 32 字符应拒收',
  );
});

await check('memory 挂 chat 下，window.wisp 顶层为 7（含插件管理 plugins，记忆不新开命名空间）', async () => {
  const m = /const wisp = \{([\s\S]*?)\n\};/.exec(preloadSrc);
  assert.ok(m !== null, '应找到 wisp 对象');
  const topKeys = (m[1].match(/^ {2}[a-zA-Z]+: \{/gm) ?? []).length;
  assert.strictEqual(topKeys, 7, `顶层键应为 7（含 plugins，记忆挂在 chat 下），实际 ${topKeys}`);
  assert.ok(preloadSrc.includes('memoryList: (entityId, limit)'), 'chat 下应有 memoryList');
  assert.ok(preloadSrc.includes('memoryRetract: (entityId, input)'), 'chat 下应有 memoryRetract');
});

await check('主进程三条 list 是**并发**发的（不是串行三个往返）', async () => {
  const idx = mainSrc.indexOf('handle(IPC.memoryOverview');
  assert.ok(idx >= 0, '应能定位 memoryOverview handler');
  const block = mainSrc.slice(idx, idx + 1200);
  assert.ok(block.includes('Promise.all('), '三条内核 list 应并发（串行会让面板打开时闪三次）');
  for (const m of ['memory.profile.list', 'memory.episodes.list', 'memory.facts.list']) {
    assert.ok(block.includes(`rpc('${m}'`), `应调用 ${m}`);
  }
});

// ---------------------------------------------------------------------------
// C. 渲染层
// ---------------------------------------------------------------------------

function makeFakeDom(html) {
  const byId = new Map();
  const registry = [];

  class FakeClassList {
    constructor(node) {
      this._node = node;
    }
    _tokens() {
      return this._node.className ? this._node.className.split(/\s+/).filter(Boolean) : [];
    }
    add(...names) {
      const s = new Set(this._tokens());
      for (const n of names) if (n) s.add(n);
      this._node.className = [...s].join(' ');
    }
    remove(...names) {
      const s = new Set(this._tokens());
      for (const n of names) s.delete(n);
      this._node.className = [...s].join(' ');
    }
    toggle(name, force) {
      const s = new Set(this._tokens());
      const next = force === undefined ? !s.has(name) : Boolean(force);
      if (next) s.add(name);
      else s.delete(name);
      this._node.className = [...s].join(' ');
      return next;
    }
    contains(name) {
      return this._tokens().includes(name);
    }
  }

  class FakeNode {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.id = '';
      this.className = '';
      this.title = '';
      this.value = '';
      this.disabled = false;
      this.placeholder = '';
      this.children = [];
      this.attributes = new Map();
      this.listeners = new Map();
      this.parentNode = null;
      this.style = {};
      this._text = '';
      this.classList = new FakeClassList(this);
      registry.push(this);
    }
    get firstChild() {
      return this.children[0] ?? null;
    }
    get childElementCount() {
      return this.children.length;
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this._text = String(v ?? '');
      this.children = [];
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'id') {
        this.id = String(v);
        byId.set(this.id, this);
      } else if (k === 'value') {
        this.value = String(v);
      }
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    appendChild(child) {
      this.children.push(child);
      if (child && typeof child === 'object') child.parentNode = this;
      return child;
    }
    removeChild(child) {
      const i = this.children.indexOf(child);
      if (i >= 0) this.children.splice(i, 1);
      return child;
    }
    addEventListener(t, f) {
      if (!this.listeners.has(t)) this.listeners.set(t, []);
      this.listeners.get(t).push(f);
    }
    removeEventListener() {}
    dispatchEvent(e) {
      for (const f of (this.listeners.get(e.type) || []).slice()) f.call(this, e);
      return true;
    }
    focus() {}
    select() {}
    querySelectorAll() {
      return [];
    }
    closest() {
      return null;
    }
  }

  function matches(node, selector) {
    const sel = selector.trim();
    if (sel.startsWith('.')) return String(node.className || '').split(/\s+/).includes(sel.slice(1));
    if (sel.startsWith('#')) return node.id === sel.slice(1);
    const attr = /^\[([a-zA-Z-]+)="([^"]*)"\]$/.exec(sel);
    if (attr) return node.getAttribute(attr[1]) === attr[2];
    return node.tagName === sel.toUpperCase();
  }

  const document = {
    readyState: 'complete',
    visibilityState: 'visible',
    documentElement: new FakeNode('html'),
    body: new FakeNode('body'),
    getElementById: (id) => byId.get(id) ?? null,
    createElement: (t) => new FakeNode(t),
    createElementNS: (_n, t) => new FakeNode(t),
    createTextNode: (t) => {
      const n = new FakeNode('#text');
      n._text = String(t);
      return n;
    },
    querySelectorAll: (s) => {
      const sels = String(s).split(',').map((x) => x.trim());
      return registry.filter((n) => sels.some((x) => matches(n, x)));
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    execCommand: () => false,
  };

  // 节点清单从**真实 HTML** 抽 —— 手写会掩盖「HTML 漏了某个 id」。
  for (const m of html.matchAll(/\sid="([^"]+)"/g)) {
    const id = m[1];
    const node = new FakeNode(
      id === 'chat-turns' || id === 'entity-list' || id === 'insp-play-list' || id.startsWith('insp-memory-')
        ? 'ul'
        : id === 'chat-entity' || id === 'play-entity' || id === 'play-profile-plugin'
          ? 'select'
          : id === 'insp-memory-filter'
            ? 'input'
            : 'div',
    );
    node.id = id;
    byId.set(id, node);
  }
  for (const m of html.matchAll(/<button[^>]*class="insp-tab[^"]*"[^>]*data-insp="([^"]+)"[^>]*>/g)) {
    const tab = new FakeNode('button');
    tab.className = 'insp-tab' + (m[1] === 'profile' ? ' is-active' : '');
    tab.setAttribute('data-insp', m[1]);
  }
  for (const m of html.matchAll(/<div[^>]*class="insp-panel[^"]*"[^>]*data-insp-panel="([^"]+)"[^>]*>/g)) {
    const panel = new FakeNode('div');
    panel.className = 'insp-panel' + (m[1] === 'profile' ? ' is-active' : '');
    panel.setAttribute('data-insp-panel', m[1]);
  }

  return { document, byId };
}

const flush = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const ok = (value) => ({ ok: true, value });

/** 递归收集节点文本（等价于 outerHTML 的可扫文本）。 */
function collectText(node) {
  if (!node) return '';
  let out = String(node.textContent || '');
  for (const child of node.children || []) out += ' ' + collectText(child);
  return out;
}

/**
 * 等渲染层把状态画出来（**正向**等待：状态成立才继续）。
 *
 * 这里替掉的是「无条件 `await flush(ms)` 硬睡」的盲等：原先每条用例先睡
 * 40–150ms，赌 `bootRenderer` 的首屏与记忆 IPC 已经跑完。改成等条件后正常
 * 路径几个 tick 就返回，`ms` 只作**上限**保留（时序语义不变，只是不再白等）。
 *
 * ⚠️ 负向断言（"等满窗口确认没发生"，如防抖窗内不得发请求）**不得**用本函数。
 */
const until = (pred, ms = 2000, describe = undefined) => waitForCondition(pred, ms, 2, describe);

/**
 * bootstrap 是否已经把首屏「陪伴」视图挂起来。
 *
 * 判据取 `#entity-list` 里出现**真实条目**（不是 `li.is-empty` 空态）：
 * `loadEntities()` → `selectEntity()`（先拉详情）→ `renderList()` 才建出
 * 可点的 `.companion` 按钮；`is-empty` 只是空态占位，等它等于提前放行。
 */
const booted = (byId) => () =>
  (byId.get('entity-list')?.children ?? []).some(
    (n) => !String(n.className || '').includes('is-empty'),
  );

/** 详情区是否已经落地（`renderDetail()` 的有内容分支 / 失败分支都算）。 */
const detailSettled = (byId) => () => {
  const first = byId.get('ed-kv')?.children?.[0];
  if (!first) return false;
  return first.tagName === 'DT' || String(first.className || '').includes('is-error');
};

/**
 * 「记忆」页签的内容是否已经拉回并渲染。
 *
 * 判据取 `#insp-memory-profile` 的子节点数：切到页签会 `loadMemory()`，
 * 成功后 `renderMemory()` 一定往三个分区各塞节点（有内容是条目、无内容是
 * `li.memory-empty` 占位）。视图初始是空的，所以「非空」即「这一轮已渲染」。
 */
const memoryTabLoaded = (byId) => () => (byId.get('insp-memory-profile')?.children.length ?? 0) > 0;

async function bootRenderer(scenario = {}) {
  const { document, byId } = makeFakeDom(htmlSrc);
  const uiCoreSrc = await readDistRenderer('ui-core.js');
  const views = ['view-companions.js', 'view-play.js', 'view-providers.js', 'view-runtime.js'];
  const contents = [];
  for (const v of views) contents.push(await readDistRenderer(v));
  const appSrc = await readDistRenderer('app.js');

  const calls = { memoryList: 0, memoryRetract: [], notes: 0, memoryFilter: 0, memoryFilterQueries: [] };
  const sandbox = {
    document,
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (f) => setTimeout(f, 0),
    localStorage: { getItem: () => null, setItem: () => {} },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    navigator: {},
    TextEncoder,
    Date,
    Event: class {
      constructor(type, opts) {
        this.type = type;
        this.cancelable = Boolean(opts && opts.cancelable);
      }
      preventDefault() {}
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  sandbox.wisp = {
    providers: { presets: async () => ok({ families: [] }), list: async () => ok({ providers: [] }) },
    entities: {
      list: async () =>
        ok({
          entities: [
            {
              entityId: 'entity-a',
              displayName: '阿罗娜',
              status: 'active',
              configVersion: 1,
              fingerprint: 'sha256:abcdef0123456789',
              providerId: 'prov-1',
              modelId: 'm1',
            },
          ],
          orphanIds: [],
        }),
      inspect: async (entityId) =>
        ok({
          entity: {
            entityId,
            displayName: '阿罗娜',
            status: 'active',
            configVersion: 1,
            fingerprint: 'sha256:abcdef0123456789',
            model: { providerId: 'prov-1', modelId: 'm1' },
            persona: {},
          },
        }),
      create: async () => ok({}),
      setStatus: async (entityId, status) => ok({ entityId, status, controlEpoch: 1 }),
      markDeleting: async (entityId) => ok({ entityId, status: 'deleting', controlEpoch: 1 }),
    },
    chat: {
      say: async () => ok({}),
      recent: async (entityId) => ok({ entityId, turns: [] }),
      memoryList: async () => {
        calls.memoryList += 1;
        if (scenario.memoryError) throw scenario.memoryError;
        return ok(scenario.memory || { profile: [], episodes: [], facts: [], counts: { profile: 0, episodes: 0, facts: 0 }, fts5Available: true });
      },
      memoryRetract: async (entityId, input) => {
        calls.memoryRetract.push({ entityId, ...input });
        return ok({ retracted: true });
      },
      memoryFilter: async (entityId, query) => {
        calls.memoryFilter += 1;
        calls.memoryFilterQueries.push(query);
        // 桩按**内核语义**返回命中集（不是「渲染层想要的形状」）：
        // 只有 valueText 含关键词的画像命中。真实内核走 FTS5 分词，
        // 这里用子串近似 —— 但接口形状一致（三类 id 数组 + mode）。
        const hit = (text) => String(text).includes(query);
        return ok({
          mode: 'fts',
          profileKeys: (scenario.memory?.profile || [])
            .filter((p) => hit(p.valueText))
            .map((p) => p.profileKey),
          episodeIds: (scenario.memory?.episodes || [])
            .filter((e) => hit(e.summary))
            .map((e) => e.episodeId),
          factIds: (scenario.memory?.facts || [])
            .filter((f) => hit(f.content))
            .map((f) => f.factId),
        });
      },
    },
    desktop: {
      status: async () => ok({ lifecycle: 'ready', canControl: true, dataDir: 'D:/tmp', kernel: null, error: null }),
      restart: async () => ok(null),
      onState: () => () => {},
    },
    kernel: {
      halt: async () => ok({}),
      resume: async () => ok({}),
      metrics: async () => ok(null),
      quota: async () => ok(null),
    },
    play: {
      plugins: async () =>
        ok({ plugins: [{ pluginId: 'plugin-alpha', displayName: 'Alpha', gameId: 'alpha', ready: true, active: true }] }),
      presence: async () => ok({ present: false, pluginId: null, label: null, address: null, reportedAt: null }),
      reportPresence: async () => ok({}),
      clearPresence: async () => ok({}),
      status: async (entityId) => ok({ entityId, games: [] }),
      leave: async () => ok({ ok: true }),
      profileList: async () => ok({ accounts: [] }),
      profileSet: async () => ok({ accounts: [] }),
      profileRemove: async () => ok({ accounts: [] }),
      notes: async () => {
        calls.notes += 1;
        return ok(scenario.notes || { worldLabel: null, notes: [] });
      },
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(uiCoreSrc, sandbox, { filename: 'ui-core.js' });
  for (let i = 0; i < contents.length; i += 1) {
    vm.runInContext(contents[i], sandbox, { filename: views[i] });
  }
  vm.runInContext(appSrc, sandbox, { filename: 'app.js' });
  await until(booted(byId), 60); // 原 flush：等条件成立

  // 登记：`check()` 结束时统一停表，避免定时器把进程挂住
  LIVE_SANDBOXES.push(sandbox);

  return { sandbox, byId, calls };
}

const SAMPLE_MEMORY = {
  profile: [
    { profileKey: 'pref.coffee', category: 'preference', valueText: '喜欢黑咖啡', trustKind: 'user_statement', updatedAtMs: 1_700_000_000_000 },
    { profileKey: 'taboo.noise', category: 'taboo', valueText: '讨厌噪音', trustKind: 'self_observation', updatedAtMs: 1_700_000_000_000 },
  ],
  episodes: [
    { episodeId: 'ep1', summary: '一起挖了矿', gameId: 'alpha', worldLabel: '世界A', salienceCount: 3, emotionTag: '开心', createdAtMs: 1_700_000_000_000 },
  ],
  facts: [
    { factId: 'f1', content: '用户喜欢在晚上玩', trustKind: 'user_statement', gameId: 'alpha', createdAtMs: 1_700_000_000_000 },
  ],
  counts: { profile: 2, episodes: 1, facts: 1 },
  fts5Available: true,
};

await check('渲染层：记忆页签三分区渲染 + 概览计数', async () => {
  const { byId, sandbox } = await bootRenderer({ memory: SAMPLE_MEMORY });
  await until(booted(byId), 40); // 原 flush：等条件成立
  sandbox.__wisp.showView('companions');
  await until(detailSettled(byId), 60); // 原 flush：等条件成立

  // 切到记忆页签
  const memoryTab = byId.get('chat-entity'); // 占位，真实 tab 是动态创建的
  void memoryTab;
  const tabs = sandbox.document.querySelectorAll('.insp-tab');
  const target = tabs.find((t) => t.getAttribute('data-insp') === 'memory');
  assert.ok(target, '应有「记忆」页签');
  target.dispatchEvent(new sandbox.Event('click'));
  await until(memoryTabLoaded(byId), 150); // 原 flush：等条件成立

  const profileText = collectText(byId.get('insp-memory-profile'));
  const episodesText = collectText(byId.get('insp-memory-episodes'));
  const factsText = collectText(byId.get('insp-memory-facts'));
  const overviewText = collectText(byId.get('insp-memory-overview'));

  assert.ok(profileText.includes('喜欢黑咖啡'), `画像应渲染，实际 ${JSON.stringify(profileText)}`);
  assert.ok(profileText.includes('讨厌噪音'), '画像第二条也应在');
  assert.ok(episodesText.includes('一起挖了矿'), `经历应渲染，实际 ${JSON.stringify(episodesText)}`);
  assert.ok(factsText.includes('用户喜欢在晚上玩'), `事实应渲染，实际 ${JSON.stringify(factsText)}`);

  assert.ok(overviewText.includes('长期画像'), '概览应含「长期画像」');
  assert.ok(overviewText.includes('2'), '概览应显示画像计数 2');
  assert.ok(overviewText.includes('全文索引'), '概览应含 FTS 状态');
});

await check('渲染层：记忆条目显示信任来源徽章（区分你亲口说的 / 伙伴自己推的）', async () => {
  const { byId, sandbox } = await bootRenderer({ memory: SAMPLE_MEMORY });
  await until(booted(byId), 40); // 原 flush：等条件成立
  sandbox.__wisp.showView('companions');
  await until(detailSettled(byId), 60); // 原 flush：等条件成立
  const tabs = sandbox.document.querySelectorAll('.insp-tab');
  tabs.find((t) => t.getAttribute('data-insp') === 'memory').dispatchEvent(new sandbox.Event('click'));
  await until(memoryTabLoaded(byId), 150); // 原 flush：等条件成立

  const text = collectText(byId.get('insp-memory-profile'));
  assert.ok(text.includes('你亲口说的'), `user_statement 应显示「你亲口说的」，实际 ${JSON.stringify(text)}`);
  assert.ok(text.includes('伙伴自己推的'), `self_observation 应显示「伙伴自己推的」，实际 ${JSON.stringify(text)}`);
});

await check('渲染层：关键词筛选**走内核 FTS5**（不是本地 includes）', async () => {
  const { byId, sandbox, calls } = await bootRenderer({ memory: SAMPLE_MEMORY });
  await until(booted(byId), 40); // 原 flush：等条件成立
  sandbox.__wisp.showView('companions');
  await until(detailSettled(byId), 60); // 原 flush：等条件成立
  const tabs = sandbox.document.querySelectorAll('.insp-tab');
  tabs.find((t) => t.getAttribute('data-insp') === 'memory').dispatchEvent(new sandbox.Event('click'));
  await until(memoryTabLoaded(byId), 150); // 原 flush：等条件成立

  const beforeList = calls.memoryList;
  const beforeFilter = calls.memoryFilter;
  const filter = byId.get('insp-memory-filter');
  filter.value = '咖啡';
  filter.dispatchEvent(new sandbox.Event('input'));
  // ⚠️ **必须等满**：这是跨 180ms 防抖窗口的等待，用来验「防抖到期后才打一次 IPC」。
  // 改成条件早返（等 memoryFilter 计数变大）会绕过整段防抖逻辑，等于不测防抖。
  await flush(320); // 越过 180ms 防抖（刻意等满，不得条件早返）

  assert.ok(
    calls.memoryFilter > beforeFilter,
    `筛选必须打内核 IPC（任务书要求复用 FTS5/分词），实际未调用 memoryFilter`,
  );
  assert.strictEqual(
    calls.memoryList,
    beforeList,
    '筛选不应重新拉全量列表（只需命中集）',
  );

  // 命中集由内核给出（桩里 profile 只命中 pref.coffee）
  const profileText = collectText(byId.get('insp-memory-profile'));
  assert.ok(profileText.includes('喜欢黑咖啡'), '命中项应保留');
  assert.ok(
    !profileText.includes('讨厌噪音'),
    `未命中项应被过滤（由内核命中集决定），实际 ${JSON.stringify(profileText)}`,
  );

  // 清空关键词应立刻恢复全量，且不再打 IPC
  //
  // 「正向的列表恢复」可以用条件等早返（快）；
  // 但「不再打 IPC」是**负向断言**——必须等满一个观察窗口再断言「没发生」，
  // 否则只要清空动作在首个轮询前就完成，这个窗口等于 0，实现真回归成
  // 「清空也发一次延迟 IPC」也抓不到。
  const afterClear = calls.memoryFilter;
  filter.value = '';
  filter.dispatchEvent(new sandbox.Event('input'));
  await until(() => String(collectText(byId.get('insp-memory-profile'))).includes('讨厌噪音'), 60);
  const restored = collectText(byId.get('insp-memory-profile'));
  assert.ok(restored.includes('讨厌噪音'), '清空关键词应恢复全量显示');
  await flush(60); // 负向观察窗口：确认清空后没有迟到的 IPC
  assert.strictEqual(calls.memoryFilter, afterClear, '清空关键词不应再打 IPC');
});

await check('渲染层：画像按类别分组（偏好 / 禁忌 各成一组）', async () => {
  const { byId, sandbox } = await bootRenderer({ memory: SAMPLE_MEMORY });
  await until(booted(byId), 40); // 原 flush：等条件成立
  sandbox.__wisp.showView('companions');
  await until(detailSettled(byId), 60); // 原 flush：等条件成立
  const tabs = sandbox.document.querySelectorAll('.insp-tab');
  tabs.find((t) => t.getAttribute('data-insp') === 'memory').dispatchEvent(new sandbox.Event('click'));
  await until(memoryTabLoaded(byId), 150); // 原 flush：等条件成立

  const text = collectText(byId.get('insp-memory-profile'));
  // 任务书 §1.2-5：「按类别（偏好 / 游玩风格 / 作息 / 禁忌 / 关系）分组显示」
  assert.ok(text.includes('偏好'), `应有「偏好」分组标题，实际 ${JSON.stringify(text)}`);
  assert.ok(text.includes('禁忌'), `应有「禁忌」分组标题，实际 ${JSON.stringify(text)}`);

  // 分组顺序应与内核 category 的定义顺序一致（偏好在前、禁忌在后）
  const prefAt = text.indexOf('偏好');
  const tabooAt = text.indexOf('禁忌');
  assert.ok(prefAt >= 0 && tabooAt >= 0 && prefAt < tabooAt, '偏好应排在禁忌之前');

  // 分组头应是独立节点（不是把类别平铺成每条的一行文字）
  const heads = [];
  (function walk(node) {
    for (const child of node.children) {
      if (String(child.className || '').includes('memory-group-head')) {
        heads.push(String(child.textContent || ''));
      }
      walk(child);
    }
  })(byId.get('insp-memory-profile'));
  assert.strictEqual(heads.length, 2, `应有 2 个分组标题（偏好/禁忌），实际 ${JSON.stringify(heads)}`);
});

await check('渲染层：未知 category 不静默丢弃（内核将来加新分类时的兜底）', async () => {
  const { byId, sandbox } = await bootRenderer({
    memory: {
      profile: [
        { profileKey: 'k1', category: 'brand_new_category', valueText: '新类别的内容', trustKind: 'user_statement', updatedAtMs: 1 },
      ],
      episodes: [],
      facts: [],
      counts: { profile: 1, episodes: 0, facts: 0 },
      fts5Available: true,
    },
  });
  await until(booted(byId), 40); // 原 flush：等条件成立
  sandbox.__wisp.showView('companions');
  await until(detailSettled(byId), 60); // 原 flush：等条件成立
  const tabs = sandbox.document.querySelectorAll('.insp-tab');
  tabs.find((t) => t.getAttribute('data-insp') === 'memory').dispatchEvent(new sandbox.Event('click'));
  await until(memoryTabLoaded(byId), 150); // 原 flush：等条件成立

  const text = collectText(byId.get('insp-memory-profile'));
  assert.ok(text.includes('新类别的内容'), `未知类别的条目仍应显示，实际 ${JSON.stringify(text)}`);
  assert.ok(text.includes('其他'), '未知类别应归入「其他」兜底分组');
});

await check('渲染层：遗忘必须二次确认，取消则不调 retract', async () => {
  const { byId, sandbox, calls } = await bootRenderer({ memory: SAMPLE_MEMORY });
  await until(booted(byId), 40); // 原 flush：等条件成立
  sandbox.__wisp.showView('companions');
  await until(detailSettled(byId), 60); // 原 flush：等条件成立
  const tabs = sandbox.document.querySelectorAll('.insp-tab');
  tabs.find((t) => t.getAttribute('data-insp') === 'memory').dispatchEvent(new sandbox.Event('click'));
  await until(memoryTabLoaded(byId), 150); // 原 flush：等条件成立

  sandbox.__wisp.confirm = async () => false;

  // 找到第一条记忆的「遗忘」按钮
  let forgetBtn = null;
  (function walk(node) {
    for (const child of node.children) {
      if (child.tagName === 'BUTTON' && String(child.textContent).includes('遗忘')) {
        if (forgetBtn === null) forgetBtn = child;
      }
      walk(child);
    }
  })(byId.get('insp-memory-profile'));
  assert.ok(forgetBtn, '记忆条目里应有「遗忘」按钮');

  forgetBtn.dispatchEvent(new sandbox.Event('click'));
  // ⚠️ 负向断言：必须等满一个观察窗口再断言「没发生」。
  // 这里只把原来的 100ms 换成显式 sleep，不做条件早返 —— 早返会把
  // 「还没来得及调用」当成「不会调用」，是假绿。
  await flush(100); // 观察窗口（负向：确认取消后不得撤回）
  assert.strictEqual(calls.memoryRetract.length, 0, '用户取消时不得撤回（撤回不可逆）');
});

await check('渲染层：确认后撤回带正确 kind 与 id', async () => {
  const { byId, sandbox, calls } = await bootRenderer({ memory: SAMPLE_MEMORY });
  await until(booted(byId), 40); // 原 flush：等条件成立
  sandbox.__wisp.showView('companions');
  await until(detailSettled(byId), 60); // 原 flush：等条件成立
  const tabs = sandbox.document.querySelectorAll('.insp-tab');
  tabs.find((t) => t.getAttribute('data-insp') === 'memory').dispatchEvent(new sandbox.Event('click'));
  await until(memoryTabLoaded(byId), 150); // 原 flush：等条件成立

  let bodyText = '';
  sandbox.__wisp.confirm = async (opts) => {
    bodyText = String(opts.body || '');
    return true;
  };

  let forgetBtn = null;
  (function walk(node) {
    for (const child of node.children) {
      if (child.tagName === 'BUTTON' && String(child.textContent).includes('遗忘')) {
        if (forgetBtn === null) forgetBtn = child;
      }
      walk(child);
    }
  })(byId.get('insp-memory-profile'));

  forgetBtn.dispatchEvent(new sandbox.Event('click'));
  await until(() => calls.memoryRetract.length === 1, 150); // 原 flush：等条件成立

  assert.strictEqual(calls.memoryRetract.length, 1, '应调用一次 memoryRetract');
  assert.strictEqual(calls.memoryRetract[0].kind, 'profile', '画像条目的 kind 应为 profile');
  assert.strictEqual(calls.memoryRetract[0].id, 'pref.coffee');
  assert.strictEqual(calls.memoryRetract[0].entityId, 'entity-a');
  assert.ok(/无法撤销|不可/.test(bodyText), `确认文案必须写明不可逆，实际 ${JSON.stringify(bodyText)}`);
});

await check('渲染层：记忆读取失败时显示原因且不崩', async () => {
  const { byId, sandbox } = await bootRenderer({ memoryError: new Error('memory worker down') });
  await until(booted(byId), 40); // 原 flush：等条件成立
  sandbox.__wisp.showView('companions');
  await until(detailSettled(byId), 60); // 原 flush：等条件成立
  const tabs = sandbox.document.querySelectorAll('.insp-tab');
  tabs.find((t) => t.getAttribute('data-insp') === 'memory').dispatchEvent(new sandbox.Event('click'));
  await until(() => String(collectText(byId.get('insp-memory-hint'))).includes('读取失败'), 150); // 原 flush：等条件成立

  const hint = collectText(byId.get('insp-memory-hint'));
  assert.ok(hint.includes('读取失败'), `应显示失败原因，实际 ${JSON.stringify(hint)}`);
});

await check('渲染层：世界笔记只读渲染（无写入按钮）', async () => {
  const { byId, sandbox, calls } = await bootRenderer({
    notes: {
      worldLabel: '世界A',
      notes: [{ key: 'base.pos', value: '基地在 x=100', updatedAt: '2026-11-27' }],
    },
  });
  await until(booted(byId), 40); // 原 flush：等条件成立
  sandbox.__wisp.showView('companions');
  await until(detailSettled(byId), 60); // 原 flush：等条件成立

  // 游玩页签里才拉笔记
  const tabs = sandbox.document.querySelectorAll('.insp-tab');
  tabs.find((t) => t.getAttribute('data-insp') === 'play').dispatchEvent(new sandbox.Event('click'));
  await until(() => String(collectText(byId.get('insp-notes-list'))).includes('基地在 x=100'), 150); // 原 flush：等条件成立

  assert.ok(calls.notes > 0, '切到游玩页签应拉一次世界笔记');

  const text = collectText(byId.get('insp-notes-list'));
  assert.ok(text.includes('基地在 x=100'), `笔记内容应渲染，实际 ${JSON.stringify(text)}`);
  assert.ok(text.includes('base.pos'), '笔记 key 也应显示（便于溯源）');

  // 只读：区块里不得有任何 input / button（除了 summary）
  let hasWritable = false;
  (function walk(node) {
    for (const child of node.children) {
      if (child.tagName === 'INPUT' || child.tagName === 'TEXTAREA' || child.tagName === 'BUTTON') {
        hasWritable = true;
      }
      walk(child);
    }
  })(byId.get('insp-notes-list'));
  assert.strictEqual(hasWritable, false, '世界笔记是只读视图，不应有任何可写控件');
});

await check('渲染层：记忆正文的长连续串不得直出 DOM（U1 红线）', async () => {
  // 记忆正文是用户/模型产生的自由文本，可能含长 ID。
  // `U1` 扫 outerHTML 的 [A-Za-z0-9_-]{40,}，命中即失败。
  const longToken = 'Z'.repeat(60);
  const { byId, sandbox } = await bootRenderer({
    memory: {
      profile: [],
      episodes: [],
      facts: [
        { factId: 'f1', content: '他的账号是 ' + longToken, trustKind: 'user_statement', gameId: null, createdAtMs: 1 },
      ],
      counts: { profile: 0, episodes: 0, facts: 1 },
      fts5Available: true,
    },
  });
  await until(booted(byId), 40); // 原 flush：等条件成立
  sandbox.__wisp.showView('companions');
  await until(detailSettled(byId), 60); // 原 flush：等条件成立
  const tabs = sandbox.document.querySelectorAll('.insp-tab');
  tabs.find((t) => t.getAttribute('data-insp') === 'memory').dispatchEvent(new sandbox.Event('click'));
  await until(memoryTabLoaded(byId), 150); // 原 flush：等条件成立

  const dom = collectText(byId.get('insp-memory-facts'));
  const hits = dom.match(/[A-Za-z0-9_-]{40,}/g) || [];
  assert.deepStrictEqual(hits, [], `记忆正文不得出现 40+ 连续串，实际命中 ${JSON.stringify(hits)}`);
  // 信息不能丢
  assert.ok(dom.includes('他的账号是'), '内容仍应可读');
});

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------

console.log('');
if (failures > 0) {
  console.log(failures + ' / ' + checks + ' 项失败');
  process.exit(1);
}
console.log(checks + ' 项通过');
// 显式退出：渲染层桩里的 `wisp.toast()` 会留下 3200ms TTL + 220ms 收尾定时器，
// 它们只用于把 toast 从假 DOM 上摘掉。全部断言此时都已结束，留着只会让进程
// 多挂 3.4s（整包「跑完但迟迟不退」的观感来源）。退出码语义不变：0 = 全通过。
process.exit(0);
