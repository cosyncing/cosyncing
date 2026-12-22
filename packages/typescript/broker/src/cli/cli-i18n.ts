import type { SetupCheck, SetupCheckStatus } from '@cosyncing/adapter-api';
import type { DoctorSection } from '../installation/doctor.ts';
import type {
  LifecycleCommandResult,
  LifecycleStatusReport,
  UninstallPlan,
} from '../installation/broker-lifecycle.ts';
import type { DurableServiceStatus } from '../installation/service-manager.ts';
import type { UpgradeProgressEvent } from '../updates/post-upgrade-check.ts';
import { RELEASE_DOWNLOAD_PROXY_HINT } from '../updates/release-download.ts';
import { PRODUCT_IDENTITY } from '@cosyncing/protocol';
import { readSetupState, setupStateHome } from '../installation/setup-state.ts';
import {
  DEFAULT_SETUP_LANGUAGE,
  normalizeSetupLanguage,
  type SetupLanguage,
} from '../installation/setup-i18n.ts';

/**
 * Human-only CLI copy. Structured reports, plan rows, detail codes, and result summaries remain the English
 * source-of-truth objects; renderers select a catalog only when writing terminal prose.
 */
export interface CliMessages {
  doctor: {
    title: (product: string) => string;
    sectionTitle: (section: Pick<DoctorSection, 'id' | 'title'>) => string;
    mark: Readonly<Record<SetupCheckStatus, string>>;
    checkSummary: (check: SetupCheck) => string;
    fixLabel: string;
    remediation: (check: SetupCheck) => string;
    totals: (summary: Readonly<Record<SetupCheckStatus, number>>) => string;
    internalFailureSummary: string;
  };
  /** Each line paints only its state words, so a plain render is the same text with no escapes. */
  status: {
    headline: (report: LifecycleStatusReport, paint: CliPaint) => string;
    installation: (report: LifecycleStatusReport, paint: CliPaint) => string;
    service: (report: LifecycleStatusReport, paint: CliPaint) => string;
    listener: (report: LifecycleStatusReport, paint: CliPaint) => string;
    connectivity: (report: LifecycleStatusReport, paint: CliPaint) => string;
    agents: (report: LifecycleStatusReport, paint: CliPaint) => string;
    sessions: (report: LifecycleStatusReport, paint: CliPaint) => string;
    updates: (report: LifecycleStatusReport, paint: CliPaint) => string;
    fix: (detailCodes: readonly string[], paint: CliPaint) => string;
  };
  uninstall: {
    planTitle: (count: number) => string;
    noExternalResources: string;
    beforeConfirm: string;
    advisory: (item: UninstallPlan['advisories'][number]) => string;
    purgeRoots: string;
    confirmOwned: string;
    confirmLegacy: string;
    confirmPurge: string;
    resultSummary: (result: LifecycleCommandResult, facts: UninstallRenderFacts) => string;
  };
  /**
   * What a person reads during `cosy update`. `--json` output, detail codes and the result's own English
   * `summary` never pass through here.
   */
  update: {
    /** The question an interactive run asks before it starts. */
    confirm: string;
    /** The line printed as each step starts. */
    progress: (event: UpgradeProgressEvent) => string;
    /**
     * A result or broker-check summary the transaction wrote in English: translated whole, or returned as
     * it came when any sentence in it is unknown here.
     */
    summary: (english: string) => string;
    setupRecommended: string;
    /** One setup notice item: the installed doctor's own sentence, then the command that fixes it. */
    setupItem: (summary: string, command: string | undefined, paint: CliPaint) => string;
    /** The question asked when the recorded desktop client is running. */
    runningClient: (path: string, previous?: 'retry' | 'force-quit') => string;
    retryLabel: string;
    retryHint: string;
    forceQuitLabel: string;
    forceQuitHint: string;
    cancelLabel: string;
    /** After `cosy update`, where no installer copy is recorded but a downloaded copy is enrolled. */
    standaloneCopy: (root: string) => string;
  };
}

/** How a phrase in a human render reads: ok, warning, error, or info. The doctor marks use the same four. */
export type CliTone = SetupCheckStatus;
export type CliPaint = (tone: CliTone | undefined, text: string) => string;

/** SGR foreground per tone: ok green, warning yellow, error red, info blue. */
const TONE_SGR: Readonly<Record<CliTone, string>> = Object.freeze({
  pass: '32',
  warn: '33',
  fail: '31',
  skip: '34',
});

/**
 * The painter for one render. Whether colour is allowed is the caller's decision (a real TTY, `NO_COLOR`,
 * `TERM`); with it off every phrase passes through untouched, and an undefined tone always stays plain.
 */
export function cliPaint(color: boolean): CliPaint {
  return (tone, text) => color && tone ? `\u001b[${TONE_SGR[tone]}m${text}\u001b[0m` : text;
}

/** A service state in a status line: running reads ok, stopped or failed reads as the problem it is. */
function serviceStateTone(value: DurableServiceStatus['active'] | DurableServiceStatus['enabled']): CliTone | undefined {
  switch (value) {
    case 'active':
    case 'enabled':
      return 'pass';
    case 'inactive':
    case 'failed':
      return 'fail';
    case 'transitioning':
    case 'disabled':
      return 'warn';
    default:
      return undefined;
  }
}

/**
 * A roster line with no answer is a warning, never the error itself: the listener and service lines are
 * the ones that say whether the broker is down. A read the broker held past its deadline (a starting
 * broker, or a cold roster sweep) is `busy`, not unavailable, and is a warning too.
 */
function rosterReadTone(value: unknown): CliTone | undefined {
  return value === null || value === 'unreadable' || value === 'busy' ? 'warn' : undefined;
}

export interface UninstallRenderFacts {
  purgeData: boolean;
  acquisitionPackagePreserved: boolean;
}

export type CliStatusValue =
  | LifecycleStatusReport['service']['mode']
  | DurableServiceStatus['active']
  | DurableServiceStatus['enabled']
  | 'ready'
  | 'unreachable';

/** Invalid, absent, older, or newer persisted choices all degrade to English. */
export function persistedCliLanguage(home?: string): SetupLanguage {
  try {
    return normalizeSetupLanguage(readSetupState(home ?? setupStateHome()).language) ?? DEFAULT_SETUP_LANGUAGE;
  } catch {
    return DEFAULT_SETUP_LANGUAGE;
  }
}

const DOCTOR_SECTION_ZH: Readonly<Record<DoctorSection['id'], string>> = Object.freeze({
  package: '软件包',
  state: '配置和状态',
  agents: '编程智能体',
  host: '主机',
  service: '服务管理器',
  network: '网络',
  runtime: '托管运行时',
});

