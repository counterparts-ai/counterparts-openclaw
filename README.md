# Counterparts for OpenClaw

Counterparts is long-term memory for an AI, written by the AI itself: it writes down what
mattered in its own words, lets the rest fade, and picks up where you left off. This plugin
puts [Counterparts](https://counterparts.ai) in [OpenClaw](https://openclaw.ai)'s memory
slot, the way you would pick Memory LanceDB, and keeps the memory on your own computer.

There is no sign-in and no key. The plugin runs the local Counterparts server on your
computer and talks to it directly. After the first run has downloaded the server, it works
without a network.

## What you need

- OpenClaw 2026.12.25 or later.
- `git`, for the install line below.
- Nothing else. OpenClaw runs on Node 24, which is new enough to run Counterparts too.

## Install

```
openclaw plugins install git:github.com/counterparts-ai/counterparts-openclaw
openclaw gateway restart
```

> **Until this plugin is on the `main` branch** (it is in pull request #1), put
> `@feat/memory-plugin` on the end of the address:
> `openclaw plugins install git:github.com/counterparts-ai/counterparts-openclaw@feat/memory-plugin`

The first line asks you to review what the plugin may do, and then puts it in the memory
slot (`plugins.slots.memory`). OpenClaw does that; the plugin never edits your settings.
What it asks for:

- **To read the conversation.** It needs your message to look up what the memory holds
  about it. It sends your message nowhere: the lookup is on your computer.
- **Ten tools** for the model: `remember`, `recall`, `delete_memory`, `session_end`,
  `self_page`, `chapter`, `counterparts_status`, `meet`, `dream`, `reflect`.

In a script, or anywhere OpenClaw cannot ask, say yes on the command line:

```
openclaw plugins install git:github.com/counterparts-ai/counterparts-openclaw --force --accept-capabilities
```

> **Not yet:** `openclaw plugins install @counterparts-ai/openclaw-counterparts` (from
> ClawHub) and finding the plugin in the Control UI's plugin list. Those work only after
> the plugin is published on ClawHub, which has not happened. Until then, use the `git:`
> line above.

Check it:

```
openclaw memory status
```

It should say `Provider: counterparts (selected memory slot)` and `Health: ready`, with the
server a session would start. If it cannot run, the Health line says why and what to do.

**Which Counterparts it runs.**

- If `counterparts-mcp` is already on your PATH (you use Counterparts with Claude Code,
  say), the plugin runs that copy. It must be 0.4.17 or later. An older one is not
  started; the plugin tells you the version it found and how to update.
- If it is not installed, the first session downloads the npm package `counterparts`,
  version 0.4.17, and runs it (`npx -y -p counterparts@0.4.17 counterparts-mcp`, or
  `bun x` where there is no npx). It is always that one version, the one this plugin was
  tested with, and never "whatever is newest". That first start can take a minute. The
  session carries on without memory until it is ready, and a memory tool called in that
  minute answers "Counterparts memory is still starting. Try again in a moment."

## Check it works (one minute)

Do this in a direct message with your agent, from your own account.

1. Tell your agent a fact: "Remember that my boat is called Quillon."
2. Start a new session: send `/new`.
3. Ask: "What is my boat called?"

It should answer from memory. If it does not, run `openclaw memory status`, then see "If
the agent remembers nothing" below.

## What happens in a session

- **With your first message** the plugin wakes your memory and puts the wake in the
  model's system context: who it is with you, what is open, what is due. A session with
  no message from you wakes nothing.
- **On each message** it looks up what the memory holds about that message and puts the
  matches in front of it. This is a local lookup with a short time limit. Some matches
  will be unrelated; they are marked as such.
- **The model saves memories itself**, in its own words, with the `remember` tool, and
  hands back at the end with `session_end`. Counterparts keeps what the model chose to
  save. It does not keep the transcript, and the plugin does not send it.
- **In a chat that stays open for days** the plugin wakes the memory again each new day,
  and after about three and a half quiet hours, so the model gets the morning's wake and
  its saves stay tied to a live session.
- **Before OpenClaw compresses a long conversation** it gives the model a silent turn to
  save what is not saved yet. The plugin tells OpenClaw to use `remember` for that. In a
  group that turn still runs, and `remember` refuses there, so nothing is saved.
- **Only your own chats.** The plugin opens your memory only on a turn OpenClaw itself
  marks as the owner's own: a direct message from you, or `openclaw agent exec`. In a
  group chat, or when someone else messages your agent, it adds nothing and its tools
  refuse. The same goes for any turn OpenClaw cannot place: a webhook, the Gateway's
  `agent` method, a session made with `openclaw agent --session-id`. The plugin never
  guesses. You can change that (see `audience` below).

**That is not the whole of your privacy: check `session.dmScope`.** With OpenClaw's
default, `dmScope: main`, every direct message to your agent, from anyone, goes into one
session. What the agent recalled for you is then in that session's history, and the next
person who writes can be answered from it. The plugin cannot prevent that; the setting
can. Give each sender their own session:

```
openclaw config set session.dmScope "per-channel-peer"
```

**From the command line.**

- `openclaw agent exec "..."` is your own turn, and gets the wake and the recall. It uses
  OpenClaw's `coding` tool profile, which leaves plugin tools out, so the model cannot
  save there unless you add them:
  `openclaw config set tools.alsoAllow '["counterparts"]'`.
- `openclaw agent --session-id <id>` (with or without `--local`) gets **no memory**:
  OpenClaw gives such a session no chat type, so it cannot say whose it is. To work from
  the command line in a session with memory, make the session first
  (`openclaw gateway call sessions.create --params '{"agentId":"main"}'`) and pass the
  `key` it returns to `openclaw agent --session-key`.
- Each `agent exec` is a new OpenClaw process, so each is a new Counterparts session. The
  memory itself is the same.

The model sees the server's own tool descriptions once the server has started; the plugin
keeps a copy in OpenClaw's state folder (`counterparts/tools.json`) for the next start.
Before that it gets short descriptions. OpenClaw shows a model only some tools in full
and lets it look the rest up by name. The plugin asks for `remember` and `recall` to be
shown in full. OpenClaw has a size limit for that, so `recall` keeps the plugin's short
description (with the server's arguments) and both fit.

## If the agent remembers nothing

`openclaw memory status` says whether the server can run. It cannot say whether OpenClaw
takes your chat for yours, and if it does not, the memory is quietly off: no wake, no
recall, and the tools answer that this is the owner's private memory.

1. Look in the Gateway log (`openclaw logs --follow`) for `memory_audience_denied`. Each
   line names the session and the reason.
2. `has no durable chat type`: the session was made by `openclaw agent --session-id` or
   the Gateway's `agent` method. Send a message in a normal chat, or make the session
   with `sessions.create` (see "From the command line"). For older dashboard chats,
   OpenClaw's own fix is `openclaw doctor --fix`.
3. No such line, and you are in a direct message: OpenClaw takes you for another sender,
   not the owner, and logs nothing about it. The owner is who `commands.ownerAllowFrom`
   names. See what it holds with `openclaw config get commands.ownerAllowFrom`, and add
   the id you write from, in the channel's own form (for example `telegram:123456789`).
4. A group, channel or thread is never the owner's own chat. That is the default working
   as meant.

## What is stored, and where

- **Your memory** is on your own computer, in `~/.counterparts`. Nothing in it is sent to
  Counterparts or to anyone else by this plugin or by the local server. (The model you use
  with OpenClaw sees what is recalled, as it sees the rest of the conversation.)
- **It is one memory with Claude Code's and Hermes's.** If you use Counterparts with
  Claude Code or Hermes on this computer, they and OpenClaw read and write the same
  memory: what one saves the other recalls, and a delete in one is a delete in all. To
  keep OpenClaw apart, give it its own folder (below).
- **The plugin's settings** are in your OpenClaw config, under
  `plugins.entries.counterparts.config`. The plugin itself holds no memories.
- **Network use.** If Counterparts is not installed, `npx` or `bun x` gets the
  `counterparts` package from the npm registry at the first start (`npx` asks the registry
  again at later starts; with no network, the downloaded copy runs). The local server also
  checks npm for a newer version from time to time. Neither sends anything about you or
  your memory.
- **Your keys stay with OpenClaw.** The server is started with a short list of ordinary
  environment variables (PATH, HOME, language and proxy settings). Model keys and other
  secrets in OpenClaw's environment are not passed to it.

## Keep the memory in another folder

```
openclaw config set plugins.entries.counterparts.config.dataDir "/path/to/a/folder"
```

That folder then holds everything: the memory, its settings and its backups. It is a
separate memory from `~/.counterparts`, which is left untouched. To go back, remove the
setting:

```
openclaw config unset plugins.entries.counterparts.config.dataDir
```

Other settings in the same place, all optional:

| Key | What it does |
|---|---|
| `recallOnMessage` | `false` turns off the lookup on each message. The model can still call `recall`. |
| `tools` | `"core"` offers only `remember`, `recall`, `delete_memory`, `session_end` and `self_page`. |
| `audience` | The default, `"owner"`, is your own chats only. `"any"` opens the memory in every conversation your agent is in, groups included: **anyone in those chats can read your memory, add to it and delete from it, by asking the agent.** Set it only where everyone who can reach the agent is someone you would hand the memory to. |
| `command` | The command that starts the server, as a list, if you want to run a copy of your own. |

## Remove it

```
openclaw plugins uninstall counterparts
```

This removes the plugin and its settings, and gives the memory slot back to OpenClaw's own
`memory-core`. Your memory stays where it is. To delete the memory too, delete its folder
(`~/.counterparts`, or the folder you named). If Claude Code or Hermes uses the same
memory, that deletes it there as well.

## Also in this repository: the hosted skill

`hosted-skill/counterparts/SKILL.md` is a different thing: an OpenClaw skill for the
hosted Counterparts at `app.counterparts.ai`, where the memory lives under an account
instead of on your computer. It is a separate memory from the one this plugin uses. Use
the plugin or the skill, not both.

## Tests

```
scripts/test.sh          # builds, then the unit tests, with a fake server
scripts/test.sh --real   # also: real OpenClaw and a real Counterparts server, on a temporary folder
```

`--real` needs Node 24.16 or later (`OPENCLAW_NODE=/path/to/node` if that is not your
`node`). It downloads OpenClaw into `.real-path/` the first time, about 650 MB; to use a
copy you already have, set `OPENCLAW_PACKAGE=/path/to/node_modules/openclaw`. With
`REAL_PATH_PINNED=1` it ignores an installed Counterparts and takes the pinned download.

Every test makes its own temporary home and memory folder and removes them. A guard in the
launcher refuses to start a server on `~/.counterparts` while the tests run. The real-path
test gives OpenClaw a temporary home, state folder, config file and workspace on every
run, and uses a fake model: no key, no account, no model call.

`dist/` is the built plugin and is checked in, so that OpenClaw can install straight from
this repository. `scripts/test.sh` rebuilds it; commit the result with any change to `src/`.

## Licence and support

- The Counterparts software is source-available under the Business Source License 1.1
  (not an OSI licence): https://github.com/mlapeter/counterparts/blob/master/LICENSE
- The files in this repository are under the MIT licence. See `LICENSE-NOTE.md`.
- Site: https://counterparts.ai
- Support: support@counterparts.ai

Publisher: Resonant Ventures LLC.
