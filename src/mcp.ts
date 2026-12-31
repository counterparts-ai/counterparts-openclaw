// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Resonant Ventures LLC
//
// A small MCP client over stdio: one child process, JSON-RPC, one line per message.
// Node built-ins only, and no OpenClaw imports, so it can be tested on its own.
// Every wait has a timeout. Nothing here rejects with anything but `McpError`.

import { spawn, type ChildProcess } from "node:child_process";

export const PROTOCOL_VERSION = "2025-06-18";

export type McpErrorKind = "start" | "timeout" | "dead" | "error" | "starting";

/** The server could not be started, did not answer in time, or answered with an error. */
export class McpError extends Error {
  kind: McpErrorKind;
  constructor(message: string, kind: McpErrorKind = "error") {
    super(message);
    this.kind = kind;
  }
}

export type McpResult = {
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
  [key: string]: unknown;
};

export type McpTool = { name?: string; description?: string; inputSchema?: unknown; [key: string]: unknown };

type Waiter = { resolve: (reply: Record<string, unknown> | null) => void };

const children = new Set<ChildProcess>();
let exitHookSet = false;

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    // Its own process group: the launcher (npx, sh, bun) is a chain, and closing down has to
    // reach every link of it.
    if (process.platform === "win32") child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch {
    // already gone
  }
}

function watchExit(): void {
  if (exitHookSet) return;
  exitHookSet = true;
  // A host process that ends without calling close() must not leave a server behind.
  process.on("exit", () => {
    for (const child of children) killGroup(child, "SIGTERM");
  });
}

export class StdioMcpClient {
  readonly argv: string[];
  serverInfo: Record<string, unknown> = {};
  instructions = "";
  tools: McpTool[] = [];
  private env: Record<string, string>;
  private cwd?: string;
  private clientInfo: { name: string; version: string };
  private child: ChildProcess | null = null;
  private exited = false;
  private waiters = new Map<number, Waiter>();
  private nextId = 0;
  private buffer = "";
  private stderrTailLines: string[] = [];

  constructor(argv: string[], options: { env: Record<string, string>; cwd?: string; clientName?: string; clientVersion?: string }) {
    this.argv = [...argv];
    this.env = { ...options.env };
    this.cwd = options.cwd;
    this.clientInfo = { name: options.clientName ?? "openclaw", version: options.clientVersion ?? "0" };
  }

  /** Spawn the server and finish the MCP handshake, or reject with `McpError("start")`. */
  async start(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const left = () => Math.max(100, deadline - Date.now());
    try {
      await this.spawn();
      const reply = await this.request(
        "initialize",
        { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: this.clientInfo },
        left(),
      );
      this.serverInfo = (reply.serverInfo as Record<string, unknown>) ?? {};
      this.instructions = String(reply.instructions ?? "");
      this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      const listed = await this.request("tools/list", {}, left());
      this.tools = Array.isArray(listed.tools) ? (listed.tools as McpTool[]) : [];
    } catch (error) {
      const detail = this.stderrTail();
      await this.close(500);
      const message = error instanceof Error ? error.message : String(error);
      throw new McpError(`${message}${detail ? " | " + detail : ""}`, "start");
    }
  }