/** Fixed doctor sentences and remediations. Dynamic variants are handled immediately below. */
const ZH_HUMAN_TEXT: Readonly<Record<string, string>> = Object.freeze({
  'Enable in-app updates again from its Updates screen, or download the new version.': '请在其“更新”页面重新启用应用内更新，或下载新版本。',
  'All detected Codex terminals are attached to the shared server.': '检测到的所有 Codex 终端都已连接共享服务器。',
  'Agent executable coverage cannot be checked until the service environment is repaired.': '修复服务环境后才能检查智能体可执行文件的覆盖情况。',
  'The receipt-owned service environment does not contain a valid PATH.': '收据自有的服务环境不包含有效的 PATH。',
  'The receipt-owned service executable state cannot produce a valid bounded PATH.': '收据自有的服务可执行文件状态无法生成有效的受限 PATH。',
  'The durable service agent environment matches the bounded PATH, detected executable directories, and explicit overrides.': '持久服务智能体环境与受限 PATH、检测到的可执行文件目录及显式覆盖项一致。',
  'The durable service agent environment does not match the bounded PATH and overrides for the currently detected executables.': '持久服务智能体环境与当前检测到的可执行文件所需的受限 PATH 和覆盖项不一致。',
  'The running broker did not report agent creation readiness.': '正在运行的 broker 未报告智能体创建会话的就绪状态。',
  'Back up or relocate the existing extension, then rerun `cosyncing setup`.': '请先备份或移走现有扩展，然后重新运行 `cosyncing setup`。',
  'Rebuild the durable service environment.': '重新生成持久服务环境。',
  'Reconcile the service PATH with the currently installed agent executables.': '根据当前安装的智能体可执行文件修复服务 PATH。',
  'Reconcile the durable service PATH and restart the broker.': '修复持久服务 PATH 并重启 broker。',
  'The broker service passes the recorded proxy to the agents it starts, with loopback traffic excluded.': 'broker 服务会把已记录的代理传给它启动的智能体，本机回环流量不经过代理。',
  'The proxy recorded for the broker service differs from this shell\'s proxy variables; agents the service starts use the recorded one.': 'broker 服务记录的代理与当前 shell 的代理变量不同；服务启动的智能体使用已记录的代理。',
  'Run repair from the shell whose proxy the agents should use. To remove the recorded proxy, run it with the proxy variables set to empty values.': '请在设置了智能体应使用的代理的 shell 中运行 repair。要移除已记录的代理，请将代理变量设为空值后运行 repair。',
  'Restart the broker-managed OpenCode shared server; inspect `cosyncing logs` if it remains unavailable.': '重启由 broker 管理的 OpenCode 共享服务器；若仍不可用，请检查 `cosyncing logs`。',
  'Verify the durable service and agent runtime state, then rerun doctor.': '检查持久服务和智能体运行时状态，然后重新运行 doctor。',
  'Reconcile and restart the broker, then rerun doctor.': '修复并重启 broker，然后重新运行 doctor。',
  'Codex terminal attachment could not be confirmed safely.': '无法安全确认 Codex 终端的连接状态。',
  'Rerun doctor after Codex and the broker settle; use the generated Resume command if needed.': '等待 Codex 和 broker 状态稳定后重新运行 doctor；需要时使用生成的 Resume 命令。',
  'Codex terminal readiness is unavailable because the shared server is not running.': '共享服务器未运行，因此无法检查 Codex 终端就绪状态。',
  'Start or reconcile the managed Codex shared server.': '启动或修复托管的 Codex 共享服务器。',
  'Codex terminal readiness inspection is unavailable on this platform.': '此平台不支持检查 Codex 终端就绪状态。',
  'Codex terminal readiness inspection failed safely.': 'Codex 终端就绪状态检查已安全失败。',
  'Close and reopen those terminals; new Codex terminals connect to the shared server automatically.': '请关闭并重新打开这些终端；新的 Codex 终端会自动连接共享服务器。',
  'Close and reopen those terminals with the generated custom remote command; use Resume to keep their threads.': '请用生成的自定义远程命令关闭并重新打开这些终端；使用 Resume 保留原有对话。',
  'Broker configuration is valid.': 'Broker 配置有效。',
  'Broker configuration is missing.': '缺少 broker 配置。',
  'Create validated broker configuration through setup.': '通过 setup 创建经过验证的 broker 配置。',
  'Broker configuration is unsafe, malformed, unsupported, or requires migration.': 'Broker 配置不安全、格式错误、不受支持或需要迁移。',
  'Inspect, migrate, or repair broker configuration.': '检查、迁移或修复 broker 配置。',
  'Back up and reconcile durable state.': '备份并修复持久状态。',
  'Source-development environment overrides take precedence over stored configuration.': '源码开发环境变量覆盖了已保存的配置。',
  'No source-development environment override changes effective broker configuration.': '没有源码开发环境变量改变 broker 的实际配置。',
  'Remove stale development overrides before validating packaged behavior.': '验证发行包行为前，请移除过期的开发环境变量。',
  'Effective broker configuration is invalid.': 'Broker 的实际配置无效。',
  'Repair configuration before starting the broker.': '启动 broker 前请先修复配置。',
  'No machine peers are configured.': '未配置机器对等端。',
  'Every machine peer has an explicit credential.': '每个机器对等端都配置了显式凭据。',
  'One or more machine peers have no credential and will stop aggregating after that peer upgrades to contract revision 16.': '一个或多个机器对等端没有凭据；该对等端升级到协议修订版 16 后将停止聚合。',
  'Add a broker-token or revocable peer-token credential to each COSYNCING_MACHINE_PEERS entry.': '请为每个 COSYNCING_MACHINE_PEERS 条目添加 broker-token 或可撤销的 peer-token 凭据。',
  'COSYNCING_MACHINE_PEERS is invalid.': 'COSYNCING_MACHINE_PEERS 无效。',
  'Repair COSYNCING_MACHINE_PEERS before starting or upgrading the broker.': '启动或升级 broker 前，请修复 COSYNCING_MACHINE_PEERS。',
  'WSL is supported through the declared Linux subset.': '通过已声明的 Linux 子集支持 WSL。',
  'Linux is a supported v1 broker host.': 'Linux 是 v1 支持的 broker 主机。',
  'macOS on Apple Silicon is a supported broker host.': 'Apple Silicon macOS 是受支持的 broker 主机。',
  'Windows on x64 is a supported broker host.': 'x64 Windows 是受支持的 broker 主机。',
  'Windows ARM64 is not yet qualified for this broker. Run the broker on Windows x64, or on a supported Linux or macOS host.':
    'ARM64 Windows 尚未通过本 broker 的认证。请在 x64 Windows，或受支持的 Linux、macOS 主机上运行 broker。',
  'The broker asks Windows for the native machine architecture and refuses hosts it cannot identify. Ensure PowerShell is available to the broker, then rerun.':
    'broker 会向 Windows 查询物理机器架构，并拒绝无法识别的主机。请确保 broker 可以使用 PowerShell，然后重新运行。',
  'Windows ARM64 is not a qualified broker host yet.': 'ARM64 Windows 目前尚未通过 broker 主机认证。',
  'This is an x64 process emulated on an ARM64 Windows machine, which is not qualified yet.':
    '当前进程是在 ARM64 Windows 上模拟运行的 x64 进程，尚未通过认证。',
  'The native Windows machine architecture could not be verified, so this host is not proven qualified.':
    '无法确认 Windows 物理机器架构，因此无法证明该主机已通过认证。',
  'launchctl is not on PATH, so the launchd user domain cannot be inspected; foreground mode remains supported.': 'PATH 中没有 launchctl，因此无法检查 launchd 用户域；仍可使用前台模式。',
  'Run the broker in the foreground on this host.': '请在此主机上以前台模式运行 broker。',
  'The launchd GUI user domain is available.': 'launchd GUI 用户域可用。',
  'The launchd GUI user domain could not be inspected; foreground mode remains supported.': '无法检查 launchd GUI 用户域；仍可使用前台模式。',
  'Sign in to a macOS GUI session for service mode, or run the broker in the foreground.': '如需服务模式，请登录 macOS GUI 会话；也可以以前台模式运行 broker。',
  'The Task Scheduler per-user COM API is available.': '任务计划程序的每用户 COM API 可用。',
  'The Task Scheduler per-user COM API is unavailable.': '任务计划程序的每用户 COM API 不可用。',
  'Restore Windows Task Scheduler before persistent broker setup.': '请先恢复 Windows 任务计划程序，再配置 broker 持久服务。',
  'WSL systemd is unavailable; foreground broker mode remains supported.': 'WSL systemd 不可用；仍可使用 broker 前台模式。',
  'systemd user-service tooling is unavailable.': 'systemd 用户服务工具不可用。',
  'Run the broker in the foreground, or enable WSL systemd for persistence.': '请以前台模式运行 broker，或启用 WSL systemd 以保持后台运行。',
  'Install/enable a systemd user manager before service setup.': '配置服务前，请安装并启用 systemd 用户管理器。',
  'The systemd user manager is degraded but reachable.': 'systemd 用户管理器状态降级，但仍可访问。',
  'The systemd user manager is available.': 'systemd 用户管理器可用。',
  'Inspect failed user units before service installation.': '安装服务前，请检查失败的用户单元。',
  'WSL has systemctl but no usable user manager; foreground mode remains supported.': 'WSL 有 systemctl，但没有可用的用户管理器；仍可使用前台模式。',
  'The systemd user manager is not reachable.': '无法访问 systemd 用户管理器。',
  'Use foreground mode or enable WSL systemd and user services.': '请使用前台模式，或启用 WSL systemd 和用户服务。',
  'Enable the systemd user manager and login session.': '请启用 systemd 用户管理器和登录会话。',
  'Persistent broker service mode is not selected.': '未选择 broker 持久服务模式。',
  'The broker service definition or owner-only environment file is missing, unsafe, or changed outside its receipt.': 'Broker 服务定义或仅所有者可读的环境文件缺失、不安全，或已在收据记录之外被修改。',
  'The receipt-owned broker service is enabled and active.': '收据证明归属的 broker 服务已启用并正在运行。',
  'The broker service is failed or crash-looping.': 'Broker 服务已失败或反复崩溃。',
  'The broker service is disabled, inactive, or still transitioning.': 'Broker 服务已禁用、未运行或仍在切换状态。',
  'Inspect the redacted service log output, then repair or restart the service.': '检查已脱敏的服务日志，然后修复或重启服务。',
  'Reconcile and start the owned service.': '修复并启动自有服务。',
  'launchd has no user-lingering equivalent; the broker runs from GUI login to logout.': 'launchd 没有与用户 lingering 对应的机制；broker 只在 GUI 登录期间运行。',
  'Systemd user lingering was not requested; service persistence begins with a login session.': '未请求 systemd 用户 lingering；服务从登录会话开始保持运行。',
  'Requested boot and post-logout persistence cannot be verified because loginctl is unavailable.': 'loginctl 不可用，因此无法验证所请求的开机及注销后持续运行。',
  'Restore loginctl or decline lingering explicitly.': '请恢复 loginctl，或明确取消 lingering。',
  'Requested user lingering cannot be tied to a safe local user identifier.': '无法将所请求的用户 lingering 关联到安全的本地用户标识。',
  'Reconcile the installing user and lingering state.': '请修复安装用户和 lingering 状态。',
  'Systemd user lingering is enabled for boot and post-logout persistence.': '已启用 systemd 用户 lingering，可在开机及注销后保持运行。',
  'Systemd user lingering was requested but is not enabled.': '已请求 systemd 用户 lingering，但尚未启用。',
  'Reconcile the separately consented lingering policy.': '请修复单独确认过的 lingering 策略。',
  'The installed broker internal endpoint is not healthy.': '已安装 broker 的内部端点状态异常。',
  'The broker internal endpoint is not running yet.': 'Broker 内部端点尚未运行。',
  'Reconcile and start the broker service.': '修复并启动 broker 服务。',
  'Broker health is critical.': 'Broker 健康状态严重异常。',
  'Broker health is degraded.': 'Broker 健康状态已降级。',
  'Broker internal endpoint is healthy.': 'Broker 内部端点状态正常。',
  'Broker health returned an unknown status.': 'Broker 健康检查返回未知状态。',
  'Inspect and repair failing broker health components.': '请检查并修复异常的 broker 健康组件。',
  'One or more managed runtimes could not report update state.': '一个或多个托管运行时无法报告更新状态。',
  'One or more managed runtimes have a pending update.': '一个或多个托管运行时有待安装的更新。',
  'Managed runtime versions are current.': '托管运行时均为当前版本。',
  'Reconcile managed runtime versions when sessions are safe to restart.': '请在会话可安全重启时修复托管运行时版本。',
  'Reconcile managed runtimes when their sessions are safe to restart; the evidence names each runtime, what changed, and how many threads block it.': '请在相关会话可安全重启时修复托管运行时；证据中已列出每个运行时、变更内容以及阻塞的线程数量。',
  'Managed runtime update status is unavailable.': '托管运行时更新状态不可用。',
  'Retry managed runtime diagnosis.': '请重试托管运行时诊断。',
  'No Tokdash is answering, so usage reporting is not configured.': '没有 Tokdash 在响应，用量报告尚未配置。',
  'Upgrade Tokdash, then restart it.': '请升级 Tokdash，然后重启它。',
  'Stop that host yourself if you no longer want it running; cosyncing will not stop a process it cannot prove it started.': '如果不再需要该主机，请自行停止它；cosyncing 不会停止无法证明是由它自己启动的进程。',
  'Update cosyncing to a build with complete adapter diagnosis.': '请将 cosyncing 更新到包含完整适配器诊断的版本。',
  'Retry diagnosis after checking the agent installation.': '检查智能体安装后，请重试诊断。',
  'Repair or reinstall the packaged runtime assets.': '请修复或重新安装发行包运行时资源。',
  'This build embeds its own runtime, so no external interpreter is required.': '此版本自带运行时，无需外部解释器。',
  'The Bun runtime this build requires is installed and executable.': '此版本所需的 Bun 运行时已安装且可执行。',
  'cosyncing could not resolve the Bun runtime that must execute it.': '无法解析用于执行 cosyncing 的 Bun 运行时。',
  'The Bun runtime is older than cosyncing requires.': 'Bun 运行时版本低于 cosyncing 的要求。',
  'The configured runtime did not identify itself as Bun.': '所配置的运行时未表明自己是 Bun。',
  'COSYNCING_BUN_BIN does not name a usable Bun runtime.': 'COSYNCING_BUN_BIN 指向的不是可用的 Bun 运行时。',
  'Install a supported Bun runtime, then rerun `cosyncing setup`.': '请安装受支持的 Bun 运行时，然后重新运行 `cosyncing setup`。',
  'Rewrite the service definition with the current runtime path.': '请用当前运行时路径重写服务定义。',
  'Run the broker on a supported host: linux-x64, linux-arm64, or darwin-arm64.': '请在受支持的主机上运行 broker：linux-x64、linux-arm64 或 darwin-arm64。',
  'No legacy cosyncing-hook settings entry is present.': '没有旧版 cosyncing-hook 设置项。',
  'Legacy Claude hook entries are present; their command may contain an embedded shared credential.': '存在旧版 Claude hook 项；其中的命令可能含有嵌入式共享凭据。',
  'Review marker-owned entries and rotate any embedded credential before confirmed removal.': '确认移除前，请检查带归属标记的条目并轮换其中的嵌入式凭据。',
  'Claude settings cannot be inspected safely for legacy hook entries.': '无法安全检查 Claude 设置中的旧版 hook 项。',
  'Fix Claude settings readability, then rerun `cosyncing doctor`.': '请修复 Claude 设置的可读性，然后重新运行 `cosyncing doctor`。',
  'Claude transcript storage is readable.': 'Claude 对话记录存储可读。',
  'Claude transcript storage is not present yet.': 'Claude 对话记录存储尚不存在。',
  'Start Claude Code once to create its transcript store.': '请启动一次 Claude Code，以创建对话记录存储。',
  'Claude transcript storage is unreadable or has an unexpected type.': 'Claude 对话记录存储不可读或类型异常。',
  'Repair Claude transcript access.': '请修复 Claude 对话记录访问。',
  'Pi session storage is readable.': 'Pi 会话存储可读。',
  'Pi session storage is not present yet.': 'Pi 会话存储尚不存在。',
  'Start Pi once to create its session store.': '请启动一次 Pi，以创建会话存储。',
  'Pi session storage is unreadable or has an unexpected type.': 'Pi 会话存储不可读或类型异常。',
  'Repair the Pi integration paths.': '请修复 Pi 集成路径。',
  'Pi is installed, but its launcher cannot be inspected safely.': 'Pi 已安装，但无法安全检查其启动器。',
  'Repair the Pi installation, then rerun doctor.': '请修复 Pi 安装，然后重新运行 doctor。',
  'Pi launcher runtime could not be verified.': '无法验证 Pi 启动器运行时。',
  'Pi uses a native executable and does not depend on Node launcher compatibility.': 'Pi 使用原生可执行文件，不依赖 Node 启动器兼容性。',
  'Installed Pi bridge matches the packaged asset.': '已安装的 Pi bridge 与发行包资源一致。',
  'The installed Pi bridge is a receipt-proven older packaged version.': '已安装的 Pi bridge 是由收据证明归属的旧版发行包副本。',
  'Run setup or repair to refresh the package-owned Pi bridge.': '请运行 setup 或 repair，将归属发行包的 Pi bridge 更新到当前版本。',
  'The Pi bridge receipt does not prove ownership of the installed target.': 'Pi bridge 收据无法证明已安装目标的归属。',
  'Preserve the bridge and reconcile its install receipt before setup or repair.': '请保留该 bridge，并在运行 setup 或 repair 前修复其安装收据。',
  'The Pi bridge extension is not installed.': '未安装 Pi bridge 扩展。',
  'Install the packaged Pi bridge through setup.': '请通过 setup 安装发行包中的 Pi bridge。',
  'A legacy cosyncing Pi bridge is present and requires confirmation before replacement.': '存在旧版 cosyncing Pi bridge；替换前需要确认。',
  'Rerun setup and confirm replacement of the exact known legacy bridge.':
    '请重新运行安装，并确认替换内容完全匹配的已知旧版 bridge。',
  'The Pi bridge target contains unowned content and will not be overwritten.': 'Pi bridge 目标中含有非自有内容，不会被覆盖。',
  'Back up or relocate the existing extension, then rerun `cosyncing repair`.': '请备份或移动现有扩展，然后重新运行 `cosyncing repair`。',
  'The Pi bridge target has an unsafe filesystem type or symlinked path.': 'Pi bridge 目标的文件系统类型不安全，或路径中含有符号链接。',
  'The Pi bridge target cannot be inspected safely.': '无法安全检查 Pi bridge 目标。',
  'Repair Pi bridge ownership and permissions.': '请修复 Pi bridge 的归属和权限。',
  'No optional Pi bridge approval configuration is present.': '没有可选的 Pi bridge 审批配置。',
  'Pi bridge configuration is unreadable.': 'Pi bridge 配置不可读。',
  'Reconcile the Pi bridge configuration.': '请修复 Pi bridge 配置。',
  'Legacy Pi bridge configuration may contain a fixed broker URL or embedded shared credential.': '旧版 Pi bridge 配置可能含有固定 broker URL 或嵌入式共享凭据。',
  'Rotate and move integration data into the owner-only scoped record.': '请轮换集成数据，并将其移入仅所有者可读的作用域记录。',
  'Pi bridge configuration contains approval preferences only.': 'Pi bridge 配置仅含审批偏好。',
  'Pi bridge configuration is malformed.': 'Pi bridge 配置格式错误。',
  'V2 session history is read from the service.': 'V2 会话历史从服务读取。',
  'cosyncing never starts, stops or pairs the OpenCode service.': 'cosyncing 不会启动、停止或配对 OpenCode 服务。',
  'OpenCode service version is supported.': '支持此 OpenCode 服务版本。',
  'The OpenCode service is below the supported minimum.': 'OpenCode 服务低于支持的最低版本。',
  'Restart the OpenCode service so it runs the installed OpenCode.': '请重启 OpenCode 服务，使其运行已安装的 OpenCode 版本。',
  'This OpenCode service generation is not supported.': '不支持此 OpenCode 服务版本代系。',
  'No usable OpenCode service registration was found. Start OpenCode on its host.': '未找到可用的 OpenCode 服务注册信息。请在其主机上启动 OpenCode。',
  'OpenCode shared service is reachable.': '可以访问 OpenCode 共享服务。',
  'The OpenCode service is starting. Existing sessions are retained.': 'OpenCode 服务正在启动，现有会话会保留。',
  'OpenCode service credentials are required or were rejected.': '需要 OpenCode 服务凭据，或凭据已被拒绝。',
  'Registration identity does not match the OpenCode service.': '注册身份与 OpenCode 服务不匹配。',
  'The configured OpenCode URL is not a valid origin.': '配置的 OpenCode URL 不是有效的源地址。',
  'Registration PID must be a positive integer.': '注册进程 ID 必须为正整数。',
  'Registration URL is missing.': '缺少注册 URL。',
  'Registration must name an HTTP(S) loopback origin with an explicit port and no path or credentials.': '注册信息必须指定带明确端口、不含路径或凭据的 HTTP(S) 回环源地址。',
  'Registration identity or credential has an invalid type or size.': '注册身份或凭据的类型或大小无效。',
  'Registration is not valid bounded JSON.': '注册信息不是大小受限的有效 JSON。',
  'Registration must be owned by this user and not writable by other users.': '注册信息必须属于当前用户，且其他用户不可写入。',
  'Registration exceeds its size limit.': '注册信息超过大小限制。',
  'Registration is not a readable regular file.': '注册信息不是可读的普通文件。',
  'OpenCode local session storage is readable.': 'OpenCode 本地会话存储可读。',
  'OpenCode local session storage is not present yet.': 'OpenCode 本地会话存储尚不存在。',
  'Start OpenCode once or use a reachable shared server.': '请启动一次 OpenCode，或使用可访问的共享服务器。',
  'OpenCode local session storage is unreadable or has an unexpected type.': 'OpenCode 本地会话存储不可读或类型异常。',
  'Repair the OpenCode integration paths.': '请修复 OpenCode 集成路径。',
  'The configured OpenCode server URL is invalid.': '已配置的 OpenCode 服务器 URL 无效。',
  'Reconfigure the OpenCode integration.': '请重新配置 OpenCode 集成。',
  'OpenCode shared server is reachable.': 'OpenCode 共享服务器可访问。',
  'The OpenCode port is occupied but does not expose the expected health contract.': 'OpenCode 端口已被占用，但未提供预期的健康检查协议。',
  'Reconcile the managed OpenCode server without killing an unowned process.': '请修复托管的 OpenCode 服务器，不要终止非自有进程。',
  'The configured OpenCode server is unreachable.': '无法访问已配置的 OpenCode 服务器。',
  'No shared OpenCode server is currently reachable.': '当前没有可访问的 OpenCode 共享服务器。',
  'Let setup reconcile the managed OpenCode server.': '请让 setup 修复托管的 OpenCode 服务器。',
  'Install OpenCode before enabling its shared server.': '启用共享服务器前，请先安装 OpenCode。',
  'OpenCode uses an externally managed server; cosyncing will not launch another one.': 'OpenCode 使用外部管理的服务器；cosyncing 不会再启动一个。',
  'Managed OpenCode serve is disabled by source-development configuration.': '源码开发配置已禁用托管的 OpenCode serve。',
  'Reconcile packaged configuration.': '请修复发行包配置。',
  'OpenCode is eligible for the broker-managed shared server.': 'OpenCode 可使用由 broker 管理的共享服务器。',
  'Managed serve eligibility was not checked because OpenCode is missing.': '缺少 OpenCode，因此未检查托管 serve 资格。',
  'Codex daemon status was not queried because its binary or safe socket is unavailable.': 'Codex 可执行文件或安全套接字不可用，因此未查询 daemon 状态。',
  'Managed Codex daemon ownership was not checked because its binary, managed endpoint, or process inspection is unavailable.': 'Codex 可执行文件、托管端点或进程检查不可用，因此未检查托管 daemon 的归属。',
  'No managed Codex daemon process is recorded.': '没有记录托管的 Codex daemon 进程。',
  'The Codex daemon process ownership is verified.': 'Codex daemon 进程的归属已验证。',
  'Non-OpenAI auto-review configurations have a reviewer override in the daemon startup catalog, or no such configuration requires one.': '非 OpenAI 自动审查配置已在 daemon 启动模型目录中指定审查模型，或没有需要此设置的配置。',
  'Add each model with auto_review_model_override to the merged catalog selected by model_catalog_json in base config.toml, then restart Codex while idle. Or set approvals_reviewer = "user" in config.toml or the profile, or select Ask permission in the app. See the Codex profile guide; regenerate the catalog after Codex updates.': '将各模型及其 auto_review_model_override 加入基础 config.toml 中 model_catalog_json 指定的合并模型目录，并在空闲时重启 Codex。也可以在基础 config.toml 或配置文件中设置 approvals_reviewer = "user"，或在应用中选择“请求权限”。请参阅 Codex 配置指南；更新 Codex 后重新生成模型目录。',
  'While nothing is running, restart Codex yourself, then rerun `cosy doctor`.': '请在没有任务运行时自行重启 Codex，然后重新运行 `cosy doctor`。',
  'The standalone Codex package was not checked because Codex is missing.': '缺少 Codex，因此未检查独立版安装。',
  'An external Codex daemon is configured, so cosyncing does not require the standalone package.': '已配置外部 Codex daemon，因此 cosyncing 不要求安装独立版。',
  'The official standalone Codex package is installed for the managed daemon and terminal sync.': '官方独立版 Codex 已安装，可用于托管 daemon 和终端同步。',
  'Codex is supported, but the official standalone package is missing; the broker-managed daemon and terminal sync are unavailable.': 'Codex 版本受支持，但缺少官方独立版；由 broker 托管的 daemon 和终端同步不可用。',
  'The official standalone Codex package is unreadable or has an unexpected file type.': '官方独立版 Codex 不可读或文件类型异常。',
  'Install the official standalone Codex CLI, open a new terminal, then rerun `cosy setup`.': '请安装官方独立版 Codex，打开新终端，然后重新运行 `cosy setup`。',
  'The Codex daemon socket is present; active-listener verification is Linux/WSL-only on this host.': 'Codex daemon 套接字存在；此主机仅在 Linux/WSL 上支持活动监听器验证。',
  'Codex daemon socket has an active Unix listener.': 'Codex daemon 套接字有活动的 Unix 监听器。',
  'The Codex daemon socket exists but no active listener could be verified.': 'Codex daemon 套接字存在，但无法确认活动监听器。',
  'The Codex daemon socket exists, but Linux Unix-listener state is unreadable.': 'Codex daemon 套接字存在，但无法读取 Linux Unix 监听器状态。',
  'Reconcile the managed Codex daemon.': '请修复托管的 Codex daemon。',
  'Codex managed app-server socket is readable through the runtime control-socket alias.': 'Codex 托管 app-server 套接字可通过运行时控制套接字符号链接读取。',
  'Codex managed app-server socket points at a runtime socket that is no longer present.': 'Codex 托管 app-server 套接字指向的运行时套接字已不存在。',
  'Codex managed app-server socket is readable through an alias but cannot be read.': 'Codex 托管 app-server 套接字有符号链接，但无法读取该套接字。',
  'Codex managed app-server socket aliases something that is not a socket.': 'Codex 托管 app-server 套接字指向的不是套接字。',
  'Authoritative Codex terminal-presence detection is unavailable on this platform.': '此平台不支持可靠的 Codex 终端存在性检测。',
  'Use Observe or explicit Take over; automatic Drive restoration stays disabled.': '请使用 Observe 或明确执行 Take over；自动恢复 Drive 将保持禁用。',
  'macOS process identity, cwd, and Unix-socket diagnostics are available.': 'macOS 进程身份、工作目录和 Unix 套接字诊断可用。',
  'Codex terminal presence cannot be proved on this Mac because ps or lsof is unavailable.': '此 Mac 缺少 ps 或 lsof，因此无法确认 Codex 终端是否存在。',
  'Restore the standard macOS ps and lsof tools; automatic Drive restoration stays disabled until presence can be proved.': '请恢复标准 macOS ps 和 lsof 工具；在能够确认终端存在性之前，自动恢复 Drive 将保持禁用。',
  'Linux process and Unix-socket diagnostics are available.': 'Linux 进程和 Unix 套接字诊断可用。',
  'Codex terminal presence cannot be proved on this host.': '无法在此主机上确认 Codex 终端是否存在。',
  'Ensure Linux /proc process state is readable.': '请确保 Linux /proc 进程状态可读。',
  'The managed-runtime failure record is unreadable.': '托管运行时失败记录不可读。',
  'The managed-runtime failure record is malformed.': '托管运行时失败记录格式错误。',
  'Repair broker-owned diagnostic state.': '请修复 broker 自有的诊断状态。',
  'Retry the managed runtime check and inspect the recorded failure.': '请重试托管运行时检查，并查看已记录的失败。',
  'Install the official Codex CLI, then rerun doctor.': '请安装官方 Codex CLI，然后重新运行 doctor。',
  'Install OpenCode 2 with `npm install --global @opencode/cli`, or stay on OpenCode 1 with `curl -fsSL https://opencode.ai/install | bash` or `npm install --global opencode-ai`, then rerun doctor.': '请运行 `npm install --global @opencode/cli` 安装 OpenCode 2，或运行 `curl -fsSL https://opencode.ai/install | bash` 或 `npm install --global opencode-ai` 继续使用 OpenCode 1，然后重新运行 doctor。',
  'Install the supported Pi coding-agent package, then rerun doctor.': '请安装受支持的 Pi coding-agent 软件包，然后重新运行 doctor。',
  'Install the official Claude Code CLI, then rerun doctor.': '请安装官方 Claude Code CLI，然后重新运行 doctor。',
  'Run setup or repair after installing Codex.': '安装 Codex 后，请运行 setup 或 repair。',
  'Inspect and repair the Codex installation state.': '请检查并修复 Codex 安装状态。',
  'Repair the package.': '请修复软件包。',
  'Packaged asset is verified.': '发行包资源已验证。',
  'Packaged asset is missing.': '缺少发行包资源。',
  'Repair the installation, then rerun doctor.': '请修复安装，然后重新运行 doctor。',
  'Preserve or reconcile the user-managed copy explicitly; repair will not overwrite it.': '请明确保留或修复用户管理的副本；repair 不会覆盖它。',
  'Rerun setup or repair to refresh the receipt-owned packaged skill.': '请重新运行 setup 或 repair，以更新收据证明归属的发行包 skill。',
  'Restore the receipt-owned packaged skill.': '请恢复收据证明归属的发行包 skill。',
  'Address the reported cause, then rerun setup.': '请处理报告的原因，然后重新运行 setup。',
  'Address the reported cause, then retry the update.': '请处理报告的原因，然后重试更新。',
  'Preserve the upgrade journal and previous binary; retry the update to recover the interrupted transaction.': '请保留更新日志和上一版本的程序文件；重试更新以恢复中断的事务。',
  'Cleanup from that run remains; rerun setup, which rolls the remainder back before replanning.': '上次运行仍有清理项；请重新运行 setup，它会先回滚剩余改动再重新规划。',
  // The Claude mod's doctor line. Every summary here is literal on purpose — the catalog is keyed on the
  // exact sentence, so a path interpolated into a summary could never be translated and would render in
  // English inside a Chinese report.
  'The cosyncing Claude mod is installed and current.': 'cosyncing 的 Claude mod 已安装，并且是当前版本。',
  'The cosyncing Claude mod is an older build than this broker; setup will refresh it.': 'cosyncing 的 Claude mod 比当前 broker 版本旧；重新运行 setup 会更新它。',
  'The cosyncing Claude mod is installed but switched off in Claude\'s own settings.': 'cosyncing 的 Claude mod 已安装，但在 Claude 自己的设置里被关掉了。',
  'The cosyncing Claude mod is declined, but its marketplace directory is still installed.': 'cosyncing 的 Claude mod 已被拒绝安装，但它的 marketplace 目录仍然在磁盘上。',
  'Claude\'s cosyncing marketplace entry points somewhere other than cosyncing\'s own directory, so cosyncing leaves it alone.': 'Claude 里 cosyncing 的 marketplace 条目指向的不是 cosyncing 自己的目录，因此 cosyncing 不会去动它。',
  'The cosyncing Claude mod is requested, but its marketplace directory is not installed.': '已选择安装 cosyncing 的 Claude mod，但它的 marketplace 目录还没有装上。',
  'The cosyncing Claude mod cannot be proven from its receipt, so neither setup nor uninstall will overwrite it.': '无法用收据证明这个 Claude mod 归属 cosyncing，因此 setup 和 uninstall 都不会覆盖它。',
  'Rerun setup to refresh the mod to this build\'s version.': '请重新运行 setup，把 mod 更新到当前版本。',
  'Switch it back on inside Claude (`claude plugin` settings). Setup leaves a switched-off mod alone.': '请在 Claude 自己的设置里重新开启（`claude plugin`）。setup 不会去动一个已被关闭的 mod。',
  'The served web app matches the broker version.': '当前提供的网页应用与 broker 版本一致。',
  'The served web app is missing or does not match the broker version.': '当前提供的网页应用缺失或与 broker 版本不一致。',
  'Update the broker and its served web app together. If already current, run cosy setup to reconcile the service web directory.': '一起更新 broker 和网页应用。如果已经是最新版本，请运行 cosy setup 修复服务的网页目录。',
  'The cosyncing Claude mod was removed inside Claude. The next cosy update reinstalls it while setup records yes; decline it in setup to keep it removed.': 'cosyncing 的 Claude mod 已在 Claude 中移除。只要 setup 仍记录为同意，下次 cosy update 就会重新安装；在 setup 中拒绝安装可保持移除状态。',
  'To use it again, run `cosyncing setup --install-claude-mod`. To finish the removal, run `cosyncing setup --no-install-claude-mod`, which takes cosyncing\'s own directory back.': '若要重新使用，请运行 `cosyncing setup --install-claude-mod`。若要彻底移除，请运行 `cosyncing setup --no-install-claude-mod`，它会收回 cosyncing 自己的目录。',
  'The cosyncing Claude mod is not on offer on this host, but its marketplace directory is still installed.': '这台机器上不提供 cosyncing Claude mod，但它的 marketplace 目录仍在磁盘上。',
  'cosyncing leaves its own directory in place while Claude cannot run the mod here, and removes it with `cosyncing uninstall`. Once Claude can run it again, setup refreshes or removes it as you choose.': '在 Claude 无法在这台机器上运行该 mod 期间，cosyncing 会保留自己的目录；`cosyncing uninstall` 会移除它。等 Claude 能再次运行它时，setup 会按你的选择更新或移除它。',
  'A Claude mod step did not finish; the commands that finish it are listed.': '有一个 Claude mod 步骤没有完成；完成它所需的命令已列出。',
  'Run the listed commands, then rerun doctor.': '请运行列出的命令，然后重新运行 doctor。',
  'Rerun setup to remove the declined mod, or accept it again.': '请重新运行 setup 移除已拒绝的 mod，或者重新接受它。',
  'Reconcile Claude\'s marketplace entry with cosyncing\'s, or keep it and leave the mod declined.': '请把 Claude 的 marketplace 条目对齐到 cosyncing 的目录，或者保留它并把 mod 保持为拒绝状态。',
  'Rerun setup to install the requested mod.': '请重新运行 setup 安装所选的 mod。',
});

