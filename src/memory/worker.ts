/**
 * 单复用 memory worker —— 所有 SQLite 同步操作只在此线程执行（design.md §3.5 / companion-context-memory-design §4）。
 *
 * Schema v2：
 *   - 保留 owner_meta / events / turns（含 turn_kind）/ facts（新增可选 game_id）
 *   - 新增 episodes（共同高光回忆，salience_count 由内核客观统计）
 *   - 新增 profile_kv（按 key 覆写的动态用户与关系画像）
 *   - 新增 memory_fts（SQLite 内置 FTS5 + 纯 TS 确定性中英文 2-gram 预分词；启动自动探测，无 FTS5 自动降级）
 *   - 三表硬容量上限 FIFO 淘汰：facts 500、episodes 500、profile_kv 64（淘汰同步清理 memory_fts）
 *
 * 能力隔离原则：
 *   - 管理端仅接受 `openOwner` / `closeOwner` / `inspectOwner` / `shutdown`。
 *   - owner 端每条业务操作经由其专属 MessagePort 接收；ownerId、dbPath、
 *     DatabaseSync 实例都在 port 的闭包内，业务参数**永不**含 ownerId / entityId / path / dbPath / namespace。
 */

import { parentPort } from 'node:worker_threads';
import type { MessagePort } from 'node:worker_threads';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  ReflectionContextSliceAggregate,
  ReflectionExperimentReference,
  ReflectionMetricAggregate,
  ReflectionTrial,
  ReflectionTrialOutcome,
} from '@wisp/plugin-api';
import {
  DEFAULT_MAX_LIVE_TRIALS,
  applyTrialToExperimentReference,
} from './reflection-ref-reducer.js';
import {
  buildFts5OrQuery,
  countTokenHits,
  extractSearchTokens,
  tokenizeForIndex,
} from './tokenizer.js';

interface SqliteModule {
  DatabaseSync: new (path: string) => DatabaseSyncLike;
}

interface SqliteStatement {
  run(...params: unknown[]): { changes: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
interface DatabaseSyncLike extends SqliteDatabase {}

export const SCHEMA_VERSION = 4;
export const MAX_EPISODES = 500;
export const MAX_FACTS = 500;
export const MAX_PROFILE_KV = 64;
export const MAX_REFLECTION_EXPERIMENTS = 128;
export const MAX_REFLECTION_TRIALS = DEFAULT_MAX_LIVE_TRIALS;
export const MAX_REFLECTION_INSIGHTS = 64;
export const DEFAULT_RECENT_EPISODE_WINDOW_MS = 24 * 60 * 60 * 1000;

const REFLECTION_EXP_STATUSES: ReadonlySet<string> = new Set([
  'baseline',
  'testing',
  'proven',
  'retired',
  'crashed',
]);
const REFLECTION_TRIAL_OUTCOMES: ReadonlySet<string> = new Set([
  'success',
  'partial',
  'failure',
  'died',
  'timeout',
  'crashed',
]);
const REFLECTION_INSIGHT_KINDS: ReadonlySet<string> = new Set([
  'strategy',
  'habit',
  'social',
  'boundary',
]);

const PROFILE_KEY_RE = /^[a-z0-9_.-]{2,48}$/;
const PROFILE_CATEGORIES: ReadonlySet<string> = new Set([
  'preference',
  'play_style',
  'schedule',
  'taboo',
  'relationship',
]);
const TRUST_KINDS: ReadonlySet<string> = new Set([
  'user_statement',
  'self_observation',
  'peer_statement',
]);

interface OwnerConnection {
  readonly db: SqliteDatabase;
  readonly fts5Enabled: boolean;
  readonly insertEvent: SqliteStatement;
  readonly insertTurn: SqliteStatement;
  readonly insertFact: SqliteStatement;
  readonly insertEpisode: SqliteStatement;
  readonly upsertProfile: SqliteStatement;
  readonly selectRecent: SqliteStatement;
  readonly selectRecentByKinds: Map<string, SqliteStatement>;
  readonly searchFacts: SqliteStatement;
  readonly retractFact: SqliteStatement;
  readonly retractEpisode: SqliteStatement;
  readonly retractProfile: SqliteStatement;
  readonly listFacts: SqliteStatement;
  readonly listEpisodes: SqliteStatement;
  readonly listProfile: SqliteStatement;
  readonly countRows: SqliteStatement;
  readonly hasEvent: SqliteStatement;
  readonly insertFts: SqliteStatement | null;
  readonly deleteFts: SqliteStatement | null;
  readonly port: MessagePort;
  readonly ownerId: string;
  readonly dbPath: string;
}

const owners = new Map<string, OwnerConnection>();
let sqlite: SqliteModule | null = null;
let fts5Available = false;
let shuttingDown = false;

function send(msg: unknown, port: MessagePort = parentPort as MessagePort): void {
  port.postMessage(msg);
}

// ---------------------------------------------------------------------------
// 启动与探针
// ---------------------------------------------------------------------------

async function boot(): Promise<void> {
  try {
    const mod = (await import('node:sqlite')) as unknown as SqliteModule;
    sqlite = mod;
  } catch (err: unknown) {
    send({
      type: 'failed',
      code: 'MEMORY_WORKER_UNAVAILABLE',
      message: `无法加载 node:sqlite：${err instanceof Error ? err.message : String(err)}`,
      nodeVersion: process.version,
      workerPath: import.meta.url,
    });
    return;
  }

  // 在 worker 线程内创建临时探针库，验证 open / write / read / close 与 FTS5 可用性
  const probeDir = mkdtempSync(join(tmpdir(), 'wisp-sqlite-probe-'));
  const probePath = join(probeDir, 'probe.db');
  let sqliteVersion = 'unknown';
  let probeRows = 0;
  fts5Available = false;

  try {
    const db = new sqlite.DatabaseSync(probePath) as unknown as SqliteDatabase;
    try {
      db.exec('PRAGMA journal_mode=WAL');
      db.exec('CREATE TABLE probe (id INTEGER PRIMARY KEY, v TEXT NOT NULL)');
      db.prepare('INSERT INTO probe (v) VALUES (?)').run('ok');
      const row = db.prepare('SELECT v FROM probe WHERE id=1').get() as
        | { v?: unknown }
        | undefined;
      if (row === undefined || row.v !== 'ok') throw new Error('探针读取结果不符');
      const verRow = db.prepare('SELECT sqlite_version() AS v').get() as
        | { v?: unknown }
        | undefined;
      if (typeof verRow?.v === 'string') sqliteVersion = verRow.v;
      const countRow = db.prepare('SELECT COUNT(*) AS n FROM probe').get() as
        | { n?: unknown }
        | undefined;
      probeRows = typeof countRow?.n === 'number' ? countRow.n : Number(countRow?.n ?? 0);

      // FTS5 可用性显式探测；若运行环境未编入 FTS5，自动降级而不阻塞启动
      if (process.env['WISP_MEMORY_DISABLE_FTS5'] !== '1') {
        try {
          db.exec(
            'CREATE VIRTUAL TABLE probe_fts USING fts5(k UNINDEXED, body)',
          );
          db.prepare('INSERT INTO probe_fts (k, body) VALUES (?, ?)').run(
            'p1',
            tokenizeForIndex('记忆 检索 hello'),
          );
          const ftsRow = db
            .prepare(
              'SELECT k, bm25(probe_fts) AS r FROM probe_fts WHERE probe_fts MATCH ? LIMIT 1',
            )
            .get('"记忆"') as { k?: unknown } | undefined;
          fts5Available = ftsRow?.k === 'p1';
        } catch {
          fts5Available = false;
        }
      }
    } finally {
      try {
        db.close();
      } catch {
        /* 已关闭 */
      }
    }
  } catch (err: unknown) {
    send({
      type: 'failed',
      code: 'MEMORY_WORKER_UNAVAILABLE',
      message: `SQLite 探针失败：${err instanceof Error ? err.message : String(err)}`,
      nodeVersion: process.version,
      workerPath: import.meta.url,
    });
    return;
  } finally {
    try {
      rmSync(probeDir, { recursive: true, force: true });
    } catch {
      /* 探针目录清理失败不影响结果 */
    }
  }

  send({
    type: 'ready',
    nodeVersion: process.version,
    isMainThread: false,
    threadId: (await import('node:worker_threads')).threadId,
    sqliteVersion,
    probeRows,
    fts5Available,
    workerPath: import.meta.url,
  });
}

// ---------------------------------------------------------------------------
// 管理消息
// ---------------------------------------------------------------------------

parentPort?.on('message', (msg: unknown) => {
  void handleManagement(msg);
});

async function handleManagement(msg: unknown): Promise<void> {
  if (typeof msg !== 'object' || msg === null) return;
  const type = (msg as { type?: unknown }).type;

  if (type === 'openOwner') {
    const ownerId = (msg as { ownerId?: unknown }).ownerId;
    const dbPath = (msg as { dbPath?: unknown }).dbPath;
    const port = (msg as { port?: unknown }).port;
    if (typeof ownerId !== 'string' || typeof dbPath !== 'string' || port === undefined) {
      return;
    }
    try {
      openOwner(ownerId, dbPath, port as MessagePort);
    } catch (err: unknown) {
      (port as MessagePort).postMessage({
        type: 'openFailed',
        code: errorCodeOf(err),
        message: err instanceof Error ? err.message : String(err),
      });
      (port as MessagePort).close();
    }
    return;
  }

  if (type === 'closeOwner') {
    const ownerId = (msg as { ownerId?: unknown }).ownerId;
    const requestId = (msg as { requestId?: unknown }).requestId;
    if (typeof ownerId === 'string') {
      closeOwner(ownerId);
    }
    if (typeof requestId === 'string') {
      send({ type: 'mgmtReply', requestId, ok: true, result: { closed: true } });
    }
    return;
  }

  if (type === 'probeOwner') {
    const ownerId = (msg as { ownerId?: unknown }).ownerId;
    const port = (msg as { port?: unknown }).port as MessagePort | undefined;
    if (typeof ownerId !== 'string' || port === undefined) return;
    const conn = owners.get(ownerId);
    if (conn === undefined) {
      send(
        {
          type: 'probeResult',
          ok: false,
          code: 'ENTITY_UNAVAILABLE',
          message: `owner 未打开：${ownerId}`,
        },
        port,
      );
      port.close();
      return;
    }
    try {
      const userVersion = conn.db.prepare('PRAGMA user_version').get() as
        | { user_version?: unknown }
        | undefined;
      const ownerRow = conn.db.prepare('SELECT owner_id FROM owner_meta LIMIT 1').get() as
        | { owner_id?: unknown }
        | undefined;
      const counts: Record<string, number> = {};
      for (const t of [
        'events',
        'turns',
        'facts',
        'episodes',
        'profile_kv',
        'reflection_experiments',
        'reflection_trials',
        'reflection_experiment_refs',
        'reflection_insights',
      ]) {
        const row = conn.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as
          | { n?: unknown }
          | undefined;
        counts[t] = Number(row?.n ?? 0);
      }
      let ftsCount = 0;
      if (conn.fts5Enabled) {
        const fRow = conn.db.prepare('SELECT COUNT(*) AS n FROM memory_fts').get() as
          | { n?: unknown }
          | undefined;
        ftsCount = Number(fRow?.n ?? 0);
      }
      send(
        {
          type: 'probeResult',
          ok: true,
          ownerId: conn.ownerId,
          threadId: workerThreadId,
          dbPath: conn.dbPath,
          userVersion: Number(userVersion?.user_version ?? -1),
          ownerInDb: String(ownerRow?.owner_id ?? ''),
          fts5Enabled: conn.fts5Enabled,
          ftsCount,
          counts,
        },
        port,
      );
    } catch (err: unknown) {
      send(
        {
          type: 'probeResult',
          ok: false,
          code: errorCodeOf(err),
          message: err instanceof Error ? err.message : String(err),
        },
        port,
      );
    } finally {
      port.close();
    }
    return;
  }

  if (type === 'shutdown') {
    shuttingDown = true;
    for (const id of [...owners.keys()]) {
      closeOwner(id);
    }
    send({ type: 'shutdownAck' });
    process.exit(0);
  }
}

let workerThreadId = -1;
void import('node:worker_threads').then((m) => {
  workerThreadId = m.threadId;
});

// ---------------------------------------------------------------------------
// owner 连接与 Schema v2 迁移
// ---------------------------------------------------------------------------

function safeRollback(db: SqliteDatabase): void {
  try {
    db.exec('ROLLBACK');
  } catch {
    /* 已自动回滚时不掩盖原始错误 */
  }
}

// ---------------------------------------------------------------------------
// list 操作的共用辅助
// ---------------------------------------------------------------------------

/** `list*` 的条数上限。默认 200，硬上限 500（与 `MAX_EPISODES` 一致）。 */
const LIST_DEFAULT_LIMIT = 200;
const LIST_MAX_LIMIT = 500;

/**
 * 归一化 `limit`。
 *
 * 不接受 0 或负数：`LIMIT 0` 会静默返回空列表，看起来像「没有记忆」，
 * 而用户的意图显然是「给我看」而不是「给我看 0 条」。
 */
function clampLimit(raw: unknown): number {
  if (raw === undefined || raw === null) return LIST_DEFAULT_LIMIT;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
    throw new MemoryError('INVALID_PARAMS', 'limit 必须是正整数');
  }
  return Math.min(raw, LIST_MAX_LIMIT);
}

/** 取出可选的整数字段；脏值一律 null，不编造。 */
function optionalInt(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) ? v : null;
}

