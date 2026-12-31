// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Resonant Ventures LLC
//
// The engine against a fake MCP server. Invented content only.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { IDLE_LIMIT_MS, RECALL_HEADER, STILL_STARTING, WAKE_HEADER, optionsFrom, schemasFromServer, staticToolSchemas } from "../dist/engine.js";
import * as launch from "../dist/launch.js";
import { hermetic, sleep } from "./helpers.mjs";

const FACT = "Invented for a test: the lighthouse keeper's parrot is called Quillon.";
const names = (h) => h.calls().map((c) => c.name);
const parsed = (answer) => JSON.parse(answer.text);

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("nothing starts until it is asked to: making an engine runs no server", async (t) => {
  const h = hermetic(t);
  h.engine();
  await sleep(150);
  assert.equal(h.starts(), 0);
  assert.equal(fs.existsSync(h.memory), false);
});

test("the first message wakes once; the wake goes out on every turn and recall on each message", async (t) => {
  const h = hermetic(t);
  const engine = h.engine();
  const first = await engine.prefetch("s1", "Good morning, what is new?", { messageId: "m1" });
  assert.ok(first.wake.startsWith(WAKE_HEADER));
  assert.ok(first.session && first.wake.includes(first.session));
  await engine.callTool("remember", { text: FACT }, "s1");
  const second = await engine.prefetch("s1", "What is the parrot called?", { messageId: "m2" });
  assert.equal(second.wake, first.wake, "the same text all session: it sits in the system context");
  assert.ok(second.recall.startsWith(RECALL_HEADER));
  assert.match(second.recall, /Quillon/);
  assert.match(second.recall, /mem_0001/);
  assert.ok(!second.recall.includes("learned "), "lines that change between turns are left out");
  assert.equal(names(h).filter((n) => n === "wake").length, 1);
  // Every call carried the one session.
  for (const call of h.calls().filter((c) => c.name !== "wake")) assert.equal(call.arguments.session, first.session);
});

test("the same message built twice is looked up once", async (t) => {
  const h = hermetic(t);
  const engine = h.engine();
  await engine.callTool("remember", { text: FACT }, "s1");
  const a = await engine.prefetch("s1", "What is the parrot called?", { messageId: "m7" });
  const b = await engine.prefetch("s1", "What is the parrot called?", { messageId: "m7" });
  assert.equal(a.recall, b.recall);
  assert.match(b.recall, /Quillon/);
  assert.equal(names(h).filter((n) => n === "recall").length, 1);
});

test("a turn nobody typed (a heartbeat) wakes nothing and looks nothing up, and keeps a wake that is there", async (t) => {
  const h = hermetic(t);
  const engine = h.engine();
  assert.deepEqual(await engine.prefetch("s1", "", { mayWake: false }), { wake: "", recall: "", session: null });
  assert.equal(h.starts(), 0);
  const woke = await engine.prefetch("s1", "Hello there.");
  const quiet = await engine.prefetch("s1", "scheduled check", { mayWake: false });
  assert.equal(quiet.wake, woke.wake);
  assert.equal(quiet.recall, "");
  assert.equal(names(h).filter((n) => n === "wake").length, 1);
});

test("two OpenClaw sessions are two Counterparts sessions; a carried session keeps its own", async (t) => {
  const h = hermetic(t);
  const engine = h.engine();
  const one = await engine.prefetch("s1", "Hello there.");
  const two = await engine.prefetch("s2", "Hello there.");
  assert.notEqual(one.session, two.session);
  engine.carry("s1", "s1-compacted"); // compaction gave the conversation a new id
  const carried = await engine.prefetch("s1-compacted", "Carry on, please.");
  assert.equal(carried.session, one.session);
  engine.end("s2");
  assert.equal(engine.sessionOf("s2"), null);
  assert.equal(names(h).filter((n) => n === "wake").length, 2);
});

test("a tool call wakes if it has to, and delete_memory is remember with remove", async (t) => {
  const h = hermetic(t);
  const engine = h.engine();
  const stored = parsed(await engine.callTool("remember", { text: FACT, title: "The parrot" }, "s1"));
  assert.equal(stored.stored, true);
  assert.equal(stored.session, engine.sessionOf("s1"));
  const removed = parsed(await engine.callTool("delete_memory", { id: stored.id, now: true, extra: "dropped" }, "s1"));
  assert.equal(removed.removed, stored.id);
  const sent = h.calls().at(-1);
  assert.equal(sent.name, "remember");
  assert.deepEqual(sent.arguments, { remove: { id: stored.id, now: true }, session: engine.sessionOf("s1") });
  const status = await engine.callTool("counterparts_status", {}, "s1");
  assert.equal(h.calls().at(-1).name, "status");
  assert.equal(status.isError, false);
});

