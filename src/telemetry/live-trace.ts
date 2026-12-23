/**
 * 实时思绪流（Live Trace）枢纽 —— 面向桌面端「主聊天流式思考 / 思绪页签 / 独立小窗」。
 *
 * 设计约束：
 *   - 100% 领域无关：按通用字段（`loopKind` + `sourceKind`）分轨为 `'chat' | 'world' | 'subbrain'`，
 *     不硬编码任何游戏名或插件名；
 *   - 严格实体隔离：按 `entityId` 独立维护有界环形缓冲（默认每实体最多 80 轮，并保护近期 `chat` 回合
 *     不被高频世界活动冲掉），删除实体立即清空；
 *   - 可选按实体原子落盘持久化（`<dataDir>/entities/<entityId>/live-traces.json`）：仅在回合结束时
 *     串行合并写入已完结且脱敏后的快照、启动期自动恢复，绝不进入 `memory.db` 或回灌 LLM 上下文，
 *     与控制台的 `captureReasoning` 原始转录开关解耦；
 *   - 高频 token 节流合帧（默认 50ms），结构事件（工具起止 / 发言 / 回合结束）前自动 flush，保证顺序一致；
 *   - 严控长度并剥离 base64 图片负载，绝不把大块二进制或密钥推过 WS / IPC 或写入磁盘。
 */

import { mkdir, readFile, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { atomicWriteFile, isPlainObject } from '../kernel/fsutil.js';
import {
  deleteEntityTraceImages,
  detectTraceImageMime,
  generateTraceImageId,
  isValidTraceImageId,
  saveTraceImage,
  TRACE_IMAGE_MAX_BYTES,
  type TraceImageMimeType,
} from './trace-image-store.js';

export type TraceTrack = 'chat' | 'world' | 'subbrain';
export type LiveTracePhase = 'step' | 'wrap-up' | 'distill';
export type LiveTraceDeltaKind = 'reasoning' | 'text' | 'reply';

export interface LiveTraceImageRef {
  readonly imageId: string;
  readonly mimeType: TraceImageMimeType;
  readonly altText?: string;
}

export interface LiveTraceToolCall {
  readonly callId: string;
  readonly name: string;
  readonly status: 'running' | 'ok' | 'error';
  readonly argsSummary: string;
  readonly resultSummary?: string;
  readonly errorMessage?: string;
  readonly images?: readonly LiveTraceImageRef[];
  readonly startedAtMs: number;
  readonly finishedAtMs?: number;
  readonly durationMs?: number;
}

export interface LiveTraceSpeech {
  readonly channel: string;
  readonly text: string;
  readonly recordedAtMs: number;
}

export interface LiveTraceStep {
  readonly stepIndex: number;
  readonly phase: LiveTracePhase;
  readonly modelId: string;
  readonly reasoningEffort?: string | null;
  readonly status: 'running' | 'completed' | 'failed';
  readonly reasoning: string;
  readonly reasoningTruncated?: boolean;
  readonly text: string;
  readonly textTruncated?: boolean;
  readonly replyText: string;
  readonly toolCalls: readonly LiveTraceToolCall[];
  readonly startedAtMs: number;
  readonly finishedAtMs?: number;
}

export interface LiveTraceTurn {
  readonly turnId: string;
  readonly entityId: string;
  readonly loopId: string;
  readonly loopKind: string;
  readonly loopLabel: string;
  readonly track: TraceTrack;
  readonly sourceKind: string;
  readonly triggerSummary: string;
  readonly modelId: string;
  readonly status: 'running' | 'completed' | 'failed' | 'aborted';
  readonly startedAtMs: number;
  readonly finishedAtMs?: number;
  readonly steps: readonly LiveTraceStep[];
  readonly replyText: string;
  readonly speeches: readonly LiveTraceSpeech[];
  readonly finalText?: string;
  readonly errorMessage?: string;
}

export type LiveTraceEvent =
  | { readonly type: 'turn-start'; readonly turn: LiveTraceTurn }
  | {
      readonly type: 'step-start';
      readonly entityId: string;
      readonly turnId: string;
      readonly step: LiveTraceStep;
    }
  | {
      readonly type: 'delta';
      readonly entityId: string;
      readonly turnId: string;
      readonly stepIndex: number;
      readonly kind: LiveTraceDeltaKind;
      readonly text: string;
    }
  | {
      readonly type: 'step-reset';
      readonly entityId: string;
      readonly turnId: string;
      readonly stepIndex: number;
    }
  | {
      readonly type: 'tool-start';
      readonly entityId: string;
      readonly turnId: string;
      readonly stepIndex: number;
      readonly toolCall: LiveTraceToolCall;
    }
  | {
      readonly type: 'tool-end';
      readonly entityId: string;
      readonly turnId: string;
      readonly stepIndex: number;
      readonly toolCall: LiveTraceToolCall;
    }
  | {
      readonly type: 'speech';
      readonly entityId: string;
      readonly turnId: string;
      readonly speech: LiveTraceSpeech;
    }
  | {
      readonly type: 'step-end';
      readonly entityId: string;
      readonly turnId: string;
      readonly stepIndex: number;
      readonly status: 'completed' | 'failed';
      readonly finishedAtMs: number;
      readonly reasoning?: string;
      readonly reasoningTruncated?: boolean;
      readonly text?: string;
      readonly textTruncated?: boolean;
    }
  | {
      readonly type: 'turn-end';
      readonly entityId: string;
      readonly turnId: string;
      readonly status: 'completed' | 'failed' | 'aborted';
      readonly finishedAtMs: number;
      readonly finalText?: string;
      readonly errorMessage?: string;
    };

export const LIVE_TRACE_MAX_TURNS_PER_ENTITY = 80;
export const LIVE_TRACE_STORAGE_SCHEMA_VERSION = 1;
export const LIVE_TRACE_FILENAME = 'live-traces.json';
export const LIVE_TRACE_MAX_REASONING_CHARS = 24_000;
export const LIVE_TRACE_MAX_TEXT_CHARS = 16_000;
export const LIVE_TRACE_MAX_REPLY_CHARS = 8_192;
export const LIVE_TRACE_MAX_TOOL_SUMMARY_CHARS = 1_200;
export const LIVE_TRACE_MAX_TRIGGER_CHARS = 240;
export const LIVE_TRACE_MAX_SPEECH_CHARS = 2_048;
export const LIVE_TRACE_FLUSH_INTERVAL_MS = 50;

const DATA_URI_IMAGE_RE = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]{32,}/g;
const BEARER_SECRET_RE = /\b(Bearer\s+)[A-Za-z0-9._-]{16,}\b/gi;
const API_KEY_TOKEN_RE = /\b(sk-(?:ant-|proj-|or-)?[A-Za-z0-9_-]{16,})\b/g;

