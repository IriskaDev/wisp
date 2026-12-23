/**
 * 思绪流工具附图（如建筑蓝图多视角/剖面渲染图、视觉抓拍图）的有界磁盘存取层。
 *
 * 设计约束：
 *   - 独立存放在 `<dataDir>/live-trace-images/<entityId>/<imageId>.<ext>`，
 *     不修改内核 `<dataDir>/entities/<entityId>/` 目录布局；
 *   - 严格白名单校验 `entityId` 与 `imageId`（杜绝路径穿越），绝不把本地路径透给渲染层；
 *   - 仅接受通过 PNG / JPEG / WebP 魔数与单张体积上限（2 MB）校验的二进制载荷；
 *   - 单实体自动按 mtime LRU 裁剪至最多 60 张，实体彻底删除时同步清空。
 */

import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const TRACE_IMAGE_DIR_NAME = 'live-trace-images';
export const TRACE_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
export const TRACE_IMAGE_MAX_PER_ENTITY = 60;

const SAFE_ENTITY_ID_RE = /^[0-9a-zA-Z_-]{1,64}$/;
const SAFE_IMAGE_ID_RE = /^[0-9a-f]{16,32}$/;

const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIG = new Uint8Array([0xff, 0xd8, 0xff]);

export type TraceImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp';

export function isValidTraceImageEntityId(entityId: string): boolean {
  return SAFE_ENTITY_ID_RE.test(entityId);
}

export function isValidTraceImageId(imageId: string): boolean {
  return SAFE_IMAGE_ID_RE.test(imageId);
}

export function generateTraceImageId(): string {
  return randomBytes(12).toString('hex');
}

export function detectTraceImageMime(bytes: Uint8Array): TraceImageMimeType | null {
  if (bytes.byteLength >= 8) {
    let isPng = true;
    for (let i = 0; i < PNG_SIG.length; i += 1) {
      if (bytes[i] !== PNG_SIG[i]) {
        isPng = false;
        break;
      }
    }
    if (isPng) return 'image/png';
  }
  if (bytes.byteLength >= 3 && bytes[0] === JPEG_SIG[0] && bytes[1] === JPEG_SIG[1] && bytes[2] === JPEG_SIG[2]) {
    return 'image/jpeg';
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

function extForMime(mime: TraceImageMimeType): string {
  if (mime === 'image/jpeg') return 'jpg';
  if (mime === 'image/webp') return 'webp';
  return 'png';
}

function entityImageDir(dataDir: string, entityId: string): string {
  if (!isValidTraceImageEntityId(entityId)) {
    throw new Error('非法的实体 ID');
  }
  return join(dataDir, TRACE_IMAGE_DIR_NAME, entityId);
}

function toStandaloneUint8Array(buf: Buffer | Uint8Array): Uint8Array {
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
}

/** 原子保存一张思绪附图，并在后台维持单实体上限（默认 60 张）。 */
export async function saveTraceImage(
  dataDir: string,
  entityId: string,
  imageId: string,
  rawBytes: Uint8Array,
): Promise<{ readonly imageId: string; readonly mimeType: TraceImageMimeType } | null> {
  if (!isValidTraceImageEntityId(entityId) || !isValidTraceImageId(imageId)) {
    return null;
  }
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > TRACE_IMAGE_MAX_BYTES) {
    return null;
  }
  const detectedMime = detectTraceImageMime(rawBytes);
  if (detectedMime === null) {
    return null;
  }

  const dir = entityImageDir(dataDir, entityId);
  await mkdir(dir, { recursive: true });
  const ext = extForMime(detectedMime);
  const target = join(dir, `${imageId}.${ext}`);
  const tmp = join(dir, `.${imageId}.${randomBytes(4).toString('hex')}.tmp`);
  const copy = toStandaloneUint8Array(rawBytes);
  try {
    await writeFile(tmp, copy);
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }

  void pruneEntityTraceImages(dir, TRACE_IMAGE_MAX_PER_ENTITY).catch(() => undefined);
  return { imageId, mimeType: detectedMime };
}

async function pruneEntityTraceImages(dir: string, maxEntries: number): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  const candidates = names.filter((n) => !n.startsWith('.') && /\.(png|jpg|webp)$/.test(n));
  if (candidates.length <= maxEntries) return;

  const stats: Array<{ readonly name: string; readonly mtimeMs: number }> = [];
  for (const name of candidates) {
    try {
      const st = await stat(join(dir, name));
      stats.push({ name, mtimeMs: st.mtimeMs });
    } catch {
      /* ignore */
    }
  }
  stats.sort((a, b) => a.mtimeMs - b.mtimeMs);
  const excess = stats.length - maxEntries;
  for (let i = 0; i < excess; i += 1) {
    const item = stats[i];
    if (item !== undefined) {
      await rm(join(dir, item.name), { force: true }).catch(() => undefined);
    }
  }
}

/** 读取单张思绪附图的二进制字节与校验后的 MIME 类型（找不到返回 null）。 */
export async function readTraceImage(
  dataDir: string,
  entityId: string,
  imageId: string,
): Promise<{ readonly mimeType: TraceImageMimeType; readonly bytes: Uint8Array } | null> {
  if (!isValidTraceImageEntityId(entityId) || !isValidTraceImageId(imageId)) {
    return null;
  }
  const dir = entityImageDir(dataDir, entityId);
  for (const ext of ['png', 'jpg', 'webp'] as const) {
    const filePath = join(dir, `${imageId}.${ext}`);
    try {
      const buf = await readFile(filePath);
      if (buf.byteLength === 0 || buf.byteLength > TRACE_IMAGE_MAX_BYTES) continue;
      const bytes = toStandaloneUint8Array(buf);
      const mimeType = detectTraceImageMime(bytes);
      if (mimeType === null) continue;
      return { mimeType, bytes };
    } catch {
      /* try next ext */
    }
  }
  return null;
}

/** 实体删除/清空思绪时同步删除该实体的全部附图目录。 */
export async function deleteEntityTraceImages(dataDir: string, entityId: string): Promise<void> {
  if (!isValidTraceImageEntityId(entityId)) return;
  const dir = entityImageDir(dataDir, entityId);
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
}
