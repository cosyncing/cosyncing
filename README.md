<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)"
            srcset="apps/client/assets/brand/source/cosyncing-lockup-stacked-reverse.svg">
    <img src="apps/client/assets/brand/source/cosyncing-lockup-stacked.svg"
         alt="cosyncing" width="280">
  </picture>
</p>





<p align="center"><b>From CLI to GUI, live and in sync</b></p>

<p align="center">
  <a href="https://cosyncing.com/#sync">
    <picture>
      <source media="(prefers-color-scheme: dark)"
              srcset="https://cosyncing.com/assets/sync/sync-demo-dark.gif">
      <img src="https://cosyncing.com/assets/sync/sync-demo-light.gif"
           alt="cosyncing app and agent CLI staying in sync through takeover and a permission request" width="830">
    </picture>
  </a>
</p>



<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)"
            srcset="apps/client/assets/brand/marketing/social-banner-1280x640.png">
    <img src="apps/client/assets/brand/marketing/social-banner-white-1280x640.png"
         alt="Code anywhere. Sync everywhere. Your agents keep working. You keep moving."
         width="830">
  </picture>
</p>

<p align="center">
  <a href="https://cosyncing.com/">Website</a> ·
  <a href="#install">Install</a> ·
  <a href="#client">Client</a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="docs/CONTRIBUTING.md">Contributing</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.ja.md">日本語</a> ·
  <a href="README.ko.md">한국어</a> ·
  <a href="README.es.md">Español</a>
</p>

---

Synchronize and control your agents — from CLI to GUI, from desktop to phone. Pick up right where you left
off, anywhere. cosyncing keeps your coding agents in sync across your own network.

The broker runs on the machine where your agents work. It watches their sessions and serves
a client that shows each one — grouped by project, with its transcript, diffs, commands, and any
prompt waiting on you. Read a session, answer a prompt, or take over. No account to create, no
hosted service between the client and the broker.

## Supported agents

<p>
  <a href="https://www.claude.com/product/claude-code" title="Claude Code"><img src="docs/assets/agents/pills/claude.png" alt="Claude Code" height="34"></a>
  <a href="https://openai.com/codex/" title="Codex"><img src="docs/assets/agents/pills/codex.png" alt="Codex" height="34"></a>
  <a href="https://opencode.ai/" title="OpenCode"><img src="docs/assets/agents/pills/opencode.png" alt="OpenCode" height="34"></a>
  <a href="https://pi.dev/" title="Pi"><img src="docs/assets/agents/pills/pi.png" alt="Pi" height="34"></a>
  <a href="https://www.kimi.com/code" title="Kimi CLI"><img src="docs/assets/agents/pills/kimi.png" alt="Kimi CLI" height="34"></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness" title="DeepSeek Harness"><img src="docs/assets/agents/pills/dsh.png" alt="DeepSeek Harness" height="34"></a>
  <a href="https://antigravity.google/" title="Antigravity"><img src="docs/assets/agents/pills/antigravity.png" alt="Antigravity" height="34"></a>
  <a href="https://github.com/can1357/oh-my-pi" title="omp (oh-my-pi)"><img src="docs/assets/agents/pills/omp.svg" alt="omp (oh-my-pi)" height="34"></a>
  <a href="https://reasonix.io/" title="Reasonix"><img src="docs/assets/agents/pills/reasonix.svg" alt="Reasonix" height="34"></a>
  <a href="https://grok.com/" title="Grok Build"><img src="docs/assets/agents/pills/grok.svg" alt="Grok Build" height="34"></a>
  <a href="https://cline.bot/" title="Cline"><img src="docs/assets/agents/pills/cline.svg" alt="Cline" height="34"></a>
  <a href="https://kilocode.ai/" title="Kilo Code"><img src="docs/assets/agents/pills/kilocode.svg" alt="Kilo Code" height="34"></a>
</p>