/** 取出可选的字符串字段；空串按 null 处理（DB 里空串与 NULL 语义相同）。 */
function optionalStr(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

function mapProfileRow(row: Record<string, unknown>): Record<string, unknown> {
  return {
    profileKey: String(row['profile_key'] ?? ''),
    category: String(row['category'] ?? ''),
    valueText: String(row['value_text'] ?? ''),
    trustKind: optionalStr(row['trust_kind']),
    updatedAtMs: optionalInt(row['updated_at_ms']),
    sourceEventId: optionalStr(row['source_event_id']),
  };
}

function hasFtsTable(db: SqliteDatabase): boolean {
  const row = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='memory_fts' LIMIT 1",
    )
    .get() as { name?: unknown } | undefined;
  return row?.name === 'memory_fts';
}

function openOwner(ownerId: string, dbPath: string, port: MessagePort): void {
  if (sqlite === null) throw new Error('sqlite 尚未就绪');
  if (owners.has(ownerId)) {
    closeOwner(ownerId);
  }
  const db = new sqlite.DatabaseSync(dbPath) as unknown as SqliteDatabase;
  let conn: OwnerConnection;
  try {
    db.exec('PRAGMA journal_mode=WAL');
    db.exec('PRAGMA synchronous=FULL');
    db.exec('PRAGMA foreign_keys=ON');
    db.exec('PRAGMA busy_timeout=5000');

    const fts5Enabled = ensureSchema(db, ownerId);

    conn = {
      db,
      fts5Enabled,
      port,
      ownerId,
      dbPath,
      insertEvent: db.prepare(
        `INSERT INTO events (event_id, source_kind, source_actor_id, source_ref_json, payload_json, created_at_ms, disposition)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ),
      insertTurn: db.prepare(
        `INSERT INTO turns (turn_id, event_id, role, content, created_at_ms, request_id, turn_kind)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ),
      insertFact: db.prepare(
        `INSERT INTO facts (fact_id, content, source_event_id, source_actor_id, created_at_ms, status, trust_kind, game_id)
         VALUES (?, ?, ?, ?, ?, 'valid', ?, ?)`,
      ),
      insertEpisode: db.prepare(
        `INSERT OR IGNORE INTO episodes (
           episode_id, summary, game_id, world_label, session_id,
           source_event_ids_json, salience_count, emotion_tag, created_at_ms, status
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'valid')`,
      ),
      upsertProfile: db.prepare(
        `INSERT INTO profile_kv (
           profile_key, category, value_text, source_event_id, trust_kind, updated_at_ms, status
         ) VALUES (?, ?, ?, ?, ?, ?, 'valid')
         ON CONFLICT(profile_key) DO UPDATE SET
           category = excluded.category,
           value_text = excluded.value_text,
           source_event_id = excluded.source_event_id,
           trust_kind = excluded.trust_kind,
           updated_at_ms = excluded.updated_at_ms,
           -- 已撤回的画像不能被后续提炼复活。
           --
           -- 早先这里无条件写 status valid：用户点「忘掉」之后，
           -- 下一轮提炼只要再出现同一个 profile_key，这条就原地变回有效 ——
           -- 撤回退化成「下次再说」，用户会认为遗忘功能根本没生效。
           --
           -- 现在的语义：内容照常更新（提炼仍可改进描述），但状态保持
           -- retracted。没有「恢复」入口是刻意的 —— 要让伙伴重新记住，
           -- 用户再提一次即可，那会是一个新的 profile_key 或新的信任来源。
           status = CASE
             WHEN profile_kv.status = 'retracted' THEN 'retracted'
             ELSE 'valid'
           END`,
      ),
      selectRecent: db.prepare(
        `SELECT rowid AS seq, turn_id, event_id, role, content, created_at_ms, request_id, turn_kind
         FROM turns WHERE turn_kind = 'chat' ORDER BY created_at_ms DESC, rowid DESC LIMIT ?`,
      ),
      selectRecentByKinds: new Map<string, SqliteStatement>(),
      searchFacts: db.prepare(
        `SELECT fact_id, content, source_event_id, source_actor_id, created_at_ms, status, trust_kind, game_id
         FROM facts WHERE status = 'valid' AND content LIKE ? ESCAPE '\\'
         ORDER BY created_at_ms DESC, rowid DESC LIMIT ?`,
      ),
      retractFact: db.prepare(
        "UPDATE facts SET status = 'retracted' WHERE fact_id = ? AND status = 'valid'",
      ),
      // 三张表的撤回走同一语义：只有 `valid` 能变 `retracted`，幂等。
      // 早先只有 `retractFact` —— `episodes` / `profile_kv` 的 `status` 列
      // 一直存在却没有任何代码路径能写它，用户无法让伙伴忘掉记错的事。
      retractEpisode: db.prepare(
        "UPDATE episodes SET status = 'retracted' WHERE episode_id = ? AND status = 'valid'",
      ),
      retractProfile: db.prepare(
        "UPDATE profile_kv SET status = 'retracted' WHERE profile_key = ? AND status = 'valid'",
      ),
      // 三条 list 都**只回有效行**（`status = 'valid'`）：
      // 界面上要展示的是「伙伴现在记得什么」，已撤回的对用户没有意义，
      // 把它们列出来只会让用户以为遗忘失败了。
      //
      // 上限由调用方传 `limit`，SQL 里再 `LIMIT ?` 兜一层 ——
      // 记忆表可能有 500 条 episodes，一次全发给渲染进程是没必要的。
      listFacts: db.prepare(
        `SELECT fact_id, content, source_event_id, created_at_ms, trust_kind, game_id
         FROM facts WHERE status = 'valid'
         ORDER BY created_at_ms DESC, rowid DESC LIMIT ?`,
      ),
      listEpisodes: db.prepare(
        `SELECT episode_id, summary, game_id, world_label, session_id,
                salience_count, emotion_tag, created_at_ms
         FROM episodes WHERE status = 'valid'
         ORDER BY created_at_ms DESC, rowid DESC LIMIT ?`,
      ),
      listProfile: db.prepare(
        `SELECT profile_key, category, value_text, source_event_id, trust_kind, updated_at_ms
         FROM profile_kv WHERE status = 'valid'
         ORDER BY updated_at_ms DESC, rowid DESC LIMIT ?`,
      ),
      countRows: db.prepare('SELECT COUNT(*) AS n FROM facts'),
      hasEvent: db.prepare('SELECT 1 AS ok FROM events WHERE event_id = ? LIMIT 1'),
      insertFts: fts5Enabled
        ? db.prepare(
            'INSERT INTO memory_fts (item_kind, item_id, content_tokens) VALUES (?, ?, ?)',
          )
        : null,
      deleteFts: fts5Enabled
        ? db.prepare('DELETE FROM memory_fts WHERE item_kind = ? AND item_id = ?')
        : null,
    };
  } catch (err: unknown) {
    try {
      db.close();
    } catch {
      /* 打开失败时的清理不掩盖原始异常 */
    }
    throw err;
  }

  owners.set(ownerId, conn);

  port.on('message', (msg: unknown) => {
    void handleOwnerOperation(conn, msg);
  });
  port.start();

  send({ type: 'opened', ownerId }, port);
}

const V2_EPISODES_AND_PROFILE_DDL = `
  CREATE TABLE IF NOT EXISTS episodes (
    episode_id TEXT PRIMARY KEY,
    summary TEXT NOT NULL,
    game_id TEXT,
    world_label TEXT,
    session_id TEXT NOT NULL,
    source_event_ids_json TEXT NOT NULL,
    salience_count INTEGER NOT NULL DEFAULT 0 CHECK (salience_count >= 0),
    emotion_tag TEXT,
    created_at_ms INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'retracted'))
  );
  CREATE INDEX IF NOT EXISTS idx_episodes_created ON episodes(created_at_ms DESC);
  CREATE INDEX IF NOT EXISTS idx_episodes_session ON episodes(session_id);

  CREATE TABLE IF NOT EXISTS profile_kv (
    profile_key TEXT PRIMARY KEY,
    category TEXT NOT NULL CHECK (category IN ('preference', 'play_style', 'schedule', 'taboo', 'relationship')),
    value_text TEXT NOT NULL,
    source_event_id TEXT NOT NULL REFERENCES events(event_id),
    trust_kind TEXT NOT NULL CHECK (trust_kind IN ('user_statement', 'self_observation', 'peer_statement')),
    updated_at_ms INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'retracted'))
  );
  CREATE INDEX IF NOT EXISTS idx_profile_category_updated ON profile_kv(category, updated_at_ms DESC);
`;

const MEMORY_FTS_DDL = `
  CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
    item_kind UNINDEXED,
    item_id UNINDEXED,
    content_tokens
  );
`;

const V3_REFLECTION_DDL = `
  CREATE TABLE IF NOT EXISTS reflection_experiments (
    exp_id TEXT PRIMARY KEY,
    domain TEXT NOT NULL,
    slot TEXT NOT NULL,
    name TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version >= 0),
    matcher_json TEXT NOT NULL,
    specificity INTEGER NOT NULL DEFAULT 0 CHECK (specificity >= 0),
    artifact_ref TEXT,
    rationale TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('baseline', 'testing', 'proven', 'retired', 'crashed')),
    min_trials INTEGER NOT NULL DEFAULT 10 CHECK (min_trials >= 1),
    plugin_version TEXT,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_refl_exp_domain_slot
    ON reflection_experiments(domain, slot, status, specificity DESC);

  CREATE TABLE IF NOT EXISTS reflection_trials (
    trial_id TEXT PRIMARY KEY,
    exp_id TEXT NOT NULL,
    domain TEXT NOT NULL,
    slot TEXT NOT NULL,
    context_json TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('success', 'partial', 'failure', 'died', 'timeout', 'crashed')),
    metrics_json TEXT NOT NULL,
    timeline_text TEXT NOT NULL DEFAULT '',
    plugin_version TEXT,
    recorded_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_refl_trials_exp
    ON reflection_trials(exp_id, recorded_at_ms DESC);
  CREATE INDEX IF NOT EXISTS idx_refl_trials_domain_slot
    ON reflection_trials(domain, slot, recorded_at_ms DESC);

  CREATE TABLE IF NOT EXISTS reflection_insights (
    insight_id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('strategy', 'habit', 'social', 'boundary')),
    situation TEXT NOT NULL,
    content TEXT NOT NULL,
    plugin_version TEXT,
    source_event_ids_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'retired')),
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_refl_insights_scope
    ON reflection_insights(scope, status, updated_at_ms DESC);
`;

const V4_REFLECTION_REFS_DDL = `
  CREATE TABLE IF NOT EXISTS reflection_experiment_refs (
    exp_id TEXT PRIMARY KEY,
    domain TEXT NOT NULL,
    slot TEXT NOT NULL,
    total_trials INTEGER NOT NULL DEFAULT 0 CHECK (total_trials >= 0),
    outcome_counts_json TEXT NOT NULL,
    metric_stats_json TEXT NOT NULL,
    context_slices_json TEXT NOT NULL,
    ref_samples_json TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_refl_exp_refs_domain_slot
    ON reflection_experiment_refs(domain, slot, updated_at_ms DESC);
`;

function mapReflectionExperimentRefRow(r: Record<string, unknown>): ReflectionExperimentReference {
  const outcomeCounts = safeJsonParseObject(r['outcome_counts_json']) as unknown as Readonly<
    Record<ReflectionTrialOutcome, number>
  >;
  const metrics = safeJsonParseObject(r['metric_stats_json']) as unknown as Readonly<
    Record<string, ReflectionMetricAggregate>
  >;
  let contextSlices: readonly ReflectionContextSliceAggregate[] = [];
  try {
    const parsed = JSON.parse(String(r['context_slices_json'] ?? '[]'));
    if (Array.isArray(parsed)) contextSlices = parsed as ReflectionContextSliceAggregate[];
  } catch {
    contextSlices = [];
  }
  let referenceTrials: readonly ReflectionTrial[] = [];
  try {
    const parsed = JSON.parse(String(r['ref_samples_json'] ?? '[]'));
    if (Array.isArray(parsed)) referenceTrials = parsed as ReflectionTrial[];
  } catch {
    referenceTrials = [];
  }
  return {
    expId: String(r['exp_id']),
    domain: String(r['domain']),
    slot: String(r['slot']),
    totalTrials: Number(r['total_trials'] ?? 0),
    outcomeCounts,
    metrics,
    contextSlices,
    referenceTrials,
    updatedAtMs: Number(r['updated_at_ms'] ?? 0),
  };
}

