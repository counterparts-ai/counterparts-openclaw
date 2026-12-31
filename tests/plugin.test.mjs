// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Resonant Ventures LLC
//
// What the plugin registers with OpenClaw, against a stand-in for OpenClaw's API and the
// fake MCP server. The real loader is in tests/real. Invented content only.
import assert from "node:assert/strict";
import test from "node:test";

import { RECALL_HEADER, WAKE_HEADER } from "../dist/engine.js";
import { allowed, currentEngine, register } from "../dist/plugin.js";
import { FAKE_SERVER, hermetic, sleep } from "./helpers.mjs";

const FACT = "Invented for a test: the lighthouse keeper's parrot is called Quillon.";
const OWNER = { memoryAudience: { kind: "owner-private", agentId: "main" } };
const GROUP = { memoryAudience: { kind: "conversation", agentId: "main", sessionKey: "k", sessionId: "s" } };

/** A stand-in for OpenClaw's plugin API that keeps what was registered. */
function load(t, h, config = {}) {
  const got = { hooks: {}, tools: {}, capability: null, service: null, warnings: [] };
  const api = {
    version: "0.0.0-test",
    pluginConfig: { dataDir: h.memory, command: [process.execPath, FAKE_SERVER], ...config },
    logger: { debug() {}, info() {}, warn: (m) => got.warnings.push(m) },
    runtime: { state: { resolveStateDir: () => `${h.tmp}/state` } },
    on: (name, handler, opts) => (got.hooks[name] = { handler, opts }),
    registerTool: (factory, opts) => (got.tools[opts.name] = factory),
    registerMemoryCapability: (capability) => (got.capability = capability),
    registerService: (service) => (got.service = service),
  };
  register(api, { isIncognito: (key) => String(key).includes("incognito") });
  t.after(async () => {
    await currentEngine()?.shutdown();
  });
  got.turn = (ctx, message, id) => got.hooks.before_prompt_build.handler({ prompt: `history\n${message}`, currentUserMessage: message, currentUserMessageId: id }, ctx);
  got.tool = (name, ctx, params = {}) => got.tools[name](ctx).execute("call-1", params);
  return got;
}

test("who the memory is opened for: only a turn OpenClaw itself says is the owner's", () => {
  assert.equal(allowed({ ...OWNER }, undefined), true);
  assert.equal(allowed({ ...GROUP }, undefined), false, "a group, or a chat with someone else");
  // What a tool really receives when OpenClaw did not place the turn. None of these says who
  // is asking, so none opens the memory: nothing is inferred from what is missing.
  const unplaced = {
    "a local run on a session with no chat type": { agentId: "main", sessionKey: "agent:main:explicit:x", sessionId: "x", senderIsOwner: true },
    "a webhook turn": { agentId: "main", sessionKey: "agent:main:hook:deploys", sessionId: "h1", messageChannel: "webhook" },
    "the Gateway agent method": { agentId: "main", sessionKey: "agent:main:main", sessionId: "g1", runId: "r1" },
    "a child whose lineage went stale": { agentId: "main", sessionKey: "agent:main:subagent:7", sessionId: "c1", senderIsOwner: true },
    "nothing at all": {},
  };
  for (const [what, ctx] of Object.entries(unplaced)) assert.equal(allowed(ctx, undefined), false, what);
  assert.equal(allowed({ ...GROUP }, "any"), true, "the person opened it for every conversation");
  const deps = { isIncognito: (key) => key === "incognito-1" };
  assert.equal(allowed({ ...OWNER, sessionKey: "incognito-1" }, "any", deps), false, "an incognito session never");
});