function replaceMatch(source: string, pattern: RegExp, replacement: (...parts: string[]) => string): string | undefined {
  const match = source.match(pattern);
  return match ? replacement(...match.slice(1)) : undefined;
}

function zhLabel(label: string): string {
  const translated: Readonly<Record<string, string>> = {
    'Broker credential': 'Broker 凭据',
    'Pi integration credential': 'Pi 集成凭据',
    'Codex session store': 'Codex 会话存储',
    'Codex configuration': 'Codex 配置',
    'Codex managed app-server socket': 'Codex 托管 app-server 套接字',
  };
  return translated[label] ?? label;
}

/** Durable CLI explanations preserve filenames, stable codes and executable commands. */
function translateDurableDoctorText(source: string): string | undefined {
  const matched = /^(`[^`]+`) (.*)\.$/.exec(source);
  if (!matched) return undefined;
  const translations: Record<string, string> = {
    'has inherited Windows permissions instead of owner-only permissions': '具有继承的 Windows 权限，而非仅所有者权限',
    'grants access to an unexpected Windows account': '允许非预期的 Windows 账户访问',
    'is missing a required owner-only Windows permission': '缺少必需的仅所有者 Windows 权限',
    'has insufficient Windows access rights for a required account': '必需账户的 Windows 访问权限不足',
    'has unsafe Windows permission inheritance flags': '具有不安全的 Windows 权限继承标志',
    'has a Windows deny-access rule': '具有 Windows 拒绝访问规则',
    'has duplicate Windows permission entries': '具有重复的 Windows 权限条目',
    'is owned by another account': '归另一个账户所有',
    'contains a symbolic link or junction substitution': '存在符号链接或目录联接替换',
    'is hard-linked to another file': '与另一个文件存在硬链接',
    'is not a regular file': '不是常规文件',
    'has permissions that allow other accounts to access it': '具有允许其他账户访问的权限',
    'has an unsafe Windows DACL': '具有不安全的 Windows DACL',
    'could not be inspected or read': '无法检查或读取',
    'malformed JSON or schema content': 'JSON 或 schema 内容格式错误',
    'invalid current-schema content': '当前 schema 内容无效',
    'run `cosy repair`, then `cosy update`': '请先运行 `cosy repair`，再运行 `cosy update`',
    'restore a backup owned by your account, then run `cosy doctor`': '请恢复归您账户所有的备份，再运行 `cosy doctor`',
    'remove the link substitution and restore a regular file from a trusted backup, then run `cosy doctor`': '请移除链接替换，从可信备份恢复常规文件，再运行 `cosy doctor`',
    'check ownership, permissions and current-schema content with `cosy doctor`': '请用 `cosy doctor` 检查归属、权限和当前 schema 内容',
    'restore a trusted compatible backup before retrying': '请在重试前恢复可信且兼容的备份',
    'use a broker that supports that version or restore a compatible backup, then run `cosy doctor`': '请使用支持该版本的 broker 或恢复兼容备份，再运行 `cosy doctor`',
    'restore a trusted compatible backup, then run `cosy doctor`': '请恢复可信且兼容的备份，再运行 `cosy doctor`',
  };
  const clauses = matched[2]!.split('; ').map((clause) => translations[clause]
    ?? replaceMatch(clause, /^needs a schema migration \((.*)\)$/, (code) => `需要 schema 迁移（${code}）`)
    ?? replaceMatch(clause, /^(?:has )?unsupported schema version (-?\d+)$/, (version) => `schema 版本 ${version} 不受支持`)
    ?? replaceMatch(clause, /^schema migration required \((.*)\)$/, (code) => `需要 schema 迁移（${code}）`)
    ?? replaceMatch(clause, /^has malformed JSON or schema content \((.*)\)$/, (code) => `JSON 或 schema 内容格式错误（${code}）`));
  if (clauses.some((clause) => clause === undefined)) return undefined;
  return `${matched[1]} ${clauses.join('；')}。`;
}

/** Translate current dynamic doctor sentences; callers use a Chinese detail-code fallback for unknown copy. */
export function translateDoctorTextToChinese(source: string): string | undefined {
  const exact = ZH_HUMAN_TEXT[source];
  if (exact) return exact;
  const durable = translateDurableDoctorText(source);
  if (durable) return durable;
  const dynamic =
    replaceMatch(source, /^(.*) is present and verified\.$/, (asset) => `${asset} 存在且已验证。`)
    ?? replaceMatch(source, /^The desktop client at (.*) was installed with the server; cosy update updates it\.$/,
      (path) => `${path} 处的桌面客户端随服务器一起安装；cosy update 会更新它。`)
    ?? replaceMatch(source, /^The desktop client downloaded to (.*) is updated from its own Updates screen; cosy update leaves it alone\.$/,
      (root) => `下载到 ${root} 的桌面客户端通过其自身的“更新”页面更新；cosy update 不会改动它。`)
    ?? replaceMatch(source, /^The desktop client downloaded to (.*) changed after its in-app updates were enabled\.$/,
      (root) => `下载到 ${root} 的桌面客户端在启用应用内更新后已被更改。`)
    ?? replaceMatch(source, /^cosyncing could not confirm it manages the Codex daemon: (.*)$/, (detail) => `cosyncing 无法确认它管理此 Codex daemon：${detail}`)
    ?? replaceMatch(source, /^The Codex daemon process ownership is verified \((.*)\)\.$/, (layouts) => `Codex daemon 进程的归属已验证（${layouts}）。`)
    ?? replaceMatch(source, /^Codex auto-review cannot use these non-OpenAI models from the daemon startup catalog: (.*)\.$/, (configurations) => `Codex daemon 的启动模型目录无法用于以下非 OpenAI 配置的自动审查：${configurations}。`)
    ?? replaceMatch(source, /^Installed (.*) bridge matches the packaged asset\.$/, (name) => `已安装的 ${name} bridge 与发行包资源一致。`)
    ?? replaceMatch(source, /^The (.*) bridge extension is not installed\.$/, (name) => `未安装 ${name} bridge 扩展。`)
    ?? replaceMatch(source, /^Install the packaged (.*) bridge through setup\.$/, (name) => `请通过 setup 安装发行包中的 ${name} bridge。`)
    ?? replaceMatch(
      source,
      /^([a-z0-9]+-[a-z0-9]+) is not a supported cosyncing broker host\.$/,
      (host) => `${host} 不是受支持的 cosyncing broker 主机。`,
    )
    ?? replaceMatch(
      source,
      /^The installed service runs (.*), but cosyncing is now executed by (.*); the service cannot start until the unit is rewritten\.$/,
      (recorded, current) => `已安装的服务使用 ${recorded}，但 cosyncing 现在由 ${current} 执行；在重写服务定义前，该服务无法启动。`,
    )
    ?? replaceMatch(source, /^(.*) failed package verification\.$/, (asset) => `${asset} 未通过软件包验证。`)
    ?? replaceMatch(source, /^(.*) is not part of the required v1 package\.$/, (asset) => `${asset} 不属于 v1 必需的软件包内容。`)
    ?? replaceMatch(source, /^(.*) is valid and owner-only\.$/, (label) => `${zhLabel(label)}有效且仅所有者可访问。`)
    ?? replaceMatch(source, /^(.*) is missing, unsafe, unreadable, or malformed\.$/, (label) => `${zhLabel(label)}缺失、不安全、不可读或格式错误。`)
    ?? replaceMatch(source, /^Create (.*) through setup\.$/, (label) => `请通过 setup 创建${zhLabel(label)}。`)
    ?? replaceMatch(source, /^Repair or rotate (.*)\.$/, (label) => `请修复或轮换${zhLabel(label)}。`)
    ?? replaceMatch(source, /^(.*) state schema is current\.$/, (id) => `${id} 状态 schema 为当前版本。`)
    ?? replaceMatch(source, /^(.*) state has not been created yet\.$/, (id) => `${id} 状态尚未创建。`)
    ?? replaceMatch(source, /^(.*) state requires repair or migration\.$/, (id) => `${id} 状态需要修复或迁移。`)
    ?? replaceMatch(source, /^(.*) directory is owner-only\.$/, (id) => `${id} 目录仅所有者可访问。`)
    ?? replaceMatch(source, /^(.*) directory has not been created yet\.$/, (id) => `${id} 目录尚未创建。`)
    ?? replaceMatch(source, /^(.*) directory is not owner-only\.$/, (id) => `${id} 目录并非仅所有者可访问。`)
    ?? replaceMatch(source, /^Repair the (.*) directory security\.$/, (id) => `请修复 ${id} 目录的安全设置。`)
    ?? replaceMatch(source, /^(\d+) already-running Codex terminal(?:s)? must be reopened to join the shared server\.$/, (count) => `需要重新打开 ${count} 个正在运行的 Codex 终端，才能连接共享服务器。`)
    ?? replaceMatch(source, /^(.*) is not installed or is not on PATH\.$/, (name) => `${name} 未安装或不在 PATH 中。`)
    ?? replaceMatch(source, /^Version was not checked because the (.*) binary is missing\.$/, (name) => `缺少 ${name} 可执行文件，因此未检查版本。`)
    ?? replaceMatch(source, /^(.*) executable found\.$/, (name) => `已找到 ${name} 可执行文件。`)
    ?? replaceMatch(source, /^(.*) version could not be verified\.$/, (name) => `无法验证 ${name} 版本。`)
    ?? replaceMatch(source, /^(.*) version could not be compared with the supported floor\.$/, (name) => `无法将 ${name} 版本与最低支持版本比较。`)
    ?? replaceMatch(source, /^(.*) ([^ ]+) is below supported ([^ ]+)\.$/, (name, installed, minimum) => `${name} ${installed} 低于最低支持版本 ${minimum}。`)
    ?? replaceMatch(source, /^(.*) version is supported\.$/, (name) => `${name} 版本受支持。`)
    ?? replaceMatch(source, /^Update (.*), then rerun doctor\.$/, (name) => `请更新 ${name}，然后重新运行 doctor。`)
    ?? replaceMatch(source, /^Update (.*) to ([^ ]+) or newer\.$/, (name, minimum) => `请将 ${name} 更新到 ${minimum} 或更高版本。`)
    ?? replaceMatch(source, /^Install Node ([^ ]+) or newer, ensure the durable broker service PATH selects it, then restart cosyncing\.$/, (minimum) => `请安装 Node ${minimum} 或更高版本，确保持久 broker 服务 PATH 选择该版本，然后重启 cosyncing。`)
    ?? replaceMatch(source, /^Pi requires Node ([^ ]+) or newer, but its effective interpreter is unavailable\.$/, (minimum) => `Pi 需要 Node ${minimum} 或更高版本，但其实际解释器不可用。`)
    ?? replaceMatch(source, /^Pi requires Node ([^ ]+) or newer, but its effective interpreter is Node ([^ ]+)\.$/, (minimum, installed) => `Pi 需要 Node ${minimum} 或更高版本，但其实际解释器为 Node ${installed}。`)
    ?? replaceMatch(source, /^(\d+) V1 sessions were not imported by OpenCode\.$/, (count) => `OpenCode 未导入 ${count} 个 V1 会话。`)
    ?? replaceMatch(source, /^Pi requires Node ([^ ]+) or newer, but its effective interpreter version could not be verified\.$/, (minimum) => `Pi 需要 Node ${minimum} 或更高版本，但无法验证实际解释器版本。`)
    ?? replaceMatch(source, /^Pi effective Node ([^ ]+) satisfies the installed distribution floor\.$/, (installed) => `Pi 的实际 Node ${installed} 满足已安装发行版的最低要求。`)
    ?? replaceMatch(source, /^No (.*) managed-start failure is recorded\.$/, (name) => `没有记录 ${name} 的托管启动失败。`)
    ?? replaceMatch(source, /^The last managed (.*) start failed\.$/, (name) => `上次托管启动 ${name} 失败。`)
    ?? replaceMatch(source, /^(.*) is readable\.$/, (label) => `${zhLabel(label)}可读。`)
    ?? replaceMatch(source, /^(.*) is not present\.$/, (label) => `${zhLabel(label)}不存在。`)
    ?? replaceMatch(source, /^(.*) is unreadable or has an unexpected file type\.$/, (label) => `${zhLabel(label)}不可读或文件类型异常。`)
    ?? replaceMatch(source, /^The configured broker service cannot be inspected because (.*) is unavailable\.$/, (manager) => `${manager} 不可用，因此无法检查已配置的 broker 服务。`)
    ?? replaceMatch(source, /^Restore (.*) or switch explicitly to foreground mode\.$/, (manager) => `请恢复 ${manager}，或明确切换到前台模式。`)
    ?? replaceMatch(source, /^Reconcile the receipt-owned (.*) service files\.$/, (provider) => `请修复收据证明归属的 ${provider} 服务文件。`)
    ?? replaceMatch(source, /^The package-owned cosyncing skill is present in the (.*) discovery root\.$/, (target) => `软件包自有的 cosyncing skill 已存在于 ${target} 发现根目录。`)
    ?? replaceMatch(source, /^The (.*) cosyncing skill is an older packaged version; setup or repair will refresh it to this build's version\.$/, (target) => `${target} cosyncing skill 是较旧的发行包版本；setup 或 repair 会将其更新到当前构建版本。`)
    ?? replaceMatch(source, /^The requested (.*) cosyncing skill is missing( and lacks a matching receipt)?\.$/, (target, noReceipt) => `缺少所请求的 ${target} cosyncing skill${noReceipt ? '，且没有匹配的收据' : ''}。`)
    ?? replaceMatch(source, /^The (.*) cosyncing skill is modified, unsafe, or lacks matching ownership evidence\.$/, (target) => `${target} cosyncing skill 已被修改、不安全或缺少匹配的归属证据。`)
    ?? replaceMatch(source, /^The last setup run failed while applying ([^:]+): (.*)$/, (action, detail) => `上次 setup 在应用 ${action} 时失败：${detail}`)
    ?? replaceMatch(source, /^The last setup run failed while in the ([^ ]+) stage: (.*)$/, (stage, detail) => `上次 setup 在 ${stage} 阶段失败：${detail}`)
    ?? replaceMatch(source, /^The last update failed during ([^:]+): (.*)$/, (stage, detail) => `上次更新在 ${stage} 阶段失败：${detail}`)
    ?? replaceMatch(source, /^(.*) does not provide setup diagnosis\.$/, (name) => `${name} 未提供 setup 诊断。`)
    ?? replaceMatch(source, /^(.*) diagnosis failed safely\.$/, (name) => `${name} 诊断已安全失败。`)
    ?? replaceMatch(source, /^(.*) is registered in the running broker and can create sessions\.$/, (name) => `${name} 已在运行中的 broker 注册，并且可以创建会话。`)
    ?? replaceMatch(source, /^(.*) is registered without a session-creation surface\.$/, (name) => `${name} 已注册，但不提供会话创建接口。`)
    ?? replaceMatch(source, /^(.*) is registered in the running broker, but creation readiness was not reported\.$/, (name) => `${name} 已在运行中的 broker 注册，但未报告创建会话的就绪状态。`)
    ?? replaceMatch(source, /^(.*) is installed and registered, but the durable service PATH is stale\.$/, (name) => `${name} 已安装并注册，但持久服务 PATH 已过期。`)
    ?? replaceMatch(source, /^(.*) has a current durable service PATH, but its runtime or shared server is unavailable\.$/, (name) => `${name} 的持久服务 PATH 正确，但其运行时或共享服务器不可用。`)
    ?? replaceMatch(source, /^(.*) is installed in this shell and registered, but the running broker cannot create sessions\.$/, (name) => `${name} 已在当前 shell 安装并注册，但运行中的 broker 无法创建会话。`)
    ?? replaceMatch(source, /^(.*) is registered, but its executable is not installed or not visible to the running broker\.$/, (name) => `${name} 已注册，但其可执行文件未安装或对运行中的 broker 不可见。`)
    ?? replaceMatch(source, /^Restart the broker-managed (.*) runtime or shared server; inspect `cosyncing logs` if it remains unavailable\.$/, (name) => `重启由 broker 管理的 ${name} 运行时或共享服务器；若仍不可用，请检查 \`cosyncing logs\`。`)
    ?? replaceMatch(
      source,
      /^Tokdash at (.*) does not report a version; the usage report needs ([^ ]+) or later\.$/,
      (endpoint, minimum) => `${endpoint} 上的 Tokdash 没有报告版本号；用量报告需要 ${minimum} 或更高版本。`,
    )
    ?? replaceMatch(
      source,
      /^Tokdash ([^ ]+) is older than ([^ ]+), which the usage report needs\.$/,
      (installed, minimum) => `Tokdash ${installed} 低于用量报告需要的 ${minimum}。`,
    )
    ?? replaceMatch(
      source,
      /^Tokdash ([^ ]+) meets the ([^ ]+) floor the usage report needs\.$/,
      (installed, minimum) => `Tokdash ${installed} 满足用量报告要求的最低版本 ${minimum}。`,
    );
  return dynamic;
}

