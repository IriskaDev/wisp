/**
 * provider-config 系列套件（crud / probe / lifecycle）的共享夹具。
 *
 * 从原 `tests/provider-config.mjs` 抽出，**只做搬运**，不改断言语义：
 *   - 本地假 models 端点（各 mode 的响应形状原样保留）
 *   - 响应取码工具（codeOf / rpcCodeOf）
 *   - providers.json 读取、路径存在性判断
 *   - 内核启动器 startProviderKernel()
 *
 * 关于内核形态（与拆分前的差异，必须显式记录）：
 *   拆分前用 `spawnKernel`（fork `dist/kernel-entry.js` 子进程 + WebSocket）。
 *   拆分后改为**进程内**装配 `Kernel` + `ControlApi`，断言仍然打在真实的
 *   `ControlApi.handle()` 分发链上（参数白名单、WispError 的 code / rpcCode、
 *   DTO 投影全部是生产实现），只有「跨进程 fork」这一层不再覆盖。
 *
 *   这样做的**唯一原因**是 `probeDeadlineMs` 只能在构造 `KernelOptions` 时注入：
 *   `spawnKernel` 只透传环境变量，而把该开关接到环境变量会让生产被外部注入
 *   （任务书明令禁止）。§17 的非法 JSON 用例仍走**真实 WebSocket**
 *   （`startControlServer` + `ws`），传输层解析没有被短路。
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

export const FAKE_KEY = 'sk-fake-0123456789abcdef-KEY';
export const SHORT_KEY = 'sk-12345';

/**
 * 慢响应的延迟（毫秒）。
 *
 * 原值是 11_000 —— 需要硬等过生产 10s deadline 才会被判超时，单这一条就把
 * 套件墙钟钉在 11s 以上。拆分后超时用例改用短 `probeDeadlineMs`（见
 * `provider-config-probe.mjs`），fixture 侧只要慢过那个短 deadline 即可，
 * 断言语义不变（仍是「慢响应被 deadline 截断 → PROVIDER_TIMEOUT」）。
 */
export const SLOW_RESPONSE_MS = 1_500;

// ---------------------------------------------------------------------------
// HTTP fixture：本地假 models 端点
// ---------------------------------------------------------------------------

