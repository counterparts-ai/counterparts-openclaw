// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Resonant Ventures LLC
//
// Counterparts in OpenClaw's memory slot: OpenClaw's hooks, tools and memory capability, mapped onto the engine.
//
//   before_prompt_build   the wake (system context) and what recall finds for the message
//   tools                 remember, recall, delete_memory, session_end, self_page and the rest
//   memory capability     guidance for the prompt, the save before compaction, status and search
//   session_start / _end  start the server; carry or forget the session
//   service, gateway_stop start with the Gateway, shut the server down with it
import path from "node:path";
import { Engine, GUIDANCE, TOOL_NAMES, optionsFrom, recallEntries, textOf } from "./engine.js";
import * as launch from "./launch.js";
export const ID = "counterparts";
export const VERSION = "0.1.0";
const PRIVATE = "Counterparts is the owner's private memory. It is opened only on a turn OpenClaw recognises as the owner's own, and this is not one " +
    "(a group, a chat with someone else, or a turn OpenClaw could not place).";
const LABELS = {
    remember: "Remember",
    recall: "Recall",
    delete_memory: "Delete memory",
    session_end: "Hand back",
    self_page: "Self page",
    chapter: "Chapter",
    counterparts_status: "Memory status",
    meet: "Meet",
    dream: "Dream",
    reflect: "Reflect",
};
const FLUSH_SYSTEM = "Earlier turns of this conversation are about to be compressed. Only what is saved to Counterparts memory survives that.";
const FLUSH_PROMPT = "Save what matters from this conversation that is not saved yet: decisions, facts about the person, unfinished work. " +
    "Use `remember`, one memory per call, in your own words. If nothing needs saving, reply NO_REPLY.";
