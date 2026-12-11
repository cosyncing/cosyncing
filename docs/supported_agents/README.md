# Supported agents

Install only the coding agents you intend to use. Each desired agent must be
installed on the server and visible in a new login shell before the
`cosyncing setup` run that should enable it. You do not need to install every agent.
Setup checks the executable, version, and runtime, then installs only
cosyncing-owned integration files; it does not install the coding agent.

If an agent's executable is later removed, or the broker can no longer find
it, the sessions cosyncing reads from that agent's local store stay listed and
open read-only. Their Status says the agent is not installed, and Drive and
New Session are refused until the executable is back. Kimi Code sessions, and
OpenCode sessions held only by its shared server, are read through that
server, so they are listed only while it runs. Claude Code does not apply this
check yet: its stored sessions keep offering Take over, which then fails.

| Agent | Minimum version | Preferred installation for cosyncing | Integration |
| --- | ---: | --- | --- |
| [Codex](codex.md) | 0.144.5 | Official standalone installer | Managed app-server, Drive, and terminal sync |
| [OpenCode](opencode.md) | 1.17.19 (V1); 2.2.0 (V2) | Official install script or `opencode-ai` (V1); `@opencode/cli` (V2) | V1 managed `serve`; V2 user-run shared service |
| [Pi](pi.md) | 0.78.1 (verified through 1.6.0) | Official install script | Packaged in-session bridge |
| [Claude Code](claude-code.md) | 2.1.207 | Official npm or native installer | Observe and Take over; [true sync](claude-true-sync.md) through a Claude Code mod on 2.1.288 or newer |

These are cosyncing compatibility floors, not the latest upstream releases.
Direct agent-to-user file delivery — the agent handing you a file on purpose —
works through OpenCode's native tool and Pi's cosyncing bridge. A Claude Code
session you drive from the app or sync through the cosyncing mod, and a Codex
thread cosyncing creates or opens in Drive, get a delivery directory of their
own (`COSYNCING_SESSION_OUTBOX`) that the installed cosyncing skill tells the
agent to copy a finished file into; the file appears on that session only.
Claude Code can also render existing native `SendUserFile` transcript records,
but its local CLI/Drive mode does not expose that tool. Other terminal sessions
cosyncing did not start have no delivery route.

Short of that, cosyncing surfaces a deliverable the agent writes into the
session's own workspace as a downloadable file, for OpenCode, Claude Code, and
Kimi Code. This is bound to the exact broker and native session that performed
the write; a write outside the session directory surfaces nothing, and the
shared `.cosyncing/outbox` path is still not supported. Codex writes through
`apply_patch` rather than a write tool and is not covered.

## Experimental source integration

| Agent | Verified upstream version | Activation | Current surface |
| --- | ---: | --- | --- |
| [Kimi Code](kimi.md) | 0.38.0 and 2.7.2; supported 0.35.0 to below 2.0.0, and 2.7.0 and newer (Kimi Agent Protocol 1.x); 2.0.0-2.6.x refused | Registered by default; uses a `kimi web` host cosyncing can start | Discovery, observe, Drive and takeover, create/rename, prompts, file and image attachments, slash commands, model and mode selection (approval modes and plan mode), background command and swarm rows, plan review cards, steering (2.7+) |
| [DeepSeek Harness](dsh.md) | 0.2.0-rc.2, 0.2.2-rc.5; 0.1.0-rc.6 (legacy contract); other versions refused | Registered by default; uses a `dsh web` host cosyncing can start | Discovery, history, shared live control, create/rename, fork (0.2), prompts, models, permission presets, native commands, image input, file input (0.2), read-only subagent sessions (0.2), reconnect, and removal. On 0.2.2-rc.5 only sign-in, live title, model and preset updates, image previews, file input, fork, subagent reads, cold roster reads and a Linux managed launch are verified; see the setup guide. |
| [Antigravity](antigravity.md) | 1.5.27 (Drive over `agy acp`); 1.5.16 and 1.5.18 (Drive, modes, model list); 1.1.22 (first verified store) | Registered by default; reads the `agy` CLI's own store and drives through a broker-owned `agy` child (`agy acp` on 1.5.27 and later) | Discovery, observe, Drive with cross-client join and terminal handback, create, prompts, model and reasoning-effort selection, mode selection (Default, Accept edits, Auto, Plan); on 1.5.27 and later also file and image attachments, approvals, Stop and context usage |
| [omp](omp.md) | 17.4.2 and 19.1.0 (19.1.0 needs Bun 1.4.4 or newer) | Registered by default; setup installs its packaged in-session bridge after the CLI passes preflight | Discovery, replay, Resume/live bridge, prompts, approvals, commands, models, agent-listed thinking levels (`auto` on 19.1.0), file input, create/name, forms (19.1.0), fork (19.1.0) |
| [Reasonix](reasonix.md) | 2.61.0 (final upstream release) and 1.25.2; other versions are Observe-only | Registered by default; reads the local store and lazily starts a broker-owned `reasonix acp` child | Discovery, observe, ACP Resume, create, queued prompts, answer/reasoning stream, tool output, task panel, approvals, cross-client Drive, in-session model switch, file references, questions, sub-agent rows |
| [Grok Build](grok-build.md) | 1.0.13 floor; measured on 1.0.13, 1.0.24 and 1.0.92; files, questions, rename and fork captured on 1.0.106 | Registered by default; Observe plus authenticated Create/Resume on 1.0.13 or newer | Discovery, history replay/tail, answer/reasoning/tool/task display, model/effort controls, permissions, Stop, context usage, files and images, questions, native rename and fork |
| [Cline](cline.md) | 3.0.61 Drive floor (Hub core 0.0.82) + 3.0.60 Observe; measured through 3.0.76 (Hub core 0.2.2) | Registered by default; default-profile Observe plus an isolated broker-owned Hub on dedicated port 25464 | Parent/subagent discovery, replay/rewrite tail, managed Create/Resume, prompts, Stop, approvals, create-time model/mode, Hub-provided model picker (3.0.75+), rename, token/cost/status display, images/files, ask_question cards and same-provider model switch (Hub core 0.2.1+), catalog context windows |
| [Kilo Code](kilocode.md) | 7.4.23 floor; CLI/serve/store contract | Registered by default; Observe plus an authenticated broker-owned host on dedicated port 4097 | Discovery, replay/live Drive, create/rename/fork/export, prompts with files, approvals and approval modes, model and agent selection, tool display, token/cost/status and context display, terminal resume (7.5.16+) |

