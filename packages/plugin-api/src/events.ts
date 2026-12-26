/**
 * Cordis module augmentation declaring L0/L1 services on Context and
 * standardized lifecycle hooks on Events.
 */

import '@deepseek-ai/cordis';

import type { AcpService } from './acp.js';
import type { LlmService } from './llm.js';
import type {
  PreTurnState,
  StepPostLlmState,
  StepPreLlmState,
  TurnCommitState,
  TurnCommittedRecord,
} from './loop.js';
import type { PromptAssemblyState, PromptService } from './prompt.js';
import type {
  ToolExecState,
  ToolExecutionEvent,
  ToolPostExecState,
  ToolPreExecState,
  ToolService,
} from './tool.js';
import type {
  ControlService,
  EntityService,
  KernelService,
  PluginDataContext,
  SecretsService,
} from './types.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    kernel: KernelService;
    entities: EntityService;
    llm: LlmService;
    prompts: PromptService;
    tools: ToolService;
    control: ControlService;
    secrets: SecretsService;
    /**
     * Optional core service for delegating background tasks to external
     * ACP-compatible CLI agents configured by the user.
     */
    acp?: AcpService;
    /**
     * Mounted only on external-plugin child contexts. Absent on the root
     * context, so a plugin cannot read another plugin's directory.
     */
    readonly pluginData?: PluginDataContext;
  }

  interface Events {
    // Global kernel lifecycle
    'kernel/halt'(reason: string | null): Promise<void> | void;
    'kernel/resume'(): Promise<void> | void;
    // Entity loop hooks
    'agent/pre-turn'(state: PreTurnState): Promise<PreTurnState | void> | PreTurnState | void;
    'prompt/assemble'(
      state: PromptAssemblyState,
    ): Promise<PromptAssemblyState | void> | PromptAssemblyState | void;
    'step/pre-llm'(state: StepPreLlmState): Promise<StepPreLlmState | void> | StepPreLlmState | void;
    'step/post-llm'(
      state: StepPostLlmState,
    ): Promise<StepPostLlmState | void> | StepPostLlmState | void;
    'turn/commit'(state: TurnCommitState): Promise<TurnCommitState | void> | TurnCommitState | void;
    'turn/post-commit'(record: TurnCommittedRecord): Promise<void> | void;
    // Tool pipeline hooks
    'tools/pre-execute'(
      state: ToolPreExecState,
    ): Promise<ToolPreExecState | void> | ToolPreExecState | void;
    'tools/execute'(state: ToolExecState): Promise<ToolExecState | void> | ToolExecState | void;
    'tools/post-execute'(
      state: ToolPostExecState,
    ): Promise<ToolPostExecState | void> | ToolPostExecState | void;
    'tools/result'(event: ToolExecutionEvent): void;
    // LLM provider surface changes (plugin registration, auth, model catalog)
    'llm/providers-updated'(): void;
    'llm/models-updated'(providerId?: string): void;
  }
}

export {};
