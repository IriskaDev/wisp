/**
 * MK14 — Real `npm pack` + `wisp plugin install` CLI + real `wisp-kernel` child-process E2E.
 *
 * Verifies end-to-end external plugin packaging, installation into a clean temporary
 * `<dataDir>` outside the repo, host peer dependency linking, runtime dependency
 * installation, live `wisp-kernel` child-process loading, RPC lifecycle (`plugins.*`,
 * `play.plugins`, `entity.create`, `user.send`), strict redaction (zero local paths),
 * restart persistence, and CLI `plugin disable` / `plugin enable` / `plugin list`.
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';

import {
  PERSONA_OK,
  check,
  cleanup,
  exitCodeForFailures,
  makeDataDir,
  skip,
  spawnKernel,
  summary,
} from './lib/harness.mjs';

const execFileAsync = promisify(execFile);

// Ensure real spawned `wisp-kernel` child processes have the Cordis plugin system enabled.
process.env['WISP_PLUGINS'] = '1';

const testDir = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = resolve(testDir, '..');
const mainCliPath = join(repoRoot, 'dist', 'main.js');
const pluginApiDir = join(repoRoot, 'packages', 'plugin-api');
const playApiDir = join(repoRoot, 'packages', 'play-api');
const reflectionPluginDir = join(repoRoot, 'examples', 'wisp-plugin-reflection');
const siblingMcPluginDir = resolve(repoRoot, '..', 'wisp-plugin-minecraft');

async function test(label, fn) {
  try {
    const detail = await fn();
    check(label, true, typeof detail === 'string' && detail !== '' ? detail : 'ok');
    return true;
  } catch (err) {
    check(label, false, err instanceof Error ? err.stack ?? err.message : String(err));
    return false;
  }
}

function findNpmCliPath() {
  const candidate = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  return existsSync(candidate) ? candidate : null;
}

const npmCliPath = findNpmCliPath();

async function runNpm(cwd, args, envExtra = {}) {
  const env = { ...process.env, ...envExtra };
  if (npmCliPath !== null) {
    return execFileAsync(process.execPath, [npmCliPath, ...args], {
      cwd,
      env,
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true,
    });
  }
  return execFileAsync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, {
    cwd,
    env,
    shell: process.platform === 'win32',
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
  });
}

async function runWispCli(args) {
  const { stdout, stderr } = await execFileAsync(process.execPath, [mainCliPath, ...args], {
    cwd: repoRoot,
    env: { ...process.env, NODE_ENV: 'development', WISP_PLUGINS: '1' },
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
  });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

/**
 * Run real `npm pack --pack-destination <packDir>` in `pkgDir` (read-only on `pkgDir`)
 * and return the absolute path to the generated `.tgz` file.
 *
 * ## 为什么带独立 `--cache`
 *
 * 打包是改成 `Promise.all` 并行的：四个 `npm` 进程同时跑。它们若共用默认
 * `~/.npm/_cacache`，就要在同一个 cacache 索引上抢锁 —— 实测下来并行反而
 * 比串行还慢，且偶发 `EEXIST`/锁等待。所以每次打包用**自己的** cache 目录
 * 与自己的 pack 目标目录，四者完全隔离；`finally` 里统一删掉。
 */
async function npmPackPackage(pkgDir, packDir, label) {
  const cacheDir = join(packDir, `.npmpack-cache-${label}`);
  await mkdir(cacheDir, { recursive: true });
  const { stdout } = await runNpm(pkgDir, [
    'pack',
    '--pack-destination',
    packDir,
    // 独立 cache：避免四个 npm 进程抢同一个 cacache 锁（并行下会互相拖慢）
    '--cache',
    cacheDir,
    // 本地目录打包不需要 registry 元数据；关闭审计/更新检查，少一次远程探测
    '--no-audit',
    '--no-fund',
    '--prefer-offline',
    '--json',
  ]);
  const parsed = JSON.parse(stdout.trim());
  assert.ok(Array.isArray(parsed) && parsed.length === 1, `Unexpected npm pack JSON: ${stdout}`);
  const filename = parsed[0]?.filename;
  assert.ok(typeof filename === 'string' && filename.endsWith('.tgz'), `Missing tarball filename: ${stdout}`);
  const fullPath = join(packDir, filename);
  const info = await stat(fullPath);
  assert.ok(info.isFile() && info.size > 0, `Packed tarball missing or empty: ${fullPath}`);
  return { filename, fullPath, size: info.size };
}

