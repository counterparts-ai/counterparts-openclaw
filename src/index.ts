// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Resonant Ventures LLC
//
// The entry OpenClaw loads. It is the only file that imports OpenClaw; what the plugin
// registers is in plugin.ts.

import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { isIncognitoSessionKey } from "openclaw/plugin-sdk/routing";

import type { PluginApi } from "./host.js";
import { ID, register } from "./plugin.js";

export default definePluginEntry({
  id: ID,
  name: "Counterparts",
  description: "Counterparts memory: a memory your agent keeps in its own words, on your own computer.",
  register(api: PluginApi) {
    register(api, { isIncognito: (sessionKey) => isIncognitoSessionKey(sessionKey) });
  },
});
