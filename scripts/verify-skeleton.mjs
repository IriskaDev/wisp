/**
 * 构建配置阶段的验收脚本。
 *
 * 验证 arch-final §11 第 0 步的退出条件：
 *   1. 数据目录骨架正确创建
 *   2. 单实例锁能拒绝第二个实例
 *   3. stop() 后锁被清理（可再次启动）
 *
 * 不走 OS 信号：Windows 上跨进程 SIGINT 会直接终止进程，无法触达 JS 层。
 * 生产环境的优雅退出由控制面触发（arch-final §5.7），此处直接调用 API 验证同一路径。
 *
 * 运行：npm run build && node scripts/verify-skeleton.mjs
 */

import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Kernel } from '../dist/kernel/kernel.js';

let failures = 0;

function check(name, ok, detail) {
  if (ok) {
    console.log(`PASS  ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL  ${name}${detail === undefined ? '' : ` — ${detail}`}`);
  }
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

const dataDir = await mkdtemp(join(tmpdir(), 'wisp-verify-'));
console.log(`数据目录: ${dataDir}\n`);

try {
  // 1. 启动并检查骨架
  const k1 = new Kernel({ dataDir });
  await k1.start();

  check('entities/ 已创建', await exists(join(dataDir, 'entities')));
  check('kernel/ 已创建', await exists(join(dataDir, 'kernel')));
  check('telemetry/ 已创建', await exists(join(dataDir, 'telemetry')));
  check('锁文件已写入', await exists(join(dataDir, 'kernel', 'kernel.lock')));

  // 2. 第二个实例应被拒绝
  const k2 = new Kernel({ dataDir });
  let rejected = false;
  let rejectMsg = '';
  try {
    await k2.start();
  } catch (err) {
    rejected = true;
    rejectMsg = String(err);
  }
  check('第二个实例被拒绝', rejected, rejectMsg.slice(0, 80));

  // 3. stop 后锁被清理
  await k1.stop();
  check('stop() 后锁已清理', !(await exists(join(dataDir, 'kernel', 'kernel.lock'))));

  // 4. 可再次启动（证明锁清理生效）
  const k3 = new Kernel({ dataDir });
  let restarted = true;
  try {
    await k3.start();
  } catch {
    restarted = false;
  }
  check('清理后可重新启动', restarted);
  await k3.stop();
} finally {
  await rm(dataDir, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? '全部通过' : `失败 ${failures} 项`}`);
process.exit(failures === 0 ? 0 : 1);
