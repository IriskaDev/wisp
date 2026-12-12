/**
 * MK29：内置插件 `wisp-builtin-vfs` —— 通用 POSIX 虚拟文件系统工具集。
 *
 * 覆盖 9 组：
 *   1. 纯聊天实体（零挂载）下 4 个 `fs_*` 全隐藏，`vfs-tools` 提示词上下文返回 null。
 *   2. 多挂载点聚合、实体级隔离、`hasAccess` 门控与 Fiber dispose 自动卸载。
 *   3. `loops` 隔离；全只读挂载自动隐藏 `fs_edit`。
 *   4. 路径穿越拒载（`..` / NUL / 反斜杠 / 盘符 / 双斜杠 / 控制字符）。
 *   5. `fs_read` 分页与越界语义。
 *   6. `fs_grep` 纯文本 / 正则 / 非法正则 / 长行截断 / 逐行匹配防 ReDoS。
 *   7. `fs_edit` 参数校验 / 预检唯一命中 / 只读拦截 / 委托写回。
 *   8. 子插件经 `ctx.inject(['vfs'], ...)` 通过 Cordis shadow proxy 调用 `ctx.vfs`。
 *   9. ops 原语：globMatches、readVfsSlice 字节上限与 grep 文件/字节上限。
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { check, exitCodeForFailures, summary } from './lib/harness.mjs';

const testDir = fileURLToPath(new URL('.', import.meta.url));
const distDir = process.env['WISP_DIST']
  ? resolve(testDir, process.env['WISP_DIST'])
  : resolve(testDir, '../dist');
const distUrl = (rel) => pathToFileURL(join(distDir, rel)).href;

const corePluginMod = await import(distUrl('core-plugin/index.js'));
const toolRegistryMod = await import(distUrl('loop/tool-registry.js'));
const promptRegistryMod = await import(distUrl('loop/prompt-registry.js'));
const gateMod = await import(distUrl('kernel/gate.js'));
const clockMod = await import(distUrl('kernel/clock.js'));
const vfsMod = await import(distUrl('builtin-plugins/vfs/index.js'));
const opsMod = await import(distUrl('builtin-plugins/vfs/ops.js'));

const { CordisHost } = corePluginMod;
const { ToolRegistryService } = toolRegistryMod;
const { PromptRegistryService } = promptRegistryMod;
const { Gate } = gateMod;
const { ManualClock } = clockMod;

const vfsPlugin = vfsMod.default;
const FS_LS = vfsMod.FS_LS_TOOL_NAME;
const FS_READ = vfsMod.FS_READ_TOOL_NAME;
const FS_GREP = vfsMod.FS_GREP_TOOL_NAME;
const FS_EDIT = vfsMod.FS_EDIT_TOOL_NAME;
const VFS_CONTEXT_NAME = vfsMod.VFS_CONTEXT_NAME;

async function test(label, fn) {
  try {
    const detail = await fn();
    check(label, true, typeof detail === 'string' && detail !== '' ? detail : 'ok');
  } catch (err) {
    check(label, false, err instanceof Error ? (err.stack ?? err.message) : String(err));
  }
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

function makeFakeMemory(entityId) {
  return {
    ownerBadge: `owner:${entityId}`,
    async append() {},
    async readRecent() {
      return [];
    },
    async search() {
      return [];
    },
    async recall() {
      return { profile: [], recentEpisodes: [], matchedMemories: [] };
    },
    async retract() {},
    async inspect() {
      return {
        ownerId: entityId,
        threadId: 0,
        dbPath: `:memory:${entityId}`,
        userVersion: 3,
        ownerInDb: entityId,
        counts: {},
      };
    },
  };
}

function makeEntityParams(entityId) {
  return {
    entityId,
    memory: makeFakeMemory(entityId),
    persona: {
      files: {
        'IDENTITY.md': `我叫小喵 (${entityId})`,
        'CONDUCT.md': '实战中谨慎观察再行动',
        'SPEECH_STYLE.md': '自然第一人称口吻',
        'RELATIONSHIPS.md': '',
      },
      fingerprint: `fp-${entityId}`,
      bytes: {
        'IDENTITY.md': 24,
        'CONDUCT.md': 30,
        'SPEECH_STYLE.md': 24,
        'RELATIONSHIPS.md': 0,
      },
    },
    config: {
      schemaVersion: 1,
      id: entityId,
      displayName: entityId,
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:00:00.000Z',
      configVersion: 1,
      persona: { dir: 'persona', fingerprint: `fp-${entityId}` },
      model: {
        providerId: 'stub',
        modelId: 'stub-model',
        params: {
          temperature: 0.7,
          topP: 1,
          maxOutputTokens: null,
          contextWindowTokens: 8192,
          timeoutMs: 10_000,
        },
      },
      flags: { memory: 'full', idle: false },
    },
  };
}

function makeTrigger(overrides = {}) {
  return {
    eventId: overrides.eventId ?? 'ev-vfs-1',
    sourceKind: overrides.sourceKind ?? 'ui',
    sourceActorId: overrides.sourceActorId ?? 'actor-vfs',
    taskType: overrides.taskType ?? 'chat',
    content: overrides.content ?? '看看现在有什么',
    allowSilence: overrides.allowSilence ?? false,
    ...overrides,
  };
}

async function createHarness() {
  const dir = await mkdtemp(join(tmpdir(), 'wisp-vfs-'));
  const clock = new ManualClock(1_700_000_000_000);
  const gate = new Gate();
  gate.setPhase('running');

  const host = new CordisHost({
    kernel: { bootId: 'boot-vfs', dataDir: dir, gate, clock, version: '0.3.0' },
    turnExecutor: undefined,
  });

  const toolRegistry = new ToolRegistryService(host.rootCtx);
  const promptRegistry = new PromptRegistryService(host.rootCtx);

  return {
    dir,
    clock,
    host,
    toolRegistry,
    promptRegistry,
    async cleanup() {
      await host.dispose().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function makeToolExec(scope, overrides = {}) {
  const trigger = overrides.trigger ?? makeTrigger();
  return {
    entityId: scope.entityId,
    loopId: overrides.loopId ?? 'main',
    loopKind: overrides.loopKind ?? 'main',
    turnId: overrides.turnId ?? 'turn-vfs-1',
    callId: overrides.callId ?? 'call-vfs-1',
    trigger,
    stamp: { epoch: 1, workId: 'w-1' },
    signal: new AbortController().signal,
    memory: scope.memory,
    concludeTurn() {},
    deferContext() {},
    recordExternalSpeech() {},
  };
}

async function execTool(harness, scope, name, args = {}, overrides = {}) {
  const results = await harness.toolRegistry.executeBatch(
    [{ callId: `call-${Math.random().toString(36).slice(2, 8)}`, name, arguments: args }],
    (call) => makeToolExec(scope, { ...overrides, callId: call.callId }),
    scope.ctx,
  );
  const first = results[0];
  let parsed;
  try {
    parsed = JSON.parse(first.content);
  } catch {
    parsed = first.content;
  }
  return { isError: first.isError, content: first.content, value: parsed };
}

async function listVisibleNames(harness, scope, loopKind = 'main') {
  const tools = await harness.toolRegistry.listVisible({
    scope,
    loopId: loopKind,
    loopKind,
    trigger: makeTrigger(),
  });
  return tools.map((t) => t.name);
}

async function renderVfsContext(harness, scope, loopKind = 'main') {
  const providers = harness.promptRegistry.listContextProviders(loopKind, scope.ctx);
  const provider = providers.find((p) => p.name === VFS_CONTEXT_NAME);
  if (provider === undefined) return { found: false, text: null };
  const text = await provider.render(scope, makeTrigger());
  return { found: true, text };
}

/** In-memory file tree mount used by most cases. */
function makeTreeMount(overrides = {}) {
  const files = new Map(Object.entries(overrides.files ?? {}));
  const edits = [];
  const spec = {
    mountPath: overrides.mountPath ?? 'notes',
    description: overrides.description ?? '测试用笔记树',
    loops: overrides.loops ?? ['main', 'reflection'],
    ...(overrides.hasAccess === undefined ? {} : { hasAccess: overrides.hasAccess }),
    ...(overrides.entityId === undefined ? {} : { entityId: overrides.entityId }),
    list(_access, relPath, options) {
      const prefix = relPath === '' ? '' : `${relPath}/`;
      const dirs = new Set();
      const out = [];
      for (const path of files.keys()) {
        if (!path.startsWith(prefix)) continue;
        const rest = path.slice(prefix.length);
        const slash = rest.indexOf('/');
        if (slash >= 0) {
          const dir = rest.slice(0, slash);
          if (!dirs.has(dir)) {
            dirs.add(dir);
            out.push({ path: `${prefix}${dir}`, kind: 'dir' });
          }
          continue;
        }
        const content = files.get(path) ?? '';
        out.push({
          path,
          kind: 'file',
          bytes: Buffer.byteLength(content, 'utf8'),
          lines: content === '' ? 0 : content.split('\n').length,
          readonly: overrides.readonlyFiles?.has?.(path) === true,
        });
      }
      if (options?.includeHidden === true) {
        out.push({ path: `${prefix}.hidden`, kind: 'file', bytes: 1, lines: 1 });
      }
      return out;
    },
    read(_access, relPath) {
      if (!files.has(relPath)) return null;
      return {
        content: files.get(relPath),
        readonly: overrides.readonlyFiles?.has?.(relPath) === true,
      };
    },
    listSearchableFiles(_access, relPrefix = '') {
      const prefix = relPrefix === '' ? '' : relPrefix;
      return [...files.entries()]
        .filter(([path]) => prefix === '' || path === prefix || path.startsWith(`${prefix}/`))
        .map(([path, content]) => ({ path, content }));
    },
  };
  if (overrides.readonly !== true) {
    spec.edit = (_access, relPath, input) => {
      files.set(relPath, input.nextContent);
      edits.push({ relPath, input });
      return { ok: true, result: { written: true } };
    };
  }
  return { spec, files, edits };
}