function sanitizeTraceText(raw: string): string {
  if (raw === '') return '';
  return raw
    .replace(DATA_URI_IMAGE_RE, '[image]')
    .replace(BEARER_SECRET_RE, '$1[redacted]')
    .replace(API_KEY_TOKEN_RE, '[redacted]');
}

function clipChars(text: string, maxChars: number): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const chars = [...text];
  if (chars.length <= maxChars) return { text, truncated: false };
  return { text: chars.slice(0, maxChars).join(''), truncated: true };
}

export function summarizeTraceText(raw: string, maxChars: number): string {
  const clean = sanitizeTraceText(raw)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  const clipped = clipChars(clean, maxChars);
  return clipped.truncated ? `${clipped.text}…` : clipped.text;
}

export function summarizeToolPayload(payload: unknown, maxChars = LIVE_TRACE_MAX_TOOL_SUMMARY_CHARS): string {
  if (payload === undefined || payload === null) return '';
  if (typeof payload === 'string') {
    return summarizeTraceText(payload, maxChars);
  }
  try {
    const serialized = JSON.stringify(payload);
    if (typeof serialized !== 'string') return '';
    return summarizeTraceText(serialized, maxChars);
  } catch {
    return '[不可序列化数据]';
  }
}

/**
 * 从流式未闭合的 JSON 对象文本中提取指定顶层字符串字段（如 `ui_say` 的 `text`）的已到达前缀。
 *
 * 遇到尾部不完整转义（如末尾单个 `\` 或半截 `\u12`）时停在转义前，等下一个 chunk 到来再继续吐出，
 * 避免界面闪出乱码或原始转义符。
 */
export function extractPartialJsonStringField(rawJson: string, fieldName: string): string {
  if (rawJson === '') return '';
  const keyNeedle = `"${fieldName}"`;
  const keyIdx = rawJson.indexOf(keyNeedle);
  if (keyIdx < 0) return '';

  let pos = keyIdx + keyNeedle.length;
  while (pos < rawJson.length && /\s/.test(rawJson[pos] ?? '')) pos += 1;
  if (rawJson[pos] !== ':') return '';
  pos += 1;
  while (pos < rawJson.length && /\s/.test(rawJson[pos] ?? '')) pos += 1;
  if (rawJson[pos] !== '"') return '';
  pos += 1;

  let out = '';
  while (pos < rawJson.length) {
    const ch = rawJson[pos];
    if (ch === '"') break;
    if (ch === '\\') {
      if (pos + 1 >= rawJson.length) break;
      const esc = rawJson[pos + 1];
      switch (esc) {
        case '"':
          out += '"';
          pos += 2;
          break;
        case '\\':
          out += '\\';
          pos += 2;
          break;
        case '/':
          out += '/';
          pos += 2;
          break;
        case 'b':
          out += '\b';
          pos += 2;
          break;
        case 'f':
          out += '\f';
          pos += 2;
          break;
        case 'n':
          out += '\n';
          pos += 2;
          break;
        case 'r':
          out += '\r';
          pos += 2;
          break;
        case 't':
          out += '\t';
          pos += 2;
          break;
        case 'u': {
          if (pos + 6 > rawJson.length) return out;
          const hex = rawJson.slice(pos + 2, pos + 6);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += String.fromCharCode(Number.parseInt(hex, 16));
            pos += 6;
          } else {
            return out;
          }
          break;
        }
        default:
          out += esc ?? '';
          pos += 2;
          break;
      }
      continue;
    }
    out += ch ?? '';
    pos += 1;
  }
  return out;
}

/** 通用分轨规则（领域无关）：桌面聊天 / 世界活动 / 后台专项。 */
export function classifyTraceTrack(loopKind: string, sourceKind: string): TraceTrack {
  if (loopKind !== 'main') return 'subbrain';
  if (sourceKind === 'ui-user') return 'chat';
  return 'world';
}

/** 通用可读循环标签（优先使用插件/调用方声明的 displayName）。 */
export function resolveLoopLabel(input: {
  readonly loopKind: string;
  readonly sourceKind: string;
  readonly displayName?: string;
}): string {
  const custom = typeof input.displayName === 'string' ? input.displayName.trim() : '';
  if (custom !== '') return summarizeTraceText(custom, 32);
  if (input.loopKind === 'main') {
    if (input.sourceKind === 'ui-user') return '桌面对话';
    if (input.sourceKind === 'external') return '世界对话';
    if (input.sourceKind === 'peer') return '伙伴互动';
    if (input.sourceKind === 'schedule') return '自发念头';
    if (input.sourceKind === 'observation') return '世界自主行动';
    return '世界活动';
  }
  if (input.loopKind === 'reflection') return '自我复盘';
  if (input.loopKind === 'memory-distill') return '记忆提炼';
  return summarizeTraceText(input.loopKind, 32) || '后台思考';
}

interface MutableToolCall {
  readonly callId: string;
  readonly name: string;
  status: 'running' | 'ok' | 'error';
  readonly argsSummary: string;
  resultSummary?: string;
  errorMessage?: string;
  images?: LiveTraceImageRef[];
  readonly startedAtMs: number;
  finishedAtMs?: number;
  durationMs?: number;
}

interface MutableStep {
  readonly stepIndex: number;
  readonly phase: LiveTracePhase;
  readonly modelId: string;
  readonly reasoningEffort: string | null;
  status: 'running' | 'completed' | 'failed';
  reasoning: string;
  reasoningTruncated: boolean;
  text: string;
  textTruncated: boolean;
  replyText: string;
  readonly toolCalls: MutableToolCall[];
  readonly startedAtMs: number;
  finishedAtMs?: number;
}

interface MutableTurn {
  readonly turnId: string;
  readonly entityId: string;
  readonly loopId: string;
  readonly loopKind: string;
  readonly loopLabel: string;
  readonly track: TraceTrack;
  readonly sourceKind: string;
  readonly triggerSummary: string;
  readonly modelId: string;
  status: 'running' | 'completed' | 'failed' | 'aborted';
  readonly startedAtMs: number;
  finishedAtMs?: number;
  readonly steps: MutableStep[];
  replyText: string;
  readonly speeches: LiveTraceSpeech[];
  finalText?: string;
  errorMessage?: string;
}

interface PendingDeltaBucket {
  readonly entityId: string;
  readonly turnId: string;
  readonly stepIndex: number;
  readonly kind: LiveTraceDeltaKind;
  text: string;
}

function snapshotToolCall(tc: MutableToolCall): LiveTraceToolCall {
  return {
    callId: tc.callId,
    name: tc.name,
    status: tc.status,
    argsSummary: tc.argsSummary,
    ...(tc.resultSummary !== undefined ? { resultSummary: tc.resultSummary } : {}),
    ...(tc.errorMessage !== undefined ? { errorMessage: tc.errorMessage } : {}),
    ...(tc.images !== undefined && tc.images.length > 0
      ? { images: tc.images.map((img) => ({ ...img })) }
      : {}),
    startedAtMs: tc.startedAtMs,
    ...(tc.finishedAtMs !== undefined ? { finishedAtMs: tc.finishedAtMs } : {}),
    ...(tc.durationMs !== undefined ? { durationMs: tc.durationMs } : {}),
  };
}