All eight are provisional. Kimi Code and DeepSeek Harness talk to a local
server rather than a CLI. Antigravity and Reasonix need no managed host:
cosyncing reads their local stores and starts a broker-owned child only when a
session is driven. Grok Build keeps Observe process-free and starts an
authenticated ACP child only for eligible floored-version Create or Resume.
Cline keeps the user's profile process-free and Observe-only; app-created
sessions use a separate managed profile and owned Hub, without reading the
user's native provider-settings file. Kilo Code uses a
broker-owned authenticated host on dedicated loopback port 4097 and never
adopts the user's customary port 4096 server. omp uses its packaged in-session
bridge. Setup does not install those servers, but an installed cosyncing service
starts, supervises, and stops only the managed hosts it owns, so they work
without keeping a terminal open. Setup lists them and names their hosts in the
consent it asks you for.
cosyncing never stops or reconfigures a host you started yourself; see
[managed hosts](kimi.md#managed-hosts) for what ownership means.

Install each host you intend to use; install DeepSeek Harness globally with npm
(`npm install -g @deepseek-ai/dsh@0.2.0-rc.2`). cosyncing locates a host binary on your
PATH, so an `npx`-only DeepSeek Harness install can be talked to but never
started, restarted, or version-checked — see
[installing the host](dsh.md#install-the-host). Clients older
than the contract revision that added tolerant agent decoding are not shown a
newer integration row, because one row they cannot decode would cost them their
whole agent list.

## Requirements

- Complete the shared [installation prerequisites](../installation/prerequisites.md):
  Bun 1.4.3 or newer for the broker host, acquired by the cosyncing installer when needed. Cross-device connectivity is an independent operator choice;
  [compare the supported topologies](../connectivity/README.md). Tokdash is optional
  but strongly recommended for quota tracking and warnings.
- Every agent you want cosyncing to manage must meet the version in the table
  above.
- Pi's actual Node interpreter must satisfy the installed Pi package's
  `engines.node` requirement. If that metadata cannot be read, cosyncing
  requires Node 22.19.0 or newer.

Node is a Pi/npm-agent runtime requirement; it is not cosyncing's runtime.
cosyncing runs with Bun.

## The two PATH environments

There are two related but separate executable searches:

1. `cosyncing setup` detects agents using the current shell's `PATH`. The first
   matching executable wins.
2. Setup writes a separate, bounded `PATH` into the persistent systemd or
   launchd service. It includes the validated executable directories and a
   minimal system path; it does not copy the complete interactive `PATH`.

npm-installed launchers such as Pi commonly begin with
`#!/usr/bin/env node`. The first `node` on the launcher's `PATH` is therefore
Pi's actual runtime, regardless of the directory containing Pi's npm package.

After installing an agent, changing Node, or changing a version-manager setup,
start a new login shell before running setup. Do not leave an obsolete Node or
version-manager directory before the intended Node installation. Do not use
`COSYNCING_PI_BIN` merely to hide an incompatible Node runtime.

## Proxy for agent sessions

A proxy exported only in your shell does not reach the service. Setup and
repair therefore record `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY`
(and the lowercase spellings on Linux and macOS) from the shell that runs them,
and the service passes them to every agent it starts. `NO_PROXY` always gains
`localhost,127.0.0.1,::1`, so traffic between cosyncing and its agents stays
direct; your own entries are kept.

- To set or change the proxy, run `cosy repair` from a shell that exports it.
- Setup or repair from a shell without proxy variables keeps the recorded
  proxy. `cosy update` keeps it too; on Windows, an update run from a shell
  with a different proxy records that one.
- To remove it, run `HTTPS_PROXY= cosy repair`. Setting any one proxy variable
  to an empty value clears the whole recorded proxy.

`cosy doctor` shows the recorded proxy under `service.proxy-environment`,
without user names or passwords. It warns when the current shell would record a
different one; `cosy start` and `cosy restart` from that shell then ask for a
repair. The service files are readable only by your user, because a proxy URL
can contain a password.

## Preflight

`type -a` works in bash and zsh and shows every candidate, in resolution order.
Check the shared runtime and only the agents you intend to use:

```bash
type -a bun cosyncing
bun --version
cosyncing --version

# Run only the relevant lines for your installed agents.
type -a codex
codex --version

type -a opencode
opencode --version

type -a node npm pi
node -p 'process.execPath + " " + process.version'
head -n 1 "$(command -v pi)"
pi --version

type -a claude
claude --version

type -a bun omp
omp --version

type -a reasonix
reasonix --version

type -a grok
grok --version

type -a cline
cline --version

type -a kilo
kilo --version
```

## Apple Silicon macOS example

For a Homebrew-managed Node and Bun:

```bash
brew install node
brew install oven-sh/bun/bun
eval "$(/opt/homebrew/bin/brew shellenv)"
exec zsh -l
```

At the new prompt, install only the npm-managed agents you want:

```bash
npm install --global --ignore-scripts @earendil-works/pi-coding-agent
npm install --global @anthropic-ai/claude-code
```

Install cosyncing with the [one-command installer](../installation/script-install.md).

The official native installers linked from the individual agent pages are also
supported and are preferred where stated. In a typical Apple Silicon Homebrew
installation, commands resolve under `/opt/homebrew/bin`; the canonical Node
executable may resolve inside `/opt/homebrew/Cellar/node/...`, which is normal.

## Reconcile cosyncing

Only after the relevant preflight commands pass, run:

```bash
cosyncing setup
cosy restart
cosy doctor
cosy status
```

Setup installs `cosy` as the shorthand used for routine commands in this guide;
the full `cosyncing` command remains valid.

Doctor should report `service.agent-executable-path` and each relevant
`<agent>.broker-create-readiness` check as passing. If Pi is installed,
`pi.node-runtime` should pass too. A managed server such as OpenCode may need a
few seconds after restart before its readiness check passes.

## Migrating from an old Node installation

Global npm packages belong to the Node installation or npm prefix under which
they were installed. Removing an old Node directory can also remove access to
Pi, Claude Code, or cosyncing installed inside it.

Use this order:

1. Activate the new Node installation.
2. Reinstall every required npm CLI under that Node installation.
3. Verify all executable paths and versions with `type -a` and the preflight
   commands above.
4. Run `cosyncing setup`, `cosy restart`, and `cosy doctor`.
5. Open a new terminal and verify again.
6. Remove or archive the old Node tree only after no required command resolves
   through it.

This ordering prevents a common macOS failure: correcting `PATH` selects the
new Node but temporarily hides Claude Code, Pi, or cosyncing because it was
installed only under the old npm prefix.

Environment overrides are available for deliberate nonstandard installations:
`COSYNCING_CODEX_BIN`, `COSYNCING_PI_BIN`, `COSYNCING_CLAUDE_BIN`,
`COSYNCING_GROK_BIN`, `COSYNCING_CLINE_BIN`, and `COSYNCING_KILO_BIN`. Each
value must resolve to the intended executable; do not use an override to bypass
a failed version or runtime check. `CLINE_DIR` and `CLINE_DATA_DIR` select
deliberate non-default Cline store paths. OpenCode, omp, and Reasonix must be
discoverable on the setup shell's `PATH` under those command names.
`KILO_DATA_DIR` selects a deliberate non-default Kilo Code data directory.
`COSYNCING_OMP_AGENT_DIR` selects a deliberate non-default omp agent directory;
`COSYNCING_OMP_SESSIONS_ROOT` independently selects its session store. Rerun
setup after changing either value so the receipt-owned bridge and service
environment are reconciled together. Repair blocks a pending path move and
directs the operator to setup.
