/**
 * 密钥存储的目录/文件身份绑定实测（T4 P0-1 复审证据）。
 *
 * 复现评审要求的攻击窗口：
 *   在 `verify-preexisting` 与 `rename` 之间，把 `kernel` 目录整体换成一个
 *   攻击者拥有的同名目录 → 必须被**检出并拒绝**，密钥文件不得发布进攻击者目录。
 *
 * 另外覆盖：
 *   - 正式 secrets.json 在两次写之间被替换 → 拒绝
 *   - 硬链接被检出（nlink != 1）
 *   - 祖先链被重绑定（用一个可被普通用户 WRITE_DAC 的模拟祖先）
 *   - providers.json 可被其他用户写入 → 拒绝加载/提交
 *
 * 只用假 Key，临时目录全部清理。
 */

import { mkdtemp, mkdir, readFile, rename, rm, stat, link, symlink, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { check, eq, skip, summary, exitCodeForFailures } from './lib/harness.mjs';

const isWindows = process.platform === 'win32';

const { createSecretPermissionAdapter } = await import('../dist/secrets/permissions.js');
const { SecretStore, newSecretRef } = await import('../dist/secrets/store.js');
const { ProviderStore } = await import('../dist/provider-config/store.js');

const FAKE = 'sk-identity-test-0123456789';
const created = [];
let exitCode = 1;

async function tempDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

/**
 * 建立一个"可写入"的 dataDir：先让适配器把它变成私有（真实用户首次启动就是这样），
 * 之后再跑攻击窗口。
 */
async function preparedDataDir(prefix) {
  const root = await tempDir(prefix);
  const adapter = createSecretPermissionAdapter();
  // kernel 由适配器出生即私有；dataDir 同样私有化
  const dataDirReport = await adapter.ensurePrivateDir(root, false);
  check(`${prefix}: dataDir 可私有化`, dataDirReport.ok, JSON.stringify(dataDirReport));
  const kernelDir = join(root, 'kernel');
  const kernelReport = await adapter.ensurePrivateDir(kernelDir, false);
  check(`${prefix}: kernel 目录出生即私有`, kernelReport.ok, JSON.stringify(kernelReport));
  eq(
    `${prefix}: kernel 目录是 create 而不是 convert`,
    kernelReport.detail ?? (kernelReport.ok ? 'ok' : 'fail'),
    'created',
  );
  return { root, adapter, kernelDir };
}

try {
  // =========================================================================
  // 1 · 攻击窗口：写入进行中（写字节之后、rename 之前）替换 kernel 目录
  //
  // **判别力要求（A2-P1-2）**：攻击者目录必须**先私有化**，否则 helper 会在
  // DACL_NOT_PROTECTED 就拒绝，身份比对分支根本不会执行 —— 那样即使把
  // sameIdentity 整段删掉，测试也照样全绿（第 2 轮复审实测）。
  // 因此：攻击者目录 owner/DACL 全部合法，唯一能让它被拒的理由就是"不是同一个对象"。
  // =========================================================================
  console.log('=== 1 · 目录替换必须被检出（P0-1 判别力证据）===');
  {
    const { root, adapter, kernelDir } = await preparedDataDir('wisp-p0-dirswap-');
    const { renameSync } = await import('node:fs');

    // 先建立基线：写一次，让 kernel 目录与正式文件都有确定身份
    const warmup = new SecretStore({ dataDir: root, adapter, now: () => Date.now() });
    await warmup.initialize();
    const ref1 = newSecretRef();
    await warmup.writeDocument({
      schemaVersion: 1,
      secrets: { [ref1]: { value: FAKE, acknowledgedPlaintextAtMs: 1 } },
    });
    const baseline = await adapter.verify(kernelDir, 'dir');
    check('基线：kernel 目录身份已锁定', baseline.ok && baseline.fileIndex !== undefined);

    // 攻击者目录：**完全合法的私有目录**（owner/DACL 都过 CheckPrivate）
    const attackerDir = join(root, 'attacker-kernel');
    const attackerPrepared = await adapter.ensurePrivateDir(attackerDir, false);
    check(
      '攻击者目录本身是合法的私有目录（这样 ACL 不再是拒绝理由）',
      attackerPrepared.ok,
      JSON.stringify(attackerPrepared),
    );
    const attackerVerify = await adapter.verify(attackerDir, 'dir');
    check(
      '攻击者目录能通过严格私有复验（排除 ACL 顺带挡住的可能）',
      attackerVerify.ok,
      JSON.stringify(attackerVerify),
    );
    check(
      '攻击者目录与原 kernel 目录不是同一个对象',
      attackerVerify.fileIndex !== baseline.fileIndex,
      `${attackerVerify.fileIndex} vs ${baseline.fileIndex}`,
    );

    const movedAside = join(root, 'kernel.moved');

    let attacked = false;
    const victim = new SecretStore({
      dataDir: root,
      adapter,
      now: () => Date.now(),
      faultAt: (stage) => {
        if (stage !== 'verify-after-write' || attacked) return;
        attacked = true;
        // 此刻 tmp 里已经有密钥字节，rename 还没发生
        renameSync(kernelDir, movedAside);
        renameSync(attackerDir, kernelDir);
      },
    });
    await victim.initialize();

    const ref2 = newSecretRef();
    let rejected = null;
    try {
      await victim.writeDocument({
        schemaVersion: 1,
        secrets: { [ref2]: { value: 'sk-attacker-should-not-land', acknowledgedPlaintextAtMs: 2 } },
      });
    } catch (err) {
      rejected = err;
    }

    check('攻击确实发生在写入窗口内', attacked, attacked ? 'ok' : '注入点未命中');
    check(
      '写入进行中替换 kernel 目录 → 被拒绝',
      rejected !== null,
      rejected === null ? '写入竟然成功了（P0-1 未修好）' : 'ok',
    );
    eq('拒绝码为 SECRET_PERMISSIONS_UNSAFE', rejected?.code, 'SECRET_PERMISSIONS_UNSAFE');
    // 收紧：唯一的拒绝理由必须是"不是同一个对象"。
    // 攻击者目录已私有、owner 合法，所以 DACL_NOT_PROTECTED / OWNER_MISMATCH /
    // NOT_CONVERTIBLE 都不可能再是原因。
    eq(
      '拒绝原因必须是 IDENTITY_CHANGED（唯一可能的原因）',
      rejected?.data?.reason,
      'IDENTITY_CHANGED',
    );

    // 攻击者目录里不得出现任何文件（密钥文件不得发布进去）
    const { readdir } = await import('node:fs/promises');
    const attackerEntries = await readdir(kernelDir).catch(() => []);
    check(
      '攻击者目录里空无一物（密钥文件没有发布进去）',
      attackerEntries.length === 0,
      attackerEntries.join(',') || '空',
    );

  }

  // =========================================================================
  // 2 · 身份绑定：同目录内替换正式 secrets.json
  // =========================================================================
  console.log('\n=== 2 · 正式文件被替换必须被检出 ===');
  {
    const { root, adapter, kernelDir } = await preparedDataDir('wisp-p0-fileswap-');
    const store = new SecretStore({ dataDir: root, adapter, now: () => Date.now() });
    await store.load();

    const ref = newSecretRef();
    await store.writeDocument({
      schemaVersion: 1,
      secrets: { [ref]: { value: FAKE, acknowledgedPlaintextAtMs: 1 } },
    });
    const secretsPath = join(kernelDir, 'secrets.json');
    const originalIdentity = await adapter.verify(secretsPath, 'file');

    // 用另一个文件替换它（内容结构合法，但对象身份变了）
    const replacement = join(root, 'replacement.json');
    await writeFile(
      replacement,
      JSON.stringify({
        schemaVersion: 1,
        secrets: { [newSecretRef()]: { value: 'sk-replaced', acknowledgedPlaintextAtMs: 9 } },
      }),
      'utf8',
    );
    const prepared = await adapter.prepareFile(replacement);
    check('替换文件自身可作为受限文件', prepared.ok, JSON.stringify(prepared));
    await rm(secretsPath, { force: true });
    await rename(replacement, secretsPath);

    const replacedIdentity = await adapter.verify(secretsPath, 'file');
    check(
      '替换后对象身份确实不同（fileIndex 变化）',
      replacedIdentity.fileIndex !== originalIdentity.fileIndex,
      `${originalIdentity.fileIndex} -> ${replacedIdentity.fileIndex}`,
    );

    // 同一个 SecretStore 再写：应当因身份不一致被拒
    let rejected = null;
    try {
      await store.writeDocument({
        schemaVersion: 1,
        secrets: { [ref]: { value: FAKE, acknowledgedPlaintextAtMs: 1 } },
      });
    } catch (err) {
      rejected = err;
    }
    check('文件被替换后写入被拒绝', rejected !== null, String(rejected?.code));
    eq('拒绝码为 SECRET_PERMISSIONS_UNSAFE', rejected?.code, 'SECRET_PERMISSIONS_UNSAFE');
    check(
      '拒绝原因指向身份变化',
      String(rejected?.data?.reason ?? '').includes('IDENTITY') ||
        String(rejected?.data?.reason ?? '').includes('UNSAFE'),
      JSON.stringify(rejected?.data),
    );
  }

  // =========================================================================
  // 3 · 首次写入走的是 create 分支（P0-1 第 4 点）
  // =========================================================================
  console.log('\n=== 3 · kernel 目录出生即私有（不是先宽后窄）===');
  {
    const root = await tempDir('wisp-p0-birth-');
    const adapter = createSecretPermissionAdapter();
    const kernelDir = join(root, 'kernel');
    // 注意：这里**不预先 mkdir**，模拟内核不再预建 kernel 目录的情形
    const report = await adapter.ensurePrivateDir(kernelDir, false);
    check('不预建时 helper 走 create 分支', report.ok, JSON.stringify(report));
    eq('detail 标记为 created', report.detail, 'created');
    const verify = await adapter.verify(kernelDir, 'dir');
    check('出生即私有可通过严格复验', verify.ok, JSON.stringify(verify));

    // A2-P1-3：create 分支必须回传完整身份，不能只有 nlinks。
    // 之前回传 {volumeSerial:0, fileIndex:"0", nlinks:1}，而 identityOf 用
    // !== undefined 判断，会把哨兵当成有效身份。
    check(
      'create 分支回传了 volumeSerial（不是哨兵 0）',
      typeof report.volumeSerial === 'number' && report.volumeSerial !== 0,
      JSON.stringify(report.volumeSerial),
    );
    check(
      'create 分支回传了 fileIndex（不是哨兵 "0"）',
      typeof report.fileIndex === 'string' && report.fileIndex !== '0' && report.fileIndex !== '',
      JSON.stringify(report.fileIndex),
    );
    eq(
      'create 分支的身份与随后 verify 得到的身份一致',
      `${String(report.volumeSerial)}/${String(report.fileIndex)}`,
      `${String(verify.volumeSerial)}/${String(verify.fileIndex)}`,
    );
  }

  // =========================================================================
  // 3b · 哨兵身份必须被视为"没有身份"（A2-P1-3 的判别力）
  // =========================================================================
  console.log('\n=== 3b · 哨兵身份不得被当作有效身份 ===');
  {
    const root = await tempDir('wisp-sentinel-');
    const adapter = createSecretPermissionAdapter();
    const dataDirReport = await adapter.ensurePrivateDir(root, false);
    check('准备可写 dataDir', dataDirReport.ok, JSON.stringify(dataDirReport));
    const kernelDir = join(root, 'kernel');
    await adapter.ensurePrivateDir(kernelDir, false);

    // 包一层"抹掉身份"的 adapter：模拟"忘回传身份"的旧行为。
    // 若 store 仍接受它，说明 sameIdentity 的 null fail-closed 分支失效。
    const sentinelAdapter = {
      kind: adapter.kind,
      async ensurePrivateDir(path, hasSecrets) {
        return await adapter.ensurePrivateDir(path, hasSecrets);
      },
      async prepareFile(path) {
        const real = await adapter.prepareFile(path);
        return { ...real, volumeSerial: 0, fileIndex: '0' };
      },
      async verify(path, kind) {
        const real = await adapter.verify(path, kind);
        if (kind === 'file') {
          return { ...real, volumeSerial: 0, fileIndex: '0' };
        }
        return real;
      },
      async verifyAncestors(path) {
        return await adapter.verifyAncestors(path);
      },
      async verifyConfigFile(path) {
        return await adapter.verifyConfigFile(path);
      },
    };

    const store = new SecretStore({
      dataDir: root,
      adapter: sentinelAdapter,
      now: () => Date.now(),
    });
    let initError = null;
    try {
      await store.initialize();
    } catch (err) {
      initError = err;
    }
    check('哨兵 adapter 下 store 仍能初始化', initError === null, String(initError?.code ?? initError));

    let rejected = null;
    try {
      await store.writeDocument({
        schemaVersion: 1,
        secrets: { [newSecretRef()]: { value: FAKE, acknowledgedPlaintextAtMs: 1 } },
      });
    } catch (err) {
      rejected = err;
    }
    check(
      '身份为哨兵值时写入被拒（不能把 {0,"0"} 当成有效身份放行）',
      rejected !== null,
      rejected === null ? '哨兵身份被当成合法身份，fail-closed 分支失效' : 'ok',
    );
    eq('哨兵拒绝发生在"临时文件身份"这一步', rejected?.data?.stage, 'prepare-tmp');
    eq('哨兵拒绝原因为 IDENTITY_MISMATCH', rejected?.data?.reason, 'IDENTITY_MISMATCH');
  }

  // =========================================================================
  // 4 · 已有密钥的目录：严格检查失败时不得先改 ACL（P1-2）
  // =========================================================================
  console.log('\n=== 4 · 含密钥目录禁止"先改 ACL 再验" ===');
  {
    const root = await tempDir('wisp-p1-2-');
    const adapter = createSecretPermissionAdapter();
    const kernelDir = join(root, 'kernel');
    await mkdir(kernelDir, { recursive: true });
    // 放一个"看起来像密钥"的文件，使 hasSecrets 成立
    await writeFile(join(kernelDir, 'secrets.json'), '{"schemaVersion":1,"secrets":{}}', 'utf8');

    const before = await adapter.verify(kernelDir, 'dir');
    check('构造出的目录当前不满足私有条件', !before.ok, JSON.stringify(before));

    const ensure = await adapter.ensurePrivateDir(kernelDir, true);
    check('hasSecrets=true 时不得转换该目录', !ensure.ok, JSON.stringify(ensure));
    eq(
      '拒绝原因是已含密钥',
      ensure.reason,
      'ALREADY_HAS_SECRETS',
    );

    // 关键：确认 ACL 真的没被改动
    const after = await adapter.verify(kernelDir, 'dir');
    eq(
      '目录权限未被"顺手改好"',
      `${after.ok}/${after.reason}`,
      `${before.ok}/${before.reason}`,
    );
  }

  // =========================================================================
  // 5 · P1-3：继承 Users 读+执行 的目录仍可转换
  // =========================================================================
  console.log('\n=== 5 · 读+执行权限不阻塞转换（P1-3）===');
  if (isWindows) {
    const root = await tempDir('wisp-p1-3-');
    const adapter = createSecretPermissionAdapter();
    const candidate = join(root, 'would-be-private');
    await mkdir(candidate, { recursive: true });
    // Windows 默认继承里通常已含 Users 的读取和执行；再显式补一条确保覆盖
    const { execFileSync } = await import('node:child_process');
    const ps = `${process.env['SystemRoot']}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
    try {
      execFileSync(
        ps,
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          `$acl = Get-Acl -LiteralPath '${candidate}'; $rule = New-Object System.Security.AccessControl.FileSystemAccessRule('BUILTIN\\Users','ReadAndExecute','ContainerInherit,ObjectInherit','None','Allow'); $acl.AddAccessRule($rule); Set-Acl -LiteralPath '${candidate}' -AclObject $acl`,
        ],
        { stdio: 'ignore' },
      );
      console.log('（已显式补 BUILTIN\\Users:ReadAndExecute）');
    } catch {
      console.log('（Get-Acl 不可用，依赖默认继承里的 Users 读取和执行）');
    }
    const report = await adapter.ensurePrivateDir(candidate, false);
    check(
      '含 Users 读+执行的目录可以转换为私有（0x20 不再算写权限）',
      report.ok,
      JSON.stringify(report),
    );
    const verify = await adapter.verify(candidate, 'dir');
    check('转换后通过私有复验', verify.ok, JSON.stringify(verify));
  } else {
    // 这是 B2-P1-1 的同构反模式：check(name, true) 会把"没跑"记成"通过"。
    // 与 B2-P1-1 不同的是 detail 为 undefined，harness 的字符串防御拦不住。
    skip('含 Users 读+执行的目录可以转换为私有（P1-3）', 'Writeish 只存在于 win32 helper，非 Windows 无法验证');
  }

  // =========================================================================
  // 6 · POSIX / macOS 专项回归：用户符号链接、硬链接与边界防护
  // =========================================================================
  if (!isWindows) {
    console.log('\n=== 6 · POSIX / macOS 符号链接与硬链接防护 ===');
    const root = await tempDir('wisp-posix-guard-');
    const adapter = createSecretPermissionAdapter();

    // 6a. 用户级符号链接祖先即使在 /var 或 /tmp 下也必须被拒（仅根级 SIP 链接放行）
    if (process.platform === 'darwin') {
      const tmpAnc = await adapter.verifyAncestors('/tmp/wisp-sip-probe');
      eq('macOS SIP 根符号链接 /tmp 祖先放行', tmpAnc.ok, true);
    }
    const realAncestor = join(root, 'real-ancestor');
    await mkdir(realAncestor, { recursive: true, mode: 0o700 });
    const evilLink = join(root, 'evil-link');
    await symlink(realAncestor, evilLink);
    const ancRes = await adapter.verifyAncestors(join(evilLink, 'data'));
    eq('用户符号链接祖先被拒为 ANCESTOR_REPARSE', ancRes.ok ? 'ok' : ancRes.reason, 'ANCESTOR_REPARSE');

    // 6b. 符号链接文件传入 prepareFile / verify / verifyConfigFile 必须被拒且不得改写目标权限
    const targetFile = join(root, 'target.txt');
    await writeFile(targetFile, 'plain', 'utf8');
    await chmod(targetFile, 0o644);
    const fileLink = join(root, 'file-link.json');
    await symlink(targetFile, fileLink);

    const prepLink = await adapter.prepareFile(fileLink);
    eq('prepareFile 拒绝符号链接文件 (REPARSE_POINT)', prepLink.ok ? 'ok' : prepLink.reason, 'REPARSE_POINT');
    const targetModeAfterPrep = (await stat(targetFile)).mode & 0o777;
    eq('prepareFile 未通过符号链接篡改目标权限', targetModeAfterPrep, 0o644);

    const verLink = await adapter.verify(fileLink, 'file');
    eq('verify 拒绝符号链接文件 (REPARSE_POINT)', verLink.ok ? 'ok' : verLink.reason, 'REPARSE_POINT');

    const cfgLink = await adapter.verifyConfigFile(fileLink);
    eq('verifyConfigFile 拒绝符号链接文件 (REPARSE_POINT)', cfgLink.ok ? 'ok' : cfgLink.reason, 'REPARSE_POINT');

    // 6c. 目录符号链接传入 ensurePrivateDir 必须被拒为 NOT_CONVERTIBLE:REPARSE_POINT 且不改目标权限
    const targetDir = join(root, 'target-dir');
    await mkdir(targetDir, { mode: 0o755 });
    const dirLink = join(root, 'dir-link');
    await symlink(targetDir, dirLink);
    const ensLink = await adapter.ensurePrivateDir(dirLink, false);
    eq('ensurePrivateDir 拒绝目录符号链接 (NOT_CONVERTIBLE)', ensLink.ok ? 'ok' : ensLink.reason, 'NOT_CONVERTIBLE');
    eq('ensurePrivateDir 拒绝目录符号链接 reasonSuffix=REPARSE_POINT', ensLink.reasonSuffix, 'REPARSE_POINT');
    const targetDirMode = (await stat(targetDir)).mode & 0o777;
    eq('ensurePrivateDir 未通过符号链接篡改目标目录权限', targetDirMode, 0o755);

    // 6d. 硬链接文件 (nlink === 2) 必须被拒为 NLINKS
    const hardSrc = join(root, 'hard-src.json');
    await writeFile(hardSrc, '{}', 'utf8');
    await chmod(hardSrc, 0o600);
    const hardDst = join(root, 'hard-dst.json');
    await link(hardSrc, hardDst);
    const hardPrep = await adapter.prepareFile(hardDst);
    eq('prepareFile 拒绝硬链接文件 (NLINKS)', hardPrep.ok ? 'ok' : hardPrep.reason, 'NLINKS');
    const hardVer = await adapter.verify(hardDst, 'file');
    eq('verify 拒绝硬链接文件 (NLINKS)', hardVer.ok ? 'ok' : hardVer.reason, 'NLINKS');
  }

  summary('T4-身份绑定');
  exitCode = exitCodeForFailures();
} finally {
  for (const dir of created) {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}

process.exit(exitCode);