test("a tool that is not the plugin's is refused without a call", async (t) => {
  const h = hermetic(t);
  const answer = await h.engine().callTool("wake", {}, "s1");
  assert.equal(answer.isError, true);
  assert.match(answer.text, /unknown Counterparts tool/);
  assert.equal(h.starts(), 0);
});

test("long quiet: session_end is refused once, the plugin wakes again and it goes through", async (t) => {
  const h = hermetic(t);
  const engine = h.engine();
  const first = (await engine.prefetch("s1", "Hello there.")).session;
  h.backdate(first, 5); // the server lets a session go after four quiet hours
  const late = parsed(await engine.callTool("session_end", { memories: [{ content: "Invented: the lamp room is green now." }] }, "s1"));
  assert.equal(late.deposited, 1);
  const second = engine.sessionOf("s1");
  assert.ok(second && second !== first);
  assert.equal(late.session, second);
  assert.deepEqual(names(h).slice(-3), ["session_end", "wake", "session_end"]);
  // The new wake goes to the model with the next turn.
  assert.ok((await engine.prefetch("s1", "Where were we?")).wake.includes(second));
});

test("long quiet: a session id the model copied from the wake is kept current too", async (t) => {
  const h = hermetic(t);
  const engine = h.engine();
  const first = (await engine.prefetch("s1", "Hello there.")).session;
  h.backdate(first, 5);
  const late = parsed(await engine.callTool("session_end", { memories: [], session: first }, "s1"));
  assert.equal(late.session, engine.sessionOf("s1"));
  assert.notEqual(late.session, first);
  // A session that is not this conversation's is passed on as it is.
  await engine.callTool("recall", { question: "parrot", session: "someone-elses-session" }, "s1");
  assert.equal(h.calls().at(-1).arguments.session, "someone-elses-session");
});

test("long quiet: a save the server carried out without a session is not sent twice", async (t) => {
  const h = hermetic(t);
  const engine = h.engine();
  const first = (await engine.prefetch("s1", "Hello there.")).session;
  h.backdate(first, 5);
  const stored = parsed(await engine.callTool("remember", { text: FACT }, "s1"));
  assert.equal(stored.stored, true);
  assert.equal("sessionRefused" in stored, false, "the server's note (call wake) is not shown: the model has no wake tool");
  assert.equal("sessionNote" in stored, false);
  await sleep(300); // the wake in the background
  assert.equal(names(h).filter((n) => n === "remember").length, 1);
  assert.ok(engine.sessionOf("s1") && engine.sessionOf("s1") !== first);
});

test("long quiet, seen by recall on a message: the next turn has a new wake", async (t) => {
  const h = hermetic(t);
  const engine = h.engine();
  const first = await engine.prefetch("s1", "Hello there.");
  h.backdate(first.session, 5);
  await engine.prefetch("s1", "Anything about the parrot?");
  await sleep(300);
  const next = await engine.prefetch("s1", "And the lamp room?");
  assert.ok(next.session && next.session !== first.session);
  assert.ok(next.wake.includes(next.session));
});

test("about three and a half quiet hours by the plugin's own clock: wake again before asking", async (t) => {
  const h = hermetic(t);
  const engine = h.engine();
  let now = new Date(2026, 5, 10, 9, 0, 0).getTime();
  engine.clock = () => now;
  const first = (await engine.prefetch("s1", "Hello there.")).session;
  now += IDLE_LIMIT_MS - 60_000;
  assert.equal((await engine.prefetch("s1", "Still here.")).session, first);
  now += IDLE_LIMIT_MS + 60_000;
  const later = await engine.prefetch("s1", "Back again.");
  assert.ok(later.session && later.session !== first);
  assert.equal(names(h).filter((n) => n === "session_end").length, 0);
});

test("a new local day: a new wake, for an agent that is always on", async (t) => {
  const h = hermetic(t);
  const engine = h.engine();
  let now = new Date(2026, 5, 10, 23, 50, 0).getTime();
  engine.clock = () => now;
  const first = (await engine.prefetch("s1", "Good night.")).session;
  now += 20 * 60_000; // ten past midnight
  const morning = await engine.prefetch("s1", "Good morning.");
  assert.ok(morning.session && morning.session !== first);
  // A tool call notices the day as well.
  engine.setWokeDay("s1", "2026-01-01");
  await engine.callTool("recall", { question: "parrot" }, "s1");
  assert.notEqual(engine.sessionOf("s1"), morning.session);
});

