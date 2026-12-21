// Run from the repository root. Only the staged copy uses the CPF SDK/plugins.
import {
  copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync,
} from "node:fs";
import { basename, join, relative, resolve } from "node:path";

const mode = process.argv[2] ?? "prepare";
const nativeBuild = ["project", "hap", "app"].includes(mode);
const enablePush = mode === "project" && process.argv.includes("--push-probe");
if (!["prepare", "check", "project", "hap", "app"].includes(mode)) {
  throw new Error("Expected prepare, check, project, hap or app");
}
const output = resolve("output/harmonyos");
if (nativeBuild && !process.env.DEVECO_SDK_HOME && !process.env.HOS_SDK_HOME) {
  throw new Error("Set DEVECO_SDK_HOME to the DevEco SDK directory for a native build");
}
const sdk = resolve(process.env.HARMONY_FLUTTER_ROOT ?? join(output, "flutter"));
const flutter = join(sdk, "bin/flutter");
const sdkTag = "3.47.9+ohos-1.0.0-beta";
const sdkRevision = "0a858529a99121a450dc6f8b221c57f84f300bb8";
const sources = {
  packages: ["CPF-Flutter/flutter_packages", "8a71ebd8bd4c335ec268826b3feebf85b799e428"],
  paths: ["CPF-Flutter/flutter_packages", "d4e49daa0acbd0bc419d58b1da27d64d44fab54b"],
  plus: ["CPF-Flutter/flutter_plus_plugins", "54552932226b09c8ac1b84e61131b00ae72dd08f"],
  open: ["CPF-Flutter/fluttertpc_open_filex", "850a9abd0220316dc2bb45924315cb2304ff4ab6"],
  tz: ["CPF-Flutter/fluttertpc_flutter_timezone", "5a56684f24f53c92888626ed70ae66bd1aebb54e"],
  tts: ["CPF-Flutter/fluttertpc_flutter_tts", "8740859cf2da09904867f77ee09b4617d6ef881c"],
  speech: ["CPF-Flutter/fluttertpc_speech_to_text", "64b4711ada9af5839267a5f0f4e98f0479ade0e0"],
  notifications: ["CPF-Flutter/fluttertpc_flutter_local_notifications", "066488436711c263b57ca6f7ec95ce20f5b02fac"],
  pdf: ["oh-flutter/pdfrx", "19a566b79a6a0e3871f1649e6830256303acb4f0"],
  sqlite: ["CPF-Flutter/fluttertpc_sqlite3.dart", "d4e73fb0c777812398388372c412fb21b4310a6b"],
} as const;

function run(cmd: string[], cwd = process.cwd()) {
  const result = Bun.spawnSync(cmd, {
    cwd, stdout: "inherit", stderr: "inherit",
    env: { ...process.env, FLUTTER_ROOT: sdk, PATH: join(sdk, "bin") + ":" + process.env.PATH },
  });
  if (!result.success) throw new Error(`Failed to run ${cmd[0]} ${cmd[1]}`);
}

function checkout(dir: string, repo: string, revision: string, tag?: string) {
  if (!existsSync(join(dir, ".git"))) {
    mkdirSync(dir, { recursive: true });
    run(["git", "init", "-q"], dir);
    run(["git", "remote", "add", "origin", `https://gitcode.com/${repo}.git`], dir);
  }
  const head = Bun.spawnSync(["git", "rev-parse", "--verify", "HEAD"], { cwd: dir, stderr: "pipe" });
  if (!head.success) {
    const ref = tag ? `refs/tags/${tag}:refs/tags/${tag}` : revision;
    run(["git", "fetch", "--depth=1", "--no-tags", "origin", ref], dir);
    run(["git", "checkout", "-q", "--detach", revision], dir);
  } else if (head.stdout.toString().trim() !== revision) {
    throw new Error(`Unexpected ${repo} checkout in ${dir}, expected ${revision}`);
  }
}

mkdirSync(output, { recursive: true });
checkout(sdk, "CPF-Flutter/flutter_flutter", sdkRevision, sdkTag);
const stage = mkdtempSync(join(output, "stage-"));
const client = join(stage, "apps/client");
mkdirSync(client, { recursive: true });
// An OHOS project makes even pub get invoke Hvigor. Run the host checks
// independently of the native SDK and its package repositories.
for (const part of ["lib", "assets", "test", "integration_test", "l10n.yaml", "analysis_options.yaml",
  ...(nativeBuild ? ["ohos"] : []), "../../packages/dart", "../../contracts/generated/usage-report.sample.json"]) {
  cpSync(join("apps/client", part), join(client, part), {
    recursive: true,
    filter: (file) => ![".dart_tool", "build", "oh_modules", ".hvigor", "local.properties",
      "node_modules", ".idea", "signing"].includes(basename(file))
      && !/\.(p12|p7b|cer|csr|jks|keystore|hap|app)$/i.test(file),
  });
}
const lock = "apps/client/ohos/pubspec.lock";
copyFileSync(existsSync(lock) ? lock : "apps/client/pubspec.lock", join(client, "pubspec.lock"));
copyFileSync("apps/client/ohos/dart/local_notifications.dart.in",
  join(client, "lib/src/platform/notifications/web_notification_backend_native.dart"));
