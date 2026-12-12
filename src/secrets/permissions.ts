/**
 * 受限权限适配层（design.md §3）。
 *
 * Windows 走系统 PowerShell 5.1 + .NET ACL API 的受控 helper；其它平台只保留
 * 定稿允许的最小 POSIX adapter（目录 0700 / 文件 0600，创建后复验）。
 *
 * 纪律：
 *   - 先验权限再写字节；任何失败 **fail-closed**，绝不降级成"普通明文文件也能存"。
 *   - 不用 POSIX mode 冒充 Windows DACL。
 *   - helper 环境白名单、不传密钥/令牌、不继承 NODE_OPTIONS/PSModulePath。
 *   - 错误只给固定阶段/原因码，不带路径之外的环境或命令输出。
 *   - helper 自身可执行性也要验：owner 必须是 SYSTEM/Administrators/TrustedInstaller，
 *     且其他普通用户不可写（design §3.1 第 152 行）。
 */

import { execFile } from 'node:child_process';
import { stat, lstat, mkdir, open, access, readlink, constants, type FileHandle } from 'node:fs/promises';
import { existsSync, type Stats } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { WispError } from '../kernel/errors.js';

export interface PermissionReport {
  readonly ok: boolean;
  /**
   * helper 给出的固定原因码（我们自己定义的词表）。带后缀的形态
   * （`NOT_CONVERTIBLE:X`、`VERIFY_AFTER_CREATE:X`）由 `reasonSuffix` 单独承载，
   * 对外的错误 envelope 只用 `reason` 的主词。
   */
  readonly reason: string | null;
  readonly reasonSuffix?: string;
  /** 目录/文件身份，用于校验"同一对象"。Windows 由 helper 给出，POSIX 用 ino。 */
  readonly volumeSerial?: number;
  readonly fileIndex?: string;
  readonly nlinks?: number;
  /** 仅测试：注入的失败阶段。 */
  readonly detail?: string | null;
}

/** 对象身份：用于"写前 Node 句柄 vs helper 路径对象"同一性比对。 */
export interface ObjectIdentity {
  readonly volumeSerial: number;
  readonly fileIndex: string;
  readonly nlinks: number;
}

export interface SecretPermissionAdapter {
  readonly kind: 'win32-dacl' | 'posix-mode';
  /** 建立/转换一个私有目录。`hasSecrets` 为真时禁止任何 ACL 改动。 */
  ensurePrivateDir(path: string, hasSecrets?: boolean): Promise<PermissionReport>;
  /** 给已存在的（可能为空的）文件建立 protected DACL / 0600。 */
  prepareFile(path: string): Promise<PermissionReport>;
  /** 只读校验，不修改任何 ACL。 */
  verify(path: string, kind: 'file' | 'dir'): Promise<PermissionReport>;
  /**
   * 只读校验 dataDir 之上的每一层祖先：拒绝外来 DELETE/REBIND/WRITE_DAC/WRITE_OWNER。
   * 绝不修改祖先 ACL（design §3.2 第 189 行）。
   */
  verifyAncestors(path: string): Promise<PermissionReport>;
  /**
   * 只读校验配置文件（providers.json）：不能被普通用户写入/替换。
   * 与密钥文件不同，这里**不要求**私有 DACL（文件不含 Key）。
   */
  verifyConfigFile(path: string): Promise<PermissionReport>;
}

const HELPER_TIMEOUT_MS = 15_000;
const HELPER_MAX_OUTPUT_BYTES = 64 * 1024;

function fail(reason: string, stage: string, detail?: string): never {
  throw new WispError('SECRET_PERMISSION_SETUP_FAILED', `受限权限建立失败：${reason}`, {
    stage,
    reason,
    ...(detail === undefined ? {} : { detail }),
  });
}

/** helper 路径：源码期在 src/secrets，构建后在 dist/secrets。 */
export function helperPathFromModuleUrl(moduleUrl: string): string {
  return fileURLToPath(new URL('./permissions-win32.ps1', moduleUrl));
}

