/**
 * 内核配置。
 *
 * 一期只从环境变量与默认值读取，配置文件（providers.json 等）在后续阶段接入。
 * 数据目录约定见 docs/arch-final.md §3.3。
 */

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export interface KernelConfig {
  /** 数据目录根。存放 entities/、kernel/、telemetry/。 */
  readonly dataDir: string;
}

const DEFAULT_DATA_DIR = join(homedir(), '.wisp');

function resolveDataDir(): string {
  const fromEnv = process.env['WISP_DATA_DIR'];
  if (fromEnv !== undefined && fromEnv.trim() !== '') {
    return resolve(fromEnv);
  }
  return DEFAULT_DATA_DIR;
}

export function loadKernelConfig(): KernelConfig {
  return {
    dataDir: resolveDataDir(),
  };
}
