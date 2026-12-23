/**
 * WP2c + WP3 回归：实体级游玩配置 UI 与检查栏可拖拽调宽。
 *
 * ## 这个套件在防什么
 *
 * 前一个套件（MK11c）验的是**内核**侧契约与存储；这里验的是**渲染层**：
 * 同一份数据到界面上会不会变形、会不会漏、会不会不可用。
 *
 * WP2 的三条用户承诺：
 *   1. 「游玩」Tab 能列出全部已接入的游玩插件，每个独立折叠；
 *   2. 下拉框显示给人看的名字（`title`），多选项是勾选框而不是手写 JSON；
 *   3. 保存后明确区分「配置已保存」与「已保存，下次进入世界生效」。
 *
 * WP3 的三条：
 *   4. 拖拽能改宽度且锁在合法区间（不能把中间对话栏挤没）；
 *   5. 宽度跨启动记忆，双击复位默认值；
 *   6. 折叠态下手柄不可见（否则会在屏幕边缘留一条看不见的命中区）。
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { check, exitCodeForFailures, summary } from './lib/harness.mjs';
import { makeFakeDom, makeSandbox, flushMicrotasks } from './lib/fake-dom.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

async function readDistRenderer(name) {
  return readFile(join(repoRoot, 'dist', 'desktop', 'renderer', name), 'utf8');
}

const [uiCoreSrc, viewCompanionsSrc, appSrc, indexHtml, styleCss] = await Promise.all([
  readDistRenderer('ui-core.js'),
  readDistRenderer('view-companions.js'),
  readDistRenderer('app.js'),
  readFile(join(repoRoot, 'src', 'desktop', 'renderer', 'index.html'), 'utf8'),
  readFile(join(repoRoot, 'src', 'desktop', 'renderer', 'style.css'), 'utf8'),
]);

async function verify(name, fn) {
  try {
    const detail = await fn();
    check(name, true, typeof detail === 'string' && detail !== '' ? detail : 'ok');
  } catch (err) {
    check(name, false, err instanceof Error ? err.message : String(err));
  }
}

// ===========================================================================
// 1. 静态结构：HTML / CSS / 渲染层纪律
// ===========================================================================

await verify('A. index.html 含「游玩插件配置」区块，且位于「游玩」面板内', () => {
  assert.ok(indexHtml.includes('id="insp-play-configs"'), '应有配置区容器');
  assert.ok(indexHtml.includes('id="insp-play-configs-list"'), '应有列表容器');
  assert.ok(indexHtml.includes('id="insp-play-configs-hint"'), '应有提示位');
  assert.ok(indexHtml.includes('游玩插件配置'), '应有可见标题');

  // 必须在 data-insp-panel="play" 面板之内、且在「实时状态」之前
  const playPanel = indexHtml.indexOf('data-insp-panel="play"');
  const cfgIdx = indexHtml.indexOf('id="insp-play-configs"');
  const stateIdx = indexHtml.indexOf('id="insp-state-section"');
  assert.ok(playPanel >= 0 && cfgIdx > playPanel, '配置区必须在「游玩」面板里');
  assert.ok(stateIdx > cfgIdx, '配置区应排在实时状态之前（上半区保持原顺序）');
  return 'insp-play-configs 就位';
});

await verify('B. index.html 含检查栏拖拽手柄，且带无障碍语义', () => {
  assert.ok(indexHtml.includes('id="inspector-resizer"'), '应有拖拽手柄');
  const handleBlock = indexHtml.slice(
    indexHtml.indexOf('id="inspector-resizer"') - 260,
    indexHtml.indexOf('id="inspector-resizer"') + 260,
  );
  assert.ok(handleBlock.includes('role="separator"'), 'semantic role');
  assert.ok(handleBlock.includes('aria-orientation="vertical"'), '垂直方向');
  assert.ok(handleBlock.includes('aria-label='), '应有 aria-label');
  assert.ok(handleBlock.includes('tabindex="0"'), '应可键盘聚焦');
  return '手柄语义完整';
});

await verify('C. style.css 有拖拽手柄与拖拽态样式，且不改基础过渡时长', () => {
  assert.ok(styleCss.includes('.inspector-resizer'), '应有手柄样式');
  assert.ok(styleCss.includes('cursor: col-resize'), '应显示拖拽光标');
  assert.ok(styleCss.includes('.inspector.is-resizing'), '应有拖拽态');
  assert.ok(styleCss.includes('body.is-resizing'), '拖拽期应禁用文字选中');

  // 关键：基础规则的 0.18s ease 不能被改掉 —— E2 断言箭头与面板过渡必须一致
  const inspectorRule = /\.inspector \{([\s\S]*?)\n\}/.exec(styleCss);
  assert.ok(inspectorRule !== null, '应能找到 .inspector 基础规则');
  assert.ok(
    inspectorRule[1].includes('transition: width 0.18s ease'),
    `基础过渡必须保持 0.18s ease，实际：${inspectorRule[1].match(/transition:[^;]*/)?.[0]}`,
  );
  // 拖拽态才关过渡
  const resizingRule = /\.inspector\.is-resizing \{([\s\S]*?)\n\}/.exec(styleCss);
  assert.ok(resizingRule !== null, '应有 .is-resizing 规则');
  assert.ok(resizingRule[1].includes('transition: none'), '拖拽期应关闭过渡');

  assert.ok(
    /\.inspector\.is-collapsed \.inspector-resizer \{\s*display: none/.test(styleCss),
    '折叠时手柄必须隐藏',
  );
  return '样式纪律成立';
});

await verify('D. 渲染层零 innerHTML（配置区与拖拽逻辑均在 view-companions.js）', () => {
  // 必须先剔除注释再判定：本仓三个文件里都有「零 innerHTML」这类纪律注释，
  // 直接扫全文会把它们当成违规命中（MK13/E15 也都是这么处理的）。
  function stripComments(code) {
    return code
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
  }
  for (const [name, src] of [
    ['ui-core.js', uiCoreSrc],
    ['view-companions.js', viewCompanionsSrc],
    ['app.js', appSrc],
  ]) {
    const code = stripComments(src);
    assert.ok(
      !/\binnerHTML\b/.test(code),
      `${name} 禁止使用 innerHTML（剔除注释后仍命中）`,
    );
  }
  return '零 innerHTML';
});

await verify('E. 新 IPC 挂在 play 命名空间下，未新增顶层键', async () => {
  const preloadSrc = await readFile(join(repoRoot, 'src', 'desktop', 'preload.cjs'), 'utf8');
  const m = /const wisp = \{([\s\S]*?)\n\};/.exec(preloadSrc);
  assert.ok(m !== null, '应找到 wisp 对象');
  const topKeys = (m[1].match(/^ {2}[a-zA-Z]+: \{/gm) ?? []).length;
  assert.strictEqual(topKeys, 7, `顶层键必须仍是 7 个，实际 ${topKeys}`);

  assert.ok(preloadSrc.includes('entityConfigList:'), '应有 entityConfigList');
  assert.ok(preloadSrc.includes('entityConfigSet:'), '应有 entityConfigSet');
  assert.ok(preloadSrc.includes('wisp:play:entity-config-list'));
  assert.ok(preloadSrc.includes('wisp:play:entity-config-set'));
  return `7 顶层键 + 2 方法`;
});

// ===========================================================================
// 2. 表单渲染：oneOf 下拉 与 多选勾选
// ===========================================================================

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
    plainEnum: {
      type: 'string',
      title: '普通枚举',
      enum: ['e1', 'e2'],
    },
    nested: {
      type: 'object',
      title: '自由对象',
    },
    arrFree: {
      type: 'array',
      title: '自由数组',
    },
  },
};

await verify('F. oneOf+const+title 渲染为 select，选项文本用 title、值为真实 const', async () => {
  const { document } = makeFakeDom({});
  const sandbox = makeSandbox(document, {});
  vm.createContext(sandbox);
  vm.runInContext(uiCoreSrc, sandbox, { filename: 'ui-core.js' });

  const form = sandbox.__wisp.renderSchemaForm(CHOICE_SCHEMA, { model: 'm-b' });
  const field = form.element.querySelector('[data-schema-field="model"]');
  assert.ok(field !== null, '应有 model 字段');
  const select = field.querySelector('select');
  assert.ok(select !== null, 'oneOf+const 应渲染为 select 而不是文本框');

  const options = select.options.map((o) => o.textContent);
  assert.ok(options.includes('模型 A'), `选项应显示 title，实际 ${JSON.stringify(options)}`);
  assert.ok(options.includes('模型 B'), '选项应显示 title B');
  // 默认值回显
  assert.equal(
    form.collect().model,
    'm-b',
    '收集时应回填真实 const 值（不是索引/标签）',
  );
  return `options=${options.join('|')}`;
});

await verify('G. array + items.oneOf 渲染为多选勾选框，收集为去重数组', async () => {
  const { document } = makeFakeDom({});
  const sandbox = makeSandbox(document, {});
  vm.createContext(sandbox);
  vm.runInContext(uiCoreSrc, sandbox, { filename: 'ui-core.js' });

  const form = sandbox.__wisp.renderSchemaForm(CHOICE_SCHEMA, { features: ['f-x'] });
  const field = form.element.querySelector('[data-schema-field="features"]');
  assert.ok(field !== null);
  const group = field.querySelector('.checkbox-group');
  assert.ok(group !== null, '应渲染为勾选组而不是 textarea');
  const boxes = group.querySelectorAll('input[type="checkbox"]');
  assert.equal(boxes.length, 2, `应有 2 个勾选框，实际 ${boxes.length}`);

  // 回显：f-x 已勾选
  assert.equal(boxes[0].checked, true, 'f-x 应回显为已勾选');
  assert.equal(boxes[1].checked, false, 'f-y 不应被勾选');

  // 再勾上 f-y
  boxes[1].checked = true;
  // collect() 在 vm 上下文里构造数组，原型与宿主不同，归一后比较
  assert.deepEqual(JSON.parse(JSON.stringify(form.collect().features)), ['f-x', 'f-y']);
  return 'checkbox group ok';
});

await verify('H. array + items.enum 也走多选（兼容纯值写法）', async () => {
  const { document } = makeFakeDom({});
  const sandbox = makeSandbox(document, {});
  vm.createContext(sandbox);
  vm.runInContext(uiCoreSrc, sandbox, { filename: 'ui-core.js' });

  const schema = {
    type: 'object',
    properties: {
      tags: { type: 'array', title: '标签', items: { type: 'string', enum: ['t1', 't2', 't3'] } },
    },
  };
  const form = sandbox.__wisp.renderSchemaForm(schema, {});
  // 注：fake DOM 的 querySelectorAll 不实现后代组合选择器（`A B`），
  // 所以这里分两步取，而不是写 `'[data-schema-field="tags"] .checkbox-group'`。
  const tagsField = form.element.querySelector('[data-schema-field="tags"]');
  assert.ok(tagsField !== null, '应有 tags 字段');
  const group = tagsField.querySelector('.checkbox-group');
  assert.ok(group !== null, 'items.enum 应走勾选组');
  const boxes = group.querySelectorAll('input[type="checkbox"]');
  assert.equal(boxes.length, 3);
  boxes[0].checked = true;
  boxes[2].checked = true;
  assert.deepEqual(JSON.parse(JSON.stringify(form.collect().tags)), ['t1', 't3']);
  return 'items.enum ok';
});

await verify('I. 未命中新结构的 object / 自由 array 仍退回 JSON 文本框（行为不变）', async () => {
  const { document } = makeFakeDom({});
  const sandbox = makeSandbox(document, {});
  vm.createContext(sandbox);
  vm.runInContext(uiCoreSrc, sandbox, { filename: 'ui-core.js' });

  const form = sandbox.__wisp.renderSchemaForm(CHOICE_SCHEMA, {
    nested: { a: 1 },
    arrFree: [1, 2],
  });
  const nestedField = form.element.querySelector('[data-schema-field="nested"]');
  assert.ok(nestedField.querySelector('textarea') !== null, 'object 应保留 textarea');
  const arrField = form.element.querySelector('[data-schema-field="arrFree"]');
  assert.ok(arrField.querySelector('textarea') !== null, '自由 array 应保留 textarea');

  const collected = form.collect();
  // 注意：collect() 返回的是 vm 上下文里构造的对象，原型与宿主不同，
  // deepEqual 会因「结构相同但原型不同」失败。比较前先归一成 JSON。
  assert.deepEqual(JSON.parse(JSON.stringify(collected.nested)), { a: 1 });
  assert.deepEqual(JSON.parse(JSON.stringify(collected.arrFree)), [1, 2]);
  return 'fallback 保持';
});

await verify('J. 普通 enum 仍是 select（未被 oneOf 分支抢走）', async () => {
  const { document } = makeFakeDom({});
  const sandbox = makeSandbox(document, {});
  vm.createContext(sandbox);
  vm.runInContext(uiCoreSrc, sandbox, { filename: 'ui-core.js' });

  const form = sandbox.__wisp.renderSchemaForm(CHOICE_SCHEMA, { plainEnum: 'e2' });
  const field = form.element.querySelector('[data-schema-field="plainEnum"]');
  const select = field.querySelector('select');
  assert.ok(select !== null, 'enum 应是 select');
  assert.equal(form.collect().plainEnum, 'e2');
  return 'enum 兼容';
});

await verify('K. 含多余关键字的 oneOf 分支不被当成下拉（避免丢语义）', async () => {
  const { document } = makeFakeDom({});
  const sandbox = makeSandbox(document, {});
  vm.createContext(sandbox);
  vm.runInContext(uiCoreSrc, sandbox, { filename: 'ui-core.js' });

  const schema = {
    type: 'object',
    properties: {
      union: {
        title: '联合',
        oneOf: [{ type: 'string', const: 'a' }, { type: 'number', const: 1 }],
      },
    },
  };
  const form = sandbox.__wisp.renderSchemaForm(schema, {});
  const field = form.element.querySelector('[data-schema-field="union"]');
  assert.ok(field !== null);
  // 分支带 type，属真·联合类型：不应被降级成 const 下拉
  assert.equal(field.querySelector('select'), null, '不该渲染成 const 下拉');
  return 'union 未降级';
});

// ===========================================================================
// 3. 「游玩」Tab 配置区渲染与保存
// ===========================================================================

function buildCompanionsSandbox(entityConfigHandler, saveHandler, captured, beforeScripts) {
  const ids = {
    'insp-play-list': 'ul',
    'insp-play-join': 'button',
    'insp-play-leave': 'button',
    'insp-play-refresh': 'button',
    'insp-play-configs': 'details',
    'insp-play-configs-list': 'div',
    'insp-play-configs-hint': 'p',
    'insp-state-list': 'ul',
    'insp-state-activity': 'p',
    'insp-state-notes-wrap': 'details',
    'insp-state-notes': 'ul',
    'insp-state-count': 'span',
    'insp-state-hint': 'p',
    'insp-notes-section': 'details',
    'insp-notes-count': 'span',
    'insp-notes-world': 'p',
    'insp-notes-list': 'ul',
    inspector: 'aside',
    'inspector-toggle': 'button',
    'inspector-resizer': 'div',
    'insp-memory': 'section',
    'insp-memory-overview': 'div',
    'insp-memory-profile': 'ul',
    'insp-memory-episodes': 'ul',
    'insp-memory-facts': 'ul',
    'chat-turns': 'div',
    'companions-list': 'ul',
    // `renderList()` 用 wisp.byId('entity-list')，缺了会直接抛错打断 mount
    'entity-list': 'ul',
    // 顶栏与对话头部也要有对应节点，否则 mount 半途抛错、后面的断言全落空
    'chat-peer-name': 'span',
    'chat-peer-sub': 'span',
    'chat-playbar': 'div',
    'chat-form': 'form',
    'chat-input': 'textarea',
    'chat-send': 'button',
    'chat-count': 'span',
    'chat-message': 'div',
    'chat-hint': 'p',
    'chat-entity': 'select',
    'chat-refresh': 'button',
    'companion-filter': 'input',
    'entity-new': 'button',
    'entity-message': 'p',
    'detail-pane': 'div',
    'chat-peer-avatar': 'div',
    'ed-kv': 'dl',
    'ed-title': 'h3',
    'ed-persona': 'div',
    'ed-lifecycle': 'div',
    'ed-toggle-status': 'button',
    'ed-edit': 'button',
    'ed-delete': 'button',
    'ed-lifecycle-hint': 'p',
    'companion-detail': 'div',
  };
  const { document, byId } = makeFakeDom(ids);

  const ok = (value) => ({ ok: true, value });
  const entities = [
    {
      entityId: 'ent-a',
      displayName: 'Arona',
      status: 'active',
      configVersion: 1,
      fingerprint: 'fp-a',
      providerId: 'p1',
      modelId: 'm1',
    },
  ];

  const bridge = {
    store: null,
    providers: { presets: async () => ok({ families: [] }), list: async () => ok({ revision: 1, providers: [] }) },
    entities: {
      list: async () => ok({ entities, orphanIds: [] }),
      inspect: async (entityId) =>
        ok({
          entity: {
            entityId,
            displayName: 'Arona',
            status: 'active',
            configVersion: 1,
            model: { providerId: 'p1', modelId: 'm1', params: {} },
            persona: { identity: 'i', conduct: 'c', speechStyle: 's', relationships: 'r' },
            fingerprint: 'fp',
            warnings: [],
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        }),
    },
    chat: {
      recent: async () => ok({ turns: [] }),
      say: async () => ok({ turn: null }),
    },
    memory: {
      list: async () => ok({ entries: [] }),
    },
    play: {
      state: async () => ok({ activity: null, slots: [], workingNotes: [], reportedAt: null, stale: false }),
      notes: async () => ok({ world: null, notes: [] }),
      status: async () => ok({ games: [] }),
      plugins: async () => ok({ plugins: [] }),
      entityConfigList: async (entityId) => {
        if (captured !== undefined) captured.listCalls.push(entityId);
        return entityConfigHandler(entityId);
      },
      entityConfigSet: async (input) => {
        if (captured !== undefined) captured.setCalls.push(input);
        return saveHandler(input);
      },
    },
    desktop: { status: async () => ok({ state: 'ready' }) },
    kernel: { metrics: async () => ok({}) },
  };

  const sandbox = makeSandbox(document, bridge);
  // 渲染层需要 matchMedia / addEventListener 的窗口语义
  sandbox.addEventListener = (type, fn) => {
    if (!sandbox.__windowListeners) sandbox.__windowListeners = new Map();
    if (!sandbox.__windowListeners.has(type)) sandbox.__windowListeners.set(type, []);
    sandbox.__windowListeners.get(type).push(fn);
  };
  sandbox.getComputedStyle = () => ({ width: '344px' });
  sandbox.innerWidth = 1600;

  // `--inspector-w` 的读写落在 documentElement.style 上。
  // 必须在脚本执行**之前**装好这套 style 垫片，否则 mount 时的
  // `restoreInspectorWidth()` 拿不到可写的 setProperty，恢复断言会扑空。
  const styleMap = new Map();
  document.documentElement.style = {
    setProperty: (k, v) => styleMap.set(k, v),
    getPropertyValue: (k) => (styleMap.has(k) ? styleMap.get(k) : ''),
  };

  // 让用例有机会在脚本执行（即 mount）之前预置 localStorage 等初始条件。
  // 恢复类断言必须走这里 —— mount 之后塞值再断言「恢复过」是自欺。
  // 注意顺序：必须在 style 垫片**之后**调用，用例可能还要读 styleMap。
  if (typeof beforeScripts === 'function') beforeScripts(sandbox, styleMap);

  vm.createContext(sandbox);
  vm.runInContext(uiCoreSrc, sandbox, { filename: 'ui-core.js' });
  vm.runInContext(viewCompanionsSrc, sandbox, { filename: 'view-companions.js' });
  vm.runInContext(appSrc, sandbox, { filename: 'app.js' });

  return { sandbox, byId, document, styleMap };
}

await verify('L. 「游玩」Tab 为每个已接入游玩插件渲染独立 details，摘要含名称与状态徽章', async () => {
  const captured = { listCalls: [], setCalls: [] };
  const { sandbox, byId } = buildCompanionsSandbox(
    () =>
      ({
        ok: true,
        value: {
          entityId: 'ent-a',
          plugins: [
            {
              pluginId: 'p-demo',
              gameId: 'demo',
              displayName: '演示游玩插件',
              active: true,
              currentState: 'idle',
              schema: CHOICE_SCHEMA,
              config: { model: 'm-a', features: ['f-y'] },
              warnings: [],
              schemaError: null,
            },
            {
              pluginId: 'p-plain',
              gameId: 'plain',
              displayName: '普通插件',
              active: true,
              currentState: 'idle',
              schema: null,
              config: {},
              warnings: [],
              schemaError: null,
            },
          ],
        },
      }),
    () => ({ ok: true, value: { entityId: 'ent-a', pluginId: 'p-demo', config: {}, revision: 2, inWorld: false } }),
    captured,
  );

  await flushMicrotasks();
  sandbox.__wisp.showView('companions');
  await flushMicrotasks();

  // 触发一次配置加载
  sandbox.__wisp.views.companions.mount && sandbox.__wisp.views.companions.mount();

  // 直接调用内部的加载路径：切人
  const list = byId.get('companions-list');
  if (list && list.children[0]) {
    const btn = list.children[0].querySelector('[data-entity]');
    if (btn) btn.click();
  }
  await flushMicrotasks();
  await flushMicrotasks();

  const host = byId.get('insp-play-configs-list');
  assert.ok(host !== null, '应有配置列表容器');
  const sections = host.querySelectorAll('[data-play-config-plugin]');
  assert.equal(sections.length, 2, `应渲染 2 个插件折叠项，实际 ${sections.length}`);

  const demoSec = sections.find((s) => s.getAttribute('data-play-config-plugin') === 'p-demo');
  assert.ok(demoSec !== undefined, '应有 p-demo 的折叠项');
  assert.ok(demoSec.textContent.includes('演示游玩插件'), '摘要应显示插件名');
  assert.ok(
    demoSec.textContent.includes('未配置Schema') === false,
    '有 Schema 的插件不该显示「未配置Schema」',
  );

  const plainSec = sections.find((s) => s.getAttribute('data-play-config-plugin') === 'p-plain');
  assert.ok(plainSec.textContent.includes('未配置Schema'), '无 Schema 的插件应显示对应徽章');
  assert.ok(plainSec.textContent.includes('该插件暂无实体专属配置'), '应给出空态说明');
  return '2 sections';
});

await verify('M. 空态给出清晰提示（未接入任何游玩插件）', async () => {
  const { sandbox, byId } = buildCompanionsSandbox(
    () => ({ ok: true, value: { entityId: 'ent-a', plugins: [] } }),
    () => ({ ok: true, value: { entityId: 'ent-a', pluginId: 'x', config: {}, revision: 1, inWorld: false } }),
  );

  await flushMicrotasks();
  sandbox.__wisp.showView('companions');
  await flushMicrotasks();

  const list = byId.get('companions-list');
  if (list && list.children[0]) {
    const btn = list.children[0].querySelector('[data-entity]');
    if (btn) btn.click();
  }
  await flushMicrotasks();
  await flushMicrotasks();

  const host = byId.get('insp-play-configs-list');
  assert.ok(
    host.textContent.includes('暂未接入支持游玩配置的插件'),
    `应给出空态提示，实际「${host.textContent}」`,
  );
  return '空态正确';
});

await verify('N. 保存成功后按 inWorld 区分提示文案', async () => {
  // 两个场景分别跑一次：不在世界内 / 在世界内
  for (const [inWorld, expected] of [
    [false, '配置已保存'],
    [true, '已保存，下次进入世界生效'],
  ]) {
    const { sandbox, byId } = buildCompanionsSandbox(
      () => ({
        ok: true,
        value: {
          entityId: 'ent-a',
          plugins: [
            {
              pluginId: 'p-demo',
              gameId: 'demo',
              displayName: '演示游玩插件',
              active: true,
              currentState: inWorld ? 'in-world' : 'idle',
              schema: CHOICE_SCHEMA,
              config: { model: 'm-a', features: [] },
              warnings: [],
              schemaError: null,
            },
          ],
        },
      }),
      () => ({ ok: true, value: { entityId: 'ent-a', pluginId: 'p-demo', config: { model: 'm-a' }, revision: 2, inWorld } }),
    );

    await flushMicrotasks();
    sandbox.__wisp.showView('companions');
    await flushMicrotasks();

    const list = byId.get('companions-list');
    if (list && list.children[0]) {
      const btn = list.children[0].querySelector('[data-entity]');
      if (btn) btn.click();
    }
    await flushMicrotasks();
    await flushMicrotasks();

    const host = byId.get('insp-play-configs-list');
    const saveBtn = host.querySelector('[data-action="save-play-config"]');
    assert.ok(saveBtn !== null, '应有保存按钮');
    saveBtn.click();

    // 保存是异步的：先 flush 等 IPC 落地，再读文案。
    // 注意保存成功后会 `loadEntityConfig()` 整体重绘，所以每次都要重新取节点
    // （旧节点此时已脱离 DOM，读它只会拿到「保存中…」）。
    await flushMicrotasks();
    await flushMicrotasks();

    const statusNow = host.querySelector('.play-config-status');
    assert.ok(statusNow !== null, '应有状态反馈位');
    assert.ok(
      statusNow.textContent.includes(expected),
      `inWorld=${String(inWorld)} 应显示「${expected}」，实际「${statusNow.textContent}」`,
    );
  }
  return '两种文案都正确';
});

await verify('O. schemaError 时展示脱敏错误、不渲染表单', async () => {
  const { sandbox, byId } = buildCompanionsSandbox(
    () => ({
      ok: true,
      value: {
        entityId: 'ent-a',
        plugins: [
          {
            pluginId: 'p-broken',
            gameId: 'broken',
            displayName: '坏插件',
            active: true,
            currentState: 'idle',
            schema: null,
            config: {},
            warnings: [],
            schemaError: '实体配置 Schema 获取失败：清单读取失败',
          },
        ],
      },
    }),
    () => ({ ok: true, value: {} }),
  );

  await flushMicrotasks();
  sandbox.__wisp.showView('companions');
  await flushMicrotasks();

  const list = byId.get('companions-list');
  if (list && list.children[0]) {
    const btn = list.children[0].querySelector('[data-entity]');
    if (btn) btn.click();
  }
  await flushMicrotasks();
  await flushMicrotasks();

  const host = byId.get('insp-play-configs-list');
  assert.ok(host.textContent.includes('清单读取失败'), '应展示错误说明');
  assert.equal(
    host.querySelector('[data-action="save-play-config"]'),
    null,
    'Schema 不可用时不渲染保存按钮',
  );
  return '错误态正确';
});

// ===========================================================================
// 4. 检查栏拖拽调宽
// ===========================================================================

await verify('P. 拖拽改变 --inspector-w，且向左拖变宽', async () => {
  const { sandbox, document, styleMap } = buildCompanionsSandbox(
    () => ({ ok: true, value: { entityId: 'ent-a', plugins: [] } }),
    () => ({ ok: true, value: {} }),
  );

  await flushMicrotasks();
  sandbox.__wisp.showView('companions');
  await flushMicrotasks();

  const handle = document.getElementById('inspector-resizer');
  assert.ok(handle !== null, '应有手柄');


  handle.dispatchEvent({
    type: 'pointerdown',
    button: 0,
    clientX: 1000,
    pointerId: 1,
    preventDefault() {},
  });
  handle.dispatchEvent({ type: 'pointermove', clientX: 900, pointerId: 1, preventDefault() {} });
  // 起点宽度由 getComputedStyle 给出 344，向左拖 100 → 444
  assert.equal(styleMap.get('--inspector-w'), '444px', `应变为 444px，实际 ${styleMap.get('--inspector-w')}`);

  handle.dispatchEvent({ type: 'pointerup', clientX: 900, pointerId: 1, preventDefault() {} });
  return '344 → 444';
});

await verify('Q. 宽度锁在合法区间（不能把中间对话栏挤没）', async () => {
  const { sandbox, document, styleMap } = buildCompanionsSandbox(
    () => ({ ok: true, value: { entityId: 'ent-a', plugins: [] } }),
    () => ({ ok: true, value: {} }),
  );

  await flushMicrotasks();
  sandbox.__wisp.showView('companions');
  await flushMicrotasks();

  const handle = document.getElementById('inspector-resizer');

  // 疯狂向左拖：应被 640 上限夹住（1600 窗口的一半是 800，640 更小）
  handle.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 1000, pointerId: 1, preventDefault() {} });
  handle.dispatchEvent({ type: 'pointermove', clientX: -5000, pointerId: 1, preventDefault() {} });
  assert.equal(styleMap.get('--inspector-w'), '640px', `上限应为 640，实际 ${styleMap.get('--inspector-w')}`);

  // 疯狂向右拖：应被 280 下限夹住
  handle.dispatchEvent({ type: 'pointermove', clientX: 5000, pointerId: 1, preventDefault() {} });
  assert.equal(styleMap.get('--inspector-w'), '280px', `下限应为 280，实际 ${styleMap.get('--inspector-w')}`);
  handle.dispatchEvent({ type: 'pointerup', clientX: 5000, pointerId: 1, preventDefault() {} });
  return 'clamp 280..640';
});

await verify('R. 双击手柄复位到默认 344px 并写回存储', async () => {
  const { sandbox, document, styleMap } = buildCompanionsSandbox(
    () => ({ ok: true, value: { entityId: 'ent-a', plugins: [] } }),
    () => ({ ok: true, value: {} }),
  );

  await flushMicrotasks();
  sandbox.__wisp.showView('companions');
  await flushMicrotasks();

  const handle = document.getElementById('inspector-resizer');
  styleMap.set('--inspector-w', '600px');

  handle.dispatchEvent({ type: 'dblclick', preventDefault() {} });
  assert.equal(styleMap.get('--inspector-w'), '344px', '双击应复位 344px');
  assert.equal(
    sandbox.localStorage.getItem('wisp-inspector-w'),
    '344',
    '复位值应写进 localStorage',
  );
  return '344 复位';
});

await verify('S. 启动时从 localStorage 恢复宽度并夹紧', async () => {
  // 在脚本执行前预置记忆值 —— mount 时 restoreInspectorWidth() 会读到它。
  const { styleMap } = buildCompanionsSandbox(
    () => ({ ok: true, value: { entityId: 'ent-a', plugins: [] } }),
    () => ({ ok: true, value: {} }),
    undefined,
    (sandbox) => {
      sandbox.localStorage.setItem('wisp-inspector-w', '520');
    },
  );
  assert.equal(
    styleMap.get('--inspector-w'),
    '520px',
    `应恢复 520px，实际 ${styleMap.get('--inspector-w')}`,
  );

  // 存量值非法（超上限）时也必须夹到合法区间，而不是原样应用
  const over = buildCompanionsSandbox(
    () => ({ ok: true, value: { entityId: 'ent-a', plugins: [] } }),
    () => ({ ok: true, value: {} }),
    undefined,
    (sandbox) => {
      sandbox.localStorage.setItem('wisp-inspector-w', '99999');
    },
  );
  assert.equal(
    over.styleMap.get('--inspector-w'),
    '640px',
    `超限的存量值应夹到 640，实际 ${over.styleMap.get('--inspector-w')}`,
  );

  // 存量值损坏（非数字）时退回默认值，不炸
  const broken = buildCompanionsSandbox(
    () => ({ ok: true, value: { entityId: 'ent-a', plugins: [] } }),
    () => ({ ok: true, value: {} }),
    undefined,
    (sandbox) => {
      sandbox.localStorage.setItem('wisp-inspector-w', 'not-a-number');
    },
  );
  assert.equal(
    broken.styleMap.get('--inspector-w'),
    '344px',
    `损坏值应退回 344，实际 ${broken.styleMap.get('--inspector-w')}`,
  );
  return '520 / clamp 640 / 损坏退回 344';
});

await verify('T. 折叠态下点手柄不触发拖拽（面板宽为 0 时拖拽无意义）', async () => {
  const { sandbox, document, styleMap } = buildCompanionsSandbox(
    () => ({ ok: true, value: { entityId: 'ent-a', plugins: [] } }),
    () => ({ ok: true, value: {} }),
  );

  await flushMicrotasks();
  sandbox.__wisp.showView('companions');
  await flushMicrotasks();

  const rawInspector = document.getElementById('inspector');
  // FakeNode 未在 ids 里注册 inspector 时拿不到；用 byId 注册过的那个
  const inspector =
    rawInspector ?? document.getElementById('inspector');
  assert.ok(inspector !== null, '应有 inspector 节点');
  inspector.classList.add('is-collapsed');

  const handle = document.getElementById('inspector-resizer');
  styleMap.set('--inspector-w', '344px');

  handle.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 1000, pointerId: 1, preventDefault() {} });
  handle.dispatchEvent({ type: 'pointermove', clientX: 900, pointerId: 1, preventDefault() {} });
  assert.equal(styleMap.get('--inspector-w'), '344px', '折叠态下拖拽应被忽略');
  return '折叠态不响应';
});

await verify('U. 键盘可调（左右箭头各 16px）', async () => {
  const { sandbox, document, styleMap } = buildCompanionsSandbox(
    () => ({ ok: true, value: { entityId: 'ent-a', plugins: [] } }),
    () => ({ ok: true, value: {} }),
  );

  await flushMicrotasks();
  sandbox.__wisp.showView('companions');
  await flushMicrotasks();

  const handle = document.getElementById('inspector-resizer');
  styleMap.set('--inspector-w', '400px');

  handle.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', preventDefault() {} });
  assert.equal(styleMap.get('--inspector-w'), '416px', '左箭头应变宽 16px');
  handle.dispatchEvent({ type: 'keydown', key: 'ArrowRight', preventDefault() {} });
  assert.equal(styleMap.get('--inspector-w'), '400px', '右箭头应变窄 16px');
  return '键盘微调可用';
});

await verify('V. 窄屏拖拽不覆盖已存的宽度记忆', async () => {
  const { sandbox, document, styleMap } = buildCompanionsSandbox(
    () => ({ ok: true, value: { entityId: 'ent-a', plugins: [] } }),
    () => ({ ok: true, value: {} }),
    undefined,
    (s) => {
      // 用户在宽屏下调好的宽度
      s.localStorage.setItem('wisp-inspector-w', '420');
    },
  );

  await flushMicrotasks();
  sandbox.__wisp.showView('companions');
  await flushMicrotasks();

  // 模拟窗口缩到窄屏
  sandbox.innerWidth = 800;

  const handle = document.getElementById('inspector-resizer');
  handle.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 1000, pointerId: 1, preventDefault() {} });
  handle.dispatchEvent({ type: 'pointermove', clientX: 900, pointerId: 1, preventDefault() {} });
  handle.dispatchEvent({ type: 'pointerup', clientX: 900, pointerId: 1, preventDefault() {} });

  // 关键：窄屏下不该把记忆值改写成默认 344，也不该写内联样式
  assert.equal(
    sandbox.localStorage.getItem('wisp-inspector-w'),
    '420',
    `窄屏拖拽不得覆盖记忆值，实际 ${sandbox.localStorage.getItem('wisp-inspector-w')}`,
  );
  return '记忆值保持 420';
});

await verify('W. 未加载态与「确实无插件」文案分开（不误导用户）', async () => {
  // list 返回空数组 → 应说「暂未接入」
  const empty = buildCompanionsSandbox(
    () => ({ ok: true, value: { entityId: 'ent-a', plugins: [] } }),
    () => ({ ok: true, value: {} }),
  );
  await flushMicrotasks();
  empty.sandbox.__wisp.showView('companions');
  await flushMicrotasks();
  const emptyList = empty.byId.get('companions-list');
  if (emptyList && emptyList.children[0]) {
    const btn = emptyList.children[0].querySelector('[data-entity]');
    if (btn) btn.click();
  }
  await flushMicrotasks();
  await flushMicrotasks();
  assert.ok(
    empty.byId.get('insp-play-configs-list').textContent.includes('暂未接入支持游玩配置的插件'),
    '空列表应说「暂未接入」',
  );

  // 加载失败（IPC 抛错）→ entityConfig 为 null，不该说「暂未接入」
  const failed = buildCompanionsSandbox(
    () => {
      throw new Error('IPC 挂了');
    },
    () => ({ ok: true, value: {} }),
  );
  await flushMicrotasks();
  failed.sandbox.__wisp.showView('companions');
  await flushMicrotasks();
  const failList = failed.byId.get('companions-list');
  if (failList && failList.children[0]) {
    const btn = failList.children[0].querySelector('[data-entity]');
    if (btn) btn.click();
  }
  await flushMicrotasks();
  await flushMicrotasks();
  const failText = failed.byId.get('insp-play-configs-list').textContent;
  assert.ok(
    !failText.includes('暂未接入支持游玩配置的插件'),
    `读取失败不该显示「暂未接入」，实际「${failText}」`,
  );
  return '两种文案已分开';
});

await verify('X. sanitizePluginText 覆盖 UNC 路径（不把网络共享路径透给渲染层）', async () => {
  const { sanitizePluginText } = await import(
    'file:///' + process.cwd().replace(/\\/g, '/') + '/dist/desktop/projection.js'
  ).catch(() => ({ sanitizePluginText: null }));

  // sanitizePluginText 是私有函数，改为验证投影函数的行为：
  // displayName 里的 UNC 路径不应原样出现在投影结果中。
  const { projectPlayEntityConfigList } = await import(
    'file:///' + process.cwd().replace(/\\/g, '/') + '/dist/desktop/projection.js'
  );
  const projected = projectPlayEntityConfigList({
    entityId: 'ent-a',
    plugins: [
      {
        pluginId: 'p1',
        gameId: 'g1',
        displayName: '插件在 \\\\fileserver\\share\\proj 里',
        active: true,
        currentState: 'idle',
        schema: null,
        config: {},
        warnings: [],
        schemaError: null,
      },
    ],
  });
  const name = projected.plugins[0].displayName;
  assert.ok(!name.includes('fileserver'), `UNC 主机名不得外泄，实际「${name}」`);
  assert.ok(!name.includes('\\\\'), `UNC 前缀不得外泄，实际「${name}」`);
  return name;
});

await verify('Y. 宿主环境缺 setProperty 时不得拖垮整个 companions 视图', async () => {
  // 这是一条真实回归：`restoreInspectorWidth()` 在 mount 里被无条件调用，
  // 早期实现直接 `root.style.setProperty(...)`。宿主（渲染层测试桩、受限环境）
  // 一旦没有 setProperty，mount 就抛错 —— 整个伙伴视图（列表/对话/详情）全部挂不上，
  // 而宽度调整本身只是装饰性能力。E11/E12 就是这么被带红的。
  const ids = {
    'insp-play-list': 'ul',
    'insp-play-join': 'button',
    'insp-play-leave': 'button',
    'insp-play-refresh': 'button',
    'insp-play-configs': 'details',
    'insp-play-configs-list': 'div',
    'insp-play-configs-hint': 'p',
    'insp-state-list': 'ul',
    'insp-state-activity': 'p',
    'insp-state-hint': 'p',
    'insp-state-count': 'span',
    'insp-state-notes': 'ul',
    'insp-state-notes-wrap': 'details',
    'insp-notes-section': 'details',
    'insp-notes-count': 'span',
    'insp-notes-world': 'p',
    'insp-notes-list': 'ul',
    inspector: 'aside',
    'inspector-toggle': 'button',
    'inspector-resizer': 'div',
    'insp-memory': 'section',
    'insp-memory-overview': 'div',
    'insp-memory-profile': 'ul',
    'insp-memory-episodes': 'ul',
    'insp-memory-facts': 'ul',
    'chat-turns': 'div',
    'companions-list': 'ul',
    'entity-list': 'ul',
    'chat-peer-name': 'span',
    'chat-peer-sub': 'span',
    'chat-playbar': 'div',
    'chat-form': 'form',
    'chat-input': 'textarea',
    'chat-send': 'button',
    'chat-count': 'span',
    'chat-message': 'div',
    'chat-hint': 'p',
    'chat-entity': 'select',
    'chat-refresh': 'button',
    'companion-filter': 'input',
    'entity-new': 'button',
    'entity-message': 'p',
    'ed-kv': 'dl',
    'ed-title': 'h3',
    'ed-persona': 'div',
    'ed-lifecycle': 'div',
    'ed-edit': 'button',
    'ed-delete': 'button',
    'ed-toggle-status': 'button',
    'ed-lifecycle-hint': 'p',
    'ef-avatar-picker': 'div',
  };
  const { document } = makeFakeDom(ids);
  // 关键：只给一个「空壳」style，没有 setProperty / removeProperty
  document.documentElement.style = {};

  const sandbox = makeSandbox(document, {});
  sandbox.addEventListener = () => {};
  sandbox.getComputedStyle = () => ({ width: '344px' });
  sandbox.innerWidth = 1600;

  vm.createContext(sandbox);
  // 只要不抛出，就说明 mount 没被拖垮
  vm.runInContext(uiCoreSrc, sandbox, { filename: 'ui-core.js' });
  vm.runInContext(viewCompanionsSrc, sandbox, { filename: 'view-companions.js' });

  assert.ok(
    typeof sandbox.__wisp.views.companions.mount === 'function',
    'companions 视图应已注册且 mount 可用',
  );
  return '缺 setProperty 也不抛错';
});

process.exit(exitCodeForFailures());
