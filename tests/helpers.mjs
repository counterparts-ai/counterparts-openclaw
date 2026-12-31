// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Resonant Ventures LLC
//
// What every unit test shares. The rule kept here: no test may open a real memory.
//
// - every test gets its own temporary home and its own temporary memory folder, made here
//   and removed here, and passes the folder explicitly;
// - the launcher's test guard is on for the whole run, so a launch with no folder, a folder
//   inside the real `~/.counterparts` (or `~/.bansai`, `~/.claude-engram`), or the real home
//   as HOME is refused before any process starts;
// - a refusal fails the test that caused it, even if the code under test logged it and went on.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as launch from "../dist/launch.js";
import { Engine } from "../dist/engine.js";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const FAKE_SERVER = path.join(ROOT, "tests", "fake-server.mjs");
export const REAL_HOME = fs.realpathSync(os.userInfo().homedir); // not $HOME: the tests move that
export const PROTECTED = [".counterparts", ".bansai", ".claude-engram"].map((name) => path.join(REAL_HOME, name));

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

/** Fail loudly if `p` is, or is inside, a real memory folder (symlinks resolved, case ignored). */
export function assertNotReal(p) {
  const mine = resolved(p);
  for (const root of PROTECTED) {
    const theirs = resolved(root);
    assert.ok(mine !== theirs && !mine.startsWith(theirs + path.sep), `HERMETIC GUARD: ${p} is inside the real ${root}`);
  }
  return p;
}

/** A temporary home, the guard on, other hosts' variables gone. Returns what the test needs
 * and a `done()` that removes the folders and fails on a refused launch. */
export function hermetic(t, { expectRefusal = false } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cp-openclaw-test-")));
  assertNotReal(tmp);
  const home = path.join(tmp, "home");
  fs.mkdirSync(home);
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("COUNTERPARTS_") || key.startsWith("CLAUDE") || key.startsWith("OPENCLAW_")) delete process.env[key];
  }
  process.env.HOME = home;
  process.env[launch.TEST_GUARD_ENV] = "1";
  launch.REFUSALS.length = 0;
  const memory = assertNotReal(path.join(tmp, "memory"));
  assertNotReal(path.join(memory, "store"));
  const engines = [];
  t.after(async () => {
    for (const engine of engines) await engine.shutdown();
    const refused = [...launch.REFUSALS];
    launch.REFUSALS.length = 0;
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    if (!saved.CP_TEST_KEEP) fs.rmSync(tmp, { recursive: true, force: true });
    if (expectRefusal) assert.ok(refused.length, "this test expected the guard to refuse a launch, and it did not");
    else assert.deepEqual(refused, [], "HERMETIC GUARD refused a launch");
  });
  return {
    tmp,
    home,
    memory,
    /** An engine on the fake server and this test's folder, shut down afterwards. */
    engine(flags = [], options = {}) {
      const engine = new Engine({
        dataDir: memory,
        command: [process.execPath, FAKE_SERVER, ...flags],
        startTimeoutMs: 15_000,
        callTimeoutMs: 5_000,
        ...options,
      });
      engines.push(engine);
      return engine;
    },
    /** What the fake server was asked, in order. */
    calls() {
      try {
        return fs.readFileSync(path.join(memory, "store", "calls.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
      } catch {
        return [];
      }
    },
    /** How many times a fake server process started. */
    starts() {
      try {
        return fs.readFileSync(path.join(memory, "store", "starts.log"), "utf8").split("\n").filter(Boolean).length;
      } catch {
        return 0;
      }
    },
    backdate(session, hours) {
      const file = path.join(memory, "store", "fake-sessions.json");
      const sessions = JSON.parse(fs.readFileSync(file, "utf8"));
      sessions[session] -= hours * 3600 * 1000;
      fs.writeFileSync(file, JSON.stringify(sessions));
    },
  };
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A folder of stand-in programs for PATH: each prints what it is told and exits. */
export function fakeBin(dir, programs) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, output] of Object.entries(programs)) {
    fs.writeFileSync(path.join(dir, name), `#!/bin/sh\necho "${output}"\n`, { mode: 0o755 });
  }
  return dir;
}
