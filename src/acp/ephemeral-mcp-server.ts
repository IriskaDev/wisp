/**
 * Ephemeral loopback Streamable HTTP MCP server for exposing in-process plugin
 * tools (including PNG/image attachments) to an external ACP agent turn.
 *
 * Security:
 *   - Binds strictly to `127.0.0.1` port `0`
 *   - Path strictly `/mcp`, method strictly `POST`
 *   - Constant-time Bearer token authentication (32 random bytes per session)
 *   - 16 MiB request body cap
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AcpTaskTool, Json } from '@wisp/plugin-api';

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MCP_PATH = '/mcp';

export interface EphemeralMcpServerOptions {
  readonly serverName: string;
  readonly tools: readonly AcpTaskTool[];
  readonly signal?: AbortSignal;
  readonly onToolEvent?: (event: { kind: 'call' | 'result'; toolName: string; isError?: boolean }) => void;
}

export interface EphemeralMcpServerHandle {
  readonly url: string;
  readonly token: string;
  readonly serverName: string;
  readonly allowedToolNames: ReadonlySet<string>;
  getToolCallsCount(): number;
  close(): Promise<void>;
}

interface JsonRpcRequest {
  readonly jsonrpc?: unknown;
  readonly id?: string | number | null;
  readonly method?: unknown;
  readonly params?: unknown;
}

function constantTimeBearerMatch(header: string | undefined, expectedToken: string): boolean {
  if (typeof header !== 'string') return false;
  const expected = `Bearer ${expectedToken}`;
  const a = Buffer.from(header, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readJsonBody(req: IncomingMessage): Promise<JsonRpcRequest> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        reject(new Error('MCP request body exceeds 16 MiB limit'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        const parsed = JSON.parse(raw) as unknown;
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('MCP body must be a JSON object'));
          return;
        }
        resolve(parsed as JsonRpcRequest);
      } catch {
        reject(new Error('MCP body is not valid JSON'));
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function writeJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(payload, 'utf8')),
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
}

export async function startEphemeralMcpServer(
  options: EphemeralMcpServerOptions,
): Promise<EphemeralMcpServerHandle> {
  const token = randomBytes(32).toString('hex');
  const sessionId = randomBytes(16).toString('hex');
  const toolMap = new Map<string, AcpTaskTool>();
  for (const t of options.tools) {
    toolMap.set(t.name, t);
  }
  const allowedToolNames = new Set(toolMap.keys());
  let toolCallsCount = 0;
  let closed = false;

  const fallbackAbort = new AbortController();
  const effectiveSignal = options.signal ?? fallbackAbort.signal;

  const server = createServer((req, res) => {
    void (async () => {
      const reqUrl = (req.url ?? '').split('?')[0];
      if (reqUrl !== MCP_PATH) {
        writeJson(res, 404, { error: 'not_found' });
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { Allow: 'POST' });
        res.end();
        return;
      }
      if (!constantTimeBearerMatch(req.headers.authorization, token)) {
        writeJson(res, 401, { error: 'unauthorized' });
        return;
      }

      let msg: JsonRpcRequest;
      try {
        msg = await readJsonBody(req);
      } catch (err) {
        writeJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32700,
            message: err instanceof Error ? err.message : 'Invalid JSON',
          },
        });
        return;
      }

      const id = msg.id;
      const method = typeof msg.method === 'string' ? msg.method : '';

      // Notifications have no id and expect HTTP 202 with empty body.
      if (id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }

      if (method === 'server/discover') {
        writeJson(res, 200, { jsonrpc: '2.0', id, result: {} });
        return;
      }

      if (method === 'initialize') {
        const params =
          msg.params !== null && typeof msg.params === 'object' && !Array.isArray(msg.params)
            ? (msg.params as Record<string, unknown>)
            : {};
        const proto =
          typeof params['protocolVersion'] === 'string' && params['protocolVersion'].trim() !== ''
            ? params['protocolVersion']
            : '2025-03-26';
        writeJson(
          res,
          200,
          {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: proto,
              capabilities: { tools: {} },
              serverInfo: {
                name: options.serverName,
                version: '0.1.0',
              },
            },
          },
          { 'Mcp-Session-Id': sessionId },
        );
        return;
      }

      if (method === 'ping') {
        writeJson(res, 200, { jsonrpc: '2.0', id, result: {} });
        return;
      }

      if (method === 'tools/list') {
        writeJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            tools: options.tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
            })),
          },
        });
        return;
      }

      if (method === 'tools/call') {
        const params =
          msg.params !== null && typeof msg.params === 'object' && !Array.isArray(msg.params)
            ? (msg.params as Record<string, unknown>)
            : {};
        const toolName = typeof params['name'] === 'string' ? params['name'] : '';
        const rawArgs = params['arguments'];
        const toolArgs =
          rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
            ? (rawArgs as Record<string, Json>)
            : {};

        const tool = toolMap.get(toolName);
        if (!tool) {
          writeJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: `Unknown tool: ${toolName}` }],
            },
          });
          return;
        }

        toolCallsCount += 1;
        options.onToolEvent?.({ kind: 'call', toolName });
        try {
          const out = await tool.execute(toolArgs, effectiveSignal);
          const contentBlocks: Array<Record<string, unknown>> = [
            {
              type: 'text',
              text: typeof out.content === 'string' ? out.content : JSON.stringify(out.content),
            },
          ];
          if (out.images && out.images.length > 0) {
            for (const img of out.images) {
              contentBlocks.push({
                type: 'image',
                data: img.base64,
                mimeType: img.mimeType,
              });
            }
          }
          options.onToolEvent?.({
            kind: 'result',
            toolName,
            ...(out.isError ? { isError: true } : {}),
          });
          writeJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: {
              content: contentBlocks,
              ...(out.isError ? { isError: true } : {}),
            },
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          options.onToolEvent?.({ kind: 'result', toolName, isError: true });
          writeJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message }) }],
            },
          });
        }
        return;
      }

      writeJson(res, 200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    })();
  });
  server.requestTimeout = 0;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  if (addr === null || typeof addr === 'string') {
    server.close();
    throw new Error('Failed to bind ephemeral MCP server on loopback');
  }

  return {
    url: `http://127.0.0.1:${addr.port}${MCP_PATH}`,
    token,
    serverName: options.serverName,
    allowedToolNames,
    getToolCallsCount: () => toolCallsCount,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      fallbackAbort.abort('mcp_server_closed');
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      });
    },
  };
}