  private spawn(): Promise<void> {
    return new Promise((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = spawn(this.argv[0]!, this.argv.slice(1), {
          env: this.env,
          cwd: this.cwd,
          stdio: ["pipe", "pipe", "pipe"],
          detached: process.platform !== "win32",
          windowsHide: true,
        });
      } catch (error) {
        reject(new McpError(`could not start ${this.argv[0]}: ${error instanceof Error ? error.message : error}`, "start"));
        return;
      }
      this.child = child;
      let settled = false;
      child.once("error", (error) => {
        this.exited = true;
        children.delete(child);
        this.failWaiters();
        if (!settled) {
          settled = true;
          reject(new McpError(`could not start ${this.argv[0]}: ${error.message}`, "start"));
        }
      });
      child.once("spawn", () => {
        watchExit();
        children.add(child);
        // The server must not keep the host process alive: a one-shot run ends when its work
        // is done, and the server ends with it (its stdin closes).
        child.unref();
        for (const pipe of [child.stdin, child.stdout, child.stderr]) (pipe as { unref?: () => void } | null)?.unref?.();
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      child.once("exit", () => {
        this.exited = true;
        children.delete(child);
        this.failWaiters();
      });
      child.stdin?.on("error", () => undefined);
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => this.onStdout(chunk));
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        for (const line of chunk.split("\n")) {
          const text = line.trim();
          if (text) this.stderrTailLines.push(text.slice(0, 300));
        }
        if (this.stderrTailLines.length > 20) this.stderrTailLines.splice(0, this.stderrTailLines.length - 20);
      });
    });
  }

  get alive(): boolean {
    return this.child !== null && !this.exited;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  toolNames(): Set<string> {
    return new Set(this.tools.map((tool) => String(tool.name)));
  }

  stderrTail(): string {
    return this.stderrTailLines.join(" / ").slice(-600);
  }

  /** Stop the child: close its stdin (it exits on that), then signal the group. */
  async close(graceMs = 3000): Promise<void> {
    const child = this.child;
    this.child = null;
    if (!child) return;
    this.failWaiters();
    try {
      child.stdin?.end();
    } catch {
      // already closed
    }
    if (this.exited || (await this.waitExit(child, graceMs))) return;
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      killGroup(child, signal);
      if (await this.waitExit(child, 2000)) break;
    }
    children.delete(child);
  }

  private waitExit(child: ChildProcess, ms: number): Promise<boolean> {
    if (this.exited || child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.off("exit", done);
        resolve(false);
      }, ms);
      const done = () => {
        clearTimeout(timer);
        resolve(true);
      };
      child.once("exit", done);
    });
  }

  /** `tools/call`. Resolves with the MCP result (`content`, `structuredContent`, `isError`). */
  callTool(name: string, args: Record<string, unknown>, timeoutMs: number): Promise<McpResult> {
    return this.request("tools/call", { name, arguments: args }, timeoutMs) as Promise<McpResult>;
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    if (!this.alive) return Promise.reject(new McpError("the Counterparts server is not running", "dead"));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        reject(new McpError(`${method} did not answer within ${Math.round(timeoutMs / 1000)}s`, this.alive ? "timeout" : "dead"));
      }, timeoutMs);
      this.waiters.set(id, {
        resolve: (reply) => {
          clearTimeout(timer);
          this.waiters.delete(id);
          if (reply === null) return reject(new McpError("the Counterparts server stopped", "dead"));
          if ("error" in reply) {
            const err = (reply.error ?? {}) as { message?: unknown };
            return reject(new McpError(String(err.message ?? JSON.stringify(err)), "error"));
          }
          const result = reply.result;
          resolve(result && typeof result === "object" ? (result as Record<string, unknown>) : {});
        },
      });
      try {
        this.send({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.waiters.delete(id);
        reject(error);
      }
    });
  }

  private send(message: Record<string, unknown>): void {
    const stdin = this.child?.stdin;
    if (!stdin || this.exited || stdin.destroyed) throw new McpError("the Counterparts server is not running", "dead");
    try {
      stdin.write(JSON.stringify(message) + "\n");
    } catch (error) {
      throw new McpError(`the Counterparts server stopped: ${error instanceof Error ? error.message : error}`, "dead");
    }
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const end = this.buffer.indexOf("\n");
      if (end < 0) break;
      const line = this.buffer.slice(0, end).trim();
      this.buffer = this.buffer.slice(end + 1);
      if (!line) continue;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (!message || typeof message !== "object") continue;
      const record = message as Record<string, unknown>;
      // a notification or a server-side request: nothing here needs them
      if (!("id" in record) || "method" in record) continue;
      this.waiters.get(record.id as number)?.resolve(record);
    }
  }

  private failWaiters(): void {
    for (const waiter of [...this.waiters.values()]) waiter.resolve(null);
  }
}
