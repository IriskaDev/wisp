/**
 * HTTP 网关：经 `LlmProtocolRegistry` 分派调用各类 LLM 协议服务端（内置 OpenAI 兼容与 Anthropic Messages）。
 *
 * 与 `StubGateway` 的关系：两者都实现 `Gateway` 接口，装配层按 `providerId`
 * 决定注册哪一个。stub 用于确定性验证（不联网），本文件用于真实对话。
 *
 * ## 为什么读配置要经过 ProviderService
 *
 * 密钥本体只在 `SecretStore` 里，`ProviderRecord` 只存 `secretRef`。
 * 网关不直接摸 `providers.json` 与 `secrets.json`，而是走 service 的门面，
 * 这样「密钥不出内核」这条边界不因为多了一个网关而破。
 *
 * ## SSE 与原生 Tool Calling
 *
 * 内置 OpenAI / Anthropic 协议固定走 `stream: true`。实测腾讯 copilot 通道对非流式请求直接报
 * `{"code":11101,"msg":"Non-stream chat request is currently not supported"}`，
 * 而流式是各家兼容实现的公共子集，统一走流式更稳。
 *
 * 流式响应里 `usage` 拿不到就如实返回 `usage: null`，绝不按字符数估算 —— 账本记的是真实用量。
 * 响应同时支持正文与 `toolCalls`；仅当 `text.trim() === '' && toolCalls.length === 0` 时判为空响应失败。
 */

import { WispError } from '../kernel/errors.js';
import { boundTraceText } from '../telemetry/index.js';
import type { ProviderService } from '../provider-config/service.js';
import type { Gateway, GatewayRequest, GatewayResult } from './index.js';
import {
  AbortError,
  downgradeImagesForTextOnlyModel,
  GatewayTemporaryError,
  isExplicitlyTextOnlyModel,
} from './index.js';
import {
  buildOpenAiBody,
  buildOpenAiHeaders,
  createDefaultProtocolRegistry,
  deriveChatCompletionsUrl,
  LlmProtocolRegistry,
  parseSseChunks,
  type IncrementalStreamParser,
  type LlmProtocolAdapter,
  type ProtocolParsedResult,
} from './protocol-registry.js';

export {
  buildOpenAiBody,
  buildOpenAiHeaders,
  createDefaultProtocolRegistry,
  deriveChatCompletionsUrl,
  LlmProtocolRegistry,
  parseSseChunks,
  type LlmProtocolAdapter,
};

/**
 * 单次响应体的默认字节上限（64 MiB），防止对端返回无限流把内存吃穿。
 *
 * OpenAI / Anthropic SSE 每个 token 都会包一层 ~400 B JSON 信封，
 * 高/max 推理强度输出 25k–60k tokens 时原始 SSE 体积轻松超过 8 MiB，因此需保留充裕配额。
 */
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

/** 单个 SSE 事件的默认字节上限（1 MiB）。 */
const DEFAULT_MAX_EVENT_BYTES = 1024 * 1024;