function englishResultSummary(result: LifecycleCommandResult, _facts: UninstallRenderFacts): string {
  return result.summary || 'Command completed.';
}

function englishUpgradeProgress(event: UpgradeProgressEvent): string {
  const version = event.version ? ` ${event.version}` : '';
  switch (event.step) {
    case 'downloading': return `Downloading and verifying cosyncing${version}…`;
    case 'restarting': return `Switching the broker service to${version}…`;
    case 'verifying': return `Waiting for cosyncing${version} to answer…`;
    case 'still-starting': return `cosyncing${version} is listening and still starting (${event.elapsedSeconds ?? 0} s)…`;
    case 'refreshing-claude-mod': return 'Refreshing the cosyncing Claude mod…';
    case 'refreshing-bridges': return 'Refreshing the cosyncing Pi and omp bridges…';
    case 'checking-service': return 'Checking the broker service…';
    case 'starting-service': return 'The broker service is stopped; starting it…';
    case 'waiting-for-broker': return `Waiting for cosyncing${version} to answer…`;
    case 'checking-setup': return 'Checking whether setup has anything to refresh…';
  }
}

function zhUpgradeProgress(event: UpgradeProgressEvent): string {
  const version = event.version ? ` ${event.version}` : '';
  switch (event.step) {
    case 'downloading': return `正在下载并验证 cosyncing${version}…`;
    case 'restarting': return event.version ? `正在将 broker 服务切换到 ${event.version}…` : '正在切换 broker 服务…';
    case 'verifying': return `正在等待 cosyncing${version} 响应…`;
    case 'still-starting': return `cosyncing${version} 已在监听端口，仍在启动（${event.elapsedSeconds ?? 0} 秒）…`;
    case 'refreshing-claude-mod': return '正在更新 cosyncing 的 Claude mod…';
    case 'refreshing-bridges': return '正在更新 cosyncing 的 Pi 和 omp bridge…';
    case 'checking-service': return '正在检查 broker 服务…';
    case 'starting-service': return 'broker 服务已停止；正在启动…';
    case 'waiting-for-broker': return `正在等待 cosyncing${version} 响应…`;
    case 'checking-setup': return '正在检查 setup 是否有需要更新的内容…';
  }
}

