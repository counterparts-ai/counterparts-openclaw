// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Resonant Ventures LLC
//
// The one real-path test. Run it with:  scripts/test.sh --real
//
// Real: OpenClaw itself (its installer, its plugin loader, its agent loop, its memory status)
// and a real `counterparts-mcp` child process on a temporary memory folder.
// Faked: only the model (fake-model.mjs answers in its place, on 127.0.0.1).
// No key, no account, no model call. Invented content only.
//
// Everything OpenClaw keeps (home, state, config, workspace, temp files) is under one
// temporary folder, named on every invocation. Nothing here starts a Gateway or a service.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startFakeModel } from "./fake-model.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const OPENCLAW = process.env.OPENCLAW_PACKAGE; // the folder of an installed `openclaw` package
assert.ok(OPENCLAW && fs.existsSync(path.join(OPENCLAW, "openclaw.mjs")), "set OPENCLAW_PACKAGE (scripts/test.sh --real does)");

// -- the guard: no real memory, and the real home is left as it was --------------------------

const REAL_HOME = fs.realpathSync(os.userInfo().homedir); // not $HOME: the runs below move that
const PROTECTED = [".counterparts", ".bansai", ".claude-engram"].map((name) => path.join(REAL_HOME, name));

function resolved(p) {
  let current = path.resolve(p);
  const rest = [];
  for (;;) {
    try {
      current = fs.realpathSync(current);
      break;
    } catch {
      rest.unshift(path.basename(current));
      current = path.dirname(current);
    }
  }
  return path.join(current, ...rest).toLowerCase();
}

function assertNotReal(p) {
  const mine = resolved(p);
  for (const root of PROTECTED) {
    const theirs = resolved(root);
    assert.ok(mine !== theirs && !mine.startsWith(theirs + path.sep), `HERMETIC GUARD: ${p} is inside the real ${root}`);
  }
  return p;
}

const homeBefore = fs.readdirSync(REAL_HOME).sort();

const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.REAL_PATH_TMP || os.tmpdir(), "cp-openclaw-real-")));
const memory = assertNotReal(path.join(root, "memory"));
assertNotReal(path.join(memory, "store"));
const dirs = Object.fromEntries(["home", "state", "workspace", "tmp", "cwd", "xdg"].map((name) => [name, path.join(root, name)]));
for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
const configPath = path.join(dirs.state, "openclaw.json");

// Where a `counterparts-mcp` and a bun are, if this computer has them. Only their folders go
// on PATH. With none, the plugin downloads the pinned package with npx (into the temporary home).
// REAL_PATH_PINNED=1 leaves them off, so the runs take the pinned download whatever is installed.
const extra = (process.env.REAL_PATH_PINNED ? [] : ["counterparts-mcp", "bun"])
  .map((name) => (process.env.PATH || "").split(path.delimiter).find((dir) => dir && fs.existsSync(path.join(dir, name))))
  .filter(Boolean);

// The whole environment of every OpenClaw run: nothing is inherited but what is named here.
const env = {
  PATH: [path.dirname(process.execPath), ...extra, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(path.delimiter),
  HOME: dirs.home,
  USER: os.userInfo().username,
  LANG: "en_US.UTF-8",
  TERM: "dumb",
  NO_COLOR: "1",
  CI: "1",
  OPENCLAW_HOME: dirs.home,
  OPENCLAW_STATE_DIR: dirs.state,
  OPENCLAW_CONFIG_PATH: configPath,
  OPENCLAW_WORKSPACE_DIR: dirs.workspace,
  TMPDIR: dirs.tmp,
  XDG_CONFIG_HOME: path.join(dirs.xdg, "config"),
  XDG_CACHE_HOME: path.join(dirs.xdg, "cache"),
  XDG_DATA_HOME: path.join(dirs.xdg, "data"),
  XDG_STATE_HOME: path.join(dirs.xdg, "state"),
  ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}),
  COUNTERPARTS_OPENCLAW_TEST_GUARD: "1", // the launcher refuses a real memory, or the real home as HOME
};

