// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Resonant Ventures LLC
//
// How the local Counterparts server is found and started. No OpenClaw imports, no network.
//
// The server is the npm package `counterparts` (its `counterparts-mcp` bin). It needs
// Bun 1.3+ or Node 22.15+. Where the memory lives:
//
// - nothing configured: the server's own default, `~/.counterparts`, so this memory is the
//   same one Claude Code and Hermes use on this computer;
// - `dataDir` configured: that folder, laid out like the default one
//   (`<folder>/claude-code.json` beside `<folder>/store`).

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PACKAGE_NAME = "counterparts";
// The one Counterparts release this plugin downloads when none is installed. It is the
// release the tests ran against. BUMP IT PER RELEASE, after `scripts/test.sh --real` passes
// on the new one; nothing here ever asks npm for "latest".
export const PINNED_VERSION = "0.4.17";
// The oldest release this plugin will talk to. An installed copy older than this is not
// started (and nothing newer is run on its memory behind its back): the person updates it.
export const MIN_VERSION = "0.4.17";
export const PACKAGE = `${PACKAGE_NAME}@${PINNED_VERSION}`;
export const BIN = "counterparts-mcp";
export const MIN_NODE: readonly [number, number] = [22, 15];
export const CONFIG_NAME = "claude-code.json";
export const STORE_NAME = "store";

// Set by the tests. With it, a launch that would open a real memory is refused here, at the
// one place every launch goes through.
export const TEST_GUARD_ENV = "COUNTERPARTS_OPENCLAW_TEST_GUARD";
const PROTECTED = [".counterparts", ".bansai", ".claude-engram"];

// What the child process may inherit. Model keys and other secrets in OpenClaw's
// environment are not on this list, so they never reach the server.
const ENV_KEEP = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LANGUAGE", "TZ", "TMPDIR", "TEMP", "TMP",
  "TERM", "COLORTERM", "NO_COLOR", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy",
  "https_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
  "SYSTEMROOT", "SystemRoot", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "PATHEXT", "COMSPEC",
  "NVM_DIR", "NVM_BIN", "BUN_INSTALL", "VOLTA_HOME", "FNM_DIR",
]);
const ENV_KEEP_PREFIXES = ["LC_", "XDG_", "npm_config_", "NPM_CONFIG_", "BUN_CONFIG_", "COUNTERPARTS_"];
// Session-shaped values of another host: this server must not take them for its own.
const ENV_DROP = new Set(["COUNTERPARTS_SESSION", "COUNTERPARTS_SCOPE"]);

export type Env = Record<string, string | undefined>;

/** The launch would open a memory the test guard protects. */
export class LaunchRefused extends Error {}
/** Nothing may be started, and the message says what the person can do about it. */
export class LaunchBlocked extends Error {}

// Every refusal, kept so a test run can fail on one even where the caller logs and goes on.
export const REFUSALS: string[] = [];

function refuse(why: string): LaunchRefused {
  REFUSALS.push(why);
  return new LaunchRefused(why);
}

export type Launch = { label: string; argv: string[]; env: Record<string, string>; cwd?: string };

/** The account's home from the password database: an overridden `$HOME` does not move it. */
export function realHome(): string {
  try {
    return fs.realpathSync(os.userInfo().homedir);
  } catch {
    return path.resolve(os.homedir());
  }
}

function expand(text: string, env: Env = process.env): string {
  if (text === "~" || text.startsWith("~/")) {
    return path.join(env.HOME || os.homedir(), text.slice(1));
  }
  return text;
}

/** A path with symlinks resolved as far as it exists, then case folded. */
function folded(p: string): string[] {
  let current = path.resolve(expand(p));
  const rest: string[] = [];
  for (;;) {
    try {
      current = fs.realpathSync(current);
      break;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) break;
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
  return path.join(current, ...rest).split(path.sep).filter(Boolean).map((part) => part.toLowerCase());
}

/** True when `p` is, or is inside, a real memory folder of this account. Symlinks are
 * followed and case is ignored, so a link into `~/.counterparts` or `~/.Counterparts` counts. */
export function isProtected(p: string | undefined | null): boolean {
  if (!p) return false;
  const parts = folded(p);
  return PROTECTED.some((name) => {
    const root = folded(path.join(realHome(), name));
    return root.every((part, i) => parts[i] === part);
  });
}

/** `0.4.17` (or `v0.4.17-beta`) as numbers; null when it is not a version. */
export function parseVersion(text: unknown): [number, number, number] | null {
  const found = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? "").trim());
  return found ? [Number(found[1]), Number(found[2]), Number(found[3])] : null;
}

function lower(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  }
  return false;
}

export function tooOld(version: unknown): boolean {
  const found = parseVersion(version);
  return found !== null && lower(found, parseVersion(MIN_VERSION)!);
}

