/**
 * CLI 控制传输（design.md §4.5 / §1.3）。
 *
 * 结构：
 *   `main`（CLI 启动器）为自己拉起的独立 kernel-entry 子进程生成随机 control token，
 *   经**子进程环境**交付；父子 IPC 只回 ready 地址 / pid / bootId，**不广播 token**。
 *   内核监听 127.0.0.1 随机端口；CLI 用 Bearer token 接 WebSocket。
 *
 * 安全边界：
 *   - 拒绝带浏览器 Origin 的控制连接
 *   - 拒绝未鉴权请求
 *   - 拒绝 plugin / user 身份
 *   - CLI 不附着其他实例，不写 token 发现文件，不从锁文件领取凭据
 */

import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { timingSafeEqual } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';

import { WispError } from '../kernel/errors.js';
import type { ControlApi, RpcRequest, RpcResponse } from '../control/index.js';

export interface ControlServerDeps {
  readonly control: ControlApi;
  readonly token: string;
}

export interface ControlServerHandle {
  readonly port: number;
  readonly address: string;
  close(): Promise<void>;
}

const MAX_PAYLOAD_BYTES = 1_000_000;

export async function startControlServer(
  deps: ControlServerDeps,
): Promise<ControlServerHandle> {
  const server: Server = createServer((req, res) => {
    // HTTP 层先拒绝：未鉴权、带 Origin 的浏览器请求都不进入 WS
    res.statusCode = 401;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED', path: req.url } }));
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // 拒绝带浏览器 Origin 的控制连接
    if (req.headers.origin !== undefined) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const auth = req.headers['authorization'];
    const presented =
      typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!safeEqual(presented, deps.token)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws: WebSocket) => {
    // 每条连接都能收到 test.checkpoint 等通知
    const unsubscribe = deps.control.subscribe((notification) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(notification));
      }
    });
    ws.on('close', () => {
      unsubscribe();
    });
    ws.on('message', (data: unknown) => {
      void handleMessage(ws, data, deps.control);
    });
    ws.on('error', () => {
      /* 客户端断开 */
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0;

  return {
    port,
    address: `ws://127.0.0.1:${port}`,
    async close(): Promise<void> {
      for (const client of wss.clients) {
        try {
          client.close();
        } catch {
          /* 已关闭 */
        }
      }
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

async function handleMessage(
  ws: WebSocket,
  data: unknown,
  control: ControlApi,
): Promise<void> {
  let request: RpcRequest;
  const text = typeof data === 'string' ? data : String(data);

  // 第一步：只做 JSON 解析。这一段的失败一定是"不是合法 JSON"。
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // 不能把 JSON.parse 的 SyntaxError.message 原样发回：它可能带输入片段
    // （design.md §4.5 最后一条）。固定文案 + 既有稳定码。
    const response: RpcResponse = {
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32600,
        message: '请求不是合法 JSON',
        data: { code: 'INVALID_JSON' },
      },
    };
    ws.send(JSON.stringify(response));
    return;
  }

  // 第二步：结构校验。失败是「结构不对」，不是「不是 JSON」——
  // 用不同文案，避免"params 不是对象"被报成"请求不是合法 JSON"（P1-6）。
  try {
    if (typeof parsed !== 'object' || parsed === null) {
      throw new WispError('INVALID_PARAMS', '请求必须是 JSON 对象');
    }
    const obj = parsed as Record<string, unknown>;
    if (typeof obj['method'] !== 'string') {
      throw new WispError('INVALID_PARAMS', 'method 必须是字符串');
    }
    request = {
      ...(typeof obj['jsonrpc'] === 'string' ? { jsonrpc: obj['jsonrpc'] } : {}),
      ...('id' in obj ? { id: obj['id'] } : {}),
      method: obj['method'],
      params: obj['params'],
    };
  } catch (err: unknown) {
    const code = err instanceof WispError ? err.code : 'INVALID_PARAMS';
    const message = err instanceof WispError ? err.message : '请求结构非法';
    const response: RpcResponse = {
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32600,
        message,
        data: { code },
      },
    };
    ws.send(JSON.stringify(response));
    return;
  }

  // 按 id 关联：同一连接上的请求互不阻塞（halt 不会被挂起的请求挡住）
  const response = await control.handle(request);
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(response));
  }
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.byteLength !== bb.byteLength) return false;
  return timingSafeEqual(ab, bb);
}
