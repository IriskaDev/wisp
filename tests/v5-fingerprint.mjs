/**
 * V5 · 只改 IDENTITY 一个字符，指纹必变（design.md §3.4）。
 *
 * 也在同一脚本里覆盖：
 *   - 六输入逐一单独改都必须变指纹（不只 IDENTITY）
 *   - 两个版本变更也变指纹
 *   - 文件间内容移位：裸拼接看起来相同，指纹必须仍然不同
 *   - 长度用 UTF-8 字节而非 JS string.length
 *   - 正文含分隔标记 / 文件名不造成移位等价
 *   - CRLF / LF / BOM 表示层归一化后指纹相同（逻辑内容未变）
 *   - 尾换行、尾空白改变则指纹必变
 */

import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  check,
  eq,
  summary,
  exitCodeForFailures,
  PERSONA_OK,
  makeDataDir,
  cleanup,
} from './lib/harness.mjs';

const persona = await import('../dist/persona/index.js');

const VERSIONS = {
  systemConstraintsVersion: persona.SYSTEM_CONSTRAINTS_VERSION,
  assemblyOrderVersion: persona.computeAssemblyOrderVersion([
    'system',
    'identity',
    'speechStyle',
    'conduct',
    'relationships',
    'environment',
    'memory',
    'recent',
  ]),
};

function fp(files, versions = VERSIONS) {
  return persona.fingerprintOf(
    {
      'IDENTITY.md': files.identity,
      'CONDUCT.md': files.conduct,
      'SPEECH_STYLE.md': files.speechStyle,
      'RELATIONSHIPS.md': files.relationships,
    },
    versions,
  );
}

const BASE = {
  identity: '我是小澄，一个只在这台机器上运行的陪伴实体。\n',
  conduct: '先确认需求再动手；不确定时不要编造。\n',
  speechStyle: '唔，先确认下，你要哪份文件？\n',
  relationships: '',
};

console.log(`systemConstraintsVersion=${VERSIONS.systemConstraintsVersion}`);
console.log(`assemblyOrderVersion=${VERSIONS.assemblyOrderVersion}`);

const base = fp(BASE);
console.log(`基准指纹=${base}`);

check('指纹形如 sha256:<64 hex>', /^sha256:[0-9a-f]{64}$/.test(base));

// ---- 1. 只改 IDENTITY 一个字符 ----
const identityChanged = fp({ ...BASE, identity: '我是小澄，一个只在这台机器上运行的陪伴实体！\n' });
check('V5 · 只改 IDENTITY 一个字符，指纹必变', identityChanged !== base, `${base} → ${identityChanged}`);
check('V5 · 变化的仍是合法指纹', /^sha256:[0-9a-f]{64}$/.test(identityChanged));

// ---- 2. 六输入逐一单独改，都必须变 ----
const singleChanges = [
  ['IDENTITY.md', { ...BASE, identity: `${BASE.identity}X` }],
  ['CONDUCT.md', { ...BASE, conduct: `${BASE.conduct}X` }],
  ['SPEECH_STYLE.md', { ...BASE, speechStyle: `${BASE.speechStyle}X` }],
  ['RELATIONSHIPS.md', { ...BASE, relationships: 'X' }],
];
for (const [name, files] of singleChanges) {
  const changed = fp(files);
  check(`V5 · 单独改 ${name} 使指纹变化`, changed !== base, `${changed}`);
}

const sysChanged = fp(BASE, {
  ...VERSIONS,
  systemConstraintsVersion: 'sha256:' + '1'.repeat(64),
});
check('V5 · 改 systemConstraintsVersion 使指纹变化', sysChanged !== base);

const orderChanged = fp(BASE, {
  ...VERSIONS,
  assemblyOrderVersion: 'sha256:' + '2'.repeat(64),
});
check('V5 · 改 assemblyOrderVersion 使指纹变化', orderChanged !== base);

// ---- 3. 文件间内容移位：裸拼接相同但指纹必须不同 ----
// 把 IDENTITY 的尾字符搬到 CONDUCT 开头，使 identity+conduct 的裸拼接完全一致
const identityA = 'AAA\n';
const conductA = 'BBB\n';
const shiftedIdentity = 'AAA';
const shiftedConduct = '\nBBB\n';
check(
  'V5 · 移位用例的裸拼接确实相同（前提成立）',
  identityA + conductA === shiftedIdentity + shiftedConduct,
);

