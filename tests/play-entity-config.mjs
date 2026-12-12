/**
 * WP2 回归：实体级游玩配置（契约 / 存储 / 控制面 / 进服透传）。
 *
 * ## 这个套件在防什么
 *
 * 游玩插件原先想给「每个伙伴不同配置」，只能在全局插件配置里手写
 * `Record<伙伴名, 配置>` JSON —— 要手敲、伙伴改名即失效。本改造把它下沉为
 * 「插件声明 Schema，内核按实体存配置」，共四条链路，缺一条就闭环不了：
 *
 * 1. **契约**：`GameAdapter` 的静态 `entityConfigSchema` / 动态 `getEntityConfigSchema`，
 *    以及 `join()` 收到 `entityConfig`；
 * 2. **存储**：`PlaySave.entityConfig` 原子落盘，旧存档无此键时正常读取；
 * 3. **控制面**：`play.entity-config.list` / `play.entity-config.set`；
 * 4. **进服**：`broker` 在 `bindBody` 前读配置、按当前 Schema 清洗后透传。
 *
 * 同时钉死三条安全边界：
 *
 * - 实体配置 Schema 含 `writeOnly: true` → 注册期/读取期都拒绝（凭据属于 identitySchema）；
 * - 动态回调抛错 / 超时 → 只隔离该插件，其他插件照常返回；
 * - 存档里混入 `$secretRef` → 按 fail-closed 判损坏，不做静默清洗。
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { check, exitCodeForFailures, summary } from './lib/harness.mjs';

const testDir = fileURLToPath(new URL('.', import.meta.url));
const distDir = process.env['WISP_DIST']
  ? isAbsolute(process.env['WISP_DIST'])
    ? process.env['WISP_DIST']
    : resolve(testDir, process.env['WISP_DIST'])
  : resolve(testDir, '../dist');

const [entityConfigMod, saveSchemaMod, saveStoreMod, controlMod] = await Promise.all([
  import(pathToFileURL(join(distDir, 'play', 'entity-config.js')).href),
  import(pathToFileURL(join(distDir, 'play', 'save-schema.js')).href),
  import(pathToFileURL(join(distDir, 'play', 'save-store.js')).href),
  import(pathToFileURL(join(distDir, 'play', 'control.js')).href),
]);

const { ENTITY_CONFIG_SCHEMA_TIMEOUT_MS, resolveEntityConfigSchema, sanitizeEntityConfig } =
  entityConfigMod;
const { PLAY_SAVE_SCHEMA_VERSION, emptySave, parsePlaySave } = saveSchemaMod;
const { PlaySaveStore } = saveStoreMod;
const { makePlayControlHandlers } = controlMod;

async function verify(name, fn) {
  try {
    const detail = await fn();
    check(name, true, typeof detail === 'string' && detail !== '' ? detail : 'ok');
  } catch (err) {
    check(name, false, err instanceof Error ? err.message : String(err));
  }
}

/** 一个最小的「适配器替身」：resolveEntityConfigSchema 只读这两个成员。 */
function adapterLike(overrides = {}) {
  return { pluginId: 'p-demo', gameId: 'demo', displayName: '演示', ...overrides };
}

const CHOICE_SCHEMA = {
  type: 'object',
  properties: {
    model: {
      type: 'string',
      title: '模型',
      oneOf: [
        { const: 'm-a', title: '模型 A' },
        { const: 'm-b', title: '模型 B' },
      ],
      default: 'm-a',
    },
    features: {
      type: 'array',
      title: '启用功能',
      items: {
        type: 'string',
        oneOf: [
          { const: 'f-x', title: '功能 X' },
          { const: 'f-y', title: '功能 Y' },
        ],
      },
      default: [],
    },
  },
};

const ADDRESS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: { host: { type: 'string' } },
  required: ['host'],
};
const IDENTITY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: { username: { type: 'string' } },
  required: ['username'],
};

const tmpRoot = await mkdtemp(join(tmpdir(), 'wisp-entity-config-'));

