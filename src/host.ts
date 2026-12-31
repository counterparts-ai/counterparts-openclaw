// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Resonant Ventures LLC
//
// The parts of OpenClaw's plugin API this plugin uses, as OpenClaw 2026.12.25 types them.
// Every field can be missing on another host version, so each is optional and checked.

export type MemoryAudience =
  | { kind: "owner-private"; agentId: string }
  | { kind: "conversation"; agentId: string; sessionKey: string; sessionId: string };

export type TurnContext = {
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  workspaceDir?: string;
  trigger?: string;
  senderId?: string;
  chatId?: string;
  requesterSenderId?: string;
  senderIsOwner?: boolean;
  memoryAudience?: MemoryAudience;
  assertInvocationCurrent?: () => void;
  assertMemoryAudienceCurrent?: () => void;
  inputProvenance?: { kind?: string };
  memoryFlush?: { flushId: string };
  backgroundRun?: { sourceSessionKey: string };
};

export type PromptBuildEvent = { prompt?: string; currentUserMessage?: string; currentUserMessageId?: string };
export type PromptBuildResult = { prependContext?: string; appendSystemContext?: string };
export type SessionStartEvent = { sessionId: string; sessionKey?: string; resumedFrom?: string };
export type SessionEndEvent = { sessionId: string; sessionKey?: string; reason?: string; nextSessionId?: string };

export type ToolResult = { content: Array<{ type: "text"; text: string }>; details: unknown };
export type AgentTool = {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(toolCallId: string, params: Record<string, unknown>): Promise<ToolResult>;
};

export type MemoryReference = { providerId: string; id: string };
export type MemoryAuthority =
  | { kind: "operator" }
  | { kind: "session"; sessionKey: string; sessionId?: string; audience?: MemoryAudience }
  | { kind: "host" };
export type MemoryCallerContext = { authority: MemoryAuthority; assertCurrent(): void };
export type MemoryHealth = { status: "ready" | "degraded" | "unavailable"; message?: string; details?: Record<string, unknown> };
export type MemorySearchPage = {
  hits: Array<{ reference: MemoryReference; excerpt: string; source?: string }>;
  coverage?: "complete" | "partial";
  warning?: string;
};
export type MemoryGetResult = { status: "ok"; reference: MemoryReference; text: string } | { status: "not_found" };
export type MemoryProviderHandle = {
  capabilities: { sources: readonly "memory"[]; pagination: boolean; candidates: readonly never[]; projectFilter: boolean };
  search(request: { query: string; maxResults?: number }): Promise<MemorySearchPage>;
  get(request: { reference: MemoryReference }): Promise<MemoryGetResult>;
  health(): Promise<MemoryHealth>;
  close(): Promise<void>;
};

export type MemoryCapability = {
  promptBuilder?: (params: { availableTools: Set<string> }) => string[];
  providerFlushPlanResolver?: () => {
    prompt: string;
    systemPrompt: string;
    persistenceToolNames: readonly string[];
    lookupToolNames?: readonly string[];
  } | null;
  providerRuntime?: {
    open(params: { agentId: string; context: MemoryCallerContext; purpose?: string }): Promise<{ provider: MemoryProviderHandle | null; error?: string }>;
  };
  recallToolNames?: readonly string[];
};

export type Logger = { debug?: (m: string) => void; info: (m: string) => void; warn: (m: string) => void };

export type PluginApi = {
  version?: string;
  pluginConfig?: unknown;
  registrationMode?: string;
  logger: Logger;
  runtime?: { state?: { resolveStateDir?: (env: NodeJS.ProcessEnv) => string } };
  on(hook: "before_prompt_build", handler: (event: PromptBuildEvent, ctx: TurnContext) => Promise<PromptBuildResult | undefined>, opts?: { timeoutMs?: number }): void;
  on(hook: "session_start", handler: (event: SessionStartEvent, ctx: TurnContext) => void): void;
  on(hook: "session_end", handler: (event: SessionEndEvent, ctx: TurnContext) => void): void;
  on(hook: "gateway_stop", handler: () => Promise<void>): void;
  registerTool(factory: (ctx: TurnContext) => AgentTool | null, opts: { name: string }): void;
  registerMemoryCapability(capability: MemoryCapability): void;
  registerService(service: {
    id: string;
    start(ctx: { stateDir?: string; workspaceDir?: string }): void | Promise<void>;
    stop?(): void | Promise<void>;
  }): void;
};