function openclaw(args, { timeoutMs = 240_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(OPENCLAW, "openclaw.mjs"), ...args], { env, cwd: dirs.cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

// One turn OpenClaw itself places as the owner's (`agent exec`), on this test's state folder.
const ownerTurn = (message) => openclaw(["agent", "exec", message, "--json", "--state-dir", dirs.state, "--cwd", dirs.workspace]);

function jsonOf(run, what) {
  assert.equal(run.code, 0, `${what} failed:\n${run.stdout.slice(-2000)}\n${run.stderr.slice(-3000)}`);
  return JSON.parse(run.stdout.slice(run.stdout.indexOf("{")));
}

const sessionFiles = () =>
  fs.readdirSync(path.join(memory, "store", "sessions")).filter((name) => /^[0-9a-f-]{36}\.json$/.test(name)).map((name) => name.slice(0, -5));

const systemOf = (request) => model.textOfContent(request.body.messages.find((m) => m.role === "system" || m.role === "developer")?.content);
const lastUserOf = (request) => model.textOfContent([...request.body.messages].reverse().find((m) => m.role === "user")?.content);
const toolTexts = (request) => request.body.messages.filter((m) => m.role === "tool").map((m) => model.textOfContent(m.content));
const wokenSession = (text) => /session[:=]\s*([0-9a-f-]{36})/.exec(text.slice(text.indexOf("Counterparts: your memory's wake")))?.[1];
const say = (line) => console.log(line);

let quietBackdated = null;
const model = await startFakeModel({
  // Called between the two tool calls of the third run: four quiet hours and the server lets a
  // session go, so its record is backdated by five.
  onQuiet: async () => {
    const live = wokenSession(systemOf(model.requests.at(-1)));
    const record = path.join(memory, "store", "sessions", `${live}.json`);
    const data = JSON.parse(fs.readFileSync(record, "utf8"));
    data.lastBoundaryAt -= 5 * 3600 * 1000;
    fs.writeFileSync(record, JSON.stringify(data));
    quietBackdated = live;
  },
});

let failed = null;
try {
  // -- 1. OpenClaw's own install, with the capabilities accepted on the command line ---------
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      models: {
        mode: "merge",
        providers: {
          fake: {
            baseUrl: `http://127.0.0.1:${model.port}/v1`,
            api: "openai-completions",
            apiKey: "not-a-key",
            models: [{ id: "fake-model", name: "Fake", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 120000, maxTokens: 4096 }],
          },
        },
      },
      agents: { defaults: { model: { primary: "fake/fake-model" } } },
      // The folder is named before the plugin is installed: it never runs without one here.
      plugins: { entries: { counterparts: { config: { dataDir: memory } } } },
      // `agent exec` defaults to the `coding` tool profile, which leaves plugin tools out.
      tools: { alsoAllow: ["counterparts"] },
    }),
  );
  const install = await openclaw(["plugins", "install", "--link", REPO, "--force", "--accept-capabilities"]);
  assert.equal(install.code, 0, install.stdout + install.stderr);
  say("--- openclaw plugins install --link <repo> --force --accept-capabilities ---");
  say(install.stdout.trim().split("\n").slice(-3).join("\n"));

  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.equal(config.plugins.slots.memory, "counterparts", "the install selects the memory slot");
  assert.equal(config.plugins.entries.counterparts.enabled, true);
  assert.equal(config.plugins.entries.counterparts.config.dataDir, memory);

  // -- 2. The real loader: what it registered -------------------------------------------------
  const inspect = jsonOf(await openclaw(["plugins", "inspect", "counterparts", "--runtime", "--json"]), "plugins inspect");
  assert.equal(inspect.plugin.status, "loaded");
  assert.equal(inspect.plugin.kind, "memory");
  assert.equal(inspect.plugin.memorySlotSelected, true);
  assert.equal(inspect.plugin.source, path.join(REPO, "dist", "index.js"), "the built entry is what loads");
  assert.equal(inspect.plugin.trust.conversationAccessAccepted, true);
  assert.deepEqual(inspect.typedHooks.map((h) => h.name).sort(), ["before_prompt_build", "gateway_stop", "session_end", "session_start"]);
  for (const name of ["remember", "recall", "delete_memory", "session_end", "self_page"]) assert.ok(inspect.plugin.toolNames.includes(name), name);
  assert.deepEqual(inspect.diagnostics ?? [], []);
  say(`--- loaded by OpenClaw's loader: ${inspect.typedHooks.length} hooks, ${inspect.plugin.toolNames.length} tools, memory slot selected ---`);

  const status = await openclaw(["memory", "status"]);
  assert.equal(status.code, 0, status.stderr);
  assert.match(status.stdout, /Provider: counterparts \(selected memory slot\)/);
  assert.match(status.stdout, /Health: ready/);

  // -- 3. Session one: the model saves a fact ---------------------------------------------------
  const before = model.requests.length;
  const one = jsonOf(
    await ownerTurn("REMEMBER: Invented for a test: the lighthouse keeper's parrot is called Quillon."),
    "session one",
  );
  assert.equal(one.payloads.at(-1).text, "Saved.");
  const oneRequests = model.requests.slice(before);
  assert.ok(oneRequests.length >= 2, "the model was asked, called a tool, and was asked again");
  const oneSystem = systemOf(oneRequests[0]);
  assert.match(oneSystem, /Counterparts: your memory's wake for this session/, "before_prompt_build fired and the wake reached the model");
  assert.match(oneSystem, /# Counterparts memory/, "the memory slot's guidance is in the prompt");
  const sessionOne = wokenSession(oneSystem);
  assert.ok(sessionOne, "the wake names its session");
  const saved = toolTexts(oneRequests.at(-1)).join("\n");
  const memoryId = /mem_[A-Za-z0-9_-]+/.exec(saved)?.[0];
  assert.ok(memoryId && /"stored":\s*true/.test(saved), `remember stored it: ${saved.slice(0, 300)}`);
  assert.deepEqual(sessionFiles(), [sessionOne], "one Counterparts session, the one the wake named, used by the tool call");
  // The tool list is the running server's own, kept for the next run.
  const cache = JSON.parse(fs.readFileSync(path.join(dirs.state, "counterparts", "tools.json"), "utf8"));
  assert.ok(cache.tools.some((t) => t.name === "remember") && cache.version, "the server's tool list was cached");
  say(`--- session one: wake ${sessionOne}, remember stored ${memoryId} (counterparts ${cache.version}, ${extra.some((dir) => fs.existsSync(path.join(dir, "counterparts-mcp"))) ? "the copy on PATH" : "the pinned package, by npx"}) ---`);

  // -- 4. Session two: a new session recalls it -------------------------------------------------
  const mark = model.requests.length;
  const two = jsonOf(await ownerTurn("What is the lighthouse keeper's parrot called?"), "session two");
  assert.equal(two.payloads.at(-1).text, "ok");
  const twoRequest = model.requests[mark];
  const sessionTwo = wokenSession(systemOf(twoRequest));
  assert.ok(sessionTwo && sessionTwo !== sessionOne, "a new OpenClaw session is a new Counterparts session");
  const asked = lastUserOf(twoRequest);
  assert.match(asked, /Counterparts: recalled for this message/, "recall ran for the message");
  assert.match(asked, /Quillon/, "and found the fact from session one");
  assert.ok(asked.includes(memoryId), "by the id it was stored under");
  // What the model is shown: `remember` with its full definition, and by now (the list was
  // kept by session one) in the running server's own words, with no `session` to fill in.
  const described = JSON.stringify(twoRequest.body.tools ?? []);
  const shown = (twoRequest.body.tools ?? []).map((t) => t.function ?? t).find((t) => t.name === "remember");
  assert.ok(shown, "remember is in the model's tool list, not only findable by search");
  assert.equal(shown.description, cache.tools.find((t) => t.name === "remember").description, "with the server's own description");
  assert.ok(shown.description.length > 500);
  assert.equal("session" in (shown.parameters?.properties ?? {}), false);
  const recallShown = (twoRequest.body.tools ?? []).map((t) => t.function ?? t).find((t) => t.name === "recall");
  assert.ok(recallShown, "recall is in the model's tool list too");
  say(`--- session two: wake ${sessionTwo}, recalled "${/[^\n]*Quillon[^\n]*/.exec(asked)[0].trim().slice(0, 90)}" ---`);
  say(`    tool definitions sent to the model: ${described.length} characters`);

  // -- 4b. A turn OpenClaw does not place (a session with no chat type): the memory stays shut ---
  const shutAt = model.requests.length;
  const shut = await openclaw(["agent", "--local", "--session-id", "real-path-unplaced", "--json", "--message", "REMEMBER: Invented for a test: this must not be saved."]);
  assert.equal(shut.code, 0, shut.stdout.slice(-1500) + shut.stderr.slice(-3000));
  assert.match(shut.stderr, /memory audience unavailable/, "OpenClaw itself says it cannot place this turn");
  const shutRequests = model.requests.slice(shutAt);
  assert.ok(!/Counterparts: your memory's wake/.test(systemOf(shutRequests[0])), "no wake");
  assert.ok(!/Counterparts: recalled/.test(lastUserOf(shutRequests[0])), "no recall");
  assert.match(toolTexts(shutRequests.at(-1)).join("\n"), /owner's private memory/, "and the tool refuses");
  assert.deepEqual(sessionFiles().sort(), [sessionOne, sessionTwo].sort(), "nothing was woken for it");
  say("--- a turn OpenClaw could not place: no wake, no recall, remember refused ---");

  // -- 5. A session quiet past the server's four hours, inside one run --------------------------
  const at = model.requests.length;
  const three = jsonOf(
    await ownerTurn("QUIET: Invented for a test: the keeper oils the lens on Thursdays."),
    "the long-quiet run",
  );
  assert.equal(three.payloads.at(-1).text, "Done.");
  const threeRequests = model.requests.slice(at);
  const sessionThree = wokenSession(systemOf(threeRequests[0]));
  assert.equal(quietBackdated, sessionThree, "the session the run woke is the one that was backdated");
  const results = toolTexts(threeRequests.at(-1));
  assert.equal(results.length, 2);
  const late = results[1];
  assert.ok(!/session-not-live|session-unknown|"error"/.test(late), `session_end went through after a second wake: ${late.slice(0, 300)}`);
  assert.match(late, /"deposited":\s*1/);
  const after = sessionFiles().filter((id) => ![sessionOne, sessionTwo, sessionThree].includes(id));
  assert.equal(after.length, 1, "the plugin woke once more, and only once");
  assert.ok(late.includes(after[0]), "and the hand-back went to the new session");
  say(`--- long quiet: ${sessionThree} backdated 5 h, session_end refused once, woke ${after[0]}, handed back ---`);

  // -- 6. Where things are, and what is left running ----------------------------------------------
  assert.ok(fs.existsSync(path.join(memory, "store", "counterparts.sqlite")), "the memory is in the folder it was told");
  assert.ok(!fs.existsSync(path.join(dirs.home, ".counterparts")), "and no default folder was made under the temporary home");
  const ps = spawnSync("ps", ["-axo", "command"], { encoding: "utf8" }).stdout;
  const left = ps.split("\n").filter((line) => line.includes(root));
  assert.deepEqual(left, [], "no server, and nothing of OpenClaw's, still running on this test's folders");
  const homeAfter = fs.readdirSync(REAL_HOME).sort();
  assert.deepEqual(homeAfter.filter((n) => !homeBefore.includes(n)), [], "nothing new in the real home");
  say("--- nothing left running; the real home has no new entry ---");
} catch (error) {
  failed = error;
} finally {
  await model.close();
  if (failed || process.env.REAL_PATH_KEEP) {
    fs.writeFileSync(path.join(root, "model-requests.json"), JSON.stringify(model.requests, null, 1));
    console.error(`kept for a look: ${root}`);
  } else {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log("REAL PATH OK");
