// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Resonant Ventures LLC
//
// What the plugin does, with no OpenClaw imports: sessions, wake, recall, tools.
//
// Rules kept here:
//
// - the server starts lazily and in the background, never while the plugin registers;
// - one Counterparts session per OpenClaw session, the id `wake` returned;
// - a dead server is restarted once per call; a server that will not start is left alone
//   for a while instead of being retried on every turn;
// - every call has a timeout, and nothing in the turn path rejects.

import fs from "node:fs";
import path from "node:path";

import * as launch from "./launch.js";
import { McpError, StdioMcpClient, type McpResult, type McpTool } from "./mcp.js";

export const TOOLS_CACHE = "tools.json";
export const CORE_TOOLS = ["remember", "recall", "delete_memory", "session_end", "self_page"] as const;
// The server tool each plugin tool is sent to, where the name differs.
export const SERVER_TOOL: Record<string, string> = { delete_memory: "remember", counterparts_status: "status" };
// Plugin tools that are always described here: the server has no tool of that shape.
const OWN_SHAPE = new Set(["delete_memory"]);
// Plugin tools that keep the plugin's short description, with the server's arguments.
const SHORT_DESCRIPTION = new Set(["recall"]);
// A session the server no longer takes: quiet for hours, or let go.
const SESSION_GONE = new Set(["session-not-live", "session-unknown"]);
// The server lets a session go after four quiet hours; wake again a little before that.
export const IDLE_LIMIT_MS = 3.5 * 3600 * 1000;
export const STILL_STARTING = "Counterparts memory is still starting. Try again in a moment.";
export const WAKE_HEADER = "## Counterparts: your memory's wake for this session";
export const RECALL_HEADER = "## Counterparts: recalled for this message (may be unrelated)";

export type ToolSchema = { name: string; description: string; parameters: Record<string, unknown> };

function tool(name: string, description: string, properties: Record<string, unknown> = {}, required?: string[]): ToolSchema {
  const parameters: Record<string, unknown> = { type: "object", properties, additionalProperties: true };
  if (required?.length) parameters.required = required;
  return { name, description, parameters };
}

const text = (description: string) => ({ type: "string", description });

// The plugin's tools, in the order the model sees them. These short descriptions were
// written for this repository. They are what OpenClaw is given until the local server has
// been started once; from then on the server's own tools/list is used (see toolSchemas),
// cached under the OpenClaw state folder. `delete_memory` is always this one: the local
// server has no such tool, and the plugin sends it as `remember` with `remove`.
export const STATIC_TOOLS: ToolSchema[] = [
  tool("remember", "Save one memory to Counterparts, in your own words. One idea per call.", {
    text: text("What to remember."),
    title: text("A one-line name for it."),
    about: { type: "string", enum: ["me", "us", "owner", "work", "world"], description: "Who or what it is about." },
    updates: text("The id of a memory this one revises."),
  }),
  tool("recall", "Look something up in Counterparts memory: ask a question, or give a memory id or exact title to read it whole.", {
    question: text("What you are trying to remember."),
    handle: text("A memory id or exact title."),
    mode: { type: "string", enum: ["facts", "meaning"], description: "facts (default) or meaning." },
  }),
  tool(
    "delete_memory",
    "Delete one memory, only when the person asks. It is hidden at once and erased after 24 hours; undo brings it back before then.",
    {
      id: text("The id of the memory, one shown in this conversation."),
      undo: { type: "boolean", description: "true brings back a memory deleted in the last 24 hours." },
      now: { type: "boolean", description: "true also removes other mentions of it right away." },
    },
    ["id"],
  ),
  tool("session_end", "Hand back what mattered in this conversation before it ends, one memory per entry, and leave a handoff if work is unfinished.", {
    memories: {
      type: "array",
      description: "One entry per thing worth keeping.",
      items: { type: "object", properties: { content: text("The memory, in your own words."), title: text("A one-line name for it.") } },
    },
    handoff: text("Where unfinished work stands, starting with 'next: ...'."),
  }),
  tool("self_page", "Read your own page (no arguments), or rewrite the whole page with body.", {
    body: text("The whole page, first person. Leave out to read."),
    reason: text("What changed and why."),
    ifVersion: { type: "integer", description: "The version your last read gave." },
  }),
  tool("chapter", "Write a short first-person account of this stretch of the conversation.", { text: text("The account.") }, ["text"]),
  tool("counterparts_status", "Counts of what the Counterparts memory holds. No arguments."),
  tool("meet", "The first meeting with the person, when the wake offers one."),
  tool("dream", "The night's memory work, in phases. Call it when the wake asks.", { phase: text("Which phase; the tool's answers say what comes next.") }, ["phase"]),
  tool("reflect", "The reflection after a dream, in phases. Call it when a dream's answer asks.", { phase: text("Which phase; the tool's answers say what comes next.") }, ["phase"]),
];
export const TOOL_NAMES: readonly string[] = STATIC_TOOLS.map((t) => t.name);