/** One sentence (or run of sentences) of an update summary; a render that answers undefined is no match. */
type UpgradeTextRule = readonly [RegExp, (...parts: Array<string | undefined>) => string | undefined];

function exactRule(english: string, chinese: string): UpgradeTextRule {
  return [new RegExp(`^ ?${english.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), () => chinese];
}

const DESKTOP_SKIP_REASONS_ZH: Readonly<Record<string, string>> = Object.freeze({
  'its installation is missing': '其安装缺失',
  'its ownership record is invalid': '其归属记录无效',
  'its ownership record is unsafe': '其归属记录不安全',
  'its ownership record changed during the update': '其归属记录在更新期间发生了变化',
  'its executable differs from its ownership record': '其可执行文件与归属记录不一致',
  'its installation ownership or permissions could not be verified': '无法验证其安装的归属或权限',
  'its running state could not be determined': '无法确定它是否正在运行',
  'the older installation has no readable Flutter version metadata': '旧版安装没有可读取的 Flutter 版本元数据',
  'the older installation does not identify the cosyncing app': '无法确认旧版安装是 cosyncing 应用',
  'its installation could not be safely inspected': '无法安全地检查其安装',
});

const zhBridgeNames = (names: string | undefined): string => names === 'Pi and omp' ? 'Pi 和 omp' : names ?? '';

/** `left` then `right`, with the space kept after an ASCII word and dropped after Chinese punctuation. */
const zhJoin = (left: string, right: string): string => (/[\x21-\x7e]$/.test(left) ? `${left} ${right}` : `${left}${right}`);

/** What a failed download was fetching, as release-upgrade.ts and desktop-client.ts name it. */
function zhDownloadSubject(subject: string | undefined): string | undefined {
  if (subject === 'The cosyncing release') return 'cosyncing 发行版';
  if (subject === 'The paired web client') return '配套的网页客户端';
  if (subject === 'The desktop client') return '桌面客户端';
  const bun = /^The Bun (\S+) runtime this release needs$/.exec(subject ?? '');
  if (bun) return `此发行版所需的 Bun ${bun[1]} 运行时`;
  const release = /^cosyncing (\S+)$/.exec(subject ?? '');
  return release ? `cosyncing ${release[1]}` : undefined;
}

/**
 * One attempt of a failed download, in the shapes release-download.ts writes: the host, the system proxy
 * when one was used, and what happened. Hosts, proxy addresses, codes and statuses stay verbatim.
 */
function zhDownloadAttempt(text: string): string | undefined {
  const match = /^([^\s,;]+)(?:, through the system proxy ([^\s,;]+),)? (.+)$/.exec(text);
  if (!match) return undefined;
  const [, host, proxy, outcome] = match as unknown as [string, string, string | undefined, string];
  const who = proxy ? `${host}（通过系统代理 ${proxy}）` : host;
  let found: RegExpExecArray | null;
  if ((found = /^stopped sending data for (\d+) seconds?$/.exec(outcome))) return zhJoin(who, `连续 ${found[1]} 秒没有发送数据`);
  if ((found = /^did not finish the download within (\d+) minutes?$/.exec(outcome))) {
    return zhJoin(who, `未能在 ${found[1]} 分钟内完成下载`);
  }
  if ((found = /^could not be reached(?: \(([A-Za-z][A-Za-z0-9_]*)\))?$/.exec(outcome))) {
    return `${proxy ? `无法通过系统代理 ${proxy} 连接到 ${host}` : `无法连接到 ${host}`}${found[1] ? `（${found[1]}）` : ''}`;
  }
  if ((found = /^answered HTTP (\d{3})$/.exec(outcome))) return zhJoin(who, `返回了 HTTP ${found[1]}`);
  if (outcome === 'sent more data than the release allows') return zhJoin(who, '发送的数据超出了发行版允许的大小');
  if (outcome === 'sent a copy whose size does not match the signed release') return zhJoin(who, '发送的副本大小与已签名的发行版不一致');
  if (outcome === 'sent a copy whose checksum does not match the signed release') {
    return zhJoin(who, '发送的副本校验和与已签名的发行版不一致');
  }
  if ((found = /^did not provide a usable copy \(([a-z0-9-]+)\)$/.exec(outcome))) return zhJoin(who, `没有提供可用的副本（${found[1]}）`);
  return undefined;
}

/** "X could not be downloaded: A; B." with every attempt translated, or undefined when one is not. */
function zhDownloadFailure(subject: string | undefined, attempts: string | undefined): string | undefined {
  const what = zhDownloadSubject(subject);
  const parts = (attempts ?? '').split('; ').map(zhDownloadAttempt);
  if (!what || parts.length === 0 || parts.some((part) => part === undefined)) return undefined;
  return `${zhJoin(what, '无法下载')}：${parts.join('；')}。`;
}

/**
 * Every sentence the update transaction and its closing checks write for a person, in the order a summary
 * may use them. Versions and URLs are `\S+`, matched greedily so their own dots stay inside them; a path,
 * which may hold spaces, is matched lazily up to the fixed words that follow it.
 */
const UPGRADE_TEXT_ZH: readonly UpgradeTextRule[] = [
  // How the run ended.
  [/^ ?Upgraded cosyncing from (\S+) to (\S+)\./, (from, to) => `已将 cosyncing 从 ${from} 更新到 ${to}。`],
  [/^ ?cosyncing (\S+) is already current\./, (version) => `cosyncing ${version} 已是最新版本。`],
  exactRule('Upgrade was not confirmed.', '未确认更新。'),
  [/^ ?The desktop client is running from (.+?); quit it \(from its icon in the notification area if its window is closed\) and run cosy update again\./,
    (path) => `桌面客户端正在从 ${path} 运行；请退出它（如果窗口已关闭，请从通知区域的图标退出），然后重新运行 cosy update。`],
  exactRule('Run cosyncing setup before upgrading.', '请先运行 cosyncing setup，然后再更新。'),
  exactRule('Upgrade applies only to an installed packaged build.', '更新只适用于已安装的打包构建。'),
  exactRule("A client-only update is installed by this machine's own updater, not by the broker upgrade path.",
    '仅更新客户端时，由本机自己的更新程序安装，而不是通过 broker 的更新流程。'),
  exactRule('The Bun runtime that must execute cosyncing could not be resolved; run cosyncing doctor.',
    '无法找到运行 cosyncing 所需的 Bun 运行时；请运行 cosyncing doctor。'),
  exactRule('The installed binary receipt is missing or unsafe.', '已安装程序的收据缺失或不安全。'),
  exactRule('The installed binary differs from its ownership receipt; run cosyncing repair.',
    '已安装的程序与其归属收据不一致；请运行 cosyncing repair。'),
  exactRule('The installed binary receipt changed during recovery; repair is required.',
    '恢复期间已安装程序的收据发生了变化；需要运行 repair。'),
  exactRule('Another installation mutation is active or the lock is unsafe.', '另一个安装变更正在进行，或安装锁不安全。'),
  exactRule('An interrupted upgrade needs manual recovery; the journal was preserved.', '一次中断的更新需要手动恢复；恢复日志已保留。'),
  exactRule('This build has no trusted release channel metadata.', '此构建没有可信的发布渠道元数据。'),
  exactRule('The release was unavailable or failed verification; the installed binary was not changed.',
    '发行版不可用或未通过验证；已安装的程序未被更改。'),
  // A download that failed: each host tried and why, what stayed as it was, and the proxy hint. Hosts hold
  // dots, so the sentence ends at the first dot followed by a space (or the end).
  [/^ ?(cosyncing \S+|The cosyncing release|The paired web client|The Bun \S+ runtime this release needs|The desktop client) could not be downloaded: (.+?)\.(?= |$)/,
    zhDownloadFailure],
  exactRule('The installed version was not changed.', '已安装的版本未被更改。'),
  exactRule('Nothing was changed.', '未做任何更改。'),
  exactRule('The previous client was left unchanged.', '先前的客户端保持不变。'),
  exactRule(RELEASE_DOWNLOAD_PROXY_HINT, '如果此网络需要代理，请设置 HTTPS_PROXY，或在 Windows 上开启系统代理，然后重新运行 cosy update。'),
  [/^ ?The Bun (\S+) runtime this release needs could not be downloaded, verified or run here; nothing was changed\./,
    (version) => `此发行版所需的 Bun ${version} 运行时无法在本机下载、验证或运行；未做任何更改。`],
  exactRule('The candidate failed its offline self-check; the installed binary was not changed.',
    '新版本未通过离线自检；已安装的程序未被更改。'),
  [/^ ?The service file "(.+?)" could not be safely updated\. Run cosy setup to reconcile it\./,
    (file) => `无法安全地更新服务文件“${file}”。请运行 cosy setup 进行修复。`],
  exactRule('The service environment could not be safely updated. Run cosy setup to reconcile it.',
    '无法安全地更新服务环境。请运行 cosy setup 进行修复。'),
  exactRule('The paired web client failed verification or could not be installed; the installed build was not changed.',
    '配套的网页客户端未通过验证或无法安装；已安装的构建未被更改。'),
  exactRule('The service state could not be inspected; the installed build was not changed.',
    '无法检查服务状态；已安装的构建未被更改。'),
  exactRule('The reviewed update is no longer authorized. The installed build was not changed.',
    '已审核的更新不再获得授权。已安装的构建未被更改。'),
  exactRule('The reviewed preparation could not be used. The installed build was not changed.',
    '无法使用已审核的准备结果。已安装的构建未被更改。'),
  exactRule('Upgrade was interrupted; the durable journal will restore the previous release on the next run.',
    '更新被中断；下次运行时，恢复日志会恢复先前的发行版。'),
  [/^ ?Previous release (\S+) was restored( and is answering)?\./,
    (version, answering) => `已恢复先前的发行版 ${version}${answering ? '，并且它已有响应' : ''}。`],
  exactRule('Upgrade rollback is incomplete; preserve the journal and previous binary for recovery.',
    '更新回滚未完成；请保留恢复日志和先前的程序，以便恢复。'),
  // Which way the wait for a just-started broker ran out (installation/broker-readiness.ts). A failure
  // summary embeds them after its own error detail and stays English as a whole; these cover the sentences.
  [/^ ?cosyncing (\S+) did not open port (\d+) within (\d+) s\./,
    (version, port, seconds) => `cosyncing ${version} 未在 ${seconds} 秒内打开端口 ${port}。`],
  [/^ ?cosyncing (\S+) opened port (\d+) but did not answer (\/\S+) within (\d+) s\./,
    (version, port, endpoint, seconds) => `cosyncing ${version} 已打开端口 ${port}，但未在 ${seconds} 秒内响应 ${endpoint}。`],
  [/^ ?cosyncing (\S+) stopped listening on port (\d+) after (\d+) s\./,
    (version, port, seconds) => `cosyncing ${version} 在 ${seconds} 秒后停止监听端口 ${port}。`],

  // The desktop client.
  exactRule('Desktop client: no installer-owned record; no client was changed.', '桌面客户端：没有安装程序的归属记录；未更改任何客户端。'),
  exactRule('Desktop client: this release has no archive for this host; the recorded client was left unchanged.',
    '桌面客户端：此发行版没有适用于本机的安装包；已记录的客户端保持不变。'),
  exactRule('Desktop client: not part of this operation, so nothing here was inspected or replaced.',
    '桌面客户端：不在本次操作范围内，因此未检查或替换任何内容。'),
  exactRule('The legacy desktop client is newer than this release; it was left unchanged and no ownership record was written.',
    '旧版桌面客户端比此发行版更新；它保持不变，也没有写入归属记录。'),
  exactRule('The legacy desktop client already has this version; it was left unchanged and no ownership record was written.',
    '旧版桌面客户端已是此版本；它保持不变，也没有写入归属记录。'),
  exactRule('The installer-owned desktop client is current.', '安装程序管理的桌面客户端已是最新版本。'),
  [/^ ?Updated the installer-owned desktop client to (\S+); open it again to connect\./,
    (version) => `已将安装程序管理的桌面客户端更新到 ${version}；请重新打开它以连接。`],
  exactRule('An inert previous-client directory remains for cleanup.', '一个已停用的旧客户端目录仍待清理。'),
  exactRule('The desktop client ownership record changed during the update; rerun the signed all-in-one installer to restore it.',
    '更新期间桌面客户端的归属记录发生了变化；请重新运行已签名的一体化安装程序来恢复它。'),
  [/^ ?Desktop client update failed \(([a-z0-9-]+)\); the previous client was preserved or restored\./,
    (code) => `桌面客户端更新失败（${code}）；先前的客户端已保留或已恢复。`],
  [/^ ?Desktop client restoration needs manual recovery from (.+?)\.(?= The broker remains current\.)/,
    (path) => `桌面客户端需要从 ${path} 手动恢复。`],
  exactRule('The previous desktop client was restored, but client-receipt could not be restored; rerun the signed all-in-one installer to restore its ownership record.',
    '先前的桌面客户端已恢复，但无法恢复 client-receipt；请重新运行已签名的一体化安装程序来恢复其归属记录。'),
  exactRule('The broker remains current.', 'broker 仍为最新版本。'),
  [/^ ?Desktop client skipped because (.+?); no client was changed\./,
    (reason) => reason && DESKTOP_SKIP_REASONS_ZH[reason]
      ? `已跳过桌面客户端，因为${DESKTOP_SKIP_REASONS_ZH[reason]}；未更改任何客户端。` : undefined],
  exactRule('Close the client and run cosy update again.', '请关闭客户端，然后重新运行 cosy update。'),
  exactRule('Rerun the signed all-in-one installer to restore the desktop installation and its ownership record.',
    '请重新运行已签名的一体化安装程序，以恢复桌面安装及其归属记录。'),
  exactRule('If you removed it on purpose, delete client-receipt.', '如果是你有意删除的，请删除 client-receipt。'),

  // The Claude mod, the Pi and omp bridges, and the macOS desktop update helper.
  exactRule('The cosyncing Claude mod could not be reconciled; run cosy doctor, then cosy setup.',
    '无法同步 cosyncing 的 Claude mod；请运行 cosy doctor，然后运行 cosy setup。'),
  [/^ ?The cosyncing Claude mod was (installed|refreshed) to (\S+)\./,
    (how, version) => how === 'installed'
      ? `已安装 cosyncing 的 Claude mod ${version}。` : `cosyncing 的 Claude mod 已更新到 ${version}。`],
  exactRule('The cosyncing Claude mod is current.', 'cosyncing 的 Claude mod 已是最新版本。'),
  exactRule('The cosyncing Claude mod is switched off in Claude and was left alone.', 'cosyncing 的 Claude mod 在 Claude 中已关闭，因此未改动。'),
  exactRule('The cosyncing Claude mod was left alone.', 'cosyncing 的 Claude mod 未改动。'),
  exactRule('Run cosy doctor for details.', '详情请运行 cosy doctor。'),
  [/^ ?The cosyncing (Pi and omp|Pi|omp) bridge(?:s were| was) refreshed to (\S+); restart or \/reload open (?:Pi and omp|Pi|omp) terminals to load (?:them|it)\./,
    (names, version) => `cosyncing 的 ${zhBridgeNames(names)} bridge 已更新到 ${version}；请重启已打开的 ${zhBridgeNames(names)} 终端，或在其中运行 /reload 来加载新版本。`],
  exactRule('The macOS desktop update helper could not be refreshed; cosy update still updates the desktop app.',
    '无法更新 macOS 桌面更新助手；cosy update 仍会更新桌面应用。'),

  // The broker check that closes the run.
  [/^ ?cosyncing (\S+) is running and answering(?: at (\S+))?\./,
    (version, url) => url ? `cosyncing ${version} 正在运行，并在 ${url} 响应。` : `cosyncing ${version} 正在运行并有响应。`],
  exactRule('The broker service state could not be read; run cosyncing status.', '无法读取 broker 服务状态；请运行 cosyncing status。'),
  [/^ ?The broker service is running, but cosyncing (\S+) did not answer(?: at (\S+))?; run cosyncing logs\./,
    (version, url) => `broker 服务正在运行，但 cosyncing ${version} 没有${url ? `在 ${url} ` : ''}响应；请运行 cosyncing logs。`],
  exactRule('The broker service is disabled, so it was left stopped; run cosyncing start to start it.',
    'broker 服务已被禁用，因此保持停止状态；请运行 cosyncing start 启动它。'),
  exactRule('The broker service is stopped and was not started.', 'broker 服务已停止，且未被启动。'),
  exactRule('The broker service is stopped and could not be started; run cosyncing logs.', 'broker 服务已停止，且无法启动；请运行 cosyncing logs。'),
  [/^ ?The broker service was stopped, so it was started: cosyncing (\S+) is answering(?: at (\S+))?\./,
    (version, url) => `broker 服务之前已停止，因此已将其启动：cosyncing ${version} ${url ? `正在 ${url} 响应` : '已有响应'}。`],
  [/^ ?The broker service was started, but cosyncing (\S+) did not answer(?: at (\S+))?; run cosyncing logs\./,
    (version, url) => `broker 服务已启动，但 cosyncing ${version} 没有${url ? `在 ${url} ` : ''}响应；请运行 cosyncing logs。`],
];

/**
 * Translate an update summary sentence by sentence, or answer undefined when any of it is unknown.
 *
 * All or nothing, so a line is never half Chinese. Matched against the English rather than rebuilt from the
 * result's fields because the fields do not say which sentences the English included: the Claude mod's, for
 * one, is written only when the mod was requested. Text an update embeds from elsewhere -- a failure's own
 * detail, a schema problem list -- is unknown here and leaves its summary in English, specifics intact.
 */
export function translateUpgradeTextToChinese(source: string): string | undefined {
  let rest = source;
  let translated = '';
  while (rest.length > 0) {
    let next: { length: number; text: string } | undefined;
    for (const [pattern, render] of UPGRADE_TEXT_ZH) {
      const found = pattern.exec(rest);
      const text = found && found[0].length > 0 ? render(...found.slice(1)) : undefined;
      if (found && text !== undefined) { next = { length: found[0].length, text }; break; }
    }
    if (!next) return undefined;
    translated += next.text;
    rest = rest.slice(next.length);
  }
  return translated || undefined;
}

const en: CliMessages = {
  doctor: {
    title: (product) => `${product} doctor`,
    sectionTitle: (section) => section.title,
    mark: { pass: 'ok', warn: 'warning', fail: 'error', skip: 'info' },
    checkSummary: (check) => check.summary,
    fixLabel: 'Fix:',
    remediation: (check) => check.remediation?.message ?? '',
    totals: (summary) => `Summary: ${summary.pass} passed, ${summary.warn} warnings, ${summary.fail} failed, ${summary.skip} skipped.`,
    internalFailureSummary: 'Doctor could not complete its read-only inspection.',
  },
  status: {
    headline: (report, paint) => `${PRODUCT_IDENTITY.productName} ${report.version}: ${report.ok
      ? paint('pass', 'ready')
      : paint('fail', 'attention required')}`,
    installation: (report, paint) => `Installation: ${report.installation.committed
      ? paint('pass', 'committed')
      : paint('fail', report.installation.detailCode)}`,
    service: (report, paint) => `Service: ${report.service.mode} / ${paint(serviceStateTone(report.service.active), report.service.active)} / ${paint(serviceStateTone(report.service.enabled), report.service.enabled)}`,
    listener: (report, paint) => `Broker listener: ${report.listener.url} / loopback only / ${report.listener.ready
      ? paint('pass', 'ready')
      : paint('fail', 'unreachable')}`,
    connectivity: () => 'Connectivity: managed externally by the operator',
    agents: (report, paint) => `Agents (registered): ${report.agentsRead === null
      ? paint(rosterReadTone(null), 'broker unavailable')
      : report.agentsRead === 'busy'
        ? paint(rosterReadTone('busy'), `broker busy, still checking agents; run ${PRODUCT_IDENTITY.primaryBinary} status again shortly`)
      : report.agentsRead === 'unreadable'
        ? paint(rosterReadTone('unreadable'), `broker answered but the agent roster could not be read; run ${PRODUCT_IDENTITY.primaryBinary} logs`)
        : report.agents.length ? report.agents.map((agent) => {
      const readiness = agent.supportsCreateSession === false
        ? 'observe only'
        : agent.canCreateSession === true
        ? paint('pass', 'create ready')
        : agent.canCreateSession === false ? paint('warn', 'create unavailable') : 'create unknown';
      const sync = agent.syncEnabled === undefined ? '' : `; sync ${agent.syncEnabled ? 'enabled' : 'disabled'}`;
      return `${agent.displayName ?? agent.id} [${readiness}${sync}]`;
    }).join(', ') : 'none'}${report.agentsRead === 'ok' && report.agents.some((agent) =>
      agent.supportsCreateSession !== false && agent.canCreateSession === false)
      ? `; run ${PRODUCT_IDENTITY.primaryBinary} doctor for creation setup guidance`
      : ''}`,
    // "unreadable" is never folded into "broker unavailable": the broker answered, and telling the
    // operator it is unavailable sends them to restart a service that is running correctly. "busy" is kept
    // apart for the same reason: the broker held the read past its deadline because it is still working.
    //
    // It points at `logs`, not at `doctor`. Doctor reads fixed-size documents; nothing it does looks
    // at the roster, so it would report a healthy broker and leave this line unexplained. The broker's
    // own log covers the request that produced the response, which is where the answer actually is.
    sessions: (report, paint) => `Sessions: ${paint(rosterReadTone(report.sessions), report.sessions === null
      ? 'broker unavailable'
      : report.sessions === 'busy'
        ? `broker busy, still loading sessions; run ${PRODUCT_IDENTITY.primaryBinary} status again shortly`
      : report.sessions === 'unreadable'
        ? `broker answered but the roster could not be read; run ${PRODUCT_IDENTITY.primaryBinary} logs`
        : `${report.sessions.active} active / ${report.sessions.total} total`)}`,
    updates: (report, paint) => `Updates: ${report.updates === null || report.updates === 'unreadable' || report.updates === 'busy'
      ? paint(rosterReadTone(report.updates), report.updates === null
        ? 'broker unavailable'
        : report.updates === 'busy'
          ? `broker busy, still checking updates; run ${PRODUCT_IDENTITY.primaryBinary} status again shortly`
          : `broker answered but the update list could not be read; run ${PRODUCT_IDENTITY.primaryBinary} doctor`)
      : paint(report.updates.pending > 0 ? 'warn' : undefined, `${report.updates.pending} pending`)}`,
    fix: (detailCodes, paint) => `Fix: ${paint('fail', detailCodes.join(', '))}; run ${PRODUCT_IDENTITY.primaryBinary} doctor.`,
  },
  uninstall: {
    planTitle: (count) => `Uninstall plan (${count} owned actions):`,
    noExternalResources: '  - no external resources',
    beforeConfirm: 'Before you confirm:',
    advisory: (item) => item.summary,
    purgeRoots: 'Purge roots:',
    confirmOwned: 'Remove only the listed owned integrations?',
    confirmLegacy: 'Remove only marker-matched repo-era Pi/Claude entries?',
    confirmPurge: 'Permanently delete both listed durable roots, including prompts, peers, keys, and artifacts?',
    resultSummary: englishResultSummary,
  },
  update: {
    confirm: 'Download, verify, switch, and health-check the next signed cosyncing release?',
    progress: englishUpgradeProgress,
    summary: (english) => english,
    setupRecommended: 'Setup recommended: this update left these out of date.',
    setupItem: (summary, command, paint) => `${summary}${command ? ` Run ${paint('warn', command)}.` : ''}`,
    runningClient: (path, previous) => previous === 'force-quit'
      ? `The desktop client is still running from ${path} after force quit.`
      : previous === 'retry'
        ? `The desktop client is still running from ${path}.`
        : `The desktop client is running from ${path}, and it cannot be replaced while it runs.`,
    retryLabel: 'Retry',
    retryHint: 'after quitting it (from its icon in the notification area if its window is closed)',
    forceQuitLabel: 'Force quit the desktop client',
    forceQuitHint: 'ends it immediately',
    cancelLabel: 'Cancel',
    standaloneCopy: (root) => `Desktop client: the copy downloaded to ${root} is updated from its own Updates screen; cosy update does not replace it.`,
  },
};

export const ZH_STATUS_VALUES = Object.freeze({
  ready: '就绪',
  foreground: '前台',
  systemd: 'systemd',
  launchd: 'launchd',
  'task-scheduler': '任务计划程序',
  unconfigured: '未配置',
  active: '运行中',
  inactive: '未运行',
  failed: '失败',
  transitioning: '切换中',
  enabled: '已启用',
  disabled: '已禁用',
  unknown: '未知',
  unreachable: '无法访问',
} satisfies Readonly<Record<CliStatusValue, string>>);

export function localizeCliStatusValue(value: CliStatusValue, language: SetupLanguage): string {
  return language === 'zh-Hans' ? ZH_STATUS_VALUES[value] : value;
}

function zhUninstallAdvisory(item: UninstallPlan['advisories'][number]): string {
  switch (item.detailCode) {
    case 'codex-daemon-preserved':
      return 'Codex CLI 不可用，因此无法停止由 cosyncing 启动的 app-server daemon；该进程会继续运行，现有会话仍可通过 `codex resume` 恢复。';
    case 'codex-daemon-sessions-disconnect': {
      return 'daemon 停止时会断开已同步的 Codex 会话；这些会话仍可通过 `codex resume` 恢复。';
    }
    case 'codex-daemon-replaced-preserved':
      return '无法证明正在运行的 Codex app-server daemon 就是 cosyncing 启动的实例；该进程会继续运行。';
    case 'codex-daemon-preexisting-preserved':
      return 'Codex app-server daemon 不是由 cosyncing 启动的，因此会继续运行。';
    case 'codex-daemon-not-running':
      return '由 cosyncing 启动的 Codex app-server daemon 已不再运行，无需停止。';
    case 'tokdash-command-missing-preserved':
      return 'PATH 中已没有 tokdash 命令，因此无法自动移除由 cosyncing 安装的 Tokdash 实例。';
    case 'opencode-serve-disconnect':
      return '停止自有服务也会停止由 broker 管理的 `opencode serve`，并断开已同步的 OpenCode 终端会话；重新打开 `opencode` 即可恢复。';
    case 'acquisition-package-preserved':
      return `将移除 ${PRODUCT_IDENTITY.primaryBinary} 状态目录中的已安装副本，但保留其来源软件包；请另行移除该软件包（例如 \`npm uninstall -g ${PRODUCT_IDENTITY.productName}\`），否则 \`${PRODUCT_IDENTITY.primaryBinary}\` 仍会留在 PATH 中。`;
    case 'pi-bridge-sessions-disconnect':
      return '移除 Pi bridge 会断开所有实时桥接会话与应用的连接，但终端会话本身不会中断。';
    case 'bun-runtime-override-preserved':
      return 'COSYNCING_BUN_BIN 指向的 Bun 运行时（位于状态目录的 runtime 文件夹中）会保留；它由你指定，需要时请自行移除。';
    case 'bun-runtime-in-use-preserved':
      return '状态目录 runtime 文件夹中正在运行此次卸载的 Bun 运行时会保留：Windows 无法删除正在运行的程序，请在命令结束后删除该文件夹。';
    case 'bun-runtimes-foreign-preserved':
      return '状态目录的 runtime 文件夹中还有并非 cosyncing 放置的内容，这些内容会保留。';
    default:
      return `卸载提示（${item.detailCode}）。`;
  }
}

/**
 * What an uninstall could not finish, said in Chinese. Built from the structured leftovers rather than
 * by translating the English sentence, so the commands stay byte-for-byte what has to be typed.
 */
function zhUninstallLeftovers(result: LifecycleCommandResult): string {
  const leftovers = result.claudeModLeftovers;
  if (!leftovers) return '';
  return ` 仍需手动处理：Claude 自己设置里 cosyncing Claude mod 的两项条目（${leftovers.detailCode}）。`
    + `请依次运行：${leftovers.commands.map((command) => `\`${command}\``).join('，然后 ')}。`;
}

function zhUninstallResult(result: LifecycleCommandResult, facts: UninstallRenderFacts): string {
  return zhUninstallResultBody(result, facts) + zhUninstallLeftovers(result);
}

function zhUninstallResultBody(result: LifecycleCommandResult, facts: UninstallRenderFacts): string {
  switch (result.detailCode) {
    case 'uninstall-confirmation-required': return '显示归属计划后，需要确认才能卸载。';
    case 'purge-data-confirmation-required': return '清除两个持久目录需要单独确认。';
    case 'legacy-integration-confirmation-required': return '移除旧版标记项需要单独确认。';
    case 'installation-lock-unavailable': return '另一个安装变更正在进行，或安装锁不安全。';
    case 'uninstall-plan-changed': return '确认后卸载状态发生变化；请检查并确认新计划。';
    case 'purge-data-incomplete': return '自有集成已移除，但有一个持久目录无法安全清除。';
    case 'uninstall-complete': {
      return (facts.purgeData
        ? '自有集成和两个已确认的持久目录均已移除。'
        : '自有集成已移除；持久状态和制品缓存已保留。')
        + (facts.acquisitionPackagePreserved
          ? ` \`${PRODUCT_IDENTITY.primaryBinary}\` 命令仍由其来源软件包提供；请另行移除该软件包（例如 \`npm uninstall -g ${PRODUCT_IDENTITY.productName}\`）。`
          : '');
    }
    default:
      if (result.status === 'cleanup-required') return '已保留被修改、未知或发生漂移的资源，需要继续清理。';
      return `命令已结束（${result.detailCode}）。`;
  }
}

