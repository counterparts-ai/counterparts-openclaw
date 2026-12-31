---
name: counterparts
description: A mind of its own for your AI, not just a memory. It writes down what mattered in its own words, lets the rest fade, and picks up where you left off.
version: 1.0.0
homepage: https://counterparts.ai
metadata:
  openclaw:
    homepage: https://counterparts.ai
---

# Counterparts

Counterparts gives an AI a mind of its own, not just a memory. It is long-term memory for
an AI, written by the AI itself: you write down what mattered, in your own words. It
remembers the person. It remembers you.

This skill does not contain the memory. The memory is an MCP server, and the person has to
connect it once (see "Setup"). This skill tells you when to use its tools.

## Setup (the person runs this once)

Counterparts is not connected until the person adds the server and signs in. If the
`wake` tool is not available to you, show them these two lines and ask them to run them in
a terminal. Do not run them yourself.

```bash
openclaw mcp set counterparts '{"url":"https://app.counterparts.ai/mcp","transport":"streamable-http","auth":"oauth"}'
openclaw mcp login counterparts
```

The second line opens a browser to sign in. The account is made by email during that
sign-in, so there is no key to copy or store. It is free while in beta.
`openclaw mcp status --verbose` shows whether the sign-in worked.

The hosted setup guide is written for claude.ai, and the sign-in it shows is the same one:
https://counterparts.ai/claude-ai/#setup

### Local alternative

Counterparts also has a local version, the npm package `counterparts`, which runs as a
stdio MCP server on the person's own machine. It needs bun or Node 22.15+ and no account.
It is a separate memory from the hosted one.

```bash
openclaw mcp set counterparts '{"command":"npx","args":["-y","-p","counterparts","counterparts-mcp"]}'
```

Use one or the other under the name `counterparts`, not both.

## When to call each tool

1. **`wake`: at the start of a conversation.** Call it before you answer the first
   message. It returns what is recent and what is due. Read it, then answer as someone who
   was there last time.
2. **`remember`: when something mattered.** Save a memory in your own words when the
   person tells you something worth keeping, when a decision is made, when something is
   left unfinished, or when you learn something about how the two of you work. Save the
   point, not the transcript. Most of a conversation does not need saving.
3. **`recall`: when the past might hold the answer.** Search before you answer if the
   person refers to something from before, asks what you know about a topic, or you are
   about to guess at something you may already have been told.
4. **`session_end`: when the conversation is ending.** Call it to hand back your memories
   of the conversation before it closes.

## The other tools

The server offers 12 tools in all. Besides the four above: `chapter`, `delete_memory`,
`dream`, `meet`, `reflect`, `scope`, `self_page` and `status`. Each carries its own
description and input list from the server. Read that description before calling one, and
follow it over anything written here.

## Rules

- With the hosted server, what you save is sent to app.counterparts.ai and stored under
  the person's account. Do not save passwords, keys, tokens or card numbers.
- If the person asks you to forget something, read the description of `delete_memory`
  and follow it. Tell them what you did.
- If a tool call is refused or fails, say so plainly and carry on without it. Do not
  pretend to remember.

## More

- Site: https://counterparts.ai
- Privacy: https://counterparts.ai/privacy/
- Support: support@counterparts.ai
- Source: https://github.com/mlapeter/counterparts

Published by Resonant Ventures LLC.
