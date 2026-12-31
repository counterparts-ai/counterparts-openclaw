// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Resonant Ventures LLC
//
// The two OpenClaw SDK modules this plugin imports, declared loosely so the plugin builds
// without a copy of OpenClaw beside it. The shapes used are written out in host.ts, from
// OpenClaw 2026.12.25's own types; the real-path test loads the built plugin through
// OpenClaw's loader, which is the check that they still fit.
declare module "openclaw/plugin-sdk/plugin-entry" {
  export function definePluginEntry<T>(entry: T): T;
}
declare module "openclaw/plugin-sdk/routing" {
  export function isIncognitoSessionKey(sessionKey: string | undefined | null): boolean;
}
