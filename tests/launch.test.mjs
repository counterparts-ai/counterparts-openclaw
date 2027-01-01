// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Resonant Ventures LLC
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import * as launch from "../dist/launch.js";
import { PROTECTED, REAL_HOME, fakeBin, hermetic } from "./helpers.mjs";

const SYSTEM = "/usr/bin:/bin";

test("versions: the pin is one exact release, and older than the minimum is too old", () => {
  assert.match(launch.PINNED_VERSION, /^\d+\.\d+\.\d+$/);
  assert.equal(launch.PACKAGE, `counterparts@${launch.PINNED_VERSION}`);
  assert.equal(launch.tooOld("0.4.16"), true);
  assert.equal(launch.tooOld("0.3.99"), true);
  assert.equal(launch.tooOld(launch.MIN_VERSION), false);
  assert.equal(launch.tooOld("0.5.0"), false);
  assert.equal(launch.tooOld("v1.0.0-beta.1"), false);
  assert.equal(launch.tooOld("not a version"), false);
});

test("the guard knows a real memory folder: the folder, its store, another case, a link into it", (t) => {
  const h = hermetic(t);
  for (const root of PROTECTED) {
    assert.equal(launch.isProtected(root), true, root);
    assert.equal(launch.isProtected(path.join(root, "store")), true);
    assert.equal(launch.isProtected(path.join(root, "store", "counterparts.sqlite")), true);
  }
  assert.equal(launch.isProtected(path.join(REAL_HOME, ".Counterparts", "STORE")), true);
  assert.equal(launch.isProtected(path.join(REAL_HOME, ".counterparts-other")), false);
  assert.equal(launch.isProtected(h.memory), false);
  // A link that points into a real memory counts. Making the link opens nothing.
  const link = path.join(h.tmp, "innocent-name");
  fs.symlinkSync(path.join(REAL_HOME, ".counterparts"), link);
  assert.equal(launch.isProtected(link), true);
  assert.equal(launch.isProtected(path.join(link, "store")), true);
});

test("with the guard on, a launch with no folder is refused", (t) => {
  hermetic(t, { expectRefusal: true });
  assert.throws(() => launch.launches({ command: ["true"] }), launch.LaunchRefused);
});

test("with the guard on, a folder inside a real memory is refused, linked or not", (t) => {
  const h = hermetic(t, { expectRefusal: true });
  assert.throws(() => launch.launches({ dataDir: path.join(REAL_HOME, ".counterparts"), command: ["true"] }), launch.LaunchRefused);
  assert.throws(() => launch.launches({ dataDir: path.join(REAL_HOME, ".BANSAI", "x"), command: ["true"] }), launch.LaunchRefused);
  const link = path.join(h.tmp, "link");
  fs.symlinkSync(path.join(REAL_HOME, ".claude-engram"), link);
  assert.throws(() => launch.launches({ dataDir: link, command: ["true"] }), launch.LaunchRefused);
  // The store child alone being a link into a real memory counts too.
  const folder = path.join(h.tmp, "looks-fine");
  fs.mkdirSync(folder);
  fs.symlinkSync(path.join(REAL_HOME, ".counterparts", "store"), path.join(folder, "store"));
  assert.throws(() => launch.launches({ dataDir: folder, command: ["true"] }), launch.LaunchRefused);
  assert.equal(fs.existsSync(path.join(folder, "claude-code.json")), false, "refused before anything was written");
});

test("with the guard on, the real home as HOME is refused", (t) => {
  const h = hermetic(t, { expectRefusal: true });
  assert.throws(() => launch.launches({ dataDir: h.memory, command: ["true"], baseEnv: { ...process.env, HOME: REAL_HOME } }), launch.LaunchRefused);
});

test("a named folder is passed as --config <folder>/claude-code.json --dir <folder>/store", (t) => {
  const h = hermetic(t);
  const [only] = launch.launches({ dataDir: h.memory, command: ["server"] });
  assert.deepEqual(only.argv, ["server", "--config", path.join(h.memory, "claude-code.json"), "--dir", path.join(h.memory, "store")]);
  assert.equal(only.env.COUNTERPARTS_REQUIRE_EXPLICIT_DIR, "1");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.memory, "claude-code.json"), "utf8")), { dataDir: path.join(h.memory, "store") });
});

test("no folder named: nothing is passed, so the server uses its own default", () => {
  // The guard is off here on purpose, and nothing is started: only the command line is built.
  const [only] = launch.launches({ command: ["server"], baseEnv: { PATH: SYSTEM, HOME: "/nonexistent" } });
  assert.deepEqual(only.argv, ["server"]);
  assert.equal("COUNTERPARTS_REQUIRE_EXPLICIT_DIR" in only.env, false);
});

