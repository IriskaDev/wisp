/**
 * V6 · RELATIONSHIPS 空文件参与指纹计算。
 *
 * 主判据：存在且空 → 有内容 → 又变回同样空，指纹必须**变化后再恢复原值**。
 * 另外覆盖（design.md §3.3）：
 *   - 删除文件是 PERSONA_FILE_MISSING（缺失 ≠ 空文件）
 *   - 只有空白与 0 字节内容不同
 *   - 四个文件分别缺失都要报 PERSONA_FILE_MISSING（不只删 IDENTITY）
 *   - 超长 → PERSONA_TOO_LARGE，不截断后仍用原指纹
 *   - IDENTITY / CONDUCT 空或仅空白 → PERSONA_CONTENT_EMPTY
 *   - SPEECH_STYLE 缺追问短句 → 拒绝；问答对 → 警告但保存
 *   - 非法 UTF-8 → 拒绝
 */

import { mkdtemp, mkdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { check, eq, summary, exitCodeForFailures } from './lib/harness.mjs';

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

const BASE = {
  identity: '我是小澄，一个只在这台机器上运行的陪伴实体。\n',
  conduct: '先确认需求再动手；不确定时不要编造。\n',
  speechStyle: '唔，先确认下，你要哪份文件？\n',
};

async function makePersonaDir(relationships) {
  const root = await mkdtemp(join(tmpdir(), 'wisp-v6-'));
  const dir = join(root, 'persona');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'IDENTITY.md'), BASE.identity, 'utf8');
  await writeFile(join(dir, 'SAFETY.md'), BASE.conduct, 'utf8');
  await writeFile(join(dir, 'SPEECH_STYLE.md'), BASE.speechStyle, 'utf8');
  if (relationships !== undefined) {
    await writeFile(join(dir, 'RELATIONSHIPS.md'), relationships, 'utf8');
  }
  return { root, dir };
}

async function loadFingerprint(dir) {
  const loaded = await persona.loadPersona(dir, VERSIONS);
  return loaded.content.fingerprint;
}

// ===========================================================================
// 主判据：空 → 非空 → 同样空
// ===========================================================================
console.log('=== 空 → 非空 → 同样空 ===');

const { root, dir } = await makePersonaDir('');
try {
  const fpEmpty1 = await loadFingerprint(dir);
  console.log(`空 RELATIONSHIPS 指纹=${fpEmpty1}`);

  const relStat = await stat(join(dir, 'RELATIONSHIPS.md'));
  eq('空 RELATIONSHIPS 文件存在且 0 字节', relStat.size, 0);

  // 空 → 有内容
  await writeFile(join(dir, 'RELATIONSHIPS.md'), '与用户：刚刚认识。\n', 'utf8');
  const fpFilled = await loadFingerprint(dir);
  console.log(`非空 RELATIONSHIPS 指纹=${fpFilled}`);
  check('V6 · 空 → 非空，指纹变化', fpFilled !== fpEmpty1, `${fpEmpty1} → ${fpFilled}`);

  // 非空 → 同样空
  await writeFile(join(dir, 'RELATIONSHIPS.md'), '', 'utf8');
  const fpEmpty2 = await loadFingerprint(dir);
  console.log(`再变回空 指纹=${fpEmpty2}`);
  eq('V6 · 再变回同样空，指纹恢复原值', fpEmpty2, fpEmpty1);

  // 换一段不同内容再变空，仍回到原值（不是缓存）
  await writeFile(join(dir, 'RELATIONSHIPS.md'), '完全不同的关系内容\n', 'utf8');
  const fpOther = await loadFingerprint(dir);
  check('V6 · 换另一段内容指纹又变', fpOther !== fpFilled && fpOther !== fpEmpty1);
  await writeFile(join(dir, 'RELATIONSHIPS.md'), '', 'utf8');
  eq('V6 · 再次变空仍恢复原值', await loadFingerprint(dir), fpEmpty1);
} finally {
  await rm(root, { recursive: true, force: true });
}

// ===========================================================================
// 缺失 ≠ 空文件
// ===========================================================================
console.log('\n=== 缺失 vs 空文件 ===');