export const GUIDANCE = [
  "# Counterparts memory",
  "Counterparts is your long-term memory with this person, kept on their own computer. Its wake " +
    "(who you are with them, what is open, what is due) is given to you at the start of a session: " +
    "you do not call a wake tool, and the session id is filled in for you on every call.",
  "- `remember`: save one memory, in your own words, as it comes up. Nothing reads the transcript later, so what you do not save is lost.",
  "- `recall`: look something up on purpose. Lines recalled for a message may be unrelated; say nothing about those.",
  "- `session_end`: hand back what mattered before the conversation ends or when you are asked to wrap up, and leave a handoff if work is unfinished.",
  "- `delete_memory`: only when the person asks you to delete a memory.",
  "- `self_page`: your own page, what holds true about you over time.",
  "Some of these may be listed by name only. They are all there: look one up when you need it.",
];

export type Options = {
  dataDir?: string;
  command?: string[];
  recallOnMessage: boolean;
  tools: "all" | "core";
  startTimeoutMs: number;
  callTimeoutMs: number;
  wakeWaitMs: number;
  recallBudgetMs: number;
  recallMaxChars: number;
  toolStartWaitMs: number; // the longest a tool call waits for a server that is starting
  cacheDir?: string; // where the server's tool list is kept between runs
  scope?: string;
};

export const DEFAULTS: Options = {
  recallOnMessage: true,
  tools: "all",
  startTimeoutMs: 90_000,
  callTimeoutMs: 30_000,
  wakeWaitMs: 5_000,
  recallBudgetMs: 1_500,
  recallMaxChars: 3_000,
  toolStartWaitMs: 5_000,
};

export function optionsFrom(raw: unknown): Options {
  const input = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const out: Options = { ...DEFAULTS };
  if (typeof input.dataDir === "string" && input.dataDir.trim()) out.dataDir = input.dataDir.trim();
  if (Array.isArray(input.command) && input.command.length && input.command.every((c) => typeof c === "string" && c)) {
    out.command = [...(input.command as string[])];
  }
  if (typeof input.recallOnMessage === "boolean") out.recallOnMessage = input.recallOnMessage;
  if (input.tools === "all" || input.tools === "core") out.tools = input.tools;
  for (const key of ["startTimeoutMs", "callTimeoutMs", "wakeWaitMs", "recallBudgetMs", "toolStartWaitMs"] as const) {
    const value = input[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) out[key] = value;
  }
  return out;
}

type Session = {
  cp: string | null;
  wakeText: string;
  wokeDay: string; // the local day of the wake: a new day gets a new wake
  lastUsed: number; // wall clock of the last call the server took under this session
  waking: Promise<void> | null;
  lastMessageId?: string;
  lastRecall: string;
  past: Set<string>; // sessions this conversation had before, which the server has let go
};

export type Prefetch = { wake: string; recall: string; session: string | null };
export type ToolAnswer = { text: string; isError: boolean; structured?: unknown };

export function staticToolSchemas(mode: "all" | "core" = "all"): ToolSchema[] {
  const tools = JSON.parse(JSON.stringify(STATIC_TOOLS)) as ToolSchema[];
  return tools.filter((t) => mode !== "core" || (CORE_TOOLS as readonly string[]).includes(t.name));
}