const zhHans: CliMessages = {
  doctor: {
    title: (product) => `${product} 诊断`,
    sectionTitle: (section) => DOCTOR_SECTION_ZH[section.id],
    mark: { pass: '正常', warn: '警告', fail: '错误', skip: '信息' },
    checkSummary: (check) => translateDoctorTextToChinese(check.summary)
      ?? `检查 ${check.id} 返回 ${check.detailCode}。`,
    fixLabel: '处理：',
    remediation: (check) => translateDoctorTextToChinese(check.remediation?.message ?? '')
      ?? '请根据此检查的错误码处理。',
    totals: (summary) => `汇总：${summary.pass} 项通过，${summary.warn} 项警告，${summary.fail} 项失败，${summary.skip} 项跳过。`,
    internalFailureSummary: 'Doctor 无法完成只读检查。',
  },
  status: {
    headline: (report, paint) => `${PRODUCT_IDENTITY.productName} ${report.version}：${report.ok
      ? paint('pass', '就绪')
      : paint('fail', '需要处理')}`,
    installation: (report, paint) => `安装：${report.installation.committed
      ? paint('pass', '已提交')
      : paint('fail', report.installation.detailCode)}`,
    service: (report, paint) => `服务：${localizeCliStatusValue(report.service.mode, 'zh-Hans')} / ${paint(serviceStateTone(report.service.active), localizeCliStatusValue(report.service.active, 'zh-Hans'))} / ${paint(serviceStateTone(report.service.enabled), localizeCliStatusValue(report.service.enabled, 'zh-Hans'))}`,
    listener: (report, paint) => `Broker 监听：${report.listener.url} / 仅限回环 / ${report.listener.ready
      ? paint('pass', '就绪')
      : paint('fail', '无法连接')}`,
    connectivity: () => '连接：由操作者在 cosyncing 外部管理',
    agents: (report, paint) => `已注册智能体：${report.agentsRead === null
      ? paint(rosterReadTone(null), 'broker 不可用')
      : report.agentsRead === 'busy'
        ? paint(rosterReadTone('busy'), `broker 繁忙，仍在检查智能体；请稍后再次运行 ${PRODUCT_IDENTITY.primaryBinary} status`)
      : report.agentsRead === 'unreadable'
        ? paint(rosterReadTone('unreadable'), `broker 有响应，但智能体列表无法读取；请运行 ${PRODUCT_IDENTITY.primaryBinary} logs`)
        : report.agents.length ? report.agents.map((agent) => {
      const readiness = agent.supportsCreateSession === false
        ? '仅观察'
        : agent.canCreateSession === true
        ? paint('pass', '可创建会话')
        : agent.canCreateSession === false ? paint('warn', '无法创建会话') : '创建状态未知';
      const sync = agent.syncEnabled === undefined ? '' : `；同步${agent.syncEnabled ? '已启用' : '已禁用'}`;
      return `${agent.displayName ?? agent.id} [${readiness}${sync}]`;
    }).join(', ') : '无'}${report.agentsRead === 'ok' && report.agents.some((agent) =>
      agent.supportsCreateSession !== false && agent.canCreateSession === false)
      ? `；会话创建配置请运行 ${PRODUCT_IDENTITY.primaryBinary} doctor 检查`
      : ''}`,
    sessions: (report, paint) => `会话：${paint(rosterReadTone(report.sessions), report.sessions === null
      ? 'broker 不可用'
      : report.sessions === 'busy'
        ? `broker 繁忙，仍在加载会话；请稍后再次运行 ${PRODUCT_IDENTITY.primaryBinary} status`
      : report.sessions === 'unreadable'
        ? `broker 有响应，但会话列表无法读取；请运行 ${PRODUCT_IDENTITY.primaryBinary} logs`
        : `${report.sessions.active} 个活跃 / 共 ${report.sessions.total} 个`)}`,
    updates: (report, paint) => `更新：${report.updates === null || report.updates === 'unreadable' || report.updates === 'busy'
      ? paint(rosterReadTone(report.updates), report.updates === null
        ? 'broker 不可用'
        : report.updates === 'busy'
          ? `broker 繁忙，仍在检查更新；请稍后再次运行 ${PRODUCT_IDENTITY.primaryBinary} status`
          : `broker 有响应，但更新列表无法读取；请运行 ${PRODUCT_IDENTITY.primaryBinary} doctor`)
      : paint(report.updates.pending > 0 ? 'warn' : undefined, `${report.updates.pending} 个待处理`)}`,
    fix: (detailCodes, paint) => `处理：${paint('fail', detailCodes.join(', '))}；请运行 ${PRODUCT_IDENTITY.primaryBinary} doctor。`,
  },
  uninstall: {
    planTitle: (count) => `卸载计划（${count} 个自有操作）：`,
    noExternalResources: '  - 没有外部资源',
    beforeConfirm: '确认前请注意：',
    advisory: zhUninstallAdvisory,
    purgeRoots: '清除目录：',
    confirmOwned: '只移除以上列出的自有集成吗？',
    confirmLegacy: '只移除与标记匹配的旧版 Pi/Claude 项吗？',
    confirmPurge: '永久删除以上两个持久目录，包括提示词、对等设备、密钥和制品吗？',
    resultSummary: zhUninstallResult,
  },
  update: {
    confirm: '要下载、验证并切换到下一个已签名的 cosyncing 发行版，然后检查其运行状况吗？',
    progress: zhUpgradeProgress,
    summary: (english) => translateUpgradeTextToChinese(english) ?? english,
    setupRecommended: '建议运行 setup：此次更新后，以下内容已过期。',
    setupItem: (summary, command, paint) => {
      const translated = translateDoctorTextToChinese(summary);
      return `${translated ?? `${summary} `}${command ? `请运行 ${paint('warn', command)}。` : ''}`.trimEnd();
    },
    runningClient: (path, previous) => previous === 'force-quit'
      ? `强制退出后，桌面客户端仍在从 ${path} 运行。`
      : previous === 'retry'
        ? `桌面客户端仍在从 ${path} 运行。`
        : `桌面客户端正在从 ${path} 运行，运行期间无法替换。`,
    retryLabel: '重试',
    retryHint: '请先退出客户端（如果窗口已关闭，请从通知区域的图标退出）',
    forceQuitLabel: '强制退出桌面客户端',
    forceQuitHint: '立即结束客户端',
    cancelLabel: '取消',
    standaloneCopy: (root) => `桌面客户端：下载到 ${root} 的副本通过其自身的“更新”页面更新；cosy update 不会替换它。`,
  },
};

const CATALOG: Readonly<Record<SetupLanguage, CliMessages>> = Object.freeze({
  en,
  'zh-Hans': zhHans,
});

export function cliMessages(language: SetupLanguage | undefined): CliMessages {
  return CATALOG[language ?? DEFAULT_SETUP_LANGUAGE];
}

export function renderUninstallPlan(plan: UninstallPlan, language: SetupLanguage = 'en'): string {
  const text = cliMessages(language).uninstall;
  let output = `${text.planTitle(plan.actions.length)}\n${plan.actions.map((action) => `  - ${action.id}: ${action.target}`).join('\n') || text.noExternalResources}\n`;
  if (plan.advisories.length) {
    output += `${text.beforeConfirm}\n${plan.advisories.map((item) => `  - ${text.advisory(item)}`).join('\n')}\n`;
  }
  if (plan.purgeInventory.length) {
    output += `${text.purgeRoots}\n${plan.purgeInventory.map((item) => `  - ${item.path}`).join('\n')}\n`;
  }
  return output;
}

export function renderUninstallResult(
  result: LifecycleCommandResult,
  facts: UninstallRenderFacts,
  language: SetupLanguage = 'en',
): string {
  return cliMessages(language).uninstall.resultSummary(result, facts);
}
