/**
 * Isolated `worker_threads` + `node:vm` execution worker for `@wisp/plugin-compute`.
 *
 * Security boundaries:
 *   1. Runs in a dedicated V8 isolate (`Worker`) with `env: {}`, tight `resourceLimits`,
 *      and hard parent termination on timeout.
 *   2. Inside the worker, user code executes inside a null-prototype `vm.Context` with
 *      `codeGeneration: { strings: false, wasm: false }` (blocks `eval` and `Function`),
 *      `microtaskMode: 'afterEvaluate'`, `importModuleDynamically` disabled, and zero
 *      host-realm objects or Node globals exposed.
 *   3. All results and captured logs cross back to the worker host only as bounded JSON strings.
 */

import vm from 'node:vm';
import { parentPort, workerData } from 'node:worker_threads';

export interface ComputeWorkerInput {
  readonly code: string;
  readonly inputJson: string;
  readonly timeoutMs: number;
}

export interface ComputeWorkerOutput {
  readonly ok: boolean;
  readonly hasReturnValue?: boolean;
  readonly result?: unknown;
  readonly logs: readonly string[];
  readonly logsTruncated: boolean;
  readonly error?: string;
}

const MAX_LOG_ENTRIES = 32;
const MAX_LOG_CHARS = 2048;
const MAX_RESULT_JSON_BYTES = 8192;
const MAX_ERROR_CHARS = 500;

function truncateError(msg: string): string {
  return msg.length <= MAX_ERROR_CHARS ? msg : `${msg.slice(0, MAX_ERROR_CHARS - 1)}…`;
}

function formatThrownError(err: unknown): string {
  if (err !== null && typeof err === 'object') {
    const nameRaw = Reflect.get(err, 'name');
    const msgRaw = Reflect.get(err, 'message');
    const name = typeof nameRaw === 'string' && nameRaw.length > 0 ? nameRaw : 'Error';
    const message = typeof msgRaw === 'string' ? msgRaw : String(err);
    if (name === 'Error' && message.includes('Script execution timed out')) {
      return '计算超时，请检查是否存在死循环或过高复杂度循环';
    }
    return truncateError(message.length > 0 ? `${name}: ${message}` : name);
  }
  return truncateError(String(err));
}

function createSandboxContext(inputJson: string): vm.Context {
  const ctx = vm.createContext(Object.create(null) as Record<string, unknown>, {
    name: 'wisp-compute-sandbox',
    codeGeneration: { strings: false, wasm: false },
    microtaskMode: 'afterEvaluate',
  });

  // Capture VM-realm intrinsics in a closure before any untrusted code executes.
  const bootstrapSource = `
(function (rawInputJson) {
  "use strict";
  var _parse = JSON.parse;
  var _stringify = JSON.stringify;
  var _isFinite = Number.isFinite;
  var _isNaN = Number.isNaN;
  var _isArray = Array.isArray;
  var _freeze = Object.freeze;
  var _defineProp = Object.defineProperty;
  var _maxLogEntries = ${String(MAX_LOG_ENTRIES)};
  var _maxLogChars = ${String(MAX_LOG_CHARS)};
  var _maxResultBytes = ${String(MAX_RESULT_JSON_BYTES)};

  var parsedInput = _parse(rawInputJson);
  var logs = [];
  var logChars = 0;
  var logsTruncated = false;

  function formatLogArg(v) {
    if (typeof v === "string") return v;
    if (typeof v === "number" || typeof v === "boolean" || v === null || typeof v === "undefined") {
      return String(v);
    }
    if (typeof v === "bigint") return String(v) + "n";
    if (typeof v === "symbol" || typeof v === "function") return String(v);
    try {
      return _stringify(v, function (_k, val) {
        if (typeof val === "bigint") return String(val) + "n";
        if (typeof val === "number" && !_isFinite(val)) return String(val);
        return val;
      });
    } catch (_err) {
      return "[Object]";
    }
  }

  function pushLog() {
    if (logs.length >= _maxLogEntries || logChars >= _maxLogChars) {
      logsTruncated = true;
      return;
    }
    var parts = [];
    for (var i = 0; i < arguments.length; i += 1) {
      parts.push(formatLogArg(arguments[i]));
    }
    var line = parts.join(" ");
    var remain = _maxLogChars - logChars;
    if (line.length > remain) {
      line = line.slice(0, remain);
      logsTruncated = true;
    }
    if (line.length > 0 || parts.length > 0) {
      logs.push(line);
      logChars += line.length;
    }
  }

  var safeConsole = _freeze({
    log: pushLog,
    info: pushLog,
    warn: pushLog,
  });

  function utf8ByteLengthApprox(s) {
    var bytes = 0;
    for (var i = 0; i < s.length; i += 1) {
      var cp = s.charCodeAt(i);
      if (cp <= 0x7f) bytes += 1;
      else if (cp <= 0x7ff) bytes += 2;
      else if (cp >= 0xd800 && cp <= 0xdbff) {
        bytes += 4;
        i += 1;
      } else bytes += 3;
    }
    return bytes;
  }

  function isThenable(v) {
    return v !== null && (typeof v === "object" || typeof v === "function") && typeof v.then === "function";
  }

  function safeSerializeResult(hasReturnValue, val) {
    var payload = {
      ok: true,
      hasReturnValue: hasReturnValue,
      result: hasReturnValue ? val : null,
      logs: logs,
      logsTruncated: logsTruncated,
    };
    var encoded;
    try {
      encoded = _stringify(payload, function (_k, value) {
        if (typeof value === "bigint") return String(value) + "n";
        if (typeof value === "number") {
          if (_isNaN(value)) return "NaN";
          if (!_isFinite(value)) return value > 0 ? "Infinity" : "-Infinity";
        }
        if (typeof value === "function" || typeof value === "symbol") {
          return undefined;
        }
        return value;
      });
    } catch (err) {
      return _stringify({
        ok: false,
        logs: logs,
        logsTruncated: logsTruncated,
        error: "计算结果无法序列化（可能包含循环引用）: " + (err && err.message ? err.message : String(err)),
      });
    }
    if (utf8ByteLengthApprox(encoded) > _maxResultBytes) {
      return _stringify({
        ok: false,
        logs: logs,
        logsTruncated: logsTruncated,
        error: "计算结果超过 8192 字节上限，请在代码内筛选或汇总后再返回",
      });
    }
    return encoded;
  }

  _defineProp(globalThis, "console", {
    value: safeConsole,
    enumerable: true,
    configurable: false,
    writable: false,
  });

  _defineProp(globalThis, "__wispRunSandbox", {
    value: function (runnerFn) {
      try {
        var rawOut = runnerFn(parsedInput);
        if (isThenable(rawOut)) {
          return _stringify({
            ok: false,
            logs: logs,
            logsTruncated: logsTruncated,
            error: "计算沙箱仅支持同步纯计算，请勿使用 async 或返回 Promise",
          });
        }
        var hasVal = typeof rawOut !== "undefined";
        return safeSerializeResult(hasVal, rawOut);
      } catch (err) {
        var errName = err && typeof err === "object" && err.name ? String(err.name) : "Error";
        var errMsg = err && typeof err === "object" && typeof err.message === "string" ? err.message : String(err);
        return _stringify({
          ok: false,
          logs: logs,
          logsTruncated: logsTruncated,
          error: errMsg ? errName + ": " + errMsg : errName,
        });
      }
    },
    enumerable: false,
    configurable: false,
    writable: false,
  });

  _defineProp(globalThis, "__wispCollectLogs", {
    value: function () {
      return _stringify({ logs: logs, logsTruncated: logsTruncated });
    },
    enumerable: false,
    configurable: false,
    writable: false,
  });
})(${JSON.stringify(inputJson)});
`;

  const bootstrapScript = new vm.Script(bootstrapSource, {
    filename: 'compute-bootstrap.js',
  });
  bootstrapScript.runInContext(ctx, { timeout: 500 });
  return ctx;
}