const missing = await makePersonaDir(undefined);
try {
  const missingExists = await stat(join(missing.dir, 'RELATIONSHIPS.md')).then(
    () => true,
    () => false,
  );
  eq('前提：RELATIONSHIPS.md 确实不存在', missingExists, false);

  let missingError = null;
  try {
    await persona.loadPersona(missing.dir, VERSIONS);
  } catch (err) {
    missingError = err;
  }
  check('V6 · 删除 RELATIONSHIPS 文件是失败，不是当空', missingError !== null);
  eq('V6 · 错误码为 PERSONA_FILE_MISSING', missingError?.code, 'PERSONA_FILE_MISSING');
  eq('V6 · 错误指出具体文件', missingError?.data?.file, 'RELATIONSHIPS.md');

  // 补成 0 字节文件后就能加载
  await writeFile(join(missing.dir, 'RELATIONSHIPS.md'), '', 'utf8');
  const fp = await loadFingerprint(missing.dir);
  check('V6 · 补成 0 字节文件后可以加载', typeof fp === 'string');
} finally {
  await rm(missing.root, { recursive: true, force: true });
}

// ===========================================================================
// 只有空白 ≠ 0 字节
// ===========================================================================
console.log('\n=== 空白 vs 0 字节 ===');

const blank = await makePersonaDir('');
try {
  const fpZero = await loadFingerprint(blank.dir);

  await writeFile(join(blank.dir, 'RELATIONSHIPS.md'), '   \n\n\t\n', 'utf8');
  const fpBlank = await loadFingerprint(blank.dir);
  check(
    'V6 · 空白也参与指纹（不被 trim 成空）',
    fpZero !== fpBlank,
    `${fpZero} vs ${fpBlank}`,
  );

  await writeFile(join(blank.dir, 'RELATIONSHIPS.md'), '', 'utf8');
  eq('V6 · 从空白回到 0 字节，指纹恢复', await loadFingerprint(blank.dir), fpZero);

  // 单空格 vs 双空格
  await writeFile(join(blank.dir, 'RELATIONSHIPS.md'), ' ', 'utf8');
  const fpOne = await loadFingerprint(blank.dir);
  await writeFile(join(blank.dir, 'RELATIONSHIPS.md'), '  ', 'utf8');
  const fpTwo = await loadFingerprint(blank.dir);
  check('V6 · 1 空格与 2 空格指纹不同', fpOne !== fpTwo);
} finally {
  await rm(blank.root, { recursive: true, force: true });
}

// ===========================================================================
// 四个文件分别缺失都要报错
// ===========================================================================
console.log('\n=== 四文件分别缺失 ===');