// One engine (so one server process) for the plugin, however many times OpenClaw registers it.
let shared = null;
function engineFor(api) {
    const key = JSON.stringify(api.pluginConfig ?? {});
    if (shared?.key !== key) {
        void shared?.engine.shutdown();
        const engine = new Engine(optionsFrom(api.pluginConfig), {
            clientVersion: api.version ?? VERSION,
            log: (level, message) => (level === "warn" ? api.logger.warn(message) : level === "info" ? api.logger.info(message) : api.logger.debug?.(message)),
        });
        shared = { key, engine };
    }
    shared.engine.open();
    return shared.engine;
}
/** The engine the plugin is using now, for tests and status. */
export function currentEngine() {
    return shared?.engine ?? null;
}
/** Whether this turn may see the owner's memory. */
export function allowed(ctx, audienceSetting, deps = {}) {
    if (safeIncognito(ctx.sessionKey, deps))
        return false;
    if (audienceSetting === "any")
        return true;
    // Only an audience OpenClaw itself granted opens the memory. A turn it did not place (a
    // webhook, the Gateway `agent` method, a session with no chat type) gets nothing: OpenClaw
    // says not to infer the owner from sender fields or session keys, so nothing is inferred.
    return ctx.memoryAudience?.kind === "owner-private";
}
function safeIncognito(sessionKey, deps) {
    try {
        return Boolean(sessionKey) && Boolean(deps.isIncognito?.(sessionKey));
    }
    catch {
        return false;
    }
}
const keyOf = (ctx) => ctx.sessionId || ctx.sessionKey || "default";
function toolResult(text, details = {}) {
    return { content: [{ type: "text", text }], details };
}
export function register(api, deps = {}) {
    const engine = engineFor(api);
    const audienceSetting = api.pluginConfig?.audience;
    // The OpenClaw session id each session key last had: a detached run finds its session by it.
    const latest = new Map();
    const useStateDir = (stateDir) => {
        try {
            const dir = stateDir || api.runtime?.state?.resolveStateDir?.(process.env);
            if (dir && !engine.options.cacheDir)
                engine.options.cacheDir = path.join(dir, "counterparts");
        }
        catch {
            // no cache: the short descriptions are used until the server is up
        }
    };
    useStateDir();
    const seen = (ctx) => {
        if (ctx.sessionKey && ctx.sessionId)
            latest.set(ctx.sessionKey, ctx.sessionId);
        if (ctx.workspaceDir && !engine.options.scope)
            engine.options.scope = ctx.workspaceDir;
    };
    // -- what reaches the model with a message -------------------------------------------
    api.on("before_prompt_build", async (event, ctx) => {
        try {
            if (!allowed(ctx, audienceSetting, deps))
                return undefined;
            engine.open();
            seen(ctx);
            const origin = ctx.inputProvenance?.kind;
            const userTurn = (ctx.trigger === undefined || ctx.trigger === "user") && origin !== "inter_session" && origin !== "internal_system";
            // The request itself, not the prompt with history added. Older hosts leave it out.
            const message = typeof event.currentUserMessage === "string" ? event.currentUserMessage : userTurn ? (event.prompt ?? "") : "";
            const got = await engine.prefetch(keyOf(ctx), message, {
                messageId: event.currentUserMessageId,
                // A wake starts a session and can use up the day's reminders: only a person's message starts one.
                mayWake: userTurn && message.trim().length > 0,
            });
            const out = {};
            // The wake is the same text for the whole session, so it sits in the system context
            // (stable between turns); what was recalled belongs to this message only.
            if (got.wake)
                out.appendSystemContext = got.wake;
            if (got.recall)
                out.prependContext = got.recall;
            return out.appendSystemContext || out.prependContext ? out : undefined;
        }
        catch (error) {
            api.logger.warn(`Counterparts: nothing added to this turn (${error instanceof Error ? error.message : error})`);
            return undefined;
        }
    }, 
    // The engine's own waits (5 s for a wake, 1.5 s for recall) end well inside this.
    { timeoutMs: 12_000 });
    // -- the tools ------------------------------------------------------------------------
    for (const name of TOOL_NAMES) {
        api.registerTool((ctx) => {
            const schema = engine.toolSchemas().find((t) => t.name === name);
            if (!schema)
                return null; // not offered with `tools: "core"`
            return {
                name,
                label: LABELS[name] ?? name,
                description: schema.description,
                parameters: schema.parameters,
                async execute(_toolCallId, params) {
                    if (!allowed(ctx, audienceSetting, deps))
                        return toolResult(JSON.stringify({ error: PRIVATE }));
                    // The run can be superseded and the audience withdrawn (a reset, a reassigned
                    // session) while it goes on: checked before the call, and again before the answer.
                    const current = () => {
                        ctx.assertInvocationCurrent?.();
                        if (audienceSetting !== "any")
                            ctx.assertMemoryAudienceCurrent?.();
                    };
                    current();
                    engine.open();
                    const detached = Boolean(ctx.memoryFlush);
                    let key = keyOf(ctx);
                    if (detached) {
                        // The save before compaction runs in a session of its own: use the
                        // conversation's session if it has one, and wake nothing for it. Only a run a
                        // plugin started names its source (`backgroundRun`); OpenClaw's own does not.
                        const source = latest.get(ctx.backgroundRun?.sourceSessionKey ?? ctx.sessionKey ?? "");
                        if (engine.sessionOf(key) === null && source)
                            key = source;
                    }
                    else {
                        seen(ctx);
                    }
                    const answer = await engine.callTool(name, params, key, { detached });
                    current();
                    // The save before compaction counts a tool that returns as a save that happened.
                    if (detached && answer.isError)
                        throw new Error(answer.text);
                    return toolResult(answer.text, answer.structured ?? {});
                },
            };
        }, { name });
    }
    // -- the memory slot --------------------------------------------------------------------
    const reader = (context) => {
        const authority = context.authority;
        const mayRead = audienceSetting === "any" || (authority.kind === "session" && authority.audience?.kind === "owner-private");
        return {
            capabilities: { sources: ["memory"], pagination: false, candidates: [], projectFilter: false },
            async search(request) {
                if (!mayRead)
                    return { hits: [], coverage: "partial", warning: PRIVATE };
                context.assertCurrent();
                const result = await engine.lookup({ question: String(request.query ?? "").slice(0, 500) });
                if (!result)
                    return { hits: [], coverage: "partial", warning: engine.health().message };
                context.assertCurrent();
                const hits = recallEntries(result)
                    .filter((entry) => entry.id)
                    .slice(0, request.maxResults && request.maxResults > 0 ? request.maxResults : 8)
                    .map((entry) => ({ reference: { providerId: ID, id: entry.id }, excerpt: entry.lines.join("\n"), source: "memory" }));
                return { hits, coverage: "complete" };
            },
            async get(request) {
                if (request.reference?.providerId !== ID)
                    return { status: "not_found" };
                if (!mayRead)
                    throw new Error(PRIVATE);
                context.assertCurrent();
                const result = await engine.lookup({ handle: request.reference.id });
                if (!result)
                    throw new Error(engine.health().message);
                context.assertCurrent();
                const body = textOf(result);
                if (result.isError || !body.trim())
                    return { status: "not_found" };
                return { status: "ok", reference: { providerId: ID, id: request.reference.id }, text: body };
            },
            async health() {
                // Local checks only: which server a session would start, or why none can.
                const health = engine.health();
                if (health.status !== "degraded" || engine.options.command)
                    return health;
                const rt = launch.runtime();
                return {
                    status: "ready",
                    message: `Starts with the first message of a session: ${launch.describe(rt)}. ` +
                        "It is used only in chats OpenClaw recognises as the owner's: if the agent remembers nothing in your own direct chat, " +
                        "check that your sender id is in `commands.ownerAllowFrom`, and look for `memory_audience_denied` in the Gateway log.",
                };
            },
            async close() {
                // nothing held per caller
            },
        };
    };
    api.registerMemoryCapability({
        promptBuilder: ({ availableTools }) => (availableTools.has("remember") || availableTools.has("recall") ? [...GUIDANCE, ""] : []),
        providerFlushPlanResolver: () => ({
            prompt: FLUSH_PROMPT,
            systemPrompt: FLUSH_SYSTEM,
            persistenceToolNames: ["remember"],
            lookupToolNames: ["recall"],
        }),
        providerRuntime: { open: async ({ context }) => ({ provider: reader(context) }) },
        recallToolNames: ["recall"],
    });
    // -- sessions and the server's life ---------------------------------------------------
    api.on("session_start", (event, ctx) => {
        // Nothing starts here: this hook is not told whose session it is. The server starts with
        // the Gateway (the service below) or with the owner's first message.
        if (event.resumedFrom)
            engine.carry(event.resumedFrom, event.sessionId);
        if (event.sessionKey ?? ctx.sessionKey)
            latest.set((event.sessionKey ?? ctx.sessionKey), event.sessionId);
    });
    api.on("session_end", (event) => {
        // No model here, so nothing is handed back from this hook: the model hands back itself,
        // with the session_end tool. A compacted conversation keeps its Counterparts session.
        if (event.reason === "compaction" && event.nextSessionId)
            engine.carry(event.sessionId, event.nextSessionId);
        else if (event.reason !== "shutdown" && event.reason !== "restart")
            engine.end(event.sessionId);
    });
    api.on("gateway_stop", async () => {
        await engine.shutdown();
    });
    api.registerService({
        id: ID,
        start(ctx) {
            engine.open();
            useStateDir(ctx?.stateDir);
            if (ctx?.workspaceDir && !engine.options.scope)
                engine.options.scope = ctx.workspaceDir;
            const health = engine.options.command ? null : engine.health();
            if (health?.status === "unavailable")
                api.logger.warn(`Counterparts memory is off: ${health.message}`);
            else
                engine.warm();
        },
        async stop() {
            await engine.shutdown();
        },
    });
}