test("a cold start does not stall: the turn goes on, tools say memory is still starting", async (t) => {
  const h = hermetic(t);
  const engine = h.engine(["--delay-start", "1500"], { wakeWaitMs: 200, toolStartWaitMs: 200 });
  let at = Date.now();
  assert.deepEqual(await engine.prefetch("s1", "Hello there."), { wake: "", recall: "", session: null });
  assert.ok(Date.now() - at < 1000, "the turn waited a moment, not for the start");
  at = Date.now();
  const answer = await engine.callTool("remember", { text: FACT }, "s1");
  assert.ok(Date.now() - at < 1000);
  assert.equal(answer.isError, true);
  assert.equal(parsed(answer).error, STILL_STARTING);
  await sleep(1800);
  // Once it is up: the wake goes out with the next turn, and exactly one session was started.
  const later = await engine.prefetch("s1", "Hello again.");
  assert.ok(later.wake.includes(later.session));
  assert.equal(names(h).filter((n) => n === "wake").length, 1);
  assert.equal(h.starts(), 1);
});

test("recall has a short budget: a slow one is skipped and the turn goes on", async (t) => {
  const h = hermetic(t);
  const engine = h.engine(["--slow-recall", "1200"], { recallBudgetMs: 150 });
  await engine.callTool("remember", { text: FACT }, "s1");
  const at = Date.now();
  const got = await engine.prefetch("s1", "What is the parrot called?");
  assert.ok(Date.now() - at < 900);
  assert.equal(got.recall, "");
  assert.ok(got.wake);
});

test("recallOnMessage off: no lookup per message, and recall still works as a tool", async (t) => {
  const h = hermetic(t);
  const engine = h.engine([], { recallOnMessage: false });
  await engine.callTool("remember", { text: FACT }, "s1");
  assert.equal((await engine.prefetch("s1", "What is the parrot called?")).recall, "");
  assert.equal(names(h).includes("recall"), false);
  assert.match((await engine.callTool("recall", { question: "parrot" }, "s1")).text, /Quillon/);
});

test("the server dies: it is restarted once, and the call goes through", async (t) => {
  const h = hermetic(t);
  const engine = h.engine(["--die-after", "3"]);
  await engine.callTool("remember", { text: FACT }, "s1"); // wake, remember
  const again = parsed(await engine.callTool("remember", { text: "Invented: the foghorn is called Maud." }, "s1")); // dies, restarts
  assert.equal(again.stored, true);
  assert.equal(h.starts(), 2);
});

test("a server that will not start is left alone for a while, and the answer says why", async (t) => {
  const h = hermetic(t);
  const engine = h.engine([], { command: [path.join(h.tmp, "no-such-program")] });
  const answer = await engine.callTool("remember", { text: FACT }, "s1");
  assert.equal(answer.isError, true);
  assert.match(answer.text, /not reachable right now/);
  assert.match(answer.text, /could not start/);
  const at = Date.now();
  assert.deepEqual(await engine.prefetch("s1", "Hello there."), { wake: "", recall: "", session: null });
  assert.ok(Date.now() - at < 300, "no wait while nothing is being tried");
  assert.equal(engine.health().status, "unavailable");
});

test("a server older than the minimum is not used, and the answer says how to update", async (t) => {
  const h = hermetic(t);
  const engine = h.engine(["--version", "0.4.2"]);
  const answer = await engine.callTool("remember", { text: FACT }, "s1");
  assert.match(answer.text, /Counterparts 0\.4\.2 is installed on this computer, and this plugin needs 0\.4\.17 or later/);
  assert.equal(names(h).length, 0, "nothing was asked of it");
  assert.equal(engine.serverFacts(), null);
});

test("a server with no wake tool is not used", async (t) => {
  const h = hermetic(t);
  const answer = await h.engine(["--no-wake"]).callTool("remember", { text: FACT }, "s1");
  assert.match(answer.text, /offers no wake tool/);
});

test("shutdown stops the server, and nothing outlives the engine", async (t) => {
  const h = hermetic(t);
  const engine = h.engine();
  await engine.prefetch("s1", "Hello there.");
  const { pid, argv } = engine.serverFacts();
  assert.ok(alive(pid));
  assert.deepEqual(argv.slice(-4), ["--config", path.join(h.memory, "claude-code.json"), "--dir", path.join(h.memory, "store")]);
  await engine.shutdown();
  assert.equal(alive(pid), false);
  assert.deepEqual(await engine.prefetch("s1", "Hello there."), { wake: "", recall: "", session: null });
  // After a reload the next call starts it again.
  engine.open();
  assert.ok((await engine.prefetch("s2", "Hello there.")).session);
  assert.equal(h.starts(), 2);
});