function plugin(key: keyof typeof sources, path = "") {
  const [repo, revision] = sources[key];
  const dir = join(output, "plugins", key + "-" + revision);
  checkout(dir, repo, revision);
  return relative(client, join(dir, path));
}

const dependencies: Record<string, string> = {
  path_provider_ohos: plugin("paths", "packages/path_provider/path_provider_ohos"),
  flutter_local_notifications: plugin("notifications", "flutter_local_notifications"),
};
for (const name of ["url_launcher", "video_player", "webview_flutter", "file_selector"]) {
  dependencies[name + "_ohos"] = plugin("packages", `packages/${name}/${name}_ohos`);
}
const overrides: Record<string, string> = {
  pigeon: plugin("packages", "packages/pigeon"),
  connectivity_plus: plugin("plus", "packages/connectivity_plus/connectivity_plus"),
  share_plus: plugin("plus", "packages/share_plus/share_plus"),
  open_filex: plugin("open"),
  flutter_timezone: plugin("tz"),
  flutter_tts: plugin("tts"),
  speech_to_text: plugin("speech", "speech_to_text"),
  flutter_local_notifications: plugin("notifications", "flutter_local_notifications"),
  sqlite3: plugin("sqlite"),
};
for (const name of ["pdfrx", "pdfrx_engine", "pdfium_flutter", "pdfium_dart"]) {
  overrides[name] = plugin("pdf", "packages/" + name);
}
let manifest = readFileSync("apps/client/pubspec.yaml", "utf8");
for (const [section, entries] of Object.entries({ dependencies, dependency_overrides: overrides })) {
  const header = "\n" + section + ":\n";
  if (!manifest.includes(header)) throw new Error(`Missing ${section} in client manifest`);
  manifest = manifest.replace(header, header + Object.entries(entries).map(([name, path]) =>
    `  ${name}:\n    path: ${path}\n`).join(""));
}
// The OHOS share adapter otherwise selects path_provider from a moving Git branch.
manifest = manifest.replace("\ndependency_overrides:\n", "\ndependency_overrides:\n  path_provider: 2.1.6\n");
writeFileSync(join(client, "pubspec.yaml"), manifest);
const version = /^version: (\d+\.\d+\.\d+)\+(\d+)$/m.exec(manifest);
if (!version) throw new Error("Missing client version and build number");
const versionCode = 1_000_000 + Number(version[2]);
if (nativeBuild) {
  if (enablePush) {
    const main = join(client, "ohos/entry/src/main");
    const modulePath = join(main, "module.json5");
    const config = JSON.parse(readFileSync(modulePath, "utf8"));
    config.module.abilities[0].skills.push({ actions: ["action.ohos.push.listener"] });
    writeFileSync(modulePath, JSON.stringify(config, null, 2));
    writeFileSync(join(main, "ets/entryability/PushConfig.ets"), "export const enablePush: boolean = true;\n");
  }
  const scope = join(client, "ohos/AppScope");
  const profile = join(scope, "app.json5");
  const app = JSON.parse(readFileSync(profile, "utf8"));
  app.app.versionName = version[1];
  app.app.versionCode = versionCode;
  writeFileSync(profile, JSON.stringify(app, null, 2));
  mkdirSync(join(scope, "resources/base/media"), { recursive: true });
  copyFileSync("apps/client/web/icons/pwa-icon-512.png", join(scope, "resources/base/media/app_icon.png"));
}
function invoke(...args: string[]) {
  run([flutter, "--no-version-check", ...args], client);
}
console.log("HarmonyOS project at", client);
invoke("pub", "get", ...(process.argv.includes("--offline") ? ["--offline"] : []));
invoke("gen-l10n");
if (mode === "prepare" && process.argv.includes("--update-lock")) {
  copyFileSync(join(client, "pubspec.lock"), lock);
} else if (readFileSync(join(client, "pubspec.lock"), "utf8") !== readFileSync(lock, "utf8")) {
  throw new Error("HarmonyOS dependencies changed. Run bun run client:build:harmonyos prepare --update-lock and review the diff.");
}
if (mode === "check") {
  invoke("analyze", "--no-pub", "--no-fatal-infos", "lib");
  invoke("test", "--no-pub", "test/features", "--name", "HarmonyOS |\\(ohos\\)");
} else if (mode === "app" || mode === "hap") {
  invoke("build", mode, "--release", "--no-pub", "--no-codesign", "--target-platform=ohos-arm64",
    "--build-name=" + version[1], "--build-number=" + versionCode, "--dart-define=COSYNCING_CLIENT_VERSION=" + version[1]);
  const artifacts = join(client, "build/ohos", mode);
  const files = readdirSync(artifacts).filter(file => file.endsWith("." + mode));
  if (files.length !== 1) throw new Error("Expected one HarmonyOS package");
  const dist = join(output, "dist");
  mkdirSync(dist, { recursive: true });
  const name = `cosyncing-${version[1]}-${versionCode}-harmonyos-arm64-unsigned.${mode}`;
  const packagePath = join(artifacts, files[0]);
  run(["python3", "scripts/client/inspect-harmonyos.py", packagePath, version[1], String(versionCode)]);
  copyFileSync(packagePath, join(dist, name));
  if (mode === "app") {
    copyFileSync(packagePath.replace(/\.app$/, ".hap"), join(dist, name.replace(/\.app$/, ".hap")));
  }
  console.log("Created", join(dist, name));
}