test("an unplaced turn: the tools refuse without a call, a wake or a server", async (t) => {
  const h = hermetic(t);
  const got = load(t, h);
  for (const ctx of [
    { agentId: "main", sessionKey: "agent:main:hook:deploys", sessionId: "h1", messageChannel: "webhook" },
    { agentId: "main", sessionKey: "agent:main:main", sessionId: "g1", runId: "r1", senderIsOwner: true },
  ]) {
    for (const name of ["remember", "recall", "delete_memory"]) {
      const answer = await got.tool(name, ctx, { text: FACT, question: "parrot", id: "mem_0001" });
      assert.match(answer.content[0].text, /owner's private memory/);
    }
    assert.equal(await got.turn({ ...ctx, trigger: "user" }, "What is the parrot called?", "m1"), undefined);
  }
  assert.equal(h.starts(), 0);
});

test("an audience withdrawn during a run stops the tool before any effect", async (t) => {
  const h = hermetic(t);
  const got = load(t, h);
  const ctx = { ...OWNER, sessionId: "s1", assertMemoryAudienceCurrent() { throw new Error("audience revoked"); } };
  await assert.rejects(got.tool("remember", ctx, { text: FACT }), /audience revoked/);
  assert.equal(h.starts(), 0);
});

test("an audience withdrawn while the call was out: the answer is not released", async (t) => {
  const h = hermetic(t);
  const got = load(t, h);
  let checks = 0;
  const ctx = { ...OWNER, sessionId: "s1", assertMemoryAudienceCurrent() { if (++checks > 1) throw new Error("audience revoked"); } };
  await assert.rejects(got.tool("recall", ctx, { question: "parrot" }), /audience revoked/);
  const superseded = { ...OWNER, sessionId: "s2", assertInvocationCurrent() { throw new Error("superseded"); } };
  await assert.rejects(got.tool("remember", superseded, { text: FACT }), /superseded/);
});

test("what is registered: four hooks, ten tools, the memory capability, one service", (t) => {
  const got = load(t, hermetic(t));
  assert.deepEqual(Object.keys(got.hooks).sort(), ["before_prompt_build", "gateway_stop", "session_end", "session_start"]);
  assert.deepEqual(Object.keys(got.tools), ["remember", "recall", "delete_memory", "session_end", "self_page", "chapter", "counterparts_status", "meet", "dream", "reflect"]);
  assert.ok(got.hooks.before_prompt_build.opts.timeoutMs <= 15_000, "inside OpenClaw's own limit for the hook");
  assert.equal(got.service.id, "counterparts");
  const tool = got.tools.remember({ sessionId: "s1" });
  assert.equal(tool.name, "remember");
  assert.equal(tool.parameters.type, "object");
  assert.equal(typeof tool.execute, "function");
  // The slot's part: guidance when the tools are there, the save before compaction, a reader.
  assert.match(got.capability.promptBuilder({ availableTools: new Set(["remember"]) }).join("\n"), /# Counterparts memory/);
  assert.deepEqual(got.capability.promptBuilder({ availableTools: new Set(["exec"]) }), []);
  const plan = got.capability.providerFlushPlanResolver();
  assert.deepEqual(plan.persistenceToolNames, ["remember"]);
  assert.deepEqual(plan.lookupToolNames, ["recall"]);
  assert.ok(plan.prompt && plan.systemPrompt);
});

test("registering starts nothing", async (t) => {
  const h = hermetic(t);
  load(t, h);
  await sleep(150);
  assert.equal(h.starts(), 0);
});

test("the owner's message: the wake in the system context, what was recalled before the message", async (t) => {
  const h = hermetic(t);
  const got = load(t, h);
  const ctx = { ...OWNER, sessionId: "s1", sessionKey: "agent:main:main", trigger: "user" };
  const first = await got.turn(ctx, "Good morning.", "m1");
  assert.ok(first.appendSystemContext.startsWith(WAKE_HEADER));
  const stored = JSON.parse((await got.tool("remember", ctx, { text: FACT })).content[0].text);
  assert.equal(stored.stored, true);
  const second = await got.turn(ctx, "What is the parrot called?", "m2");
  assert.equal(second.appendSystemContext, first.appendSystemContext);
  assert.ok(second.prependContext.startsWith(RECALL_HEADER));
  assert.match(second.prependContext, /Quillon/);
  const sessions = new Set(h.calls().filter((c) => c.name !== "wake").map((c) => c.arguments.session));
  assert.equal(sessions.size, 1, "one Counterparts session for the OpenClaw session, on every call");
  assert.equal(h.calls().filter((c) => c.name === "wake").length, 1);
});

test("a group chat, or someone else's: nothing is added, and the tools say why without a call", async (t) => {
  const h = hermetic(t);
  const got = load(t, h);
  const ctx = { ...GROUP, sessionId: "g1", trigger: "user", senderId: "someone" };
  assert.equal(await got.turn(ctx, "What is the parrot called?", "m1"), undefined);
  const answer = await got.tool("recall", ctx, { question: "parrot" });
  assert.match(answer.content[0].text, /owner's private memory/);
  got.hooks.session_start.handler({ sessionId: "g1" }, ctx);
  await sleep(150);
  assert.equal(h.starts(), 0, "the server was not even started");
});

test("audience any: the same group chat gets the memory", async (t) => {
  const h = hermetic(t);
  const got = load(t, h, { audience: "any" });
  const out = await got.turn({ ...GROUP, sessionId: "g1", trigger: "user", senderId: "someone" }, "Hello there.", "m1");
  assert.ok(out.appendSystemContext.startsWith(WAKE_HEADER));
});

test("turns nobody typed (heartbeat, cron, another session's message) start no wake", async (t) => {
  const h = hermetic(t);
  const got = load(t, h);
  assert.equal(await got.turn({ ...OWNER, sessionId: "s1", trigger: "heartbeat" }, "check the inbox", "m1"), undefined);
  assert.equal(await got.turn({ ...OWNER, sessionId: "s1", trigger: "user", inputProvenance: { kind: "inter_session" } }, "from another session", "m2"), undefined);
  assert.equal(await got.turn({ ...OWNER, sessionId: "s1", trigger: "user" }, "", "m3"), undefined, "an image with no words");
  assert.equal(h.starts(), 0);
  // Once the person has written, a heartbeat keeps the same system context and looks nothing up.
  const woke = await got.turn({ ...OWNER, sessionId: "s1", trigger: "user" }, "Good morning.", "m4");
  const beat = await got.turn({ ...OWNER, sessionId: "s1", trigger: "heartbeat" }, "check the inbox", "m5");
  assert.deepEqual(beat, { appendSystemContext: woke.appendSystemContext });
});

test("compaction gives the conversation a new id and it keeps its session; a reset ends it", async (t) => {
  const h = hermetic(t);
  const got = load(t, h);
  const one = await got.turn({ ...OWNER, sessionId: "s1", trigger: "user" }, "Good morning.", "m1");
  got.hooks.session_end.handler({ sessionId: "s1", reason: "compaction", nextSessionId: "s1b" }, {});
  const same = await got.turn({ ...OWNER, sessionId: "s1b", trigger: "user" }, "Carry on.", "m2");
  assert.equal(same.appendSystemContext, one.appendSystemContext);
  // The other way OpenClaw says it: the new session names the one it resumes.
  got.hooks.session_start.handler({ sessionId: "s1c", resumedFrom: "s1b" }, { ...OWNER });
  assert.equal((await got.turn({ ...OWNER, sessionId: "s1c", trigger: "user" }, "And on.", "m3")).appendSystemContext, one.appendSystemContext);
  got.hooks.session_end.handler({ sessionId: "s1c", reason: "reset" }, {});
  const fresh = await got.turn({ ...OWNER, sessionId: "s1c", trigger: "user" }, "A new start.", "m4");
  assert.notEqual(fresh.appendSystemContext, one.appendSystemContext);
  assert.equal(h.calls().filter((c) => c.name === "wake").length, 2);
});

test("the save before compaction: in the conversation's session, with no new wake; a failure is an error", async (t) => {
  const h = hermetic(t);
  const got = load(t, h);
  const ctx = { ...OWNER, sessionId: "s1", sessionKey: "agent:main:main", trigger: "user" };
  await got.turn(ctx, "Good morning.", "m1");
  const live = currentEngine().sessionOf("s1");
  const flush = { ...OWNER, sessionId: "flush-9", sessionKey: "agent:main:flush", backgroundRun: { sourceSessionKey: "agent:main:main" }, memoryFlush: { flushId: "f1" } };
  await got.tool("remember", flush, { text: FACT });
  assert.equal(h.calls().at(-1).arguments.session, live);
  assert.equal(h.calls().filter((c) => c.name === "wake").length, 1);
  // A run that does not name the conversation it came from: saved with no session, and no wake.
  await got.tool("remember", { ...OWNER, sessionId: "flush-10", sessionKey: "agent:main:flush-10", memoryFlush: { flushId: "f2" } }, { text: FACT });
  assert.equal("session" in h.calls().at(-1).arguments, false);
  assert.equal(h.calls().filter((c) => c.name === "wake").length, 1);
  // OpenClaw counts a tool that returns as a save that happened, so a failed one must throw.
  const broken = load(t, h, { command: [`${h.tmp}/no-such-program`] });
  await assert.rejects(broken.tool("remember", flush, { text: FACT }), /not reachable/);
});

test("tools: core leaves the other five out", (t) => {
  const got = load(t, hermetic(t), { tools: "core" });
  assert.equal(got.tools.chapter({ sessionId: "s1" }), null);
  assert.equal(got.tools.remember({ sessionId: "s1" }).name, "remember");
});

test("the slot's reader: health from local checks, search for the owner only", async (t) => {
  const h = hermetic(t);
  const got = load(t, h);
  const ctx = { ...OWNER, sessionId: "s1", trigger: "user" };
  await got.tool("remember", ctx, { text: FACT });
  const open = async (authority) => (await got.capability.providerRuntime.open({ agentId: "main", context: { authority, assertCurrent() {} } })).provider;

  const owner = await open({ kind: "session", sessionKey: "k", audience: OWNER.memoryAudience });
  assert.equal((await owner.health()).status, "ready");
  const page = await owner.search({ query: "what is the parrot called" });
  assert.equal(page.hits.length, 1);
  assert.deepEqual(page.hits[0].reference, { providerId: "counterparts", id: "mem_0001" });
  assert.match(page.hits[0].excerpt, /Quillon/);
  assert.equal((await owner.get({ reference: page.hits[0].reference })).status, "ok");
  assert.deepEqual(await owner.get({ reference: { providerId: "another-plugin", id: "mem_0001" } }), { status: "not_found" });

  // An operator, a host job, a session with no audience: status yes, the owner's memory no.
  for (const authority of [{ kind: "operator" }, { kind: "host" }, { kind: "session", sessionKey: "k" }, { kind: "session", sessionKey: "k", audience: GROUP.memoryAudience }]) {
    const other = await open(authority);
    assert.ok(["ready", "degraded"].includes((await other.health()).status));
    const none = await other.search({ query: "parrot" });
    assert.deepEqual(none.hits, []);
    assert.equal(none.coverage, "partial");
    await assert.rejects(other.get({ reference: page.hits[0].reference }), /private/);
  }
});

test("the service starts the server with the Gateway and stops it with it", async (t) => {
  const h = hermetic(t);
  const got = load(t, h);
  got.service.start({ stateDir: `${h.tmp}/state` });
  await sleep(600);
  assert.equal(h.starts(), 1);
  const pid = currentEngine().serverFacts().pid;
  await got.service.stop();
  assert.throws(() => process.kill(pid, 0));
  assert.equal(h.calls().length, 0, "started, and not woken: a wake waits for a message");
});
