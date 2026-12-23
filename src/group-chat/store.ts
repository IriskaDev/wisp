/**
 * 群聊房间与消息持久化存储。
 *
 * 落盘路径：
 *   - `<dataDir>/groups/rooms.json`：房间元数据列表（atomicWriteFile）；
 *   - `<dataDir>/groups/<groupId>.jsonl`：按时间正序追加的消息流（超限自动压缩）。
 *
 * 约束：
 *   - `groupId` 与 `messageId` 一律使用裸小写 UUID v4（36 字符，严守桌面端 U1 <40 字符红线）；
 *   - 完全与单个伙伴的 `memory.db` 隔离，不污染一对一私聊或游戏内对话。
 */

import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { WispError } from '../kernel/errors.js';
import { atomicWriteFile, isPlainObject } from '../kernel/fsutil.js';
import { isUuid } from '../kernel/state.js';

export const DEFAULT_GROUP_MAX_TURNS = 8;
export const UNLIMITED_GROUP_TURNS = 0;
export const MIN_GROUP_MAX_TURNS = 0;
export const MAX_GROUP_MAX_TURNS = 100;
export const MAX_GROUP_NAME_CHARS = 64;
export const MAX_GROUP_MEMBERS = 16;
export const MAX_GROUP_MESSAGES_STORED = 2000;
const GROUP_COMPACT_THRESHOLD = 2400;

const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u0080-\u009f]/g;

export interface GroupRoom {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly name: string;
  readonly memberIds: readonly string[];
  readonly maxConsecutiveTurns: number;
  readonly muteWhenPlaying: boolean;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export type GroupMessageSenderKind = 'user' | 'entity' | 'system';

export interface GroupMessage {
  readonly id: string;
  readonly groupId: string;
  readonly senderKind: GroupMessageSenderKind;
  readonly senderId: string | null;
  readonly senderName: string;
  readonly content: string;
  readonly mentions: readonly string[];
  readonly createdAtMs: number;
}

export interface CreateGroupRoomInput {
  readonly name: string;
  readonly memberIds: readonly string[];
  readonly maxConsecutiveTurns?: number;
  readonly muteWhenPlaying?: boolean;
}

export interface UpdateGroupRoomPatch {
  readonly name?: string;
  readonly memberIds?: readonly string[];
  readonly maxConsecutiveTurns?: number;
  readonly muteWhenPlaying?: boolean;
}

export interface AppendGroupMessageInput {
  readonly id?: string;
  readonly senderKind: GroupMessageSenderKind;
  readonly senderId: string | null;
  readonly senderName: string;
  readonly content: string;
  readonly mentions: readonly string[];
  readonly createdAtMs?: number;
}

export interface GroupChatStoreOptions {
  readonly dataDir: string;
  readonly now?: () => number;
}

function codePointLen(text: string): number {
  return [...text].length;
}

function sanitizeText(raw: string): string {
  return raw.replace(CONTROL_CHARS_RE, '');
}

function validateRoomName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new WispError('INVALID_PARAMS', '群名称必须是字符串');
  }
  const cleaned = sanitizeText(raw).replace(/\r?\n/g, ' ').trim();
  const len = codePointLen(cleaned);
  if (len < 1 || len > MAX_GROUP_NAME_CHARS) {
    throw new WispError('INVALID_PARAMS', `群名称长度需在 1–${String(MAX_GROUP_NAME_CHARS)} 字符之间`);
  }
  return cleaned;
}

function validateMemberIds(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) {
    throw new WispError('INVALID_PARAMS', 'memberIds 必须是数组');
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (!isUuid(item)) {
      throw new WispError('INVALID_PARAMS', `成员 ID 非法：${String(item)}`);
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  if (out.length < 1 || out.length > MAX_GROUP_MEMBERS) {
    throw new WispError('INVALID_PARAMS', `群成员数量需在 1–${String(MAX_GROUP_MEMBERS)} 之间`);
  }
  return Object.freeze(out);
}

function validateMaxTurns(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    throw new WispError('INVALID_PARAMS', 'maxConsecutiveTurns 必须是整数');
  }
  if (raw < MIN_GROUP_MAX_TURNS || raw > MAX_GROUP_MAX_TURNS) {
    throw new WispError(
      'INVALID_PARAMS',
      `maxConsecutiveTurns 需为 0（无上限）或 1–${String(MAX_GROUP_MAX_TURNS)} 的整数`,
    );
  }
  return raw;
}

function freezeRoom(room: GroupRoom): GroupRoom {
  return Object.freeze({
    ...room,
    memberIds: Object.freeze([...room.memberIds]),
  });
}

