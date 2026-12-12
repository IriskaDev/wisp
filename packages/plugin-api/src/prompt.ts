/**
 * L1 cache-safe prompt section and dynamic context assembly contracts.
 */

import type { LlmMessage, ToolSchema } from './llm.js';
import type { EntityScope, LoopKind } from './loop.js';
import type { TriggerEnvelope } from './types.js';

/** Static system prompt section ordered into the stable prefix for KV cache reuse. */
export interface PromptSection {
  readonly name: string;
  readonly order: number;
  readonly text: string;
  /** Visible loop kinds or 'all'; defaults to ['main']. */
  readonly loops?: readonly LoopKind[] | 'all';
}

/** Dynamic per-turn context provider rendered after recent turns and before the trigger. */
export interface PromptContextProvider {
  readonly name: string;
  readonly order: number;
  /** Visible loop kinds or 'all'; defaults to ['main']. */
  readonly loops?: readonly LoopKind[] | 'all';
  /**
   * When to refresh this provider across multi-step tool calls in a single turn:
   * - `'always'` (default): re-render on every step and inject diffs into `[dynamic_context_delta]`.
   * - `'turn-start-only'`: render only at step 0; keep frozen mid-turn to avoid token bloat & KV-Cache churn.
   */
  readonly stepRefresh?: 'always' | 'turn-start-only';
  render(
    scope: EntityScope,
    trigger: TriggerEnvelope,
    context?: { readonly absorbedTriggers?: readonly TriggerEnvelope[] },
  ): Promise<string | null> | string | null;
}

export interface PromptDynamicEntry {
  readonly name: string;
  readonly order: number;
  readonly text: string;
}

export interface PromptRecentTurn {
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly createdAtMs?: number;
  readonly speaker?: string;
}

/** Mutable pipeline state threaded through the prompt/assemble hook. */
export interface PromptAssemblyState {
  readonly scope: EntityScope;
  readonly loopId: string;
  readonly loopKind: LoopKind;
  readonly trigger: TriggerEnvelope;
  readonly absorbedTriggers?: readonly TriggerEnvelope[];
  readonly step: number;
  sections: PromptSection[];
  memorySnippets: string[];
  recentTurns: PromptRecentTurn[];
  /** Whether recent desktop 1v1 chat history should be included; hooks may override per turn. */
  includeRecentChat?: boolean;
  /** Recent external-channel dialogue turns, strictly isolated from desktop chat history. */
  recentExternalTurns?: PromptRecentTurn[];
  /** Whether recent external-channel dialogue history should be included; hooks may override per turn. */
  includeRecentExternalDialogue?: boolean;
  dynamicContexts: PromptDynamicEntry[];
  deferredNotes: string[];
  visibleTools: ToolSchema[];
  messages: LlmMessage[];
  budgetTokens: number;
}

export interface PromptService {
  section(spec: PromptSection): () => void;
  context(provider: PromptContextProvider): () => void;
  listSections(loopKind?: LoopKind): readonly PromptSection[];
  listContextProviders(loopKind?: LoopKind): readonly PromptContextProvider[];
}
