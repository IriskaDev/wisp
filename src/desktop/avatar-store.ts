/**
 * 桌面端伙伴自定义头像的磁盘存取层。
 *
 * 设计约束：
 *   - 独立存放在 `<dataDir>/desktop-avatars/<entityId>.png`，不修改内核
 *     `<dataDir>/entities/<entityId>/` 目录布局（保护内核布局审计与回收站语义）。
 *   - 文件名严格白名单校验 UUID v4（杜绝任何路径穿越）。
 *   - 写盘严格走「临时文件 → rename」原子替换，不使用 `fs.writeFileSync`。
 *   - 只读写经过 PNG 魔数与体积上限校验的二进制字节，绝不把本地路径透给渲染层。
 */

import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const AVATAR_DIR_NAME = 'desktop-avatars';
export const AVATAR_MAX_SOURCE_BYTES = 10 * 1024 * 1024;
export const AVATAR_MAX_PNG_BYTES = 512 * 1024;
export const AVATAR_MAX_ENTRIES = 64;

const ENTITY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const AVATAR_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.png$/;
const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function isValidAvatarEntityId(entityId: string): boolean {
  return ENTITY_UUID_RE.test(entityId);
}

export function isPngBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_SIGNATURE.byteLength) return false;
  for (let i = 0; i < PNG_SIGNATURE.byteLength; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

function avatarFilePath(dataDir: string, entityId: string): string {
  if (!isValidAvatarEntityId(entityId)) {
    throw new Error('非法的实体 ID');
  }
  return join(dataDir, AVATAR_DIR_NAME, `${entityId}.png`);
}

function toStandaloneUint8Array(buf: Buffer | Uint8Array): Uint8Array {
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
}

/** 批量读取已保存的伙伴自定义头像（按 entityId 映射为纯 PNG Uint8Array）。 */
export async function listStoredAvatars(dataDir: string): Promise<Record<string, Uint8Array>> {
  const dir = join(dataDir, AVATAR_DIR_NAME);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') return {};
    throw err;
  }

  const out: Record<string, Uint8Array> = Object.create(null) as Record<string, Uint8Array>;
  let loaded = 0;
  for (const name of names) {
    if (loaded >= AVATAR_MAX_ENTRIES) break;
    const match = AVATAR_FILE_RE.exec(name);
    if (match === null) continue;
    const entityId = match[1];
    if (entityId === undefined) continue;
    try {
      const buf = await readFile(join(dir, name));
      if (buf.byteLength === 0 || buf.byteLength > AVATAR_MAX_PNG_BYTES) continue;
      const bytes = toStandaloneUint8Array(buf);
      if (!isPngBytes(bytes)) continue;
      out[entityId] = bytes;
      loaded += 1;
    } catch {
      /* 单张损坏或并发删掉的文件静默跳过，不拖垮其余头像 */
    }
  }
  return out;
}

/** 原子保存一张已校验的 PNG 头像。 */
export async function saveStoredAvatar(
  dataDir: string,
  entityId: string,
  pngBytes: Uint8Array,
): Promise<Uint8Array> {
  if (!isValidAvatarEntityId(entityId)) {
    throw new Error('非法的实体 ID');
  }
  if (pngBytes.byteLength === 0 || pngBytes.byteLength > AVATAR_MAX_PNG_BYTES) {
    throw new Error('头像文件体积超出上限');
  }
  if (!isPngBytes(pngBytes)) {
    throw new Error('头像内容不是合法 PNG');
  }

  const dir = join(dataDir, AVATAR_DIR_NAME);
  await mkdir(dir, { recursive: true });
  const target = avatarFilePath(dataDir, entityId);
  const tmp = join(dir, `.${entityId}.${randomBytes(6).toString('hex')}.tmp`);
  const copy = toStandaloneUint8Array(pngBytes);
  try {
    await writeFile(tmp, copy);
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
  return copy;
}

/** 删除某伙伴的自定义头像（不存在时幂等成功）。 */
export async function deleteStoredAvatar(dataDir: string, entityId: string): Promise<void> {
  const target = avatarFilePath(dataDir, entityId);
  await rm(target, { force: true });
}
