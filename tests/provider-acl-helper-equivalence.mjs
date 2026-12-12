/**
 * P6 / C47：Win32 ACL helper 等价性对照。
 *
 * ## 这个套件在防什么
 *
 * `src/secrets/permissions-win32.ps1` 里内联了 800+ 行 C# P/Invoke 代码，
 * 每次调用都要拉起 PowerShell 并用 `csc.exe` **现场编译一遍**，单次约 590ms。
 *
 * 优化方向是把它预编译成 `wisp-acl-helper.exe`（实测 157ms）。
 * 但这里有一个非常危险的点：
 *
 *   **那 800 行里全是安全判定**（保护 DACL、Reparse Point 拒绝、
 *   含密钥目录禁止改 ACL、`providers.json` 不可被普通用户写入、
 *   NTFS `FILE_PERSISTENT_ACLS` 校验、对象身份 `volumeSerial/fileIndex/nlinks`）。
 *
 * 一旦移植时漏掉一个分支或改错一个错误码，**安全策略就静默退化了** ——
 * 而普通功能测试根本发现不了。
 *
 * 所以本套件不做「跑一遍看看能不能用」，而是**逐个模式、逐条负例
 * 对比新旧两个 helper 的输出 JSON 是否完全一致**。
 *
 * ## 三态
 *
 * 非 Windows 平台直接 SKIP（exit 2）。这是有意为之：
 * 本套件测的是 Windows ACL 语义，Linux 上跑了也没意义。
 *
 * ## 基线来源
 *
 * 基线是**未被改动的** `permissions-win32.ps1`。移植完成后它仍保留在仓库里
 * （任务书「不改动的边界」要求保留作为参考与兜底），所以随时可作对照。
 *
 * ## 为什么对照是并发的
 *
 * 每个对照用例都在 `root` 下的**独立子目录**里作业（`new-ps1` / `new-exe` /
 * `has-secrets` …），彼此没有任何共享状态。原先串行跑 10 组，每组都要等
 * ps1 侧现编译 C#（约 590ms），串行叠加就是 8s 上下。
 *
 * 现在改为**有界并发（并发度 4）**：既把墙钟时间压下来，又不至于让
 * PowerShell + csc 同时起十几个进程把自己拖垮。**并发度固定写死**，
 * 不按 CPU 核数自适应——测试的墙钟时间需要可预测，不能随机器而变。
 *
 * 第 12 项（性能对照）**必须串行、且在并发组全部结束之后**再跑：
 * 它比的是单次调用耗时，与其它 helper 抢 CPU 会让计时失真，
 * 那等于测出一个假的「exe 更快」或假的「exe 更慢」。
 */

import assert from 'node:assert';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile, stat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

let checks = 0;
let failures = 0;

async function check(name, fn) {
  checks += 1;
  try {
    await fn();
    console.log('  PASS ' + name);
  } catch (err) {
    failures += 1;
    console.log('  FAIL ' + name + ': ' + err.message);
  }
}

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

// 非 Windows 直接 SKIP（三态约定：exit 2）
if (process.platform !== 'win32') {
  console.log('SKIP  P6 Win32 ACL 等价性对照：仅 Windows 有意义（当前 ' + process.platform + '）');
  process.exit(2);
}

