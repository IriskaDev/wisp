/**
 * Built-in Cordis plugin `@wisp/plugin-compute`.
 *
 * Exposes `run_js` (`mode: 'read'`, `loops: ['main']`) backed by an ephemeral,
 * memory-bounded `worker_threads` + `vm` isolate with strict timeouts and zero
 * host I/O or global capabilities. Enables entities to perform exact math,
 * coordinate geometry, crafting/building accounting, and pure data transforms.
 */

import { Worker } from 'node:worker_threads';
import type { Context } from '@deepseek-ai/cordis';
import {
  defineTool,
  type JsonSchema,
  type PromptSection,
  type ToolExecContext,
} from '@wisp/plugin-api';
import type { ComputeWorkerOutput } from './worker.js';

export const name = 'wisp-plugin-compute';
export const inject = ['tools', 'prompts'] as const;

export const COMPUTE_TOOL_NAME = 'run_js';
export const COMPUTE_SECTION_NAME = 'compute-sandbox';

const MAX_CODE_CHARS = 8192;
const MAX_INPUT_JSON_BYTES = 16_384;
const DEFAULT_TIMEOUT_MS = 1000;
const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 3000;
const MAX_CONCURRENT_WORKERS = 4;

let activeWorkers = 0;

export interface RunSandboxedJsInput {
  readonly code: string;
  readonly input?: unknown;
  readonly timeoutMs?: number;
}

export interface RunSandboxedJsResult {
  readonly ok: boolean;
  readonly hasReturnValue: boolean;
  readonly result: unknown;
  readonly logs: readonly string[];
  readonly logsTruncated: boolean;
  readonly elapsedMs: number;
  readonly error?: string;
}

function clampTimeoutMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_TIMEOUT_MS;
  }
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.floor(raw)));
}

function errorResult(error: string, elapsedMs = 0): RunSandboxedJsResult {
  return {
    ok: false,
    hasReturnValue: false,
    result: null,
    logs: [],
    logsTruncated: false,
    elapsedMs,
    error,
  };
}

/**
 * Run synchronous JavaScript computation in a disposable `worker_threads` + `vm` sandbox.
 */