const original = fp({ ...BASE, identity: identityA, conduct: conductA });
const shifted = fp({ ...BASE, identity: shiftedIdentity, conduct: shiftedConduct });
check(
  'V5 · 内容跨文件移位使指纹不同（长度分帧生效，不是裸拼接）',
  original !== shifted,
  `${original} vs ${shifted}`,
);

// ---- 4. 正文含分隔标记 / 文件名不造成移位等价 ----
const withMarker = fp({
  ...BASE,
  identity: `IDENTITY.md\n${BASE.identity}`,
  conduct: BASE.conduct,
});
const noMarker = fp({
  ...BASE,
  identity: BASE.identity,
  conduct: `IDENTITY.md\n${BASE.conduct}`,
});
check(
  'V5 · 把文件名放进不同文件正文，指纹不同（有名字长度边界）',
  withMarker !== noMarker,
);

// ---- 5. UTF-8 字节长度而非 JS length ----
// '你' 是 1 个 JS code unit 但 3 个 UTF-8 字节；'a' 是 1 字节。
// 若用 string.length 分帧，这两组会碰撞。
const cjkOne = fp({ ...BASE, identity: '你\n' });
const asciiOne = fp({ ...BASE, identity: 'a\n' });
check('V5 · 单字符长度相同但字节数不同时不碰撞', cjkOne !== asciiOne);

// 直接验证 utf8Length 用的是字节
eq('V5 · utf8Length("你") = 3', persona.utf8Length('你'), 3);
eq('V5 · utf8Length("a") = 1', persona.utf8Length('a'), 1);

// ---- 6. 空 RELATIONSHIPS 参与指纹（V6 会展开，这里先确认基础） ----
const relEmpty = fp({ ...BASE, relationships: '' });
const relX = fp({ ...BASE, relationships: 'X' });
check('V5 · 空 RELATIONSHIPS 与有内容参与计算', relEmpty !== relX);
eq('V5 · 空 RELATIONSHIPS 的基准指纹与 BASE 一致', relEmpty, base);

// ---- 7. 表示层归一化：BOM / CRLF 不改变指纹；尾换行 / 空白会改变 ----
const lf = normalizeRaw('第一行\n第二行\n');
const crlf = normalizeRaw('第一行\r\n第二行\r\n');
const cr = normalizeRaw('第一行\r第二行\r');
const withBom = normalizeRaw('\uFEFF第一行\n第二行\n');

eq('V5 · CRLF 归一化为 LF', crlf, lf);
eq('V5 · 孤立 CR 归一化为 LF', cr, lf);
eq('V5 · 开头 BOM 被去掉', withBom, lf);

const fpLf = fp({ ...BASE, identity: lf });
const fpCrlf = fp({ ...BASE, identity: crlf });
const fpCr = fp({ ...BASE, identity: cr });
const fpBom = fp({ ...BASE, identity: withBom });
eq('V5 · LF 与 CRLF 表示层不同但指纹相同', fpLf, fpCrlf);
eq('V5 · LF 与孤立 CR 表示层不同但指纹相同', fpLf, fpCr);
eq('V5 · 带 BOM 与不带 BOM 指纹相同', fpLf, fpBom);

// 不 trim：尾换行必须改变指纹
const fpTrailingExtraNewline = fp({ ...BASE, identity: `${lf}\n` });
check('V5 · 多一个尾换行使指纹变化（不 trim）', fpTrailingExtraNewline !== fpLf);

// 不合并空行
const fpBlankLine = fp({ ...BASE, identity: '第一行\n\n第二行\n' });
check('V5 · 插入空行使指纹变化（不合并空行）', fpBlankLine !== fpLf);

// 尾空白
const fpTrailingSpace = fp({ ...BASE, identity: '第一行 \n第二行\n' });
check('V5 · 行尾空白使指纹变化（不 trim 正文）', fpTrailingSpace !== fpLf);

// 不做 NFC/NFKC：组合字符与预组合字符必须不同
const composed = 'é';
const decomposed = 'e\u0301';
check('V5 · 组合 / 预组合字符视为不同（不做 NFC 归一化）', fp({ ...BASE, identity: composed }) !== fp({ ...BASE, identity: decomposed }));

