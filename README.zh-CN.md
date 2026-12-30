<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)"
            srcset="apps/client/assets/brand/source/cosyncing-lockup-stacked-reverse.svg">
    <img src="apps/client/assets/brand/source/cosyncing-lockup-stacked.svg"
         alt="cosyncing" width="280">
  </picture>
</p>

<p align="center"><b>从 CLI 到 GUI，保持实时同步</b></p>

<p align="center">
  <a href="https://cosyncing.com/zh/#sync">
    <picture>
      <source media="(prefers-color-scheme: dark)"
              srcset="https://cosyncing.com/assets/sync/sync-demo-dark.gif">
      <img src="https://cosyncing.com/assets/sync/sync-demo-light.gif"
           alt="cosyncing 应用与智能体 CLI 在接管和权限请求期间保持实时同步" width="830">
    </picture>
  </a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)"
            srcset="apps/client/assets/brand/marketing/social-banner-zh-1280x640.png">
    <img src="apps/client/assets/brand/marketing/social-banner-light-zh-1280x640.png"
         alt="代码随处。同步无界。智能体照常运转，你持续前行。"
         width="830">
  </picture>
</p>

<p align="center">
  <a href="https://cosyncing.com/zh/">官网</a> ·
  <a href="#安装">安装</a> ·
  <a href="#客户端">客户端</a> ·
  <a href="docs/README.md">文档</a> ·
  <a href="docs/CONTRIBUTING.md">参与贡献</a> ·
  <a href="README.md">English</a> ·
  <a href="README.ja.md">日本語</a> ·
  <a href="README.ko.md">한국어</a> ·
  <a href="README.es.md">Español</a>
</p>

---


同步并掌控你的智能体——从 CLI 到 GUI、从桌面到手机。无论身在何处，都能从上次停下的地方继续。
cosyncing 让编码智能体通过你自己的网络保持同步。

Broker 运行在智能体工作的那台机器上，负责观察它们的会话，并提供一个客户端：会话按项目归组，
各自带着完整的对话记录、diff、命令，以及智能体正在等待你回应的提问。你可以阅读会话、回答提问，
或者直接接管。不需要注册账号，客户端与 Broker 之间也不经过我们运营的任何服务。

## 支持的智能体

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

十二者共用同一套协议；各家智能体开放的能力并不一致，应用会如实显示某个会话实际支持什么。
启用 setup 安装的 Claude mod 后，你在自己终端里运行的 Claude Code 会话会与应用双向同步，包括审批；
没有该 mod 时，会话在接管之前保持只读。版本与安装方法见
[支持的智能体](docs/supported_agents/README.md)，逐项能力见
[适配器支持](docs/protocol/adapter-support.md)（均为英文）。

前台客户端可以加入同一个由 Broker 托管的 Codex、Pi、omp 或 Reasonix Drive 会话，而不会再次启动原生 Resume。
没有该 mod 的 Claude Code 在另一客户端继续使用“观察/接管”流程，OpenCode 继续使用共享实时会话；后台观察连接始终只读。