const PS1 = join(REPO_ROOT, 'src', 'secrets', 'permissions-win32.ps1');
const EXE = join(REPO_ROOT, 'dist', 'secrets', 'wisp-acl-helper.exe');
const POWERSHELL = `${process.env['SystemRoot']}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;

/** 并发组的并发度。写死以保证墙钟时间可预测。 */
const CONCURRENCY = 4;

/** 调 ps1（基线）。 */
function runPs1(mode, target, kind = 'auto', hasSecrets = '0') {
  return new Promise((resolve) => {
    execFile(
      POWERSHELL,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', PS1,
        '-Mode', mode, '-Path', target, '-Kind', kind, '-HasSecrets', hasSecrets],
      { timeout: 30_000, windowsHide: true },
      (error, stdout) => {
        if (error !== null && String(stdout ?? '').trim() === '') {
          resolve({ ok: false, reason: 'HELPER_FAILED', __raw: String(error.message).slice(0, 120) });
          return;
        }
        resolve(parse(stdout));
      },
    );
  });
}

/** 调 exe（新实现）。 */
function runExe(mode, target, kind = 'auto', hasSecrets = '0') {
  return new Promise((resolve) => {
    execFile(
      EXE,
      ['-Mode', mode, '-Path', target, '-Kind', kind, '-HasSecrets', hasSecrets],
      { timeout: 30_000, windowsHide: true },
      (error, stdout) => {
        if (error !== null && String(stdout ?? '').trim() === '') {
          resolve({ ok: false, reason: 'HELPER_FAILED', __raw: String(error.message).slice(0, 120) });
          return;
        }
        resolve(parse(stdout));
      },
    );
  });
}

function parse(stdout) {
  const line = String(stdout ?? '').trim().split(/\r?\n/).filter((x) => x.trim() !== '').pop();
  if (line === undefined) return { ok: false, reason: 'EMPTY' };
  try {
    return JSON.parse(line);
  } catch {
    return { ok: false, reason: 'BAD_JSON', __raw: line.slice(0, 120) };
  }
}

/**
 * 对比两个报告。
 *
 * **只比语义字段，不比时间戳/路径这类噪声。**
 * `reason` 必须完全一致（含 `PREFIX:DETAIL` 形式），因为调用方按前缀分支。
 */
function compare(label, baseline, candidate) {
  const fields = [
    'ok', 'reason', 'isDir', 'reparse', 'ownerSid', 'daclPresent', 'daclProtected',
    'aceCount', 'nlinks', 'volumeSerial', 'persistentAcls', 'aceSummary',
  ];
  const diffs = [];
  for (const f of fields) {
    const a = baseline[f];
    const b = candidate[f];
    // 身份类字段在「失败」时不保证填充，只在两边都有值时才严格比
    if (a === undefined && b === undefined) continue;
    if (a !== b) diffs.push(`${f}: ps1=${JSON.stringify(a)} exe=${JSON.stringify(b)}`);
  }
  assert.strictEqual(
    diffs.length, 0,
    `${label} 输出不一致：\n    ` + diffs.join('\n    '),
  );
}

/**
 * 有界并发执行若干用例。
 *
 * 每个用例自己 `await check(...)`，所以失败信息天然按用例名归位 ——
 * 并发打乱的是**执行顺序**，不是**归因**。
 */
async function runPool(cases) {
  const queue = [...cases];
  const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    for (;;) {
      const item = queue.shift();
      if (item === undefined) return;
      await check(item.name, item.run);
    }
  });
  await Promise.all(workers);
}

const root = await mkdtemp(join(tmpdir(), 'wisp-acl-equiv-'));

try {
  // ============ 前置 0：.inc 与 .ps1 不允许漂移 ============
  await check('win32-acl-core.cs.inc 与 .ps1 里的 C# 块逐字节一致', async () => {
    // **这是整个方案成立的基石。**
    //
    // 安全判定只存在于一份源码里。若 .inc 与 .ps1 分开演进，
    // 就会出现「两个 helper 行为不同」——而下游可能恰好用的是松的那个。
    //
    // 这条断言把「不允许漂移」变成可执行的硬约束：双方任一改动都会让它变红。
    const ps1Src = readFileSync(PS1, 'utf8');
    const incSrc = readFileSync(
      join(REPO_ROOT, 'src', 'secrets', 'win32-acl-core.cs.inc'),
      'utf8',
    );

    const start = ps1Src.indexOf("Add-Type -TypeDefinition @'");
    assert.ok(start >= 0, '.ps1 里找不到 Add-Type 块');
    const bodyStart = ps1Src.indexOf('\n', start) + 1;
    const end = ps1Src.indexOf("\n'@", bodyStart);
    assert.ok(end > bodyStart, '.ps1 的 Add-Type 块没有正常闭合');

    const fromPs1 = ps1Src.slice(bodyStart, end).replace(/^\n+/, '').replace(/\s+$/, '');
    const fromInc = incSrc.replace(/^\n+/, '').replace(/\s+$/, '');

    assert.strictEqual(
      fromInc,
      fromPs1,
      'win32-acl-core.cs.inc 与 permissions-win32.ps1 的 C# 块不一致！' +
        '\n  两份必须逐字节相同。若你改了安全逻辑，' +
        '\n  请同时改 .ps1 与 .inc，否则两个 helper 行为会不一致。',
    );
  });

  // ============ 前置：exe 存在 ============
  await check('预编译 helper 已生成', async () => {
    const info = await stat(EXE).catch(() => null);
    assert.ok(info !== null, `找不到 ${EXE}，先跑 npm run build`);
    assert.ok(info.size > 0, 'exe 是空文件');
  });

  // ============ 1–10：ps1 vs exe 逐项对照（有界并发，各自独立子目录） ============
  //
  // 每个用例的路径都在自己的子目录下（`new-ps1` / `new-exe` / `has-secrets` …），
  // 并发时**不存在任何目录或文件共享**，因此结论与串行完全等价。
  /** @type {{name: string, run: () => Promise<void>}[]} */
  const equivalenceCases = [
    // ---- 1. ensure-private-dir：新建 ----
    {
      name: 'ensure-private-dir 新建目录 — 两侧结果一致',
      run: async () => {
        const a = join(root, 'new-ps1');
        const b = join(root, 'new-exe');
        const ra = await runPs1('ensure-private-dir', a, 'dir', '0');
        const rb = await runExe('ensure-private-dir', b, 'dir', '0');
        compare('ensure-private-dir(新建)', ra, rb);
        assert.strictEqual(ra.ok, true, '基线就应该成功，否则对照无意义');
      },
    },

    // ---- 2. ensure-private-dir：已私有（幂等） ----
    {
      name: 'ensure-private-dir 已是私有目录 — 两侧结果一致',
      run: async () => {
        const shared = join(root, 'already-private');
        await runPs1('ensure-private-dir', shared, 'dir', '0');
        const ra = await runPs1('ensure-private-dir', shared, 'dir', '0');
        const rb = await runExe('ensure-private-dir', shared, 'dir', '0');
        compare('ensure-private-dir(已私有)', ra, rb);
        assert.strictEqual(ra.ok, true);
      },
    },

    // ---- 3. ensure-private-dir：hasSecrets=1 且非私有 → 必须拒绝 ----
    {
      name: 'ensure-private-dir hasSecrets=1 且非私有 — 两侧都拒绝且原因一致',
      run: async () => {
        const shared = join(root, 'has-secrets');
        await mkdir(shared, { recursive: true });
        // 故意放宽 ACL，制造「非私有」状态
        await new Promise((r) => {
          execFile('icacls', [shared, '/grant', `${process.env['USERNAME']}:(OI)(CI)F`],
            { windowsHide: true }, () => r());
        });
        const ra = await runPs1('ensure-private-dir', shared, 'dir', '1');
        const rb = await runExe('ensure-private-dir', shared, 'dir', '1');
        compare('ensure-private-dir(hasSecrets=1)', ra, rb);
      },
    },

    // ---- 4. prepare-file ----
    {
      name: 'prepare-file 普通文件 — 两侧结果一致',
      run: async () => {
        const a = join(root, 'prep-ps1.txt');
        const b = join(root, 'prep-exe.txt');
        await writeFile(a, 'x', 'utf8');
        await writeFile(b, 'x', 'utf8');
        const ra = await runPs1('prepare-file', a, 'file', '0');
        const rb = await runExe('prepare-file', b, 'file', '0');
        compare('prepare-file', ra, rb);
      },
    },

    // ---- 5. 负例：文件不存在 ----
    {
      name: '负例 文件不存在 — 两侧都报 MISSING',
      run: async () => {
        const missing = join(root, 'no-such-file.txt');
        const ra = await runPs1('prepare-file', missing, 'file', '0');
        const rb = await runExe('prepare-file', missing, 'file', '0');
        compare('prepare-file(缺失)', ra, rb);
        assert.strictEqual(ra.ok, false, '缺失文件必须 fail-closed');
      },
    },

    // ---- 6. verify：普通文件 ----
    {
      name: 'verify 普通文件 — 两侧结果一致',
      run: async () => {
        const f = join(root, 'verify-me.txt');
        await writeFile(f, 'x', 'utf8');
        const ra = await runPs1('verify', f, 'auto', '0');
        const rb = await runExe('verify', f, 'auto', '0');
        compare('verify', ra, rb);
      },
    },

    // ---- 7. 负例：Reparse Point ----
    {
      name: '负例 Reparse Point — 两侧都报 REPARSE_POINT',
      run: async () => {
        const real = join(root, 'rp-real');
        const link = join(root, 'rp-link');
        await mkdir(real, { recursive: true });
        await new Promise((r) => {
          execFile('cmd', ['/c', 'mklink', '/J', link, real], { windowsHide: true }, () => r());
        });
        const exists = await stat(link).then(() => true).catch(() => false);
        if (!exists) {
          // 环境不支持建 junction（权限/策略），跳过而不是假绿
          throw new Error('本环境无法创建 junction，跳过该负例');
        }
        const ra = await runPs1('verify', link, 'dir', '0');
        const rb = await runExe('verify', link, 'dir', '0');
        compare('verify(Reparse Point)', ra, rb);
        assert.strictEqual(ra.reparse, true, '必须识别为 reparse');
        assert.strictEqual(ra.ok, false, 'Reparse Point 必须 fail-closed');
      },
    },

    // ---- 8. verify-config：文件不存在 = 视为合规 ----
    {
      name: 'verify-config 文件不存在 — 两侧都视为合规（absent）',
      run: async () => {
        const missing = join(root, 'no-providers.json');
        const ra = await runPs1('verify-config', missing, 'file', '0');
        const rb = await runExe('verify-config', missing, 'file', '0');
        compare('verify-config(absent)', ra, rb);
        assert.strictEqual(ra.ok, true, 'config 不存在应当是合法状态');
      },
    },

    // ---- 9. verify-ancestors：只读走查 ----
    {
      name: 'verify-ancestors 只读走查 — 两侧结果一致',
      run: async () => {
        const deep = join(root, 'anc', 'a', 'b', 'c');
        await mkdir(deep, { recursive: true });
        const ra = await runPs1('verify-ancestors', deep, 'dir', '0');
        const rb = await runExe('verify-ancestors', deep, 'dir', '0');
        compare('verify-ancestors', ra, rb);
      },
    },

    // ---- 10. 目录/文件类型错配 ----
    {
      name: '负例 类型错配（把目录当文件 prepare）— 两侧结果一致',
      run: async () => {
        const dirAsFile = join(root, 'iam-a-dir');
        await mkdir(dirAsFile, { recursive: true });
        const ra = await runPs1('prepare-file', dirAsFile, 'file', '0');
        const rb = await runExe('prepare-file', dirAsFile, 'file', '0');
        compare('prepare-file(类型错配)', ra, rb);
      },
    },
  ];

  const poolStartedAt = Date.now();
  await runPool(equivalenceCases);
  console.log(
    `        （1–10 并发对照完成，并发度 ${String(CONCURRENCY)}，${String(Date.now() - poolStartedAt)}ms）`,
  );

  // ============ 11. 身份字段必须被填充（串行，紧接并发组之后） ============
  await check('成功路径必须带回对象身份（volumeSerial/fileIndex/nlinks）', async () => {
    const d = join(root, 'identity-check');
    const r = await runExe('ensure-private-dir', d, 'dir', '0');
    assert.strictEqual(r.ok, true, '应成功');
    assert.ok(typeof r.volumeSerial === 'number' && r.volumeSerial > 0, 'volumeSerial 必须有效');
    assert.ok(typeof r.fileIndex === 'string' && r.fileIndex !== '0', 'fileIndex 必须有效');
    assert.ok(typeof r.nlinks === 'number' && r.nlinks > 0, 'nlinks 必须有效');
  });

  // ============ 12. 性能：exe 必须显著快于 ps1 ============
  //
  // **必须是单条、串行、且在并发组全部结束之后**：
  // 这一项比的是单次调用耗时，旁边还有 helper 在抢 CPU 会把计时打成噪声。
  await check('exe 单次调用显著快于 ps1（安全网之外的正收益证明）', async () => {
    const d1 = join(root, 'perf-ps1');
    const d2 = join(root, 'perf-exe');
    const t1 = Date.now();
    await runPs1('ensure-private-dir', d1, 'dir', '0');
    const ps1Ms = Date.now() - t1;
    const t2 = Date.now();
    await runExe('ensure-private-dir', d2, 'dir', '0');
    const exeMs = Date.now() - t2;
    console.log(`        实测：ps1=${ps1Ms}ms  exe=${exeMs}ms`);
    assert.ok(
      exeMs < ps1Ms,
      `exe(${exeMs}ms) 应快于 ps1(${ps1Ms}ms)，否则预编译没有意义`,
    );
  });
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {});
}

console.log('');
if (failures > 0) {
  console.error(failures + ' / ' + checks + ' 项失败');
  process.exit(1);
}
console.log(checks + ' 项通过');
