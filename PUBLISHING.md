# Publishing to ClawHub

Nothing here has been published. This page is the steps, in order, and what you sign in to.
There are two separate listings: the memory plugin (this repository's root) and the hosted
skill (`hosted-skill/counterparts/`).

## What you sign in to

- **ClawHub**, with a GitHub account. `clawhub login` prints a one-time code and an
  address; you open the address in a browser, sign in with GitHub, type the code and
  choose Authorize. The CLI opens no browser itself. ClawHub's docs say the account must
  be "old enough to pass the upload gate" and do not give the age.
- **A publisher on ClawHub.** The package is named `@counterparts-ai/openclaw-counterparts`,
  and ClawHub only lets the publisher `counterparts-ai` publish under that scope. If the
  handle you get is different, change the scope in `package.json` to match it before
  publishing (and the install line in `README.md`).
- Nothing else. No npm publish is needed: OpenClaw installs from ClawHub or from git.

## The plugin

Run these from the repository root, on Node 22.13+ or 24+.

```bash
# 1. Everything passes, on the commit you are about to publish. --real runs OpenClaw itself.
scripts/test.sh --real
git status            # clean: dist/ is checked in and must match src/

# 2. The ClawHub CLI.
npm i -g clawhub
clawhub login
clawhub whoami

# 3. Check the package. Offline; uploads nothing.
clawhub package validate .

# 4. See what would be uploaded. Uploads nothing.
clawhub package publish . --owner counterparts-ai --dry-run

# 5. Publish, and wait for ClawHub's checks.
clawhub package publish . --owner counterparts-ai --wait
```

`clawhub package validate .` was run on this repository on 2026-12-31 (clawhub from npm,
no sign-in): **PASS, 0 breakages, 1 warning**. The warning is a missing icon. It writes its
reports to `reports/`, which git ignores.

The packed upload was checked the same day: `npm pack` gives 11 files, 26 kB (`dist/`, the
manifest, the README and the licence files), and
`openclaw plugins install npm-pack:<that .tgz> --force --accept-capabilities` into a
temporary OpenClaw state loaded it from `dist/index.js` with its 4 hooks and 10 tools and
selected the memory slot.

After step 5 the release is pending. It stays out of search and install until ClawHub's
automated security checks pass on that exact upload, and the scan result is shown on the
public listing. Then people install with:

```
openclaw plugins install @counterparts-ai/openclaw-counterparts
```

Check the exact name on the listing page, then take the "Not yet" note out of `README.md`.

### Before you publish

- **Icon.** Add `assets/icon.png` (a square PNG, 512×512 suggested, at most 512 KiB) and
  add `"assets/icon.png"` to `files` in `package.json`. Without it the listing has no
  artwork; publishing still works.
- **Versions.** `package.json` `version`, and `VERSION` in `src/plugin.ts`. ClawHub also
  reads `openclaw.compat.pluginApi` and `openclaw.build.openclawVersion` (both set to
  2026.12.25, the OpenClaw the real-path test ran against). Raise them only after
  `scripts/test.sh --real` passes on the newer OpenClaw (`OPENCLAW_VERSION=... scripts/test.sh --real`).
- **The Counterparts pin.** `PINNED_VERSION` and `MIN_VERSION` in `src/launch.ts`. Bump
  the pin per Counterparts release, after the real-path test passes on it.
- **Source.** ClawHub records the GitHub repository and the exact commit. Publish from a
  clean checkout of a pushed commit so it can find them.
- **Size.** The upload is `dist/`, the manifest, the README and the licence files: well
  under ClawHub's 10 MiB per file and 50 MiB in all.

### What the security scan will see

Say these plainly on the listing if asked. All are in the README.

- **It starts a program.** The plugin runs `counterparts-mcp` as a child process
  (`node:child_process`), and when Counterparts is not installed it runs
  `npx -y -p counterparts@0.4.18 counterparts-mcp` (or `bun x`), which downloads that one
  pinned npm package. A scanner may flag the child process or the download.
- **It reads the conversation.** The manifest declares `contracts.conversationAccess:
  ["read"]`, because the lookup on each message needs the message. The person approves it
  at install.
- **It adds to the prompt** (`before_prompt_build`): the wake and what was recalled.
- **It does not edit the person's config.** OpenClaw's own installer selects the memory
  slot. The plugin never writes `openclaw.json`.
- **No credentials.** It needs no environment variables and no keys, and it does not pass
  OpenClaw's keys to the server (an allowlist of ordinary variables only).
- **A `command` setting** lets the person name their own server command. It is their own
  config, off by default.

## The hosted skill

What gets published is the folder `hosted-skill/counterparts/`. It holds one file,
`SKILL.md`. Everything inside that folder is uploaded.

```bash
clawhub login

# Check first: uploads nothing.
clawhub skill publish ./hosted-skill/counterparts \
  --slug counterparts \
  --name "Counterparts" \
  --owner <your-clawhub-handle> \
  --version 1.0.0 \
  --dry-run

# Publish.
clawhub skill publish ./hosted-skill/counterparts \
  --slug counterparts \
  --name "Counterparts" \
  --owner <your-clawhub-handle> \
  --version 1.0.0
```

To publish a change later, raise `version:` in `SKILL.md` and the `--version` value
together, then run the publish command again.

- Once it is live, people install it with `openclaw skills install @<owner>/counterparts`.
  Check the exact name on the listing page.
- Installing the skill does not connect the memory. The person still runs the two
  `openclaw mcp` lines in `SKILL.md`.
- **Licence.** ClawHub publishes every skill under MIT-0 and allows no per-skill override.
  That covers the text of `SKILL.md` only.
- **Before publishing it:** run both `openclaw mcp` lines from `SKILL.md` once yourself.
  The sign-in has not been run from OpenClaw against the hosted server.

## Not confirmed

- The minimum GitHub account age for uploads.
- Whether the publisher handle `counterparts-ai` and the skill slug `counterparts` are free.
- How ClawHub's scanner scores a plugin that starts a child process. The offline
  validation above does not run that scan.
- For the skill: whether `"auth":"oauth"` alone is enough, or OpenClaw also wants
  `"oauth":{"scope":"memory"}` in the `openclaw mcp set` line.