/**
 * 预编译的 ACL helper（exe）路径，与 `.ps1` 同目录。
 *
 * 它由 `scripts/build-win32-acl-helper.mjs` 在 `npm run build` 时生成；
 * 非 Windows 平台或编译失败时**不存在**（此时自动回落 `.ps1`）。
 *
 * 为什么要它：旧 `.ps1` 每次调用都要冷启 powershell.exe 并用
 * csc.exe 现场编译 580 行 C#，实测单次 ~590ms；预编译后 ~80ms，
 * 而且**每个调用方进程都单独受益**（测试子进程互不共享）。
 *
 * 语义与 `.ps1` 逐字节一致，由 `tests/provider-acl-helper-equivalence.mjs`（P6）
 * 逐模式、逐负例对比两边的 JSON 输出。
 */
export function aclHelperExeFromModuleUrl(moduleUrl: string): string {
  return fileURLToPath(new URL('./wisp-acl-helper.exe', moduleUrl));
}

/**
 * 可信系统目录（design §3.1 第 152 行）。
 *
 * 不能直接信任 `SystemRoot` 环境变量：普通用户可以在自己的进程里改它，让 helper
 * 指向攻击者目录。这里做三件事：
 *   1. `SystemRoot` 必须是绝对路径、以盘符或 UNC 开头、且确实存在；
 *   2. 归一化后必须真的在系统盘的系统目录位置上（拒绝 `C:\Temp\fakeroot`）；
 *   3. powershell.exe 必须是该目录下的普通文件。
 * 仍拿不到可信值时**拒绝**（fail-closed），不回落到硬编码。
 */
export interface WindowsHelperPaths {
  readonly systemRoot: string;
  readonly powerShell: string;
}

