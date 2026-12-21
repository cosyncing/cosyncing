#!/usr/bin/env bash
# Provision Huawei's Linux x64 CLI on a fresh protected client release runner.
set -euo pipefail
umask 077
: "${RUNNER_TEMP:?GitHub hosted runner required}"
: "${GITHUB_ENV:?GitHub Actions environment required}"
: "${GITHUB_PATH:?GitHub Actions path required}"
: "${DEVECO_COMMAND_LINE_TOOLS_URL:?Set the protected Huawei Linux SDK download URL}"
root="$(mktemp -d "$RUNNER_TEMP/deveco.XXXXXXXX")"
# This URL can be temporary and authenticated. Keep it out of build logs,
# environment files, repository caches and all Flutter/plugin subprocesses.
curl --fail --silent --location --proto '=https' --max-time 900 \
  --output "$root/tools.zip" "$DEVECO_COMMAND_LINE_TOOLS_URL" || {
  echo 'Unable to download DevEco. Check the protected SDK URL and expiry.' >&2
  exit 1
}
unset DEVECO_COMMAND_LINE_TOOLS_URL
unzip -q "$root/tools.zip" -d "$root"
sdk="$(find "$root" -type d -path '*/sdk/default/openharmony' -print -quit)"
test -n "$sdk" || { echo 'Missing DevEco command line SDK' >&2; exit 1; }
sdk="${sdk%/default/openharmony}"
tools="${sdk%/sdk}"
if test -d "$tools/tool/node"; then tools="$tools/tool"; fi
for bin in node/bin/node hvigor/bin/hvigorw ohpm/bin/ohpm; do
  test -x "$tools/$bin" || { echo "Missing DevEco $bin" >&2; exit 1; }
  dirname "$tools/$bin" >> "$GITHUB_PATH"
done
echo "$sdk/default/openharmony/toolchains" >> "$GITHUB_PATH"
echo "DEVECO_SDK_HOME=$sdk" >> "$GITHUB_ENV"
echo "HOS_SDK_HOME=$sdk" >> "$GITHUB_ENV"
export PATH="$tools/node/bin:$tools/ohpm/bin:$PATH"
npm config set '@ohos:registry' https://repo.harmonyos.com/npm/
ohpm config set registry https://ohpm.openharmony.cn/ohpm/