export function updateMessage(version: unknown): string {
  return (
    `Counterparts ${version} is installed on this computer, and this plugin needs ${MIN_VERSION} or later. ` +
    "Update it with `npm install -g counterparts@latest` (or `bun add -g counterparts@latest`), then restart OpenClaw."
  );
}

/** Find a program on a PATH string. A file check, no process. */
export function which(name: string, pathValue: string | undefined): string | null {
  const exts = process.platform === "win32" ? (process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of (pathValue || "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        if (fs.statSync(candidate).isFile()) {
          fs.accessSync(candidate, fs.constants.X_OK);
          return candidate;
        }
      } catch {
        // not here
      }
    }
  }
  return null;
}

/** The version of the `counterparts-mcp` found on PATH, read from its package.json.
 * A file read, no process and no network. Null when it cannot be told. */
export function installedVersion(binPath: string | null): string | null {
  if (!binPath) return null;
  try {
    let dir = path.dirname(fs.realpathSync(binPath));
    for (let i = 0; i < 8; i++) {
      const manifest = path.join(dir, "package.json");
      if (fs.existsSync(manifest)) {
        const data = JSON.parse(fs.readFileSync(manifest, "utf8"));
        if (data?.name === PACKAGE_NAME && typeof data.version === "string") return data.version;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // unreadable: not told
  }
  return null;
}

/** `node --version` as [major, minor]. A local command, nothing on the network. */
export function nodeVersion(node: string): [number, number] | null {
  try {
    const out = spawnSync(node, ["--version"], { encoding: "utf8", timeout: 5000 }).stdout || "";
    const found = /^v?(\d+)\.(\d+)/.exec(out.trim());
    return found ? [Number(found[1]), Number(found[2])] : null;
  } catch {
    return null;
  }
}

export type Runtime = {
  bun: string | null;
  node: string | null; // only when it is new enough
  nodeVersion: [number, number] | null;
  npx: string | null;
  installed: string | null;
  installedVersion: string | null;
};

export type Host = { execPath: string; node?: string; bun?: string };

function thisProcess(): Host {
  return { execPath: process.execPath, node: process.versions.node, bun: (process.versions as Env).bun };
}

/** What can run the server: the programs on PATH and, when `host` is given, the runtime
 * OpenClaw itself is running on (it is there even when PATH does not have it). No network. */
export function runtime(pathValue: string | undefined = process.env.PATH, host: Host | null = thisProcess()): Runtime {
  let bun = which("bun", pathValue);
  let node = which("node", pathValue);
  let version = node ? nodeVersion(node) : null;
  let npx = which("npx", pathValue);
  if (host?.bun && !bun) bun = host.execPath;
  if (host && !host.bun && host.node) {
    const hostVersion = parseVersion(host.node);
    const ok = hostVersion !== null && !lower(hostVersion, [...MIN_NODE, 0]);
    if (ok && (version === null || lower(version, MIN_NODE))) {
      // PATH has no Node new enough, and the one running OpenClaw is: use that one.
      node = host.execPath;
      version = [hostVersion[0], hostVersion[1]];
      npx = which("npx", path.dirname(host.execPath)) || npx;
    }
  }
  const installed = which(BIN, pathValue);
  return {
    bun,
    node: version !== null && !lower(version, MIN_NODE) ? node : null,
    nodeVersion: version,
    npx,
    installed,
    installedVersion: installedVersion(installed),
  };
}

/** Why Counterparts cannot run here, in words for the person; null when it can. */
export function unavailableReason(rt: Runtime): string | null {
  if (rt.installed && tooOld(rt.installedVersion)) return updateMessage(rt.installedVersion);
  if (rt.installed && (rt.bun || rt.node)) return null;
  if (!(rt.bun || rt.node)) {
    if (rt.nodeVersion) {
      return (
        `Node ${rt.nodeVersion[0]}.${rt.nodeVersion[1]} is on your PATH, and Counterparts needs Node 22.15 or later, ` +
        "or Bun 1.3 or later. Update Node or install Bun (https://bun.sh), then restart OpenClaw."
      );
    }
    return (
      "Counterparts needs Bun 1.3+ or Node 22.15+ on your PATH, and neither was found. " +
      "Install one (https://bun.sh or https://nodejs.org), then restart OpenClaw."
    );
  }
  if (!rt.bun && !rt.npx) {
    return (
      "Counterparts is not installed and there is no npx or bun to download it with. " +
      "Install it with `npm install -g counterparts`, then restart OpenClaw."
    );
  }
  return null;
}

/** Which server a session would start, in a line. */
export function describe(rt: Runtime): string {
  if (rt.installed) return `counterparts-mcp ${rt.installedVersion || "(version not read)"} on your PATH (${rt.installed})`;
  return `none installed; ${rt.npx && rt.node ? "npx" : "bun x"} downloads ${PACKAGE} at the first start`;
}

export function childEnv(base: Env = process.env, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined || ENV_DROP.has(key)) continue;
    if (ENV_KEEP.has(key) || ENV_KEEP_PREFIXES.some((prefix) => key.startsWith(prefix))) env[key] = value;
  }
  return { ...env, ...extra };
}