One protocol covers all twelve. Per-agent control differs: a Claude Code session in your own terminal
syncs with the app in both directions, including approvals, once setup installs its mod; without the mod it opens read-only until
you take over. See [supported-agent setup](docs/supported_agents/README.md) for versions and
installation, and [adapter support](docs/protocol/adapter-support.md) for the capability matrix.

Foreground clients can join the same broker-owned Codex, Pi, omp, or Reasonix Drive session without starting a
second native Resume. A Claude Code session without the mod keeps its Observe/Take-over flow on
another client, while OpenCode keeps its shared-live behavior. Background Observe connections stay read-only.

**Experimental:** Eight provisional adapters are available to source contributors.
[Kimi Code](docs/supported_agents/kimi.md) observes every session on a
`kimi web` server read-only, drives the ones cosyncing created — prompts, approvals, model selection,
approval modes and plan mode — and takes over the ones it did not, explicitly.
[DeepSeek Harness](docs/supported_agents/dsh.md) connects to a `dsh web` host and gives active
foreground clients a shared transcript and control surface, with model and reasoning-effort
selection, permission presets, the host's own slash commands, and image attachments. On a 0.2 host
it also takes other files, forks sessions and opens subagent sessions read-only; background
resident subscriptions and some message presentation remain follow-up work.
[Antigravity](docs/supported_agents/antigravity.md) reads the Antigravity CLI's own conversation
store — no server involved — replays every conversation read-only, and drives one through a
broker-owned `agy` child; two clients can share a Drive, and a write from a terminal hands the
session back. [omp](docs/supported_agents/omp.md) uses its own packaged bridge and native RPC
dialect for discovery, live sync, prompts, approvals, commands, models, file input, and session
creation. [Reasonix](docs/supported_agents/reasonix.md) observes its bounded local store and resumes
through a lazy broker-owned ACP child; joined clients share one writer, which can switch model, send
workspace files and answer Reasonix's questions, and finished sub-agents appear as read-only child
sessions. [Grok Build](docs/supported_agents/grok-build.md) observes its bounded local store and, on
1.0.13 or newer, adds authenticated broker-owned ACP Create/Resume, prompts, approvals, commands,
model/effort/mode controls, images and files, and Grok's questions, with native rename and fork for
the sessions cosyncing created. [Cline](docs/supported_agents/cline.md) keeps
bounded default-profile parent/subagent snapshots read-only, while app-created sessions use
an isolated broker-owned Hub for Create/Resume, prompts with images and files, Stop, approvals,
Cline's questions, create-time model/mode with same-provider model switching, and shared Drive. Exact-id terminal handoff stays separate from that writer.
[Kilo Code](docs/supported_agents/kilocode.md) observes bounded local SQLite snapshots and, on 7.4.23
or newer, adds authenticated Create/Drive, approvals and approval modes, model selection, files,
rename, fork and export through a broker-owned host on dedicated loopback port 4097, and shows Kilo's
tool calls; from 7.5.16 a session can be resumed in Kilo's terminal as a separate process. Terminal
true sync remains unsupported for Reasonix, Grok Build, Cline and Kilo Code.

None needs a rollout flag. Managed-host adapters need no terminal left open: an installed cosyncing
service starts a host when none is running, restarts one that crashes, and stops only the process it
started. A host you started yourself is never stopped, replaced, or reconfigured, and setup names
each managed runtime before you agree to it. Install DeepSeek Harness globally with
`npm install -g @deepseek-ai/dsh@0.2.0-rc.2` —
cosyncing looks for `dsh` on your PATH, so an `npx`-only install can be talked to but never started or
version-checked. See [supported-agent setup](docs/supported_agents/README.md) for each runtime.

## Prerequisites