**实验性支持：** 源码贡献者可以试用八个暂定适配器。
[Kimi Code](docs/supported_agents/kimi.md) 对 `kimi web` 服务器上的每个会话提供只读观察，对 cosyncing
自己创建的会话提供 Drive（提示词、审批、模型选择、审批模式和计划模式），对其余会话提供显式接管。
[DeepSeek Harness](docs/supported_agents/dsh.md) 连接 `dsh web` 宿主，多个前台客户端可以共享对话记录
和控制，并支持模型与推理强度选择、权限预设、宿主自带的斜杠命令以及图片附件。在 0.2 宿主上还可以附加
其他文件、分叉会话，并以只读方式打开子智能体会话；后台常驻订阅和部分消息显示仍待完善。
[Antigravity](docs/supported_agents/antigravity.md) 读取 Antigravity CLI 自己的会话存储（不经过
任何服务器），以只读方式回放全部会话，并通过 Broker 托管的 `agy` 子进程进行 Drive；两个客户端可以
共享同一个 Drive，终端一旦写入就把会话交还。
[omp](docs/supported_agents/omp.md) 使用独立的内置桥接和 RPC 方言，支持会话发现、实时同步、提示词、
审批、命令、模型、文件输入和新建会话。[Reasonix](docs/supported_agents/reasonix.md) 以只读方式观察
受限的本地存储，并在需要 Drive 时启动由 Broker 托管的 ACP 子进程；多个客户端共享同一个写入者，可以
切换模型、发送工作区文件并回答 Reasonix 的提问，已完成的子智能体显示为只读子会话。
[Grok Build](docs/supported_agents/grok-build.md) 观察受限的本地存储，并在 1.0.13 及更高版本上提供
经过身份验证、由 Broker 托管的 ACP 新建/Resume、提示词、审批、命令、模型/推理强度/模式控制、图片和
文件以及 Grok 的提问；cosyncing 创建的会话还可以原生重命名和分叉。[Cline](docs/supported_agents/cline.md)
以只读方式观察受限的默认配置父会话和子智能体快照；应用创建的会话则通过隔离、由 Broker 托管的 Hub
支持新建/Resume、带图片和文件的提示词、停止、审批、Cline 的提问、新建时模型/模式选择及同一提供商内的
模型切换，以及共享 Drive。精确 ID 的终端交接仍与该
写入器分离。[Kilo Code](docs/supported_agents/kilocode.md) 观察受限的本地 SQLite 快照，并在 7.4.23
及更高版本上通过 Broker 托管的专用回环端口 4097 宿主，提供经过身份验证的新建/Drive、审批和审批模式、
模型选择、文件、重命名、分叉和导出，并显示 Kilo 的工具调用；从 7.5.16 起可以在 Kilo 的终端中以独立
进程恢复会话。Reasonix、Grok Build、Cline 和 Kilo Code 都不支持与终端 true sync。

这八个适配器都不需要开关标志。托管宿主适配器也不需要一直开着终端：安装后的 cosyncing 服务会在宿主未运行时启动它、在它崩溃后
重启它，并且只停止自己启动的那个进程。你自己启动的宿主不会被停止、替换或重新配置，安装流程也会在征求同意
前列出每个将托管的运行时。DeepSeek Harness 请全局安装：`npm install -g @deepseek-ai/dsh@0.2.0-rc.2` —— cosyncing
只在 PATH 上查找 `dsh`，因此仅用 `npx` 的安装可以通信，但无法被启动或校验版本。各运行时的安装说明见
[支持的智能体](docs/supported_agents/README.md)（英文）。

## 前置要求