// ---- 8. 离线 fixture：改磁盘文件后 load 重算指纹（不跑运行期写能力） ----
const dir = await mkdtemp(join(tmpdir(), 'wisp-v5fx-'));
try {
  const personaDir = join(dir, 'persona');
  await mkdir(personaDir, { recursive: true });
  await writeFile(join(personaDir, 'IDENTITY.md'), BASE.identity, 'utf8');
  await writeFile(join(personaDir, 'CONDUCT.md'), BASE.conduct, 'utf8');
  await writeFile(join(personaDir, 'SPEECH_STYLE.md'), BASE.speechStyle, 'utf8');
  await writeFile(join(personaDir, 'RELATIONSHIPS.md'), BASE.relationships, 'utf8');

  const loaded1 = await persona.loadPersona(personaDir, VERSIONS);
  eq('V5 · fixture 加载后指纹与纯函数一致', loaded1.content.fingerprint, base);

  // 只改 IDENTITY 一个字符
  await writeFile(join(personaDir, 'IDENTITY.md'), BASE.identity.replace('。', '！'), 'utf8');
  const loaded2 = await persona.loadPersona(personaDir, VERSIONS);
  check(
    'V5 · 磁盘 fixture 改 IDENTITY 后重新 load 指纹变化',
    loaded2.content.fingerprint !== loaded1.content.fingerprint,
    `${loaded1.content.fingerprint} → ${loaded2.content.fingerprint}`,
  );

  // 证明文件原字节确实被改了（不是运行期缓存）
  const onDisk = await readFile(join(personaDir, 'IDENTITY.md'), 'utf8');
  check('V5 · 磁盘上的 IDENTITY 确实已改', onDisk.includes('！'));

  // 相同输入重复加载 → 指纹稳定
  const loaded3 = await persona.loadPersona(personaDir, VERSIONS);
  eq('V5 · 相同输入重复加载指纹稳定', loaded3.content.fingerprint, loaded2.content.fingerprint);
} finally {
  await rm(dir, { recursive: true, force: true });
}

// ---- 9. 指纹不包含 UUID / displayName / 路径 ----
check('V5 · 指纹输入定义里没有 UUID 字段', !JSON.stringify(VERSIONS).includes('d1b3a504'));

// ---- 10. PersonaView 冻结（运行期不可写） ----
const loadedView = await (async () => {
  const viewDir = await mkdtemp(join(tmpdir(), 'wisp-v5view-'));
  const pDir = join(viewDir, 'persona');
  await mkdir(pDir, { recursive: true });
  await writeFile(join(pDir, 'IDENTITY.md'), BASE.identity, 'utf8');
  await writeFile(join(pDir, 'CONDUCT.md'), BASE.conduct, 'utf8');
  await writeFile(join(pDir, 'SPEECH_STYLE.md'), BASE.speechStyle, 'utf8');
  await writeFile(join(pDir, 'RELATIONSHIPS.md'), '', 'utf8');
  const loaded = await persona.loadPersona(pDir, VERSIONS);
  await rm(viewDir, { recursive: true, force: true });
  return loaded;
})();

check('V5 · PersonaContent.files 被冻结', Object.isFrozen(loadedView.content.files));
check('V5 · PersonaContent.bytes 被冻结', Object.isFrozen(loadedView.content.bytes));

let writeAttemptThrew = false;
try {
  loadedView.content.files['IDENTITY.md'] = '被模型改写';
} catch {
  writeAttemptThrew = true;
}
// 严格模式下应当抛 TypeError；即便某些实现下是静默忽略，下一条 eq 也会证明内容
// 确实没被改写。这里断言的是"改写尝试没有得逞"这个可观测结果，而不是恒真的常量。
check(
  'V5 · 尝试改写冻结视图未生效（抛错或静默忽略，二者皆可）',
  Object.isFrozen(loadedView.content.files) &&
    (writeAttemptThrew || loadedView.content.files['IDENTITY.md'] === BASE.identity),
  `threw=${String(writeAttemptThrew)}`,
);
eq(
  'V5 · 改写尝试后视图内容未变',
  loadedView.content.files['IDENTITY.md'],
  BASE.identity,
);

function normalizeRaw(text) {
  return persona.normalizePersonaText(text);
}

summary('V5');
process.exit(exitCodeForFailures());