The server runs with [Bun](https://bun.sh) 1.4.3 or newer. The one-command installers acquire it
when needed; Node.js/npm are not required. The broker is local-only by
default. Cross-device use requires a proxy, tunnel, VPN,
mesh network, or another [operator-owned connectivity method](docs/connectivity/README.md).
For a simple private route, see [Tailscale Serve](docs/connectivity/tailscale-serve.md); for a
self-managed overlay, see [WireGuard or EasyTier](docs/connectivity/wireguard-easytier.md). After
`cosyncing setup`, you can also copy
`https://github.com/cosyncing/cosyncing/tree/main/docs/connectivity` to a coding agent and ask it to
configure your chosen method while keeping the broker bound to loopback.
[Tokdash](https://github.com/JingbiaoMei/tokdash) is optional but strongly recommended for quota
tracking and warnings.

See [installation prerequisites](docs/installation/prerequisites.md) for Linux and macOS commands,
WSL notes, and Tokdash setup. For the signed one-liner installers, see
[installing with cosyncing's own installer](docs/installation/script-install.md).

## Install

The package contains one JavaScript application bundle and the web client. Supported broker hosts
are Linux x64, Linux arm64, Apple Silicon macOS, and Windows x64. Windows ARM64 is not qualified
yet, and the broker refuses it — including an x64 process running under ARM64 emulation.

Before setup, install only the agents you use; see [agent setup and PATH
preflight](docs/supported_agents/README.md#preflight).

Install the current release with one command:

Linux / Apple Silicon macOS:

```bash
curl --proto '=https' --tlsv1.2 -fsSL https://cosyncing.com/install.sh | sh
```

Windows x64 (PowerShell):

```powershell
powershell -NoProfile -c "irm https://cosyncing.com/install.ps1 | iex"
```

Windows 11 x64 is supported. Windows 10 is not supported: Microsoft Defender may classify the
installer as a Trojan, and you should not disable Defender to force installation.

The installer verifies the release, installs the broker and a supported desktop client, then
runs interactive setup and pairs the client. Headless Linux and Linux arm64 receive the server
without a desktop client. Bun is acquired when needed; Node.js/npm are not required. See the
[installer guide](docs/installation/script-install.md) for broker-only commands, unattended
installation and signed-channel updates.

npm distribution ended at **0.6.6**; use the installers above for new installations or [migration](docs/installation/script-install.md#npm-installations).

### After setup

`cosy pair --broker-url https://cosy.example.com` includes that client-reachable origin in a
five-minute, one-use QR code. The URL is not persisted or probed. Omit the flag for an
authentication-only offer when the client already knows its broker URL. See the
[connectivity chooser](docs/connectivity/README.md). Scan the QR from a client to grant access;
`cosy devices list` lists paired devices, and `cosy devices revoke <id>` revokes one.

After setup, `cosy doctor` diagnoses the machine without changing it, and `cosy status` summarizes
install, service, agents, and sessions.

## Client

The packaged Flutter web app is served by your own broker at `/cosy/`; it does not fetch application
code from a third-party host at runtime. Setup prints the URL; open it in any browser that can reach
the broker. Android and desktop clients are available from
[GitHub Releases](https://github.com/cosyncing/cosyncing/releases?q=%22cosyncing%20client%22).
The iOS client will follow later through TestFlight.

The Electron desktop app supports Windows 11 x64 (Setup or portable ZIP),
Apple Silicon Macs (DMG or ZIP) and Linux x64 (tar.gz). Linux needs a graphical
desktop, GTK 3, NSS and ALSA. See [desktop requirements](docs/installation/prerequisites.md#desktop-app)
for saving sign-ins and running with the Chromium sandbox.

<p align="center">
  <a href="https://cosyncing.com/demo/">
    <picture>
      <source media="(prefers-color-scheme: dark)"
              srcset="https://cosyncing.com/assets/shots/demo/real/dark/workspace.png">
      <img src="https://cosyncing.com/assets/shots/demo/real/light/workspace.png"
           alt="cosyncing landscape workspace with a session roster beside a live conversation" width="620">
    </picture>
    <picture>
      <source media="(prefers-color-scheme: dark)"
              srcset="https://cosyncing.com/assets/shots/demo/real/dark/sessions.png">
      <img src="https://cosyncing.com/assets/shots/demo/real/light/sessions.png"
           alt="cosyncing portrait client with sessions grouped by project and live status" width="180">
    </picture>
  </a>
</p>


**Server** — the broker runs on:

<p>
  <img alt="macOS on Apple Silicon" src="https://img.shields.io/badge/macOS-Apple%20Silicon-0F766E?logo=apple&logoColor=white">
  <img alt="Windows x64" src="https://img.shields.io/badge/Windows-x64-0F766E?logo=windows&logoColor=white">
  <img alt="Linux x64 and arm64" src="https://img.shields.io/badge/Linux-x64%20%C2%B7%20arm64-0F766E?logo=linux&logoColor=white">
</p>

**Clients** — the source tree and CI cover six platforms:

<p>
  <img alt="Android" src="https://img.shields.io/badge/Android-3DDC84?logo=android&logoColor=white">
  <img alt="iOS" src="https://img.shields.io/badge/iOS-0D96F6?logo=apple&logoColor=white">
  <img alt="Linux" src="https://img.shields.io/badge/Linux-FCC624?logo=linux&logoColor=black">
  <img alt="macOS" src="https://img.shields.io/badge/macOS-6E6E73?logo=apple&logoColor=white">
  <img alt="Windows" src="https://img.shields.io/badge/Windows-0078D4">
  <img alt="Web" src="https://img.shields.io/badge/Web-E34F26?logo=html5&logoColor=white">
</p>

Windows x64 hosts the broker natively in this release. Windows ARM64 does not: it is not qualified
yet, and the broker refuses it rather than running unverified — including an x64 process under ARM64
emulation, which reports itself as x64 and is detected by asking Windows what the machine is. Intel
macOS server hosting remains unsupported. WSL also remains supported, as a Linux host; connectivity
software that forwards broker loopback must run where it can reach that broker, so see the
method-specific guides if you stay on WSL.

## Privacy and security

The broker runs on your machine, under your account. Broker state is stored there; session content
is sent only to authenticated clients over the network you choose. cosyncing operates no hosted
service in that connection path and includes no analytics or advertising telemetry. Optional
features contact only the services they name, such as local Tokdash quota data. cosyncing does not
configure or contact connectivity providers; any proxy, tunnel, VPN, or mesh is operator-owned.
Run `cosy update` to update an installer-owned broker and its recorded desktop client.

Report vulnerabilities through GitHub private vulnerability reporting, per [SECURITY.md](SECURITY.md).

## Repository layout

- `packages/typescript/` — broker, wire-contract owner, agent adapters, transport, and crypto.
- `packages/dart/` — client contract, transport, Flutter adapter, and crypto.
- `apps/desktop/` — The Electron desktop app for Windows, macOS and Linux.
- `apps/client/` — Flutter for Android, iOS and the web, plus the retained desktop runners.
- `contracts/generated/` — broker-owned, flattened client contract snapshot.
- `apps/poc-ui/` — non-production proof-of-concept UI retained for deterministic broker tests.

## Development

The repository pins Flutter 3.44.9 in `.fvmrc` and Bun 1.4.5 in `package.json`. Run commands from
the repository root.

```bash
bun install --frozen-lockfile
bun run client:pub-get
bun run typecheck
bun run client:analyze
bun run client:test
```

Regenerate broker-owned client contracts with `bun run contract:generate`. CI runs
`bun run contract:check` and fails on a stale snapshot.

Start with [docs/README.md](docs/README.md) and [build and test](docs/development/build-test.md).
Read [CONTRIBUTING.md](docs/CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](docs/CODE_OF_CONDUCT.md) before opening
a change; contributions use fork-and-pull-request and require a signed-off commit. Usage questions
go to GitHub Discussions and reproducible defects to GitHub Issues — see [SUPPORT.md](docs/SUPPORT.md).
Installs from a predecessor client start fresh; see
[local data and upgrades](docs/development/data-and-upgrades.md).

## License

First-party source is licensed under the Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