function resolvePositiveLimit(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

/** 429 / 5xx 的最大重试次数（不含首次）。 */
const MAX_RETRIES = 2;

/** 基础退避间隔，实际按 2^n 递增。 */
const BASE_BACKOFF_MS = 500;

/**
 * 失败态携带的推理片段上限（字符）。
 *
 * 与 `telemetry.REASONING_TRACE_MAX_CHARS` 同量级但不是同一个东西：这里截的是
 * **异常对象上**的排障片段，只用于一次失败转录，不需要留存完整长度。
 * 有界是为了避免把「思考耗尽额度的超长片段」整个挂在 Error 上跟着 promise 链漂。
 */
const FAILURE_REASONING_SNIPPET_MAX_CHARS = 8_192;

function boundFailureReasoning(reasoning: string | null | undefined): string | null {
  if (reasoning === null || reasoning === undefined || reasoning === '') return null;
  return boundTraceText(reasoning, FAILURE_REASONING_SNIPPET_MAX_CHARS).text;
}

export interface HttpGatewayDeps {
  readonly providerService: ProviderService;
  /**
   * 注入 fetch 便于测试用本地 fixture 服务；
   * 生产路径走全局 fetch。
   */
  readonly fetchImpl?: typeof fetch;
  /** 注入 sleep 便于测试缩短退避等待。 */
  readonly sleepImpl?: (ms: number) => Promise<void>;
  /** 协议注册表；缺省自动预装 openai-compatible 与 anthropic-messages。 */
  readonly protocolRegistry?: LlmProtocolRegistry;
  /** 可选覆盖单次响应体总字节上限（默认 64 MiB）。 */
  readonly maxResponseBytes?: number;
  /** 可选覆盖单个 SSE 分片字节上限（默认 1 MiB）。 */
  readonly maxEventBytes?: number;
}

export type HttpGatewayOptions = HttpGatewayDeps;

/** 一次 HTTP 调用的结果，供内部重试循环使用。 */
interface HttpOutcome {
  readonly status: number;
  readonly body: string;
  readonly contentType: string;
  readonly parsedStream?: ProtocolParsedResult;
}

/** 响应体或单个分片超过有界上限时的不可重试网关错误。 */
class ResponseTooLargeError extends GatewayTemporaryError {
  readonly code = 'RESPONSE_TOO_LARGE';
  constructor(message: string) {
    super(message);
    this.name = 'ResponseTooLargeError';
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export class HttpGateway implements Gateway {
  readonly #deps: HttpGatewayDeps;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #protocolRegistry: LlmProtocolRegistry;
  readonly #maxResponseBytes: number;
  readonly #maxEventBytes: number;
  /** 与 StubGateway 同签名的注入点：故障注入在网关内部生效。 */
  #entryHook: ((requestId: string) => Promise<void>) | null = null;

  constructor(deps: HttpGatewayDeps) {
    this.#deps = deps;
    this.#fetch = deps.fetchImpl ?? fetch;
    this.#sleep = deps.sleepImpl ?? defaultSleep;
    this.#protocolRegistry = deps.protocolRegistry ?? createDefaultProtocolRegistry();
    this.#maxResponseBytes = resolvePositiveLimit(deps.maxResponseBytes, DEFAULT_MAX_RESPONSE_BYTES);
    this.#maxEventBytes = resolvePositiveLimit(deps.maxEventBytes, DEFAULT_MAX_EVENT_BYTES);
  }

  /** 暴露协议注册表，供 `ctx.llm.registerProtocol()` 直接挂接自定义协议适配器。 */
  get protocolRegistry(): LlmProtocolRegistry {
    return this.#protocolRegistry;
  }

  /** 注入「invoke 已开始、尚未发包」的钩子，与 StubGateway 语义一致。 */
  setEntryHook(hook: (requestId: string) => Promise<void>): void {
    this.#entryHook = hook;
  }

  /**
   * `Gateway` 接口要求一个静态 providerId，但真实网关是按请求里的
   * providerId 动态解析的（一个实例服务多个提供商）。
   * 这里给一个显式标记值，装配层据此把它放进 registry 的「动态」槽位。
   */
  get providerId(): string {
    return DYNAMIC_PROVIDER_ID;
  }

  async invoke(request: GatewayRequest): Promise<GatewayResult> {
    // 0 · 故障注入点：与 StubGateway 一致，在真正发包之前。
    if (this.#entryHook !== null) await this.#entryHook(request.requestId);

    // 1 · 读配置与密钥。任何一步缺失都直接失败，不发请求。
    //
    // 用 store.find 而不是 service.get：后者返回的是**投影**（ProviderView），
    // 故意不含 secretRef —— 投影层的职责就是"不把密钥引用漏给界面"。
    // 网关在内核内，可以读原始记录。
    const record = this.#deps.providerService.store.find(request.providerId);
    if (record === undefined) {
      // 已绑定的实体在插件被停用后会走到这里：`providers.json` 里从来没有
      // 插件 Provider，注册表也已经清空。给一个能指向修复动作的可诊断码，
      // 而不是笼统的「不存在」—— 用户看到「不存在」会去新建一个服务商，
      // 但正确动作是去插件管理启用那个插件。
      //
      // 能力探测而非硬调用：既有测试会注入只实现 `store`/`secrets` 的窄桩，
      // 同文件下面的 `protocolNeedsApiKey` 已是同一写法。桩缺这个方法时退回
      // 通用错误，而不是让桩在「provider 不存在」路径上抛 TypeError。
      const wasPluginProvided =
        typeof this.#deps.providerService.wasPluginProvided === 'function'
          ? this.#deps.providerService.wasPluginProvided(request.providerId)
          : false;
      if (wasPluginProvided) {
        throw new WispError(
          'PROVIDER_PLUGIN_INACTIVE',
          '该提供商由插件提供，但对应插件当前未启用',
          { providerId: request.providerId },
        );
      }
      throw new GatewayTemporaryError(`提供商不存在：${request.providerId}`);
    }
    // `authMode: 'none'` 的协议（无密钥本地服务）不要求 secretRef；
    // 其余协议仍 fail-closed。用能力探测而不是硬调用：既有测试会注入只实现
    // 读配置与密钥的窄桩，缺这个方法时应退回「需要密钥」而不是崩。
    const needsKey =
      typeof this.#deps.providerService.protocolNeedsApiKey === 'function'
        ? this.#deps.providerService.protocolNeedsApiKey(record.protocol)
        : true;
    // `authMode: 'none'` 表示「该服务不认鉴权头」，因此**即使是历史遗留的
    // secretRef 也不外发**：用户可能先在别的协议下存过密钥再改协议，继续带
    // `Authorization` 只会把密钥无差别送到 baseUrl 指向的主机。这里不删记录、
    // 不报错，只是不发 —— 语义是「这个协议不需要，所以不给」。
    //
    // 反过来，需要密钥时一律走 `#resolveKey`：它已经对 `secretRef === null`
    // 与「引用失效」两种情况 fail-closed。绕开它自己判空会让「没有密钥」
    // 退化成「发一个无认证请求」，那是把配置错误变成静默降级。
    const apiKey = needsKey ? this.#resolveKey(record.secretRef) : '';

    // 2 · 从协议注册表按 provider.protocol 查找适配器并构造请求。
    const adapter = this.#protocolRegistry.get(record.protocol);
    if (adapter === undefined) {
      throw new GatewayTemporaryError(`不支持的协议：${String(record.protocol)}`);
    }

    const cachedModel = record.modelsCache?.models.find((m) => m.id === request.modelId) as
      | { readonly inputModalities?: readonly ('text' | 'image')[] }
      | undefined;
    const effectiveRequest = isExplicitlyTextOnlyModel(cachedModel?.inputModalities)
      ? { ...request, messages: downgradeImagesForTextOnlyModel(request.messages) }
      : request;

    const httpReq = adapter.buildRequest({
      baseUrl: record.baseUrl,
      apiKey,
      request: effectiveRequest,
    });

    // 3 · 发请求，带重试。
    const outcome = await this.#sendWithRetry(
      httpReq.url,
      httpReq.method ?? 'POST',
      httpReq.headers,
      httpReq.body,
      request,
      adapter,
    );

    // 4 · 解析。非 200 一律视为失败并带出可读原因。
    if (outcome.status !== 200) {
      throw new GatewayTemporaryError(
        `模型服务返回 ${String(outcome.status)}：${outcome.body.slice(0, 400)}`,
      );
    }

    const parsed =
      outcome.parsedStream ??
      adapter.parseStream(outcome.body, {
        status: outcome.status,
        contentType: outcome.contentType,
        body: outcome.body,
        request,
      });

    // 流内错误（例如 Anthropic 200 + event: error）
    if (
      parsed.errorMessage !== undefined &&
      parsed.errorMessage !== null &&
      parsed.errorMessage !== ''
    ) {
      throw new GatewayTemporaryError(
        `模型服务返回错误：${parsed.errorMessage}`,
        boundFailureReasoning(parsed.reasoning),
      );
    }

    // 空响应判据：允许纯 toolCalls 无文本响应；两者皆空才报空响应失败
    //
    // ⚠️ **绝不**因为 `parsed.reasoning` 非空就放行。推理模型把 max_tokens 花光时
    // text 与 toolCalls 皆空，这必须继续判失败，否则「模型啥也没说」会被记成成功，
    // 记账与用户可见行为都会错。推理片段只作为诊断附在异常上。
    if (parsed.text.trim() === '' && parsed.toolCalls.length === 0) {
      throw new GatewayTemporaryError(
        `模型服务返回空内容（GATEWAY_EMPTY_RESPONSE，${String(outcome.status)}，content-type=${outcome.contentType}）`,
        boundFailureReasoning(parsed.reasoning),
      );
    }

    return {
      rawText: parsed.text,
      text: parsed.text,
      toolCalls: parsed.toolCalls,
      stopReason: parsed.stopReason,
      usage: parsed.usage,
      ...(typeof parsed.reasoning === 'string' && parsed.reasoning !== ''
        ? { reasoning: parsed.reasoning }
        : {}),
      ...(typeof parsed.reasoningSignature === 'string' && parsed.reasoningSignature !== ''
        ? { reasoningSignature: parsed.reasoningSignature }
        : {}),
    };
  }

  /** 从 SecretStore 取密钥；ref 为空或不命中都视为未配置。 */
  #resolveKey(secretRef: string | null): string {
    if (secretRef === null) {
      throw new GatewayTemporaryError('该提供商还没有配置密钥');
    }
    const value = this.#deps.providerService.secrets.resolve(secretRef);
    if (value === null) {
      throw new GatewayTemporaryError('该提供商的密钥引用已失效');
    }
    return value;
  }
  /** 发送并处理 429 / 5xx / 网络错误的重试。 */
  async #sendWithRetry(
    url: string,
    method: string,
    headers: Record<string, string>,
    body: string,
    request: GatewayRequest,
    adapter: LlmProtocolAdapter,
  ): Promise<HttpOutcome> {
    let lastError: unknown = null;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
      if (attempt > 0) {
        if (request.onDelta !== undefined) {
          try {
            request.onDelta({ kind: 'reset' });
          } catch {
            /* 观测回调异常不影响重试 */
          }
        }
        const wait = BASE_BACKOFF_MS * 2 ** (attempt - 1);
        await this.#sleep(wait);
      }
      if (request.signal.aborted) throw new AbortError();

      if (Number.isFinite(request.deadlineAt)) {
        const remaining = request.deadlineAt - Date.now();
        if (remaining <= 0) {
          throw new GatewayTemporaryError('已超过本次调用的截止时间');
        }
      }

      try {
        const response = await this.#fetch(url, {
          method,
          headers,
          body,
          signal: request.signal,
        });
        request.onActivity?.();

        const useIncrementalParser =
          response.status === 200 &&
          request.onDelta !== undefined &&
          typeof adapter.createStreamParser === 'function';
        const streamParser: IncrementalStreamParser | null = useIncrementalParser
          ? adapter.createStreamParser!(request.onDelta)
          : null;

        const text = await this.#readBounded(
          response,
          request.onActivity,
          streamParser !== null ? (chunkText) => streamParser.push(chunkText) : undefined,
        );
        const outcome: HttpOutcome = {
          status: response.status,
          body: text,
          contentType: response.headers.get('content-type') ?? '',
          ...(streamParser !== null ? { parsedStream: streamParser.finish() } : {}),
        };

        // 成功，或不可重试的客户端错误（4xx 非 429）→ 直接返回，由调用方判
        if (response.status === 200) return outcome;
        if (response.status !== 429 && response.status < 500) return outcome;

        lastError = new GatewayTemporaryError(`模型服务返回 ${String(response.status)}`);
      } catch (err: unknown) {
        // 取消要原样抛出，不能被当成"可重试的网络错误"
        if (err instanceof AbortError || request.signal.aborted) throw new AbortError();
        // 响应超限属于确定性失败，直接抛出不重试
        if (err instanceof ResponseTooLargeError) throw err;
        lastError = err;
      }
    }

    if (lastError instanceof GatewayTemporaryError) throw lastError;
    throw new GatewayTemporaryError(
      `模型服务调用失败：${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
  }

  /** 读响应体，超过上限显式失败并取消读取（禁止静默截断或跳过中间分片）。 */
  async #readBounded(
    response: Response,
    onActivity?: () => void,
    onChunkText?: (chunkText: string) => void,
  ): Promise<string> {
    const body = response.body;
    if (body === null) {
      const text = await response.text();
      if (Buffer.byteLength(text, 'utf8') > this.#maxResponseBytes) {
        throw new ResponseTooLargeError(
          `模型服务响应体超过上限（RESPONSE_TOO_LARGE，>${String(this.#maxResponseBytes)} 字节）`,
        );
      }
      if (text !== '') onChunkText?.(text);
      return text;
    }

    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    const decoder = onChunkText !== undefined ? new TextDecoder('utf-8') : null;
    let total = 0;

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value === undefined) continue;
        if (value.byteLength > 0) {
          onActivity?.();
        }
        if (value.byteLength > this.#maxEventBytes) {
          throw new ResponseTooLargeError(
            `模型服务单个响应分片超过上限（RESPONSE_TOO_LARGE，${String(value.byteLength)} > ${String(this.#maxEventBytes)} 字节）`,
          );
        }
        total += value.byteLength;
        if (total > this.#maxResponseBytes) {
          throw new ResponseTooLargeError(
            `模型服务响应体超过上限（RESPONSE_TOO_LARGE，>${String(this.#maxResponseBytes)} 字节）`,
          );
        }
        chunks.push(value);
        if (decoder !== null && onChunkText !== undefined && value.byteLength > 0) {
          const decoded = decoder.decode(value, { stream: true });
          if (decoded !== '') onChunkText(decoded);
        }
      }
      if (decoder !== null && onChunkText !== undefined) {
        const tail = decoder.decode();
        if (tail !== '') onChunkText(tail);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }

    return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
  }
}

/**
 * 动态网关的占位 providerId。
 *
 * `GatewayRegistry` 以 providerId 为键；真实网关一个实例服务所有提供商，
 * 所以登记在一个保留键上，由 registry 在查不到具体 providerId 时回落到它。
 */
export const DYNAMIC_PROVIDER_ID = '*dynamic*';