const longText = (lines) =>
  Array.from({ length: lines }, (_, i) => `line ${i + 1} content`).join('\n');

// ---------------------------------------------------------------------------
// 1. Zero-mount chat entity: no tools, no prompt injection
// ---------------------------------------------------------------------------

console.log('=== wisp-builtin-vfs Tests ===');

await test('1. 纯聊天实体零挂载：4 个 fs_* 全隐藏且 vfs-tools 渲染 null', async () => {
  const harness = await createHarness();
  try {
    assert.equal(vfsMod.name, 'wisp-builtin-vfs');
    await harness.host.rootCtx.plugin(vfsPlugin);
    assert.ok(harness.host.rootCtx.vfs, 'ctx.vfs 必须同步挂载');

    assert.deepEqual(vfsMod.VFS_TOOL_NAMES, [FS_LS, FS_READ, FS_GREP, FS_EDIT]);

    const scope = await harness.host.entities.attachEntity(makeEntityParams('chat-only'));
    const visible = await listVisibleNames(harness, scope);
    for (const name of vfsMod.VFS_TOOL_NAMES) {
      assert.ok(!visible.includes(name), `零挂载时不应暴露 ${name}`);
    }

    const rendered = await renderVfsContext(harness, scope);
    assert.equal(rendered.found, true, 'vfs-tools provider 应已注册');
    assert.equal(rendered.text, null, '零可见挂载时必须返回 null（零 token 注入）');

    const mounts = await harness.host.rootCtx.vfs.listMounts({
      entityId: scope.entityId,
      loopKind: 'main',
    });
    assert.deepEqual(mounts, []);
    assert.equal(
      await harness.host.rootCtx.vfs.hasVisibleMounts({
        entityId: scope.entityId,
        loopKind: 'main',
      }),
      false,
    );
    // 公共 Service 门面不得泄漏内部清表或路由方法
    assert.equal(typeof harness.host.rootCtx.vfs.clearMounts, 'undefined');
    assert.equal(typeof harness.host.rootCtx.vfs.resolveTarget, 'undefined');
    assert.equal(typeof harness.host.rootCtx.vfs.clearAll, 'undefined');
    return 'tools hidden, context null';
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. Multiple mounts, entity isolation, hasAccess, fiber disposal
// ---------------------------------------------------------------------------

await test('2. 多挂载聚合、实体级隔离、hasAccess 门控与 Fiber dispose 自动卸载', async () => {
  const harness = await createHarness();
  try {
    await harness.host.rootCtx.plugin(vfsPlugin);
    const scopeA = await harness.host.entities.attachEntity(makeEntityParams('ent-a'));
    const scopeB = await harness.host.entities.attachEntity(makeEntityParams('ent-b'));

    // 全局挂载 1：notes（可写）
    const treeOne = makeTreeMount({ mountPath: 'notes', files: { 'a.md': 'hello' } });
    const disposeOne = harness.host.rootCtx.vfs.mount(treeOne.spec);

    // 全局挂载 2：docs（只读），仅对 ent-a 可见
    const treeTwo = makeTreeMount({
      mountPath: 'docs',
      readonly: true,
      files: { 'guide.md': '# guide' },
      hasAccess: (access) => access.entityId === 'ent-a',
    });
    const disposeTwo = harness.host.rootCtx.vfs.mount(treeTwo.spec);

    // 实体级挂载：只有 ent-b 能看到
    const treeThree = makeTreeMount({
      mountPath: 'private',
      entityId: 'ent-b',
      files: { 'secret.txt': 'hidden' },
    });
    harness.host.rootCtx.vfs.mount(treeThree.spec);

    const mountsA = await harness.host.rootCtx.vfs.listMounts({
      entityId: 'ent-a',
      loopKind: 'main',
    });
    assert.deepEqual(
      mountsA.map((m) => m.mountPath),
      ['docs', 'notes'],
      'A 应看到 docs + notes',
    );
    assert.equal(mountsA.find((m) => m.mountPath === 'docs').writable, false);
    assert.equal(mountsA.find((m) => m.mountPath === 'notes').writable, true);

    const mountsB = await harness.host.rootCtx.vfs.listMounts({
      entityId: 'ent-b',
      loopKind: 'main',
    });
    assert.deepEqual(
      mountsB.map((m) => m.mountPath),
      ['notes', 'private'],
      'B 不应看到 hasAccess 拒绝的 docs',
    );

    // fs_ls 根目录只列出本实体可见挂载
    const lsA = await execTool(harness, scopeA, FS_LS, {});
    assert.equal(lsA.isError, false);
    assert.deepEqual(
      lsA.value.entries.map((e) => e.path),
      ['docs/', 'notes/'],
    );
    const lsB = await execTool(harness, scopeB, FS_LS, {});
    assert.deepEqual(
      lsB.value.entries.map((e) => e.path),
      ['notes/', 'private/'],
    );

    // 实体级挂载优先于同名全局挂载
    const shadowGlobal = makeTreeMount({ mountPath: 'private', files: { 'g.txt': 'global' } });
    const disposeShadow = harness.host.rootCtx.vfs.mount(shadowGlobal.spec);
    const readScoped = await execTool(harness, scopeB, FS_READ, { path: 'private/secret.txt' });
    assert.equal(readScoped.isError, false);
    assert.equal(readScoped.value.content, '   1 | hidden');
    assert.equal(readScoped.value.path, 'private/secret.txt');

    // 同名挂载必须只枚举一次，且可写判定要与实际解析到的那个挂载一致
    const mountsAfterShadow = await harness.host.rootCtx.vfs.listMounts({
      entityId: 'ent-b',
      loopKind: 'main',
    });
    assert.deepEqual(
      mountsAfterShadow.map((m) => m.mountPath),
      ['notes', 'private'],
      '同名全局挂载不得导致 private 被重复枚举',
    );
    const shadowedEntry = mountsAfterShadow.find((m) => m.mountPath === 'private');
    assert.equal(shadowedEntry.writable, true, '解析到的是实体级可写挂载');
    const lsAfterShadow = await execTool(harness, scopeB, FS_LS, {});
    assert.deepEqual(
      lsAfterShadow.value.entries.map((e) => e.path),
      ['notes/', 'private/'],
      '根目录列表同样不得重复',
    );

    // hasAccess 抛错视同不可见（不炸）
    const throwing = makeTreeMount({
      mountPath: 'boom',
      hasAccess: () => {
        throw new Error('nope');
      },
      files: { 'x.txt': 'x' },
    });
    harness.host.rootCtx.vfs.mount(throwing.spec);
    const mountsAfterBoom = await harness.host.rootCtx.vfs.listMounts({
      entityId: 'ent-a',
      loopKind: 'main',
    });
    assert.ok(!mountsAfterBoom.some((m) => m.mountPath === 'boom'), 'hasAccess 抛错应视为不可见');

    // dispose() 自动卸载
    disposeOne();
    const mountsAfterDispose = await harness.host.rootCtx.vfs.listMounts({
      entityId: 'ent-a',
      loopKind: 'main',
    });
    assert.ok(!mountsAfterDispose.some((m) => m.mountPath === 'notes'), 'dispose 后 notes 应消失');
    disposeOne(); // 幂等
    disposeTwo();
    disposeShadow();

    // 重复挂载同一 (entityId, mountPath) 必须拒绝
    const dupA = makeTreeMount({ mountPath: 'notes' });
    const disposeDup = harness.host.rootCtx.vfs.mount(dupA.spec);
    assert.throws(() => harness.host.rootCtx.vfs.mount(makeTreeMount({ mountPath: 'notes' }).spec), /挂载路径冲突/);
    disposeDup();
    assert.throws(() => harness.host.rootCtx.vfs.mount({ ...makeTreeMount().spec, mountPath: 'Bad Path' }), /非法挂载路径/);

    // entityId: '' / 空白不得静默降级全局挂载；'*' 不得与全局冲突；loops 必须严格校验并冻结
    assert.throws(() => harness.host.rootCtx.vfs.mount({ ...makeTreeMount({ mountPath: 'emptyid' }).spec, entityId: '' }), /entityId 非法/);
    assert.throws(() => harness.host.rootCtx.vfs.mount({ ...makeTreeMount({ mountPath: 'emptyid' }).spec, entityId: '   ' }), /entityId 非法/);
    assert.throws(() => harness.host.rootCtx.vfs.mount({ ...makeTreeMount({ mountPath: 'badloops' }).spec, loops: 'main' }), /loops/);
    assert.throws(() => harness.host.rootCtx.vfs.mount({ ...makeTreeMount({ mountPath: 'badloops' }).spec, loops: [] }), /loops/);

    const starTree = makeTreeMount({ mountPath: 'shared', entityId: '*', files: { 's.txt': 'star' } });
    const globalSame = makeTreeMount({ mountPath: 'shared', files: { 'g.txt': 'global' } });
    const disposeStar = harness.host.rootCtx.vfs.mount(starTree.spec);
    const disposeGlobalSame = harness.host.rootCtx.vfs.mount(globalSame.spec);
    assert.equal((await execTool(harness, scopeA, FS_READ, { path: 'shared/g.txt' })).value.content, '   1 | global');
    disposeStar();
    disposeGlobalSame();

    // 在实体作用域插件（onAttach 下的 scope.ctx）上挂载：省略 entityId 自动绑定该实体，
    // 不得泄漏给其他实体，显式传他人 entityId 抛越权；且 listMounts/hasVisibleMounts 同受作用域隔离
    const mountErrors = [];
    let scopeCtxA = null;
    await harness.host.rootCtx.plugin({
      name: 'test-entity-scoped-vfs-mount',
      inject: ['entities', 'vfs'],
      apply(ctx) {
        ctx.entities.onAttach((attachedScope) => {
          if (attachedScope.entityId !== 'ent-a') return;
          scopeCtxA = attachedScope.ctx;
          const scopedMount = makeTreeMount({ mountPath: 'own', files: { 'mine.txt': 'secret-a' } });
          attachedScope.ctx.vfs.mount({ ...scopedMount.spec, entityId: undefined });
          try {
            attachedScope.ctx.vfs.mount(makeTreeMount({ mountPath: 'hijack', entityId: 'ent-b' }).spec);
          } catch (err) {
            mountErrors.push(err);
          }
        });
      },
    });
    assert.ok(scopeCtxA !== null);
    await assert.rejects(() => scopeCtxA.vfs.listMounts(), /跨实体访问越权/);
    await assert.rejects(
      () => scopeCtxA.vfs.listMounts({ entityId: 'ent-b', loopKind: 'main' }),
      /跨实体访问越权/,
    );
    await assert.rejects(
      () => scopeCtxA.vfs.hasVisibleMounts({ entityId: 'ent-b', loopKind: 'main' }),
      /跨实体访问越权/,
    );
    const selfList = await scopeCtxA.vfs.listMounts({ entityId: 'ent-a', loopKind: 'main' });
    assert.ok(selfList.some((m) => m.mountPath === 'own'));
    assert.equal(await scopeCtxA.vfs.hasVisibleMounts({ entityId: 'ent-a', loopKind: 'main' }), true);
    assert.deepEqual(await harness.host.rootCtx.vfs.listMounts({ entityId: '', loopKind: 'main' }), []);
    assert.equal(await harness.host.rootCtx.vfs.hasVisibleMounts({ entityId: '', loopKind: 'main' }), false);

    const mountsForAOwn = await harness.host.rootCtx.vfs.listMounts({ entityId: 'ent-a', loopKind: 'main' });
    const mountsForBOwn = await harness.host.rootCtx.vfs.listMounts({ entityId: 'ent-b', loopKind: 'main' });
    assert.ok(mountsForAOwn.some((m) => m.mountPath === 'own' && m.entityScoped === true), 'onAttach scope.ctx 挂载应自动归属该实体');
    assert.ok(!mountsForBOwn.some((m) => m.mountPath === 'own'), 'scope.ctx 挂载绝不能泄漏到实体 B');
    assert.equal(mountErrors.length, 1);
    assert.match(String(mountErrors[0]), /跨实体挂载越权/);

    // 实体级挂载 fail-closed：scoped 拒绝时绝不能回退到同名全局挂载
    const globalOpen = makeTreeMount({ mountPath: 'layered', files: { 'g.txt': 'global-data' } });
    const scopedDeny = makeTreeMount({
      mountPath: 'layered',
      entityId: 'ent-a',
      hasAccess: () => false,
      files: { 's.txt': 'scoped-data' },
    });
    const disposeLayeredGlobal = harness.host.rootCtx.vfs.mount(globalOpen.spec);
    const disposeLayeredScoped = harness.host.rootCtx.vfs.mount(scopedDeny.spec);
    const failClosedRead = await execTool(harness, scopeA, FS_READ, { path: 'layered/g.txt' });
    assert.equal(failClosedRead.value.ok, false, 'scoped 拒绝访问时严禁回退全局挂载');
    assert.equal(failClosedRead.value.code, 'not-found');
    // 无 accessCtx 的 listMounts({ requireWritable: true }) 也不应被同名只读全局挂载遮蔽可写实体挂载
    const roGlobal = makeTreeMount({ mountPath: 'mixed', readonly: true, files: { 'r.txt': 'r' } });
    const rwEntity = makeTreeMount({ mountPath: 'mixed', entityId: 'ent-a', files: { 'w.txt': 'w' } });
    const disposeRoG = harness.host.rootCtx.vfs.mount(roGlobal.spec);
    const disposeRwE = harness.host.rootCtx.vfs.mount(rwEntity.spec);
    const adminWritable = await harness.host.rootCtx.vfs.listMounts(undefined, { requireWritable: true });
    assert.ok(adminWritable.some((m) => m.mountPath === 'mixed' && m.writable === true));
    disposeRoG();
    disposeRwE();
    disposeLayeredScoped();
    disposeLayeredGlobal();

    // loops 数组原地篡改防御 + fs_ls 根/子目录/glob/includeHidden/非前缀条目隐藏判定
    const mutableLoops = ['main'];
    const treeLoops = makeTreeMount({
      mountPath: 'subls',
      loops: mutableLoops,
      files: {
        'dir/a.js': 'a',
        'dir/b.txt': 'b',
      },
    });
    const disposeSubLs = harness.host.rootCtx.vfs.mount(treeLoops.spec);
    mutableLoops.push('reflection');
    const reflMountsForA = await harness.host.rootCtx.vfs.listMounts({
      entityId: 'ent-a',
      loopKind: 'reflection',
    });
    assert.equal(
      reflMountsForA.some((m) => m.mountPath === 'subls'),
      false,
      'mount 后修改原 loops 数组不得影响 subls 可见性',
    );
    const rootGlob = await execTool(harness, scopeA, FS_LS, { glob: 'sub*' });
    assert.deepEqual(rootGlob.value.entries.map((e) => e.path), ['subls/']);
    const dirNoHidden = await execTool(harness, scopeA, FS_LS, { path: 'subls/dir', glob: '*.js' });
    assert.deepEqual(dirNoHidden.value.entries.map((e) => e.path), ['subls/dir/a.js']);
    const dirWithHidden = await execTool(harness, scopeA, FS_LS, { path: 'subls/dir', includeHidden: true });
    assert.ok(dirWithHidden.value.entries.some((e) => e.path === 'subls/dir/.hidden'));
    // 挂载体对子目录返回未拼目录前缀的相对名时不得切穿文件名误判成隐藏文件
    const shortNameMount = {
      mountPath: 'shortname',
      list: () => [{ path: 'foo.js/', kind: 'dir' }, { path: '.dotdir/', kind: 'dir' }],
      read: () => null,
    };
    const disposeShort = harness.host.rootCtx.vfs.mount(shortNameMount);
    const shortLs = await execTool(harness, scopeA, FS_LS, { path: 'shortname/fo', glob: 'foo*' });
    assert.deepEqual(shortLs.value.entries.map((e) => e.path), ['shortname/foo.js/']);
    disposeShort();
    disposeSubLs();

    return 'aggregation + isolation + disposal ok';
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. loops isolation & read-only => fs_edit hidden
// ---------------------------------------------------------------------------

await test('3. loops 隔离与全只读挂载自动隐藏 fs_edit', async () => {
  const harness = await createHarness();
  try {
    await harness.host.rootCtx.plugin(vfsPlugin);
    const scope = await harness.host.entities.attachEntity(makeEntityParams('ent-loops'));

    // 仅 reflection 循环可见的挂载
    const reflOnly = makeTreeMount({
      mountPath: 'reflexonly',
      loops: ['reflection'],
      files: { 'r.md': 'r' },
    });
    const disposeRefl = harness.host.rootCtx.vfs.mount(reflOnly.spec);

    assert.equal(
      await harness.host.rootCtx.vfs.hasVisibleMounts({
        entityId: scope.entityId,
        loopKind: 'main',
      }),
      false,
      'main 循环不应看到仅 reflection 的挂载',
    );
    assert.equal(
      await harness.host.rootCtx.vfs.hasVisibleMounts({
        entityId: scope.entityId,
        loopKind: 'reflection',
      }),
      true,
    );

    const mainVisible = await listVisibleNames(harness, scope, 'main');
    assert.ok(!mainVisible.includes(FS_LS), 'main 循环零可见挂载时 fs_ls 应隐藏');
    const reflVisible = await listVisibleNames(harness, scope, 'reflection');
    assert.ok(reflVisible.includes(FS_LS), 'reflection 循环应看到 fs_ls');
    assert.ok(reflVisible.includes(FS_EDIT), 'reflection 下可写挂载应看到 fs_edit');

    const mainCtx = await renderVfsContext(harness, scope, 'main');
    assert.equal(mainCtx.text, null);
    const reflCtx = await renderVfsContext(harness, scope, 'reflection');
    assert.ok(typeof reflCtx.text === 'string' && reflCtx.text.includes('reflexonly/'));

    disposeRefl();

    // 全只读挂载 → fs_edit 隐藏，fs_read 仍可见
    const roTree = makeTreeMount({ mountPath: 'rodocs', readonly: true, files: { 'a.md': 'a' } });
    harness.host.rootCtx.vfs.mount(roTree.spec);
    const roVisible = await listVisibleNames(harness, scope, 'main');
    assert.ok(roVisible.includes(FS_READ), '只读挂载仍应暴露 fs_read');
    assert.ok(roVisible.includes(FS_LS));
    assert.ok(roVisible.includes(FS_GREP));
    assert.ok(!roVisible.includes(FS_EDIT), '全只读挂载必须隐藏 fs_edit');

    const roCtx = await renderVfsContext(harness, scope, 'main');
    assert.ok(roCtx.text.includes('只读'), '只读挂载的提示词应说明不可写');

    // 只读挂载上的 fs_edit 即使被直接调用（绕过 restrict 隐藏）也必须被拒
    const denied = await execTool(harness, scope, FS_EDIT, {
      path: 'rodocs/a.md',
      oldText: 'a',
      newText: 'b',
    });
    assert.equal(denied.isError, true, `受限工具必须被管道直接拒绝：${JSON.stringify(denied)}`);
    assert.match(String(denied.content), /受限不可调用/);

    return 'loops isolation + readonly gating ok';
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. Path traversal rejection
// ---------------------------------------------------------------------------

await test('4. 路径穿越拒载（..、NUL、反斜杠、盘符、双斜杠、控制字符）', async () => {
  const harness = await createHarness();
  try {
    await harness.host.rootCtx.plugin(vfsPlugin);
    const scope = await harness.host.entities.attachEntity(makeEntityParams('ent-path'));
    const tree = makeTreeMount({ mountPath: 'notes', files: { 'safe.md': 'ok' } });
    harness.host.rootCtx.vfs.mount(tree.spec);

    const badPaths = [
      'notes/../etc/passwd',
      'notes/./safe.md',
      'notes//safe.md',
      '..',
      '../notes/safe.md',
    ];
    for (const bad of badPaths) {
      const res = await execTool(harness, scope, FS_READ, { path: bad });
      assert.equal(res.isError, false, `${bad} 不应抛错，应返回结构化错误`);
      assert.equal(res.value.ok, false, `${bad} 必须被拒`);
      assert.equal(res.value.code, 'invalid-path', `${bad} 应报 invalid-path`);
    }

    const nul = await execTool(harness, scope, FS_READ, { path: 'notes/safe\u0000.md' });
    assert.equal(nul.value.ok, false);
    assert.match(nul.value.message, /nul-byte/);

    const backslash = await execTool(harness, scope, FS_READ, { path: 'notes\\safe.md' });
    assert.equal(backslash.value.ok, false);
    assert.match(backslash.value.message, /backslash/);

    const drive = await execTool(harness, scope, FS_READ, { path: 'C:/win/notes.md' });
    assert.equal(drive.value.ok, false);
    assert.match(drive.value.message, /colon/);

    const ctrl = await execTool(harness, scope, FS_READ, { path: 'notes/a\u0007.md' });
    assert.equal(ctrl.value.ok, false);
    assert.match(ctrl.value.message, /control-character/);

    // 未挂载的 head 段：not-found 而非抛错
    const unknown = await execTool(harness, scope, FS_READ, { path: 'nosuch/a.md' });
    assert.equal(unknown.value.ok, false);
    assert.equal(unknown.value.code, 'not-found');

    // 合法路径仍可读
    const okRead = await execTool(harness, scope, FS_READ, { path: '/notes/safe.md/' });
    assert.equal(okRead.value.ok, true);
    assert.equal(okRead.value.content, '   1 | ok');

    const escapeEdit = await execTool(harness, scope, FS_EDIT, {
      path: 'notes/../../x.md',
      oldText: 'a',
      newText: 'b',
    });
    assert.equal(escapeEdit.value.ok, false);
    assert.equal(escapeEdit.value.code, 'invalid-path');

    return 'traversal rejected';
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5. fs_read paging & out-of-range
// ---------------------------------------------------------------------------

await test('5. fs_read 分页、行号、越界与截断标记', async () => {
  const harness = await createHarness();
  try {
    await harness.host.rootCtx.plugin(vfsPlugin);
    const scope = await harness.host.entities.attachEntity(makeEntityParams('ent-read'));
    const tree = makeTreeMount({
      mountPath: 'notes',
      files: { 'long.txt': longText(500), 'empty.txt': '' },
    });
    harness.host.rootCtx.vfs.mount(tree.spec);

    const first = await execTool(harness, scope, FS_READ, { path: 'notes/long.txt', limit: 3 });
    assert.equal(first.value.ok, true);
    assert.equal(first.value.totalLines, 500);
    assert.equal(first.value.startLine, 1);
    assert.equal(first.value.endLine, 3);
    assert.equal(first.value.truncated, true);
    assert.equal(first.value.nextOffset, 4);
    assert.equal(first.value.content.split('\n').length, 3);
    assert.equal(first.value.content.split('\n')[0], '   1 | line 1 content');

    const middle = await execTool(harness, scope, FS_READ, {
      path: 'notes/long.txt',
      offset: 100,
      limit: 2,
      lineNumbers: false,
    });
    assert.equal(middle.value.startLine, 100);
    assert.equal(middle.value.endLine, 101);
    assert.equal(middle.value.content, 'line 100 content\nline 101 content');

    const tail = await execTool(harness, scope, FS_READ, {
      path: 'notes/long.txt',
      offset: 499,
      limit: 200,
    });
    assert.equal(tail.value.endLine, 500);
    assert.equal(tail.value.truncated, false);
    assert.equal(tail.value.nextOffset, null);

    const beyond = await execTool(harness, scope, FS_READ, {
      path: 'notes/long.txt',
      offset: 10_000,
    });
    assert.equal(beyond.value.ok, true, '越界读取不应抛错');
    assert.equal(beyond.value.content, '');
    assert.equal(beyond.value.totalLines, 500);
    assert.equal(beyond.value.nextOffset, null);

    const emptyRes = await execTool(harness, scope, FS_READ, { path: 'notes/empty.txt' });
    assert.equal(emptyRes.value.ok, true);
    assert.equal(emptyRes.value.content, '');
    assert.equal(emptyRes.value.totalLines, 0);
    assert.equal(emptyRes.value.totalBytes, 0);

    // limit 超上限被钳位（Schema 拦 2000 以上，服务层再钳一次）
    const clamped = await execTool(harness, scope, FS_READ, {
      path: 'notes/long.txt',
      limit: 2000,
    });
    assert.equal(clamped.value.endLine, 500);

    const missing = await execTool(harness, scope, FS_READ, { path: 'notes/nope.txt' });
    assert.equal(missing.value.ok, false);
    assert.equal(missing.value.code, 'not-found');

    const dirRead = await execTool(harness, scope, FS_READ, { path: 'notes' });
    assert.equal(dirRead.value.ok, false);
    assert.equal(dirRead.value.code, 'not-found');

    return 'paging + out-of-range ok';
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 6. fs_grep behaviors
// ---------------------------------------------------------------------------

await test('6. fs_grep 纯文本/正则/非法正则/上下文/长行截断/逐行防 ReDoS', async () => {
  const harness = await createHarness();
  try {
    await harness.host.rootCtx.plugin(vfsPlugin);
    const scope = await harness.host.entities.attachEntity(makeEntityParams('ent-grep'));
    const longLine = `prefix ${'x'.repeat(900)} needle`;
    const tree = makeTreeMount({
      mountPath: 'code',
      files: {
        'a.js': 'const alpha = 1;\nconst beta = 2;\nalpha++;\n',
        'b.js': `needle here\n${longLine}\n`,
        'c.md': 'Alpha and ALPHA\n',
      },
    });
    harness.host.rootCtx.vfs.mount(tree.spec);

    const literal = await execTool(harness, scope, FS_GREP, {
      pattern: 'alpha',
      fixedStrings: true,
    });
    assert.equal(literal.value.ok, true);
    assert.equal(literal.value.filesScanned, 3);
    assert.equal(literal.value.matches.length, 2, 'a.js 两行命中，ALPHA 不匹配');
    assert.deepEqual(
      literal.value.matches.map((m) => `${m.path}:${m.line}`),
      ['code/a.js:1', 'code/a.js:3'],
    );

    const caseInsensitive = await execTool(harness, scope, FS_GREP, {
      pattern: 'alpha',
      fixedStrings: true,
      ignoreCase: true,
    });
    // c.md 的 `Alpha and ALPHA` 是同一行，因此按行计仍是 1 条命中，共 3 行。
    assert.equal(caseInsensitive.value.matches.length, 3, '忽略大小写后 c.md 也应命中');
    assert.ok(
      caseInsensitive.value.matches.some((m) => m.path === 'code/c.md'),
      'c.md 应出现在忽略大小写的命中中',
    );

    const regex = await execTool(harness, scope, FS_GREP, { pattern: 'const \\w+ = \\d+' });
    assert.equal(regex.value.ok, true);
    assert.equal(regex.value.matches.length, 2);

    const withContext = await execTool(harness, scope, FS_GREP, {
      pattern: 'beta',
      context: 1,
    });
    assert.equal(withContext.value.matches.length, 1);
    assert.deepEqual(withContext.value.matches[0].before, ['const alpha = 1;']);
    assert.deepEqual(withContext.value.matches[0].after, ['alpha++;']);

    // 限定路径
    const limited = await execTool(harness, scope, FS_GREP, { pattern: 'needle', path: 'code/a.js' });
    assert.equal(limited.value.ok, true);
    assert.equal(limited.value.matches.length, 0, 'a.js 内无 needle');
    const limitedHit = await execTool(harness, scope, FS_GREP, {
      pattern: 'needle',
      path: 'code/b.js',
    });
    assert.equal(limitedHit.value.matches.length, 2);

    // 长行截断到 500 字符
    const longHit = await execTool(harness, scope, FS_GREP, {
      pattern: 'needle',
      path: 'code/b.js',
    });
    const truncatedLine = longHit.value.matches.find((m) => m.line === 2);
    assert.equal([...truncatedLine.text].length, 501, '超长行应截断到 500 + 省略号');
    assert.ok(truncatedLine.text.endsWith('…'));

    // 非法正则 → 结构化报错，不抛
    const invalid = await execTool(harness, scope, FS_GREP, { pattern: '([unclosed' });
    assert.equal(invalid.isError, false);
    assert.equal(invalid.value.ok, false);
    assert.equal(invalid.value.code, 'invalid-pattern');
    assert.ok(typeof invalid.value.message === 'string' && invalid.value.message.length > 0);

    // 灾难性回溯模式必须由 V8 node:vm 超时保护在毫秒级抢占并返回 invalid-pattern
    // （构造一个真实匹配时会触发指数回溯的短行，避免提前退出）
    const redosTree = makeTreeMount({
      mountPath: 'redos',
      files: { 'line.txt': `${'a'.repeat(34)}!\n` },
    });
    harness.host.rootCtx.vfs.mount(redosTree.spec);
    for (const [bomb, opts] of [
      ['(a+)+$', {}],
      ['((a+b?))+$', {}],
      ['((a|a))+$', {}],
      ['([a]|a)+$', {}],
      ['(a|A)+$', { ignoreCase: true }],
      ['(a*)(a*)(a*)(a*)(a*)(a*)(a*)(a*)b', {}],
    ]) {
      const startedAt = Date.now();
      const rejected = await execTool(harness, scope, FS_GREP, {
        pattern: bomb,
        path: 'redos/line.txt',
        ...opts,
      });
      const elapsed = Date.now() - startedAt;
      assert.equal(rejected.isError, false, `不应抛异常：${bomb}`);
      assert.equal(rejected.value.ok, false, `${bomb} 必须被超时拦截`);
      assert.equal(rejected.value.code, 'invalid-pattern');
      assert.match(String(rejected.value.message), /超时|fixedStrings/);
      assert.ok(elapsed < 1000, `${bomb} 必须在毫秒级被抢占，实际 ${String(elapsed)}ms`);
    }

    // 惰性量词与常见代码检索双量词正则必须全部正常放行（零误杀）
    for (const safe of [
      'a+b*',
      'foo.*?bar',
      'alpha.+?;',
      '\\w+?',
      'foo.*bar.*baz',
      '[0-9]+\\.[0-9]+',
      '[a-z]+_[a-z]+',
      '[^/]+/[^/]+',
      'const\\s+\\w+\\s*=\\s*\\d+',
      '(foo|bar)+',
      '(ab)+c',
      '(?:ab)+',
      '(?:ab)*c',
      '(?:a|b)?',
      '(?=x)y',
      '(?<n>ab)+',
      '[a+]+',
      '\\d{2,4}-\\d{2}',
      '\\d+-\\d+',
      'foo.*bar',
    ]) {
      const safeRes = await execTool(harness, scope, FS_GREP, { pattern: safe, path: 'code/a.js' });
      assert.equal(safeRes.value.ok, true, `正常模式不得被误拒：${safe}`);
    }

    // 未实现可选 listSearchableFiles 的挂载点也必须支持 fs_grep（兜底走 list + read），
    // 并过滤 .hidden/* 目录、记录超深/超文件预算截断且触及预算后立即停止后续 I/O
    const noSearchListTree = makeTreeMount({
      mountPath: 'fallback',
      files: {
        'sub/note.md': 'fallback needle inside\n',
        '.secret/hidden.md': 'fallback needle secret\n',
      },
    });
    const origFallbackList = noSearchListTree.spec.list;
    noSearchListTree.spec.list = (a, rel, opt) => {
      const entries = origFallbackList(a, rel, opt);
      if (rel === '') {
        return [...entries, { path: '.secret/hidden.md', kind: 'file' }];
      }
      return entries;
    };
    delete noSearchListTree.spec.listSearchableFiles;
    const disposeFb = harness.host.rootCtx.vfs.mount(noSearchListTree.spec);
    const fbGlobal = await execTool(harness, scope, FS_GREP, {
      pattern: 'fallback needle',
      path: 'fallback',
      fixedStrings: true,
    });
    assert.equal(fbGlobal.value.ok, true);
    assert.equal(fbGlobal.value.matches.length, 1, '隐藏父目录下的 .secret/hidden.md 不得被默认 grep 扫出');
    assert.equal(fbGlobal.value.matches[0].path, 'fallback/sub/note.md');
    const fbSubDir = await execTool(harness, scope, FS_GREP, {
      pattern: 'fallback needle',
      path: 'fallback/sub',
      fixedStrings: true,
    });
    assert.equal(fbSubDir.value.matches.length, 1);
    const fbSingle = await execTool(harness, scope, FS_GREP, {
      pattern: 'fallback needle',
      path: 'fallback/sub/note.md',
      fixedStrings: true,
    });
    assert.equal(fbSingle.value.matches.length, 1);
    disposeFb();

    // fallbackWalkMount 超深(>6) 与超 500 文件早停（停后不得继续 list/read）
    let fbReadCount = 0;
    let fbOverflowDirListed = false;
    const boundedFallbackMount = {
      mountPath: 'fbbound',
      list(_a, rel) {
        if (rel === '') {
          const items = Array.from({ length: 505 }, (_, i) => ({
            path: `f${String(i).padStart(3, '0')}.txt`,
            kind: 'file',
          }));
          items.push({ path: 'overflow_dir', kind: 'dir' });
          return items;
        }
        if (rel === 'overflow_dir') {
          fbOverflowDirListed = true;
          return [{ path: 'overflow_dir/never.txt', kind: 'file' }];
        }
        return [];
      },
      read() {
        fbReadCount += 1;
        return { content: 'clean', readonly: true };
      },
    };
    const disposeFbBound = harness.host.rootCtx.vfs.mount(boundedFallbackMount);
    const fbBoundRes = await execTool(harness, scope, FS_GREP, {
      pattern: 'needle',
      path: 'fbbound',
      fixedStrings: true,
    });
    assert.equal(fbBoundRes.value.ok, true);
    assert.equal(fbBoundRes.value.truncated, true);
    assert.equal(fbReadCount, 500, 'fallback 达 500 文件预算后严禁继续 read 第 501 个文件');
    assert.equal(fbOverflowDirListed, false, 'fallback 达 500 文件预算后严禁下钻后续子目录');
    disposeFbBound();

    const deepFallbackMount = {
      mountPath: 'fbdeep',
      list(_a, rel) {
        const depth = rel === '' ? 0 : rel.split('/').length;
        return [{ path: rel === '' ? 'd1' : `${rel}/d${depth + 1}`, kind: 'dir' }];
      },
      read: () => null,
    };
    const disposeFbDeep = harness.host.rootCtx.vfs.mount(deepFallbackMount);
    const fbDeepRes = await execTool(harness, scope, FS_GREP, {
      pattern: 'needle',
      path: 'fbdeep',
      fixedStrings: true,
    });
    assert.equal(fbDeepRes.value.truncated, true, 'fallback 超深度上限必须标 truncated');
    assert.match(String(fbDeepRes.value.note), /6 层上限/, '深度截断应返回深度上限说明而非文件数预算说明');
    disposeFbDeep();

    // fallbackWalkMount 即使文件全超单文件剩余字节上限(bytes 仍为 0)，read 次数仍必须严格受限于 maxFiles=500
    let hugeReadCount = 0;
    const hugeContent = 'h'.repeat(16 * 1024 * 1024 + 1);
    const hugeFallbackMount = {
      mountPath: 'fbhuge',
      list: () =>
        Array.from({ length: 550 }, (_, i) => ({
          path: `huge_${String(i).padStart(3, '0')}.txt`,
          kind: 'file',
        })),
      read: () => {
        hugeReadCount += 1;
        return { content: hugeContent, readonly: true };
      },
    };
    const disposeFbHuge = harness.host.rootCtx.vfs.mount(hugeFallbackMount);
    const fbHugeRes = await execTool(harness, scope, FS_GREP, {
      pattern: 'needle',
      path: 'fbhuge',
      fixedStrings: true,
    });
    assert.equal(fbHugeRes.value.ok, true);
    assert.equal(fbHugeRes.value.truncated, true);
    assert.equal(hugeReadCount, 500, '全超字节上限的退化列表也必须被 maxFiles=500 截停 read 次数');
    disposeFbHuge();

    // 全局 grep 前挂载占 499 文件、后置 fallback 挂载仅剩 maxFiles=1 配额时，目录计数不得误跳过唯一文件
    const priorScan = await execTool(harness, scope, FS_GREP, {
      pattern: '__never_matches_anything_12345__',
      fixedStrings: true,
    });
    const priorFiles = priorScan.value.filesScanned;
    const bulkCount = 499 - priorFiles;
    const m499 = makeTreeMount({
      mountPath: 'bulk',
      files: Object.fromEntries(Array.from({ length: bulkCount }, (_, i) => [`k${i}.txt`, 'no match'])),
    });
    const mTailFallback = {
      mountPath: 'tailfb',
      list: () => [{ path: 'only.txt', kind: 'file' }],
      read: (_a, p) => (p === 'only.txt' ? { content: 'tail-boundary-needle', readonly: true } : null),
    };
    const disposeBulk = harness.host.rootCtx.vfs.mount(m499.spec);
    const disposeTailFb = harness.host.rootCtx.vfs.mount(mTailFallback);
    const boundarySweep = await execTool(harness, scope, FS_GREP, {
      pattern: 'tail-boundary-needle',
      fixedStrings: true,
    });
    assert.equal(boundarySweep.value.ok, true);
    assert.equal(boundarySweep.value.filesScanned, 500, '总计恰好扫满 500 个文件');
    assert.equal(boundarySweep.value.truncated, false, '刚好 500 个文件且未超额时不应误报截断');
    assert.equal(boundarySweep.value.matches.length, 1, '剩余 maxFiles=1 时不得因根目录入 seenDirs 而跳过该文件');
    disposeTailFb();
    disposeBulk();

    // 全局 fs_grep 中某个挂载抛错不得静默吞掉：must log warn + mark truncated + explain in note
    const warnLogs = [];
    const disposeExporter = harness.host.rootCtx.logger.exporter({
      colors: 0,
      export(msg) {
        warnLogs.push(JSON.stringify(msg));
      },
    });
    const badCollectMount = {
      mountPath: 'broken',
      list: () => [],
      read: () => null,
      listSearchableFiles: () => {
        throw new Error('backend crashed');
      },
    };
    const disposeBadCollect = harness.host.rootCtx.vfs.mount(badCollectMount);
    const grepWithBroken = await execTool(harness, scope, FS_GREP, {
      pattern: 'alpha',
      fixedStrings: true,
    });
    assert.equal(grepWithBroken.value.ok, true);
    assert.equal(grepWithBroken.value.truncated, true, '挂载抛错时全局 grep 必须标 truncated');
    assert.match(String(grepWithBroken.value.note), /broken/);
    assert.equal(
      warnLogs.some((entry) => entry.includes('broken') && entry.includes('backend crashed')),
      true,
      '全局 grep 挂载失败必须通过 ctx.logger.warn 记录告警',
    );
    disposeBadCollect();
    disposeExporter();

    // glob 匹配必须线性：相邻 `*` 走正则会指数回溯
    const globStartedAt = Date.now();
    let lastGlobRes = null;
    for (let i = 0; i < 200; i += 1) {
      lastGlobRes = await execTool(harness, scope, FS_LS, { path: 'code', glob: `${'*'.repeat(12)}z` });
    }
    assert.equal(lastGlobRes.value.ok, true);
    assert.deepEqual(lastGlobRes.value.entries, []);
    assert.ok(
      Date.now() - globStartedAt < 3000,
      `glob 匹配必须线性，200 次耗时 ${String(Date.now() - globStartedAt)}ms`,
    );

    // 正则路径对超长行直接跳过（不给回溯引擎长输入）
    const huge = `${'a'.repeat(9000)}\n`;
    harness.host.rootCtx.vfs.mount(
      makeTreeMount({ mountPath: 'huge', files: { 'h.txt': huge } }).spec,
    );
    const hugeRes = await execTool(harness, scope, FS_GREP, { pattern: '^a+$', path: 'huge/h.txt' });
    assert.equal(hugeRes.value.ok, true);
    assert.equal(hugeRes.value.matches.length, 0, '超长行不得进入正则引擎');

    // 零宽模式不会死循环
    const zeroWidth = await execTool(harness, scope, FS_GREP, { pattern: 'x*', path: 'code/a.js' });
    assert.equal(zeroWidth.value.ok, true);
    assert.equal(zeroWidth.value.matches.length, 3);

    // maxMatches 截断
    const capped = await execTool(harness, scope, FS_GREP, {
      pattern: 'alpha',
      fixedStrings: true,
      ignoreCase: true,
      maxMatches: 2,
    });
    assert.equal(capped.value.matches.length, 2);
    assert.equal(capped.value.truncated, true);

    // pattern 超过 256 字符：Schema 的 maxLength 在流水线参数校验阶段即拦下
    const tooLong = await execTool(harness, scope, FS_GREP, { pattern: 'z'.repeat(300) });
    assert.equal(tooLong.isError, true, '超长 pattern 应在参数校验阶段被拒');
    assert.match(tooLong.content, /校验失败/);

    return 'grep semantics ok';
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 7. fs_edit: arg validation, unique precheck, readonly, delegation
// ---------------------------------------------------------------------------

await test('7. fs_edit 参数校验 / 唯一命中预检 / 只读拦截 / 委托写回', async () => {
  const harness = await createHarness();
  try {
    await harness.host.rootCtx.plugin(vfsPlugin);
    const scope = await harness.host.entities.attachEntity(makeEntityParams('ent-edit'));

    const readonlyFiles = new Set(['sealed.md']);
    const tree = makeTreeMount({
      mountPath: 'notes',
      files: { 'a.md': 'alpha\nbeta\n', 'dup.md': 'same\nsame\n', 'sealed.md': 'frozen' },
      readonlyFiles,
    });
    harness.host.rootCtx.vfs.mount(tree.spec);

    // 缺参数
    const neither = await execTool(harness, scope, FS_EDIT, { path: 'notes/a.md' });
    assert.equal(neither.value.ok, false);
    assert.equal(neither.value.code, 'invalid-args');

    const both = await execTool(harness, scope, FS_EDIT, {
      path: 'notes/a.md',
      oldText: 'alpha',
      newText: 'ALPHA',
      edits: [{ oldText: 'beta', newText: 'BETA' }],
    });
    assert.equal(both.value.ok, false);
    assert.match(both.value.message, /二选一/);

    const halfPair = await execTool(harness, scope, FS_EDIT, {
      path: 'notes/a.md',
      oldText: 'alpha',
    });
    assert.equal(halfPair.value.ok, false);
    assert.match(halfPair.value.message, /成对/);

    // edits 空数组被 Schema 的 minItems: 1 直接拦下（流水线参数校验失败）
    const emptyList = await execTool(harness, scope, FS_EDIT, { path: 'notes/a.md', edits: [] });
    assert.equal(emptyList.isError, true, 'edits: [] 应在参数校验阶段被拒');
    assert.match(emptyList.content, /校验失败/);

    // 未命中 / 多处命中（预检，未落到 mount）
    const notFound = await execTool(harness, scope, FS_EDIT, {
      path: 'notes/a.md',
      oldText: 'nope',
      newText: 'x',
    });
    assert.equal(notFound.value.ok, false);
    assert.equal(notFound.value.code, 'PATCH_SEARCH_NOT_FOUND');

    const ambiguous = await execTool(harness, scope, FS_EDIT, {
      path: 'notes/dup.md',
      oldText: 'same',
      newText: 'diff',
    });
    assert.equal(ambiguous.value.ok, false);
    assert.equal(ambiguous.value.code, 'PATCH_SEARCH_AMBIGUOUS');
    assert.equal(tree.edits.length, 0, '预检失败不得委托给挂载方');

    // 只读文件拦截
    const sealed = await execTool(harness, scope, FS_EDIT, {
      path: 'notes/sealed.md',
      oldText: 'frozen',
      newText: 'thawed',
    });
    assert.equal(sealed.value.ok, false);
    assert.equal(sealed.value.code, 'readonly-path');
    assert.equal(tree.files.get('sealed.md'), 'frozen');
    assert.equal(tree.edits.length, 0);

    // 成功写回
    const okRes = await execTool(harness, scope, FS_EDIT, {
      path: 'notes/a.md',
      oldText: 'alpha',
      newText: 'ALPHA',
      note: '大小写修正',
    });
    assert.equal(okRes.value.ok, true);
    assert.equal(okRes.value.appliedEdits, 1);
    assert.equal(tree.files.get('a.md'), 'ALPHA\nbeta\n');
    assert.equal(tree.edits.length, 1);
    assert.equal(tree.edits[0].input.currentContent, 'alpha\nbeta\n');
    assert.equal(tree.edits[0].input.nextContent, 'ALPHA\nbeta\n');
    assert.equal(tree.edits[0].input.note, '大小写修正');

    // 多条补丁按序应用
    const multi = await execTool(harness, scope, FS_EDIT, {
      path: 'notes/a.md',
      edits: [
        { oldText: 'ALPHA', newText: 'first' },
        { oldText: 'beta', newText: 'second' },
      ],
    });
    assert.equal(multi.value.ok, true);
    assert.equal(multi.value.appliedEdits, 2);
    assert.equal(tree.files.get('a.md'), 'first\nsecond\n');

    // 混合挂载场景（存在可写 notes 时对只读 rodocs 调用 fs_edit）必须返回 readonly-path 且透传 diagnostics
    const roMixed = makeTreeMount({ mountPath: 'rodocs', readonly: true, files: { 'doc.md': 'v1' } });
    harness.host.rootCtx.vfs.mount(roMixed.spec);
    const roMixedEdit = await execTool(harness, scope, FS_EDIT, {
      path: 'rodocs/doc.md',
      oldText: 'v1',
      newText: 'v2',
    });
    assert.equal(roMixedEdit.value.ok, false);
    assert.equal(roMixedEdit.value.code, 'readonly-path');

    // 挂载方拒绝时的 reason & diagnostics 透传（不得误报 appliedEdits > 0）
    const rejecting = makeTreeMount({ mountPath: 'strict', files: { 's.md': 'v1' } });
    rejecting.spec.edit = () => ({
      ok: false,
      reason: 'domain-rule-violated',
      diagnostics: [{ code: 'domain-rule-violated', message: '触发领域规则保护' }],
    });
    harness.host.rootCtx.vfs.mount(rejecting.spec);
    const rejected = await execTool(harness, scope, FS_EDIT, {
      path: 'strict/s.md',
      oldText: 'v1',
      newText: 'v2',
    });
    assert.equal(rejected.value.ok, false);
    assert.equal(rejected.value.code, 'domain-rule-violated');
    assert.equal(rejected.value.message, '触发领域规则保护');
    assert.equal(rejected.value.appliedEdits, 0, '被拒绝的修改不得报告 appliedEdits > 0');
    assert.equal(rejected.value.totalLines, undefined);
    assert.equal(rejected.value.diagnostics[0].code, 'domain-rule-violated');

    // 非法 edits[].newText（缺失字符串）必须拒绝而非静默删码
    const badPatchNew = await execTool(harness, scope, FS_EDIT, {
      path: 'notes/a.md',
      edits: [{ oldText: 'first', newText: 123 }],
    });
    assert.equal(badPatchNew.isError, true);

    // 挂载方抛错 → 结构化 mount-error，不炸
    const throwing = makeTreeMount({ mountPath: 'throwing', files: { 't.md': 'v1' } });
    throwing.spec.edit = () => {
      throw new Error('boom');
    };
    harness.host.rootCtx.vfs.mount(throwing.spec);
    const thrown = await execTool(harness, scope, FS_EDIT, {
      path: 'throwing/t.md',
      oldText: 'v1',
      newText: 'v2',
    });
    assert.equal(thrown.isError, false);
    assert.equal(thrown.value.ok, false);
    assert.equal(thrown.value.code, 'mount-error');

    // 并发 edit 同文件串行化（含跨实体写同一全局可写挂载）：双补丁都必须保留，不丢失先写方更新
    const scopeOther = await harness.host.entities.attachEntity(makeEntityParams('ent-edit-2'));
    const raceTree = makeTreeMount({
      mountPath: 'race',
      files: { 'r.md': 'partA = 1;\npartB = 1;\npartC = 1;\n' },
    });
    const baseRaceEdit = raceTree.spec.edit;
    raceTree.spec.edit = async (a, p, input) => {
      await new Promise((r) => setTimeout(r, 20));
      return baseRaceEdit(a, p, input);
    };
    harness.host.rootCtx.vfs.mount(raceTree.spec);
    const [race1, race2, race3] = await Promise.all([
      execTool(harness, scope, FS_EDIT, { path: 'race/r.md', oldText: 'partA = 1;', newText: 'partA = 2;' }),
      execTool(harness, scope, FS_EDIT, { path: 'race/r.md', oldText: 'partB = 1;', newText: 'partB = 2;' }),
      execTool(harness, scopeOther, FS_EDIT, { path: 'race/r.md', oldText: 'partC = 1;', newText: 'partC = 2;' }),
    ]);
    assert.equal(race1.value.ok, true);
    assert.equal(race2.value.ok, true);
    assert.equal(race3.value.ok, true);
    assert.equal(
      raceTree.files.get('r.md'),
      'partA = 2;\npartB = 2;\npartC = 2;\n',
      '同实体与跨实体并发编辑全局共享文件都不得丢补丁',
    );

    // 锁队列排队等待期间中止：用显式 Promise 门闩确保第二个请求已进入 withEditLock 排队等待后再 abort
    let queuedReadCount = 0;
    let queuedEditCount = 0;
    let armSecondPreLock = false;
    let secondAccessChecks = 0;
    let releaseFirstEdit = () => {};
    let firstEditStartedResolve = () => {};
    const firstEditStarted = new Promise((r) => {
      firstEditStartedResolve = r;
    });
    let secondQueuedInLockResolve = () => {};
    const secondQueuedInLock = new Promise((r) => {
      secondQueuedInLockResolve = r;
    });
    const queuedAbortCtrl = new AbortController();
    const queueMount = {
      mountPath: 'queuem',
      hasAccess: () => {
        if (armSecondPreLock) {
          secondAccessChecks += 1;
          if (secondAccessChecks === 2) {
            // Defer to a macrotask so the 4-hop resolveTarget microtask chain finishes
            // and enters `withEditLock` waiting on `prev` before abort fires.
            setTimeout(() => secondQueuedInLockResolve(), 0);
          }
        }
        return true;
      },
      list: () => [],
      read: async () => {
        queuedReadCount += 1;
        return { content: 'val = 1', readonly: false };
      },
      edit: async () => {
        queuedEditCount += 1;
        firstEditStartedResolve();
        await new Promise((r) => {
          releaseFirstEdit = r;
        });
        return { ok: true };
      },
    };
    harness.host.rootCtx.vfs.mount(queueMount);
    const firstSlow = execTool(harness, scope, FS_EDIT, {
      path: 'queuem/q.txt',
      oldText: 'val = 1',
      newText: 'val = 2',
    });
    await firstEditStarted;
    armSecondPreLock = true;
    const queuedPromise = harness.toolRegistry.executeBatch(
      [{ callId: 'call-q-abort', name: FS_EDIT, arguments: { path: 'queuem/q.txt', oldText: 'val = 1', newText: 'val = 3' } }],
      (call) => ({ ...makeToolExec(scope, { callId: call.callId }), signal: queuedAbortCtrl.signal }),
      scope.ctx,
    );
    await secondQueuedInLock;
    queuedAbortCtrl.abort();
    releaseFirstEdit();
    const [firstSlowRes, queuedAbortRes] = await Promise.all([firstSlow, queuedPromise]);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(secondAccessChecks, 2, '队列内首行 abort 必须在进锁后二次 resolveTarget 之前短路');
    assert.equal(firstSlowRes.value.ok, true);
    assert.equal(queuedReadCount, 1, '排队等待锁期间中止的 edit 不得触发第二次 read');
    assert.equal(queuedEditCount, 1, '排队等待锁期间中止的 edit 不得触发第二次 edit');
    assert.ok(queuedAbortRes[0].isError === true || JSON.parse(queuedAbortRes[0].content).code === 'aborted');

    // read 期间被同名实体级挂载遮蔽：不得写回原全局挂载
    let shadowedEditCalled = false;
    const shadowGlobal = {
      mountPath: 'shadowed',
      list: () => [],
      read: async () => {
        harness.host.rootCtx.vfs.mount(
          makeTreeMount({ mountPath: 'shadowed', entityId: scope.entityId, files: { 'f.txt': 'scoped' } }).spec,
        );
        return { content: 'global', readonly: false };
      },
      edit: () => {
        shadowedEditCalled = true;
        return { ok: true };
      },
    };
    harness.host.rootCtx.vfs.mount(shadowGlobal);
    const shadowedRes = await execTool(harness, scope, FS_EDIT, {
      path: 'shadowed/f.txt',
      oldText: 'global',
      newText: 'x',
    });
    assert.equal(shadowedRes.value.ok, false);
    assert.equal(shadowedRes.value.code, 'not-found');
    assert.equal(shadowedEditCalled, false, 'read 期间被实体挂载遮蔽时严禁写回原全局挂载');

    // read 期间 signal 中止或卸载：严禁继续调用 editFn
    const abortCtrl = new AbortController();
    let editCalledAfterAbort = false;
    let disposeUnmounted = () => {};
    const abortMount = {
      mountPath: 'abortm',
      list: () => [],
      read: async () => {
        abortCtrl.abort();
        return { content: 'abc', readonly: false };
      },
      edit: () => {
        editCalledAfterAbort = true;
        return { ok: true };
      },
    };
    harness.host.rootCtx.vfs.mount(abortMount);
    const abortedEdit = await harness.toolRegistry.executeBatch(
      [{ callId: 'call-abort', name: FS_EDIT, arguments: { path: 'abortm/f.txt', oldText: 'abc', newText: 'def' } }],
      (call) => ({ ...makeToolExec(scope, { callId: call.callId }), signal: abortCtrl.signal }),
      scope.ctx,
    );
    assert.equal(editCalledAfterAbort, false, 'signal 中止后严禁继续调用 editFn');
    assert.ok(
      abortedEdit[0].isError === true || JSON.parse(abortedEdit[0].content).code === 'aborted',
      `signal 中止应阻断提交，实际：${abortedEdit[0].content}`,
    );

    let editCalledAfterUnmount = false;
    disposeUnmounted = harness.host.rootCtx.vfs.mount({
      mountPath: 'unmountm',
      list: () => [],
      read: async () => {
        disposeUnmounted();
        return { content: 'abc', readonly: false };
      },
      edit: () => {
        editCalledAfterUnmount = true;
        return { ok: true };
      },
    });
    const unmountedRes = await execTool(harness, scope, FS_EDIT, {
      path: 'unmountm/f.txt',
      oldText: 'abc',
      newText: 'def',
    });
    assert.equal(unmountedRes.value.code, 'not-found');
    assert.equal(editCalledAfterUnmount, false, 'read 期间被卸载后严禁继续调用 editFn');

    return 'edit validation + delegation ok';
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 8. Sub-plugin calls ctx.vfs through Cordis shadow proxy
// ---------------------------------------------------------------------------

await test('8. 子插件经 ctx.inject([vfs]) 通过 Cordis shadow proxy 调用 ctx.vfs', async () => {
  const harness = await createHarness();
  try {
    await harness.host.rootCtx.plugin(vfsPlugin);
    const scope = await harness.host.entities.attachEntity(makeEntityParams('ent-inject'));

    let mounted = null;
    let seenServices = null;
    const subPlugin = {
      name: 'test-vfs-consumer',
      inject: ['vfs'],
      apply(ctx) {
        seenServices = typeof ctx.vfs;
        const tree = makeTreeMount({ mountPath: 'sub', files: { 's.md': 'from sub' } });
        mounted = ctx.vfs.mount(tree.spec);
      },
    };
    await harness.host.rootCtx.plugin(subPlugin);
    assert.equal(seenServices, 'object', '子插件应能通过 inject 拿到 ctx.vfs');

    const mounts = await harness.host.rootCtx.vfs.listMounts({
      entityId: scope.entityId,
      loopKind: 'main',
    });
    assert.ok(mounts.some((m) => m.mountPath === 'sub'), '子插件挂载应生效');

    const read = await execTool(harness, scope, FS_READ, { path: 'sub/s.md' });
    assert.equal(read.value.ok, true);
    assert.equal(read.value.content, '   1 | from sub');

    // 子插件 fiber dispose → 挂载自动消失
    const fiber = await harness.host.rootCtx.plugin({
      name: 'test-vfs-transient',
      inject: ['vfs'],
      apply(ctx) {
        ctx.vfs.mount(makeTreeMount({ mountPath: 'temp', files: { 't.md': 't' } }).spec);
      },
    });
    const withTemp = await harness.host.rootCtx.vfs.listMounts({
      entityId: scope.entityId,
      loopKind: 'main',
    });
    assert.ok(withTemp.some((m) => m.mountPath === 'temp'));
    await fiber.dispose();
    const afterTemp = await harness.host.rootCtx.vfs.listMounts({
      entityId: scope.entityId,
      loopKind: 'main',
    });
    assert.ok(!afterTemp.some((m) => m.mountPath === 'temp'), '子插件卸载后挂载必须移除');

    assert.equal(typeof mounted, 'function');
    mounted();

    return 'inject + shadow proxy ok';
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 9. ops primitives (glob / slice / grep bounds)
// ---------------------------------------------------------------------------

await test('9. ops 原语：globMatches、readVfsSlice 字节上限与 grep 文件/字节上限', async () => {
  const { globMatches, MAX_READ_SLICE_BYTES, readVfsSlice, grepVfsFiles } = opsMod;

  assert.equal(opsMod.globToRegExp, undefined, '已废弃的 globToRegExp 必须彻底移除');
  assert.equal(globMatches('*.js', 'a.js'), true);
  assert.equal(globMatches('*.js', 'a.ts'), false);
  assert.equal(globMatches('a?c', 'abc'), true);
  assert.equal(globMatches('a.b', 'a.b'), true, '点号必须按字面匹配');
  assert.equal(globMatches('a.b', 'axb'), false);
  assert.equal(globMatches('(x)', '(x)'), true, '括号必须按字面匹配');
  assert.equal(globMatches(`${'*'.repeat(20)}z`, `${'a'.repeat(500)}y`), false, '连续 * 不得指数回溯');

  const slice = readVfsSlice('a\nb\nc\n', { offset: 2, limit: 1 });
  assert.equal(slice.totalLines, 3);
  assert.equal(slice.content, '   2 | b');
  assert.equal(slice.truncated, true);
  assert.equal(slice.nextOffset, 3);

  const tailSlice = readVfsSlice('a\nb\nc\n', { offset: 3, limit: 10 });
  assert.equal(tailSlice.endLine, 3);
  assert.equal(tailSlice.truncated, false);
  assert.equal(tailSlice.nextOffset, null);

  const clampedOffset = readVfsSlice('a\nb\n', { offset: 0, limit: 0 });
  assert.equal(clampedOffset.startLine, 1);
  assert.equal(clampedOffset.endLine, 1);

  const empty = readVfsSlice('', {});
  assert.equal(empty.content, '');
  assert.equal(empty.totalLines, 0);
  assert.equal(empty.totalBytes, 0);

  // readVfsSlice 字节上限保护（MAX_READ_SLICE_BYTES = 256 KiB）
  const wideLines = Array.from({ length: 120 }, () => 'x'.repeat(4000)).join('\n');
  const cappedSlice = readVfsSlice(wideLines, { offset: 1, limit: 200 });
  assert.equal(cappedSlice.truncated, true);
  assert.ok(Buffer.byteLength(cappedSlice.content, 'utf8') <= MAX_READ_SLICE_BYTES);
  assert.ok(cappedSlice.endLine < 120 && cappedSlice.nextOffset === cappedSlice.endLine + 1);

  const singleHugeLine = 'y'.repeat(MAX_READ_SLICE_BYTES + 10_000);
  const clippedLine = readVfsSlice(singleHugeLine, { offset: 1, limit: 10 });
  assert.equal(clippedLine.truncated, true);
  assert.equal(clippedLine.nextOffset, null);
  assert.ok(Buffer.byteLength(clippedLine.content, 'utf8') <= MAX_READ_SLICE_BYTES);

  const invalid = grepVfsFiles([], { pattern: '(' });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.reason, 'invalid-pattern');

  const emptyPattern = grepVfsFiles([], { pattern: '' });
  assert.equal(emptyPattern.ok, false);

  // 文件数上限：让内容全不命中，避免被 maxMatches 先行截断，才能真正打到 GREP_MAX_FILES
  const manyMiss = Array.from({ length: 600 }, (_, i) => ({
    path: `f${i}.txt`,
    content: 'no match here',
  }));
  const boundedByFiles = grepVfsFiles(manyMiss, {
    pattern: 'hit',
    fixedStrings: true,
    maxMatches: 200,
  });
  assert.equal(boundedByFiles.ok, true);
  assert.equal(boundedByFiles.truncated, true);
  assert.equal(boundedByFiles.filesScanned, 500, '必须恰好扫到 500 个文件后停下');
  assert.equal(boundedByFiles.filesSkipped, 100, '必须准确统计剩余 100 个跳过文件');
  assert.match(String(boundedByFiles.note), /500/);

  // 字节数上限（16 MiB）：超过 GREP_MAX_TOTAL_BYTES 必须提前截断并准确报告 filesSkipped
  const bigChunk = 'z'.repeat(4 * 1024 * 1024);
  const manyBytes = Array.from({ length: 6 }, (_, i) => ({
    path: `b${i}.txt`,
    content: bigChunk,
  }));
  const boundedByBytes = grepVfsFiles(manyBytes, {
    pattern: 'hit',
    fixedStrings: true,
  });
  assert.equal(boundedByBytes.ok, true);
  assert.equal(boundedByBytes.truncated, true);
  assert.equal(boundedByBytes.filesScanned, 4);
  assert.equal(boundedByBytes.filesSkipped, 2);

  // 命中数上限：文件很多且每条都命中时，应由 maxMatches 先截断并统计剩余未扫文件
  const manyHit = Array.from({ length: 600 }, (_, i) => ({ path: `f${i}.txt`, content: 'hit' }));
  const boundedByMatches = grepVfsFiles(manyHit, {
    pattern: 'hit',
    fixedStrings: true,
    maxMatches: 200,
  });
  assert.equal(boundedByMatches.ok, true);
  assert.equal(boundedByMatches.truncated, true);
  assert.equal(boundedByMatches.filesScanned, 201, '命中数达上限后应立即停止扫描');
  assert.equal(boundedByMatches.filesSkipped, 399);
  assert.equal(boundedByMatches.matches.length, 200);
  assert.match(String(boundedByMatches.note), /200/);

  // truncateLine 在第 500 个字符恰好落在 UTF-16 高代理时不得产生孤立高代理码元
  const surrogateLine = `${'x'.repeat(499)}🚀tail`;
  const surrogateRes = grepVfsFiles([{ path: 'emoji.txt', content: surrogateLine }], {
    pattern: 'tail',
    fixedStrings: true,
  });
  assert.equal(surrogateRes.ok, true);
  assert.equal(surrogateRes.matches.length, 1);
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(surrogateRes.matches[0].text), false);

  // GREP_MAX_OUTPUT_BYTES (256 KiB) 命中输出上限保护
  const outputLines = Array.from({ length: 120 }, (_, i) => `hit ${String(i)} ${'x'.repeat(450)}`).join('\n');
  const outputBounded = grepVfsFiles([{ path: 'out.txt', content: outputLines }], {
    pattern: 'hit',
    fixedStrings: true,
    maxMatches: 200,
    context: 10,
  });
  assert.equal(outputBounded.ok, true);
  assert.equal(outputBounded.truncated, true);
  assert.ok(outputBounded.matches.length < 120);
  assert.match(String(outputBounded.note), /输出体积达到上限/);

  return 'ops primitives ok';
}); 

summary('wisp-builtin-vfs');
process.exit(exitCodeForFailures());