test("the tool list: short descriptions first, then the server's own, kept for the next run", async (t) => {
  const h = hermetic(t);
  const cacheDir = path.join(h.tmp, "state", "counterparts");
  const engine = h.engine([], { cacheDir });
  const before = engine.toolSchemas();
  assert.deepEqual(before, staticToolSchemas());
  assert.ok(before.every((tool) => tool.description.length < 200));
  await engine.prefetch("s1", "Hello there.");
  const live = engine.toolSchemas();
  const remember = live.find((tool) => tool.name === "remember");
  assert.ok(remember.description.length > 500, "the server's description");
  assert.equal("session" in remember.parameters.properties, false, "the plugin fills the session in");
  const sessionEnd = live.find((tool) => tool.name === "session_end");
  assert.equal("required" in sessionEnd.parameters, false);
  assert.ok(live.find((tool) => tool.name === "delete_memory").description.length < 200, "always the plugin's own");
  assert.ok(live.find((tool) => tool.name === "counterparts_status").description.length > 500, "the server's `status`");
  const recall = live.find((tool) => tool.name === "recall");
  assert.ok(recall.description.length < 200, "recall keeps the short one, so OpenClaw can keep it in the model's list");
  assert.ok("question" in recall.parameters.properties && !("session" in recall.parameters.properties), "with the server's arguments");
  assert.equal(live.some((tool) => tool.name === "wake"), false);
  await engine.shutdown();

  // A new process: the list comes from the file, with no server running.
  const next = h.engine([], { cacheDir });
  assert.deepEqual(next.toolSchemas(), live);
  assert.equal(h.starts(), 1);
  const cached = JSON.parse(fs.readFileSync(path.join(cacheDir, "tools.json"), "utf8"));
  assert.equal(cached.version, "0.4.17");
  assert.equal(cached.tools.some((tool) => tool.name === "wake"), false);
});

test("tools: core offers five", (t) => {
  const h = hermetic(t);
  const engine = h.engine([], { tools: "core" });
  assert.deepEqual(engine.toolSchemas().map((tool) => tool.name), ["remember", "recall", "delete_memory", "session_end", "self_page"]);
  assert.deepEqual(schemasFromServer([], "core"), staticToolSchemas("core"));
});

test("the save before compaction uses the session that is there and wakes none", async (t) => {
  const h = hermetic(t);
  const engine = h.engine();
  // No session yet: the save still happens, with no session and no wake.
  const first = parsed(await engine.callTool("remember", { text: FACT }, "flush-1", { detached: true }));
  assert.equal(first.stored, true);
  assert.equal(names(h).includes("wake"), false);
  assert.equal("session" in h.calls().at(-1).arguments, false);
  // With a session: it is used.
  const live = (await engine.prefetch("s1", "Hello there.")).session;
  await engine.callTool("remember", { text: "Invented: the foghorn is called Maud." }, "s1", { detached: true });
  assert.equal(h.calls().at(-1).arguments.session, live);
  assert.equal(names(h).filter((n) => n === "wake").length, 1);
});

test("settings: only what is understood is taken", () => {
  const options = optionsFrom({ dataDir: " /tmp/x ", tools: "core", recallOnMessage: false, command: ["a", "b"], wakeWaitMs: -5, unknown: 1 });
  assert.equal(options.dataDir, "/tmp/x");
  assert.equal(options.tools, "core");
  assert.equal(options.recallOnMessage, false);
  assert.deepEqual(options.command, ["a", "b"]);
  assert.equal(options.wakeWaitMs, 5000);
  assert.equal(optionsFrom(null).dataDir, undefined);
  assert.equal(optionsFrom({ command: ["ok", ""] }).command, undefined);
});

test("the test guard is what stands between a mistake and a real memory", async (t) => {
  const h = hermetic(t, { expectRefusal: true });
  // An engine with no folder would open ~/.counterparts. Under the guard nothing starts.
  const engine = h.engine([], { dataDir: undefined });
  const answer = await engine.callTool("remember", { text: FACT }, "s1");
  assert.equal(answer.isError, true);
  assert.match(answer.text, /test guard/);
  assert.equal(h.starts(), 0);
  assert.equal(launch.REFUSALS.length > 0, true);
});