try {
  const dataDir = join(tmpRoot, 'data');
  const store = new PlaySaveStore({ dataDir });
  const entityId = 'ent-alpha';
  const pluginId = 'p-demo';
  const saveKey = 'p-0123456789abcdef';

  // ============ 1. Schema 解析与隔离 ============

  await verify('A. 静态 entityConfigSchema 原样返回', async () => {
    const r = await resolveEntityConfigSchema(adapterLike({ entityConfigSchema: CHOICE_SCHEMA }), entityId);
    assert.equal(r.error, null, `不应有 error，实际 ${String(r.error)}`);
    assert.deepEqual(r.schema, CHOICE_SCHEMA);
    return 'static ok';
  });

  await verify('B. 动态回调优先于静态 Schema', async () => {
    const dynamicSchema = { type: 'object', properties: { onlyDynamic: { type: 'string' } } };
    const r = await resolveEntityConfigSchema(
      adapterLike({
        entityConfigSchema: CHOICE_SCHEMA,
        getEntityConfigSchema: (id) => {
          assert.equal(id, entityId, '应把 entityId 传给回调');
          return dynamicSchema;
        },
      }),
      entityId,
    );
    assert.deepEqual(r.schema, dynamicSchema, '动态应覆盖静态');
    return 'dynamic wins';
  });

  await verify('C. 动态回调返回 null 表示「当前无需配置」，不是错误', async () => {
    const r = await resolveEntityConfigSchema(
      adapterLike({ getEntityConfigSchema: () => null }),
      entityId,
    );
    assert.equal(r.schema, null);
    assert.equal(r.error, null, 'null 不是错误');
    return 'schema=null, error=null';
  });

  await verify('D. 动态回调抛错 → 只让该插件带 schemaError，不向上抛', async () => {
    const r = await resolveEntityConfigSchema(
      adapterLike({
        getEntityConfigSchema: () => {
          throw new Error('清单读取失败');
        },
      }),
      entityId,
    );
    assert.equal(r.schema, null);
    assert.ok(r.error !== null, '应产出 schemaError');
    assert.ok(r.error.includes('清单读取失败'), `错误应保留原因，实际 ${r.error}`);
    return r.error;
  });

  await verify('E. 动态回调超时 → 降级为 schemaError（不拖垮调用方）', async () => {
    const startedAt = Date.now();
    const r = await resolveEntityConfigSchema(
      adapterLike({
        getEntityConfigSchema: () => new Promise(() => {}), // 永不 resolve
      }),
      entityId,
      { timeoutMs: 60 },
    );
    const elapsed = Date.now() - startedAt;
    assert.equal(r.schema, null);
    assert.ok(r.error !== null && r.error.includes('超时'), `应报超时，实际 ${String(r.error)}`);
    assert.ok(elapsed < 3000, `应在超时阈值附近返回，实际 ${elapsed}ms`);
    return `超时 ${elapsed}ms`;
  });

  await verify('F. 默认超时阈值为 5000ms（PLAN-FROZEN 决议）', () => {
    assert.equal(ENTITY_CONFIG_SCHEMA_TIMEOUT_MS, 5_000);
    return '5000ms';
  });

  await verify('G. 含 writeOnly 的实体配置 Schema 被拒绝（凭据属于 identitySchema）', async () => {
    const bad = {
      type: 'object',
      properties: { token: { type: 'string', writeOnly: true } },
    };
    const r = await resolveEntityConfigSchema(adapterLike({ entityConfigSchema: bad }), entityId);
    assert.equal(r.schema, null, '不得暴露该 Schema');
    assert.ok(r.error !== null && r.error.includes('writeOnly'), `应报 writeOnly，实际 ${String(r.error)}`);
    return 'writeOnly 已拒绝';
  });

  await verify('H. 含未支持关键字的 Schema 被拒绝（编译失败不等于放行）', async () => {
    const bad = { type: 'object', properties: { a: { type: 'string', format: 'uri' } } };
    const r = await resolveEntityConfigSchema(adapterLike({ entityConfigSchema: bad }), entityId);
    assert.equal(r.schema, null);
    assert.ok(r.error !== null, '应产出 schemaError');
    return '非法关键字已拒绝';
  });

  await verify('I. 未声明任何实体配置 Schema 的插件返回 null/null（既有插件零影响）', async () => {
    const r = await resolveEntityConfigSchema(adapterLike(), entityId);
    assert.equal(r.schema, null);
    assert.equal(r.error, null);
    return 'legacy adapter unaffected';
  });

  // ============ 2. 清洗（读宽） ============

  await verify('J. sanitizeEntityConfig 丢弃过期顶层键、保留已声明字段', () => {
    const r = sanitizeEntityConfig({ model: 'm-a', goneKey: 1, anotherGone: 2 }, CHOICE_SCHEMA);
    assert.deepEqual(r.config, { model: 'm-a' });
    assert.deepEqual(r.droppedKeys, ['anotherGone', 'goneKey'], '过期键应升序稳定排列');
    return 'dropped 2';
  });

  await verify('K. Schema 为 null 时整份配置都算过期（插件收不到就无从生效）', () => {
    const r = sanitizeEntityConfig({ a: 1, b: 2 }, null);
    assert.deepEqual(r.config, {});
    assert.deepEqual(r.droppedKeys, ['a', 'b']);
    return 'dropped all';
  });

  // ============ 3b. 自由字典 Schema 不得被误伤 ============
  //
  // 与 WP1 的 J2 同源问题：`additionalProperties` 为 true 或子 schema 的插件
  // 要的是自由字典，额外键是合法的。判定必须与 plugin-loader 共用同一份实现，
  // 否则「修了插件那条链路、漏了实体配置这条」的漂移会再发生一次。

  await verify('J3. additionalProperties 为子 schema 时，自由键不被剥离', () => {
    const schema = {
      type: 'object',
      properties: { known: { type: 'string' } },
      additionalProperties: { type: 'string' },
    };
    const r = sanitizeEntityConfig({ known: 'yes', freeKey: 'kept' }, schema);
    assert.deepEqual(r.config, { known: 'yes', freeKey: 'kept' }, '自由键必须保留');
    assert.deepEqual(r.droppedKeys, []);
    return 'free dict kept';
  });

  await verify('J4. additionalProperties:true 时同样保留自由键', () => {
    const schema = {
      type: 'object',
      properties: { known: { type: 'string' } },
      additionalProperties: true,
    };
    const r = sanitizeEntityConfig({ known: 'yes', anyKey: 42 }, schema);
    assert.deepEqual(r.config, { known: 'yes', anyKey: 42 });
    return 'ap:true kept';
  });

  await verify('J5. properties 为空对象时原样保留（不静默清空）', () => {
    const schema = { type: 'object', properties: {} };
    const r = sanitizeEntityConfig({ anything: 1 }, schema);
    assert.deepEqual(r.config, { anything: 1 }, '无依据的剔除应放弃，而非清空');
    return 'empty props kept';
  });

  await verify('L. 配置缺省（undefined）时清洗结果为空对象，不抛错', () => {
    const r = sanitizeEntityConfig(undefined, CHOICE_SCHEMA);
    assert.deepEqual(r.config, {});
    assert.deepEqual(r.droppedKeys, []);
    return 'empty';
  });

  // ============ 3. 存档持久化 ============

  await verify('M. 旧存档（无 entityConfig 键）读取不报错，schemaVersion 仍为 1', () => {
    const now = new Date().toISOString();
    const legacy = emptySave({ entityId, pluginId, gameId: 'demo', saveKey, now });
    assert.equal(legacy.schemaVersion, PLAY_SAVE_SCHEMA_VERSION);
    assert.equal(PLAY_SAVE_SCHEMA_VERSION, 1, '本轮明确不升存档版本');
    assert.equal('entityConfig' in legacy, false, '空存档不应凭空多出这个键');

    const parsed = parsePlaySave(legacy);
    assert.equal(parsed.ok, true, `旧档应可解析，实际 ${JSON.stringify(parsed)}`);
    return 'legacy ok';
  });

  await verify('N. 带 entityConfig 的存档可解析', () => {
    const now = new Date().toISOString();
    const withCfg = {
      ...emptySave({ entityId, pluginId, gameId: 'demo', saveKey, now }),
      entityConfig: { [pluginId]: { model: 'm-b', features: ['f-x'] } },
    };
    const parsed = parsePlaySave(withCfg);
    assert.equal(parsed.ok, true, `应可解析，实际 ${JSON.stringify(parsed)}`);
    assert.deepEqual(parsed.save.entityConfig, { [pluginId]: { model: 'm-b', features: ['f-x'] } });
    return 'entityConfig parsed';
  });

  await verify('O. entityConfig 非对象 → fail-closed 判损坏', () => {
    const now = new Date().toISOString();
    const bad = {
      ...emptySave({ entityId, pluginId, gameId: 'demo', saveKey, now }),
      entityConfig: ['not', 'an', 'object'],
    };
    const parsed = parsePlaySave(bad);
    assert.equal(parsed.ok, false);
    assert.ok(parsed.diagnostics.some((d) => d.path === '/entityConfig'));
    return 'rejected';
  });

  await verify('P. entityConfig 里混入 $secretRef → 判损坏（存档是明文的，不许带密钥指针）', () => {
    const now = new Date().toISOString();
    const bad = {
      ...emptySave({ entityId, pluginId, gameId: 'demo', saveKey, now }),
      entityConfig: { [pluginId]: { nested: { deep: { $secretRef: 'k1' } } } },
    };
    const parsed = parsePlaySave(bad);
    assert.equal(parsed.ok, false, '应判损坏');
    assert.ok(
      parsed.diagnostics.some((d) => d.message.includes('$secretRef')),
      `诊断应提到 $secretRef，实际 ${JSON.stringify(parsed.diagnostics)}`,
    );
    return 'secretRef rejected';
  });

  await verify('Q. 通过 PlaySaveStore 落盘后能原样读回（原子写 + 实体级串行）', async () => {
    const saved = await store.update(entityId, pluginId, 'demo', saveKey, (current) => ({
      ...current,
      entityConfig: { [pluginId]: { model: 'm-a', features: ['f-y'] } },
    }));
    assert.equal(saved.revision >= 1, true, 'revision 应递增');

    const read = await store.read(entityId, pluginId, 'demo', saveKey);
    assert.equal(read.exists, true);
    assert.deepEqual(read.save.entityConfig, { [pluginId]: { model: 'm-a', features: ['f-y'] } });
    return `revision=${String(saved.revision)}`;
  });

  // ============ 4. 控制面 ============

  const joinables = [
    {
      pluginId,
      gameId: 'demo',
      displayName: '演示游玩插件',
      active: true,
      saveKey,
      addressSchema: ADDRESS_SCHEMA,
      identitySchema: IDENTITY_SCHEMA,
      entityConfigSchema: CHOICE_SCHEMA,
    },
    {
      // 这个插件的动态回调会抛错 —— 必须只坏它自己
      pluginId: 'p-broken',
      gameId: 'demo2',
      displayName: '坏插件',
      active: true,
      saveKey: 'p-fedcba9876543210',
      addressSchema: ADDRESS_SCHEMA,
      identitySchema: IDENTITY_SCHEMA,
      getEntityConfigSchema: () => {
        throw new Error('故意失败');
      },
    },
    {
      // 没有实体配置能力的既有插件
      pluginId: 'p-plain',
      gameId: 'demo3',
      displayName: '普通插件',
      active: true,
      saveKey: 'p-0000111122223333',
      addressSchema: ADDRESS_SCHEMA,
      identitySchema: IDENTITY_SCHEMA,
    },
  ];

  const facade = {
    listJoinable: () => joinables,
    bindBody: async () => ({ ok: true, bodyId: 'b1' }),
    unbindBody: async () => undefined,
    bindingsOf: () => [],
    isBindingLive: () => false,
    validateAddress: () => ({ ok: true }),
    onLifecycle: () => () => {},
  };

  function makeDeps(extra = {}) {
    return {
      saves: store,
      facade,
      entityExists: (id) => id === entityId,
      ...extra,
    };
  }

  const handlers = makePlayControlHandlers(makeDeps());

  await verify('R. play.entity-config.list 返回全部游玩插件，坏插件只坏自己', async () => {
    const result = await handlers.get('play.entity-config.list')({ entityId });
    const list = result.plugins;
    assert.equal(list.length, 3, `应有 3 个插件，实际 ${list.length}`);

    const demo = list.find((p) => p.pluginId === pluginId);
    assert.ok(demo !== undefined);
    assert.deepEqual(demo.schema, CHOICE_SCHEMA);
    assert.deepEqual(demo.config, { model: 'm-a', features: ['f-y'] }, '应回显已保存配置');
    assert.equal(demo.schemaError, null);
    assert.deepEqual(demo.warnings, [], '配置合法时不应有过期键告警');

    const broken = list.find((p) => p.pluginId === 'p-broken');
    assert.equal(broken.schema, null);
    assert.ok(broken.schemaError !== null && broken.schemaError.includes('故意失败'));
    // 关键：坏插件的存在不能让上面的 demo 也失败
    assert.deepEqual(demo.schema, CHOICE_SCHEMA);

    const plain = list.find((p) => p.pluginId === 'p-plain');
    assert.equal(plain.schema, null);
    assert.equal(plain.schemaError, null, '没声明 Schema 不算错误');
    return '3 plugins, 1 isolated failure';
  });

  await verify('R2. list 对过期配置键给出 warnings（读宽提示）', async () => {
    await store.update(entityId, pluginId, 'demo', saveKey, (current) => ({
      ...current,
      entityConfig: { [pluginId]: { model: 'm-a', retired: true } },
    }));
    const result = await handlers.get('play.entity-config.list')({ entityId });
    const demo = result.plugins.find((p) => p.pluginId === pluginId);
    assert.deepEqual(demo.config, { model: 'm-a' }, '过期键不该回显成有效配置');
    assert.deepEqual(demo.warnings, ['retired'], '应提示 retired 已过期');
    return 'warnings=[retired]';
  });

  await verify('S. play.entity-config.set 严格校验并落盘', async () => {
    const saved = await handlers.get('play.entity-config.set')({
      entityId,
      pluginId,
      config: { model: 'm-b', features: ['f-x', 'f-y'] },
    });
    assert.deepEqual(saved.config, { model: 'm-b', features: ['f-x', 'f-y'] });
    assert.equal(typeof saved.revision, 'number');
    assert.equal(saved.inWorld, false, '当前不在世界内');

    const read = await store.read(entityId, pluginId, 'demo', saveKey);
    assert.deepEqual(read.save.entityConfig[pluginId], { model: 'm-b', features: ['f-x', 'f-y'] });
    return `revision=${String(saved.revision)}`;
  });

  await verify('T. set 拒绝非法值（下拉不在 oneOf 范围内）', async () => {
    let threw = null;
    try {
      await handlers.get('play.entity-config.set')({
        entityId,
        pluginId,
        config: { model: 'not-in-list' },
      });
    } catch (err) {
      threw = err;
    }
    assert.ok(threw !== null, '非法值必须拒绝');
    assert.equal(threw.code, 'INVALID_PARAMS');
    return threw.message.slice(0, 60);
  });

  await verify('U. set 拒绝未声明实体配置的插件（无意义写入）', async () => {
    let threw = null;
    try {
      await handlers.get('play.entity-config.set')({
        entityId,
        pluginId: 'p-plain',
        config: { anything: 1 },
      });
    } catch (err) {
      threw = err;
    }
    assert.ok(threw !== null, '未声明 Schema 的插件应拒绝写入');
    assert.equal(threw.code, 'INVALID_PARAMS');
    return threw.message.slice(0, 60);
  });

  await verify('V. set 拒绝世界内？不——允许保存，但要回报 inWorld 供前端提示', async () => {
    // 先把该存档置为 in-world
    await store.update(entityId, pluginId, 'demo', saveKey, (current) => ({
      ...current,
      current: { state: 'in-world', worldKey: 'wk-x', bodyId: 'b9', since: new Date().toISOString() },
      worlds: [
        {
          worldKey: 'wk-x',
          label: '测试世界',
          address: { host: '127.0.0.1' },
          addressDigest: 'd1',
          origin: 'user-declared',
          firstSeenAt: new Date().toISOString(),
          lastJoinAttemptAt: null,
          lastJoinResult: null,
          lastJoinedAt: new Date().toISOString(),
          joinCount: 1,
          failStreak: 0,
        },
      ],
    }));

    const saved = await handlers.get('play.entity-config.set')({
      entityId,
      pluginId,
      config: { model: 'm-a' },
    });
    assert.equal(saved.inWorld, true, '在世界内应回报 inWorld=true，由前端提示「下次进入世界生效」');

    // 还原成 idle 供后续断言使用
    await store.update(entityId, pluginId, 'demo', saveKey, (current) => ({
      ...current,
      current: { state: 'idle' },
    }));
    return 'inWorld=true';
  });

  await verify('W. set 对不存在的实体拒绝（继续防「给不存在的实体写存档」）', async () => {
    let threw = null;
    try {
      await handlers.get('play.entity-config.set')({
        entityId: 'ent-ghost',
        pluginId,
        config: { model: 'm-a' },
      });
    } catch (err) {
      threw = err;
    }
    assert.ok(threw !== null);
    assert.equal(threw.code, 'ENTITY_NOT_FOUND');
    return 'ENTITY_NOT_FOUND';
  });

  await verify('X. set 落盘时剔除 Schema 未声明的键（不把新脏数据存进去）', async () => {
    const saved = await handlers.get('play.entity-config.set')({
      entityId,
      pluginId,
      config: { model: 'm-a' },
    });
    assert.deepEqual(saved.config, { model: 'm-a' });
    const read = await store.read(entityId, pluginId, 'demo', saveKey);
    assert.deepEqual(read.save.entityConfig[pluginId], { model: 'm-a' });
    return 'sanitized on write';
  });

  // ============ 4b. 写侧必须与读侧用同一份 $secretRef 判定（P0 回归） ============
  //
  // 背景：`parsePlaySave` 见到裸 `$secretRef` 判存档损坏（fail-closed）。若写侧放过去，
  // 用户填一次 `{"$secretRef":"x"}` 就能把该存档写成**自己读不出的形状** —— 此后
  // 每次 read 抛 PLAY_STORE_CORRUPT，连写也进不去（update 内部先 read），只能手工删文件。

  const FREE_FORM_JOINABLE = {
    pluginId: 'p-freeform',
    gameId: 'demo-free',
    displayName: '自由表单插件',
    active: true,
    saveKey: 'p-aaaabbbbccccdddd',
    addressSchema: ADDRESS_SCHEMA,
    identitySchema: IDENTITY_SCHEMA,
    // 自由对象字段：renderSchemaForm 会退化成 JSON 文本区，用户可以粘任意 JSON
    entityConfigSchema: {
      type: 'object',
      properties: {
        extra: { type: 'object', title: '自由对象' },
      },
    },
  };

  const freeHandlers = makePlayControlHandlers({
    saves: store,
    facade: {
      ...facade,
      listJoinable: () => [FREE_FORM_JOINABLE],
    },
    entityExists: (id) => id === entityId,
  });

  await verify('X2. set 拒绝 $secretRef（避免把存档写成自己读不出的形状）', async () => {
    let threw = null;
    try {
      await freeHandlers.get('play.entity-config.set')({
        entityId,
        pluginId: 'p-freeform',
        config: { extra: { $secretRef: 'k1' } },
      });
    } catch (err) {
      threw = err;
    }
    assert.ok(threw !== null, '含 $secretRef 的配置必须拒绝');
    assert.equal(threw.code, 'INVALID_PARAMS');
    assert.ok(
      threw.message.includes('$secretRef'),
      `错误信息应说明原因，实际：${threw.message}`,
    );
    return threw.message.slice(0, 60);
  });

  await verify('X3. 拒绝后存档仍可正常读写（没有被写成损坏形状）', async () => {
    // 先写一份合法配置
    await freeHandlers.get('play.entity-config.set')({
      entityId,
      pluginId: 'p-freeform',
      config: { extra: { ok: 1 } },
    });
    // 再尝试写非法的
    let threw = null;
    try {
      await freeHandlers.get('play.entity-config.set')({
        entityId,
        pluginId: 'p-freeform',
        config: { extra: { deep: [{ $secretRef: 'k2' }] } },
      });
    } catch (err) {
      threw = err;
    }
    assert.ok(threw !== null, '嵌套数组里的 $secretRef 也必须拒绝');

    // 关键：存档必须仍然可读（没被污染）
    const read = await store.read(entityId, 'p-freeform', 'demo-free', 'p-aaaabbbbccccdddd');
    assert.equal(read.exists, true);
    assert.deepEqual(read.save.entityConfig['p-freeform'], { extra: { ok: 1 } });
    return '存档未被污染';
  });

  await verify('X4. 深层嵌套的 $secretRef 也能被写侧拦住', async () => {
    const nested = { a: { b: { c: { d: { $secretRef: 'deep' } } } } };
    let threw = null;
    try {
      await freeHandlers.get('play.entity-config.set')({
        entityId,
        pluginId: 'p-freeform',
        config: { extra: nested },
      });
    } catch (err) {
      threw = err;
    }
    assert.ok(threw !== null, '深层嵌套也必须拦住');
    return 'rejected';
  });

  await verify('X5. $secretRef 落在**已声明**字段内时必须被拦（不是靠剥键侥幸）', async () => {
    // 这条用来区分两种实现：
    //   (a) 真的在落盘前扫描 —— extra 是已声明字段，不会被 sanitize 剥掉，检查必须命中；
    //   (b) 靠「把 $secretRef 当未声明键剥掉」侥幸通过 —— 那种实现在这里会漏。
    let threw = null;
    try {
      await freeHandlers.get('play.entity-config.set')({
        entityId,
        pluginId: 'p-freeform',
        config: { extra: { $secretRef: 'declared-field' } },
      });
    } catch (err) {
      threw = err;
    }
    assert.ok(threw !== null, '已声明字段里的 $secretRef 必须被拦');
    assert.ok(threw.message.includes('$secretRef'));

    // 反证：如果实现是「先剥再查」，存档里会出现一份 {extra:{}} 之类的空壳，
    // 说明它根本没检查、只是把证据删了。这里确认存档没被改写。
    const read = await store.read(entityId, 'p-freeform', 'demo-free', 'p-aaaabbbbccccdddd');
    assert.deepEqual(
      read.save.entityConfig['p-freeform'],
      { extra: { ok: 1 } },
      '拒绝写入时不得留下任何形式的残留',
    );
    return '已声明字段也被拦';
  });

  // ============ 5. 控制面方法登记 ============

  await verify('Y. 两条新方法已登记进 PLAY_CONTROL_METHODS', async () => {
    const mod = await import(pathToFileURL(join(distDir, 'play', 'control.js')).href);
    const methods = mod.PLAY_CONTROL_METHODS;
    assert.ok(methods.includes('play.entity-config.list'), '应包含 list');
    assert.ok(methods.includes('play.entity-config.set'), '应包含 set');
    assert.equal(mod.isPlayControlMethod('play.entity-config.list'), true);
    assert.equal(mod.isPlayControlMethod('play.entity-config.set'), true);
    return `${String(methods.length)} methods`;
  });

  // ============ 6. 控制面故障隔离（getter 抛错也不能拖垮整张列表） ============

  await verify('Z. 某插件成员 getter 抛错时，只降级该条、其他插件照常返回', async () => {
    const poisonJoinable = {
      pluginId: 'p-poison',
      get gameId() {
        throw new Error('getter 炸了');
      },
      displayName: '毒插件',
      active: true,
      saveKey: 'p-1111222233334444',
      addressSchema: ADDRESS_SCHEMA,
      identitySchema: IDENTITY_SCHEMA,
      entityConfigSchema: CHOICE_SCHEMA,
    };

    const stable = {
      pluginId: 'p-stable',
      gameId: 'demo-stable',
      displayName: '稳定插件',
      active: true,
      saveKey: 'p-5555666677778888',
      addressSchema: ADDRESS_SCHEMA,
      identitySchema: IDENTITY_SCHEMA,
      entityConfigSchema: CHOICE_SCHEMA,
    };

    const h = makePlayControlHandlers({
      saves: store,
      facade: { ...facade, listJoinable: () => [poisonJoinable, stable] },
      entityExists: (id) => id === entityId,
    });

    const result = await h.get('play.entity-config.list')({ entityId });
    assert.equal(result.plugins.length, 2, `两条都应返回，实际 ${result.plugins.length}`);

    const poison = result.plugins.find((p) => p.pluginId === 'p-poison');
    assert.ok(poison !== undefined, '毒插件应作为降级条目保留');
    assert.ok(poison.schemaError !== null, '降级条目应说明原因');
    assert.equal(poison.schema, null);

    const stableEntry = result.plugins.find((p) => p.pluginId === 'p-stable');
    assert.ok(stableEntry !== undefined);
    assert.deepEqual(stableEntry.schema, CHOICE_SCHEMA, '稳定插件不应受影响');
    assert.equal(stableEntry.schemaError, null);
    return '隔离成立';
  });

  await verify('Z2. 连 pluginId 都是抛错 getter 时也不得让整张列表 reject', async () => {
    // 这是兜底路径里最坏的一种输入：兜底代码自己要读 pluginId。
    // 若兜底里再读一次 plugin.pluginId，二次抛错就逃出 try，Promise.all 整体 reject。
    const deadlyJoinable = {
      get pluginId() {
        throw new Error('pluginId getter 炸了');
      },
      gameId: 'demo-deadly',
      displayName: '致命插件',
      active: true,
      saveKey: 'p-9999888877776666',
      addressSchema: ADDRESS_SCHEMA,
      identitySchema: IDENTITY_SCHEMA,
      entityConfigSchema: CHOICE_SCHEMA,
    };

    const stable = {
      pluginId: 'p-stable2',
      gameId: 'demo-stable2',
      displayName: '稳定插件2',
      active: true,
      saveKey: 'p-2222333344445555',
      addressSchema: ADDRESS_SCHEMA,
      identitySchema: IDENTITY_SCHEMA,
      entityConfigSchema: CHOICE_SCHEMA,
    };

    const h = makePlayControlHandlers({
      saves: store,
      facade: { ...facade, listJoinable: () => [deadlyJoinable, stable] },
      entityExists: (id) => id === entityId,
    });

    let result = null;
    let threw = null;
    try {
      result = await h.get('play.entity-config.list')({ entityId });
    } catch (err) {
      threw = err;
    }
    assert.equal(threw, null, `整张列表不得 reject，实际抛错：${threw && threw.message}`);
    assert.equal(result.plugins.length, 2, `两条都应返回，实际 ${result.plugins.length}`);

    // pluginId 取不到 → 降级成 'unknown'。注意此时其它字段仍可读，
    // 所以它走的是正常路径而不是 catch 兜底，`schemaError` 为 null 是对的。
    const degraded = result.plugins.find((p) => p.pluginId === 'unknown');
    assert.ok(degraded !== undefined, '取不到 pluginId 时应降级为 unknown 而不是消失');
    assert.equal(degraded.displayName, '致命插件', '其它可读字段应照常带上');

    const stableEntry = result.plugins.find((p) => p.pluginId === 'p-stable2');
    assert.ok(stableEntry !== undefined, '稳定插件不受影响');
    return 'pluginId getter 抛错也不击穿';
  });

  // ============ 7. 写侧规模闸（P0 回归：上限不能只加在读侧） ============

  await verify('AA. 超过体积上限的配置在写入时就被拒绝（不会写进读不出的存档）', async () => {
    // 造一个超限配置：单个大字符串塞进自由对象字段
    const bigValue = 'x'.repeat(20_000);
    let threw = null;
    try {
      await freeHandlers.get('play.entity-config.set')({
        entityId,
        pluginId: 'p-freeform',
        config: { extra: { blob: bigValue } },
      });
    } catch (err) {
      threw = err;
    }
    assert.ok(threw !== null, '超限配置必须被拒绝');
    assert.equal(threw.code, 'INVALID_PARAMS');
    assert.ok(
      threw.message.includes('超过上限'),
      `错误信息应说明超限，实际：${threw.message}`,
    );

    // 关键：存档必须仍然可读（没有变成砖）
    const read = await store.read(entityId, 'p-freeform', 'demo-free', 'p-aaaabbbbccccdddd');
    assert.equal(read.exists, true, '存档应仍可读');
    assert.deepEqual(
      read.save.entityConfig['p-freeform'],
      { extra: { ok: 1 } },
      '被拒绝的写入不得污染存档',
    );
    return '超限写入被拒且存档完好';
  });

  await verify('AB. PlaySaveStore 写前自检：任何「写得出读不回」的形状都被兜住', async () => {
    // 直接对 store 下手，绕过 control 层的闸门，验证底层自检确实生效。
    // 构造一份超限的 entityConfig（超过 MAX_ENTITY_CONFIG_BYTES）。
    const huge = { extra: { blob: 'y'.repeat(20_000) } };
    let threw = null;
    try {
      await store.update(entityId, 'p-freeform', 'demo-free', 'p-aaaabbbbccccdddd', (current) => ({
        ...current,
        entityConfig: { 'p-freeform': huge },
      }));
    } catch (err) {
      threw = err;
    }
    assert.ok(threw !== null, '写前自检必须拦下超限存档');
    assert.ok(
      threw.message.includes('自检未通过'),
      `错误应说明是自检拦下的，实际：${threw.message}`,
    );

    // 存档仍可读，且内容未被这次失败写入改变
    const read = await store.read(entityId, 'p-freeform', 'demo-free', 'p-aaaabbbbccccdddd');
    assert.equal(read.exists, true, '存档应仍可读');
    assert.deepEqual(read.save.entityConfig['p-freeform'], { extra: { ok: 1 } });
    return '自检兜住了绕过 control 的写入';
  });
} finally {
  await rm(tmpRoot, { recursive: true, force: true });
}

process.exit(exitCodeForFailures());