function parseRoomRecord(raw: unknown): GroupRoom | null {
  if (!isPlainObject(raw)) return null;
  const id = raw['id'];
  const name = raw['name'];
  const memberIdsRaw = raw['memberIds'];
  const maxTurnsRaw = raw['maxConsecutiveTurns'];
  const muteRaw = raw['muteWhenPlaying'];
  const createdAtMs = raw['createdAtMs'];
  const updatedAtMs = raw['updatedAtMs'];
  if (!isUuid(id) || typeof name !== 'string' || !Array.isArray(memberIdsRaw)) return null;
  const memberIds: string[] = [];
  const seen = new Set<string>();
  for (const m of memberIdsRaw) {
    if (isUuid(m) && !seen.has(m)) {
      seen.add(m);
      memberIds.push(m);
    }
  }
  const maxConsecutiveTurns =
    typeof maxTurnsRaw === 'number' &&
    Number.isInteger(maxTurnsRaw) &&
    maxTurnsRaw >= MIN_GROUP_MAX_TURNS &&
    maxTurnsRaw <= MAX_GROUP_MAX_TURNS
      ? maxTurnsRaw
      : DEFAULT_GROUP_MAX_TURNS;
  const muteWhenPlaying = typeof muteRaw === 'boolean' ? muteRaw : true;
  if (typeof createdAtMs !== 'number' || !Number.isFinite(createdAtMs)) return null;
  if (typeof updatedAtMs !== 'number' || !Number.isFinite(updatedAtMs)) return null;
  const cleanedName = sanitizeText(name).replace(/\r?\n/g, ' ').trim();
  if (cleanedName === '') return null;
  return freezeRoom({
    schemaVersion: 1,
    id,
    name: [...cleanedName].slice(0, MAX_GROUP_NAME_CHARS).join(''),
    memberIds,
    maxConsecutiveTurns,
    muteWhenPlaying,
    createdAtMs,
    updatedAtMs,
  });
}

function parseMessageRecord(raw: unknown, expectedGroupId: string): GroupMessage | null {
  if (!isPlainObject(raw)) return null;
  const id = raw['id'];
  const groupId = raw['groupId'];
  const senderKind = raw['senderKind'];
  const senderId = raw['senderId'];
  const senderName = raw['senderName'];
  const content = raw['content'];
  const mentionsRaw = raw['mentions'];
  const createdAtMs = raw['createdAtMs'];
  if (typeof id !== 'string' || id === '') return null;
  if (groupId !== expectedGroupId) return null;
  if (senderKind !== 'user' && senderKind !== 'entity' && senderKind !== 'system') return null;
  if (senderId !== null && typeof senderId !== 'string') return null;
  if (typeof senderName !== 'string' || typeof content !== 'string') return null;
  if (typeof createdAtMs !== 'number' || !Number.isFinite(createdAtMs)) return null;
  const mentions: string[] = [];
  if (Array.isArray(mentionsRaw)) {
    for (const m of mentionsRaw) {
      if (typeof m === 'string' && m !== '' && !mentions.includes(m)) {
        mentions.push(m);
      }
    }
  }
  return Object.freeze({
    id,
    groupId,
    senderKind,
    senderId,
    senderName,
    content,
    mentions: Object.freeze(mentions),
    createdAtMs,
  });
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === 'ENOENT'
  );
}

export class GroupChatStore {
  readonly #dir: string;
  readonly #roomsPath: string;
  readonly #now: () => number;
  readonly #rooms = new Map<string, GroupRoom>();
  readonly #lastMessageCache = new Map<string, GroupMessage | null>();
  readonly #messageLocks = new Map<string, Promise<unknown>>();
  #roomsLock: Promise<unknown> = Promise.resolve();
  #loaded = false;

  constructor(options: GroupChatStoreOptions) {
    this.#dir = join(options.dataDir, 'groups');
    this.#roomsPath = join(this.#dir, 'rooms.json');
    this.#now = options.now ?? (() => Date.now());
  }

  #messagesPath(groupId: string): string {
    return join(this.#dir, `${groupId}.jsonl`);
  }

