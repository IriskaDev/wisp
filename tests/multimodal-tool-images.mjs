/**
 * MK31: Multimodal image delivery across OpenAI-compatible (incl. deepseek-flash) &
 * Anthropic Messages protocols, text-only model downgrade, tool `attachImages`,
 * ephemeral frame eviction in `EntityLoopRunner`, and zero memory/telemetry persistence.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { check, cleanup, exitCodeForFailures, makeDataDir, summary } from './lib/harness.mjs';

const testDir = fileURLToPath(new URL('.', import.meta.url));
const distDir = process.env['WISP_DIST']
  ? isAbsolute(process.env['WISP_DIST'])
    ? process.env['WISP_DIST']
    : resolve(testDir, process.env['WISP_DIST'])
  : resolve(testDir, '../dist');
const distUrl = (rel) => pathToFileURL(join(distDir, rel)).href;

const {
  GatewayRegistry,
  StubGateway,
  downgradeImagesForTextOnlyModel,
  estimateLlmContentApproxTokens,
  isExplicitlyTextOnlyModel,
  llmContentToPlainText,
} = await import(distUrl('provider/index.js'));
const { buildOpenAiBody, openAiCompatibleAdapter } = await import(
  distUrl('provider/protocol-registry.js')
);
const { buildAnthropicBody, splitSystemPrompt } = await import(
  distUrl('provider/anthropic-protocol.js')
);
const { CordisHost } = await import(distUrl('core-plugin/index.js'));
const { ToolRegistryService } = await import(distUrl('loop/tool-registry.js'));
const { registerKernelSafetyGuards } = await import(distUrl('loop/tool-pipeline.js'));
const { PromptRegistryService } = await import(distUrl('loop/prompt-registry.js'));
const { EntityLoopRunner } = await import(distUrl('loop/entity-loop.js'));
const { GlobalScheduler } = await import(distUrl('scheduler/index.js'));
const { QuotaLedger } = await import(distUrl('kernel/quota-ledger.js'));
const { Gate, ResultCommitFence } = await import(distUrl('kernel/gate.js'));
const { ManualClock } = await import(distUrl('kernel/clock.js'));
const { DEFAULT_POLICY } = await import(distUrl('kernel/policy.js'));
const { MemoryStore, MemoryProvisioner } = await import(distUrl('memory/index.js'));
const uiChannelPlugin = (await import(distUrl('builtin-plugins/ui-channel/index.js'))).default;

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';

async function runCase(label, fn) {
  try {
    await fn();
    check(label, true, 'ok');
  } catch (err) {
    check(label, false, err instanceof Error ? (err.stack ?? err.message) : String(err));
  }
}

await runCase('OpenAI protocol serializes multimodal parts cleanly for deepseek-flash', async () => {
  const body = JSON.parse(
    buildOpenAiBody({
      modelId: 'deepseek-flash',
      maxOutputTokens: null,
      messages: [
        { role: 'system', content: 'sys' },
        {
          role: 'user',
          content: [
            { type: 'text', text: '[工具视觉画面（仅本轮临时可见）]' },
            {
              type: 'image',
              mimeType: 'image/png',
              base64: TINY_PNG_BASE64,
              altText: 'first-person view',
              detail: 'high',
            },
          ],
        },
      ],
    }),
  );
  assert.equal(body.model, 'deepseek-flash');
  assert.equal(body.messages.length, 2);
  assert.ok(Array.isArray(body.messages[1].content));
  assert.deepEqual(body.messages[1].content[0], {
    type: 'text',
    text: '[工具视觉画面（仅本轮临时可见）]',
  });
  assert.deepEqual(body.messages[1].content[1], {
    type: 'image_url',
    image_url: {
      url: `data:image/png;base64,${TINY_PNG_BASE64}`,
      detail: 'high',
    },
  });

  const httpReq = openAiCompatibleAdapter.buildRequest({
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-test',
    request: {
      requestId: 'r1',
      providerId: 'p1',
      modelId: 'deepseek-flash',
      messages: [
        {
          role: 'user',
          content: [{ type: 'image', mimeType: 'image/jpeg', base64: TINY_PNG_BASE64 }],
        },
      ],
      maxOutputTokens: null,
      deadlineAt: Number.POSITIVE_INFINITY,
      signal: new AbortController().signal,
    },
  });
  const parsed = JSON.parse(httpReq.body);
  assert.equal(parsed.messages[0].content[0].type, 'image_url');
  assert.ok(parsed.messages[0].content[0].image_url.url.startsWith('data:image/jpeg;base64,'));
});

await runCase(
  'Anthropic protocol merges tool_result + multimodal user image keeping tool_result first',
  async () => {
    const split = splitSystemPrompt([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'look around' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ callId: 'tc_1', name: 'vision_look', arguments: {} }],
      },
      { role: 'tool', toolCallId: 'tc_1', name: 'vision_look', content: '{"ok":true}' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '[工具视觉画面（仅本轮临时可见）]' },
          { type: 'image', mimeType: 'image/png', base64: TINY_PNG_BASE64 },
        ],
      },
    ]);

    assert.equal(split.system, 'sys');
    assert.equal(split.messages.length, 3);
    const mergedUser = split.messages[2];
    assert.equal(mergedUser.role, 'user');
    assert.ok(Array.isArray(mergedUser.content));
    assert.equal(mergedUser.content[0].type, 'tool_result');
    assert.equal(mergedUser.content[1].type, 'text');
    assert.deepEqual(mergedUser.content[2], {
      type: 'image',
      source: {
        type: 'base64',
        media_type: 'image/png',
        data: TINY_PNG_BASE64,
      },
    });

    const body = JSON.parse(
      buildAnthropicBody({
        modelId: 'claude-3-7-sonnet',
        maxOutputTokens: 1024,
        messages: [
          {
            role: 'user',
            content: [{ type: 'image', mimeType: 'image/webp', base64: TINY_PNG_BASE64 }],
          },
        ],
      }),
    );
    assert.equal(body.messages[0].content[0].type, 'image');
    assert.equal(body.messages[0].content[0].source.media_type, 'image/webp');
  },
);

await runCase(
  'Text-only downgrade triggers ONLY for explicit text-only inputModalities',
  async () => {
    assert.equal(isExplicitlyTextOnlyModel(undefined), false);
    assert.equal(isExplicitlyTextOnlyModel([]), false);
    assert.equal(isExplicitlyTextOnlyModel(['text', 'image']), false);
    assert.equal(isExplicitlyTextOnlyModel(['text']), true);

    const msgs = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Frame:' },
          {
            type: 'image',
            mimeType: 'image/png',
            base64: TINY_PNG_BASE64,
            altText: 'MC oak forest 640x360',
          },
        ],
      },
    ];
    const downgraded = downgradeImagesForTextOnlyModel(msgs);
    assert.equal(typeof downgraded[0].content, 'string');
    assert.ok(downgraded[0].content.includes('当前模型不支持图像输入：MC oak forest 640x360'));
    assert.ok(!downgraded[0].content.includes(TINY_PNG_BASE64));

    const bigFakeBase64 = 'A'.repeat(200_000);
    const tokens = estimateLlmContentApproxTokens([
      { type: 'text', text: 'hi' },
      { type: 'image', mimeType: 'image/jpeg', base64: bigFakeBase64 },
    ]);
    assert.ok(tokens >= 1000 && tokens < 1100, `expected ~1000 tokens, got ${tokens}`);
    assert.ok(!llmContentToPlainText(msgs[0].content).includes(TINY_PNG_BASE64));
  },
);

await runCase(
  'EntityLoopRunner attaches tool images ephemerally, evicts prior frame, never persists to memory/telemetry',
  async () => {
    const dataDir = await makeDataDir('wisp-mm-');
    await mkdir(join(dataDir, 'kernel'), { recursive: true });

    const clock = new ManualClock(1_800_000_000_000);
    const gate = new Gate();
    gate.setPhase('running');
    const commitFence = new ResultCommitFence();
    const ledger = await QuotaLedger.open(join(dataDir, 'kernel', 'quota.journal'), {
      createIfMissing: true,
    });
    const policy = {
      ...DEFAULT_POLICY,
      global: { maxConcurrent: 4, requestsPerMinute: 100, requestsPerHour: 1000, tokensPerHour: null },
      providerDefaults: { maxConcurrent: 4, requestsPerMinute: null, requestsPerHour: null },
      entityDefaults: { maxConcurrent: 1, requestsPerMinute: 100, requestsPerHour: 1000 },
      taskTypes: { peer: { requestsPerHour: 100 }, idle: { requestsPerHour: 100 } },
    };

    const observedRequests = [];
    const toolEvents = [];
    const registry = new GatewayRegistry();
    const stub = new StubGateway('stub-mm', { mode: 'scripted', usageKnown: true });
    stub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'c1', name: 'test_vision_look', arguments: { tag: 'frame-1' } }],
        stopReason: 'tool_use',
      },
      {
        text: '',
        toolCalls: [{ callId: 'c2', name: 'test_plain_step', arguments: {} }],
        stopReason: 'tool_use',
      },
      {
        text: '',
        toolCalls: [{ callId: 'c3', name: 'ui_say', arguments: { text: 'I saw the frame!' } }],
        stopReason: 'tool_use',
      },
    ]);
    const origInvoke = stub.invoke.bind(stub);
    stub.invoke = async (req) => {
      observedRequests.push(structuredClone(req.messages));
      return origInvoke(req);
    };
    registry.register(stub);

    const bootId = `boot-${randomUUID()}`;
    const activeEntities = new Set();
    const makeStamp = (entityId) => ({
      bootId,
      entityId,
      runEpoch: 1,
      controlEpoch: 1,
      configVersion: 1,
      personaFingerprint: `sha256:${'a'.repeat(64)}`,
      session: null,
    });
    const isStampCurrent = (stamp) =>
      stamp.bootId === bootId && activeEntities.has(stamp.entityId)
        ? { ok: true }
        : { ok: false, reason: 'stale' };

    const scheduler = new GlobalScheduler({
      policy,
      ledger,
      clock,
      gate,
      registry,
      bootId,
      isCurrentStamp: isStampCurrent,
    });
    const memoryStore = new MemoryStore();
    await memoryStore.start();
    const provisioner = new MemoryProvisioner(memoryStore, dataDir);
    const host = new CordisHost({
      kernel: { bootId, dataDir, gate, clock, version: '0.2.0-test' },
    });
    const tools = new ToolRegistryService(host.rootCtx);
    const prompts = new PromptRegistryService(host.rootCtx);
    registerKernelSafetyGuards(tools, {
      gate,
      isCurrentStamp: (stamp) => isStampCurrent(stamp).ok,
      isEntityActive: (entityId) => activeEntities.has(entityId),
    });
    host.rootCtx.plugin(uiChannelPlugin);

    host.rootCtx.on('tools/result', (ev) => {
      toolEvents.push(ev);
    });
    tools.register({
      name: 'test_vision_look',
      description: 'Attach test image',
      mode: 'read',
      parameters: { type: 'object', properties: { tag: { type: 'string' } } },
      async execute(args, exec) {
        exec.attachImages?.([
          {
            type: 'image',
            mimeType: 'image/png',
            base64: TINY_PNG_BASE64,
            altText: `frame:${String(args.tag ?? '')}`,
          },
          {
            type: 'image',
            mimeType: 'image/gif',
            base64: TINY_PNG_BASE64,
          },
        ]);
        return { ok: true, tag: args.tag ?? '' };
      },
    });
    tools.register({
      name: 'test_plain_step',
      description: 'Plain text step',
      mode: 'read',
      parameters: { type: 'object', properties: {} },
      async execute() {
        return { ok: true };
      },
    });

    const runner = new EntityLoopRunner({
      scheduler,
      tools,
      prompts,
      gate,
      commitFence,
      clock,
      getWorkStamp: makeStamp,
      isCurrentStamp: isStampCurrent,
      isEntityActive: (entityId) => activeEntities.has(entityId),
      getEntityPolicy: () => policy.entityDefaults,
      maxInputTokens: policy.request.maxInputTokens,
    });
    host.entities.setTurnExecutor(runner.asExecutor());

    const entityId = randomUUID();
    const memory = await provisioner.openHandle(entityId);
    activeEntities.add(entityId);
    try {
      const files = {
        'IDENTITY.md': '我是测试实体。',
        'SAFETY.md': '遵守边界。',
        'SPEECH_STYLE.md': '简洁。',
        'RELATIONSHIPS.md': '测试关系。',
      };
      const scope = await host.entities.attachEntity({
        entityId,
        memory,
        persona: {
          files,
          fingerprint: `sha256:${'a'.repeat(64)}`,
          bytes: Object.fromEntries(
            Object.entries(files).map(([k, v]) => [k, Buffer.byteLength(v, 'utf8')]),
          ),
        },
        config: {
          schemaVersion: 1,
          id: entityId,
          displayName: 'MM',
          createdAt: '2026-12-13T00:00:00.000Z',
          updatedAt: '2026-12-13T00:00:00.000Z',
          configVersion: 1,
          persona: { dir: 'persona', fingerprint: `sha256:${'a'.repeat(64)}` },
          model: {
            providerId: 'stub-mm',
            modelId: 'deepseek-flash',
            params: {
              temperature: 0.7,
              topP: 1,
              maxOutputTokens: 256,
              contextWindowTokens: 16384,
              timeoutMs: 10_000,
            },
          },
          flags: { memory: 'full', idle: false },
        },
      });

      const outcome = await scope.enqueueTrigger({
        sourceKind: 'ui-user',
        sourceActorId: 'user-1',
        content: 'Look around then tell me.',
      });
      assert.equal(outcome.status, 'responded');
      assert.equal(observedRequests.length, 3);

      // Step 1 request MUST see the attached image right after tool result
      const step1 = observedRequests[1];
      const step1ImageMsgs = step1.filter(
        (m) =>
          m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p.type === 'image'),
      );
      assert.equal(step1ImageMsgs.length, 1);
      const imgParts = step1ImageMsgs[0].content.filter((p) => p.type === 'image');
      assert.equal(imgParts.length, 1, 'invalid image/gif must be filtered out');
      assert.equal(imgParts[0].base64, TINY_PNG_BASE64);

      // Step 2 request MUST have evicted Step 1's image to placeholder text
      const step2 = observedRequests[2];
      const step2ImageMsgs = step2.filter(
        (m) =>
          m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p.type === 'image'),
      );
      assert.equal(step2ImageMsgs.length, 0, 'prior frame must be evicted after next tool batch');
      assert.ok(
        step2.some((m) => m.role === 'user' && m.content === '[旧视觉帧已释放]'),
        'evicted frame placeholder must be present',
      );

      // Telemetry event must NOT leak base64 payload
      const visionEvent = toolEvents.find((e) => e.toolName === 'test_vision_look');
      assert.ok(visionEvent !== undefined);
      assert.ok(!JSON.stringify(visionEvent).includes(TINY_PNG_BASE64));

      // Memory turns must NOT store base64 payload
      const turns = await memory.readRecent(10);
      assert.ok(!JSON.stringify(turns).includes(TINY_PNG_BASE64));
    } finally {
      runner.dispose();
      stub.releaseAllBarriers();
      await host.dispose();
      memory.revoke();
      await memoryStore.stop();
      await ledger.close();
      await cleanup(dataDir);
    }
  },
);

summary();
process.exitCode = exitCodeForFailures();