export function startFixture() {
  const state = {
    mode: 'ok',
    requests: 0,
    lastHeaders: null,
    lastMethod: null,
    lastUrl: null,
  };

  const server = createServer((req, res) => {
    state.requests += 1;
    state.lastMethod = req.method ?? null;
    state.lastHeaders = req.headers;
    state.lastUrl = req.url ?? null;
    const mode = state.mode;

    if (mode === 'ok') {
      const body = JSON.stringify({
        data: [
          { id: 'fixture-small', name: '小模型' },
          { id: 'fixture-large' },
          { id: 'fixture-small', name: '重复应去重' },
        ],
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(body);
      return;
    }
    if (mode === 'empty') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
      return;
    }
    if (mode === '404') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `SECRET-ECHO ${FAKE_KEY}` }));
      return;
    }
    if (mode === '401') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `bad key ${FAKE_KEY}` } }));
      return;
    }
    if (mode === '429') {
      res.writeHead(429);
      res.end('slow down');
      return;
    }
    if (mode === '500') {
      res.writeHead(500);
      res.end('boom');
      return;
    }
    if (mode === 'html') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><html><body>not json</body></html>');
      return;
    }
    if (mode === 'bad-schema') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ models: [{ id: 'x' }] }));
      return;
    }
    if (mode === 'huge') {
      // 声明 Content-Length 超限：应提前拒绝
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': String(8 * 1024 * 1024),
      });
      res.end('{"data":[]}');
      return;
    }
    if (mode === 'chunked-huge') {
      // 不声明长度，用分块真实超限
      res.writeHead(200, { 'content-type': 'application/json' });
      const chunk = Buffer.alloc(64 * 1024, 0x61);
      for (let i = 0; i < 32; i += 1) res.write(chunk);
      res.end();
      return;
    }
    if (mode === 'redirect-same') {
      res.writeHead(302, { location: '/models-2' });
      res.end();
      return;
    }
    if (mode === 'redirect-cross') {
      res.writeHead(301, { location: 'https://evil.invalid/models' });
      res.end();
      return;
    }
    if (mode === 'slow') {
      // 超过调用方给的 probe deadline（默认 10s；超时用例会传短 deadline）
      setTimeout(() => {
        try {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: [{ id: 'late' }] }));
        } catch {
          /* 客户端已断开 */
        }
      }, SLOW_RESPONSE_MS);
      return;
    }
    if (mode === 'anthropic-shape') {
      // Anthropic 的模型列表用 display_name，不是 name。
      // 三条各自钉住一个分支：纯 display_name / name 为 null 时回退 / 两者都有时 name 优先。
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' },
            { id: 'claude-opus-4-1', name: null, display_name: 'Claude Opus 4.1' },
            { id: 'claude-haiku-4-5', name: 'Haiku 别名', display_name: 'Claude Haiku 4.5' },
          ],
        }),
      );
      return;
    }
    if (mode === 'echo-credential') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: `leak-${FAKE_KEY}` }] }));
      return;
    }
    if (mode === 'echo-short-credential') {
      // 远端把短 Key 当作独立 token 回显在模型 id 里（P1-5 反例）
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [{ id: 'echo-abc7' }, { id: 'polaris-abc7-pro' }, { id: 'abc7' }],
        }),
      );
      return;
    }
    if (mode === 'bad-id') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'x'.repeat(300) }] }));
      return;
    }
    res.writeHead(500);
    res.end();
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address.port;
      resolve({
        state,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        port,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

export function codeOf(response) {
  return response?.error?.data?.code ?? null;
}

export function rpcCodeOf(response) {
  return response?.error?.code ?? null;
}

export async function readProvidersFile(dataDir) {
  const path = join(dataDir, 'kernel', 'providers.json');
  const text = await readFile(path, 'utf8');
  return { path, text, json: JSON.parse(text) };
}

// ---------------------------------------------------------------------------
// 内核（进程内）
// ---------------------------------------------------------------------------

/**
 * 拉起一个内核并接到控制面分发链上。
 *
 * `probeDeadlineMs` 只有显式传入才生效；不传时 `ProviderService` 用
 * `probe.ts` 的 `PROBE_DEADLINE_MS`（10s），生产默认值不因此改变。
 */
export async function startProviderKernel({ dataDir, testMode = false, probeDeadlineMs } = {}) {
  const { Kernel } = await import('../../dist/kernel/kernel.js');
  const { ControlApi } = await import('../../dist/control/index.js');
  const { startControlServer } = await import('../../dist/control/server.js');

  const kernel = new Kernel({
    dataDir,
    testMode,
    stubMode: 'respond',
    ...(probeDeadlineMs === undefined ? {} : { probeDeadlineMs }),
  });
  await kernel.start();

  const control = new ControlApi({ kernel, capability: 'control' });
  const token = randomBytes(32).toString('hex');
  const handle = await startControlServer({ control, token });

  let nextId = 1;
  /** 发请求并返回 RPC 信封（与拆分前 spawnKernel 的 call 同形）。 */
  const call = (method, params = {}) =>
    control.handle({ jsonrpc: '2.0', id: nextId++, method, params });

  /** 发请求并要求成功，返回 result。 */
  const must = async (method, params = {}) => {
    const res = await call(method, params);
    if (res.error !== undefined) {
      throw new Error(`${method} 失败：${res.error.data.code} ${res.error.message}`);
    }
    return res.result;
  };

  return {
    kernel,
    call,
    must,
    token,
    address: handle.address,
    async close() {
      await kernel.stop().catch(() => undefined);
      await handle.close().catch(() => undefined);
    },
  };
}

/**
 * 打开一条**真实 WebSocket** 控制连接（§17 非法 JSON 用例专用）。
 *
 * 走真实的 `startControlServer`，所以服务端的 JSON 解析 / 固定文案分支
 * 是被真正执行的，而不是在进程内直接构造响应。
 */
export async function openRawSocket({ address, token }) {
  const WebSocketMod = (await import('ws')).default;
  const ws = new WebSocketMod(address, {
    headers: { authorization: `Bearer ${token}` },
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return ws;
}

/** 在给定 socket 上发一段原始文本，等一条响应并解析。 */
export async function sendRawAndAwaitReply(ws, text, timeoutMs = 10_000) {
  const reply = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('未收到原始请求的响应')), timeoutMs);
    ws.once('message', (data) => {
      clearTimeout(timer);
      resolve(JSON.parse(String(data)));
    });
    ws.send(text);
  });
  return reply;
}