function snapshotStep(step: MutableStep): LiveTraceStep {
  return {
    stepIndex: step.stepIndex,
    phase: step.phase,
    modelId: step.modelId,
    ...(step.reasoningEffort !== null ? { reasoningEffort: step.reasoningEffort } : {}),
    status: step.status,
    reasoning: step.reasoning,
    ...(step.reasoningTruncated ? { reasoningTruncated: true } : {}),
    text: step.text,
    ...(step.textTruncated ? { textTruncated: true } : {}),
    replyText: step.replyText,
    toolCalls: step.toolCalls.map(snapshotToolCall),
    startedAtMs: step.startedAtMs,
    ...(step.finishedAtMs !== undefined ? { finishedAtMs: step.finishedAtMs } : {}),
  };
}

function snapshotTurn(turn: MutableTurn): LiveTraceTurn {
  return {
    turnId: turn.turnId,
    entityId: turn.entityId,
    loopId: turn.loopId,
    loopKind: turn.loopKind,
    loopLabel: turn.loopLabel,
    track: turn.track,
    sourceKind: turn.sourceKind,
    triggerSummary: turn.triggerSummary,
    modelId: turn.modelId,
    status: turn.status,
    startedAtMs: turn.startedAtMs,
    ...(turn.finishedAtMs !== undefined ? { finishedAtMs: turn.finishedAtMs } : {}),
    steps: turn.steps.map(snapshotStep),
    replyText: turn.replyText,
    speeches: turn.speeches.map((s) => ({ ...s })),
    ...(turn.finalText !== undefined ? { finalText: turn.finalText } : {}),
    ...(turn.errorMessage !== undefined ? { errorMessage: turn.errorMessage } : {}),
  };
}

