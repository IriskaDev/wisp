/**
 * 把 Win32 ACL helper 预编译成独立 exe。
 *
 * ## 为什么需要这一步
 *
 * `permissions-win32.ps1` 用 `Add-Type -TypeDefinition` 内联了 580 行 C# 安全代码。
 * 每次调用 ACL helper 都会：
 *   1. 冷启 `powershell.exe`（约 490ms）
 *   2. 触发 `csc.exe` 现场把那段 C# 编译成临时 DLL
 *
 * 实测单次约 590ms。而预编译成 exe 后只需 157ms，且**所有调用方都受益**
 * （95 个测试子进程各自独立，常驻 worker 帮不到跨进程场景）。
 *
 * ## 设计要点
 *
 * - **零外部依赖**：用系统自带的 `%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\csc.exe`，
 *   与 PowerShell 5.1 内置的 .NET Framework 4.x 同源。不需要装 SDK。
 * - **C# 核心逐字节复用**：`win32-acl-core.cs.inc` 是从 `.ps1` 里原样抽出来的，
 *   构建时不重写、不格式化。只有 `win32-acl-main.cs` 是新的分发逻辑。
 * - **增量**：按两个 .cs 的 sha256 做缓存，源码没变就跳过编译（0ms）。
 * - **非 Windows 静默跳过**：Linux/macOS 上 `npm run build` 不能因为缺 csc.exe 而失败。
 *
 * ## 失败处理
 *
 * 编译失败 **不让整个 build 挂掉**，而是打印警告并 exit 0。
 * 理由：`permissions.ts` 在 exe 缺失时会自动回落到 `.ps1` 路径，
 * 功能不受影响，只是慢一点。让 build 挂掉反而会阻断无关的开发工作。
 */

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

const MAIN_CS = join(REPO_ROOT, 'src', 'secrets', 'win32-acl-main.cs');
const CORE_INC = join(REPO_ROOT, 'src', 'secrets', 'win32-acl-core.cs.inc');
const OUT_DIR = join(REPO_ROOT, 'dist', 'secrets');
const OUT_EXE = join(OUT_DIR, 'wisp-acl-helper.exe');
const STAMP = join(OUT_DIR, 'wisp-acl-helper.sha256');

function log(msg) {
  console.log('[acl-helper] ' + msg);
}

function warn(msg) {
  console.warn('[acl-helper] ' + msg);
}

/**
 * 定位系统 csc.exe。
 *
 * 优先 Framework64，回落 Framework32（32 位系统）。
 * 不用 PATH 上的 csc：那可能是别的 SDK 版本，行为不可控。
 */
function resolveCsc() {
  const root = process.env['SystemRoot'] ?? 'C:\\Windows';
  const candidates = [
    join(root, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    join(root, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function main() {
  // 非 Windows：这是 Windows 专用产物，静默跳过
  if (process.platform !== 'win32') {
    log('非 Windows 平台，跳过');
    return;
  }

  for (const f of [MAIN_CS, CORE_INC]) {
    if (!existsSync(f)) {
      warn('缺少源文件 ' + f + '，跳过');
      return;
    }
  }

  const mainSrc = readFileSync(MAIN_CS, 'utf8');
  const coreSrc = readFileSync(CORE_INC, 'utf8');

  // 缓存键 = 两份源码 + csc 版本标识
  const key = sha256(mainSrc + '\u0000' + coreSrc + '\u0000' + 'net40-v1');

  if (existsSync(OUT_EXE) && existsSync(STAMP)) {
    const prev = readFileSync(STAMP, 'utf8').trim();
    if (prev === key) {
      log('源码未变，复用已有 exe');
      return;
    }
  }

  const csc = resolveCsc();
  if (csc === null) {
    warn('找不到系统 csc.exe（.NET Framework 4.x），跳过预编译');
    warn('运行时将回落到 permissions-win32.ps1（可用，但每次调用约 590ms）');
    return;
  }

  mkdirSync(OUT_DIR, { recursive: true });

  // 把两份源码合到一个临时文件再编译：
  // csc 的 /out 只能有一个入口源，但可以接受多个源文件，这里用临时合并更可控。
  // 拼接顺序很关键：
  //   core 自带 `using` 与 `namespace WispSec { ... }`，
  //   main 必须落在**那个 namespace 内部**（它自己不开 namespace）。
  // 若把 main 放在前面或后面，都会出现
  // 「using 出现在类型声明之后」的 CS1529 编译错误。
  //
  // 所以：在 core 的最后一个闭合括号之前插入 main。
  const closing = coreSrc.lastIndexOf('}');
  if (closing < 0) {
    warn('core 结构异常（找不到 namespace 闭合），跳过');
    return;
  }
  const mergedSrc =
    coreSrc.slice(0, closing) +
    '\n    // ==== standalone EXE entry (win32-acl-main.cs) ====\n' +
    mainSrc +
    '\n' +
    coreSrc.slice(closing);

  const merged = join(OUT_DIR, '.wisp-acl-helper.merged.cs');
  writeFileSync(merged, mergedSrc, 'utf8');

  try {
    execFileSync(
      csc,
      [
        '/nologo',
        '/target:exe',
        '/platform:anycpu',
        '/optimize+',
        '/checked-',
        // 不开 /warnaserror：.NET Framework 4.x 的老代码会有无害告警
        '/out:' + OUT_EXE,
        merged,
      ],
      { stdio: 'pipe', windowsHide: true, timeout: 120_000 },
    );
  } catch (err) {
    const detail = String(err.stderr ?? err.message ?? err).slice(0, 2000);
    warn('编译失败，将回落到 .ps1 路径');
    warn(detail);
    return; // 不让 build 挂掉
  } finally {
    try {
      execFileSync(process.platform === 'win32' ? 'cmd' : 'rm', ['/c', 'del', '/q', merged], {
        stdio: 'ignore', windowsHide: true,
      });
    } catch {
      /* 清不掉临时文件不影响结果 */
    }
  }

  const size = statSync(OUT_EXE).size;
  writeFileSync(STAMP, key + '\n', 'utf8');
  log('已生成 ' + OUT_EXE + '（' + Math.round(size / 1024) + ' KB）');
}

main();