const rejectDynamicImport = (): never => {
  throw new Error('import() is disabled in compute sandbox');
};

function compileUserScript(code: string): vm.Script {
  const exprSource = `globalThis.__wispRunSandbox(function (input) {
  "use strict";
  var __r = (
${code}
  );
  return typeof __r === "function" ? __r(input) : __r;
});`;

  try {
    return new vm.Script(exprSource, {
      filename: 'user-compute.js',
      importModuleDynamically: rejectDynamicImport,
    });
  } catch (err) {
    if (!(err instanceof SyntaxError)) {
      throw err;
    }
    const stmtSource = `globalThis.__wispRunSandbox(function (input) {
  "use strict";
${code}
  ;if (typeof main === "function") return main(input);
});`;
    return new vm.Script(stmtSource, {
      filename: 'user-compute.js',
      importModuleDynamically: rejectDynamicImport,
    });
  }
}

export function executeInIsolatedVm(data: ComputeWorkerInput): ComputeWorkerOutput {
  let ctx: vm.Context;
  try {
    ctx = createSandboxContext(data.inputJson);
  } catch (err) {
    return {
      ok: false,
      logs: [],
      logsTruncated: false,
      error: formatThrownError(err),
    };
  }

  let script: vm.Script;
  try {
    script = compileUserScript(data.code);
  } catch (err) {
    return {
      ok: false,
      logs: [],
      logsTruncated: false,
      error: formatThrownError(err),
    };
  }

  try {
    const rawJson = script.runInContext(ctx, {
      timeout: data.timeoutMs,
      displayErrors: false,
    }) as unknown;
    if (typeof rawJson !== 'string') {
      return {
        ok: false,
        logs: [],
        logsTruncated: false,
        error: '计算沙箱未返回有效结果',
      };
    }
    const parsed = JSON.parse(rawJson) as ComputeWorkerOutput;
    return {
      ok: parsed.ok === true,
      ...(parsed.hasReturnValue !== undefined ? { hasReturnValue: parsed.hasReturnValue } : {}),
      ...(parsed.result !== undefined ? { result: parsed.result } : {}),
      logs: Array.isArray(parsed.logs) ? parsed.logs : [],
      logsTruncated: parsed.logsTruncated === true,
      ...(typeof parsed.error === 'string' ? { error: truncateError(parsed.error) } : {}),
    };
  } catch (err) {
    let logs: readonly string[] = [];
    let logsTruncated = false;
    try {
      const logJson = new vm.Script('globalThis.__wispCollectLogs()').runInContext(ctx, {
        timeout: 100,
      }) as unknown;
      if (typeof logJson === 'string') {
        const parsedLogs = JSON.parse(logJson) as {
          logs?: readonly string[];
          logsTruncated?: boolean;
        };
        if (Array.isArray(parsedLogs.logs)) logs = parsedLogs.logs;
        logsTruncated = parsedLogs.logsTruncated === true;
      }
    } catch {
      // Ignore post-timeout log collection failure.
    }
    return {
      ok: false,
      logs,
      logsTruncated,
      error: formatThrownError(err),
    };
  }
}

if (parentPort !== null && workerData !== undefined && workerData !== null) {
  const payload = workerData as ComputeWorkerInput;
  const result = executeInIsolatedVm(payload);
  parentPort.postMessage(result);
}