function parseFiniteNonNegativeMs(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

function parsePersistedToolCall(raw: unknown, fallbackFinishedMs: number, turnOk: boolean): MutableToolCall | null {
  if (!isPlainObject(raw)) return null;
  const callId = typeof raw['callId'] === 'string' ? raw['callId'].trim() : '';
  const name = typeof raw['name'] === 'string' ? raw['name'].trim() : '';
  if (callId === '' || name === '') return null;
  const startedAtMs = parseFiniteNonNegativeMs(raw['startedAtMs'], fallbackFinishedMs);
  const finishedAtMs = parseFiniteNonNegativeMs(raw['finishedAtMs'], fallbackFinishedMs);
  const statusRaw = raw['status'];
  const status: 'ok' | 'error' =
    statusRaw === 'ok' ? 'ok' : statusRaw === 'error' ? 'error' : turnOk ? 'ok' : 'error';
  const argsSummary =
    typeof raw['argsSummary'] === 'string'
      ? summarizeTraceText(raw['argsSummary'], LIVE_TRACE_MAX_TOOL_SUMMARY_CHARS)
      : '';
  const durationMs =
    typeof raw['durationMs'] === 'number' && Number.isFinite(raw['durationMs']) && raw['durationMs'] >= 0
      ? Math.floor(raw['durationMs'])
      : Math.max(0, finishedAtMs - startedAtMs);
  const out: MutableToolCall = {
    callId,
    name,
    status,
    argsSummary,
    startedAtMs,
    finishedAtMs,
    durationMs,
  };
  if (typeof raw['resultSummary'] === 'string' && raw['resultSummary'].trim() !== '') {
    out.resultSummary = summarizeTraceText(raw['resultSummary'], LIVE_TRACE_MAX_TOOL_SUMMARY_CHARS);
  }
  if (typeof raw['errorMessage'] === 'string' && raw['errorMessage'].trim() !== '') {
    out.errorMessage = summarizeTraceText(raw['errorMessage'], LIVE_TRACE_MAX_TOOL_SUMMARY_CHARS);
  }
  if (Array.isArray(raw['images'])) {
    const parsedImages: LiveTraceImageRef[] = [];
    for (const item of raw['images'].slice(0, 4)) {
      if (!isPlainObject(item)) continue;
      const imageId = typeof item['imageId'] === 'string' ? item['imageId'].trim() : '';
      const mimeType = item['mimeType'];
      if (
        !isValidTraceImageId(imageId) ||
        (mimeType !== 'image/png' && mimeType !== 'image/jpeg' && mimeType !== 'image/webp')
      ) {
        continue;
      }
      const altText =
        typeof item['altText'] === 'string' && item['altText'].trim() !== ''
          ? summarizeTraceText(item['altText'], 200)
          : undefined;
      parsedImages.push({
        imageId,
        mimeType,
        ...(altText !== undefined ? { altText } : {}),
      });
    }
    if (parsedImages.length > 0) {
      out.images = parsedImages;
    }
  }
  return out;
}

function parsePersistedStep(raw: unknown, fallbackFinishedMs: number, turnOk: boolean): MutableStep | null {
  if (!isPlainObject(raw)) return null;
  const stepIndexRaw = raw['stepIndex'];
  if (typeof stepIndexRaw !== 'number' || !Number.isInteger(stepIndexRaw) || stepIndexRaw < 0) {
    return null;
  }
  const phaseRaw = raw['phase'];
  const phase: LiveTracePhase =
    phaseRaw === 'wrap-up' || phaseRaw === 'distill' ? phaseRaw : 'step';
  const modelId = typeof raw['modelId'] === 'string' ? raw['modelId'].trim() : '';
  const reasoningEffort =
    typeof raw['reasoningEffort'] === 'string' && raw['reasoningEffort'].trim() !== ''
      ? raw['reasoningEffort'].trim()
      : null;
  const statusRaw = raw['status'];
  const status: 'completed' | 'failed' =
    statusRaw === 'completed' ? 'completed' : statusRaw === 'failed' ? 'failed' : turnOk ? 'completed' : 'failed';
  const startedAtMs = parseFiniteNonNegativeMs(raw['startedAtMs'], fallbackFinishedMs);
  const finishedAtMs = parseFiniteNonNegativeMs(raw['finishedAtMs'], fallbackFinishedMs);

  const reasoningClipped = clipChars(
    sanitizeTraceText(typeof raw['reasoning'] === 'string' ? raw['reasoning'] : ''),
    LIVE_TRACE_MAX_REASONING_CHARS,
  );
  const textClipped = clipChars(
    sanitizeTraceText(typeof raw['text'] === 'string' ? raw['text'] : ''),
    LIVE_TRACE_MAX_TEXT_CHARS,
  );
  const replyClipped = clipChars(
    sanitizeTraceText(typeof raw['replyText'] === 'string' ? raw['replyText'] : ''),
    LIVE_TRACE_MAX_REPLY_CHARS,
  );

  const toolCalls: MutableToolCall[] = [];
  if (Array.isArray(raw['toolCalls'])) {
    const capped = raw['toolCalls'].slice(0, 64);
    for (const item of capped) {
      const tc = parsePersistedToolCall(item, finishedAtMs, status === 'completed');
      if (tc !== null) toolCalls.push(tc);
    }
  }

  return {
    stepIndex: stepIndexRaw,
    phase,
    modelId,
    reasoningEffort,
    status,
    reasoning: reasoningClipped.text,
    reasoningTruncated: reasoningClipped.truncated || raw['reasoningTruncated'] === true,
    text: textClipped.text,
    textTruncated: textClipped.truncated || raw['textTruncated'] === true,
    replyText: replyClipped.text,
    toolCalls,
    startedAtMs,
    finishedAtMs,
  };
}

function parsePersistedTurn(raw: unknown, expectedEntityId: string): MutableTurn | null {
  if (!isPlainObject(raw)) return null;
  const turnId = typeof raw['turnId'] === 'string' ? raw['turnId'].trim() : '';
  const entityId = typeof raw['entityId'] === 'string' ? raw['entityId'].trim() : '';
  if (turnId === '' || entityId !== expectedEntityId) return null;

  const loopId = typeof raw['loopId'] === 'string' ? raw['loopId'].trim() : 'main';
  const loopKind = typeof raw['loopKind'] === 'string' && raw['loopKind'].trim() !== ''
    ? raw['loopKind'].trim()
    : 'main';
  const sourceKind = typeof raw['sourceKind'] === 'string' ? raw['sourceKind'].trim() : '';
  const trackRaw = raw['track'];
  const track: TraceTrack =
    trackRaw === 'chat' || trackRaw === 'world' || trackRaw === 'subbrain'
      ? trackRaw
      : classifyTraceTrack(loopKind, sourceKind);
  const loopLabelRaw = typeof raw['loopLabel'] === 'string' ? raw['loopLabel'].trim() : '';
  const loopLabel =
    loopLabelRaw !== ''
      ? summarizeTraceText(loopLabelRaw, 32)
      : resolveLoopLabel({ loopKind, sourceKind });
  const triggerSummary =
    typeof raw['triggerSummary'] === 'string'
      ? summarizeTraceText(raw['triggerSummary'], LIVE_TRACE_MAX_TRIGGER_CHARS)
      : '';
  const modelId = typeof raw['modelId'] === 'string' ? raw['modelId'].trim() : '';
  // 持久化的历史回合绝不会是仍在运行态；任何遗留 running 统一归一化为 aborted，避免重启后出现卡死微调器
  const statusRaw = raw['status'];
  const status: 'completed' | 'failed' | 'aborted' =
    statusRaw === 'completed' || statusRaw === 'failed' || statusRaw === 'aborted'
      ? statusRaw
      : 'aborted';
  const startedAtMs = parseFiniteNonNegativeMs(raw['startedAtMs'], 0);
  if (startedAtMs === 0) return null;
  const finishedAtMs = parseFiniteNonNegativeMs(raw['finishedAtMs'], startedAtMs);

  const steps: MutableStep[] = [];
  if (Array.isArray(raw['steps'])) {
    const capped = raw['steps'].slice(0, 64);
    for (const item of capped) {
      const step = parsePersistedStep(item, finishedAtMs, status === 'completed');
      if (step !== null) steps.push(step);
    }
  }
  steps.sort((a, b) => a.stepIndex - b.stepIndex);

  const speeches: LiveTraceSpeech[] = [];
  if (Array.isArray(raw['speeches'])) {
    const capped = raw['speeches'].slice(0, 64);
    for (const item of capped) {
      if (!isPlainObject(item)) continue;
      const channel = typeof item['channel'] === 'string' ? item['channel'].trim() : '';
      const text =
        typeof item['text'] === 'string'
          ? summarizeTraceText(item['text'], LIVE_TRACE_MAX_SPEECH_CHARS)
          : '';
      if (channel === '' || text === '') continue;
      speeches.push({
        channel,
        text,
        recordedAtMs: parseFiniteNonNegativeMs(item['recordedAtMs'], finishedAtMs),
      });
    }
  }

  const replyText = clipChars(
    sanitizeTraceText(typeof raw['replyText'] === 'string' ? raw['replyText'] : ''),
    LIVE_TRACE_MAX_REPLY_CHARS,
  ).text;

  const turn: MutableTurn = {
    turnId,
    entityId,
    loopId: loopId || 'main',
    loopKind,
    loopLabel,
    track,
    sourceKind,
    triggerSummary,
    modelId,
    status,
    startedAtMs,
    finishedAtMs,
    steps,
    replyText,
    speeches,
  };
  if (typeof raw['finalText'] === 'string' && raw['finalText'].trim() !== '') {
    turn.finalText = clipChars(sanitizeTraceText(raw['finalText'].trim()), LIVE_TRACE_MAX_REPLY_CHARS).text;
  }
  if (typeof raw['errorMessage'] === 'string' && raw['errorMessage'].trim() !== '') {
    turn.errorMessage = summarizeTraceText(raw['errorMessage'], LIVE_TRACE_MAX_TOOL_SUMMARY_CHARS);
  }
  return turn;
}

export interface LiveTraceHubOptions {
  readonly maxTurnsPerEntity?: number;
  readonly flushIntervalMs?: number;
  /** 可选数据目录：配置后按实体落盘至 `<dataDir>/entities/<entityId>/live-traces.json` 并在启动期恢复。 */
  readonly dataDir?: string;
  /**
   * 落盘前实体存在性守卫：返回 `false` 时绝不 `mkdir` 或写文件，
   * 防止彻底删除（`purge`）后的迟到收尾把实体目录重新建回僵尸目录。
   */
  readonly canPersistEntity?: (entityId: string) => boolean;
}

export class LiveTraceHub {
  readonly #maxTurnsPerEntity: number;
  readonly #flushIntervalMs: number;
  readonly #dataDir: string | null;
  readonly #canPersistEntity: ((entityId: string) => boolean) | undefined;
  readonly #byEntity = new Map<string, MutableTurn[]>();
  readonly #turnLookup = new Map<string, MutableTurn>();
  readonly #listeners = new Set<(event: LiveTraceEvent) => void>();
  readonly #pendingDeltas = new Map<string, PendingDeltaBucket>();
  readonly #hydratedEntities = new Set<string>();
  readonly #hydratingEntities = new Map<string, Promise<number>>();
  readonly #persistDesired = new Map<string, 'write' | 'delete'>();
  readonly #persistChains = new Map<string, Promise<void>>();
  #flushTimer: NodeJS.Timeout | null = null;
  #disposed = false;

  static traceFilePath(dataDir: string, entityId: string): string {
    return join(dataDir, 'entities', entityId, LIVE_TRACE_FILENAME);
  }

  constructor(options: LiveTraceHubOptions = {}) {
    this.#maxTurnsPerEntity =
      options.maxTurnsPerEntity !== undefined && options.maxTurnsPerEntity > 0
        ? Math.floor(options.maxTurnsPerEntity)
        : LIVE_TRACE_MAX_TURNS_PER_ENTITY;
    this.#flushIntervalMs =
      options.flushIntervalMs !== undefined && options.flushIntervalMs >= 0
        ? Math.floor(options.flushIntervalMs)
        : LIVE_TRACE_FLUSH_INTERVAL_MS;
    this.#dataDir =
      typeof options.dataDir === 'string' && options.dataDir.trim() !== ''
        ? options.dataDir
        : null;
    this.#canPersistEntity = options.canPersistEntity;
  }

  /**
   * 从磁盘恢复单个实体的持久化思考历史（幂等、fail-open，缺失或损坏文件绝不阻断内核启动）。
   */
  async hydrateEntity(entityId: string): Promise<number> {
    if (this.#disposed || this.#dataDir === null) return 0;
    if (this.#hydratedEntities.has(entityId)) return 0;
    const inflight = this.#hydratingEntities.get(entityId);
    if (inflight !== undefined) return inflight;

    const task = (async (): Promise<number> => {
      if (this.#dataDir === null || this.#disposed) return 0;
      const filePath = LiveTraceHub.traceFilePath(this.#dataDir, entityId);
      let rawText: string;
      try {
        rawText = await readFile(filePath, 'utf8');
      } catch {
        this.#hydratedEntities.add(entityId);
        return 0;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        this.#hydratedEntities.add(entityId);
        return 0;
      }
      if (!isPlainObject(parsed)) {
        this.#hydratedEntities.add(entityId);
        return 0;
      }
      if (parsed['schemaVersion'] !== LIVE_TRACE_STORAGE_SCHEMA_VERSION) {
        this.#hydratedEntities.add(entityId);
        return 0;
      }
      if (!Array.isArray(parsed['turns'])) {
        this.#hydratedEntities.add(entityId);
        return 0;
      }

      let loaded = 0;
      let list = this.#byEntity.get(entityId);
      for (const item of parsed['turns']) {
        const turn = parsePersistedTurn(item, entityId);
        if (turn === null) continue;
        const key = this.#turnKey(entityId, turn.turnId);
        if (this.#turnLookup.has(key)) continue;
        if (list === undefined) {
          list = [];
          this.#byEntity.set(entityId, list);
        }
        list.push(turn);
        this.#turnLookup.set(key, turn);
        loaded += 1;
      }
      if (list !== undefined && loaded > 0) {
        list.sort((a, b) => a.startedAtMs - b.startedAtMs);
        this.#evictOverflow(entityId, list);
      }
      this.#hydratedEntities.add(entityId);
      return loaded;
    })().finally(() => {
      this.#hydratingEntities.delete(entityId);
    });

    this.#hydratingEntities.set(entityId, task);
    return task;
  }

  /** 并行恢复一批已注册实体的思考历史（启动期调用，fail-open）。 */
  async hydrateEntities(entityIds: readonly string[]): Promise<void> {
    if (this.#disposed || this.#dataDir === null || entityIds.length === 0) return;
    await Promise.all(entityIds.map((id) => this.hydrateEntity(id)));
  }

  /** 等待单个实体挂起的落盘任务完成（用于彻底删除实体前避免 Windows 文件锁竞争）。 */
  async flushEntityPersistence(entityId: string): Promise<void> {
    while (this.#persistChains.has(entityId)) {
      const chain = this.#persistChains.get(entityId);
      if (chain !== undefined) await chain;
    }
  }

  /** 等待所有实体挂起的落盘任务完成（内核停机前调用，确保最后一轮思考安全落盘）。 */
  async flushPersistence(): Promise<void> {
    while (this.#persistChains.size > 0) {
      await Promise.all([...this.#persistChains.values()]);
    }
  }

  subscribe(listener: (event: LiveTraceEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  recentTurns(entityId: string, limit = this.#maxTurnsPerEntity): readonly LiveTraceTurn[] {
    const list = this.#byEntity.get(entityId);
    if (list === undefined || list.length === 0) return [];
    const safeLimit = Math.max(1, Math.min(Math.floor(limit), this.#maxTurnsPerEntity));
    const slice = list.length > safeLimit ? list.slice(list.length - safeLimit) : list;
    return slice.map(snapshotTurn);
  }

  clearEntity(entityId: string): void {
    this.#flushDeltasForTurnPrefix(entityId, null, true);
    const list = this.#byEntity.get(entityId);
    if (list !== undefined) {
      for (const turn of list) {
        this.#turnLookup.delete(this.#turnKey(entityId, turn.turnId));
      }
      this.#byEntity.delete(entityId);
    }
    this.#hydratedEntities.delete(entityId);
    if (this.#dataDir !== null) {
      if (this.#canPersistEntity !== undefined && !this.#canPersistEntity(entityId)) {
        // 实体已被彻底删除：取消挂起写入且不触碰文件系统
        this.#persistDesired.delete(entityId);
      } else {
        this.#persistDesired.set(entityId, 'delete');
        this.#ensurePersistPump(entityId);
      }
    }
  }

  startTurn(input: {
    readonly turnId: string;
    readonly entityId: string;
    readonly loopId: string;
    readonly loopKind: string;
    readonly displayName?: string;
    readonly sourceKind: string;
    readonly triggerSummary: string;
    readonly modelId: string;
    readonly startedAtMs?: number;
  }): void {
    if (this.#disposed) return;
    const key = this.#turnKey(input.entityId, input.turnId);
    if (this.#turnLookup.has(key)) return;

    const track = classifyTraceTrack(input.loopKind, input.sourceKind);
    const loopLabel = resolveLoopLabel({
      loopKind: input.loopKind,
      sourceKind: input.sourceKind,
      ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
    });

    const turn: MutableTurn = {
      turnId: input.turnId,
      entityId: input.entityId,
      loopId: input.loopId,
      loopKind: input.loopKind,
      loopLabel,
      track,
      sourceKind: input.sourceKind,
      triggerSummary: summarizeTraceText(input.triggerSummary, LIVE_TRACE_MAX_TRIGGER_CHARS),
      modelId: input.modelId,
      status: 'running',
      startedAtMs: input.startedAtMs ?? Date.now(),
      steps: [],
      replyText: '',
      speeches: [],
    };

    let list = this.#byEntity.get(input.entityId);
    if (list === undefined) {
      list = [];
      this.#byEntity.set(input.entityId, list);
    }
    list.push(turn);
    this.#turnLookup.set(key, turn);
    this.#evictOverflow(input.entityId, list);

    this.#emit({ type: 'turn-start', turn: snapshotTurn(turn) });
  }

  startStep(input: {
    readonly entityId: string;
    readonly turnId: string;
    readonly stepIndex: number;
    readonly phase: LiveTracePhase;
    readonly modelId: string;
    readonly reasoningEffort?: string | null;
    readonly startedAtMs?: number;
  }): void {
    if (this.#disposed) return;
    const turn = this.#turnLookup.get(this.#turnKey(input.entityId, input.turnId));
    if (turn === undefined) return;
    this.#flushDeltasForTurnPrefix(input.entityId, input.turnId, false);

    const existing = turn.steps.find((s) => s.stepIndex === input.stepIndex);
    if (existing !== undefined) return;

    const step: MutableStep = {
      stepIndex: input.stepIndex,
      phase: input.phase,
      modelId: input.modelId,
      reasoningEffort: input.reasoningEffort ?? null,
      status: 'running',
      reasoning: '',
      reasoningTruncated: false,
      text: '',
      textTruncated: false,
      replyText: '',
      toolCalls: [],
      startedAtMs: input.startedAtMs ?? Date.now(),
    };
    turn.steps.push(step);
    this.#emit({
      type: 'step-start',
      entityId: input.entityId,
      turnId: input.turnId,
      step: snapshotStep(step),
    });
  }

  pushDelta(
    entityId: string,
    turnId: string,
    stepIndex: number,
    kind: LiveTraceDeltaKind,
    rawChunk: string,
  ): void {
    if (this.#disposed || rawChunk === '') return;
    const turn = this.#turnLookup.get(this.#turnKey(entityId, turnId));
    if (turn === undefined) return;
    const step = turn.steps.find((s) => s.stepIndex === stepIndex);
    if (step === undefined) return;

    const chunk = sanitizeTraceText(rawChunk);
    if (chunk === '') return;

    let emittedChunk = '';
    if (kind === 'reasoning') {
      if (step.reasoningTruncated) return;
      const next = clipChars(step.reasoning + chunk, LIVE_TRACE_MAX_REASONING_CHARS);
      emittedChunk = next.text.slice(step.reasoning.length);
      step.reasoning = next.text;
      if (next.truncated) step.reasoningTruncated = true;
    } else if (kind === 'text') {
      if (step.textTruncated) return;
      const next = clipChars(step.text + chunk, LIVE_TRACE_MAX_TEXT_CHARS);
      emittedChunk = next.text.slice(step.text.length);
      step.text = next.text;
      if (next.truncated) step.textTruncated = true;
    } else {
      const nextStep = clipChars(step.replyText + chunk, LIVE_TRACE_MAX_REPLY_CHARS);
      emittedChunk = nextStep.text.slice(step.replyText.length);
      step.replyText = nextStep.text;
      if (emittedChunk !== '') {
        const nextTurn = clipChars(turn.replyText + emittedChunk, LIVE_TRACE_MAX_REPLY_CHARS);
        turn.replyText = nextTurn.text;
      }
    }

    if (emittedChunk === '') return;

    if (this.#flushIntervalMs === 0) {
      this.#emit({
        type: 'delta',
        entityId,
        turnId,
        stepIndex,
        kind,
        text: emittedChunk,
      });
      return;
    }

    const bucketKey = `${entityId}\0${turnId}\0${String(stepIndex)}\0${kind}`;
    const existing = this.#pendingDeltas.get(bucketKey);
    if (existing !== undefined) {
      existing.text += emittedChunk;
    } else {
      this.#pendingDeltas.set(bucketKey, {
        entityId,
        turnId,
        stepIndex,
        kind,
        text: emittedChunk,
      });
    }
    this.#scheduleFlush();
  }

  resetStep(entityId: string, turnId: string, stepIndex: number): void {
    if (this.#disposed) return;
    const turn = this.#turnLookup.get(this.#turnKey(entityId, turnId));
    if (turn === undefined) return;
    const step = turn.steps.find((s) => s.stepIndex === stepIndex);
    if (step === undefined) return;

    this.#flushDeltasForTurnPrefix(entityId, turnId, true);
    if (step.replyText !== '' && turn.replyText.endsWith(step.replyText)) {
      turn.replyText = turn.replyText.slice(0, turn.replyText.length - step.replyText.length);
    }
    step.reasoning = '';
    step.reasoningTruncated = false;
    step.text = '';
    step.textTruncated = false;
    step.replyText = '';

    this.#emit({
      type: 'step-reset',
      entityId,
      turnId,
      stepIndex,
    });
  }

  startTool(input: {
    readonly entityId: string;
    readonly turnId: string;
    readonly stepIndex: number;
    readonly callId: string;
    readonly name: string;
    readonly argsSummary: string;
    readonly startedAtMs?: number;
  }): void {
    if (this.#disposed) return;
    const turn = this.#turnLookup.get(this.#turnKey(input.entityId, input.turnId));
    if (turn === undefined) return;
    const step = turn.steps.find((s) => s.stepIndex === input.stepIndex);
    if (step === undefined) return;
    this.#flushDeltasForTurnPrefix(input.entityId, input.turnId, false);

    const tc: MutableToolCall = {
      callId: input.callId,
      name: input.name,
      status: 'running',
      argsSummary: summarizeTraceText(input.argsSummary, LIVE_TRACE_MAX_TOOL_SUMMARY_CHARS),
      startedAtMs: input.startedAtMs ?? Date.now(),
    };
    step.toolCalls.push(tc);
    this.#emit({
      type: 'tool-start',
      entityId: input.entityId,
      turnId: input.turnId,
      stepIndex: input.stepIndex,
      toolCall: snapshotToolCall(tc),
    });
  }

  endTool(input: {
    readonly entityId: string;
    readonly turnId: string;
    readonly stepIndex: number;
    readonly callId: string;
    readonly ok: boolean;
    readonly resultSummary?: string;
    readonly errorMessage?: string;
    readonly attachedImages?: readonly {
      readonly mimeType: string;
      readonly base64: string;
      readonly altText?: string;
    }[];
    readonly finishedAtMs?: number;
  }): void {
    if (this.#disposed) return;
    const turn = this.#turnLookup.get(this.#turnKey(input.entityId, input.turnId));
    if (turn === undefined) return;
    const step = turn.steps.find((s) => s.stepIndex === input.stepIndex);
    if (step === undefined) return;
    const tc = step.toolCalls.find((item) => item.callId === input.callId);
    if (tc === undefined) return;

    this.#flushDeltasForTurnPrefix(input.entityId, input.turnId, false);
    const finishedAtMs = input.finishedAtMs ?? Date.now();
    tc.status = input.ok ? 'ok' : 'error';
    tc.finishedAtMs = finishedAtMs;
    tc.durationMs = Math.max(0, finishedAtMs - tc.startedAtMs);
    if (input.resultSummary !== undefined && input.resultSummary !== '') {
      tc.resultSummary = summarizeTraceText(input.resultSummary, LIVE_TRACE_MAX_TOOL_SUMMARY_CHARS);
    }
    if (input.errorMessage !== undefined && input.errorMessage !== '') {
      tc.errorMessage = summarizeTraceText(input.errorMessage, LIVE_TRACE_MAX_TOOL_SUMMARY_CHARS);
    }
    if (
      this.#dataDir !== null &&
      Array.isArray(input.attachedImages) &&
      input.attachedImages.length > 0 &&
      (this.#canPersistEntity === undefined || this.#canPersistEntity(input.entityId))
    ) {
      const refs: LiveTraceImageRef[] = [];
      const dataDir = this.#dataDir;
      for (const rawImg of input.attachedImages.slice(0, 4)) {
        if (typeof rawImg.base64 !== 'string' || rawImg.base64.length === 0) continue;
        try {
          const bytes = Buffer.from(rawImg.base64, 'base64');
          if (bytes.byteLength === 0 || bytes.byteLength > TRACE_IMAGE_MAX_BYTES) continue;
          const mime = detectTraceImageMime(bytes);
          if (mime === null) continue;
          const imageId = generateTraceImageId();
          const altText =
            typeof rawImg.altText === 'string' && rawImg.altText.trim() !== ''
              ? summarizeTraceText(rawImg.altText, 200)
              : undefined;
          refs.push({
            imageId,
            mimeType: mime,
            ...(altText !== undefined ? { altText } : {}),
          });
          void saveTraceImage(dataDir, input.entityId, imageId, bytes).catch(() => undefined);
        } catch {
          /* ignore malformed base64 */
        }
      }
      if (refs.length > 0) {
        tc.images = refs;
      }
    }

    this.#emit({
      type: 'tool-end',
      entityId: input.entityId,
      turnId: input.turnId,
      stepIndex: input.stepIndex,
      toolCall: snapshotToolCall(tc),
    });
  }

  recordSpeech(entityId: string, turnId: string, speech: LiveTraceSpeech): void {
    if (this.#disposed) return;
    const turn = this.#turnLookup.get(this.#turnKey(entityId, turnId));
    if (turn === undefined) return;
    const text = summarizeTraceText(speech.text, LIVE_TRACE_MAX_SPEECH_CHARS);
    if (text === '') return;

    this.#flushDeltasForTurnPrefix(entityId, turnId, false);
    const entry: LiveTraceSpeech = {
      channel: speech.channel,
      text,
      recordedAtMs: speech.recordedAtMs,
    };
    turn.speeches.push(entry);
    this.#emit({
      type: 'speech',
      entityId,
      turnId,
      speech: entry,
    });
  }

  endStep(input: {
    readonly entityId: string;
    readonly turnId: string;
    readonly stepIndex: number;
    readonly status: 'completed' | 'failed';
    readonly finishedAtMs?: number;
    readonly reasoning?: string | null;
    readonly text?: string | null;
  }): void {
    if (this.#disposed) return;
    const turn = this.#turnLookup.get(this.#turnKey(input.entityId, input.turnId));
    if (turn === undefined) return;
    const step = turn.steps.find((s) => s.stepIndex === input.stepIndex);
    if (step === undefined) return;

    this.#flushDeltasForTurnPrefix(input.entityId, input.turnId, false);
    step.status = input.status;
    step.finishedAtMs = input.finishedAtMs ?? Date.now();

    // 若协议不支持增量回调（或 `<think>` 兜底在流结束时才提取出推理），补齐最终快照。
    let syncedReasoning: string | undefined;
    if (
      step.reasoning === '' &&
      typeof input.reasoning === 'string' &&
      input.reasoning !== ''
    ) {
      const clipped = clipChars(sanitizeTraceText(input.reasoning), LIVE_TRACE_MAX_REASONING_CHARS);
      step.reasoning = clipped.text;
      step.reasoningTruncated = clipped.truncated;
      syncedReasoning = clipped.text;
    }
    let syncedText: string | undefined;
    if (step.text === '' && typeof input.text === 'string' && input.text !== '') {
      const clipped = clipChars(sanitizeTraceText(input.text), LIVE_TRACE_MAX_TEXT_CHARS);
      step.text = clipped.text;
      step.textTruncated = clipped.truncated;
      syncedText = clipped.text;
    }

    this.#emit({
      type: 'step-end',
      entityId: input.entityId,
      turnId: input.turnId,
      stepIndex: input.stepIndex,
      status: step.status,
      finishedAtMs: step.finishedAtMs,
      ...(syncedReasoning !== undefined ? { reasoning: syncedReasoning } : {}),
      ...(syncedReasoning !== undefined && step.reasoningTruncated
        ? { reasoningTruncated: true }
        : {}),
      ...(syncedText !== undefined ? { text: syncedText } : {}),
      ...(syncedText !== undefined && step.textTruncated ? { textTruncated: true } : {}),
    });
  }

  endTurn(input: {
    readonly entityId: string;
    readonly turnId: string;
    readonly status: 'completed' | 'failed' | 'aborted';
    readonly finishedAtMs?: number;
    readonly finalText?: string | null;
    readonly errorMessage?: string | null;
  }): void {
    if (this.#disposed) return;
    const turn = this.#turnLookup.get(this.#turnKey(input.entityId, input.turnId));
    if (turn === undefined) return;
    if (turn.status !== 'running') return;

    this.#flushDeltasForTurnPrefix(input.entityId, input.turnId, false);
    const finishedAtMs = input.finishedAtMs ?? Date.now();
    turn.status = input.status;
    turn.finishedAtMs = finishedAtMs;

    // 兜底把未显式收口的 step/tool 标为结束，绝不让前端卡在「执行中」。
    for (const step of turn.steps) {
      if (step.status === 'running') {
        step.status = input.status === 'completed' ? 'completed' : 'failed';
        step.finishedAtMs = finishedAtMs;
      }
      for (const tc of step.toolCalls) {
        if (tc.status === 'running') {
          tc.status = input.status === 'completed' ? 'ok' : 'error';
          tc.finishedAtMs = finishedAtMs;
          tc.durationMs = Math.max(0, finishedAtMs - tc.startedAtMs);
        }
      }
    }

    if (typeof input.finalText === 'string' && input.finalText.trim() !== '') {
      const clipped = clipChars(sanitizeTraceText(input.finalText.trim()), LIVE_TRACE_MAX_REPLY_CHARS);
      turn.finalText = clipped.text;
    }
    if (typeof input.errorMessage === 'string' && input.errorMessage.trim() !== '') {
      turn.errorMessage = summarizeTraceText(input.errorMessage, LIVE_TRACE_MAX_TOOL_SUMMARY_CHARS);
    }

    this.#emit({
      type: 'turn-end',
      entityId: input.entityId,
      turnId: input.turnId,
      status: turn.status,
      finishedAtMs,
      ...(turn.finalText !== undefined ? { finalText: turn.finalText } : {}),
      ...(turn.errorMessage !== undefined ? { errorMessage: turn.errorMessage } : {}),
    });

    const list = this.#byEntity.get(input.entityId);
    if (list !== undefined) {
      this.#evictOverflow(input.entityId, list);
    }
    this.#schedulePersist(input.entityId);
  }

  flush(): void {
    if (this.#flushTimer !== null) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = null;
    }
    if (this.#pendingDeltas.size === 0) return;
    const buckets = [...this.#pendingDeltas.values()];
    this.#pendingDeltas.clear();
    for (const bucket of buckets) {
      if (bucket.text === '') continue;
      this.#emit({
        type: 'delta',
        entityId: bucket.entityId,
        turnId: bucket.turnId,
        stepIndex: bucket.stepIndex,
        kind: bucket.kind,
        text: bucket.text,
      });
    }
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#flushTimer !== null) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = null;
    }
    this.#pendingDeltas.clear();
    this.#listeners.clear();
  }

  #turnKey(entityId: string, turnId: string): string {
    return `${entityId}\0${turnId}`;
  }

  #scheduleFlush(): void {
    if (this.#flushTimer !== null) return;
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = null;
      this.flush();
    }, this.#flushIntervalMs);
    this.#flushTimer.unref?.();
  }

  #flushDeltasForTurnPrefix(entityId: string, turnId: string | null, dropOnly: boolean): void {
    if (this.#pendingDeltas.size === 0) return;
    const prefix = turnId === null ? `${entityId}\0` : `${entityId}\0${turnId}\0`;
    const matched: PendingDeltaBucket[] = [];
    for (const [key, bucket] of this.#pendingDeltas.entries()) {
      if (key.startsWith(prefix)) {
        this.#pendingDeltas.delete(key);
        if (!dropOnly) matched.push(bucket);
      }
    }
    if (this.#pendingDeltas.size === 0 && this.#flushTimer !== null) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = null;
    }
    for (const bucket of matched) {
      if (bucket.text === '') continue;
      this.#emit({
        type: 'delta',
        entityId: bucket.entityId,
        turnId: bucket.turnId,
        stepIndex: bucket.stepIndex,
        kind: bucket.kind,
        text: bucket.text,
      });
    }
  }

  #evictOverflow(entityId: string, list: MutableTurn[]): void {
    // 大容量缓冲下为桌面主聊天轨道预留配额，避免世界内高频活动把主聊天思考折叠块全部挤出历史。
    const chatReserve =
      this.#maxTurnsPerEntity >= 6 ? Math.min(32, Math.floor(this.#maxTurnsPerEntity / 2)) : 0;
    while (list.length > this.#maxTurnsPerEntity) {
      let removeIdx = -1;
      if (chatReserve > 0) {
        let completedChatCount = 0;
        let firstCompletedNonChatIdx = -1;
        for (let i = 0; i < list.length; i += 1) {
          const item = list[i];
          if (item === undefined || item.status === 'running') continue;
          if (item.track === 'chat') {
            completedChatCount += 1;
          } else if (firstCompletedNonChatIdx < 0) {
            firstCompletedNonChatIdx = i;
          }
        }
        if (completedChatCount <= chatReserve && firstCompletedNonChatIdx >= 0) {
          removeIdx = firstCompletedNonChatIdx;
        }
      }
      if (removeIdx < 0) {
        // 优先淘汰最早的已结束回合，绝不踢掉仍在运行的活跃回合
        const completedIdx = list.findIndex((t) => t.status !== 'running');
        removeIdx = completedIdx >= 0 ? completedIdx : 0;
      }
      const removed = list.splice(removeIdx, 1)[0];
      if (removed !== undefined) {
        this.#turnLookup.delete(this.#turnKey(entityId, removed.turnId));
      }
    }
  }

  #schedulePersist(entityId: string): void {
    if (this.#dataDir === null) return;
    if (this.#canPersistEntity !== undefined && !this.#canPersistEntity(entityId)) return;
    this.#persistDesired.set(entityId, 'write');
    this.#ensurePersistPump(entityId);
  }

  #ensurePersistPump(entityId: string): void {
    if (this.#persistChains.has(entityId)) return;
    const run = (async (): Promise<void> => {
      try {
        while (this.#persistDesired.has(entityId)) {
          const action = this.#persistDesired.get(entityId);
          this.#persistDesired.delete(entityId);
          if (action === 'write') {
            await this.#writeEntityFile(entityId);
          } else if (action === 'delete') {
            await this.#deleteEntityFile(entityId);
          }
        }
      } finally {
        this.#persistChains.delete(entityId);
      }
    })();
    this.#persistChains.set(entityId, run);
  }

  async #writeEntityFile(entityId: string): Promise<void> {
    if (this.#dataDir === null) return;
    if (this.#canPersistEntity !== undefined && !this.#canPersistEntity(entityId)) return;
    const list = this.#byEntity.get(entityId);
    const finalized: LiveTraceTurn[] = [];
    if (list !== undefined) {
      for (const turn of list) {
        if (turn.status !== 'running') {
          finalized.push(snapshotTurn(turn));
        }
      }
    }
    if (finalized.length === 0) {
      await this.#deleteEntityFile(entityId);
      return;
    }
    finalized.sort((a, b) => a.startedAtMs - b.startedAtMs);
    const filePath = LiveTraceHub.traceFilePath(this.#dataDir, entityId);
    try {
      await mkdir(dirname(filePath), { recursive: true });
      if (this.#canPersistEntity !== undefined && !this.#canPersistEntity(entityId)) return;
      const payload = {
        schemaVersion: LIVE_TRACE_STORAGE_SCHEMA_VERSION,
        entityId,
        updatedAtMs: Date.now(),
        turns: finalized,
      };
      await atomicWriteFile(filePath, JSON.stringify(payload));
    } catch {
      /* 思绪落盘失败不阻断实体对话与世界行动主流程 */
    }
  }

  async #deleteEntityFile(entityId: string): Promise<void> {
    if (this.#dataDir === null) return;
    const filePath = LiveTraceHub.traceFilePath(this.#dataDir, entityId);
    try {
      await unlink(filePath);
    } catch {
      /* 文件不存在或目录已随实体 purge 删除，忽略 */
    }
    await deleteEntityTraceImages(this.#dataDir, entityId).catch(() => undefined);
  }

  #emit(event: LiveTraceEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        /* 单个订阅者异常绝不影响其它订阅者或核心循环 */
      }
    }
  }
}