function upsertReflectionExperimentRefRow(
  db: SqliteDatabase,
  ref: ReflectionExperimentReference,
): void {
  db.prepare(
    `INSERT INTO reflection_experiment_refs (
       exp_id, domain, slot, total_trials, outcome_counts_json,
       metric_stats_json, context_slices_json, ref_samples_json, updated_at_ms
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(exp_id) DO UPDATE SET
       domain = excluded.domain,
       slot = excluded.slot,
       total_trials = excluded.total_trials,
       outcome_counts_json = excluded.outcome_counts_json,
       metric_stats_json = excluded.metric_stats_json,
       context_slices_json = excluded.context_slices_json,
       ref_samples_json = excluded.ref_samples_json,
       updated_at_ms = excluded.updated_at_ms`,
  ).run(
    ref.expId,
    ref.domain,
    ref.slot,
    ref.totalTrials,
    JSON.stringify(ref.outcomeCounts),
    JSON.stringify(ref.metrics),
    JSON.stringify(ref.contextSlices),
    JSON.stringify(ref.referenceTrials),
    ref.updatedAtMs,
  );
}

function backfillReflectionExperimentRefs(db: SqliteDatabase): void {
  const rows = db
    .prepare('SELECT * FROM reflection_trials ORDER BY recorded_at_ms ASC, rowid ASC')
    .all() as Array<Record<string, unknown>>;
  const byExp = new Map<string, ReflectionExperimentReference>();
  for (const r of rows) {
    const trial = mapReflectionTrialRow(r) as unknown as ReflectionTrial;
    const prev = byExp.get(trial.expId) ?? null;
    byExp.set(trial.expId, applyTrialToExperimentReference(prev, trial));
  }
  for (const ref of byExp.values()) {
    upsertReflectionExperimentRefRow(db, ref);
  }
}

function collectExpectedFtsEntries(db: SqliteDatabase): Map<string, string> {
  const expected = new Map<string, string>();
  const validFacts = db
    .prepare("SELECT fact_id, content FROM facts WHERE status = 'valid'")
    .all() as Array<{ fact_id?: unknown; content?: unknown }>;
  for (const row of validFacts) {
    const id = String(row.fact_id ?? '');
    const tokens = tokenizeForIndex(String(row.content ?? ''));
    if (id !== '' && tokens !== '') expected.set(`fact:${id}`, tokens);
  }
  const validEps = db
    .prepare("SELECT episode_id, summary, emotion_tag FROM episodes WHERE status = 'valid'")
    .all() as Array<{ episode_id?: unknown; summary?: unknown; emotion_tag?: unknown }>;
  for (const row of validEps) {
    const id = String(row.episode_id ?? '');
    const text = `${String(row.summary ?? '')} ${typeof row.emotion_tag === 'string' ? row.emotion_tag : ''}`;
    const tokens = tokenizeForIndex(text);
    if (id !== '' && tokens !== '') expected.set(`episode:${id}`, tokens);
  }
  const validProf = db
    .prepare("SELECT profile_key, category, value_text FROM profile_kv WHERE status = 'valid'")
    .all() as Array<{ profile_key?: unknown; category?: unknown; value_text?: unknown }>;
  for (const row of validProf) {
    const id = String(row.profile_key ?? '');
    const tokens = tokenizeForIndex(`${String(row.category ?? '')} ${String(row.value_text ?? '')}`);
    if (id !== '' && tokens !== '') expected.set(`profile:${id}`, tokens);
  }
  const validInsights = db
    .prepare("SELECT insight_id, situation, content FROM reflection_insights WHERE status = 'valid'")
    .all() as Array<{ insight_id?: unknown; situation?: unknown; content?: unknown }>;
  for (const row of validInsights) {
    const id = String(row.insight_id ?? '');
    const tokens = tokenizeForIndex(`${String(row.situation ?? '')} ${String(row.content ?? '')}`);
    if (id !== '' && tokens !== '') expected.set(`insight:${id}`, tokens);
  }
  return expected;
}

function backfillFts(db: SqliteDatabase): void {
  const ins = db.prepare(
    'INSERT INTO memory_fts (item_kind, item_id, content_tokens) VALUES (?, ?, ?)',
  );
  for (const [compound, tokens] of collectExpectedFtsEntries(db)) {
    const sepIdx = compound.indexOf(':');
    const itemKind = compound.slice(0, sepIdx);
    const itemId = compound.slice(sepIdx + 1);
    ins.run(itemKind, itemId, tokens);
  }
}

/**
 * 校验并按需将 v1 存量库事务迁移至 Schema v2。
 * 返回本连接是否启用 FTS5。
 */
function ensureSchema(db: SqliteDatabase, ownerId: string): boolean {
  const versionRow = db.prepare('PRAGMA user_version').get() as
    | { user_version?: unknown }
    | undefined;
  const userVersion = Number(versionRow?.user_version ?? 0);

  const tableRow = db
    .prepare(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    )
    .get() as { n?: unknown } | undefined;
  const tableCount = Number(tableRow?.n ?? 0);

  if (userVersion === 0 && tableCount === 0) {
    // 全新零版本空库：直接初始化 Schema v2
    db.exec('BEGIN');
    try {
      db.exec(`
        CREATE TABLE owner_meta (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          owner_id TEXT NOT NULL,
          schema_version INTEGER NOT NULL
        );
        CREATE TABLE events (
          event_id TEXT PRIMARY KEY,
          source_kind TEXT NOT NULL,
          source_actor_id TEXT,
          source_ref_json TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          disposition TEXT NOT NULL
        );
        CREATE TABLE turns (
          turn_id TEXT PRIMARY KEY,
          event_id TEXT NOT NULL REFERENCES events(event_id),
          role TEXT NOT NULL CHECK (role IN ('user','assistant')),
          content TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          request_id TEXT,
          turn_kind TEXT NOT NULL DEFAULT 'chat' CHECK (turn_kind IN ('chat','body_event','play_event'))
        );
        CREATE TABLE facts (
          fact_id TEXT PRIMARY KEY,
          content TEXT NOT NULL,
          source_event_id TEXT NOT NULL REFERENCES events(event_id),
          source_actor_id TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('valid','corrected','retracted')),
          trust_kind TEXT NOT NULL CHECK (trust_kind IN ('user_statement','self_observation','peer_statement')),
          game_id TEXT
        );
        CREATE INDEX idx_turns_created ON turns(created_at_ms);
        CREATE INDEX idx_turns_kind_created ON turns(turn_kind, created_at_ms);
        CREATE INDEX idx_facts_created ON facts(created_at_ms);
        ${V2_EPISODES_AND_PROFILE_DDL}
        ${V3_REFLECTION_DDL}
        ${V4_REFLECTION_REFS_DDL}
      `);
      if (fts5Available) {
        db.exec(MEMORY_FTS_DDL);
      }
      db.prepare('INSERT INTO owner_meta (id, owner_id, schema_version) VALUES (1, ?, ?)').run(
        ownerId,
        SCHEMA_VERSION,
      );
      db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
      db.exec('COMMIT');
    } catch (err: unknown) {
      safeRollback(db);
      throw err;
    }
    return fts5Available && hasFtsTable(db);
  }

  // 非空库 user_version 必须是 1 / 2 / 3 / 4；0 或 >4 一律 fail-closed 拒载
  if (userVersion !== 1 && userVersion !== 2 && userVersion !== 3 && userVersion !== SCHEMA_VERSION) {
    throw new MemoryError(
      'DB_SCHEMA_UNSUPPORTED',
      `memory.db user_version=${userVersion}，当前仅支持 1–${SCHEMA_VERSION}`,
    );
  }

  // 先核对 owner_meta，防止在跨实体错绑的库上执行迁移
  let ownerRow: { owner_id?: unknown } | undefined;
  try {
    ownerRow = db.prepare('SELECT owner_id FROM owner_meta LIMIT 1').get() as
      | { owner_id?: unknown }
      | undefined;
  } catch {
    throw new MemoryError('DB_SCHEMA_UNSUPPORTED', 'memory.db 缺 owner_meta');
  }
  if (ownerRow === undefined) {
    throw new MemoryError('DB_SCHEMA_UNSUPPORTED', 'memory.db 缺 owner_meta');
  }
  if (String(ownerRow.owner_id) !== ownerId) {
    throw new MemoryError(
      'MEMORY_OWNER_MISMATCH',
      `memory.db owner 不符：库内 ${String(ownerRow.owner_id)}，期望 ${ownerId}`,
    );
  }

  if (userVersion === 1) {
    // 事务原地迁移 v1 → v2（兼容纯 v1 与已含 turns.turn_kind 的 A1 库）
    const turnCols = db.prepare('PRAGMA table_info(turns)').all() as Array<{ name?: unknown }>;
    const factCols = db.prepare('PRAGMA table_info(facts)').all() as Array<{ name?: unknown }>;
    if (turnCols.length === 0 || factCols.length === 0) {
      throw new MemoryError('DB_SCHEMA_UNSUPPORTED', 'memory.db 缺少核心表 turns/facts');
    }

    db.exec('BEGIN');
    try {
      if (!turnCols.some((c) => c.name === 'turn_kind')) {
        db.exec(
          "ALTER TABLE turns ADD COLUMN turn_kind TEXT NOT NULL DEFAULT 'chat' CHECK (turn_kind IN ('chat','body_event','play_event'))",
        );
      }
      db.exec(
        'CREATE INDEX IF NOT EXISTS idx_turns_kind_created ON turns(turn_kind, created_at_ms)',
      );
      if (!factCols.some((c) => c.name === 'game_id')) {
        db.exec('ALTER TABLE facts ADD COLUMN game_id TEXT');
      }
      db.exec(V2_EPISODES_AND_PROFILE_DDL);
      db.exec(V3_REFLECTION_DDL);
      db.exec(V4_REFLECTION_REFS_DDL);
      if (fts5Available) {
        db.exec(MEMORY_FTS_DDL);
        db.exec('DELETE FROM memory_fts');
        backfillFts(db);
      }
      db.prepare('UPDATE owner_meta SET schema_version = ? WHERE id = 1').run(SCHEMA_VERSION);
      db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
      db.exec('COMMIT');
    } catch (err: unknown) {
      safeRollback(db);
      throw err;
    }
    return fts5Available && hasFtsTable(db);
  }

  if (userVersion === 2) {
    // 事务原地迁移 v2 → v4：新增反思策略/战报/对照参考/心得四表
    db.exec('BEGIN');
    try {
      db.exec(V3_REFLECTION_DDL);
      db.exec(V4_REFLECTION_REFS_DDL);
      db.prepare('UPDATE owner_meta SET schema_version = ? WHERE id = 1').run(SCHEMA_VERSION);
      db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
      db.exec('COMMIT');
    } catch (err: unknown) {
      safeRollback(db);
      throw err;
    }
  }

  if (userVersion === 3) {
    // 事务原地迁移 v3 → v4：新增层 2 特定策略对照参考表，并从既有 trial 回填对照汇总
    db.exec('BEGIN');
    try {
      db.exec(V4_REFLECTION_REFS_DDL);
      backfillReflectionExperimentRefs(db);
      db.prepare('UPDATE owner_meta SET schema_version = ? WHERE id = 1').run(SCHEMA_VERSION);
      db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
      db.exec('COMMIT');
    } catch (err: unknown) {
      safeRollback(db);
      throw err;
    }
  }

  // 已升级至 v3：若当前环境支持 FTS5，确保 memory_fts 存在且与主表一致（兼容禁用 FTS5 后重新启用）
  if (fts5Available) {
    if (!hasFtsTable(db)) {
      db.exec('BEGIN');
      try {
        db.exec(MEMORY_FTS_DDL);
        backfillFts(db);
        db.exec('COMMIT');
      } catch (err: unknown) {
        safeRollback(db);
        throw err;
      }
    } else {
      reconcileFtsOnOpen(db);
    }
  }
  return fts5Available && hasFtsTable(db);
}

/** 启动打开库时核对 memory_fts 与有效主表记录是否一致，若有偏差（如禁用 FTS5 期间写入过）则事务重建。 */
function reconcileFtsOnOpen(db: SqliteDatabase): void {
  const expected = collectExpectedFtsEntries(db);

  const actualRows = db
    .prepare('SELECT item_kind, item_id, content_tokens FROM memory_fts')
    .all() as Array<{ item_kind?: unknown; item_id?: unknown; content_tokens?: unknown }>;

  let mismatch = actualRows.length !== expected.size;
  if (!mismatch) {
    const seenActual = new Set<string>();
    for (const r of actualRows) {
      const k = `${String(r.item_kind ?? '')}:${String(r.item_id ?? '')}`;
      if (seenActual.has(k) || expected.get(k) !== String(r.content_tokens ?? '')) {
        mismatch = true;
        break;
      }
      seenActual.add(k);
    }
  }
  if (!mismatch) return;

  db.exec('BEGIN');
  try {
    db.exec('DELETE FROM memory_fts');
    backfillFts(db);
    db.exec('COMMIT');
  } catch (err: unknown) {
    safeRollback(db);
    throw err;
  }
}

