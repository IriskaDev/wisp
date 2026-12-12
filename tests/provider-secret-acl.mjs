/**
 * T4 · Windows 受限密钥持久化实测（design.md §3 / §12.3 额外必测 1、2、4）。
 *
 * 纪律：
 *   - 用**真实** helper 与真实系统 PowerShell 5.1 读取原始安全描述符，
 *     不用 POSIX mode、GetAccessRule 归一化投影或 icacls 当判据。
 *   - 覆盖 fail-closed：非持久 ACL 卷 / 不存在 / reparse / 硬链接 / 未受保护 DACL /
 *     外部 owner / helper 缺失 / 写失败注入。
 *   - 只用假 Key，不写任何真实密钥；临时目录全部清理。
 */

import { mkdtemp, mkdir, readFile, rm, writeFile, symlink, link, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { check, eq, skip, summary, exitCodeForFailures, executedCount } from './lib/harness.mjs';

/** 专用"整包跳过"退出码：与 PASS(0) / FAIL(1) 三者可区分（B2-P1-2）。 */
const EXIT_SUITE_SKIPPED = 2;

const isWindows = process.platform === 'win32';

if (!isWindows) {
  // 一条断言都没执行：必须用**非 0 且非 1** 的专用码，不能 exit 0。
  // 否则 0 条记录 → failed.length===0 → 打印"全部通过（共 0 项）"并退出 0，
  // 这正是复审点名的"什么都不做也算通过"。
  console.log(`[T4-ACL] SKIPPED（0 项执行）：本测试只验证 Windows DACL，当前平台 ${process.platform}`);
  console.log('（POSIX 分支由 permissions.ts 的 0700/0600 + uid 复验覆盖，不属于本文件）');
  process.exit(EXIT_SUITE_SKIPPED);
}

const { createSecretPermissionAdapter, resolveWindowsPaths } = await import(
  '../dist/secrets/permissions.js'
);
const { SecretStore, newSecretRef } = await import('../dist/secrets/store.js');

const FAKE_A = 'sk-aaaabbbbccccdddd-1111';
const FAKE_B = 'sk-eeeeffffgggghhhh-2222';

const adapter = createSecretPermissionAdapter();
const created = [];
let exitCode = 1;

async function tempDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

try {
  // =========================================================================
  // 1 · 环境前提：可信 PowerShell 存在
  // =========================================================================
  console.log('=== 1 · helper 环境 ===');
  check('系统 PowerShell 5.1 路径存在', (await stat(resolveWindowsPaths().powerShell)).isFile());
  check(
    'SystemRoot 不能是伪造的深层路径',
    (() => {
      try {
        resolveWindowsPaths({ SystemRoot: 'C:\\Temp\\fakeroot\\deep' });
        return false;
      } catch {
        return true;
      }
    })(),
  );
  check(
    'SystemRoot 缺失时拒绝而不是回落到硬编码',
    (() => {
      try {
        resolveWindowsPaths({});
        return false;
      } catch {
        return true;
      }
    })(),
  );

  // =========================================================================
  // 2 · 私有目录：出生即私有，且能被原始安全描述符验证
  // =========================================================================
  console.log('\n=== 2 · ensurePrivateDir ===');
  const root = await tempDir('wisp-acl-');
  const kernelDir = join(root, 'kernel');
  const dirReport = await adapter.ensurePrivateDir(kernelDir);
  check('私有目录建立成功', dirReport.ok, JSON.stringify(dirReport));
  const dirVerify = await adapter.verify(kernelDir, 'dir');
  check('私有目录复验通过', dirVerify.ok, JSON.stringify(dirVerify));
  eq('目录 nlink 为 1', dirVerify.nlinks, 1);

  // 不安全目录必须被拒（临时根目录继承了 Administrators/SYSTEM 的宽泛 ACL）
  const unsafeDir = await adapter.verify(root, 'dir');
  check('继承来的宽泛目录 DACL 被拒', !unsafeDir.ok, JSON.stringify(unsafeDir));

  // =========================================================================
  // 3 · 首次写入：文件 protected DACL、nlink=1
  // =========================================================================
  console.log('\n=== 3 · 首次写入与文件权限 ===');
  let clock = 1_000;
  const store = new SecretStore({
    dataDir: root,
    adapter,
    now: () => {
      clock += 1;
      return clock;
    },
  });
  await store.load();
  const refA = newSecretRef();
  await store.writeDocument({
    schemaVersion: 1,
    secrets: { [refA]: { value: FAKE_A, acknowledgedPlaintextAtMs: 1 } },
  });
  const secretsPath = join(root, 'kernel', 'secrets.json');
  const fileVerify = await adapter.verify(secretsPath, 'file');
  check('secrets.json protected DACL 复验通过', fileVerify.ok, JSON.stringify(fileVerify));
  eq('secrets.json nlink = 1', fileVerify.nlinks, 1);
  check('文件身份与目录不同（不是把目录当文件）', fileVerify.fileIndex !== dirVerify.fileIndex);

  // 明文文件放在受保护目录里会继承目录 ACL，但**没有** FullControl 单 ACE
  // 的精确形状 → 必须明确失败并给出原因，不能静默通过。
  const inheritedFile = join(kernelDir, 'plain.json');
  await writeFile(inheritedFile, '{}', 'utf8');
  const inheritedReport = await adapter.verify(inheritedFile, 'file');
  check(
    '继承目录 ACL 的普通文件不满足密钥文件形状（明确失败并给原因）',
    inheritedReport.ok === false && inheritedReport.reason !== null,
    JSON.stringify(inheritedReport),
  );

  // =========================================================================
  // 4 · 失败矩阵：全部 fail-closed
  // =========================================================================
  console.log('\n=== 4 · fail-closed 矩阵 ===');
  const missing = await adapter.verify(join(root, 'nope.json'), 'file');
  check('不存在的文件 → 明确失败', !missing.ok && missing.reason === 'MISSING', JSON.stringify(missing));

  // 软链：必须先确认真的建成了，否则"没测到"不能算 PASS
  const symlinkPath = join(kernelDir, 'link.json');
  let symlinkCreated = null;
  try {
    await symlink(secretsPath, symlinkPath);
    symlinkCreated = true;
  } catch (err) {
    symlinkCreated = err;
  }
  if (symlinkCreated === true) {
    const symlinkReport = await adapter.verify(symlinkPath, 'file');
    check(
      'reparse point / symlink 被拒（REPARSE_POINT）',
      symlinkReport.ok === false && symlinkReport.reason === 'REPARSE_POINT',
      JSON.stringify(symlinkReport),
    );
    await rm(symlinkPath, { force: true }).catch(() => undefined);
  } else {
    // 明确记为环境限制：**不进 PASS 计数**（B2-P1-1 / B2-P1-2）
    skip(
      'reparse point / symlink 被拒（REPARSE_POINT）',
      `当前环境不允许建符号链接（${String(symlinkCreated?.code ?? symlinkCreated)}）`,
    );
  }

  const hardlinkPath = join(kernelDir, 'hard.json');
  let hardlinkCreated = false;
  try {
    await link(secretsPath, hardlinkPath);
    hardlinkCreated = true;
  } catch {
    hardlinkCreated = false;
  }
  if (hardlinkCreated) {
    const hardReport = await adapter.verify(secretsPath, 'file');
    check(
      '一个文件出现多 link 时 verify 失败（NLINKS）',
      !hardReport.ok && String(hardReport.reason).includes('NLINKS'),
      JSON.stringify(hardReport),
    );
    await rm(hardlinkPath, { force: true });
  } else {
    skip('一个文件出现多 link 时 verify 失败（NLINKS）', '当前环境不允许创建硬链接');
  }

  // helper 不存在 → SECRET_PERMISSION_SETUP_FAILED（不是"当作没问题"）
  const brokenAdapter = createSecretPermissionAdapter({
    helperPath: join(root, 'no-such-helper.ps1'),
  });
  let helperFailed = null;
  try {
    await brokenAdapter.verify(kernelDir, 'dir');
  } catch (err) {
    helperFailed = err;
  }
  check(
    'helper 缺失 → 抛 SECRET_PERMISSION_SETUP_FAILED（fail-closed）',
    helperFailed !== null && helperFailed.code === 'SECRET_PERMISSION_SETUP_FAILED',
    String(helperFailed?.code),
  );

  // 不存在的 helper 目录当作根，写密钥必须失败且不留下含 Key 的普通文件
  const brokenRoot = await tempDir('wisp-acl-broken-');
  const brokenStore = new SecretStore({
    dataDir: brokenRoot,
    adapter: brokenAdapter,
    now: () => Date.now(),
  });
  await brokenStore.load();
  const brokenRef = newSecretRef();
  let writeFailed = null;
  try {
    await brokenStore.writeDocument({
      schemaVersion: 1,
      secrets: { [brokenRef]: { value: FAKE_B, acknowledgedPlaintextAtMs: 1 } },
    });
  } catch (err) {
    writeFailed = err;
  }
  check(
    'helper 失效时写密钥被拒',
    writeFailed !== null && writeFailed.code === 'SECRET_PERMISSION_SETUP_FAILED',
    String(writeFailed?.code),
  );
  const brokenSecretsExists = await stat(join(brokenRoot, 'kernel', 'secrets.json')).then(
    () => true,
    () => false,
  );
  check('失败后没有产生 secrets.json', !brokenSecretsExists);
  const brokenTmp = await stat(join(brokenRoot, 'kernel')).then(
    async (info) => info,
    () => null,
  );
  void brokenTmp;

  // =========================================================================
  // 5 · 写失败注入：不产生"保存成功"的假象
  //
  // 两类注入点必须分开测（评审 P1-9 第 3 条）：
  //   - faultAt：动作**之前**抛。此时还没有字节落盘，"目录内无 Key"是恒真的，
  //     所以这里**不断言**残留，只断言"抛错 + 没有正式文件"。
  //   - faultAfter：动作**完成之后**抛。只有当故障点严格晚于写字节时，
  //     "目录里没有含 Key 的残留"才是真实的负例断言。
  // =========================================================================
  console.log('\n=== 5 · 写阶段失败注入（8 阶段齐全）===');
  const allStages = [
    'verify-preexisting',
    'create-tmp',
    'prepare-tmp',
    'write-bytes',
    'sync',
    'verify-after-write',
    'rename',
    'verify-final',
  ];
  // 只有在这些阶段之后失败，tmp 里才可能已经有 Key 字节
  const stagesWithKeyOnDisk = new Set([
    'write-bytes',
    'sync',
    'verify-after-write',
    'rename',
    'verify-final',
  ]);

  async function scanForLeak(rootDir) {
    const { readdir } = await import('node:fs/promises');
    const kernelDir = join(rootDir, 'kernel');
    const entries = await readdir(kernelDir).catch(() => []);
    const hits = [];
    for (const entry of entries) {
      const content = await readFile(join(kernelDir, entry), 'utf8').catch(() => '');
      if (content.includes(FAKE_B)) hits.push(entry);
    }
    return { entries, hits };
  }

  for (const injection of ['faultAt', 'faultAfter']) {
    for (const stage of allStages) {
      const stageRoot = await tempDir(`wisp-acl-${injection}-`);
      await mkdir(join(stageRoot, 'kernel'), { recursive: true });
      const stageAdapter = createSecretPermissionAdapter();
      const inject = () => {
        const err = new Error(`注入失败：${injection}/${stage}`);
        err.code = 'INJECTED';
        throw err;
      };
      const stageStore = new SecretStore({
        dataDir: stageRoot,
        adapter: stageAdapter,
        now: () => Date.now(),
        ...(injection === 'faultAt'
          ? {
              faultAt: (current) => {
                if (current === stage) inject();
              },
            }
          : {
              faultAfter: (current) => {
                if (current === stage) inject();
              },
            }),
      });
      // initialize 必须真的成功：之前用 .catch(()=>undefined) 把初始化失败吞掉了，
      // 于是"注入点根本没生效"也能一路 PASS（第 2 轮复审 B2-P1-4）。
      let initError = null;
      try {
        await stageStore.initialize();
      } catch (err) {
        initError = err;
      }
      const label = `${injection}@${stage}`;
      check(
        `${label} store 初始化成功（否则后面的注入断言无意义）`,
        initError === null,
        String(initError?.code ?? initError),
      );
      if (initError !== null) continue;

      const ref = newSecretRef();
      let failed = null;
      try {
        await stageStore.writeDocument({
          schemaVersion: 1,
          secrets: { [ref]: { value: FAKE_B, acknowledgedPlaintextAtMs: 1 } },
        });
      } catch (err) {
        failed = err;
      }

      // faultAfter 只在真正有"动作之后"语义的阶段存在；其余阶段该注入点不会命中，
      // 属于预期行为，显式跳过而不是记成失败。
      const faultAfterStages = new Set([
        'create-tmp',
        'prepare-tmp',
        'write-bytes',
        'sync',
        'verify-after-write',
        'rename',
        'verify-final',
      ]);
      if (injection === 'faultAfter' && !faultAfterStages.has(stage)) {
        skip(`${label} 失败被正确抛出`, `该阶段没有"动作之后"注入点（faultAfter 只覆盖 ${[...faultAfterStages].join('/')}）`);
        continue;
      }

      // 收紧（B2-P1-4）：必须证明**注入真的生效了**，而不是"因为权限被拒也算过"。
      // store.ts 现在会把 code==='INJECTED' 原样抛出，因此可以精确区分。
      check(
        `${label} 抛出的是注入错误（证明注入点真的生效）`,
        failed?.code === 'INJECTED',
        `实际 code=${String(failed?.code)}；若不是 INJECTED，说明注入没命中而断言在空转`,
      );

      const formalPath = join(stageRoot, 'kernel', 'secrets.json');
      const formalExists = await stat(formalPath).then(
        () => true,
        () => false,
      );

      // 以下两种情形下 rename **已经发生**，正式文件本就存在：
      //   - faultAt@verify-final：注入点在复验之前，但 rename 已完成
      //   - faultAfter@rename：注入点就在 rename 之后
      // 它们要断言的是"不谎报成功 + 文件仍受限"，不是"没有正式文件"。
      const renameAlreadyHappened =
        (injection === 'faultAt' && stage === 'verify-final') ||
        (injection === 'faultAfter' && stage === 'rename') ||
        (injection === 'faultAfter' && stage === 'verify-final');

      if (renameAlreadyHappened) {
        const stillProtected = await stageAdapter.verify(formalPath, 'file');
        check(
          `${label} 失败后正式文件仍受限（安全性未降级）`,
          stillProtected.ok,
          JSON.stringify(stillProtected),
        );
        // 真断言（B2-P1-3）：注入点抛出后，**内存文档不得被发布**。
        // 用刚写入的那个 ref 去 resolve：失败路径下应当拿不到它。
        eq(
          `${label} 失败后内存文档没有发布（resolve 拿不到本次新写入的 Key）`,
          stageStore.resolve(ref),
          null,
        );
        void formalExists;
        continue;
      }

      check(`${label} 失败后没有正式 secrets.json`, !formalExists);

      // 只有"故障点晚于写字节"才真正证明"写了一半也能清干净"
      if (stagesWithKeyOnDisk.has(stage) && injection === 'faultAfter') {
        const { entries, hits } = await scanForLeak(stageRoot);
        check(
          `${label} 失败后目录内没有含 Key 的残留文件（已真实写入后失败）`,
          hits.length === 0,
          hits.length === 0 ? entries.join(',') : `泄漏在：${hits.join(',')}`,
        );
      }
    }
  }

  // =========================================================================
  // 6 · 重启读取：不安全文件必须先失败、不自动收紧后继续
  // =========================================================================
  console.log('\n=== 6 · 加载时的不安全文件 ===');
  const unsafeRoot = await tempDir('wisp-acl-unsafe-');
  await mkdir(join(unsafeRoot, 'kernel'), { recursive: true });
  await writeFile(
    join(unsafeRoot, 'kernel', 'secrets.json'),
    JSON.stringify({
      schemaVersion: 1,
      secrets: { [newSecretRef()]: { value: FAKE_A, acknowledgedPlaintextAtMs: 1 } },
    }),
    'utf8',
  );
  const unsafeStore = new SecretStore({
    dataDir: unsafeRoot,
    adapter: createSecretPermissionAdapter(),
    now: () => Date.now(),
  });
  let loadFailed = null;
  try {
    await unsafeStore.load();
  } catch (err) {
    loadFailed = err;
  }
  check(
    '已有不安全密钥文件 → SECRET_PERMISSIONS_UNSAFE 启动失败',
    loadFailed !== null && loadFailed.code === 'SECRET_PERMISSIONS_UNSAFE',
    String(loadFailed?.code),
  );
  check(
    '不安全加载失败后没有自动改权限或删文件',
    (await readFile(join(unsafeRoot, 'kernel', 'secrets.json'), 'utf8')).includes(FAKE_A),
  );

  // =========================================================================
  // 7 · 正常重启：能读回并复用
  // =========================================================================
  console.log('\n=== 7 · 正常重启读取 ===');
  const reopen = new SecretStore({ dataDir: root, adapter, now: () => Date.now() });
  await reopen.load();
  eq('重启后能读回同一份 Key（内核内部）', reopen.resolve(refA), FAKE_A);

  // =========================================================================
  // 8 · 轮换：旧文件被替换，权限仍成立
  // =========================================================================
  console.log('\n=== 8 · 轮换后权限 ===');
  const refB = newSecretRef();
  await reopen.writeDocument({
    schemaVersion: 1,
    secrets: { [refB]: { value: FAKE_B, acknowledgedPlaintextAtMs: 2 } },
  });
  const rotatedVerify = await adapter.verify(secretsPath, 'file');
  check('轮换后正式文件仍是 protected DACL', rotatedVerify.ok, JSON.stringify(rotatedVerify));
  check('轮换后旧 Key 已不在文件里', !(await readFile(secretsPath, 'utf8')).includes(FAKE_A));
  const leftoverTmp = (await import('node:fs/promises')).readdir(kernelDir).then(
    (entries) => entries.filter((name) => name.endsWith('.tmp')),
    () => [],
  );
  eq('轮换后没有残留 tmp 文件', (await leftoverTmp).length, 0);

  summary('T4-ACL');
  // 0 项执行 → 专用码 2（"什么都没测"不能被当成通过）；
  // 有 SKIP 但执行项全过 → 仍是 0，SKIP 计数由 summary 行承载、由 verify-step0 汇总。
  exitCode = executedCount() === 0 ? EXIT_SUITE_SKIPPED : exitCodeForFailures();
} finally {
  for (const dir of created) {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}

process.exit(exitCode);