for (const name of ['IDENTITY.md', 'SAFETY.md', 'SPEECH_STYLE.md', 'RELATIONSHIPS.md']) {
  const fixture = await makePersonaDir('与用户：初识。\n');
  try {
    await unlink(join(fixture.dir, name));
    let error = null;
    try {
      await persona.loadPersona(fixture.dir, VERSIONS);
    } catch (err) {
      error = err;
    }
    check(`V6 · 缺 ${name} 报错`, error !== null);
    eq(`V6 · 缺 ${name} 错误码 PERSONA_FILE_MISSING`, error?.code, 'PERSONA_FILE_MISSING');
    eq(`V6 · 缺 ${name} 指出正确文件`, error?.data?.file, name);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
}

// ===========================================================================
// 超长 → PERSONA_TOO_LARGE（不截断）
// ===========================================================================
console.log('\n=== 超长 ===');

const big = await makePersonaDir('');
try {
  const tooLong = 'x'.repeat(persona.PERSONA_MAX_BYTES + 1);
  await writeFile(join(big.dir, 'IDENTITY.md'), tooLong, 'utf8');
  let error = null;
  try {
    await persona.loadPersona(big.dir, VERSIONS);
  } catch (err) {
    error = err;
  }
  eq('V6 · 超长人格报 PERSONA_TOO_LARGE', error?.code, 'PERSONA_TOO_LARGE');
  eq('V6 · 错误带文件与字节数', typeof error?.data?.bytes, 'number');

  // 恰好 16KiB 可以加载（边界）
  await writeFile(join(big.dir, 'IDENTITY.md'), 'x'.repeat(persona.PERSONA_MAX_BYTES), 'utf8');
  const okFp = await loadFingerprint(big.dir);
  check('V6 · 恰好 16KiB 可以加载（边界通过）', typeof okFp === 'string');

  // 超长关系文件也一样
  const big2 = await makePersonaDir('');
  try {
    await writeFile(
      join(big2.dir, 'RELATIONSHIPS.md'),
      'y'.repeat(persona.PERSONA_MAX_BYTES + 1),
      'utf8',
    );
    let err2 = null;
    try {
      await persona.loadPersona(big2.dir, VERSIONS);
    } catch (err) {
      err2 = err;
    }
    eq('V6 · RELATIONSHIPS 超长同样拒绝', err2?.code, 'PERSONA_TOO_LARGE');
  } finally {
    await rm(big2.root, { recursive: true, force: true });
  }
} finally {
  await rm(big.root, { recursive: true, force: true });
}

// ===========================================================================
// IDENTITY / CONDUCT 空或仅空白
// ===========================================================================
console.log('\n=== IDENTITY / CONDUCT 空 ===');

for (const [name, key] of [
  ['IDENTITY.md', 'identity'],
  ['SAFETY.md', 'conduct'],
]) {
  const fixture = await makePersonaDir('');
  try {
    await writeFile(join(fixture.dir, name), '', 'utf8');
    let error = null;
    try {
      await persona.loadPersona(fixture.dir, VERSIONS);
    } catch (err) {
      error = err;
    }
    eq(`V6 · 空 ${name} 被 PERSONA_CONTENT_EMPTY 拒绝`, error?.code, 'PERSONA_CONTENT_EMPTY');

    await writeFile(join(fixture.dir, name), '   \n\t\n ', 'utf8');
    let error2 = null;
    try {
      await persona.loadPersona(fixture.dir, VERSIONS);
    } catch (err) {
      error2 = err;
    }
    eq(`V6 · 仅空白 ${name} 也被拒`, error2?.code, 'PERSONA_CONTENT_EMPTY');
    void key;
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
}

// ===========================================================================
// SPEECH_STYLE 追问句 / 问答对
// ===========================================================================
console.log('\n=== SPEECH_STYLE ===');

const speech = await makePersonaDir('');
try {
  // 只有「我会追问」但没有实际追问短句 → 拒绝
  await writeFile(join(speech.dir, 'SPEECH_STYLE.md'), '我会追问的，放心。\n', 'utf8');
  let error = null;
  try {
    await persona.loadPersona(speech.dir, VERSIONS);
  } catch (err) {
    error = err;
  }
  eq('V6 · 无实际追问短句被拒', error?.code, 'PERSONA_CONTENT_EMPTY');
  eq('V6 · 拒绝原因标 SPEECH_FOLLOWUP_MISSING', error?.data?.reason, 'SPEECH_FOLLOWUP_MISSING');

  // 固定正例
  await writeFile(join(speech.dir, 'SPEECH_STYLE.md'), '唔，先确认下，你要哪份文件？\n', 'utf8');
  let okError = null;
  let okLoaded = null;
  try {
    okLoaded = await persona.loadPersona(speech.dir, VERSIONS);
  } catch (err) {
    okError = err;
  }
  check('V6 · 固定正例通过', okError === null, String(okError));
  eq('V6 · 正例无警告', okLoaded?.warnings.length, 0);

  // 问答对式 → 警告但保存
  await writeFile(
    join(speech.dir, 'SPEECH_STYLE.md'),
    'Q：你要哪份文件？\nA：先确认下，我需要知道范围。\n唔，先确认下，你要哪份文件？\n',
    'utf8',
  );
  const qaLoaded = await persona.loadPersona(speech.dir, VERSIONS);
  eq('V6 · 问答对式给 1 条警告', qaLoaded.warnings.length, 1);
  eq('V6 · 警告码 SPEECH_QA_STYLE_WARNING', qaLoaded.warnings[0]?.code, 'SPEECH_QA_STYLE_WARNING');
  check('V6 · 问答对式仍保存并算出指纹', typeof qaLoaded.content.fingerprint === 'string');

  // 空 SPEECH_STYLE
  await writeFile(join(speech.dir, 'SPEECH_STYLE.md'), '\n\n', 'utf8');
  let emptyErr = null;
  try {
    await persona.loadPersona(speech.dir, VERSIONS);
  } catch (err) {
    emptyErr = err;
  }
  eq('V6 · 空 SPEECH_STYLE 被拒', emptyErr?.code, 'PERSONA_CONTENT_EMPTY');

  // 有问号但缺业务词
  await writeFile(join(speech.dir, 'SPEECH_STYLE.md'), '你要哪份？\n', 'utf8');
  let noBizErr = null;
  try {
    await persona.loadPersona(speech.dir, VERSIONS);
  } catch (err) {
    noBizErr = err;
  }
  eq('V6 · 缺业务对象词被拒', noBizErr?.code, 'PERSONA_CONTENT_EMPTY');
} finally {
  await rm(speech.root, { recursive: true, force: true });
}

// ===========================================================================
// 非法 UTF-8
// ===========================================================================
console.log('\n=== 非法 UTF-8 ===');

const bad = await makePersonaDir('');
try {
  // 0xFF 不是合法 UTF-8 起始字节
  await writeFile(join(bad.dir, 'IDENTITY.md'), Buffer.from([0xff, 0xfe, 0x41]));
  let error = null;
  try {
    await persona.loadPersona(bad.dir, VERSIONS);
  } catch (err) {
    error = err;
  }
  check('V6 · 非法 UTF-8 被拒绝', error !== null, String(error));
  check(
    'V6 · 非法 UTF-8 不静默替换成 U+FFFD',
    error?.data?.code2 === 'PERSONA_INVALID_UTF8',
    JSON.stringify(error?.data),
  );
} finally {
  await rm(bad.root, { recursive: true, force: true });
}

// ===========================================================================
// 空 RELATIONSHIPS 也参与指纹：对比完全不同的内容仍不同
// ===========================================================================
console.log('\n=== 空 vs 各类非空 ===');

const variants = ['与用户：初识。\n', 'A\n', '\n', ' ', '0'];
for (const value of variants) {
  const fixture = await makePersonaDir('');
  try {
    const fpZero = await loadFingerprint(fixture.dir);
    await writeFile(join(fixture.dir, 'RELATIONSHIPS.md'), value, 'utf8');
    const fpValue = await loadFingerprint(fixture.dir);
    check(
      `V6 · 0 字节 vs ${JSON.stringify(value)} 指纹不同`,
      fpZero !== fpValue,
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
}

// ===========================================================================
// 旧文件名 CONDUCT.md 自动迁移为 SAFETY.md
// ===========================================================================
console.log('\n=== 旧 CONDUCT.md 自动迁移 ===');

const legacyRoot = await mkdtemp(join(tmpdir(), 'wisp-v6-legacy-'));
const legacyDir = join(legacyRoot, 'persona');
try {
  await mkdir(legacyDir, { recursive: true });
  await writeFile(join(legacyDir, 'IDENTITY.md'), BASE.identity, 'utf8');
  await writeFile(join(legacyDir, 'CONDUCT.md'), BASE.conduct, 'utf8');
  await writeFile(join(legacyDir, 'SPEECH_STYLE.md'), BASE.speechStyle, 'utf8');
  await writeFile(join(legacyDir, 'RELATIONSHIPS.md'), '与用户：初识。\n', 'utf8');

  const migrated = await persona.loadPersona(legacyDir, VERSIONS);
  eq('V6 · 旧 CONDUCT.md 内容读取到 SAFETY.md', migrated.content.files['SAFETY.md'], BASE.conduct);
  const safetyOnDisk = await readFile(join(legacyDir, 'SAFETY.md'), 'utf8');
  eq('V6 · 磁盘已生成 SAFETY.md', safetyOnDisk, BASE.conduct);
  const legacyStillExists = await stat(join(legacyDir, 'CONDUCT.md')).then(
    () => true,
    () => false,
  );
  eq('V6 · 旧 CONDUCT.md 已被移除', legacyStillExists, false);
} finally {
  await rm(legacyRoot, { recursive: true, force: true });
}

summary('V6');
process.exit(exitCodeForFailures());
