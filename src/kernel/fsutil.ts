/**
 * 原子写（design.md §4.1 末段）与 JSON 严格校验小工具。
 *
 * 原子写序列固定为：同目录 wx 创建唯一 tmp → 循环写全 → file.sync() → close
 * → 同目录 rename 覆盖目标（不先 unlink）→ 平台可用时 sync 父目录。
 *
 * 强杀可能留下 `*.tmp` 残留；启动只读取正式目标，残 tmp 不作为更"新"的权威。
 */

import { open, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';

export async function atomicWriteFile(
  targetPath: string,
  data: Buffer | string,
): Promise<void> {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  const nonce = randomBytes(8).toString('hex');
  const tmpPath = `${targetPath}.${nonce}.tmp`;
  const dir = dirname(targetPath);

  const handle = await open(tmpPath, 'wx');
  try {
    try {
      let written = 0;
      while (written < buf.byteLength) {
        const { bytesWritten } = await handle.write(
          buf,
          written,
          buf.byteLength - written,
          written,
        );
        if (bytesWritten <= 0) throw new Error(`短写：${tmpPath}`);
        written += bytesWritten;
      }
      await handle.sync();
    } finally {
      await handle.close();
    }

    await rename(tmpPath, targetPath);
  } catch (err: unknown) {
    await removeQuietly(tmpPath);
    throw err;
  }

  // rename 本身不保证目录项落盘；能打开目录就 sync，失败不阻断（Windows 常见）。
  try {
    const dirHandle = await open(dir, 'r');
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch {
    /* 目录 sync 不是所有平台都支持，忽略 */
  }
}

/** 删除残留 tmp；失败忽略。 */
export async function removeQuietly(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    /* 不存在或不可删都忽略 */
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 严格对象校验：拒绝未知键（design.md 多处要求 additionalProperties=false）。
 */
export function requireExactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  where: string,
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key)) {
      throw new Error(`${where} 含未知字段：${key}`);
    }
  }
}

export function isSafeInt(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    Number.isSafeInteger(value)
  );
}

export function isPositiveSafeInt(value: unknown): value is number {
  return isSafeInt(value) && value > 0;
}

export function isNonNegativeSafeInt(value: unknown): value is number {
  return isSafeInt(value) && value >= 0;
}

/** JSON.stringify 的紧凑稳定形式（键序按对象插入顺序，由调用方固定）。 */
export function stableStringify(value: unknown): string {
  return JSON.stringify(value);
}

export { join };
