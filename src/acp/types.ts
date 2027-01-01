/**
 * Domain-neutral types for Wisp Core's external CLI / ACP delegation subsystem.
 */

export type AcpPresetId = 'agy' | 'claude' | 'codex' | 'gemini' | 'opencode' | 'custom';

export type AcpLaunchMode = 'native' | 'npx-adapter' | 'custom';

export interface AcpConfigOptionChoice {
  readonly value: string;
  readonly name: string;
  readonly description?: string;
}

export interface AcpModelOption {
  readonly id: string;
  readonly name: string;
}

export interface AcpProbedCapabilities {
  readonly agentName: string | null;
  readonly agentVersion: string | null;
  readonly supportsHttpMcp: boolean;
  readonly supportsImagePrompt: boolean;
  readonly supportsSystemPromptAppend: boolean;
  readonly availableModels: readonly AcpModelOption[];
  readonly thoughtLevelOptions: readonly AcpConfigOptionChoice[];
  readonly probedAtMs: number;
}

export interface AcpProfileRecord {
  readonly id: string;
  readonly presetId: AcpPresetId;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly command: string;
  readonly args: readonly string[];
  readonly model: string | null;
  readonly thoughtLevel: string | null;
  readonly timeoutMs: number;
  readonly lastProbe: AcpProbedCapabilities | null;
  readonly updatedAt: string;
}

export interface AcpDetectedPreset {
  readonly presetId: Exclude<AcpPresetId, 'custom'>;
  readonly displayName: string;
  readonly description: string;
  readonly detected: boolean;
  readonly launchMode: AcpLaunchMode;
  readonly defaultCommand: string;
  readonly defaultArgs: readonly string[];
  readonly detectionNote: string;
}

/**
 * Redacted view of an ACP profile exposed to desktop UI and control RPCs.
 * Contains zero host filesystem paths.
 */
export interface AcpProfileView {
  readonly id: string;
  readonly presetId: AcpPresetId;
  readonly displayName: string;
  readonly description: string;
  readonly configured: boolean;
  readonly enabled: boolean;
  readonly detected: boolean;
  readonly launchMode: AcpLaunchMode;
  readonly detectionNote: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly model: string | null;
  readonly thoughtLevel: string | null;
  readonly timeoutMs: number;
  readonly lastProbe: AcpProbedCapabilities | null;
  readonly updatedAt: string | null;
}

export interface AcpSaveInput {
  readonly id: string;
  readonly presetId?: AcpPresetId;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly command: string;
  readonly args: readonly string[];
  readonly model?: string | null;
  readonly thoughtLevel?: string | null;
  readonly timeoutMs?: number;
}

export const DEFAULT_ACP_TIMEOUT_MS = 0;
export const MIN_ACP_TIMEOUT_MS = 0;
export const MAX_ACP_TIMEOUT_MS = 86_400_000;
export const DEFAULT_ACP_IDLE_TIMEOUT_MS = 300_000;
export const MIN_ACP_IDLE_TIMEOUT_MS = 30_000;
export const MAX_ACP_IDLE_TIMEOUT_MS = 3_600_000;
export const ACP_PROFILE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