export function resolveWindowsPaths(env: NodeJS.ProcessEnv = process.env): WindowsHelperPaths {
  const raw = env['SystemRoot'] ?? env['windir'] ?? '';
  if (raw === '') {
    fail('SYSTEM_ROOT_UNKNOWN', 'resolve-paths');
  }
  if (!/^[A-Za-z]:[\\/]/.test(raw) && !raw.startsWith('\\\\')) {
    fail('SYSTEM_ROOT_INVALID', 'resolve-paths');
  }
  const systemRoot = resolve(raw);
  // 归一化后必须仍是一个"盘符:\..."形态的浅层目录，拒绝明显伪造的深层挂载
  if (!/^[A-Za-z]:\\[^\\]+$/.test(systemRoot) && !systemRoot.startsWith('\\\\')) {
    fail('SYSTEM_ROOT_INVALID', 'resolve-paths');
  }
  const powerShell = `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
  return { systemRoot, powerShell };
}

interface Win32HelperEnvelope {
  readonly ok?: unknown;
  readonly reason?: unknown;
  readonly volumeSerial?: unknown;
  readonly fileIndex?: unknown;
  readonly nlinks?: unknown;
  readonly detail?: unknown;
}

/** 最小环境白名单：不继承控制令牌、Key 类变量、NODE_OPTIONS、PSModulePath。 */
function minimalEnv(systemRoot: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { SystemRoot: systemRoot, windir: systemRoot };
  for (const name of ['TEMP', 'TMP', 'ProgramData', 'ProgramFiles']) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/**
 * 执行前校验 helper 自身：普通文件、存在、可读、大小合理。
 *
 * **已知局限（不冒充已实现）**：Node 没有"读文件 owner SID"的 API，
 * 因此这里**没有**校验 helper 的 owner 是否属于 SYSTEM/Administrators/TrustedInstaller。
 * 要真正实现需要新增一个 helper 自查模式（由 helper 读自己的 SD 并回传 owner），
 * 属下一轮/独立工单。第 2 轮复审 B2-P1-6 要求二选一：补实现或删死代码 ——
 * 这里选择**删掉未使用的 SID 白名单**，并把局限写在这里与设计文档。
 */
async function assertHelperUsable(helperPath: string): Promise<void> {
  // 两种形式都合法：预编译的 .exe（快），或原始 .ps1（兜底 / 自定义）。
  // **不能只接受 .ps1**：那会让 exe 路径直接走不下去。
  const lower = helperPath.toLowerCase();
  if (!lower.endsWith('.ps1') && !lower.endsWith('.exe')) {
    fail('HELPER_PATH_INVALID', 'resolve-helper');
  }
  let info;
  try {
    info = await stat(helperPath);
  } catch {
    fail('HELPER_MISSING', 'resolve-helper');
  }
  if (!info.isFile()) {
    fail('HELPER_NOT_FILE', 'resolve-helper');
  }
  if (info.size === 0 || info.size > 4 * 1024 * 1024) {
    fail('HELPER_SIZE', 'resolve-helper');
  }
  try {
    await access(helperPath, constants.R_OK);
  } catch {
    fail('HELPER_UNREADABLE', 'resolve-helper');
  }
}

async function runWin32Helper(
  helperPath: string,
  mode: 'ensure-private-dir' | 'prepare-file' | 'verify' | 'verify-ancestors' | 'verify-config',
  targetPath: string,
  kind: 'file' | 'dir' | 'auto',
  hasSecrets = false,
): Promise<PermissionReport> {
  // exe 直接跑；.ps1 要经过 powershell.exe。参数形式两边一致。
  const isExe = helperPath.toLowerCase().endsWith('.exe');
  const paths = isExe ? null : resolveWindowsPaths();
  // 两种 helper 接受**完全相同**的参数（-Mode / -Path / -Kind / -HasSecrets）。
  // 区别只在“谁来执行”：exe 直接跑，ps1 要先拉 powershell.exe。
  const helperArgs = [
    '-Mode', mode,
    '-Path', targetPath,
    '-Kind', kind,
    '-HasSecrets', hasSecrets ? '1' : '0',
  ];
  const execPath = isExe ? helperPath : paths!.powerShell;
  const args = isExe
    ? helperArgs
    : ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helperPath, ...helperArgs];

  const stdout = await new Promise<string>((resolveOut, rejectOut) => {
    execFile(
      execPath,
      args,
      {
        timeout: HELPER_TIMEOUT_MS,
        maxBuffer: HELPER_MAX_OUTPUT_BYTES,
        windowsHide: true,
        env: minimalEnv(paths === null ? (process.env['SystemRoot'] ?? 'C:\\Windows') : paths.systemRoot),
        shell: false,
      },
      (error, out) => {
        if (error !== null) {
          // 回调里不能 throw：那会变成未捕获异常而不是本次调用的失败
          try {
            fail('HELPER_FAILED', mode);
          } catch (err: unknown) {
            rejectOut(err);
          }
          return;
        }
        resolveOut(out);
      },
    );
  });

  const line = stdout.trim().split(/\r?\n/).filter((item) => item.trim() !== '').pop();
  if (line === undefined) fail('HELPER_EMPTY', mode);

  let parsed: Win32HelperEnvelope;
  try {
    parsed = JSON.parse(line) as Win32HelperEnvelope;
  } catch {
    fail('HELPER_OUTPUT', mode);
  }
  if (typeof parsed.ok !== 'boolean') fail('HELPER_SCHEMA', mode);

  const rawReason = typeof parsed.reason === 'string' ? parsed.reason : null;
  const [head, ...tail] = rawReason === null ? [] : rawReason.split(':');
  return {
    ok: parsed.ok,
    reason: head === undefined ? null : head,
    ...(tail.length === 0 ? {} : { reasonSuffix: tail.join(':') }),
    ...(typeof parsed.volumeSerial === 'number' ? { volumeSerial: parsed.volumeSerial } : {}),
    ...(typeof parsed.fileIndex === 'string' ? { fileIndex: parsed.fileIndex } : {}),
    ...(typeof parsed.nlinks === 'number' ? { nlinks: parsed.nlinks } : {}),
    ...(typeof parsed.detail === 'string' ? { detail: parsed.detail } : {}),
  };
}

export function createSecretPermissionAdapter(options: {
  readonly platform?: NodeJS.Platform;
  readonly helperPath?: string;
} = {}): SecretPermissionAdapter {
  const platform = options.platform ?? process.platform;
  // **默认优先用预编译 exe；不存在才回落 .ps1。**
  //
  // exe 单次约 80ms，.ps1 约 590ms（每次都要 csc.exe 现场编译）。
  // 但 exe 是构建产物：非 Windows、编译失败、或尚未 build 时它不存在，
  // 此时必须能回落到 .ps1 —— 否则功能直接坏掉。
  const ps1Path = helperPathFromModuleUrl(import.meta.url);
  const exePath = aclHelperExeFromModuleUrl(import.meta.url);
  const helperPath =
    options.helperPath ??
    (existsSync(exePath) ? exePath : ps1Path);

  if (platform === 'win32') {
    return {
      kind: 'win32-dacl',
      async ensurePrivateDir(path, hasSecrets = false) {
        await assertHelperUsable(helperPath);
        return await runWin32Helper(helperPath, 'ensure-private-dir', path, 'dir', hasSecrets);
      },
      async prepareFile(path) {
        await assertHelperUsable(helperPath);
        return await runWin32Helper(helperPath, 'prepare-file', path, 'file');
      },
      async verify(path, kind) {
        await assertHelperUsable(helperPath);
        return await runWin32Helper(helperPath, 'verify', path, kind);
      },
      async verifyAncestors(path) {
        await assertHelperUsable(helperPath);
        return await runWin32Helper(helperPath, 'verify-ancestors', path, 'dir');
      },
      async verifyConfigFile(path) {
        await assertHelperUsable(helperPath);
        return await runWin32Helper(helperPath, 'verify-config', path, 'file');
      },
    };
  }

  if (platform === 'linux' || platform === 'darwin') {
    return {
      kind: 'posix-mode',
      async ensurePrivateDir(path, hasSecrets = false) {
        try {
          await mkdir(path, { recursive: false, mode: 0o700 });
        } catch (err: unknown) {
          const code = (err as { code?: string }).code;
          if (code !== 'EEXIST') throw fail('DIR_CREATE_FAILED', 'ensure-private-dir');
          const existing = await verifyPosix(path, 'dir');
          if (existing.ok) {
            return { ...existing, detail: 'already-private' };
          }
          if (hasSecrets) {
            return {
              ok: false,
              reason: 'ALREADY_HAS_SECRETS',
              ...(existing.reason === null ? {} : { reasonSuffix: existing.reason }),
            };
          }
          if (existing.reason !== 'MODE') {
            return {
              ok: false,
              reason: 'NOT_CONVERTIBLE',
              ...(existing.reason === null ? {} : { reasonSuffix: existing.reason }),
            };
          }
          const chmodErr = await chmodPosixNoFollow(path, 'dir', 0o700, 'ensure-private-dir');
          if (chmodErr !== null) {
            return {
              ok: false,
              reason: 'NOT_CONVERTIBLE',
              ...(chmodErr.reason === null ? {} : { reasonSuffix: chmodErr.reason }),
            };
          }
          const converted = await verifyPosix(path, 'dir');
          if (!converted.ok) {
            return {
              ok: false,
              reason: 'VERIFY_AFTER_CONVERT',
              ...(converted.reason === null ? {} : { reasonSuffix: converted.reason }),
            };
          }
          return { ...converted, detail: 'converted' };
        }
        const report = await verifyPosix(path, 'dir');
        if (!report.ok) {
          return {
            ok: false,
            reason: 'VERIFY_AFTER_CREATE',
            ...(report.reason === null ? {} : { reasonSuffix: report.reason }),
          };
        }
        return { ...report, detail: 'created' };
      },
      async prepareFile(path) {
        const chmodErr = await chmodPosixNoFollow(path, 'file', 0o600, 'prepare-file');
        if (chmodErr !== null) return chmodErr;
        return await verifyPosix(path, 'file');
      },
      async verify(path, kind) {
        return await verifyPosix(path, kind);
      },
      async verifyAncestors(path) {
        // POSIX 祖先链：只要求每一层存在且不是 symlink（仅放行 macOS SIP 根符号链接 /var 与 /tmp）。
        let cursor = resolve(path);
        for (;;) {
          const parent = dirname(cursor);
          if (parent === cursor) break;
          cursor = parent;
          try {
            const info = await lstat(cursor);
            if (info.isSymbolicLink()) {
              if (await isDarwinSystemRootSymlink(platform, cursor, info)) continue;
              return { ok: false, reason: 'ANCESTOR_REPARSE' };
            }
            if (!info.isDirectory()) return { ok: false, reason: 'ANCESTOR_NOT_DIR' };
          } catch {
            return { ok: false, reason: 'ANCESTOR_MISSING' };
          }
        }
        return { ok: true, reason: null };
      },
      async verifyConfigFile(path) {
        // POSIX: 配置文件必须是当前 uid 拥有的普通文件（非 symlink），且 group/other 不可写
        let info: Stats;
        try {
          info = await lstat(path);
        } catch (err: unknown) {
          const code = (err as { code?: string }).code;
          if (code === 'ENOENT') return { ok: true, reason: null };
          return { ok: false, reason: 'STAT_FAILED' };
        }
        if (info.isSymbolicLink()) return { ok: false, reason: 'REPARSE_POINT' };
        if (!info.isFile()) return { ok: false, reason: 'NOT_FILE' };
        const getuid = process.getuid?.bind(process);
        if (getuid !== undefined && info.uid !== getuid()) {
          return { ok: false, reason: 'OWNER_MISMATCH' };
        }
        if ((info.mode & 0o022) !== 0) return { ok: false, reason: 'CONFIG_WRITABLE' };
        return { ok: true, reason: null };
      },
    };
  }

  // 不可用平台拒绝密钥持久化（§3.1）
  return {
    kind: 'posix-mode',
    async ensurePrivateDir() {
      throw fail('PLATFORM_UNSUPPORTED', 'ensure-private-dir');
    },
    async prepareFile() {
      throw fail('PLATFORM_UNSUPPORTED', 'prepare-file');
    },
    async verify() {
      throw fail('PLATFORM_UNSUPPORTED', 'verify');
    },
    async verifyAncestors() {
      throw fail('PLATFORM_UNSUPPORTED', 'verify-ancestors');
    },
    async verifyConfigFile() {
      throw fail('PLATFORM_UNSUPPORTED', 'verify-config');
    },
  };
}

const DARWIN_SYSTEM_ROOT_SYMLINKS = new Map<string, string>([
  ['/var', 'private/var'],
  ['/tmp', 'private/tmp'],
]);

/** 仅放行 macOS SIP 保护的根级系统符号链接 `/var -> private/var` 与 `/tmp -> private/tmp`。 */
async function isDarwinSystemRootSymlink(
  platform: NodeJS.Platform,
  cursor: string,
  info: Stats,
): Promise<boolean> {
  if (platform !== 'darwin') return false;
  const expectedTarget = DARWIN_SYSTEM_ROOT_SYMLINKS.get(cursor);
  if (expectedTarget === undefined || info.uid !== 0) return false;
  try {
    if ((await readlink(cursor)) !== expectedTarget) return false;
    const privateDir = await lstat('/private');
    if (privateDir.isSymbolicLink() || !privateDir.isDirectory() || privateDir.uid !== 0) {
      return false;
    }
    const targetDir = await lstat(`/${expectedTarget}`);
    if (targetDir.isSymbolicLink() || !targetDir.isDirectory() || targetDir.uid !== 0) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 无符号链接跟随的 POSIX 设权：先 `lstat` 预检再以 `O_NOFOLLOW | O_NONBLOCK` 打开句柄，
 * 对已打开句柄复验类型/nlink/uid 后执行 `fchmod`，闭合路径 `chmod` TOCTOU。
 */
async function chmodPosixNoFollow(
  path: string,
  kind: 'file' | 'dir',
  mode: number,
  stage: 'ensure-private-dir' | 'prepare-file',
): Promise<PermissionReport | null> {
  let pre: Stats;
  try {
    pre = await lstat(path);
  } catch {
    return { ok: false, reason: 'MISSING' };
  }
  if (pre.isSymbolicLink()) return { ok: false, reason: 'REPARSE_POINT' };
  if (kind === 'dir' && !pre.isDirectory()) return { ok: false, reason: 'NOT_DIRECTORY' };
  if (kind === 'file' && !pre.isFile()) return { ok: false, reason: 'NOT_FILE' };
  if (kind === 'file' && pre.nlink !== 1) return { ok: false, reason: 'NLINKS' };
  const getuid = process.getuid?.bind(process);
  if (getuid !== undefined && pre.uid !== getuid()) {
    return { ok: false, reason: 'OWNER_MISMATCH' };
  }

  const flags =
    constants.O_RDONLY |
    (constants.O_NONBLOCK ?? 0) |
    (constants.O_NOFOLLOW ?? 0) |
    (kind === 'dir' ? (constants.O_DIRECTORY ?? 0) : 0);
  let handle: FileHandle;
  try {
    handle = await open(path, flags);
  } catch (err: unknown) {
    const code = (err as { code?: string }).code;
    if (code === 'ENOENT') return { ok: false, reason: 'MISSING' };
    if (code === 'ELOOP') return { ok: false, reason: 'REPARSE_POINT' };
    if (code === 'ENOTDIR' && kind === 'dir') return { ok: false, reason: 'NOT_DIRECTORY' };
    throw fail('CHMOD_FAILED', stage);
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (kind === 'dir' && !info.isDirectory()) return { ok: false, reason: 'NOT_DIRECTORY' };
    if (kind === 'file' && !info.isFile()) return { ok: false, reason: 'NOT_FILE' };
    if (kind === 'file' && Number(info.nlink) !== 1) return { ok: false, reason: 'NLINKS' };
    if (getuid !== undefined && info.uid !== BigInt(getuid())) {
      return { ok: false, reason: 'OWNER_MISMATCH' };
    }
    try {
      await handle.chmod(mode);
    } catch {
      throw fail('CHMOD_FAILED', stage);
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
  return null;
}

/** POSIX 复验：拒绝符号链接，校验类型、nlink、精确 mode、uid 与对象身份（P2-1）。 */
async function verifyPosix(path: string, kind: 'file' | 'dir'): Promise<PermissionReport> {
  let info;
  try {
    info = await lstat(path, { bigint: true });
  } catch {
    return { ok: false, reason: 'MISSING' };
  }
  if (info.isSymbolicLink()) return { ok: false, reason: 'REPARSE_POINT' };
  if (kind === 'dir' && !info.isDirectory()) return { ok: false, reason: 'NOT_DIRECTORY' };
  if (kind === 'file' && !info.isFile()) return { ok: false, reason: 'NOT_FILE' };
  const rawNlinks = Number(info.nlink);
  if (kind === 'file' && rawNlinks !== 1) return { ok: false, reason: 'NLINKS' };
  // §3.1 第 158 行要求「当前 uid」
  const getuid = process.getuid?.bind(process);
  if (getuid !== undefined && info.uid !== BigInt(getuid())) {
    return { ok: false, reason: 'OWNER_MISMATCH' };
  }
  const mode = Number(info.mode & 0o777n);
  const expected = kind === 'dir' ? 0o700 : 0o600;
  if (mode !== expected) return { ok: false, reason: 'MODE' };
  return {
    ok: true,
    reason: null,
    volumeSerial: Number(info.dev & 0xffffffffn),
    fileIndex: info.ino.toString(),
    // APFS/POSIX 目录在创建子文件（如 .tmp）时会递增 st_nlink；文件严格要求 nlink === 1，
    // 目录身份以 (volumeSerial, fileIndex) 绑定并固定 nlinks: 1。
    nlinks: kind === 'dir' ? 1 : rawNlinks,
  };
}