export async function runSandboxedJs(args: RunSandboxedJsInput): Promise<RunSandboxedJsResult> {
  const startMs = Date.now();
  const code = typeof args.code === 'string' ? args.code : '';
  if (code.trim().length === 0) {
    return errorResult('code 不能为空');
  }
  if (code.length > MAX_CODE_CHARS) {
    return errorResult(`code 长度超过 ${String(MAX_CODE_CHARS)} 字符上限`);
  }

  let inputJson = 'null';
  if (args.input !== undefined) {
    try {
      inputJson = JSON.stringify(args.input);
    } catch (err) {
      return errorResult(
        `input 无法序列化为 JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (typeof inputJson !== 'string') {
      inputJson = 'null';
    }
    if (Buffer.byteLength(inputJson, 'utf8') > MAX_INPUT_JSON_BYTES) {
      return errorResult(`input 序列化体积超过 ${String(MAX_INPUT_JSON_BYTES)} 字节上限`);
    }
  }

  if (activeWorkers >= MAX_CONCURRENT_WORKERS) {
    return errorResult('当前计算任务并发已达上限，请稍后重试');
  }

  const timeoutMs = clampTimeoutMs(args.timeoutMs);
  const workerUrl = new URL('./worker.js', import.meta.url);

  activeWorkers += 1;
  return await new Promise<RunSandboxedJsResult>((resolve) => {
    let settled = false;
    let worker: Worker;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (out: RunSandboxedJsResult): void => {
      if (settled) return;
      settled = true;
      activeWorkers = Math.max(0, activeWorkers - 1);
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      resolve(out);
    };

    try {
      worker = new Worker(workerUrl, {
        workerData: { code, inputJson, timeoutMs },
        env: {},
        execArgv: [],
        resourceLimits: {
          maxOldGenerationSizeMb: 48,
          maxYoungGenerationSizeMb: 16,
          codeRangeSizeMb: 16,
        },
      });
    } catch (err) {
      finish(
        errorResult(
          `计算沙箱启动失败: ${err instanceof Error ? err.message : String(err)}`,
          Date.now() - startMs,
        ),
      );
      return;
    }

    killTimer = setTimeout(() => {
      void worker.terminate().catch(() => {});
      finish(
        errorResult(
          `计算超时（超过 ${String(timeoutMs)}ms），请检查是否存在死循环或过大循环`,
          Date.now() - startMs,
        ),
      );
    }, timeoutMs + 150);
    killTimer.unref();

    worker.once('message', (rawMsg: unknown) => {
      const elapsedMs = Date.now() - startMs;
      void worker.terminate().catch(() => {});
      if (rawMsg === null || typeof rawMsg !== 'object') {
        finish(errorResult('计算沙箱返回格式无效', elapsedMs));
        return;
      }
      const msg = rawMsg as ComputeWorkerOutput;
      const logs = Array.isArray(msg.logs) ? msg.logs : [];
      if (msg.ok !== true) {
        finish({
          ok: false,
          hasReturnValue: false,
          result: null,
          logs,
          logsTruncated: msg.logsTruncated === true,
          elapsedMs,
          error: typeof msg.error === 'string' && msg.error.length > 0 ? msg.error : '计算执行失败',
        });
        return;
      }
      finish({
        ok: true,
        hasReturnValue: msg.hasReturnValue === true,
        result: msg.hasReturnValue === true ? (msg.result ?? null) : null,
        logs,
        logsTruncated: msg.logsTruncated === true,
        elapsedMs,
      });
    });

    worker.once('error', (err) => {
      const elapsedMs = Date.now() - startMs;
      void worker.terminate().catch(() => {});
      const msg = err instanceof Error ? err.message : String(err);
      finish(
        errorResult(
          msg.includes('out of memory') || msg.includes('ERR_WORKER_OUT_OF_MEMORY')
            ? '计算沙箱内存超限（48MB）'
            : `计算沙箱异常终止: ${msg}`,
          elapsedMs,
        ),
      );
    });

    worker.once('exit', (exitCode) => {
      if (settled) return;
      const elapsedMs = Date.now() - startMs;
      finish(
        errorResult(
          exitCode === 0 ? '计算沙箱提前退出未返回结果' : `计算沙箱内存超限或异常终止 (exit=${String(exitCode)})`,
          elapsedMs,
        ),
      );
    });
  });
}

const RUN_JS_PARAMETERS: JsonSchema = {
  type: 'object',
  properties: {
    code: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_CODE_CHARS,
      description:
        '同步 JavaScript 表达式或函数代码（支持直接写表达式如 Math.hypot(dx, dz)、箭头函数 (input) => ...、函数声明 function calc(input){...}、或带 return 的多行代码 / main(input)）。纯计算沙箱，无文件/网络/外部状态访问。',
    },
    input: {
      type: 'object',
      additionalProperties: true,
      description: '可选传入代码的只读 JSON 对象（在代码中通过 input 变量读取）',
    },
    timeoutMs: {
      type: 'integer',
      minimum: MIN_TIMEOUT_MS,
      maximum: MAX_TIMEOUT_MS,
      description: '超时上限毫秒数（50–3000，默认 1000）',
    },
  },
  required: ['code'],
  additionalProperties: false,
};

const COMPUTE_SANDBOX_SECTION: PromptSection = {
  name: COMPUTE_SECTION_NAME,
  order: 45,
  loops: ['main'],
  text: [
    '精确计算与脚本沙箱（`run_js`）：',
    '- 需要多步数值计算、三维坐标/距离/朝向规划、建造材料与合成配方换算（例如围墙/房间方块总数、原木换木板与木棍数量、下界/主世界坐标换算）、坐标过滤排序或几何判定时，不要靠心算硬凑——直接写简洁的同步 JavaScript 函数/表达式调用 `run_js` 得出精确结果。',
    '- `run_js` 运行在零副作用的纯计算隔离沙箱（无网络/文件/外部世界访问），结果可直接用于后续工具传参。',
  ].join('\n'),
};

export interface RunJsToolArgs {
  readonly code: string;
  readonly input?: Record<string, unknown>;
  readonly timeoutMs?: number;
}

const runJsTool = defineTool<RunJsToolArgs, RunSandboxedJsResult>({
  name: COMPUTE_TOOL_NAME,
  description:
    '在隔离的零副作用 JavaScript 计算沙箱中运行同步计算脚本/函数并精确返回 JSON 结果与 console.log 输出。适合三维坐标规划、距离角度、材料与合成配方清单换算、数据过滤排序等场景。',
  mode: 'read',
  loops: ['main'],
  parameters: RUN_JS_PARAMETERS,
  async execute(args: RunJsToolArgs, _exec: ToolExecContext): Promise<RunSandboxedJsResult> {
    if (args === null || typeof args !== 'object') {
      return errorResult('参数必须为对象');
    }
    const inputVal =
      args.input !== undefined && args.input !== null && typeof args.input === 'object'
        ? args.input
        : undefined;
    return await runSandboxedJs({
      code: args.code,
      ...(inputVal !== undefined ? { input: inputVal } : {}),
      ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
    });
  },
});

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.tools.register(runJsTool), `${name}:tool:${COMPUTE_TOOL_NAME}`);
  ctx.effect(
    () => ctx.prompts.section(COMPUTE_SANDBOX_SECTION),
    `${name}:section:${COMPUTE_SECTION_NAME}`,
  );
}

const computePlugin = {
  name,
  inject,
  apply,
};

export default computePlugin;