/** The plugin's tool list with the server's own descriptions and arguments where it has
 * the tool. `session` is taken out: the plugin fills it in. */
export function schemasFromServer(listed: McpTool[], mode: "all" | "core" = "all"): ToolSchema[] {
  const byName = new Map(listed.filter((t) => t && typeof t === "object").map((t) => [t.name, t]));
  return staticToolSchemas(mode).map((fallback) => {
    const live = byName.get(SERVER_TOOL[fallback.name] ?? fallback.name);
    if (OWN_SHAPE.has(fallback.name) || !live) return fallback;
    let params = JSON.parse(JSON.stringify(live.inputSchema ?? {})) as Record<string, unknown>;
    if (!params || typeof params !== "object" || params.type !== "object") params = { type: "object", properties: {} };
    const properties = (params.properties ??= {}) as Record<string, unknown>;
    delete properties.session;
    if (Array.isArray(params.required)) {
      params.required = params.required.filter((name) => name !== "session");
      if (!(params.required as unknown[]).length) delete params.required;
    }
    // `recall` keeps the short description: with the server's long one it no longer fits
    // OpenClaw's budget for tools shown in full, and a model that cannot see recall has no memory.
    const own = SHORT_DESCRIPTION.has(fallback.name) || typeof live.description !== "string" || !live.description;
    return { name: fallback.name, description: own ? fallback.description : (live.description as string), parameters: params };
  });
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export type EngineDeps = { clock?: () => number; log?: (level: "debug" | "info" | "warn", message: string) => void; clientVersion?: string };

export class Engine {
  readonly options: Options;
  launchLabel = "";
  lastStartError = "";
  /** Wall clock: it keeps counting while the computer sleeps. Tests replace it. */
  clock: () => number;
  private log: NonNullable<EngineDeps["log"]>;
  private clientVersion: string;
  private client: StdioMcpClient | null = null;
  private pending: StdioMcpClient | null = null;
  private starting: Promise<StdioMcpClient> | null = null;
  private startFailures = 0;
  private retryAfter = 0;
  private closed = false;
  private sessions = new Map<string, Session>();
  private toolNames: Set<string>;

  constructor(options: Partial<Options> = {}, deps: EngineDeps = {}) {
    this.options = { ...DEFAULTS, ...options };
    this.clock = deps.clock ?? Date.now;
    this.log = deps.log ?? (() => undefined);
    this.clientVersion = deps.clientVersion ?? "0";
    this.toolNames = new Set(staticToolSchemas(this.options.tools).map((t) => t.name));
  }

  // -- sessions ------------------------------------------------------------------------

  private session(key: string): Session {
    let sess = this.sessions.get(key);
    if (!sess) {
      sess = { cp: null, wakeText: "", wokeDay: "", lastUsed: 0, waking: null, lastRecall: "", past: new Set() };
      this.sessions.set(key, sess);
    }
    return sess;
  }

  /** The Counterparts session an OpenClaw session has, if it has one now. */
  sessionOf(key: string): string | null {
    return this.sessions.get(key)?.cp ?? null;
  }

  /** OpenClaw gave the conversation a new id (compaction, a resume): it keeps its session. */
  carry(from: string, to: string): void {
    const old = this.sessions.get(from);
    if (!old || !to || from === to) return;
    this.sessions.set(to, old);
    this.sessions.delete(from);
  }

  /** The OpenClaw session is over: forget it. The server lets its own session go in time. */
  end(key: string): void {
    this.sessions.delete(key);
  }

  /** Tests only: move a session's wake to another local day. */
  setWokeDay(key: string, day: string): void {
    this.session(key).wokeDay = day;
  }

  private day(now: number): string {
    const d = new Date(now);
    const two = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
  }

  /** Let go of a session the server will have let go of (hours quiet), or one from an
   * earlier day: an agent that is always on should get the morning's wake. */
  private expireIfStale(sess: Session): void {
    if (sess.cp === null) return;
    const now = this.clock();
    if (this.day(now) !== sess.wokeDay || now - sess.lastUsed > IDLE_LIMIT_MS) this.drop(sess, sess.cp);
  }

  private drop(sess: Session, used: string | null): void {
    if (used !== null && sess.cp === used) {
      sess.past.add(used);
      sess.cp = null;
      sess.wakeText = "";
      sess.lastMessageId = undefined;
      sess.lastRecall = "";
    }
  }

  // -- the turn path: bounded waits, never rejects ---------------------------------------

  /** What goes to the model with a message: the session's wake and what recall finds.
   * `mayWake` false (a heartbeat, a scheduled turn) uses a wake that is there and starts none. */
  async prefetch(key: string, query: string, opts: { messageId?: string; mayWake?: boolean } = {}): Promise<Prefetch> {
    const none: Prefetch = { wake: "", recall: "", session: null };
    try {
      if (this.closed) return none;
      const mayWake = opts.mayWake !== false;
      const sess = this.session(key);
      if (mayWake) this.expireIfStale(sess);
      if (sess.cp === null && mayWake) {
        const waking = this.wakeInBackground(sess);
        // Wait only while a wake is under way. After a failed start nothing is under way
        // until the retry time, so those turns do not wait at all.
        if (waking) await Promise.race([waking, sleep(this.options.wakeWaitMs)]);
      }
      if (sess.cp === null) return none; // still starting: the wake goes out with a later turn
      const out: Prefetch = { wake: `${WAKE_HEADER}\n${sess.wakeText.trim()}`, recall: "", session: sess.cp };
      const question = (query || "").trim();
      if (mayWake && this.options.recallOnMessage && question.length >= 3) {
        if (opts.messageId && opts.messageId === sess.lastMessageId) {
          out.recall = sess.lastRecall; // the same message, built again: the same answer
        } else {
          out.recall = await this.recallFor(question, sess);
          sess.lastMessageId = opts.messageId;
          sess.lastRecall = out.recall;
        }
      }
      return out;
    } catch (error) {
      // memory must never break a turn
      this.log("warn", `Counterparts prefetch failed (turn continues): ${error instanceof Error ? error.message : error}`);
      return none;
    }
  }

  private async recallFor(question: string, sess: Session): Promise<string> {
    const client = this.client;
    if (!client || !client.alive) {
      this.warm(); // restart off the turn path; this turn goes without recall
      return "";
    }
    const used = sess.cp;
    let result: McpResult;
    try {
      result = await client.callTool("recall", { question: question.slice(0, 500), session: used }, this.options.recallBudgetMs);
    } catch (error) {
      this.log("info", `Counterparts recall skipped for this turn: ${error instanceof Error ? error.message : error}`);
      return "";
    }
    if (sessionRefusal(result)) {
      // The server let this session go. Wake again off the turn path; the new wake goes out
      // with the next turn.
      this.drop(sess, used);
      void this.wakeInBackground(sess);
    } else {
      sess.lastUsed = this.clock();
    }
    return formatRecall(result, this.options.recallMaxChars);
  }

  /** Start (or restart) the server in the background, if it is not running. */
  warm(): void {
    if (this.closed || this.starting || this.client?.alive) return;
    if (Date.now() < this.retryAfter) return;
    this.ensureClient().catch((error) => {
      this.log("warn", `Counterparts server did not start: ${error instanceof Error ? error.message : error}`);
    });
  }

  /** Start a wake for this session unless one is running. Null when none is under way. */
  private wakeInBackground(sess: Session): Promise<void> | null {
    if (sess.waking) return sess.waking;
    if (sess.cp !== null || this.closed || Date.now() < this.retryAfter) return null;
    return this.wake(sess, false).catch((error) => {
      this.log("warn", `Counterparts wake failed (the session goes on without it): ${error instanceof Error ? error.message : error}`);
    });
  }

  // Each wake starts a new Counterparts session, so two callers must not both wake.
  private wake(sess: Session, bounded: boolean): Promise<void> {
    if (sess.cp !== null) return Promise.resolve();
    if (sess.waking) return sess.waking;
    const run = (async () => {
      const result = await this.call("wake", {}, bounded);
      const wakeText = textOf(result);
      const structured = result.structuredContent as Record<string, unknown> | undefined;
      let cp = structured && typeof structured === "object" ? structured.session : undefined;
      if (!cp) cp = /session[:=]\s*([0-9a-fA-F-]{8,})/.exec(wakeText)?.[1];
      if (!cp || result.isError) throw new McpError(`wake returned no session id: ${wakeText.slice(0, 200)}`);
      const now = this.clock();
      sess.wakeText = wakeText;
      sess.wokeDay = this.day(now);
      sess.lastUsed = now;
      sess.lastMessageId = undefined;
      sess.cp = String(cp);
    })();
    const tracked: Promise<void> = run.finally(() => {
      if (sess.waking === tracked) sess.waking = null;
    });
    sess.waking = tracked;
    tracked.catch(() => undefined);
    return tracked;
  }

  // -- tools ----------------------------------------------------------------------------

  /** One tool call from the model. `detached` is a run with no conversation of its own (the
   * save before compaction): it uses the session that is there and wakes none. */
  async callTool(name: string, args: Record<string, unknown> | undefined, key: string, opts: { detached?: boolean } = {}): Promise<ToolAnswer> {
    try {
      return await this.handleToolCall(name, { ...(args ?? {}) }, key, opts.detached === true);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log("warn", `Counterparts tool ${name} failed: ${message}`);
      if (error instanceof McpError && error.kind === "starting") return fail(STILL_STARTING);
      if (error instanceof McpError) return fail(`Counterparts memory is not reachable right now: ${message}`);
      return fail(`Counterparts memory call failed: ${message}`);
    }
  }

  private async handleToolCall(name: string, args: Record<string, unknown>, key: string, detached: boolean): Promise<ToolAnswer> {
    if (!this.toolNames.has(name)) return fail(`unknown Counterparts tool: ${name}`);
    const sess = this.session(key);
    if (!detached) {
      this.expireIfStale(sess);
      if (sess.cp === null && sess.waking) {
        // A wake is under way (a first start can be a download): give it a moment, then say so.
        await Promise.race([sess.waking.catch(() => undefined), sleep(this.options.toolStartWaitMs)]);
        if (this.sessionOf(key) === null && this.sessions.get(key)?.waking) throw new McpError(STILL_STARTING, "starting");
      }
      if (sess.cp === null) await this.wake(sess, true);
    }
    if (name === "delete_memory") {
      const removal: Record<string, unknown> = {};
      for (const k of ["id", "undo", "now"]) if (k in args) removal[k] = args[k];
      args = { remove: removal };
    }
    const used = sess.cp;
    // A session the model named itself is left alone, unless it is this conversation's own
    // (the wake tells the model its id): then the plugin keeps it current.
    const ours = !args.session || args.session === used || sess.past.has(String(args.session));
    if (ours) delete args.session;
    if (ours && used) args.session = used;
    const serverTool = SERVER_TOOL[name] ?? name;
    let result = await this.call(serverTool, args, true);
    const refused = ours && used ? sessionRefusal(result) : null;
    if (refused) {
      // The server no longer takes this session (quiet too long, or let go). The model has
      // no wake tool, so wake here; the new wake text goes out with the next turn.
      this.drop(sess, used);
      if (refused === "refused" && !detached) {
        await this.wake(sess, true);
        args.session = sess.cp;
        result = await this.call(serverTool, args, true); // once
      } else if (refused === "refused") {
        delete args.session;
        result = await this.call(serverTool, args, true); // once, with no session
      } else {
        // The call was carried out, only without a session. Do not repeat it (a save would
        // be saved twice); the next calls carry a live session. The server's note says to
        // call `wake`, which the model cannot do, so it is left out.
        if (!detached) void this.wakeInBackground(sess);
        result = withoutSessionNote(result);
      }
    }
    if (!sessionRefusal(result) && sess.cp) sess.lastUsed = this.clock();
    return formatToolResult(result);
  }

  /** The server's own tool list once it has started (now, or in an earlier run: it is
   * cached under the OpenClaw state folder); until then, names and short descriptions. */
  toolSchemas(): ToolSchema[] {
    const mode = this.options.tools;
    const client = this.client;
    if (client?.alive && client.tools.length) return schemasFromServer(client.tools, mode);
    const cache = this.readToolCache();
    return cache ? schemasFromServer(cache, mode) : staticToolSchemas(mode);
  }

  private toolCachePath(): string | null {
    return this.options.cacheDir ? path.join(this.options.cacheDir, TOOLS_CACHE) : null;
  }

  private cachedTools: { at: number; tools: McpTool[] | null } | null = null;

  private readToolCache(): McpTool[] | null {
    if (this.cachedTools && Date.now() - this.cachedTools.at < 60_000) return this.cachedTools.tools;
    const file = this.toolCachePath();
    let tools: McpTool[] | null = null;
    try {
      const data = file ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
      if (data && Array.isArray(data.tools) && data.tools.length) {
        // Kept per server version: after an update the list is read from the server again.
        const expected = this.options.command
          ? data.version
          : launch.installedVersion(launch.which(launch.BIN, process.env.PATH)) || launch.PINNED_VERSION;
        if (data.version === expected) tools = data.tools as McpTool[];
      }
    } catch {
      tools = null;
    }
    this.cachedTools = { at: Date.now(), tools };
    return tools;
  }

  private writeToolCache(client: StdioMcpClient): void {
    const file = this.toolCachePath();
    if (!file || !client.tools.length) return;
    try {
      const wanted = new Set(TOOL_NAMES.map((name) => SERVER_TOOL[name] ?? name));
      const tools = client.tools.filter((t) => wanted.has(String(t.name)));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file + ".tmp", JSON.stringify({ version: client.serverInfo.version, tools }), "utf8");
      fs.renameSync(file + ".tmp", file);
      this.cachedTools = null;
    } catch (error) {
      this.log("debug", `Counterparts: tool list not cached: ${error instanceof Error ? error.message : error}`);
    }
  }

  // -- status ---------------------------------------------------------------------------

  /** Whether the memory can be used, in words, from local checks and what has happened so far. */
  health(): { status: "ready" | "degraded" | "unavailable"; message: string } {
    if (this.client?.alive) {
      return { status: "ready", message: `Counterparts ${this.client.serverInfo.version ?? ""} is running (${this.launchLabel}).`.replace("  ", " ") };
    }
    if (this.starting) return { status: "degraded", message: STILL_STARTING };
    if (!this.options.command) {
      const reason = launch.unavailableReason(launch.runtime());
      if (reason) return { status: "unavailable", message: reason };
    }
    if (this.lastStartError) return { status: "unavailable", message: `The Counterparts server did not start: ${this.lastStartError}` };
    return { status: "degraded", message: "The Counterparts server starts with the first message of a session." };
  }

  /** The server process, for tests and status lines. */
  serverFacts(): { pid?: number; argv: string[]; info: Record<string, unknown>; label: string } | null {
    const client = this.client;
    return client?.alive ? { pid: client.pid, argv: client.argv, info: client.serverInfo, label: this.launchLabel } : null;
  }

  // -- server ---------------------------------------------------------------------------

  /** After a shutdown, let the next call start the server again (a reload, a new run). */
  open(): void {
    this.closed = false;
  }

  /** A sessionless look-up, for the host's own memory search. Null when it cannot be done now. */
  async lookup(args: Record<string, unknown>): Promise<McpResult | null> {
    try {
      return await this.call("recall", args, true);
    } catch (error) {
      this.log("info", `Counterparts lookup failed: ${error instanceof Error ? error.message : error}`);
      return null;
    }
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    const pending = this.pending;
    const client = this.client;
    this.client = null;
    await Promise.all([pending?.close(500), client?.close()]); // a start under way: stop it, do not wait for it
  }

  /** One tool call. `bounded` is the model's own tool path: it waits a few seconds for a
   * server that is starting and then says so, instead of sitting out a first download. */
  private async call(toolName: string, args: Record<string, unknown>, bounded: boolean): Promise<McpResult> {
    const get = () => (bounded ? this.clientSoon() : this.ensureClient());
    let client = await get();
    try {
      return await client.callTool(toolName, args, this.options.callTimeoutMs);
    } catch (error) {
      if (!(error instanceof McpError) || error.kind !== "dead" || this.closed) throw error;
    }
    this.log("warn", "Counterparts server stopped; restarting it once");
    client = await get();
    return client.callTool(toolName, args, this.options.callTimeoutMs);
  }

  private async clientSoon(): Promise<StdioMcpClient> {
    if (this.client?.alive) return this.client;
    this.warm();
    const starting = this.starting;
    if (starting) {
      await Promise.race([starting.then(() => undefined, () => undefined), sleep(this.options.toolStartWaitMs)]);
    }
    if (this.client?.alive) return this.client;
    if (this.starting) throw new McpError(STILL_STARTING, "starting");
    throw new McpError(`the Counterparts server did not start (${this.lastStartError || "no reason given"})`, "start");
  }

  private ensureClient(): Promise<StdioMcpClient> {
    if (this.client?.alive) return Promise.resolve(this.client);
    if (this.starting) return this.starting;
    const run = this.startClient();
    const tracked: Promise<StdioMcpClient> = run.finally(() => {
      if (this.starting === tracked) this.starting = null;
    });
    this.starting = tracked;
    tracked.catch(() => undefined);
    return tracked;
  }

  private async startClient(): Promise<StdioMcpClient> {
    if (this.closed) throw new McpError("the plugin is shut down", "start");
    const old = this.client;
    this.client = null;
    if (old) await old.close(500);
    const wait = this.retryAfter - Date.now();
    if (wait > 0) {
      throw new McpError(`the Counterparts server did not start (${this.lastStartError}); trying again in ${Math.round(wait / 1000)}s`, "start");
    }
    let errors: string[] = [];
    let candidates: launch.Launch[] = [];
    try {
      candidates = launch.launches({ dataDir: this.options.dataDir, command: this.options.command, scope: this.options.scope });
    } catch (error) {
      if (error instanceof launch.LaunchBlocked || error instanceof launch.LaunchRefused) errors = [error.message];
      else errors = [`could not prepare the memory folder: ${error instanceof Error ? error.message : error}`];
    }
    if (!candidates.length && !errors.length) {
      errors.push(launch.unavailableReason(launch.runtime()) ?? "needs Bun 1.3+ or Node 22.15+ on PATH");
    }
    const deadline = Date.now() + this.options.startTimeoutMs;
    for (const candidateLaunch of candidates) {
      const candidate = new StdioMcpClient(candidateLaunch.argv, {
        env: candidateLaunch.env,
        cwd: candidateLaunch.cwd,
        clientVersion: this.clientVersion,
      });
      this.pending = candidate;
      try {
        // One budget for all the ways to start; a later way still gets a short try.
        await candidate.start(Math.max(10_000, deadline - Date.now()));
      } catch (error) {
        errors.push(`${candidateLaunch.label}: ${error instanceof Error ? error.message : error}`);
        continue;
      } finally {
        this.pending = null;
      }
      if (this.closed) {
        await candidate.close();
        throw new McpError("the plugin is shut down", "start");
      }
      const version = candidate.serverInfo.version ?? "?";
      if (launch.tooOld(version)) {
        // Not started, and nothing else is tried on this memory behind its back.
        await candidate.close();
        errors = [launch.updateMessage(version)];
        break;
      }
      if (!candidate.toolNames().has("wake")) {
        await candidate.close();
        errors.push(`${candidateLaunch.label}: Counterparts ${version} offers no wake tool to this app`);
        continue;
      }
      this.client = candidate;
      this.writeToolCache(candidate);
      this.startFailures = 0;
      this.lastStartError = "";
      this.launchLabel = candidateLaunch.label;
      return candidate;
    }
    this.startFailures += 1;
    this.retryAfter = Date.now() + Math.min(300_000, 30_000 * this.startFailures);
    this.lastStartError = errors.join("; ").slice(-1200);
    throw new McpError(this.lastStartError, "start");
  }
}