/** Pure-Node POSIX tar entry listing (name -> byteSize) for verifying `.tgz` contents. */
async function inspectTgzEntries(tgzPath) {
  const tar = gunzipSync(await readFile(tgzPath));
  const entries = new Map();
  let offset = 0;
  let nextLongName = null;

  const readStr = (buf, start, len) => {
    let end = start + len;
    for (let i = start; i < end; i += 1) {
      if (buf[i] === 0) {
        end = i;
        break;
      }
    }
    return buf.subarray(start, end).toString('utf8');
  };

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((b) => b === 0)) break;

    const nameField = readStr(header, 0, 100);
    const prefixField = readStr(header, 345, 155);
    const sizeRaw = readStr(header, 124, 12).trim();
    const size = sizeRaw === '' ? 0 : Number.parseInt(sizeRaw, 8);
    const typeFlag = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
    const content = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;

    if (typeFlag === 'x') {
      const text = content.toString('utf8');
      const m = /\d+\s+path=([^\n]+)/.exec(text);
      if (m) nextLongName = m[1];
      continue;
    }
    if (typeFlag === 'g') continue;
    if (typeFlag === 'L') {
      nextLongName = content.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    const name = nextLongName ?? (prefixField !== '' ? `${prefixField}/${nameField}` : nameField);
    nextLongName = null;
    if (typeFlag === '0') {
      entries.set(name.replace(/^\.\//, ''), size);
    }
  }
  return entries;
}

function assertNoLocalPaths(serialized, forbiddenPaths) {
  for (const p of forbiddenPaths) {
    assert.equal(serialized.includes(p), false, `Output leaked local path: ${p}`);
    const fwd = p.replace(/\\/g, '/');
    assert.equal(serialized.includes(fwd), false, `Output leaked normalized local path: ${fwd}`);
  }
  assert.equal(serialized.includes('file://'), false, 'Output leaked file:// URI');
  assert.equal(/[A-Za-z]:[\\/]/.test(serialized), false, 'Output leaked Windows drive path');
}

const packDir = await mkdtemp(join(tmpdir(), 'wisp-mk14-pack-'));
const cleanDataDir = await makeDataDir('wisp-mk14-data-');

let reflectionTgz = null;
let mcTgz = null;
const hasSiblingMc =
  existsSync(join(siblingMcPluginDir, 'package.json')) &&
  existsSync(join(siblingMcPluginDir, 'dist', 'index.js'));

try {
  // ===========================================================================
  // 1. Real `npm pack` of workspace APIs & standalone reflection plugin
  // ===========================================================================
  await test('1. 真包 npm pack：@wisp/plugin-api、@wisp/play-api 与 @wisp/plugin-reflection', async () => {
    // Ensure examples/wisp-plugin-reflection/dist/index.js exists (compile only if missing to avoid racing MK12).
    if (!existsSync(join(reflectionPluginDir, 'dist', 'index.js'))) {
      const tscBin = join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
      await execFileAsync(process.execPath, [tscBin, '-p', join(reflectionPluginDir, 'tsconfig.json')], {
        cwd: repoRoot,
        env: { ...process.env, NODE_ENV: 'development' },
        windowsHide: true,
      });
    }

    // 三个包**并行**打包：`npm pack` 是独立子进程，彼此之间没有数据依赖。
    //
    // 顺序约束只有一处：`inspectTgzEntries` 要读的是各自的产物，所以在
    // `Promise.all` 之后才做断言。每个包用自己的 `--cache` 与自己的 cache 目录
    // （见 `npmPackPackage`），避免四个 npm 进程抢同一个 cacache 锁。
    const packStartedAt = Date.now();
    const [pluginApiPack, playApiPack, reflPack] = await Promise.all([
      npmPackPackage(pluginApiDir, packDir, 'plugin-api'),
      npmPackPackage(playApiDir, packDir, 'play-api'),
      npmPackPackage(reflectionPluginDir, packDir, 'reflection'),
    ]);
    const packMs = Date.now() - packStartedAt;

    const [pluginApiFiles, playApiFiles, reflFiles] = await Promise.all([
      inspectTgzEntries(pluginApiPack.fullPath),
      inspectTgzEntries(playApiPack.fullPath),
      inspectTgzEntries(reflPack.fullPath),
    ]);

    assert.ok((pluginApiFiles.get('package/package.json') ?? 0) > 0, '@wisp/plugin-api missing package/package.json');
    assert.ok((pluginApiFiles.get('package/dist/index.js') ?? 0) > 0, '@wisp/plugin-api missing package/dist/index.js');

    assert.ok((playApiFiles.get('package/package.json') ?? 0) > 0, '@wisp/play-api missing package/package.json');
    assert.ok((playApiFiles.get('package/dist/index.js') ?? 0) > 0, '@wisp/play-api missing package/dist/index.js');

    assert.ok((reflFiles.get('package/package.json') ?? 0) > 0, '@wisp/plugin-reflection missing package/package.json');
    assert.ok((reflFiles.get('package/dist/index.js') ?? 0) > 0, '@wisp/plugin-reflection missing package/dist/index.js');
    reflectionTgz = reflPack.fullPath;

    return `并行 npm pack ${packMs}ms：${pluginApiPack.filename} (${pluginApiPack.size}B), ${playApiPack.filename} (${playApiPack.size}B), ${reflPack.filename} (${reflPack.size}B)`;
  });

  // ===========================================================================
  // 2. Real CLI install (`node dist/main.js plugin install` + `plugin list`)
  // ===========================================================================
  await test('2. 真实 CLI 安装 @wisp/plugin-reflection .tgz 到干净 dataDir 并验证 plugin list', async () => {
    assert.ok(reflectionTgz !== null, 'reflection tarball must be packed first');

    const installOut = await runWispCli([
      'plugin',
      'install',
      reflectionTgz,
      '--data-dir',
      cleanDataDir,
    ]);
    const installed = JSON.parse(installOut.stdout);
    assert.equal(installed.package, '@wisp/plugin-reflection');
    assert.equal(installed.version, '0.2.0');
    assert.equal(installed.pluginId, 'wisp-plugin-reflection');
    assert.equal(installed.sourceKind, 'tarball');
    assert.equal(installed.enabled, true);
    assert.equal(installed.alreadyRegistered, false);

    // Host peer junctions must exist in `<cleanDataDir>/plugins/node_modules/`
    const nmDir = join(cleanDataDir, 'plugins', 'node_modules');
    for (const peer of ['@deepseek-ai/cordis', '@wisp/plugin-api', '@wisp/play-api']) {
      const linkStat = await lstat(join(nmDir, ...peer.split('/')));
      assert.ok(linkStat.isSymbolicLink() || linkStat.isDirectory(), `Host peer link missing: ${peer}`);
    }

    const listOut = await runWispCli(['plugin', 'list', '--data-dir', cleanDataDir]);
    const listed = JSON.parse(listOut.stdout);
    assert.equal(listed.version, 2);
    assert.ok(
      listed.plugins.some((p) => p.package === '@wisp/plugin-reflection' && p.enabled === true),
      `plugin list missing @wisp/plugin-reflection: ${listOut.stdout}`,
    );

    return `installed ${installed.package}@${installed.version} (${installed.sourceKind})`;
  });

  // ===========================================================================
  // 3. Real sibling MC plugin `npm pack` + CLI install (when sibling repo exists)
  // ===========================================================================
  let mcInstalled = false;
  if (hasSiblingMc) {
    mcInstalled = await test(
      '3. 真包 npm pack + 真实 CLI 安装外部游戏插件 @wisp/plugin-minecraft（含运行时依赖与零裁剪）',
      async () => {
        const mcPack = await npmPackPackage(siblingMcPluginDir, packDir, 'minecraft');
        const mcFiles = await inspectTgzEntries(mcPack.fullPath);
        assert.ok((mcFiles.get('package/package.json') ?? 0) > 0, 'mc tarball missing package.json');
        assert.ok((mcFiles.get('package/dist/index.js') ?? 0) > 0, 'mc tarball missing dist/index.js');
        assert.ok(
          (mcFiles.get('package/dist/config-schema.json') ?? 0) > 0,
          'mc tarball missing dist/config-schema.json',
        );
        mcTgz = mcPack.fullPath;

        const t0 = Date.now();
        const installOut = await runWispCli([
          'plugin',
          'install',
          mcTgz,
          '--data-dir',
          cleanDataDir,
        ]);
        const installMs = Date.now() - t0;
        const installed = JSON.parse(installOut.stdout);
        assert.equal(installed.package, '@wisp/plugin-minecraft');
        assert.equal(installed.version, '0.2.0');
        assert.equal(installed.pluginId, 'wisp-plugin-minecraft');
        assert.equal(installed.sourceKind, 'tarball');
        assert.equal(installed.enabled, true);

        // Verify sibling reflection plugin & host peer links were NOT pruned by npm!
        const nmDir = join(cleanDataDir, 'plugins', 'node_modules');
        assert.equal(
          existsSync(join(nmDir, '@wisp', 'plugin-reflection', 'dist', 'index.js')),
          true,
          'Installing @wisp/plugin-minecraft must NOT prune @wisp/plugin-reflection',
        );
        for (const peer of ['@deepseek-ai/cordis', '@wisp/plugin-api', '@wisp/play-api']) {
          assert.equal(
            existsSync(join(nmDir, ...peer.split('/'), 'package.json')),
            true,
            `Host peer link must survive dependency install: ${peer}`,
          );
        }

        // Verify MC runtime dependencies were installed cleanly
        const mcPkgDir = join(nmDir, '@wisp', 'plugin-minecraft');
        for (const dep of ['mineflayer', 'mineflayer-pathfinder', 'vec3']) {
          const inPlugin = existsSync(join(mcPkgDir, 'node_modules', dep, 'package.json'));
          const inShared = existsSync(join(nmDir, dep, 'package.json'));
          assert.ok(inPlugin || inShared, `Runtime dependency missing after install: ${dep}`);
        }

        const listOut = await runWispCli(['plugin', 'list', '--data-dir', cleanDataDir]);
        const listed = JSON.parse(listOut.stdout);
        assert.ok(listed.plugins.some((p) => p.package === '@wisp/plugin-reflection'));
        assert.ok(listed.plugins.some((p) => p.package === '@wisp/plugin-minecraft'));

        return `${mcPack.filename} (${mcPack.size}B), CLI install ${installMs}ms`;
      },
    );
  } else {
    skip(
      '3. 外部游戏插件 @wisp/plugin-minecraft 真包打包与安装',
      'sibling ../wisp-plugin-minecraft 未就绪（跳过）',
    );
  }

  // ===========================================================================
  // 4. Real `wisp-kernel` child process boot, live RPCs, redaction & restart persistence
  // ===========================================================================
  await test(
    '4. 真实 wisp-kernel 子进程启动：plugins.list / play.plugins / 对话 / 热启停重配 / 重启持久化 / 零路径脱敏',
    async () => {
      let k1 = null;
      let k2 = null;
      try {
        k1 = await spawnKernel({
          dataDir: cleanDataDir,
          stubMode: 'respond',
          testMode: true,
        });

        assert.equal(
          k1.ready.pluginStatus,
          'ready',
          `Expected pluginStatus=ready, got ${k1.ready.pluginStatus} (err=${k1.ready.pluginError}, stderr=${k1.stderrText()})`,
        );
        assert.equal(k1.ready.pluginError, null);

        // 4a. plugins.list verification + zero local path leakage audit
        const listRes = await k1.must('plugins.list', {});
        const serializedList = JSON.stringify(listRes);
        assertNoLocalPaths(serializedList, [cleanDataDir, packDir, repoRoot, siblingMcPluginDir]);

        const byPkg = new Map(listRes.plugins.map((p) => [p.package, p]));
        const refl = byPkg.get('@wisp/plugin-reflection');
        assert.ok(refl !== undefined, `Missing @wisp/plugin-reflection in plugins.list: ${serializedList}`);
        assert.equal(refl.state, 'active', `reflection not active: ${JSON.stringify(refl)}`);
        assert.equal(refl.enabled, true);
        assert.equal(refl.category, 'cognition');
        assert.equal(refl.version, '0.2.0');
        assert.equal(refl.pluginId, 'wisp-plugin-reflection');

        if (mcInstalled) {
          const mc = byPkg.get('@wisp/plugin-minecraft');
          assert.ok(mc !== undefined, `Missing @wisp/plugin-minecraft in plugins.list: ${serializedList}`);
          assert.equal(mc.state, 'active', `minecraft not active: ${JSON.stringify(mc)}`);
          assert.equal(mc.enabled, true);
          assert.equal(mc.category, 'game');
          assert.equal(mc.version, '0.2.0');
          assert.equal(mc.pluginId, 'wisp-plugin-minecraft');
          assert.ok(
            mc.configSchema !== null &&
              typeof mc.configSchema === 'object' &&
              mc.configSchema.type === 'object' &&
              typeof mc.configSchema.properties?.defaultViewDistance === 'object',
            `Expected non-null MC configSchema: ${JSON.stringify(mc.configSchema)}`,
          );

          // 4b. play.plugins verification
          const playRes = await k1.must('play.plugins', {});
          const serializedPlay = JSON.stringify(playRes);
          assertNoLocalPaths(serializedPlay, [cleanDataDir, packDir, repoRoot, siblingMcPluginDir]);

          const mcPlay = playRes.plugins.find((p) => p.pluginId === 'wisp-plugin-minecraft');
          assert.ok(mcPlay !== undefined, `wisp-plugin-minecraft missing from play.plugins: ${serializedPlay}`);
          assert.equal(mcPlay.ready, true);
          assert.equal(mcPlay.gameId, 'minecraft');
          assert.ok(
            Array.isArray(mcPlay.addressFields) &&
              mcPlay.addressFields.some((f) => f.name === 'host') &&
              mcPlay.addressFields.some((f) => f.name === 'port'),
            `Expected addressSchema-derived addressFields (host/port): ${JSON.stringify(mcPlay)}`,
          );
          assert.ok(
            Array.isArray(mcPlay.identityFieldNames) &&
              mcPlay.identityFieldNames.includes('username'),
            `Expected identitySchema-derived identityFieldNames (username): ${JSON.stringify(mcPlay)}`,
          );
        }

        // 4c. Create entity & send user message with real external plugins active
        const created = await k1.must('entity.create', {
          displayName: 'E2E 伙伴',
          persona: PERSONA_OK,
        });
        assert.ok(typeof created.id === 'string' && created.id.length > 0);

        const sent = await k1.must('user.send', {
          entityId: created.id,
          text: '你好，检查真实插件加载后的对话主循环',
        });
        assert.equal(sent.resultCode, 'ok', `Unexpected user.send result: ${JSON.stringify(sent)}`);
        assert.equal(sent.state, 'finished');
        assert.equal(sent.decisionKind, 'respond');
        assert.ok(typeof sent.text === 'string' && sent.text.trim().length > 0);

        // 4d. Runtime plugins.disable / plugins.enable / plugins.configure on @wisp/plugin-reflection
        const disRefl = await k1.must('plugins.disable', { package: '@wisp/plugin-reflection' });
        assert.equal(disRefl.plugin.state, 'disabled');
        assert.equal(disRefl.plugin.enabled, false);

        const enRefl = await k1.must('plugins.enable', { package: '@wisp/plugin-reflection' });
        assert.equal(enRefl.plugin.state, 'active');
        assert.equal(enRefl.plugin.enabled, true);

        const cfgRefl = await k1.must('plugins.configure', {
          package: '@wisp/plugin-reflection',
          config: { maxNotesPerEntity: 25 },
        });
        assert.equal(cfgRefl.plugin.state, 'active');
        assert.equal(cfgRefl.plugin.config.maxNotesPerEntity, 25);

        // 4e. If MC installed, also verify live hot-disable/re-enable affects `play.plugins` & configSchema validation
        if (mcInstalled) {
          const disMc = await k1.must('plugins.disable', { package: '@wisp/plugin-minecraft' });
          assert.equal(disMc.plugin.state, 'disabled');
          const playAfterDis = await k1.must('play.plugins', {});
          assert.equal(
            playAfterDis.plugins.some((p) => p.pluginId === 'wisp-plugin-minecraft'),
            false,
            'Disabling @wisp/plugin-minecraft must immediately unregister it from play.plugins',
          );

          const enMc = await k1.must('plugins.enable', { package: '@wisp/plugin-minecraft' });
          assert.equal(enMc.plugin.state, 'active');
          const playAfterEn = await k1.must('play.plugins', {});
          assert.equal(
            playAfterEn.plugins.some((p) => p.pluginId === 'wisp-plugin-minecraft' && p.ready === true),
            true,
            'Re-enabling @wisp/plugin-minecraft must restore it in play.plugins',
          );

          // Invalid config rejected by real MC configSchema
          const badMcCfg = await k1.call('plugins.configure', {
            package: '@wisp/plugin-minecraft',
            config: { defaultViewDistance: 999 },
          });
          assert.equal(badMcCfg.error?.data?.code, 'INVALID_CONFIG');

          // Valid config accepted & persisted
          const goodMcCfg = await k1.must('plugins.configure', {
            package: '@wisp/plugin-minecraft',
            config: { defaultViewDistance: 48 },
          });
          assert.equal(goodMcCfg.plugin.state, 'active');
          assert.equal(goodMcCfg.plugin.config.defaultViewDistance, 48);
        }

        // 4f. Graceful stop and REAL restart -> verify persisted config & active state survive reboot
        await k1.gracefulStop();
        k1 = null;

        k2 = await spawnKernel({
          dataDir: cleanDataDir,
          stubMode: 'respond',
          testMode: true,
        });
        assert.equal(k2.ready.pluginStatus, 'ready');

        const listAfterRestart = await k2.must('plugins.list', {});
        assertNoLocalPaths(JSON.stringify(listAfterRestart), [cleanDataDir, packDir, repoRoot]);
        const byPkg2 = new Map(listAfterRestart.plugins.map((p) => [p.package, p]));

        const refl2 = byPkg2.get('@wisp/plugin-reflection');
        assert.equal(refl2?.state, 'active');
        assert.equal(refl2?.enabled, true);
        assert.equal(refl2?.config?.maxNotesPerEntity, 25);

        if (mcInstalled) {
          const mc2 = byPkg2.get('@wisp/plugin-minecraft');
          assert.equal(mc2?.state, 'active');
          assert.equal(mc2?.enabled, true);
          assert.equal(mc2?.config?.defaultViewDistance, 48);

          const play2 = await k2.must('play.plugins', {});
          assert.equal(
            play2.plugins.some((p) => p.pluginId === 'wisp-plugin-minecraft' && p.ready === true),
            true,
          );
        }

        await k2.gracefulStop();
        k2 = null;

        return mcInstalled
          ? 'reflection + minecraft 双真实外挂全链路 + 重启持久化 + 零路径泄漏全部通过'
          : 'reflection 真实外挂全链路 + 重启持久化 + 零路径泄漏全部通过';
      } finally {
        if (k1 !== null) await k1.hardKill().catch(() => undefined);
        if (k2 !== null) await k2.hardKill().catch(() => undefined);
      }
    },
  );

  // ===========================================================================
  // 5. Real CLI `plugin disable` / `plugin enable` + `wisp-kernel` boot persistence
  // ===========================================================================
  await test(
    '5. 真实 CLI `wisp plugin disable` / `enable` 持久化并被真实 wisp-kernel 启动生效',
    async () => {
      let k3 = null;
      let k4 = null;
      try {
        const disCli = await runWispCli([
          'plugin',
          'disable',
          '@wisp/plugin-reflection',
          '--data-dir',
          cleanDataDir,
        ]);
        const disParsed = JSON.parse(disCli.stdout);
        assert.equal(disParsed.plugin.package, '@wisp/plugin-reflection');
        assert.equal(disParsed.plugin.enabled, false);

        k3 = await spawnKernel({
          dataDir: cleanDataDir,
          stubMode: 'respond',
          testMode: true,
        });
        assert.equal(k3.ready.pluginStatus, 'ready');
        const list3 = await k3.must('plugins.list', {});
        const refl3 = list3.plugins.find((p) => p.package === '@wisp/plugin-reflection');
        assert.equal(refl3?.state, 'disabled');
        assert.equal(refl3?.enabled, false);
        if (mcInstalled) {
          const mc3 = list3.plugins.find((p) => p.package === '@wisp/plugin-minecraft');
          assert.equal(mc3?.state, 'active');
        }
        await k3.gracefulStop();
        k3 = null;

        const enCli = await runWispCli([
          'plugin',
          'enable',
          '@wisp/plugin-reflection',
          '--data-dir',
          cleanDataDir,
        ]);
        const enParsed = JSON.parse(enCli.stdout);
        assert.equal(enParsed.plugin.package, '@wisp/plugin-reflection');
        assert.equal(enParsed.plugin.enabled, true);

        k4 = await spawnKernel({
          dataDir: cleanDataDir,
          stubMode: 'respond',
          testMode: true,
        });
        assert.equal(k4.ready.pluginStatus, 'ready');
        const list4 = await k4.must('plugins.list', {});
        const refl4 = list4.plugins.find((p) => p.package === '@wisp/plugin-reflection');
        assert.equal(refl4?.state, 'active');
        assert.equal(refl4?.enabled, true);
        assert.equal(refl4?.config?.maxNotesPerEntity, 25);
        await k4.gracefulStop();
        k4 = null;

        return 'CLI disable/enable 精确生效且保留已配置参数';
      } finally {
        if (k3 !== null) await k3.hardKill().catch(() => undefined);
        if (k4 !== null) await k4.hardKill().catch(() => undefined);
      }
    },
  );
} finally {
  await cleanup(cleanDataDir).catch(() => undefined);
  await rm(packDir, { recursive: true, force: true }).catch(() => undefined);
}

summary('MK14 真包打包安装与真实内核端到端');
// 只设退出码，不调 `process.exit()`：
// 本套件输出很长，硬退出会丢弃未 flush 的 stdout（Windows 管道有缓冲），
// 失败时恰恰最需要完整日志。此前的 `process.exit()` 是为了绕开
// `tests/lib/harness.mjs` 里未清除的兜底 `setTimeout(resolve, 15_000)`，
// 该泄漏已在 harness 内根治（退出时 clearTimeout + removeListener），
// 不再需要绕。
process.exitCode = exitCodeForFailures();