  #runRoomsSerial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#roomsLock.catch(() => undefined).then(fn);
    this.#roomsLock = run.catch(() => undefined);
    return run;
  }

  #runMessageSerial<T>(groupId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#messageLocks.get(groupId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tail = run.catch(() => undefined);
    this.#messageLocks.set(groupId, tail);
    return run.finally(() => {
      if (this.#messageLocks.get(groupId) === tail) {
        this.#messageLocks.delete(groupId);
      }
    });
  }

  async #persistRoomsUnlocked(): Promise<void> {
    await mkdir(this.#dir, { recursive: true });
    const list = this.listRooms();
    await atomicWriteFile(
      this.#roomsPath,
      `${JSON.stringify({ schemaVersion: 1, rooms: list }, null, 2)}\n`,
    );
  }

  async load(): Promise<void> {
    await this.#runRoomsSerial(async () => {
      let text: string;
      try {
        text = await readFile(this.#roomsPath, 'utf8');
      } catch (err: unknown) {
        if (isEnoent(err)) {
          this.#rooms.clear();
          this.#loaded = true;
          return;
        }
        throw err;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        this.#rooms.clear();
        this.#loaded = true;
        return;
      }
      this.#rooms.clear();
      const rawRooms =
        isPlainObject(parsed) && Array.isArray(parsed['rooms']) ? parsed['rooms'] : [];
      for (const item of rawRooms) {
        const room = parseRoomRecord(item);
        if (room !== null) {
          this.#rooms.set(room.id, room);
        }
      }
      this.#loaded = true;
    });
  }

  get loaded(): boolean {
    return this.#loaded;
  }

  listRooms(): readonly GroupRoom[] {
    return [...this.#rooms.values()].sort(
      (a, b) => b.updatedAtMs - a.updatedAtMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  }

  getRoom(groupId: string): GroupRoom | null {
    return this.#rooms.get(groupId) ?? null;
  }

  roomsForEntity(entityId: string): readonly GroupRoom[] {
    return this.listRooms().filter((room) => room.memberIds.includes(entityId));
  }

  async createRoom(input: CreateGroupRoomInput): Promise<GroupRoom> {
    const name = validateRoomName(input.name);
    const memberIds = validateMemberIds(input.memberIds);
    const maxConsecutiveTurns =
      input.maxConsecutiveTurns === undefined
        ? DEFAULT_GROUP_MAX_TURNS
        : validateMaxTurns(input.maxConsecutiveTurns);
    const muteWhenPlaying =
      input.muteWhenPlaying === undefined ? true : Boolean(input.muteWhenPlaying);
    const nowMs = this.#now();
    const room = freezeRoom({
      schemaVersion: 1,
      id: randomUUID().toLowerCase(),
      name,
      memberIds,
      maxConsecutiveTurns,
      muteWhenPlaying,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    });
    return this.#runRoomsSerial(async () => {
      this.#rooms.set(room.id, room);
      this.#lastMessageCache.set(room.id, null);
      await this.#persistRoomsUnlocked();
      return room;
    });
  }

  async updateRoom(groupId: string, patch: UpdateGroupRoomPatch): Promise<GroupRoom> {
    if (!isUuid(groupId)) {
      throw new WispError('INVALID_PARAMS', `groupId 非法：${String(groupId)}`);
    }
    const name = patch.name === undefined ? undefined : validateRoomName(patch.name);
    const memberIds =
      patch.memberIds === undefined ? undefined : validateMemberIds(patch.memberIds);
    const maxConsecutiveTurns =
      patch.maxConsecutiveTurns === undefined
        ? undefined
        : validateMaxTurns(patch.maxConsecutiveTurns);
    const muteWhenPlaying =
      patch.muteWhenPlaying === undefined ? undefined : Boolean(patch.muteWhenPlaying);

    return this.#runRoomsSerial(async () => {
      const existing = this.#rooms.get(groupId);
      if (existing === undefined) {
        throw new WispError('INVALID_PARAMS', `群聊不存在：${groupId}`);
      }
      const next = freezeRoom({
        schemaVersion: 1,
        id: existing.id,
        name: name ?? existing.name,
        memberIds: memberIds ?? existing.memberIds,
        maxConsecutiveTurns: maxConsecutiveTurns ?? existing.maxConsecutiveTurns,
        muteWhenPlaying: muteWhenPlaying ?? existing.muteWhenPlaying,
        createdAtMs: existing.createdAtMs,
        updatedAtMs: this.#now(),
      });
      this.#rooms.set(groupId, next);
      await this.#persistRoomsUnlocked();
      return next;
    });
  }

  async deleteRoom(groupId: string): Promise<boolean> {
    if (!isUuid(groupId)) {
      throw new WispError('INVALID_PARAMS', `groupId 非法：${String(groupId)}`);
    }
    const existed = await this.#runRoomsSerial(async () => {
      const deleted = this.#rooms.delete(groupId);
      this.#lastMessageCache.delete(groupId);
      if (deleted) {
        await this.#persistRoomsUnlocked();
      }
      return deleted;
    });
    if (existed) {
      await this.#runMessageSerial(groupId, async () => {
        try {
          await rm(this.#messagesPath(groupId), { force: true });
        } catch (err: unknown) {
          if (!isEnoent(err)) throw err;
        }
      });
    }
    return existed;
  }

  async removeMemberFromAllRooms(entityId: string): Promise<readonly GroupRoom[]> {
    return this.#runRoomsSerial(async () => {
      const updated: GroupRoom[] = [];
      let changed = false;
      const nowMs = this.#now();
      for (const room of this.#rooms.values()) {
        if (!room.memberIds.includes(entityId)) continue;
        const nextMembers = room.memberIds.filter((id) => id !== entityId);
        const nextRoom = freezeRoom({
          ...room,
          memberIds: nextMembers,
          updatedAtMs: nowMs,
        });
        this.#rooms.set(room.id, nextRoom);
        updated.push(nextRoom);
        changed = true;
      }
      if (changed) {
        await this.#persistRoomsUnlocked();
      }
      return Object.freeze(updated);
    });
  }

  async #readAllMessagesUnlocked(groupId: string): Promise<GroupMessage[]> {
    let raw: string;
    try {
      raw = await readFile(this.#messagesPath(groupId), 'utf8');
    } catch (err: unknown) {
      if (isEnoent(err)) return [];
      throw err;
    }
    const out: GroupMessage[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const msg = parseMessageRecord(parsed, groupId);
      if (msg !== null) out.push(msg);
    }
    return out;
  }

  async appendMessage(
    groupId: string,
    input: AppendGroupMessageInput,
  ): Promise<GroupMessage> {
    if (!isUuid(groupId)) {
      throw new WispError('INVALID_PARAMS', `groupId 非法：${String(groupId)}`);
    }
    const room = this.#rooms.get(groupId);
    if (room === undefined) {
      throw new WispError('INVALID_PARAMS', `群聊不存在：${groupId}`);
    }
    const content = sanitizeText(input.content);
    if (content.trim() === '') {
      throw new WispError('INVALID_PARAMS', '群消息内容不能为空');
    }
    const senderName = sanitizeText(input.senderName).replace(/\r?\n/g, ' ').trim() || '未知';
    const id = input.id && isUuid(input.id) ? input.id : randomUUID().toLowerCase();
    const createdAtMs =
      typeof input.createdAtMs === 'number' && Number.isFinite(input.createdAtMs)
        ? Math.trunc(input.createdAtMs)
        : this.#now();
    const uniqueMentions: string[] = [];
    for (const m of input.mentions) {
      if (typeof m === 'string' && m !== '' && !uniqueMentions.includes(m)) {
        uniqueMentions.push(m);
      }
    }
    const message: GroupMessage = Object.freeze({
      id,
      groupId,
      senderKind: input.senderKind,
      senderId: input.senderId,
      senderName,
      content,
      mentions: Object.freeze(uniqueMentions),
      createdAtMs,
    });

    await this.#runMessageSerial(groupId, async () => {
      await mkdir(this.#dir, { recursive: true });
      const filePath = this.#messagesPath(groupId);
      await appendFile(filePath, `${JSON.stringify(message)}\n`, 'utf8');
      this.#lastMessageCache.set(groupId, message);
      // 超过阈值时做有界压缩
      const all = await this.#readAllMessagesUnlocked(groupId);
      if (all.length > GROUP_COMPACT_THRESHOLD) {
        const kept = all.slice(-MAX_GROUP_MESSAGES_STORED);
        const body = `${kept.map((m) => JSON.stringify(m)).join('\n')}\n`;
        await atomicWriteFile(filePath, body);
      }
    });

    await this.#runRoomsSerial(async () => {
      const current = this.#rooms.get(groupId);
      if (current === undefined) return;
      const next = freezeRoom({ ...current, updatedAtMs: Math.max(current.updatedAtMs, createdAtMs) });
      this.#rooms.set(groupId, next);
      await this.#persistRoomsUnlocked();
    });

    return message;
  }

  async readRecentMessages(groupId: string, limit = 60): Promise<readonly GroupMessage[]> {
    if (!isUuid(groupId)) {
      throw new WispError('INVALID_PARAMS', `groupId 非法：${String(groupId)}`);
    }
    const clamped =
      typeof limit === 'number' && Number.isFinite(limit)
        ? Math.min(200, Math.max(1, Math.trunc(limit)))
        : 60;
    return this.#runMessageSerial(groupId, async () => {
      const all = await this.#readAllMessagesUnlocked(groupId);
      this.#lastMessageCache.set(groupId, all.length > 0 ? all[all.length - 1]! : null);
      return Object.freeze(all.slice(-clamped));
    });
  }

  async lastMessageOf(groupId: string): Promise<GroupMessage | null> {
    if (this.#lastMessageCache.has(groupId)) {
      return this.#lastMessageCache.get(groupId) ?? null;
    }
    const recent = await this.readRecentMessages(groupId, 1);
    return recent.length > 0 ? recent[recent.length - 1]! : null;
  }
}
