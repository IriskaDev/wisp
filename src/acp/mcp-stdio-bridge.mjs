#!/usr/bin/env node
/**
 * Zero-dependency stdio-to-HTTP MCP bridge for ACP agents that do not advertise
 * `mcpCapabilities.http: true`.
 *
 * Reads newline-delimited JSON-RPC from stdin, forwards each message via HTTP POST
 * to `WISP_MCP_URL` with `Authorization: Bearer <WISP_MCP_TOKEN>`, and writes
 * non-202 JSON responses back to stdout.
 */

const url = process.env.WISP_MCP_URL;
const token = process.env.WISP_MCP_TOKEN;

if (!url || !token) {
  process.stderr.write('[wisp-mcp-bridge] Missing WISP_MCP_URL or WISP_MCP_TOKEN\n');
  process.exit(1);
}

let buffer = '';
let chain = Promise.resolve();

async function forwardLine(line) {
  const trimmed = line.trim();
  if (trimmed === '') return;

  let parsedId = null;
  let isNotification = false;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object') {
      if (Object.prototype.hasOwnProperty.call(parsed, 'id')) {
        parsedId = parsed.id;
      } else {
        isNotification = true;
      }
    }
  } catch {
    return;
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: trimmed,
    });
    if (res.status === 202) {
      return;
    }
    const text = await res.text();
    if (text.trim() !== '') {
      process.stdout.write(`${text.trim()}\n`);
    }
  } catch (err) {
    if (!isNotification) {
      const message = err instanceof Error ? err.message : String(err);
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: parsedId,
          error: { code: -32000, message: `MCP bridge error: ${message}` },
        })}\n`,
      );
    }
  }
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    chain = chain.then(() => forwardLine(line));
  }
});

process.stdin.on('end', () => {
  if (buffer.trim() !== '') {
    const rest = buffer;
    buffer = '';
    chain = chain.then(() => forwardLine(rest));
  }
  void chain.finally(() => {
    process.exitCode = 0;
  });
});

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
