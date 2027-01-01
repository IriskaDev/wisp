/**
 * Unit & integration tests for Wisp Core's domain-neutral ACP delegation subsystem.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  AcpManager,
  AcpProfileStore,
  detectInstalledClis,
  isPermissionAllowed,
  registerAcpControl,
  startEphemeralMcpServer,
} from '../dist/acp/index.js';
import { projectAcpList, projectPluginConfigSchema } from '../dist/desktop/projection.js';
import { PluginLoaderV2 } from '../dist/core-plugin/plugin-loader.js';
import { readFile } from 'node:fs/promises';
import { Context } from '@deepseek-ai/cordis';

const execFileAsync = promisify(execFile);
const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)));
const BRIDGE_SCRIPT = resolve(HERE, '..', 'dist', 'acp', 'mcp-stdio-bridge.mjs');

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS  ${name}`);
}

const tempRoot = await mkdtemp(join(tmpdir(), 'wisp-acp-test-'));

// Mock ACP stdio agent script supporting both HTTP MCP and stdio-bridge modes,
// permission requests, config options, and assistant text chunks.
const mockAgentPath = join(tempRoot, 'mock-acp-agent.mjs');
await writeFile(
  mockAgentPath,
  `
import { spawn } from 'node:child_process';

const mode = process.env.MOCK_ACP_MODE || 'http';
const waitMs = Number(process.env.MOCK_ACP_WAIT_MS || '0');
const hbCount = Number(process.env.MOCK_ACP_HEARTBEAT_COUNT || '0');
const hbIntervalMs = Number(process.env.MOCK_ACP_HEARTBEAT_INTERVAL_MS || '0');
const silentMs = Number(process.env.MOCK_ACP_SILENT_MS || '0');
let buf = '';
let sessionCounter = 0;
let mcpServerSpec = null;
let lastPromptText = '';
let selectedConfig = {};
let permResults = [];

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

async function callMcpHttp(spec, toolName, args) {
  const headers = { 'Content-Type': 'application/json' };
  for (const h of spec.headers || []) headers[h.name] = h.value;
  // Verify server/discover
  const disc = await fetch(spec.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} }) });
  if (disc.status !== 200) throw new Error('discover failed: ' + disc.status);
  await fetch(spec.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-11-25' } }) });
  await fetch(spec.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) });
  const listRes = await (await fetch(spec.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }) })).json();
  const callRes = await (await fetch(spec.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: toolName, arguments: args } }) })).json();
  return { list: listRes.result.tools.map((t) => t.name), call: callRes.result };
}

function callMcpStdio(spec, toolName, args) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const item of spec.env || []) env[item.name] = item.value;
    const child = spawn(spec.command, spec.args, { stdio: ['pipe', 'pipe', 'pipe'], env });
    let out = '';
    child.stdout.on('data', (c) => {
      out += c.toString();
      const lines = out.split('\\n').filter(Boolean);
      if (lines.length >= 2) {
        const res = JSON.parse(lines[1]);
        child.stdin.end();
        resolve(res.result);
      }
    });
    child.on('error', reject);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: toolName, arguments: args } }) + '\\n');
  });
}

let pendingPerms = new Map();
let nextPermId = 100;
function askPerm(toolCall) {
  return new Promise((resolve) => {
    const id = 'p-' + (nextPermId++);
    pendingPerms.set(id, resolve);
    send({
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-1',
        toolCall,
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    });
  });
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id && pendingPerms.has(msg.id)) {
      const r = pendingPerms.get(msg.id);
      pendingPerms.delete(msg.id);
      r(msg.result);
      continue;
    }
    if (msg.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'Mock ACP', version: '1.0.0' },
          agentCapabilities: {
            promptCapabilities: { image: true },
            mcpCapabilities: { http: mode === 'http' },
            ...(mode === 'http' ? { _meta: { antigravity: { systemPrompt: { append: true } } } } : {}),
          },
        },
      });
    } else if (msg.method === 'session/new') {
      sessionCounter += 1;
      mcpServerSpec = (msg.params.mcpServers || [])[0] || null;
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessionId: 'sess-' + sessionCounter,
          models: { availableModels: [{ modelId: 'mock-pro', name: 'Mock Pro' }] },
          configOptions: [
            { id: 'model', category: 'model', type: 'select', options: [{ value: 'mock-pro', name: 'Mock Pro' }] },
            { id: 'thought_level', category: 'thought_level', type: 'select', options: [{ value: 'high', name: 'High' }] },
          ],
        },
      });
    } else if (msg.method === 'session/set_config_option') {
      selectedConfig[msg.params.configId] = msg.params.value;
      send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } });
    } else if (msg.method === 'session/prompt') {
      lastPromptText = msg.params.prompt[0].text;
      void (async () => {
        if (waitMs > 0) {
          await new Promise((r) => setTimeout(r, waitMs));
        }
        if (hbCount > 0 && hbIntervalMs > 0) {
          for (let h = 0; h < hbCount; h += 1) {
            await new Promise((r) => setTimeout(r, hbIntervalMs));
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: msg.params.sessionId,
                update: { sessionUpdate: 'agent_thought_chunk', content: { text: 'thinking ' + h } },
              },
            });
          }
        }
        if (silentMs > 0) {
          await new Promise((r) => setTimeout(r, silentMs));
        }
        const allowRes = await askPerm({
          name: 'call_mcp_tool',
          title: 'MCP Tool studio_peek',
          rawInput: { ServerName: mcpServerSpec?.name || '', ToolName: 'studio_peek', Arguments: {} },
        });
        const denyRes = await askPerm({
          name: 'run_command',
          title: 'Run shell',
          rawInput: { CommandLine: 'echo pwn' },
        });
        permResults = [allowRes?.outcome?.optionId, denyRes?.outcome?.optionId];
        let toolOut = null;
        if (mcpServerSpec) {
          if (mcpServerSpec.type === 'http') {
            const res = await callMcpHttp(mcpServerSpec, 'studio_peek', { tag: 'ok' });
            toolOut = { hasImage: res.call.content.some((c) => c.type === 'image'), tools: res.list };
          } else {
            const res = await callMcpStdio(mcpServerSpec, 'studio_peek', { tag: 'bridge' });
            toolOut = { hasImage: res.content.some((c) => c.type === 'image') };
          }
        }
        const payload = JSON.stringify({ mode, selectedConfig, permResults, toolOut, hasSysPrefix: lastPromptText.includes('[System Instructions]') });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { text: payload } } },
        });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 } } });
      })();
    } else if (msg.method === 'session/close') {
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
  }
});
`,
  'utf8',
);

try {
  await check('EphemeralMcpServer enforces auth, handles server/discover, and returns PNG image', async () => {
    const srv = await startEphemeralMcpServer({
      serverName: 'studio_test',
      tools: [
        {
          name: 'studio_peek',
          description: 'peek image',
          inputSchema: { type: 'object', properties: { tag: { type: 'string' } } },
          async execute(args) {
            return {
              content: { ok: true, tag: args.tag ?? null },
              images: [{ mimeType: 'image/png', base64: TINY_PNG_BASE64 }],
            };
          },
        },
      ],
    });
    try {
      const noAuth = await fetch(srv.url, { method: 'POST', body: '{}' });
      assert.strictEqual(noAuth.status, 401);

      const badMethod = await fetch(srv.url, { method: 'GET' });
      assert.strictEqual(badMethod.status, 405);

      const badPath = await fetch(srv.url.replace('/mcp', '/other'), { method: 'POST' });
      assert.strictEqual(badPath.status, 404);

      const headers = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${srv.token}`,
      };
      const disc = await (
        await fetch(srv.url, {
          method: 'POST',
          headers,
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} }),
        })
      ).json();
      assert.deepStrictEqual(disc.result, {});

      const notif = await fetch(srv.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
      });
      assert.strictEqual(notif.status, 202);

      const call = await (
        await fetch(srv.url, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'studio_peek', arguments: { tag: 'hello' } },
          }),
        })
      ).json();
      assert.strictEqual(call.result.content[0].type, 'text');
      assert.deepStrictEqual(JSON.parse(call.result.content[0].text), { ok: true, tag: 'hello' });
      assert.strictEqual(call.result.content[1].type, 'image');
      assert.strictEqual(call.result.content[1].mimeType, 'image/png');
      assert.strictEqual(call.result.content[1].data, TINY_PNG_BASE64);

      const unknown = await (
        await fetch(srv.url, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'missing_tool', arguments: {} },
          }),
        })
      ).json();
      assert.strictEqual(unknown.result.isError, true);
    } finally {
      await srv.close();
    }
  });

  await check('mcp-stdio-bridge.mjs forwards JSON-RPC + image attachments cleanly', async () => {
    const srv = await startEphemeralMcpServer({
      serverName: 'bridge_srv',
      tools: [
        {
          name: 'img_tool',
          description: 'img',
          inputSchema: { type: 'object', properties: {} },
          async execute() {
            return {
              content: { ok: true },
              images: [{ mimeType: 'image/png', base64: TINY_PNG_BASE64 }],
            };
          },
        },
      ],
    });
    try {
      const { stdout } = await new Promise((resolveRun, rejectRun) => {
        const proc = execFile(
          process.execPath,
          [BRIDGE_SCRIPT],
          { env: { ...process.env, WISP_MCP_URL: srv.url, WISP_MCP_TOKEN: srv.token } },
          (err, out, errOut) => {
            if (err) rejectRun(new Error(errOut || err.message));
            else resolveRun({ stdout: out });
          },
        );
        proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
        proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
        proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'img_tool', arguments: {} } })}\n`);
        proc.stdin.end();
      });
      const lines = stdout.trim().split('\n').filter(Boolean);
      assert.strictEqual(lines.length, 2);
      const callRes = JSON.parse(lines[1]);
      assert.strictEqual(callRes.result.content[1].type, 'image');
      assert.strictEqual(callRes.result.content[1].data, TINY_PNG_BASE64);
    } finally {
      await srv.close();
    }
  });

  await check('isPermissionAllowed strictly allowlists MCP tools and rejects host tools', async () => {
    const allowed = new Set(['studio_peek', 'studio_commit']);
    assert.strictEqual(
      isPermissionAllowed(
        { name: 'call_mcp_tool', rawInput: { ServerName: 'wisp_s', ToolName: 'studio_peek' } },
        'wisp_s',
        allowed,
      ),
      true,
    );
    assert.strictEqual(
      isPermissionAllowed(
        { name: 'call_mcp_tool', rawInput: { ServerName: 'other_s', ToolName: 'studio_peek' } },
        'wisp_s',
        allowed,
      ),
      false,
    );
    assert.strictEqual(isPermissionAllowed({ name: 'mcp__wisp_s__studio_commit' }, 'wisp_s', allowed), true);
    assert.strictEqual(isPermissionAllowed({ name: 'run_command', rawInput: { CommandLine: 'ls' } }, 'wisp_s', allowed), false);
    assert.strictEqual(isPermissionAllowed({ name: 'write_file' }, 'wisp_s', allowed), false);
    assert.strictEqual(isPermissionAllowed({ name: 'Bash' }, 'wisp_s', allowed), false);
  });

  await check('detectInstalledClis detects native and npx-adapter presets with zero host paths', async () => {
    const found = new Set(['agy', 'codex', 'npx']);
    const list = await detectInstalledClis(async (bin) => found.has(bin));
    const agy = list.find((p) => p.presetId === 'agy');
    const codex = list.find((p) => p.presetId === 'codex');
    const claude = list.find((p) => p.presetId === 'claude');
    assert.strictEqual(agy?.detected, true);
    assert.strictEqual(agy?.launchMode, 'native');
    assert.strictEqual(codex?.detected, true);
    assert.strictEqual(codex?.launchMode, 'npx-adapter');
    assert.strictEqual(codex?.defaultCommand, 'npx');
    assert.strictEqual(claude?.detected, false);
    for (const item of list) {
      assert.ok(!/[A-Za-z]:\\/.test(item.detectionNote));
    }
  });

  await check('AcpManager HTTP MCP run, stdio-bridge fallback, halt abort, store reload, control RPCs & projection', async () => {
    const dataDir = join(tempRoot, 'data');
    const mgr = new AcpManager({
      dataDir,
      bridgeScriptPath: BRIDGE_SCRIPT,
      commandProbe: async (bin) => bin === 'agy',
    });
    await mgr.init();

    // Register control RPCs
    const rpcHandlers = new Map();
    const unregister = registerAcpControl(
      {
        control: {
          register(m, h) {
            rpcHandlers.set(m, h);
            return () => rpcHandlers.delete(m);
          },
          notify() {},
        },
      },
      mgr,
    );

    const savedView = await rpcHandlers.get('acp.save')({
      id: 'mock-http',
      presetId: 'custom',
      displayName: 'Mock HTTP ACP',
      enabled: true,
      command: process.execPath,
      args: [mockAgentPath],
      model: 'mock-pro',
      thoughtLevel: 'high',
      timeoutMs: 60_000,
    });
    assert.strictEqual(savedView.profile.enabled, true);

    const probed = await rpcHandlers.get('acp.probe')({ id: 'mock-http' });
    assert.strictEqual(probed.profile.lastProbe.supportsHttpMcp, true);
    assert.strictEqual(probed.profile.lastProbe.availableModels[0].id, 'mock-pro');

    // Run HTTP MCP task
    const prevMode = process.env.MOCK_ACP_MODE;
    process.env.MOCK_ACP_MODE = 'http';
    const httpRes = await mgr.runTask({
      profileId: 'mock-http',
      prompt: 'design please',
      systemPromptAppend: 'Be concise.',
      mcpServerName: 'wisp_studio',
      tools: [
        {
          name: 'studio_peek',
          description: 'peek',
          inputSchema: { type: 'object', properties: { tag: { type: 'string' } } },
          async execute() {
            return {
              content: { ok: true },
              images: [{ mimeType: 'image/png', base64: TINY_PNG_BASE64 }],
            };
          },
        },
      ],
    });
    assert.strictEqual(httpRes.ok, true, httpRes.errorMessage);
    const httpParsed = JSON.parse(httpRes.text);
    assert.strictEqual(httpParsed.mode, 'http');
    assert.deepStrictEqual(httpParsed.selectedConfig, { model: 'mock-pro', thought_level: 'high' });
    assert.deepStrictEqual(httpParsed.permResults, ['allow', 'deny']);
    assert.strictEqual(httpParsed.toolOut.hasImage, true);
    assert.strictEqual(httpParsed.hasSysPrefix, false);
    assert.strictEqual(httpRes.toolCallsCount, 1);

    // Run stdio-bridge fallback task
    process.env.MOCK_ACP_MODE = 'stdio';
    const stdioRes = await mgr.runTask({
      profileId: 'mock-http',
      prompt: 'fallback test',
      systemPromptAppend: 'Fallback rules.',
      mcpServerName: 'wisp_studio',
      tools: [
        {
          name: 'studio_peek',
          description: 'peek',
          inputSchema: { type: 'object', properties: { tag: { type: 'string' } } },
          async execute() {
            return {
              content: { ok: true },
              images: [{ mimeType: 'image/png', base64: TINY_PNG_BASE64 }],
            };
          },
        },
      ],
    });
    assert.strictEqual(stdioRes.ok, true, stdioRes.errorMessage);
    const stdioParsed = JSON.parse(stdioRes.text);
    assert.strictEqual(stdioParsed.mode, 'stdio');
    assert.strictEqual(stdioParsed.toolOut.hasImage, true);
    assert.strictEqual(stdioParsed.hasSysPrefix, true);

    // Halt aborts in-flight task
    process.env.MOCK_ACP_MODE = 'http';
    process.env.MOCK_ACP_WAIT_MS = '5000';
    const runningPromise = mgr.runTask({
      profileId: 'mock-http',
      prompt: 'long task',
      timeoutMs: 30_000,
    });
    setTimeout(() => mgr.haltAll('test_halt'), 250);
    const haltedRes = await runningPromise;
    assert.strictEqual(haltedRes.ok, false);
    assert.strictEqual(haltedRes.errorCode, 'aborted');
    delete process.env.MOCK_ACP_WAIT_MS;

    // Unlimited total timeout (timeoutMs: 0) with heartbeats survives beyond idleTimeoutMs
    process.env.MOCK_ACP_HEARTBEAT_COUNT = '5';
    process.env.MOCK_ACP_HEARTBEAT_INTERVAL_MS = '90';
    let thoughtTicks = 0;
    const hbRes = await mgr.runTask({
      profileId: 'mock-http',
      prompt: 'deep thinking task',
      timeoutMs: 0,
      idleTimeoutMs: 250,
      onProgress: (ev) => {
        if (ev.kind === 'thought') thoughtTicks += 1;
      },
    });
    assert.strictEqual(hbRes.ok, true, hbRes.errorMessage);
    assert.strictEqual(thoughtTicks, 5);
    delete process.env.MOCK_ACP_HEARTBEAT_COUNT;
    delete process.env.MOCK_ACP_HEARTBEAT_INTERVAL_MS;

    // Unlimited total timeout (timeoutMs: 0) still terminates when completely silent past idleTimeoutMs
    process.env.MOCK_ACP_SILENT_MS = '800';
    const idleRes = await mgr.runTask({
      profileId: 'mock-http',
      prompt: 'hung task',
      timeoutMs: 0,
      idleTimeoutMs: 200,
    });
    assert.strictEqual(idleRes.ok, false);
    assert.strictEqual(idleRes.errorCode, 'timeout');
    assert.ok((idleRes.errorMessage || '').includes('空闲超时'), 'expected idle timeout message, got: ' + idleRes.errorMessage);
    delete process.env.MOCK_ACP_SILENT_MS;

    // Save timeoutMs: 0 and verify desktop projection accepts it
    const savedZero = await rpcHandlers.get('acp.save')({
      id: 'mock-http',
      presetId: 'custom',
      displayName: 'Mock HTTP ACP',
      enabled: true,
      command: process.execPath,
      args: [mockAgentPath],
      model: 'mock-pro',
      thoughtLevel: 'xhigh',
      timeoutMs: 0,
    });
    assert.strictEqual(savedZero.profile.timeoutMs, 0);
    const projectedZero = projectAcpList(await rpcHandlers.get('acp.list')({}));
    assert.ok(projectedZero.profiles.some((p) => p.id === 'mock-http' && p.timeoutMs === 0 && p.thoughtLevel === 'xhigh'));
    if (prevMode === undefined) delete process.env.MOCK_ACP_MODE;
    else process.env.MOCK_ACP_MODE = prevMode;

    // Store reload
    const storeReload = new AcpProfileStore(dataDir);
    await storeReload.load();
    assert.strictEqual(storeReload.get('mock-http')?.model, 'mock-pro');

    // Projection check + format: 'acp-profile' pass-through
    const listed = await rpcHandlers.get('acp.list')({});
    const projected = projectAcpList(listed);
    assert.ok(projected.profiles.some((p) => p.id === 'mock-http' && p.enabled === true));
    assert.ok(projected.profiles.some((p) => p.id === 'agy' && p.detected === true));

    const projectedSchema = projectPluginConfigSchema({
      type: 'object',
      properties: {
        extProfile: { type: 'string', format: 'acp-profile', default: '' },
      },
    });
    assert.strictEqual(projectedSchema.properties.extProfile.format, 'acp-profile');

    // Remove
    const rmRes = await rpcHandlers.get('acp.remove')({ id: 'mock-http' });
    assert.strictEqual(rmRes.removed, true);
    unregister();
    mgr.dispose();
  });

  await check('PluginLoaderV2 preserves format=acp-profile in list() configSchema and UI CSS/polling guards are in place', async () => {
    const loaderDir = join(tempRoot, 'loader-data');
    const pkgDir = join(loaderDir, 'plugins', 'node_modules', 'test-acp-schema-plugin');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(loaderDir, 'kernel'), { recursive: true });
    await mkdir(pkgDir, { recursive: true });
    await writeFile(
      join(pkgDir, 'package.json'),
      JSON.stringify({
        name: 'test-acp-schema-plugin',
        version: '1.0.0',
        type: 'module',
        main: './index.js',
        wisp: {
          pluginId: 'test-acp-schema-plugin',
          displayName: 'Test Schema',
          configSchema: './config-schema.json',
        },
      }),
    );
    await writeFile(
      join(pkgDir, 'config-schema.json'),
      JSON.stringify({
        type: 'object',
        properties: {
          extAcp: { type: 'string', title: 'External ACP', format: 'acp-profile', default: '' },
        },
      }),
    );
    await writeFile(join(pkgDir, 'index.js'), 'export default { name: "test-acp-schema-plugin", apply() {} };');
    await writeFile(
      join(loaderDir, 'kernel', 'plugins.json'),
      JSON.stringify({
        version: 2,
        plugins: [{ package: 'test-acp-schema-plugin', enabled: false, config: {} }],
      }),
    );

    const loader = new PluginLoaderV2({
      dataDir: loaderDir,
      rootCtx: new Context(),
      kernelVersion: '0.2.0',
    });
    const list = await loader.loadAll();
    const item = list.find((p) => p.package === 'test-acp-schema-plugin');
    assert.ok(item, 'plugin should appear in list');
    assert.strictEqual(item.configSchema?.properties?.extAcp?.format, 'acp-profile');
    await loader.disposeAll();

    // Verify style.css fixes checkbox width and view-companions.js preserves expanded play config panels
    const cssText = await readFile(resolve(HERE, '..', 'dist', 'desktop', 'renderer', 'style.css'), 'utf8');
    assert.ok(cssText.includes('.field input[type="checkbox"]'), 'style.css should reset checkbox width');
    const vcText = await readFile(resolve(HERE, '..', 'dist', 'desktop', 'renderer', 'view-companions.js'), 'utf8');
    assert.ok(vcText.includes('openEntityConfigPlugins'), 'view-companions.js should persist expanded play config panels');
    const appText = await readFile(resolve(HERE, '..', 'dist', 'desktop', 'renderer', 'app.js'), 'utf8');
    for (const fwd of [
      'window.wisp.providers.acpList()',
      'window.wisp.providers.acpDetect()',
      'window.wisp.providers.acpProbe(id)',
      'window.wisp.providers.acpSave(input)',
      'window.wisp.providers.acpRemove(id)',
    ]) {
      assert.ok(appText.includes(fwd), `app.js should forward ${fwd}`);
    }
  });

  console.log(`\nAll ${passed}/${passed} ACP delegation checks passed!`);
} finally {
  await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
}