export function resolveFolder(dataDir: string | undefined | null, env: Env = process.env): string | null {
  const text = (dataDir || "").trim();
  return text ? path.resolve(expand(text, env)) : null;
}

/** Make `folder` a Counterparts folder: its config file and where its store goes. */
export function prepareFolder(folder: string): { config: string; store: string } {
  fs.mkdirSync(folder, { recursive: true });
  const config = path.join(folder, CONFIG_NAME);
  const store = path.join(folder, STORE_NAME);
  if (!fs.existsSync(config)) fs.writeFileSync(config, JSON.stringify({ dataDir: store }, null, 2) + "\n", "utf8");
  return { config, store };
}

export type LaunchRequest = {
  dataDir?: string | null;
  command?: string[] | null;
  scope?: string | null;
  baseEnv?: Env;
  host?: Host | null;
};

/** Every way to start the server, best first. The caller tries them in order. */
export function launches(request: LaunchRequest = {}): Launch[] {
  const base: Env = { ...(request.baseEnv ?? process.env) };
  const folder = resolveFolder(request.dataDir, base);
  if (base[TEST_GUARD_ENV]) {
    if (folder === null) throw refuse("test guard: no dataDir was given, so this would open the real ~/.counterparts");
    for (const place of [folder, path.join(folder, STORE_NAME), path.join(folder, CONFIG_NAME)]) {
      // each is resolved: a link into a real memory counts
      if (isProtected(place)) throw refuse(`test guard: ${place} is inside a real memory folder`);
    }
    const home = base.HOME || "/";
    if (isProtected(home) || folded(home).join("/") === folded(realHome()).join("/")) {
      throw refuse("test guard: HOME is the real home; point it at a temporary folder");
    }
  }

  const tail: string[] = [];
  const extra: Record<string, string> = {};
  if (folder !== null) {
    const { config, store } = prepareFolder(folder);
    tail.push("--config", config, "--dir", store);
    // A named folder is the whole answer: never fall back to the default one.
    extra.COUNTERPARTS_REQUIRE_EXPLICIT_DIR = "1";
  }
  let cwd: string | undefined;
  try {
    if (request.scope && fs.statSync(request.scope).isDirectory()) cwd = request.scope;
  } catch {
    cwd = undefined;
  }
  if (cwd) tail.push("--scope", cwd);
  const env = childEnv(base, extra);
  if (folder !== null) {
    delete env.COUNTERPARTS_CONFIG;
    delete env.COUNTERPARTS_DATA_DIR;
  }

  if (request.command?.length) return [{ label: "configured command", argv: [...request.command, ...tail], env, cwd }];

  const host = request.host === undefined ? thisProcess() : request.host;
  const rt = runtime(env.PATH, host);
  if (rt.installed) {
    // The person's own install, the one Claude Code uses on this memory: it is the only
    // candidate, whether it is the pinned release or a newer one. Too old, and nothing starts.
    if (tooOld(rt.installedVersion)) throw new LaunchBlocked(updateMessage(rt.installedVersion));
  }
  if (!(rt.bun || rt.node)) return [];
  // The runtime OpenClaw runs on goes first on the child's PATH: `npx` and the server's own
  // start script look for `node` there, and an older Node earlier on PATH would be picked.
  const runner = rt.node || rt.bun;
  const withRunner = { ...env, PATH: [path.dirname(runner!), env.PATH].filter(Boolean).join(path.delimiter) };
  if (rt.installed) return [{ label: "counterparts-mcp on PATH", argv: [rt.installed, ...tail], env: withRunner, cwd }];
  const found: Launch[] = [];
  if (rt.npx && rt.node) {
    // under an older Node, npm can refuse the package outright
    const npx = [rt.npx, "-y", "-p", PACKAGE, BIN, ...tail];
    found.push({ label: "npx", argv: npx, env: withRunner, cwd });
    // With no network npx still asks the registry; offline mode runs the copy npm cached.
    found.push({ label: "npx, offline", argv: npx, env: { ...withRunner, npm_config_offline: "true" }, cwd });
  }
  if (rt.bun) {
    // bun runs an exact version from its cache without a network.
    found.push({ label: "bun x", argv: [rt.bun, "x", "--package", PACKAGE, BIN, ...tail], env: withRunner, cwd });
  }
  return found;
}