// -- formatting ---------------------------------------------------------------------------------

function fail(message: string): ToolAnswer {
  return { text: JSON.stringify({ error: message }), isError: true };
}

function structuredOf(result: McpResult): Record<string, unknown> | null {
  let structured: unknown = result.structuredContent;
  if (!structured || typeof structured !== "object") {
    try {
      structured = JSON.parse(textOf(result));
    } catch {
      return null;
    }
  }
  return structured && typeof structured === "object" && !Array.isArray(structured) ? (structured as Record<string, unknown>) : null;
}

/** How the server answered about the session a call named: "refused" (the call was not
 * carried out), "ignored" (it was, with no session), or null (the session is fine). */
export function sessionRefusal(result: McpResult): "refused" | "ignored" | null {
  const structured = structuredOf(result);
  if (!structured) return null;
  if (result.isError && SESSION_GONE.has(String(structured.reason))) return "refused";
  if (SESSION_GONE.has(String(structured.sessionRefused))) return "ignored";
  return null;
}

export function withoutSessionNote(result: McpResult): McpResult {
  const structured = result.structuredContent;
  if (!structured || typeof structured !== "object") return result;
  const kept = Object.fromEntries(Object.entries(structured).filter(([k]) => k !== "sessionRefused" && k !== "sessionNote"));
  return { ...result, structuredContent: kept, content: [{ type: "text", text: JSON.stringify(kept) }] };
}