function closeOwner(ownerId: string): void {
  const conn = owners.get(ownerId);
  if (conn === undefined) return;
  owners.delete(ownerId);
  try {
    conn.port.postMessage({ type: 'revoked' });
    conn.port.close();
  } catch {
    /* 端口已关闭 */
  }
  try {
    conn.db.close();
  } catch {
    /* 已关闭 */
  }
}

// ---------------------------------------------------------------------------
// owner 业务操作
// ---------------------------------------------------------------------------

interface OpMessage {
  readonly requestId: string;
  readonly method: string;
  readonly args: unknown;
}

async function handleOwnerOperation(conn: OwnerConnection, msg: unknown): Promise<void> {
  if (shuttingDown) return;
  if (typeof msg !== 'object' || msg === null) return;
  const m = msg as Partial<OpMessage>;
  if (typeof m.requestId !== 'string') return;

  const requestId = m.requestId;
  try {
    const result = dispatch(conn, m.method, m.args);
    conn.port.postMessage({ requestId, ok: true, result });
  } catch (err: unknown) {
    conn.port.postMessage({
      requestId,
      ok: false,
      code: errorCodeOf(err),
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

class MemoryError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function evictOverflowFacts(conn: OwnerConnection): void {
  const row = conn.db.prepare('SELECT COUNT(*) AS n FROM facts').get() as
    | { n?: unknown }
    | undefined;
  const excess = Number(row?.n ?? 0) - MAX_FACTS;
  if (excess <= 0) return;
  const victims = conn.db
    .prepare('SELECT fact_id FROM facts ORDER BY created_at_ms ASC, rowid ASC LIMIT ?')
    .all(excess) as Array<{ fact_id?: unknown }>;
  const delFact = conn.db.prepare('DELETE FROM facts WHERE fact_id = ?');
  for (const v of victims) {
    const id = String(v.fact_id ?? '');
    if (id === '') continue;
    delFact.run(id);
    conn.deleteFts?.run('fact', id);
  }
}

function evictOverflowEpisodes(conn: OwnerConnection): void {
  const row = conn.db.prepare('SELECT COUNT(*) AS n FROM episodes').get() as
    | { n?: unknown }
    | undefined;
  const excess = Number(row?.n ?? 0) - MAX_EPISODES;
  if (excess <= 0) return;
  const victims = conn.db
    .prepare('SELECT episode_id FROM episodes ORDER BY created_at_ms ASC, rowid ASC LIMIT ?')
    .all(excess) as Array<{ episode_id?: unknown }>;
  const delEp = conn.db.prepare('DELETE FROM episodes WHERE episode_id = ?');
  for (const v of victims) {
    const id = String(v.episode_id ?? '');
    if (id === '') continue;
    delEp.run(id);
    conn.deleteFts?.run('episode', id);
  }
}

function evictOverflowProfile(conn: OwnerConnection): void {
  const row = conn.db.prepare('SELECT COUNT(*) AS n FROM profile_kv').get() as
    | { n?: unknown }
    | undefined;
  const excess = Number(row?.n ?? 0) - MAX_PROFILE_KV;
  if (excess <= 0) return;
  const victims = conn.db
    .prepare('SELECT profile_key FROM profile_kv ORDER BY updated_at_ms ASC, rowid ASC LIMIT ?')
    .all(excess) as Array<{ profile_key?: unknown }>;
  const delProf = conn.db.prepare('DELETE FROM profile_kv WHERE profile_key = ?');
  for (const v of victims) {
    const key = String(v.profile_key ?? '');
    if (key !== '') {
      delProf.run(key);
      // 淘汰必须同步清索引 —— 否则 memory_fts 会留下指向已删行的条目，
      // `inspect` 的 ftsCount 与 valid 行数对不上，且下次启动
      // `reconcileFtsOnOpen` 会判定不一致并全表重建。
      // （`evictOverflowFacts` / `evictOverflowEpisodes` 一直是这么做的，
      // profile 这条早先没有索引所以没写，补 索引 时必须一起补。）
      conn.deleteFts?.run('profile', key);
    }
  }
}

function evictOverflowReflectionExperiments(conn: OwnerConnection): void {
  const row = conn.db.prepare('SELECT COUNT(*) AS n FROM reflection_experiments').get() as
    | { n?: unknown }
    | undefined;
  const excess = Number(row?.n ?? 0) - MAX_REFLECTION_EXPERIMENTS;
  if (excess <= 0) return;
  const victims = conn.db
    .prepare(
      `SELECT exp_id FROM reflection_experiments
       WHERE status IN ('retired', 'crashed')
       ORDER BY updated_at_ms ASC, rowid ASC LIMIT ?`,
    )
    .all(excess) as Array<{ exp_id?: unknown }>;
  const del = conn.db.prepare('DELETE FROM reflection_experiments WHERE exp_id = ?');
  const delRef = conn.db.prepare('DELETE FROM reflection_experiment_refs WHERE exp_id = ?');
  for (const v of victims) {
    const id = String(v.exp_id ?? '');
    if (id !== '') {
      del.run(id);
      delRef.run(id);
    }
  }
}

function evictOverflowReflectionTrials(conn: OwnerConnection, maxTrials = MAX_REFLECTION_TRIALS): void {
  const cap = Math.max(1, Math.min(50_000, Math.trunc(maxTrials)));
  const row = conn.db.prepare('SELECT COUNT(*) AS n FROM reflection_trials').get() as
    | { n?: unknown }
    | undefined;
  const excess = Number(row?.n ?? 0) - cap;
  if (excess <= 0) return;
  // 层 1 实时记录严格执行时间序 FIFO：只淘汰最旧实时记录，绝不波及层 2 对照参考表
  const victims = conn.db
    .prepare(
      `SELECT trial_id
       FROM reflection_trials
       ORDER BY recorded_at_ms ASC, rowid ASC
       LIMIT ?`,
    )
    .all(excess) as Array<{ trial_id?: unknown }>;
  const del = conn.db.prepare('DELETE FROM reflection_trials WHERE trial_id = ?');
  for (const v of victims) {
    const id = String(v.trial_id ?? '');
    if (id !== '') del.run(id);
  }
}

function evictOverflowReflectionInsights(conn: OwnerConnection): void {
  const row = conn.db.prepare('SELECT COUNT(*) AS n FROM reflection_insights').get() as
    | { n?: unknown }
    | undefined;
  const excess = Number(row?.n ?? 0) - MAX_REFLECTION_INSIGHTS;
  if (excess <= 0) return;
  const victims = conn.db
    .prepare(
      `SELECT insight_id FROM reflection_insights
       ORDER BY CASE WHEN status = 'retired' THEN 0 ELSE 1 END ASC,
                updated_at_ms ASC, rowid ASC
       LIMIT ?`,
    )
    .all(excess) as Array<{ insight_id?: unknown }>;
  const del = conn.db.prepare('DELETE FROM reflection_insights WHERE insight_id = ?');
  for (const v of victims) {
    const id = String(v.insight_id ?? '');
    if (id !== '') {
      del.run(id);
      conn.deleteFts?.run('insight', id);
    }
  }
}

function safeJsonParseObject(raw: unknown): Record<string, unknown> {
  try {
    const parsed = JSON.parse(String(raw ?? '{}'));
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* fallback */
  }
  return {};
}

function mapReflectionExperimentRow(r: Record<string, unknown>) {
  return {
    expId: String(r['exp_id']),
    domain: String(r['domain']),
    slot: String(r['slot']),
    name: String(r['name']),
    version: Number(r['version'] ?? 0),
    matcher: safeJsonParseObject(r['matcher_json']),
    specificity: Number(r['specificity'] ?? 0),
    artifactRef: optionalStr(r['artifact_ref']),
    rationale: String(r['rationale'] ?? ''),
    status: String(r['status']),
    minTrials: Number(r['min_trials'] ?? 10),
    pluginVersion: optionalStr(r['plugin_version']),
    createdAtMs: Number(r['created_at_ms'] ?? 0),
    updatedAtMs: Number(r['updated_at_ms'] ?? 0),
  };
}

function mapReflectionTrialRow(r: Record<string, unknown>) {
  const rawMetrics = safeJsonParseObject(r['metrics_json']);
  const metrics: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawMetrics)) {
    if (typeof v === 'number' && Number.isFinite(v)) metrics[k] = v;
  }
  return {
    trialId: String(r['trial_id']),
    expId: String(r['exp_id']),
    domain: String(r['domain']),
    slot: String(r['slot']),
    context: safeJsonParseObject(r['context_json']),
    outcome: String(r['outcome']),
    metrics,
    timelineText: String(r['timeline_text'] ?? ''),
    pluginVersion: optionalStr(r['plugin_version']),
    recordedAtMs: Number(r['recorded_at_ms'] ?? 0),
  };
}

function mapReflectionInsightRow(r: Record<string, unknown>) {
  let sourceEventIds: string[] = [];
  try {
    const parsed = JSON.parse(String(r['source_event_ids_json'] ?? '[]'));
    if (Array.isArray(parsed)) {
      sourceEventIds = parsed.filter((x): x is string => typeof x === 'string');
    }
  } catch {
    sourceEventIds = [];
  }
  return {
    insightId: String(r['insight_id']),
    scope: String(r['scope']),
    kind: String(r['kind']),
    situation: String(r['situation']),
    content: String(r['content']),
    pluginVersion: optionalStr(r['plugin_version']),
    sourceEventIds,
    status: String(r['status']),
    createdAtMs: Number(r['created_at_ms'] ?? 0),
    updatedAtMs: Number(r['updated_at_ms'] ?? 0),
  };
}

function normalizeSituationForKey(situation: string): string {
  return situation.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function runRecall(
  conn: OwnerConnection,
  input: {
    readonly query: string;
    readonly nowMs: number;
    readonly maxFacts: number;
    readonly maxEpisodes: number;
    readonly recentEpisodeWindowMs: number;
    readonly maxProfileItems: number;
  },
): Record<string, unknown> {
  // 1. 精简动态画像（按类别优先级 + updated_at_ms DESC）
  const profileRows =
    input.maxProfileItems > 0
      ? (conn.db
          .prepare(
            `SELECT profile_key, category, value_text, source_event_id, trust_kind, updated_at_ms, status
             FROM profile_kv
             WHERE status = 'valid'
             ORDER BY CASE category
               WHEN 'taboo' THEN 1
               WHEN 'preference' THEN 2
               WHEN 'play_style' THEN 3
               WHEN 'relationship' THEN 4
               WHEN 'schedule' THEN 5
               ELSE 9
             END ASC, updated_at_ms DESC, rowid DESC
             LIMIT ?`,
          )
          .all(input.maxProfileItems) as Array<Record<string, unknown>>)
      : [];

  const profile = profileRows.map((r) => ({
    profileKey: String(r['profile_key']),
    category: String(r['category']),
    valueText: String(r['value_text']),
    sourceEventId: String(r['source_event_id']),
    trustKind: String(r['trust_kind']),
    updatedAtMs: Number(r['updated_at_ms']),
    status: String(r['status']),
  }));

  // 2. 近期游玩余温槽（24h 内最新 1-2 条 episodes，不依赖 query 字面匹配）
  const cutoffMs = Math.max(0, input.nowMs - input.recentEpisodeWindowMs);
  const recentRows =
    input.recentEpisodeWindowMs > 0
      ? (conn.db
          .prepare(
            `SELECT episode_id, summary, game_id, world_label, session_id, source_event_ids_json,
                    salience_count, emotion_tag, created_at_ms, status
             FROM episodes
             WHERE status = 'valid' AND created_at_ms >= ?
             ORDER BY created_at_ms DESC, salience_count DESC, rowid DESC
             LIMIT 2`,
          )
          .all(cutoffMs) as Array<Record<string, unknown>>)
      : [];

  const recentEpisodes = recentRows.map(mapEpisodeRow);
  const recentIds = new Set(recentEpisodes.map((e) => e.episodeId));

  // 3. 按需检索（FTS5 原生 bm25 主序 + created_at_ms DESC 次序；无 FTS5 时自动降级分词命中计数）
  const queryTokens = extractSearchTokens(input.query);
  const matchedMemories: Array<Record<string, unknown>> = [];

  if (queryTokens.length > 0 && (input.maxFacts > 0 || input.maxEpisodes > 0)) {
    interface ScoredCandidate {
      readonly kind: 'fact' | 'episode';
      readonly primaryScore: number; // 越小越优：FTS5 为 bm25（负数越小越相关），降级为 -hits
      readonly createdAtMs: number;
      readonly item: Record<string, unknown>;
    }
    const candidates: ScoredCandidate[] = [];

    if (conn.fts5Enabled) {
      const ftsExpr = buildFts5OrQuery(queryTokens);
      if (ftsExpr !== '') {
        // 按类型分路 JOIN 检索，既防止高词频 facts 饿死 episodes，又在 SQL 侧直接完成
        // bm25 主序 + created_at_ms DESC 次序截断，避免同分场景漏掉最新记录。
        if (input.maxFacts > 0) {
          const factHits = conn.db
            .prepare(
              `SELECT f.fact_id, f.content, f.source_event_id, f.source_actor_id,
                      f.created_at_ms, f.status, f.trust_kind, f.game_id,
                      bm25(memory_fts) AS rank
               FROM memory_fts
               JOIN facts f
                 ON memory_fts.item_kind = 'fact' AND memory_fts.item_id = f.fact_id
               WHERE memory_fts MATCH ? AND f.status = 'valid'
               ORDER BY rank ASC, f.created_at_ms DESC, f.rowid DESC
               LIMIT ?`,
            )
            .all(ftsExpr, input.maxFacts) as Array<Record<string, unknown>>;

          const seenFacts = new Set<string>();
          for (const row of factHits) {
            const fact = mapFactRow(row);
            if (seenFacts.has(fact.factId)) continue;
            seenFacts.add(fact.factId);
            const rawRank = row['rank'];
            const rank = typeof rawRank === 'number' && Number.isFinite(rawRank) ? rawRank : 0;
            candidates.push({
              kind: 'fact',
              primaryScore: rank,
              createdAtMs: fact.createdAtMs,
              item: { kind: 'fact', fact },
            });
          }
        }

        if (input.maxEpisodes > 0) {
          const epLimit = input.maxEpisodes + recentIds.size;
          const epHits = conn.db
            .prepare(
              `SELECT e.episode_id, e.summary, e.game_id, e.world_label, e.session_id,
                      e.source_event_ids_json, e.salience_count, e.emotion_tag,
                      e.created_at_ms, e.status,
                      bm25(memory_fts) AS rank
               FROM memory_fts
               JOIN episodes e
                 ON memory_fts.item_kind = 'episode' AND memory_fts.item_id = e.episode_id
               WHERE memory_fts MATCH ? AND e.status = 'valid'
               ORDER BY rank ASC, e.created_at_ms DESC, e.rowid DESC
               LIMIT ?`,
            )
            .all(ftsExpr, epLimit) as Array<Record<string, unknown>>;

          const seenEps = new Set<string>();
          for (const row of epHits) {
            const ep = mapEpisodeRow(row);
            if (recentIds.has(ep.episodeId) || seenEps.has(ep.episodeId)) continue;
            seenEps.add(ep.episodeId);
            const rawRank = row['rank'];
            const rank = typeof rawRank === 'number' && Number.isFinite(rawRank) ? rawRank : 0;
            candidates.push({
              kind: 'episode',
              primaryScore: rank,
              createdAtMs: ep.createdAtMs,
              item: { kind: 'episode', episode: ep },
            });
          }
        }
      }
    } else {
      // 无 FTS5 降级路径：命中分词项数降序 → created_at_ms 降序
      if (input.maxFacts > 0) {
        const allFacts = conn.db
          .prepare(
            `SELECT fact_id, content, source_event_id, source_actor_id, created_at_ms, status, trust_kind, game_id
             FROM facts WHERE status = 'valid'`,
          )
          .all() as Array<Record<string, unknown>>;
        for (const r of allFacts) {
          const fact = mapFactRow(r);
          const hits = countTokenHits(queryTokens, fact.content);
          if (hits > 0) {
            candidates.push({
              kind: 'fact',
              primaryScore: -hits,
              createdAtMs: fact.createdAtMs,
              item: { kind: 'fact', fact },
            });
          }
        }
      }
      if (input.maxEpisodes > 0) {
        const allEps = conn.db
          .prepare(
            `SELECT episode_id, summary, game_id, world_label, session_id, source_event_ids_json,
                    salience_count, emotion_tag, created_at_ms, status
             FROM episodes WHERE status = 'valid'`,
          )
          .all() as Array<Record<string, unknown>>;
        for (const r of allEps) {
          const ep = mapEpisodeRow(r);
          if (recentIds.has(ep.episodeId)) continue;
          const hits = countTokenHits(
            queryTokens,
            `${ep.summary} ${ep.emotionTag ?? ''}`,
          );
          if (hits > 0) {
            candidates.push({
              kind: 'episode',
              primaryScore: -hits,
              createdAtMs: ep.createdAtMs,
              item: { kind: 'episode', episode: ep },
            });
          }
        }
      }
    }

    // 主序：bm25 / -hits 升序；次序：created_at_ms 降序（同相关度最近优先）
    candidates.sort(
      (a, b) => a.primaryScore - b.primaryScore || b.createdAtMs - a.createdAtMs,
    );

    let factsTaken = 0;
    let episodesTaken = 0;
    for (const c of candidates) {
      if (c.kind === 'fact') {
        if (factsTaken >= input.maxFacts) continue;
        factsTaken += 1;
        matchedMemories.push(c.item);
      } else {
        if (episodesTaken >= input.maxEpisodes) continue;
        episodesTaken += 1;
        matchedMemories.push(c.item);
      }
      if (factsTaken >= input.maxFacts && episodesTaken >= input.maxEpisodes) break;
    }
  }

  return {
    profile,
    recentEpisodes,
    matchedMemories,
  };
}

function mapFactRow(r: Record<string, unknown>) {
  return {
    factId: String(r['fact_id']),
    content: String(r['content']),
    sourceEventId: String(r['source_event_id']),
    sourceActorId: String(r['source_actor_id']),
    createdAtMs: Number(r['created_at_ms']),
    status: String(r['status']),
    trustKind: String(r['trust_kind']),
    gameId: r['game_id'] === null || r['game_id'] === undefined ? null : String(r['game_id']),
  };
}

function mapEpisodeRow(r: Record<string, unknown>) {
  let sourceEventIds: string[] = [];
  try {
    const parsed = JSON.parse(String(r['source_event_ids_json'] ?? '[]'));
    if (Array.isArray(parsed)) {
      sourceEventIds = parsed.filter((x): x is string => typeof x === 'string');
    }
  } catch {
    sourceEventIds = [];
  }
  return {
    episodeId: String(r['episode_id']),
    summary: String(r['summary']),
    gameId: r['game_id'] === null || r['game_id'] === undefined ? null : String(r['game_id']),
    worldLabel:
      r['world_label'] === null || r['world_label'] === undefined
        ? null
        : String(r['world_label']),
    sessionId: String(r['session_id']),
    sourceEventIds,
    salienceCount: Number(r['salience_count'] ?? 0),
    emotionTag:
      r['emotion_tag'] === null || r['emotion_tag'] === undefined
        ? null
        : String(r['emotion_tag']),
    createdAtMs: Number(r['created_at_ms']),
    status: String(r['status']),
  };
}

function dispatch(conn: OwnerConnection, method: unknown, args: unknown): unknown {
  if (typeof method !== 'string') {
    throw new MemoryError('INVALID_PARAMS', 'method 必须是字符串');
  }
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new MemoryError('INVALID_PARAMS', 'args 必须是对象');
  }
  const a = args as Record<string, unknown>;

  // 每条操作都先做 strict 键检查：出现 ownerId / entityId / path / dbPath / namespace
  // 一律拒绝。owner 只由接收端口确定。
  for (const forbidden of ['ownerId', 'entityId', 'path', 'dbPath', 'namespace']) {
    if (forbidden in a) {
      throw new MemoryError(
        'INVALID_PARAMS',
        `操作参数不允许出现 ${forbidden}（owner 由端口绑定）`,
      );
    }
  }

  switch (method) {
    case 'appendEvent': {
      enforceKeys(a, [
        'eventId',
        'sourceKind',
        'sourceActorId',
        'sourceRef',
        'payload',
        'createdAtMs',
        'disposition',
      ]);
      requireString(a['eventId'], 'eventId');
      requireString(a['sourceKind'], 'sourceKind');
      const actorId = a['sourceActorId'];
      if (actorId !== null && typeof actorId !== 'string') {
        throw new MemoryError('INVALID_PARAMS', 'sourceActorId 必须是字符串或 null');
      }
      const sourceRefJson = JSON.stringify(a['sourceRef'] ?? {});
      const payloadJson = JSON.stringify(a['payload'] ?? null);
      if (Buffer.byteLength(payloadJson, 'utf8') > 64 * 1024) {
        throw new MemoryError('INVALID_PARAMS', 'payload 超过 64KiB');
      }
      requireNonNegInt(a['createdAtMs'], 'createdAtMs');
      requireString(a['disposition'], 'disposition');
      conn.insertEvent.run(
        a['eventId'],
        a['sourceKind'],
        actorId,
        sourceRefJson,
        payloadJson,
        a['createdAtMs'],
        a['disposition'],
      );
      return { eventId: a['eventId'] };
    }

    case 'appendTurn': {
      enforceKeys(
        a,
        ['turnId', 'eventId', 'role', 'content', 'createdAtMs', 'requestId'],
        ['turnKind'],
      );
      requireString(a['turnId'], 'turnId');
      requireString(a['eventId'], 'eventId');
      const role = a['role'];
      if (role !== 'user' && role !== 'assistant') {
        throw new MemoryError('INVALID_PARAMS', 'role 只能是 user / assistant');
      }
      requireString(a['content'], 'content');
      requireNonNegInt(a['createdAtMs'], 'createdAtMs');
      const requestId = a['requestId'];
      if (requestId !== null && typeof requestId !== 'string') {
        throw new MemoryError('INVALID_PARAMS', 'requestId 必须是字符串或 null');
      }
      const turnKind = a['turnKind'] ?? 'chat';
      if (turnKind !== 'chat' && turnKind !== 'body_event' && turnKind !== 'play_event') {
        throw new MemoryError('INVALID_PARAMS', 'turnKind 只能是 chat / body_event / play_event');
      }
      conn.insertTurn.run(
        a['turnId'],
        a['eventId'],
        role,
        a['content'],
        a['createdAtMs'],
        requestId,
        turnKind,
      );
      return { turnId: a['turnId'] };
    }

    case 'appendFact': {
      enforceKeys(
        a,
        ['factId', 'content', 'sourceEventId', 'sourceActorId', 'createdAtMs', 'trustKind'],
        ['gameId'],
      );
      requireString(a['factId'], 'factId');
      requireString(a['content'], 'content');
      requireString(a['sourceEventId'], 'sourceEventId');
      requireString(a['sourceActorId'], 'sourceActorId');
      requireNonNegInt(a['createdAtMs'], 'createdAtMs');
      const trust = a['trustKind'];
      if (typeof trust !== 'string' || !TRUST_KINDS.has(trust)) {
        throw new MemoryError('INVALID_PARAMS', 'trustKind 非法');
      }
      const rawGameId = a['gameId'];
      const gameId = rawGameId === undefined || rawGameId === null ? null : rawGameId;
      if (gameId !== null && typeof gameId !== 'string') {
        throw new MemoryError('INVALID_PARAMS', 'gameId 必须是字符串或 null');
      }

      const tokens = tokenizeForIndex(a['content']);
      conn.db.exec('BEGIN');
      try {
        conn.insertFact.run(
          a['factId'],
          a['content'],
          a['sourceEventId'],
          a['sourceActorId'],
          a['createdAtMs'],
          trust,
          gameId,
        );
        if (tokens !== '') {
          conn.insertFts?.run('fact', a['factId'], tokens);
        }
        evictOverflowFacts(conn);
        conn.db.exec('COMMIT');
      } catch (err: unknown) {
        safeRollback(conn.db);
        throw err;
      }
      return { factId: a['factId'] };
    }

    case 'appendEpisode': {
      enforceKeys(
        a,
        ['episodeId', 'summary', 'sessionId', 'sourceEventIds', 'salienceCount', 'createdAtMs'],
        ['gameId', 'worldLabel', 'emotionTag'],
      );
      requireString(a['episodeId'], 'episodeId');
      if (a['episodeId'].trim() === '') {
        throw new MemoryError('INVALID_PARAMS', 'episodeId 不能为空');
      }
      requireString(a['summary'], 'summary');
      if (a['summary'].trim() === '') {
        throw new MemoryError('INVALID_PARAMS', 'summary 不能为空');
      }
      if ([...a['summary']].length > 320) {
        throw new MemoryError('INVALID_PARAMS', 'summary 超过长度上限');
      }
      requireString(a['sessionId'], 'sessionId');
      if (a['sessionId'].trim() === '') {
        throw new MemoryError('INVALID_PARAMS', 'sessionId 不能为空');
      }
      const rawIds = a['sourceEventIds'];
      if (!Array.isArray(rawIds) || rawIds.length === 0) {
        throw new MemoryError('INVALID_PARAMS', 'sourceEventIds 必须是非空字符串数组');
      }
      const sourceEventIds: string[] = [];
      for (const id of rawIds) {
        if (typeof id !== 'string' || id.trim() === '') {
          throw new MemoryError('INVALID_PARAMS', 'sourceEventIds 含非法项');
        }
        if (!sourceEventIds.includes(id)) sourceEventIds.push(id);
      }
      requireNonNegInt(a['salienceCount'], 'salienceCount');
      requireNonNegInt(a['createdAtMs'], 'createdAtMs');

      const gameId = a['gameId'] === undefined || a['gameId'] === null ? null : a['gameId'];
      if (gameId !== null && typeof gameId !== 'string') {
        throw new MemoryError('INVALID_PARAMS', 'gameId 必须是字符串或 null');
      }
      const worldLabel =
        a['worldLabel'] === undefined || a['worldLabel'] === null ? null : a['worldLabel'];
      if (worldLabel !== null && typeof worldLabel !== 'string') {
        throw new MemoryError('INVALID_PARAMS', 'worldLabel 必须是字符串或 null');
      }
      const emotionTag =
        a['emotionTag'] === undefined || a['emotionTag'] === null ? null : a['emotionTag'];
      if (emotionTag !== null && typeof emotionTag !== 'string') {
        throw new MemoryError('INVALID_PARAMS', 'emotionTag 必须是字符串或 null');
      }

      // 强溯源校验：引用的每条 eventId 都必须已存在于本库 events 表
      for (const evId of sourceEventIds) {
        const found = conn.hasEvent.get(evId);
        if (found === undefined) {
          throw new MemoryError(
            'INVALID_PARAMS',
            `episode 引用了不存在的 sourceEventId：${evId}`,
          );
        }
      }

      const tokens = tokenizeForIndex(`${a['summary']} ${emotionTag ?? ''}`);
      conn.db.exec('BEGIN');
      try {
        const res = conn.insertEpisode.run(
          a['episodeId'],
          a['summary'],
          gameId,
          worldLabel,
          a['sessionId'],
          JSON.stringify(sourceEventIds),
          a['salienceCount'],
          emotionTag,
          a['createdAtMs'],
        );
        const inserted = Number(res.changes ?? 0) > 0;
        if (inserted) {
          if (tokens !== '') {
            conn.insertFts?.run('episode', a['episodeId'], tokens);
          }
          evictOverflowEpisodes(conn);
        }
        conn.db.exec('COMMIT');
        return { episodeId: a['episodeId'], inserted };
      } catch (err: unknown) {
        safeRollback(conn.db);
        throw err;
      }
    }

    case 'upsertProfile': {
      enforceKeys(a, [
        'profileKey',
        'category',
        'valueText',
        'sourceEventId',
        'trustKind',
        'updatedAtMs',
      ]);
      requireString(a['profileKey'], 'profileKey');
      if (!PROFILE_KEY_RE.test(a['profileKey'])) {
        throw new MemoryError(
          'INVALID_PARAMS',
          `profileKey 非法（须匹配 ^[a-z0-9_.-]{2,48}$）：${a['profileKey']}`,
        );
      }
      const category = a['category'];
      if (typeof category !== 'string' || !PROFILE_CATEGORIES.has(category)) {
        throw new MemoryError('INVALID_PARAMS', `profile.category 非法：${String(category)}`);
      }
      requireString(a['valueText'], 'valueText');
      if (a['valueText'].trim() === '' || [...a['valueText']].length > 200) {
        throw new MemoryError('INVALID_PARAMS', 'profile.valueText 必须为 1–200 字');
      }
      requireString(a['sourceEventId'], 'sourceEventId');
      const trust = a['trustKind'];
      if (typeof trust !== 'string' || !TRUST_KINDS.has(trust)) {
        throw new MemoryError('INVALID_PARAMS', 'profile.trustKind 非法');
      }
      requireNonNegInt(a['updatedAtMs'], 'updatedAtMs');

      conn.db.exec('BEGIN');
      try {
        conn.upsertProfile.run(
          a['profileKey'],
          category,
          a['valueText'],
          a['sourceEventId'],
          trust,
          a['updatedAtMs'],
        );
        evictOverflowProfile(conn);
        // `profile_kv` 也要进 FTS 索引 —— 否则记忆页签的画像分区在
        // FTS 模式下**恒为零命中**（用户会以为画像没记进去）。
        //
        // A 席盲审发现的这个漏洞：`insertFts` 原本只有 fact 与 episode 两个
        // 调用点，`backfillFts` 也只回填这两类，但 `filterIds` 与
        // `retract` 的 profile 分支都按「索引里有 profile」写。
        //
        // ⚠️ 顺序：**先淘汰再插索引**。
        // 反过来的话，被淘汰行的索引在下一轮才被清，`ftsCount` 会比
        // valid 行数多出「每轮淘汰数」那么多 —— C51 那条不变式就是
        // 这样抓到的（1063 vs 999）。
        const tokens = tokenizeForIndex(`${String(category)} ${String(a['valueText'])}`);
        if (tokens !== '') {
          conn.deleteFts?.run('profile', a['profileKey']);
          conn.insertFts?.run('profile', a['profileKey'], tokens);
        }
        conn.db.exec('COMMIT');
      } catch (err: unknown) {
        safeRollback(conn.db);
        throw err;
      }
      return { profileKey: a['profileKey'] };
    }

    case 'readRecent': {
      enforceKeys(a, ['limit'], ['kinds']);
      const limit = a['limit'];
      requireNonNegInt(limit, 'limit');
      if (limit < 1 || limit > 100) {
        throw new MemoryError('INVALID_PARAMS', 'limit 必须是 1–100');
      }
      const rawKinds = a['kinds'];
      let rows: Array<Record<string, unknown>>;
      if (rawKinds === undefined) {
        rows = conn.selectRecent.all(limit) as Array<Record<string, unknown>>;
      } else {
        if (!Array.isArray(rawKinds) || rawKinds.length === 0) {
          throw new MemoryError('INVALID_PARAMS', 'kinds 必须是非空数组');
        }
        const validated: string[] = [];
        for (const k of rawKinds) {
          if (k !== 'chat' && k !== 'body_event' && k !== 'play_event') {
            throw new MemoryError('INVALID_PARAMS', `kinds 含非法值：${String(k)}`);
          }
          if (!validated.includes(k)) validated.push(k);
        }
        const cacheKey = validated.join(',');
        let stmt = conn.selectRecentByKinds.get(cacheKey);
        if (stmt === undefined) {
          const placeholders = validated.map(() => '?').join(', ');
          stmt = conn.db.prepare(
            `SELECT rowid AS seq, turn_id, event_id, role, content, created_at_ms, request_id, turn_kind
             FROM turns WHERE turn_kind IN (${placeholders})
             ORDER BY created_at_ms DESC, rowid DESC LIMIT ?`,
          );
          conn.selectRecentByKinds.set(cacheKey, stmt);
        }
        rows = stmt.all(...validated, limit) as Array<Record<string, unknown>>;
      }
      return rows.map((r) => ({
        turnId: r['turn_id'],
        eventId: r['event_id'],
        role: r['role'],
        content: r['content'],
        createdAtMs: r['created_at_ms'],
        requestId: r['request_id'],
        turnKind: r['turn_kind'],
        seq: Number(r['seq'] ?? 0),
      }));
    }

    case 'search': {
      enforceKeys(a, ['query'], ['limit']);
      const query = a['query'];
      requireString(query, 'query');
      if ([...query].length > 512) {
        throw new MemoryError('INVALID_PARAMS', 'query 超过 512 code points');
      }
      const limitRaw = a['limit'] ?? 20;
      requireNonNegInt(limitRaw, 'limit');
      if (limitRaw < 1 || limitRaw > 100) {
        throw new MemoryError('INVALID_PARAMS', 'limit 必须是 1–100');
      }
      const escaped = query.replace(/[\\%_]/g, (c) => `\\${c}`);
      const rows = conn.searchFacts.all(`%${escaped}%`, limitRaw) as Array<
        Record<string, unknown>
      >;
      return rows.map(mapFactRow);
    }

    case 'recall': {
      enforceKeys(
        a,
        ['query'],
        ['nowMs', 'maxFacts', 'maxEpisodes', 'recentEpisodeWindowMs', 'maxProfileItems'],
      );
      const query = a['query'];
      requireString(query, 'query');
      if ([...query].length > 1024) {
        throw new MemoryError('INVALID_PARAMS', 'recall.query 超过 1024 code points');
      }
      const nowMs = a['nowMs'] ?? Date.now();
      requireNonNegInt(nowMs, 'nowMs');
      const maxFacts = a['maxFacts'] ?? 6;
      requireNonNegInt(maxFacts, 'maxFacts');
      if (maxFacts > 50) throw new MemoryError('INVALID_PARAMS', 'maxFacts 上限 50');
      const maxEpisodes = a['maxEpisodes'] ?? 3;
      requireNonNegInt(maxEpisodes, 'maxEpisodes');
      if (maxEpisodes > 20) throw new MemoryError('INVALID_PARAMS', 'maxEpisodes 上限 20');
      const recentEpisodeWindowMs =
        a['recentEpisodeWindowMs'] ?? DEFAULT_RECENT_EPISODE_WINDOW_MS;
      requireNonNegInt(recentEpisodeWindowMs, 'recentEpisodeWindowMs');
      const maxProfileItems = a['maxProfileItems'] ?? 8;
      requireNonNegInt(maxProfileItems, 'maxProfileItems');
      if (maxProfileItems > 64) {
        throw new MemoryError('INVALID_PARAMS', 'maxProfileItems 上限 64');
      }
      return runRecall(conn, {
        query,
        nowMs,
        maxFacts,
        maxEpisodes,
        recentEpisodeWindowMs,
        maxProfileItems,
      });
    }

    case 'retract': {
      // 支持三张表：facts / episodes / profile_kv。
      //
      // 早先只认 `factId` 一个参数，等于只有「事实」能被忘掉 ——
      // `episodes.status` 与 `profile_kv.status` 两列虽然存在，
      // 却没有任何代码路径能写它们。
      //
      // `kind` 缺省为 `fact`，保持与既有调用方（`retract(factId)`）兼容。
      // ⚠️ `kind` 是**可选**的（缺省 `fact`），不能放进 required。
      //
      // 早先写成 `enforceKeys(a, ['kind', 'factId', 'episodeId', 'profileKey'])`
      // 把四个都当必填，于是旧调用方 `retract({ factId })` 直接抛
      // 「操作参数缺少键：kind」—— V4 套件因此在 worker 里炸掉。
      // `enforceKeys(required, optional)` 的第二个参数才是可选键。
      enforceKeys(a, [], ['kind', 'factId', 'episodeId', 'profileKey']);
      // `requireString` 只做校验、返回 void，所以校验后自己取一次值。
      if (a['kind'] !== undefined) requireString(a['kind'], 'kind');
      const kind = a['kind'] === undefined ? 'fact' : (a['kind'] as string);

      conn.db.exec('BEGIN');
      try {
        let stmt: SqliteStatement;
        let id: string;
        let ftsKind: string | null;
        if (kind === 'fact') {
          requireString(a['factId'], 'factId');
          id = a['factId'] as string;
          stmt = conn.retractFact;
          ftsKind = 'fact';
        } else if (kind === 'episode') {
          requireString(a['episodeId'], 'episodeId');
          id = a['episodeId'] as string;
          stmt = conn.retractEpisode;
          // ⚠️ episodes **确实**进过 memory_fts —— `appendEpisode` 里有
          // `conn.insertFts?.run('episode', ...)`，recall 也按
          // `item_kind='episode'` JOIN 索引。
          //
          // 早先这里写 `ftsKind = null` 并附了一句「episodes 从未进过索引」
          // —— 那句是错的。后果：撤回后索引残留，`inspect` 的 FTS 计数虚高，
          // 且 `reconcileFtsOnOpen` 下次启动会发现不一致并全表重建。
          ftsKind = 'episode';
        } else if (kind === 'profile') {
          requireString(a['profileKey'], 'profileKey');
          id = a['profileKey'] as string;
          stmt = conn.retractProfile;
          ftsKind = 'profile';
        } else {
          throw new MemoryError('INVALID_PARAMS', `retract.kind 不支持：${kind}`);
        }

        const res = stmt.run(id);
        const changes = Number(res.changes ?? 0);
        if (changes > 0 && ftsKind !== null) {
          conn.deleteFts?.run(ftsKind, id);
        }
        conn.db.exec('COMMIT');
        // 区分「id 打错了」与「本来就已撤回」——
        // 两者早先都是 `retracted:false`，界面统一提示「已经不在了」，
        // 但 id 拼错时那条记忆**其实还在**，用户会以为已经忘了。
        let reason: string;
        if (changes > 0) {
          reason = 'ok';
        } else {
          const exists = stmt === conn.retractFact
            ? conn.db.prepare('SELECT 1 AS ok FROM facts WHERE fact_id = ?').get(id)
            : stmt === conn.retractEpisode
              ? conn.db.prepare('SELECT 1 AS ok FROM episodes WHERE episode_id = ?').get(id)
              : conn.db.prepare('SELECT 1 AS ok FROM profile_kv WHERE profile_key = ?').get(id);
          reason = exists === undefined ? 'not-found' : 'already-retracted';
        }
        return { retracted: changes > 0, kind, reason };
      } catch (err: unknown) {
        safeRollback(conn.db);
        throw err;
      }
    }

    case 'listFacts': {
      enforceKeys(a, [], ['limit']);
      const limit = clampLimit(a['limit']);
      const rows = conn.listFacts.all(limit) as Array<Record<string, unknown>>;
      return { facts: rows.map(mapFactRow) };
    }

    case 'listEpisodes': {
      enforceKeys(a, [], ['limit']);
      const limit = clampLimit(a['limit']);
      const rows = conn.listEpisodes.all(limit) as Array<Record<string, unknown>>;
      return { episodes: rows.map(mapEpisodeRow) };
    }

    case 'listProfile': {
      enforceKeys(a, [], ['limit']);
      const limit = clampLimit(a['limit']);
      const rows = conn.listProfile.all(limit) as Array<Record<string, unknown>>;
      return { profile: rows.map(mapProfileRow) };
    }

    /**
     * 按关键词过滤三张表（走 FTS5，不可用时退化为 LIKE）。
     *
     * 为什么不用渲染层的本地 `includes`：任务书要求「复用 Worker FTS5/分词能力」。
     * 本地匹配在中文上没有分词，`喜欢咖啡` 匹配不到 `偏好 咖啡`；
     * FTS5 的 trigram/unicode61 分词器能。
     *
     * 返回的是**三张表各自的命中 id 集合**，不是行内容 —— 界面已经有全量行，
     * 只需要知道哪些该显示，避免再传一遍正文。
     */
    case 'filterIds': {
      enforceKeys(a, ['query'], ['limit']);
      // `requireString` 只校验、返回 void —— 校验后自己取值
      requireString(a['query'], 'query');
      const query = a['query'] as string;
      const limit = clampLimit(a['limit']);

      // FTS5 不可用：退化为朴素 LIKE。行为不同（无分词），但至少能用。
      if (!conn.fts5Enabled) {
        const like = `%${query.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
        const pick = (sql: string, col: string): string[] =>
          (conn.db.prepare(sql).all(like, limit) as Array<Record<string, unknown>>).map((r) =>
            String(r[col] ?? ''),
          );
        return {
          mode: 'like',
          factIds: pick(
            "SELECT fact_id AS id FROM facts WHERE status = 'valid' AND content LIKE ? ESCAPE '\\' LIMIT ?",
            'id',
          ),
          episodeIds: pick(
            "SELECT episode_id AS id FROM episodes WHERE status = 'valid' AND summary LIKE ? ESCAPE '\\' LIMIT ?",
            'id',
          ),
          profileKeys: pick(
            "SELECT profile_key AS id FROM profile_kv WHERE status = 'valid' AND value_text LIKE ? ESCAPE '\\' LIMIT ?",
            'id',
          ),
        };
      }

      // FTS5 路径：复用既有的分词与查询构造，与 `recall` 用同一套逻辑 ——
      // 两处各写一套会在「中文怎么切」上出现不一致。
      const queryTokens = extractSearchTokens(query);
      const expr = buildFts5OrQuery(queryTokens);
      if (expr === '') {
        return { mode: 'fts', factIds: [], episodeIds: [], profileKeys: [] };
      }
      const rows = conn.db
        .prepare(
          `SELECT f.item_kind AS kind, f.item_id AS id
           FROM memory_fts f
           WHERE memory_fts MATCH ?
             AND (
               (f.item_kind = 'fact'
                 AND EXISTS (SELECT 1 FROM facts x WHERE x.fact_id = f.item_id AND x.status = 'valid'))
               OR (f.item_kind = 'episode'
                 AND EXISTS (SELECT 1 FROM episodes x WHERE x.episode_id = f.item_id AND x.status = 'valid'))
               OR (f.item_kind = 'profile'
                 AND EXISTS (SELECT 1 FROM profile_kv x WHERE x.profile_key = f.item_id AND x.status = 'valid'))
             )
           LIMIT ?`,
        )
        .all(expr, limit) as Array<Record<string, unknown>>;

      const factIds: string[] = [];
      const episodeIds: string[] = [];
      const profileKeys: string[] = [];
      for (const row of rows) {
        const kind = String(row['kind'] ?? '');
        const id = String(row['id'] ?? '');
        if (id === '') continue;
        if (kind === 'fact') factIds.push(id);
        else if (kind === 'episode') episodeIds.push(id);
        else if (kind === 'profile') profileKeys.push(id);
      }
      return { mode: 'fts', factIds, episodeIds, profileKeys };
    }

    case 'inspect': {
      enforceKeys(a, []);
      const userVersion = conn.db.prepare('PRAGMA user_version').get() as
        | { user_version?: unknown }
        | undefined;
      const ownerRow = conn.db.prepare('SELECT owner_id FROM owner_meta LIMIT 1').get() as
        | { owner_id?: unknown }
        | undefined;
      const counts: Record<string, number> = {};
      for (const t of [
        'events',
        'turns',
        'facts',
        'episodes',
        'profile_kv',
        'reflection_experiments',
        'reflection_trials',
        'reflection_experiment_refs',
        'reflection_insights',
      ]) {
        const row = conn.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as
          | { n?: unknown }
          | undefined;
        counts[t] = Number(row?.n ?? 0);
      }
      let ftsCount = 0;
      if (conn.fts5Enabled) {
        const ftsRow = conn.db.prepare('SELECT COUNT(*) AS n FROM memory_fts').get() as
          | { n?: unknown }
          | undefined;
        ftsCount = Number(ftsRow?.n ?? 0);
      }
      return {
        ownerId: conn.ownerId,
        threadId: workerThreadId,
        dbPath: conn.dbPath,
        userVersion: Number(userVersion?.user_version ?? -1),
        ownerInDb: String(ownerRow?.owner_id ?? ''),
        fts5Enabled: conn.fts5Enabled,
        ftsCount,
        counts,
        factCount: counts['facts'] ?? 0,
      };
    }

    case 'upsertReflectionExperiment': {
      enforceKeys(
        a,
        ['expId', 'domain', 'slot', 'name', 'version', 'matcher', 'specificity', 'rationale', 'nowMs'],
        ['artifactRef', 'status', 'minTrials', 'pluginVersion'],
      );
      requireString(a['expId'], 'expId');
      requireString(a['domain'], 'domain');
      requireString(a['slot'], 'slot');
      requireString(a['name'], 'name');
      if (a['expId'].trim() === '' || a['domain'].trim() === '' || a['slot'].trim() === '' || a['name'].trim() === '') {
        throw new MemoryError('INVALID_PARAMS', 'expId/domain/slot/name 均不能为空');
      }
      requireNonNegInt(a['version'], 'version');
      requireNonNegInt(a['specificity'], 'specificity');
      requireString(a['rationale'], 'rationale');
      requireNonNegInt(a['nowMs'], 'nowMs');
      const status = typeof a['status'] === 'string' ? a['status'] : 'testing';
      if (!REFLECTION_EXP_STATUSES.has(status)) {
        throw new MemoryError('INVALID_PARAMS', `reflection experiment status 非法：${status}`);
      }
      const minTrials = a['minTrials'] ?? 10;
      requireNonNegInt(minTrials, 'minTrials');
      if (minTrials < 1) throw new MemoryError('INVALID_PARAMS', 'minTrials 必须 >= 1');
      if (typeof a['matcher'] !== 'object' || a['matcher'] === null || Array.isArray(a['matcher'])) {
        throw new MemoryError('INVALID_PARAMS', 'matcher 必须是纯对象');
      }
      const matcherJson = JSON.stringify(a['matcher']);
      const artifactRef = a['artifactRef'] === undefined || a['artifactRef'] === null ? null : String(a['artifactRef']);
      const pluginVersion = a['pluginVersion'] === undefined || a['pluginVersion'] === null ? null : String(a['pluginVersion']);
      const nowMs = a['nowMs'];

      conn.db.exec('BEGIN');
      try {
        conn.db
          .prepare(
            `INSERT INTO reflection_experiments (
               exp_id, domain, slot, name, version, matcher_json, specificity,
               artifact_ref, rationale, status, min_trials, plugin_version, created_at_ms, updated_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(exp_id) DO UPDATE SET
               name = excluded.name,
               version = excluded.version,
               matcher_json = excluded.matcher_json,
               specificity = excluded.specificity,
               artifact_ref = excluded.artifact_ref,
               rationale = excluded.rationale,
               status = excluded.status,
               min_trials = excluded.min_trials,
               plugin_version = excluded.plugin_version,
               updated_at_ms = excluded.updated_at_ms`,
          )
          .run(
            a['expId'],
            a['domain'],
            a['slot'],
            a['name'],
            a['version'],
            matcherJson,
            a['specificity'],
            artifactRef,
            a['rationale'],
            status,
            minTrials,
            pluginVersion,
            nowMs,
            nowMs,
          );
        evictOverflowReflectionExperiments(conn);
        const saved = conn.db
          .prepare('SELECT * FROM reflection_experiments WHERE exp_id = ?')
          .get(a['expId']) as Record<string, unknown>;
        conn.db.exec('COMMIT');
        return mapReflectionExperimentRow(saved);
      } catch (err: unknown) {
        safeRollback(conn.db);
        throw err;
      }
    }

    case 'updateReflectionExperimentStatus': {
      enforceKeys(a, ['expId', 'domain', 'status', 'nowMs']);
      requireString(a['expId'], 'expId');
      requireString(a['domain'], 'domain');
      requireString(a['status'], 'status');
      requireNonNegInt(a['nowMs'], 'nowMs');
      if (!REFLECTION_EXP_STATUSES.has(a['status'])) {
        throw new MemoryError('INVALID_PARAMS', `status 非法：${a['status']}`);
      }
      conn.db
        .prepare(
          `UPDATE reflection_experiments SET status = ?, updated_at_ms = ?
           WHERE exp_id = ? AND domain = ?`,
        )
        .run(a['status'], a['nowMs'], a['expId'], a['domain']);
      const row = conn.db
        .prepare('SELECT * FROM reflection_experiments WHERE exp_id = ? AND domain = ?')
        .get(a['expId'], a['domain']) as Record<string, unknown> | undefined;
      return row ? mapReflectionExperimentRow(row) : null;
    }

    case 'listReflectionExperiments': {
      enforceKeys(a, ['domain'], ['slot', 'statuses', 'limit']);
      requireString(a['domain'], 'domain');
      if (a['domain'].trim() === '') {
        throw new MemoryError('INVALID_PARAMS', 'domain 不能为空');
      }
      const limit = clampLimit(a['limit']);
      const where: string[] = ['domain = ?'];
      const sqlParams: unknown[] = [a['domain']];
      if (typeof a['slot'] === 'string' && a['slot'] !== '') {
        where.push('slot = ?');
        sqlParams.push(a['slot']);
      }
      if (Array.isArray(a['statuses']) && a['statuses'].length > 0) {
        const cleanStatuses: string[] = [];
        for (const s of a['statuses']) {
          if (typeof s !== 'string' || !REFLECTION_EXP_STATUSES.has(s)) {
            throw new MemoryError('INVALID_PARAMS', `statuses 含非法值：${String(s)}`);
          }
          cleanStatuses.push(s);
        }
        where.push(`status IN (${cleanStatuses.map(() => '?').join(', ')})`);
        sqlParams.push(...cleanStatuses);
      }
      sqlParams.push(limit);
      const rows = conn.db
        .prepare(
          `SELECT * FROM reflection_experiments WHERE ${where.join(' AND ')}
           ORDER BY specificity DESC, updated_at_ms DESC, rowid DESC LIMIT ?`,
        )
        .all(...sqlParams) as Array<Record<string, unknown>>;
      return { experiments: rows.map(mapReflectionExperimentRow) };
    }

    case 'recordReflectionTrial': {
      enforceKeys(
        a,
        ['trialId', 'expId', 'domain', 'slot', 'context', 'outcome', 'metrics', 'recordedAtMs'],
        ['timelineText', 'pluginVersion', 'maxLiveTrials'],
      );
      requireString(a['trialId'], 'trialId');
      requireString(a['expId'], 'expId');
      requireString(a['domain'], 'domain');
      requireString(a['slot'], 'slot');
      requireString(a['outcome'], 'outcome');
      if (!REFLECTION_TRIAL_OUTCOMES.has(a['outcome'])) {
        throw new MemoryError('INVALID_PARAMS', `outcome 非法：${a['outcome']}`);
      }
      requireNonNegInt(a['recordedAtMs'], 'recordedAtMs');
      let maxLiveTrials = MAX_REFLECTION_TRIALS;
      if (a['maxLiveTrials'] !== undefined) {
        if (
          typeof a['maxLiveTrials'] !== 'number' ||
          !Number.isSafeInteger(a['maxLiveTrials']) ||
          a['maxLiveTrials'] < 1 ||
          a['maxLiveTrials'] > 50_000
        ) {
          throw new MemoryError('INVALID_PARAMS', 'maxLiveTrials 必须是 1–50000 的整数');
        }
        maxLiveTrials = a['maxLiveTrials'];
      }
      if (typeof a['context'] !== 'object' || a['context'] === null || Array.isArray(a['context'])) {
        throw new MemoryError('INVALID_PARAMS', 'context 必须是纯对象');
      }
      if (typeof a['metrics'] !== 'object' || a['metrics'] === null || Array.isArray(a['metrics'])) {
        throw new MemoryError('INVALID_PARAMS', 'metrics 必须是数值字典');
      }
      const cleanMetrics: Record<string, number> = {};
      for (const [k, v] of Object.entries(a['metrics'] as Record<string, unknown>)) {
        if (typeof v !== 'number' || !Number.isFinite(v)) {
          throw new MemoryError('INVALID_PARAMS', `metrics.${k} 必须是有限数字`);
        }
        cleanMetrics[k] = v;
      }
      const timelineText = typeof a['timelineText'] === 'string' ? a['timelineText'] : '';
      const pluginVersion = a['pluginVersion'] === undefined || a['pluginVersion'] === null ? null : String(a['pluginVersion']);
      const contextJson = JSON.stringify(a['context']);
      const metricsJson = JSON.stringify(cleanMetrics);

      conn.db.exec('BEGIN');
      try {
        conn.db
          .prepare(
            `INSERT INTO reflection_trials (
               trial_id, exp_id, domain, slot, context_json, outcome, metrics_json, timeline_text, plugin_version, recorded_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            a['trialId'],
            a['expId'],
            a['domain'],
            a['slot'],
            contextJson,
            a['outcome'],
            metricsJson,
            timelineText,
            pluginVersion,
            a['recordedAtMs'],
          );
        const saved = conn.db
          .prepare('SELECT * FROM reflection_trials WHERE trial_id = ?')
          .get(a['trialId']) as Record<string, unknown>;
        const mappedSaved = mapReflectionTrialRow(saved) as unknown as ReflectionTrial;
        const existingRefRow = conn.db
          .prepare('SELECT * FROM reflection_experiment_refs WHERE exp_id = ?')
          .get(a['expId']) as Record<string, unknown> | undefined;
        const existingRef = existingRefRow ? mapReflectionExperimentRefRow(existingRefRow) : null;
        upsertReflectionExperimentRefRow(
          conn.db,
          applyTrialToExperimentReference(existingRef, mappedSaved),
        );
        evictOverflowReflectionTrials(conn, maxLiveTrials);
        conn.db.exec('COMMIT');
        return mappedSaved;
      } catch (err: unknown) {
        safeRollback(conn.db);
        throw err;
      }
    }

    case 'listReflectionExperimentReferences': {
      enforceKeys(a, ['domain'], ['slot', 'expId']);
      requireString(a['domain'], 'domain');
      if (a['domain'].trim() === '') {
        throw new MemoryError('INVALID_PARAMS', 'domain 不能为空');
      }
      const where: string[] = ['domain = ?'];
      const sqlParams: unknown[] = [a['domain']];
      if (typeof a['slot'] === 'string' && a['slot'] !== '') {
        where.push('slot = ?');
        sqlParams.push(a['slot']);
      }
      if (typeof a['expId'] === 'string' && a['expId'] !== '') {
        where.push('exp_id = ?');
        sqlParams.push(a['expId']);
      }
      const rows = conn.db
        .prepare(
          `SELECT * FROM reflection_experiment_refs WHERE ${where.join(' AND ')}
           ORDER BY updated_at_ms DESC, rowid DESC`,
        )
        .all(...sqlParams) as Array<Record<string, unknown>>;
      return { references: rows.map(mapReflectionExperimentRefRow) };
    }

    case 'queryReflectionTrials': {
      enforceKeys(a, ['domain'], ['slot', 'expId', 'outcome', 'sinceMs', 'limit']);
      requireString(a['domain'], 'domain');
      if (a['domain'].trim() === '') {
        throw new MemoryError('INVALID_PARAMS', 'domain 不能为空');
      }
      const limit = clampLimit(a['limit']);
      const where: string[] = ['domain = ?'];
      const sqlParams: unknown[] = [a['domain']];
      if (typeof a['slot'] === 'string' && a['slot'] !== '') {
        where.push('slot = ?');
        sqlParams.push(a['slot']);
      }
      if (typeof a['expId'] === 'string' && a['expId'] !== '') {
        where.push('exp_id = ?');
        sqlParams.push(a['expId']);
      }
      if (typeof a['outcome'] === 'string' && a['outcome'] !== '') {
        if (!REFLECTION_TRIAL_OUTCOMES.has(a['outcome'])) {
          throw new MemoryError('INVALID_PARAMS', `outcome 非法：${a['outcome']}`);
        }
        where.push('outcome = ?');
        sqlParams.push(a['outcome']);
      }
      if (a['sinceMs'] !== undefined) {
        requireNonNegInt(a['sinceMs'], 'sinceMs');
        where.push('recorded_at_ms >= ?');
        sqlParams.push(a['sinceMs']);
      }
      sqlParams.push(limit);
      const rows = conn.db
        .prepare(
          `SELECT * FROM reflection_trials WHERE ${where.join(' AND ')}
           ORDER BY recorded_at_ms DESC, rowid DESC LIMIT ?`,
        )
        .all(...sqlParams) as Array<Record<string, unknown>>;
      return { trials: rows.map(mapReflectionTrialRow) };
    }

    case 'upsertReflectionInsight': {
      enforceKeys(
        a,
        ['insightId', 'scope', 'kind', 'situation', 'content', 'nowMs'],
        ['pluginVersion', 'sourceEventIds'],
      );
      requireString(a['insightId'], 'insightId');
      requireString(a['scope'], 'scope');
      requireString(a['kind'], 'kind');
      if (!REFLECTION_INSIGHT_KINDS.has(a['kind'])) {
        throw new MemoryError('INVALID_PARAMS', `insight kind 非法：${a['kind']}`);
      }
      requireString(a['situation'], 'situation');
      requireString(a['content'], 'content');
      if (a['situation'].trim() === '' || a['content'].trim() === '' || a['scope'].trim() === '') {
        throw new MemoryError('INVALID_PARAMS', 'scope/situation/content 均不能为空');
      }
      requireNonNegInt(a['nowMs'], 'nowMs');
      const pluginVersion = a['pluginVersion'] === undefined || a['pluginVersion'] === null ? null : String(a['pluginVersion']);
      const sourceEventIds = Array.isArray(a['sourceEventIds'])
        ? a['sourceEventIds'].filter((x): x is string => typeof x === 'string')
        : [];
      const sourceJson = JSON.stringify(sourceEventIds);
      const nowMs = a['nowMs'];

      conn.db.exec('BEGIN');
      try {
        let targetId = a['insightId'];
        let existing = conn.db
          .prepare('SELECT insight_id, created_at_ms FROM reflection_insights WHERE insight_id = ?')
          .get(targetId) as { insight_id?: unknown; created_at_ms?: unknown } | undefined;

        if (!existing) {
          const normSit = normalizeSituationForKey(a['situation']);
          if (normSit !== '') {
            const sameScopeRows = conn.db
              .prepare("SELECT insight_id, situation, created_at_ms FROM reflection_insights WHERE scope = ? AND status = 'valid'")
              .all(a['scope']) as Array<{ insight_id?: unknown; situation?: unknown; created_at_ms?: unknown }>;
            const matched = sameScopeRows.find(
              (r) => normalizeSituationForKey(String(r.situation ?? '')) === normSit,
            );
            if (matched) {
              existing = matched;
              targetId = String(matched.insight_id);
            }
          }
        }

        let action: 'created' | 'updated';
        if (existing) {
          action = 'updated';
          conn.db
            .prepare(
              `UPDATE reflection_insights
               SET scope = ?, kind = ?, situation = ?, content = ?, plugin_version = ?,
                   source_event_ids_json = ?, status = 'valid', updated_at_ms = ?
               WHERE insight_id = ?`,
            )
            .run(
              a['scope'],
              a['kind'],
              a['situation'],
              a['content'],
              pluginVersion,
              sourceJson,
              nowMs,
              targetId,
            );
        } else {
          action = 'created';
          conn.db
            .prepare(
              `INSERT INTO reflection_insights (
                 insight_id, scope, kind, situation, content, plugin_version,
                 source_event_ids_json, status, created_at_ms, updated_at_ms
               ) VALUES (?, ?, ?, ?, ?, ?, ?, 'valid', ?, ?)`,
            )
            .run(
              targetId,
              a['scope'],
              a['kind'],
              a['situation'],
              a['content'],
              pluginVersion,
              sourceJson,
              nowMs,
              nowMs,
            );
        }

        evictOverflowReflectionInsights(conn);
        const tokens = tokenizeForIndex(`${a['situation']} ${a['content']}`);
        conn.deleteFts?.run('insight', targetId);
        if (tokens !== '') {
          conn.insertFts?.run('insight', targetId, tokens);
        }
        const saved = conn.db
          .prepare('SELECT * FROM reflection_insights WHERE insight_id = ?')
          .get(targetId) as Record<string, unknown>;
        const totalRow = conn.db
          .prepare("SELECT COUNT(*) AS n FROM reflection_insights WHERE status = 'valid'")
          .get() as { n?: unknown } | undefined;
        conn.db.exec('COMMIT');
        return {
          insight: mapReflectionInsightRow(saved),
          action,
          totalCount: Number(totalRow?.n ?? 0),
        };
      } catch (err: unknown) {
        safeRollback(conn.db);
        throw err;
      }
    }

    case 'listReflectionInsights': {
      enforceKeys(a, [], ['scopes', 'kind', 'includeRetired', 'limit']);
      const limit = clampLimit(a['limit']);
      const where: string[] = [];
      const sqlParams: unknown[] = [];
      if (a['includeRetired'] !== true) {
        where.push("status = 'valid'");
      }
      if (Array.isArray(a['scopes']) && a['scopes'].length > 0) {
        const scopes: string[] = [];
        for (const s of a['scopes']) {
          if (typeof s === 'string' && s !== '') scopes.push(s);
        }
        if (scopes.length === 0) {
          return { insights: [] };
        }
        where.push(`scope IN (${scopes.map(() => '?').join(', ')})`);
        sqlParams.push(...scopes);
      }
      if (typeof a['kind'] === 'string' && a['kind'] !== '') {
        if (!REFLECTION_INSIGHT_KINDS.has(a['kind'])) {
          throw new MemoryError('INVALID_PARAMS', `insight kind 非法：${a['kind']}`);
        }
        where.push('kind = ?');
        sqlParams.push(a['kind']);
      }
      const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
      sqlParams.push(limit);
      const rows = conn.db
        .prepare(
          `SELECT * FROM reflection_insights ${whereSql}
           ORDER BY updated_at_ms DESC, rowid DESC LIMIT ?`,
        )
        .all(...sqlParams) as Array<Record<string, unknown>>;
      return { insights: rows.map(mapReflectionInsightRow) };
    }

    case 'retireReflectionInsight': {
      enforceKeys(a, ['insightId', 'nowMs']);
      requireString(a['insightId'], 'insightId');
      requireNonNegInt(a['nowMs'], 'nowMs');
      conn.db.exec('BEGIN');
      try {
        const res = conn.db
          .prepare(
            "UPDATE reflection_insights SET status = 'retired', updated_at_ms = ? WHERE insight_id = ? AND status = 'valid'",
          )
          .run(a['nowMs'], a['insightId']);
        const removed = Number(res.changes ?? 0) > 0;
        if (removed) {
          conn.deleteFts?.run('insight', a['insightId']);
        }
        const remRow = conn.db
          .prepare("SELECT COUNT(*) AS n FROM reflection_insights WHERE status = 'valid'")
          .get() as { n?: unknown } | undefined;
        conn.db.exec('COMMIT');
        return { removed, remainingCount: Number(remRow?.n ?? 0) };
      } catch (err: unknown) {
        safeRollback(conn.db);
        throw err;
      }
    }

    default:
      throw new MemoryError('METHOD_NOT_FOUND', `未知 owner 操作：${String(method)}`);
  }
}

function enforceKeys(
  obj: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new MemoryError('INVALID_PARAMS', `操作参数含未知键：${key}`);
    }
  }
  for (const key of required) {
    if (!(key in obj)) {
      throw new MemoryError('INVALID_PARAMS', `操作参数缺少键：${key}`);
    }
  }
}

function requireString(v: unknown, where: string): asserts v is string {
  if (typeof v !== 'string') {
    throw new MemoryError('INVALID_PARAMS', `${where} 必须是字符串`);
  }
}

function requireNonNegInt(v: unknown, where: string): asserts v is number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
    throw new MemoryError('INVALID_PARAMS', `${where} 必须是非负整数`);
  }
}

function errorCodeOf(err: unknown): string {
  if (err instanceof MemoryError) return err.code;
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes('UNIQUE constraint failed')) return 'DUPLICATE';
  if (message.includes('FOREIGN KEY constraint failed')) return 'INVALID_PARAMS';
  return 'MEMORY_WORKER_UNAVAILABLE';
}

void boot();