test("the server gets a short list of ordinary variables, and no keys", (t) => {
  const h = hermetic(t);
  const [only] = launch.launches({
    dataDir: h.memory,
    command: ["server"],
    baseEnv: { ...process.env, OPENAI_API_KEY: "invented", ANTHROPIC_API_KEY: "invented", OPENCLAW_GATEWAY_TOKEN: "invented", COUNTERPARTS_SESSION: "x", COUNTERPARTS_DATA_DIR: "/elsewhere", LC_ALL: "C" },
  });
  for (const key of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENCLAW_GATEWAY_TOKEN", "COUNTERPARTS_SESSION", "COUNTERPARTS_DATA_DIR"]) assert.equal(key in only.env, false, key);
  assert.equal(only.env.LC_ALL, "C");
  assert.equal(only.env.HOME, h.home);
});

test("launch order: a copy on PATH at the minimum version is the only candidate", (t) => {
  const h = hermetic(t);
  const pkg = path.join(h.tmp, "global", "node_modules", "counterparts");
  fs.mkdirSync(path.join(pkg, "bin"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "counterparts", version: launch.MIN_VERSION }));
  fs.writeFileSync(path.join(pkg, "bin", "serve"), "#!/bin/sh\n", { mode: 0o755 });
  const bin = fakeBin(path.join(h.tmp, "bin"), { node: "v22.15.0", npx: "10.0.0" });
  fs.symlinkSync(path.join(pkg, "bin", "serve"), path.join(bin, "counterparts-mcp"));
  const base = { ...process.env, PATH: `${bin}:${SYSTEM}` };
  const found = launch.launches({ dataDir: h.memory, baseEnv: base, host: null });
  assert.equal(found.length, 1);
  assert.equal(found[0].label, "counterparts-mcp on PATH");
  assert.equal(found[0].argv[0], path.join(bin, "counterparts-mcp"));

  // A newer one is fine.
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "counterparts", version: "9.0.0" }));
  assert.equal(launch.launches({ dataDir: h.memory, baseEnv: base, host: null }).length, 1);

  // An older one is not started, nothing else is tried, and the sentence says what to do.
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "counterparts", version: "0.4.2" }));
  assert.throws(() => launch.launches({ dataDir: h.memory, baseEnv: base, host: null }), (error) => {
    assert.ok(error instanceof launch.LaunchBlocked);
    assert.match(error.message, /Counterparts 0\.4\.2 is installed .* needs 0\.4\.17 or later\. Update it with `npm install -g counterparts@latest`/);
    return true;
  });
  assert.match(launch.unavailableReason(launch.runtime(base.PATH, null)), /Counterparts 0\.4\.2 is installed/);
});

test("launch order: none installed, so the pinned package by npx, then bun x; never latest", (t) => {
  const h = hermetic(t);
  const bin = fakeBin(path.join(h.tmp, "bin"), { node: "v22.15.0", npx: "10.0.0", bun: "1.3.0" });
  const found = launch.launches({ dataDir: h.memory, baseEnv: { ...process.env, PATH: `${bin}:${SYSTEM}` }, host: null });
  assert.deepEqual(found.map((l) => l.label), ["npx", "npx, offline", "bun x"]);
  assert.deepEqual(found[0].argv.slice(0, 5), [path.join(bin, "npx"), "-y", "-p", `counterparts@${launch.PINNED_VERSION}`, "counterparts-mcp"]);
  assert.equal(found[1].env.npm_config_offline, "true");
  assert.deepEqual(found[2].argv.slice(0, 5), [path.join(bin, "bun"), "x", "--package", `counterparts@${launch.PINNED_VERSION}`, "counterparts-mcp"]);
  for (const one of found) {
    assert.ok(!one.argv.join(" ").includes("latest"));
    assert.deepEqual(one.argv.slice(-4), ["--config", path.join(h.memory, "claude-code.json"), "--dir", path.join(h.memory, "store")]);
  }
});

test("an old Node on PATH: the Node that runs OpenClaw is used, and goes first on the server's PATH", (t) => {
  const h = hermetic(t);
  const old = fakeBin(path.join(h.tmp, "old"), { node: "v20.19.1", npx: "10.0.0" });
  const hostDir = fakeBin(path.join(h.tmp, "host"), { node: "v24.16.0", npx: "11.0.0" });
  const found = launch.launches({
    dataDir: h.memory,
    baseEnv: { ...process.env, PATH: `${old}:${SYSTEM}` },
    host: { execPath: path.join(hostDir, "node"), node: "24.16.0" },
  });
  assert.equal(found[0].label, "npx");
  assert.equal(found[0].argv[0], path.join(hostDir, "npx"));
  assert.equal(found[0].env.PATH.split(":")[0], hostDir);
});

test("no Bun and no Node new enough: nothing to start, and one sentence says why", (t) => {
  const h = hermetic(t);
  const old = fakeBin(path.join(h.tmp, "old"), { node: "v20.19.1", npx: "10.0.0" });
  const withOld = `${old}:${SYSTEM}`;
  assert.deepEqual(launch.launches({ dataDir: h.memory, baseEnv: { ...process.env, PATH: withOld }, host: null }), []);
  assert.match(launch.unavailableReason(launch.runtime(withOld, null)), /^Node 20\.19 is on your PATH, and Counterparts needs Node 22\.15 or later, or Bun 1\.3 or later\./);
  assert.deepEqual(launch.launches({ dataDir: h.memory, baseEnv: { ...process.env, PATH: SYSTEM }, host: null }), []);
  assert.match(launch.unavailableReason(launch.runtime(SYSTEM, null)), /^Counterparts needs Bun 1\.3\+ or Node 22\.15\+ on your PATH, and neither was found\./);
});

test("the availability check starts no download: it reads files and asks node its version", (t) => {
  const h = hermetic(t);
  // npx and bun here would leave a mark if they were run. Only `node --version` may run.
  const bin = path.join(h.tmp, "bin");
  fs.mkdirSync(bin);
  const mark = path.join(h.tmp, "ran");
  for (const name of ["npx", "bun"]) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho ${name} >> "${mark}"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "node"), "#!/bin/sh\necho v22.15.0\n", { mode: 0o755 });
  const rt = launch.runtime(`${bin}:${SYSTEM}`, null);
  assert.equal(launch.unavailableReason(rt), null);
  assert.match(launch.describe(rt), /none installed; npx downloads counterparts@0\.4\.18 at the first start/);
  launch.launches({ dataDir: h.memory, baseEnv: { ...process.env, PATH: `${bin}:${SYSTEM}` }, host: null });
  assert.equal(fs.existsSync(mark), false);
});
