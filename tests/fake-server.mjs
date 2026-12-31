#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Resonant Ventures LLC
//
// A stand-in for `counterparts-mcp`, for the unit tests: MCP over stdio, one JSON line per
// message, a handful of tools, everything kept in files under the `--dir` it is given.
//
//   --delay-start <ms>   answer `initialize` late (a cold start, a first download)
//   --version <x.y.z>    the version it reports (default 0.4.17)
//   --no-wake            offer no wake tool
//   --die-after <n>      exit after the n-th tools/call, before answering it
//   --slow-recall <ms>   answer recall late
//
// Sessions behave as the real server's do. A session is live for four hours after its last
// use. A call that names one that is not: `session_end` is refused (`session-not-live`),
// other tools run without a session and say so (`sessionRefused`). Sessions and their last
// use are in `<dir>/fake-sessions.json`, so a test can backdate one. Every call is appended
// to `<dir>/calls.jsonl`.

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const argv = process.argv.slice(2);
const flag = (name, fallback = null) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback);
const dir = flag("--dir");
if (!dir) {
  process.stderr.write("fake server: no --dir\n");
  process.exit(2);
}
fs.mkdirSync(dir, { recursive: true });
const version = flag("--version", "0.4.17");
const delayStart = Number(flag("--delay-start", "0"));
const dieAfter = Number(flag("--die-after", "0"));
const slowRecall = Number(flag("--slow-recall", "0"));
const FOUR_HOURS = 4 * 3600 * 1000;

const file = (name) => path.join(dir, name);
const read = (name, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file(name), "utf8"));
  } catch {
    return fallback;
  }
};
const write = (name, value) => fs.writeFileSync(file(name), JSON.stringify(value));
const log = (entry) => fs.appendFileSync(file("calls.jsonl"), JSON.stringify(entry) + "\n");
fs.appendFileSync(file("starts.log"), `${process.pid}\n`);

const LONG = " This description stands in for the server's own long one.".repeat(12);
const session = { type: "string", description: "The session id the wake gave." };
const TOOLS = [
  { name: "wake", description: "Start a session." + LONG, inputSchema: { type: "object", properties: {} } },
  { name: "remember", description: "Save a memory." + LONG, inputSchema: { type: "object", properties: { text: { type: "string" }, title: { type: "string" }, remove: { type: "object" }, session }, required: [] } },
  { name: "recall", description: "Look something up." + LONG, inputSchema: { type: "object", properties: { question: { type: "string" }, handle: { type: "string" }, session } } },
  { name: "session_end", description: "Hand back." + LONG, inputSchema: { type: "object", properties: { memories: { type: "array" }, handoff: { type: "string" }, session }, required: ["session"] } },
  { name: "self_page", description: "Your page." + LONG, inputSchema: { type: "object", properties: { body: { type: "string" }, session } } },
  { name: "status", description: "Counts." + LONG, inputSchema: { type: "object", properties: {} } },
].filter((t) => !(argv.includes("--no-wake") && t.name === "wake"));

function sessionState(id) {
  if (!id) return null;
  const sessions = read("fake-sessions.json", {});
  if (!(id in sessions)) return "session-unknown";
  if (Date.now() - sessions[id] > FOUR_HOURS) return "session-not-live";
  sessions[id] = Date.now();
  write("fake-sessions.json", sessions);
  return null;
}

function result(payload, isError = false) {
  return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload, isError };
}

let memorySeq = read("fake-memories.json", []).length;

function call(name, a) {
  const gone = sessionState(a.session);
  if (name === "wake") {
    const id = `${Math.random().toString(16).slice(2, 10)}-0000-4000-8000-${String(Date.now()).padStart(12, "0").slice(-12)}`;
    const sessions = read("fake-sessions.json", {});
    sessions[id] = Date.now();
    write("fake-sessions.json", sessions);
    return { content: [{ type: "text", text: `Counterparts session for this chat: ${id}.\nsession: ${id}\nInvented wake text.` }], structuredContent: { session: id } };
  }
  if (name === "session_end") {
    if (gone || !a.session) return result({ reason: gone ?? "session-unknown" }, true);
    return result({ deposited: (a.memories ?? []).length, session: a.session });
  }
  let payload;
  if (name === "remember" && a.remove) {
    const memories = read("fake-memories.json", []).filter((m) => m.id !== a.remove.id);
    write("fake-memories.json", memories);
    payload = { removed: a.remove.id };
  } else if (name === "remember") {
    const memories = read("fake-memories.json", []);
    const id = `mem_${String(++memorySeq).padStart(4, "0")}`;
    memories.push({ id, text: a.text, title: a.title ?? a.text });
    write("fake-memories.json", memories);
    payload = { stored: true, id, session: gone ? null : (a.session ?? null) };
  } else if (name === "recall") {
    const words = String(a.question ?? a.handle ?? "").toLowerCase().split(/\W+/).filter((w) => w.length > 3);
    const found = read("fake-memories.json", []).filter((m) => m.id === a.handle || words.some((w) => m.text.toLowerCase().includes(w)));
    const answer = found.map((m, i) => `${i + 1}. ${m.title} · ${m.id} · words\n   ${m.text}\n   learned an earlier session`).join("\n");
    payload = { matched: found.length, answer };
  } else if (name === "self_page") {
    payload = { body: a.body ?? "An invented page.", version: 1 };
  } else if (name === "status") {
    payload = { memories: read("fake-memories.json", []).length };
  } else {
    return result({ reason: "unknown-tool" }, true);
  }
  if (gone) {
    payload.sessionRefused = gone;
    payload.sessionNote = "Call wake to start a session.";
  }
  return result(payload);
}

let calls = 0;
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const lines = readline.createInterface({ input: process.stdin });
lines.on("line", async (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id === undefined) return; // a notification
  if (message.method === "initialize") {
    if (delayStart) await sleep(delayStart);
    return send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "counterparts", version }, instructions: "" } });
  }
  if (message.method === "tools/list") return send({ jsonrpc: "2.0", id: message.id, result: { tools: TOOLS } });
  if (message.method === "tools/call") {
    const { name, arguments: a = {} } = message.params;
    calls += 1;
    log({ name, arguments: a, pid: process.pid });
    if (dieAfter && calls >= dieAfter) process.exit(1);
    if (name === "recall" && slowRecall) await sleep(slowRecall);
    return send({ jsonrpc: "2.0", id: message.id, result: call(name, a) });
  }
  send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `no such method: ${message.method}` } });
});
lines.on("close", () => process.exit(0));