服务器使用 [Bun](https://bun.sh) 1.4.3 或更高版本运行。一键安装脚本会按需安装 Bun；
无需预装 Node.js/npm。Broker 默认只允许本机访问。跨设备使用需要由操作者单独
配置代理、隧道、VPN、Mesh 网络或
其他[连接方式](docs/connectivity/README.md)（英文）。
私有连接可先看 [Tailscale Serve](docs/connectivity/tailscale-serve.md)；自建 Mesh 可看
[WireGuard 或 EasyTier](docs/connectivity/wireguard-easytier.md)。运行 `cosyncing setup` 后，也可以把
`https://github.com/cosyncing/cosyncing/tree/main/docs/connectivity` 复制给编程助手，请它按指南配置你
选择的连接方式，并保持 Broker 只监听回环地址。
强烈建议安装
[Tokdash](https://github.com/JingbiaoMei/tokdash)，用于配额跟踪与预警。

Linux、macOS 命令、WSL 注意事项与 Tokdash 配置见
[安装前置要求](docs/installation/prerequisites.md)（英文）。

## 安装

该发行包包含一个 JavaScript 应用包和网页客户端。受支持的 Broker 主机为 Linux x64、Linux arm64、
Apple Silicon macOS 与 Windows x64。ARM64 Windows 尚未通过认证，Broker 会拒绝在其上运行——包括
在 ARM64 上以模拟方式运行的 x64 进程。

setup 前只安装你要使用的智能体；详见[智能体安装与 PATH
预检](docs/supported_agents/README.md#preflight)（英文）。

一条命令安装当前发行版：

Linux / Apple Silicon macOS：

```bash
curl --proto '=https' --tlsv1.2 -fsSL https://cosyncing.com/install.sh | sh
```

Windows x64 (PowerShell):

```powershell
powershell -NoProfile -c "irm https://cosyncing.com/install.ps1 | iex"
```

支持 Windows 11 x64。不支持 Windows 10：Microsoft Defender 可能会将安装脚本判定为木马，
请勿为强制安装而禁用 Defender。

脚本会验证发行版，安装 Broker 和受支持的桌面客户端，然后交互式运行 setup 并完成客户端配对。
无图形界面的 Linux 和 Linux arm64 只安装服务端。脚本会按需安装 Bun，无需预装 Node.js/npm。
仅安装服务端、无人值守安装和签名通道更新请见[安装指南](docs/installation/script-install.md)（英文）。

npm 发行停留在 **0.6.6**；新安装或[迁移现有安装](docs/installation/script-install.md#npm-installations)请使用上方的一键安装脚本。

### setup 完成后

`cosy pair --broker-url https://cosy.example.com` 会把客户端可访问的源地址放进一张五分钟内有效、
一次性的配对二维码；该地址不会被持久化或探测。如果客户端已经知道 Broker 地址，可以省略此参数，
只生成认证信息。连接方式见[连接指南](docs/connectivity/README.md)（英文）。用客户端扫码即可授权该设备；
`cosy devices list` 列出已配对设备，`cosy devices revoke <id>` 撤销指定设备。

setup 完成后，`cosy doctor` 只诊断、不改动机器；`cosy status` 汇总安装、服务、智能体与会话的状态。

## 客户端

发行包内的 Flutter 网页应用由你自己的 Broker 在 `/cosy/` 提供；运行时不会从第三方主机
拉取应用代码。setup 会打印访问地址；任何能连到 Broker 的浏览器都可以打开。Android 与桌面
客户端可从 [GitHub Releases](https://github.com/cosyncing/cosyncing/releases?q=%22cosyncing%20client%22) 下载。
iOS 客户端将在后续通过 TestFlight 发布。

Electron 桌面应用支持 Windows 11 x64（安装程序或便携 ZIP）、Apple Silicon Mac
（DMG 或 ZIP）和 Linux x64（tar.gz）。Linux 需要图形桌面、GTK 3、NSS 和 ALSA。
如需保存登录信息或开启 Chromium 沙盒，请参阅[桌面系统要求](docs/installation/prerequisites.md#desktop-app)。

<p align="center">
  <a href="https://cosyncing.com/zh/demo/">
    <picture>
      <source media="(prefers-color-scheme: dark)"
              srcset="https://cosyncing.com/assets/shots/demo/real/dark/workspace.png">
      <img src="https://cosyncing.com/assets/shots/demo/real/light/workspace.png"
           alt="cosyncing 横屏工作区：会话列表与实时对话并排显示" width="620">
    </picture>
    <picture>
      <source media="(prefers-color-scheme: dark)"
              srcset="https://cosyncing.com/assets/shots/demo/real/dark/sessions.png">
      <img src="https://cosyncing.com/assets/shots/demo/real/light/sessions.png"
           alt="cosyncing 竖屏客户端：会话按项目归组并显示实时状态" width="180">
    </picture>
  </a>
</p>

**Broker 宿主机**

<p>
  <img alt="Apple 芯片 macOS" src="https://img.shields.io/badge/macOS-Apple%20Silicon-0F766E?logo=apple&logoColor=white">
  <img alt="Windows x64" src="https://img.shields.io/badge/Windows-x64-0F766E?logo=windows&logoColor=white">
  <img alt="Linux x64 与 arm64" src="https://img.shields.io/badge/Linux-x64%20%C2%B7%20arm64-0F766E?logo=linux&logoColor=white">
</p>

**客户端** — 源码与 CI 覆盖六个平台：

<p>
  <img alt="Android" src="https://img.shields.io/badge/Android-3DDC84?logo=android&logoColor=white">
  <img alt="iOS" src="https://img.shields.io/badge/iOS-0D96F6?logo=apple&logoColor=white">
  <img alt="Linux" src="https://img.shields.io/badge/Linux-FCC624?logo=linux&logoColor=black">
  <img alt="macOS" src="https://img.shields.io/badge/macOS-6E6E73?logo=apple&logoColor=white">
  <img alt="Windows" src="https://img.shields.io/badge/Windows-0078D4">
  <img alt="浏览器" src="https://img.shields.io/badge/Web-E34F26?logo=html5&logoColor=white">
</p>

本版本支持在 x64 Windows 上原生运行 Broker。ARM64 Windows 则不支持：它尚未通过认证，Broker 会
拒绝运行而不是在未经验证的情况下启动——这也包括在 ARM64 上以模拟方式运行的 x64 进程；此类进程会
把自己报告为 x64，因此 Broker 会直接向 Windows 查询物理机器架构。Intel 芯片 Mac 仍不受支持。WSL
同样仍受支持，属于 Linux 宿主机；若继续使用 WSL，转发 Broker 回环地址的连接软件必须运行在能够访问
该 Broker 的环境中，具体要求见各连接方式的指南。

## 隐私与安全

Broker 由你运行，跑在你自己的机器和账号下。Broker 状态存储在那台机器上；会话内容只会通过
你选择的网络发送给已认证的客户端。cosyncing 不在连接路径中运营托管服务，也不含分析或广告
遥测。可选功能只会联系其明确说明的服务，例如本机 Tokdash 配额数据。cosyncing 不配置或联系连接
服务提供方；代理、隧道、VPN 与 Mesh 网络均由操作者管理。使用 `cosy update` 更新由安装脚本管理的 Broker 及其记录的桌面客户端。

安全漏洞请通过 GitHub 私密漏洞报告提交，流程见 [SECURITY.md](SECURITY.md)。

## 仓库结构

- `packages/typescript/` — Broker、线上契约的所有者、智能体适配器、传输与加密包。
- `packages/dart/` — 客户端契约、传输、Flutter 适配器与加密包。
- `apps/desktop/` — 适用于 Windows、macOS 和 Linux 的 Electron 桌面应用。
- `apps/client/` — 适用于 Android、iOS 和网页的 Flutter 应用，以及保留的桌面端运行器。
- `contracts/generated/` — 由 Broker 拥有、扁平化的客户端契约快照。
- `apps/poc-ui/` — 非生产的概念验证 UI，保留用于确定性的 Broker 测试。

## 开发

仓库在 `.fvmrc` 固定 Flutter 3.44.9，在 `package.json` 固定 Bun 1.4.5。命令一律在仓库根
目录执行。

```bash
bun install --frozen-lockfile
bun run client:pub-get
bun run typecheck
bun run client:analyze
bun run client:test
```

用 `bun run contract:generate` 重新生成 Broker 拥有的客户端契约。CI 运行
`bun run contract:check`，快照过期即失败。

入口文档是 [docs/README.md](docs/README.md) 与
[build and test](docs/development/build-test.md)。提交改动前请阅读
[CONTRIBUTING.md](docs/CONTRIBUTING.md) 与 [CODE_OF_CONDUCT.md](docs/CODE_OF_CONDUCT.md)；贡献采用
fork + Pull Request 流程，每个提交需要 `git commit -s` 签署。使用问题走 GitHub
Discussions，可复现的缺陷走 GitHub Issues——见 [SUPPORT.md](docs/SUPPORT.md)。从前代客户端
迁移的安装会重新开始，见 [local data and upgrades](docs/development/data-and-upgrades.md)。
（贡献者文档目前均为英文。）

## 许可证

第一方源代码以 Apache License 2.0 授权。见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。
