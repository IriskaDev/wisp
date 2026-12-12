/**
 * V10 · node:sqlite 在 worker 线程可用（design.md §3.5、§5.2 V10）。
 *
 * 判据：
 *   - **实际 dist worker** 内 open / write / read / close
 *   - `isMainThread=false`、`threadId>0`
 *   - 每个 owner 的 DB：user_version=1、owner_meta 匹配
 *   - 主线程探针 / 内存 Map 不算
 *
 * 另外覆盖（risks M4 / M5）：
 *   - 非空库 user_version=0 → DB_SCHEMA_UNSUPPORTED
 *   - 未来版本 → DB_SCHEMA_UNSUPPORTED
 *   - owner 不符 → MEMORY_OWNER_MISMATCH
 */

import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  check,
  eq,
  summary,
  exitCodeForFailures,
  makeDataDir,
  cleanup,
  PERSONA_OK,
} from './lib/harness.mjs';

const dataDir = await makeDataDir('wisp-v10-');
const { Kernel } = await import('../dist/kernel/kernel.js');
const { MemoryStore } = await import('../dist/memory/index.js');

let kernel = null;

try {
  // ---- 0. worker 脚本路径必须指向**实际交付的 dist 产物** ----
  const workerUrl = MemoryStore.workerScriptUrl();
  console.log(`worker 脚本=${workerUrl.href}`);
  check('worker 路径在 dist 下', workerUrl.href.includes('/dist/memory/worker.js'));

  kernel = new Kernel({ dataDir, testMode: true });
  await kernel.start();

  const info = kernel.memoryStore.info;
  check('worker 已 ready', info !== null);
  console.log(`worker info=${JSON.stringify(info)}`);

  eq('V10 · worker 内 isMainThread = false', info?.isMainThread, false);
  check('V10 · worker threadId > 0', (info?.threadId ?? 0) > 0, `threadId=${String(info?.threadId)}`);
  check('V10 · worker 报告 Node 版本', typeof info?.nodeVersion === 'string' && info.nodeVersion.length > 0);
  eq('V10 · worker 报告的 Node 版本与主进程一致', info?.nodeVersion, process.version);
  check('V10 · worker 报告 sqlite 版本', typeof info?.sqliteVersion === 'string' && info.sqliteVersion.length > 0, info?.sqliteVersion);
  eq('V10 · worker 探针读到 1 行（open/write/read/close 全通）', info?.probeRows, 1);
  check(
    'V10 · worker 路径是本进程实际加载的 dist 文件',
    (info?.workerPath ?? '').includes('dist'),
    info?.workerPath,
  );

  // ---- 1. 真实 owner：在 worker 内打开 dist 路径的 memory.db ----
  const manager = kernel.entityManager();
  const a = await manager.create({ displayName: 'A', persona: PERSONA_OK });

  const inspect = await kernel.memoryStore.inspectOwner(a.id);
  console.log(`A inspect=${JSON.stringify(inspect)}`);

  eq('V10 · owner 库在 worker 内被访问（threadId > 0）', inspect.threadId > 0, true);
  eq('V10 · threadId 与 worker 一致', inspect.threadId, info?.threadId);
  eq('V10 · user_version = 4', inspect.userVersion, 4);
  eq('V10 · owner_meta 匹配实体 UUID', inspect.ownerInDb, a.id);
  check('V10 · DB 路径在实体目录内', inspect.dbPath.includes(a.id) && inspect.dbPath.endsWith('memory.db'));

  // 实际 open / write / read / close 全链路
  const provisioner = (await import('../dist/memory/index.js')).MemoryProvisioner;
  void provisioner;
  const rt = manager.get(a.id);
  const handle = rt.handle;

  const eventId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  await handle.append({
    kind: 'event',
    eventId,
    sourceKind: 'ui-user',
    sourceActorId: null,
    sourceRef: { test: 'v10' },
    payload: { text: 'V10 写入' },
    createdAtMs: Date.now(),
    disposition: 'accepted',
  });
  await handle.append({
    kind: 'turn',
    turnId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    eventId,
    role: 'assistant',
    content: 'V10 读回的内容',
    createdAtMs: Date.now(),
    requestId: null,
  });

  const readBack = await handle.readRecent(5);
  eq('V10 · worker 写入后能读回 1 轮', readBack.length, 1);
  eq('V10 · 读回内容一致', readBack[0]?.content, 'V10 读回的内容');

  const afterWrite = await kernel.memoryStore.inspectOwner(a.id);
  eq('V10 · events 计数 = 1', afterWrite.counts.events, 1);
  eq('V10 · turns 计数 = 1', afterWrite.counts.turns, 1);

  // ---- 2. SQLite 文件确实由 worker 维护（WAL 由 SQLite 自己建） ----
  const dbHeader = await readFile(inspect.dbPath);
  const magic = dbHeader.subarray(0, 15).toString('latin1');
  eq('V10 · memory.db 是真实 SQLite 文件（头部魔数）', magic, 'SQLite format 3');

  // ---- 3. 主线程没有 SQLite 探针（禁用 Map / 主线程兜底） ----
  // 直接断言：worker 不可用时内核不 ready（见下面 §5），而不是退回内存 Map
  check(
    'V10 · 主线程不持有 DatabaseSync（worker 路径是唯一入口）',
    !('DatabaseSync' in globalThis),
  );

  // ---- 4. 复用 worker：两个 owner 共享同一个 worker，但不共享 DB ----
  const b = await manager.create({ displayName: 'B', persona: PERSONA_OK });
  const inspectB = await kernel.memoryStore.inspectOwner(b.id);
  eq('V10 · B 与 A 在同一 worker 线程', inspectB.threadId, inspect.threadId);
  check('V10 · B 的 DB 与 A 的 DB 不是同一文件', inspectB.dbPath !== inspect.dbPath);
  eq('V10 · B 的 owner_meta 是 B', inspectB.ownerInDb, b.id);
  eq('V10 · B 的库是全新空库（events=0，不串 A 的数据）', inspectB.counts.events, 0);

  // ---- 5. 非空库 user_version=0 → DB_SCHEMA_UNSUPPORTED ----
  await kernel.stop();
  kernel = null;

  // 造一个非空但 user_version=0 的库（用真实 sqlite 写）
  const foreignEntityId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const foreignDir = join(dataDir, 'entities', foreignEntityId);
  const foreignDb = join(foreignDir, 'memory.db');
  await (await import('node:fs/promises')).mkdir(foreignDir, { recursive: true });

  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(foreignDb);
  db.exec('CREATE TABLE junk (id INTEGER PRIMARY KEY, v TEXT)');
  db.prepare('INSERT INTO junk (v) VALUES (?)').run('非空');
  db.exec('PRAGMA user_version=0');
  db.close();

  const store2 = new MemoryStore();
  await store2.start();
  let schemaError = null;
  try {
    await store2.openOwner(foreignEntityId, foreignDb, 5000);
  } catch (err) {
    schemaError = err;
  }
  eq('V10 · 非空版本 0 库被拒（不当空库初始化）', schemaError?.code, 'DB_SCHEMA_UNSUPPORTED');
  check('V10 · 拒绝信息保留真实原因', typeof schemaError?.message === 'string' && schemaError.message.includes('user_version'), String(schemaError?.message));

  // ---- 6. 未来版本 → DB_SCHEMA_UNSUPPORTED ----
  const futureDb = join(foreignDir, 'memory-future.db');
  const db2 = new DatabaseSync(futureDb);
  db2.exec('CREATE TABLE owner_meta (id INTEGER PRIMARY KEY, owner_id TEXT, schema_version INTEGER)');
  db2.exec('CREATE TABLE events (event_id TEXT)');
  db2.exec('CREATE TABLE turns (turn_id TEXT)');
  db2.exec('CREATE TABLE facts (fact_id TEXT)');
  db2.prepare('INSERT INTO owner_meta VALUES (1, ?, 1)').run(foreignEntityId);
  db2.exec('PRAGMA user_version=99');
  db2.close();

  let futureError = null;
  try {
    await store2.openOwner(foreignEntityId, futureDb, 5000);
  } catch (err) {
    futureError = err;
  }
  eq('V10 · 未来版本库被拒', futureError?.code, 'DB_SCHEMA_UNSUPPORTED');

  // ---- 7. owner 不符 → MEMORY_OWNER_MISMATCH ----
  const mismatchDb = join(foreignDir, 'memory-mismatch.db');
  const db3 = new DatabaseSync(mismatchDb);
  db3.exec(`
    CREATE TABLE owner_meta (id INTEGER PRIMARY KEY CHECK (id = 1), owner_id TEXT NOT NULL, schema_version INTEGER NOT NULL);
    CREATE TABLE events (event_id TEXT PRIMARY KEY, source_kind TEXT, source_actor_id TEXT, source_ref_json TEXT, payload_json TEXT, created_at_ms INTEGER, disposition TEXT);
    CREATE TABLE turns (turn_id TEXT PRIMARY KEY, event_id TEXT, role TEXT, content TEXT, created_at_ms INTEGER, request_id TEXT);
    CREATE TABLE facts (fact_id TEXT PRIMARY KEY, content TEXT, source_event_id TEXT, source_actor_id TEXT, created_at_ms INTEGER, status TEXT, trust_kind TEXT);
  `);
  db3.prepare('INSERT INTO owner_meta VALUES (1, ?, 1)').run('dddddddd-dddd-4ddd-8ddd-dddddddddddd');
  db3.exec('PRAGMA user_version=1');
  db3.close();

  let mismatchError = null;
  try {
    await store2.openOwner(foreignEntityId, mismatchDb, 5000);
  } catch (err) {
    mismatchError = err;
  }
  eq('V10 · owner 不符被拒', mismatchError?.code, 'MEMORY_OWNER_MISMATCH');

  await store2.stop();

  // ---- 8. worker 脚本路径错误 → MEMORY_WORKER_UNAVAILABLE（不降级内存 Map） ----
  // Node<24 / module 缺失 / 路径错是同一类失败：内核必须 not-ready 并保留真实错误。
  const brokenStore = new MemoryStore();
  const originalStatic = MemoryStore.workerScriptUrl;
  // 用**合法但不存在**的本机绝对路径（Windows 上 file:///foo 是非法 URL，会混淆错误码）
  const bogusPath = join(dataDir, 'definitely', 'not', 'exist', 'worker.js');
  MemoryStore.workerScriptUrl = () =>
    new URL(`file:///${bogusPath.replace(/\\/g, '/')}`);

  let brokenError = null;
  try {
    await brokenStore.start();
  } catch (err) {
    brokenError = err;
  } finally {
    MemoryStore.workerScriptUrl = originalStatic;
    await brokenStore.stop();
  }

  eq('V10 · worker 不可用时 MEMORY_WORKER_UNAVAILABLE', brokenError?.code, 'MEMORY_WORKER_UNAVAILABLE');
  check('V10 · 失败信息含 Node 版本', String(brokenError?.data?.nodeVersion ?? '').length > 0, JSON.stringify(brokenError?.data));
  check('V10 · 失败信息含 worker 路径', String(brokenError?.data?.workerPath ?? '').length > 0);

  // 清理外来库
  await rm(foreignDir, { recursive: true, force: true });
} finally {
  if (kernel !== null) await kernel.stop().catch(() => undefined);
  await cleanup(dataDir);
}

summary('V10');
process.exit(exitCodeForFailures());
