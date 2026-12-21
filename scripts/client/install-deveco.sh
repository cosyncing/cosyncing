#!/usr/bin/env bash
# Provision the Linux x64 tools on a disposable GitHub runner.
set -euo pipefail
umask 077
: "${RUNNER_TEMP:?GitHub hosted runner required}"
: "${GITHUB_ENV:?GitHub Actions environment required}"
: "${GITHUB_PATH:?GitHub Actions path required}"
test "${RUNNER_ENVIRONMENT:-}" = github-hosted
root="$(mktemp -d "$RUNNER_TEMP/deveco.XXXXXXXX")"
if [[ $# == 1 && $1 == --review && $GITHUB_EVENT_NAME == pull_request ]]; then
  # This third-party copy is only for unsigned review builds. Never fall
  # back to it on releases, or save it in a cache shared with other jobs.
  test -z "${DEVECO_COMMAND_LINE_TOOLS_URL:-}"
  repo="$root/volumes"
  revision=73941bbcbc9783fca65761de79dad738987dff12
  git init -q "$repo"
  git -C "$repo" remote add origin https://gitcode.com/rustzhang/harmonyos-sdk.git
  git -C "$repo" fetch --filter=blob:none --depth=1 --no-tags origin "$revision"
  # Fetch one volume at a time so a transient error only retries 99 MB.
  for index in {000..022}; do
    echo "Fetching DevEco 26.0.0.851 volume $index"
    for attempt in 1 2 3; do
      if git -C "$repo" cat-file blob "$revision:part-$index" > "$root/part"; then
        break
      fi
      if [[ $attempt == 3 ]]; then exit 1; fi
      sleep 5
    done
    cat "$root/part" >> "$root/tools.zip"
  done
  rm -rf -- "$repo" "$root/part"
elif [[ $# == 0 && $GITHUB_EVENT_NAME == push && $GITHUB_REF == refs/tags/client-v* ]]; then
  # Never persist an authenticated vendor URL or pass it to build tools.
  : "${DEVECO_COMMAND_LINE_TOOLS_URL:?Set the protected Huawei Linux SDK download URL}"
  curl --fail --silent --location --proto '=https' --max-time 900 \
    --output "$root/tools.zip" "$DEVECO_COMMAND_LINE_TOOLS_URL" || {
    echo 'Unable to download DevEco. Check the protected SDK URL and expiry.' >&2
    exit 1
  }
  unset DEVECO_COMMAND_LINE_TOOLS_URL
else
  echo 'Expected an isolated review job or a protected client tag.' >&2
  exit 1
fi
unzip -q "$root/tools.zip" -d "$root"
rm -- "$root/tools.zip"
sdk="$(find "$root" -type d -path '*/sdk/default/openharmony' -print -quit)"
test -n "$sdk" || { echo 'Missing DevEco command line SDK' >&2; exit 1; }
sdk="${sdk%/default/openharmony}"
tools="${sdk%/sdk}"
for bin in tool/node/bin/node hvigor/bin/hvigorw ohpm/bin/ohpm; do
  test -x "$tools/$bin" || { echo "Missing DevEco $bin" >&2; exit 1; }
  dirname "$tools/$bin" >> "$GITHUB_PATH"
done
echo "$sdk/default/openharmony/toolchains" >> "$GITHUB_PATH"
echo "NODE_HOME=$tools/tool/node" >> "$GITHUB_ENV"
echo "DEVECO_SDK_HOME=$sdk" >> "$GITHUB_ENV"
echo "HOS_SDK_HOME=$sdk" >> "$GITHUB_ENV"
export PATH="$tools/tool/node/bin:$tools/ohpm/bin:$PATH"
npm config set '@ohos:registry' https://repo.harmonyos.com/npm/
ohpm config set registry https://ohpm.openharmony.cn/ohpm/