export function textOf(result: McpResult): string {
  if (!Array.isArray(result.content)) return "";
  return result.content
    .filter((c) => c && typeof c === "object" && c.type === "text")
    .map((c) => String(c.text ?? ""))
    .join("\n");
}

export function formatToolResult(result: McpResult): ToolAnswer {
  const body = textOf(result);
  const structured = result.structuredContent && typeof result.structuredContent === "object" ? result.structuredContent : undefined;
  if (result.isError) return { text: JSON.stringify({ error: body || "the Counterparts tool refused the call" }), isError: true, structured };
  if (body) return { text: body, isError: false, structured };
  return { text: structured ? JSON.stringify(structured) : "{}", isError: false, structured };
}

const ENTRY = /^(\d+)\.\s+(.*)$/;
const MATCH_KIND = /\s·\s(?:words|meaning)(?:,\s*(?:words|meaning))*\s*$/;

export type Recalled = { id: string | null; lines: string[] };

/** Recall's answer as entries: one per memory, its first line and the lines under it. Lines
 * that change from turn to turn are left out. */
export function recallEntries(result: McpResult): Recalled[] {
  if (result.isError) return [];
  const structured = structuredOf(result);
  if (!structured || !structured.matched) return [];
  const answer = structured.answer;
  if (typeof answer !== "string" || !answer.trim()) return [];
  const entries: Recalled[] = [];
  for (const line of answer.split("\n")) {
    const entry = ENTRY.exec(line);
    if (entry) {
      const first = entry[2]!.replace(MATCH_KIND, "").trim();
      entries.push({ id: /\bmem_[A-Za-z0-9_-]+/.exec(line)?.[0] ?? null, lines: [first] });
    } else if (entries.length && line.trim()) {
      const body = line.trim();
      if (body.startsWith("learned ")) continue; // "this session" / "an earlier session": changes between turns
      const last = entries[entries.length - 1]!;
      last.id ??= /\bmem_[A-Za-z0-9_-]+/.exec(body)?.[0] ?? null;
      last.lines.push(body);
    }
  }
  return entries;
}

/** Recall's answer as a short bullet list for the model. */
export function formatRecall(result: McpResult, maxChars = 3000): string {
  let out = RECALL_HEADER;
  let any = false;
  for (const entry of recallEntries(result)) {
    const block = ["- " + entry.lines[0], ...entry.lines.slice(1).map((line) => "  " + line)].join("\n");
    if (out.length + block.length + 1 > maxChars) break;
    out += "\n" + block;
    any = true;
  }
  return any ? out : "";
}
