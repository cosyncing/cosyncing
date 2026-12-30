#!/usr/bin/env bash
set -euo pipefail

workflow_dir='.github/workflows'
mode_file='.github/workflow-mode'
test -d "$workflow_dir"
test -f "$mode_file"
test "$(cat "$mode_file")" = 'public-hosted' || {
  echo 'ERROR: only the public-hosted workflow profile is supported.' >&2
  exit 1
}

if rg -n 'self-hosted' "$workflow_dir"; then
  echo 'ERROR: self-hosted runner found in the public workflow profile.' >&2
  exit 1
fi

if rg -n 'Ubuntu3[0]90|mac-[d]ev|howard-[w]in|p[i]5|/hom[e]/|/User[s]/|BROKER[_]ROOT|pull_request_target' "$workflow_dir"; then
  echo 'ERROR: personal runner, personal path, sibling checkout, or unsafe PR trigger found.' >&2
  exit 1
fi

expected_names='broker-release-gate.yml
broker-release-promote.yml
broker-release.yml
ci.yml
client-release-promote.yml
client-release.yml
nightly.yml
platform-runtime.yml
release-mirror.yml'
active_names="$(find "$workflow_dir" -maxdepth 1 -type f -name '*.yml' -printf '%f\n' | sort)"
test "$active_names" = "$expected_names" || {
  echo 'ERROR: the active workflow set differs from the reviewed public profile.' >&2
  diff -u <(printf '%s\n' "$expected_names") <(printf '%s\n' "$active_names") || true
  exit 1
}

matrix_rows() {
  awk '
    match($0, /^[ \t]*- runner:[ \t]*/) {
      value = substr($0, RSTART + RLENGTH)
      sub(/[ \t]+#.*$/, "", value)
      gsub(/^\047|\047$/, "", value)
      runner = value
      pending = 1
      next
    }
    pending && match($0, /^[ \t]*target:[ \t]*/) {
      target = substr($0, RSTART + RLENGTH)
      sub(/[ \t]+#.*$/, "", target)
      print target "\t" runner
      pending = 0
    }' "$1"
}

runner_is_compatible() {
  local allowed candidate
  case "$1" in
    linux-x64)    allowed='ubuntu-24.04 ubuntu-22.04 ubuntu-latest' ;;
    linux-arm64)  allowed='ubuntu-24.04-arm ubuntu-22.04-arm' ;;
    darwin-arm64) allowed='macos-15 macos-14 macos-latest' ;;
    *) return 1 ;;
  esac
  for candidate in $allowed; do
    [ "$candidate" = "$2" ] && return 0
  done
  return 1
}

for name in broker-release.yml broker-release-gate.yml broker-release-promote.yml; do
  while IFS="$(printf '\t')" read -r target runner; do
    [ -n "$target" ] || continue
    if ! runner_is_compatible "$target" "$runner"; then
      echo "ERROR: $name builds release target $target on incompatible runner $runner." >&2
      echo '       Native package evidence executes the artifact, so the runner must match the target.' >&2
      exit 1
    fi
  done < <(matrix_rows "$workflow_dir/$name")
done

if rg -n '^\s*uses:\s*[^#[:space:]]+@(v[0-9]+|main|master)\b' "$workflow_dir"; then
  echo 'ERROR: GitHub Action is not pinned to a full commit SHA.' >&2
  exit 1
fi

for workflow in "$workflow_dir"/*.yml; do
  rg -q '^permissions:' "$workflow"
done

# A folded YAML scalar can append the browser command to bun install's args.
# Check the parsed shell program so every acquisition call is actually executed.
ruby -r yaml -e '
  ARGV.each do |path|
    YAML.load_file(path).fetch("jobs").each_value do |job|
      job.fetch("steps", []).each do |step|
        command = step["run"].to_s
        next unless command.include?("bash scripts/ci/install-browser.sh")
        abort("ERROR: browser installer is not a shell command in #{path}") unless
          command.lines.any? { |line| line.strip == "bash scripts/ci/install-browser.sh" }
      end
    end
  end
' "$workflow_dir"/*.yml

# GitHub's Ubuntu image declares ANDROID_HOME but no longer guarantees that
# command-line tools are on PATH. Keep the runtime workflow rooted in the SDK
# installation so an image PATH change cannot skip the Android integration run.
platform_runtime="$workflow_dir/platform-runtime.yml"
for fragment in \
  'sdk_root="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-}}"' \
  'sdkmanager_path="$sdk_root/cmdline-tools/latest/bin/sdkmanager"' \
  'avdmanager_path="$sdk_root/cmdline-tools/latest/bin/avdmanager"' \
  'emulator_path="$sdk_root/emulator/emulator"' \
  'adb_path="$sdk_root/platform-tools/adb"'; do
  rg -Fq "$fragment" "$platform_runtime" || {
    echo "ERROR: platform-runtime.yml does not resolve Android tooling from the configured SDK root: $fragment" >&2
    exit 1
  }
done

# Signed GitHub publication is JavaScript-only. Native tests remain ephemeral in the PR gate.
for workflow in broker-release.yml broker-release-promote.yml; do
  if rg -n 'build-broker\.ts|--compile|native-package|COSYNCING_BINARY_RELEASE_LEGAL_APPROVED|output/native|cosyncing-linux-(x64|arm64)|cosyncing-darwin-arm64' "$workflow_dir/$workflow"; then
    echo "ERROR: $workflow must not build, stage, publish, or enable embedded-runtime brokers." >&2
    exit 1
  fi
  rg -q 'verify-promotion-assets\.ts' "$workflow_dir/$workflow"
  rg -q 'git merge-base --is-ancestor' "$workflow_dir/$workflow"
  rg -q 'test "\$GITHUB_REPOSITORY" = cosyncing/cosyncing' "$workflow_dir/$workflow"
done
rg -q 'needs: \[gate, javascript-package, web-package\]' "$workflow_dir/broker-release.yml"
rg -q 'verify-staging-assets\.ts output/staging' "$workflow_dir/broker-release.yml"
rg -Fq -- '--broker output/staging/cosyncing-app.js --bun "$(command -v bun)"' "$workflow_dir/broker-release.yml"
rg -Fq 'test "$(git rev-parse "client-v$VERSION^{commit}")" = "$(git rev-parse HEAD)"' "$workflow_dir/broker-release.yml"
rg -q 'environment: broker-release-candidate' "$workflow_dir/broker-release.yml"
rg -q 'environment: broker-production' "$workflow_dir/broker-release-promote.yml"
for fragment in \
  'ref: ${{ github.workflow_sha }}' \
  'test "$WORKFLOW_REF" = cosyncing/cosyncing/.github/workflows/broker-release-promote.yml@refs/heads/main' \
  'test "$(git rev-parse HEAD)" = "$WORKFLOW_SHA"' \
  'git show "$CANDIDATE_COMMIT:package.json"' \
  '--version "$CANDIDATE_VERSION" --commit "$CANDIDATE_COMMIT"'; do
  rg -Fq -- "$fragment" "$workflow_dir/broker-release-promote.yml" || {
    echo "ERROR: broker promotion must bind policy to the trusted workflow and identity to the candidate: $fragment" >&2
    exit 1
  }
done
if rg -n 'git (checkout|switch|reset)|ref:.*inputs\.tag' "$workflow_dir/broker-release-promote.yml"; then
  echo 'ERROR: broker promotion must never replace the trusted workflow checkout with candidate code.' >&2
  exit 1
fi
if rg -n 'build-broker|client:build|gh release upload' "$workflow_dir/broker-release-promote.yml"; then
  echo 'ERROR: broker promotion must not rebuild or replace accepted assets.' >&2
  exit 1
fi

# The download mirror copies a promoted release only after it verifies against the trusted checkout,
# and never changes the GitHub release it copies.
release_mirror="$workflow_dir/release-mirror.yml"
rg -q '^    environment: release-mirror$' "$release_mirror"
rg -Fq 'uses: ./.github/workflows/release-mirror.yml' "$workflow_dir/broker-release-promote.yml"
for fragment in \
  'ref: ${{ github.workflow_sha }}' \
  'test "$GITHUB_REPOSITORY" = cosyncing/cosyncing' \
  '.isPrerelease == false' \
  'cmp docs/release/release-public-key.txt output/mirror/release-key.pem' \
  'sha256sum --check --strict SHA256SUMS' \
  'verify-promotion-assets.ts output/mirror'; do
  rg -Fq -- "$fragment" "$release_mirror" || {
    echo "ERROR: the release mirror must copy only a verified stable release: $fragment" >&2
    exit 1
  }
done
if rg -n 'git (checkout|switch|reset)|ref:.*inputs\.tag|gh release (upload|create|edit|delete)' "$release_mirror"; then
  echo 'ERROR: the release mirror must not check out release code or change GitHub releases.' >&2
  exit 1
fi

# npm distribution ended at 0.6.6. Keep publication out of the active workflow set.
if rg -n '\bnpm (publish|stage publish)\b' "$workflow_dir"; then
  echo 'ERROR: npm publication is retired.' >&2
  exit 1
fi

# Client publication policy. Client packages never contain the broker, and
# unsigned macOS/Windows status must remain explicit in both asset names and
# release copy. Android is different: installable APKs require the protected
# long-lived project key and must fail closed instead of using Flutter's debug
# certificate.
client_workflow="$workflow_dir/client-release.yml"
client_promote="$workflow_dir/client-release-promote.yml"
rg -q "tags: \['client-v\*\.\*\.\*'\]" "$client_workflow"
rg -q 'bun run scripts/ci/aggregate-checks\.ts' "$client_workflow"
rg -q 'git merge-base --is-ancestor "\$GITHUB_SHA" origin/main' "$client_workflow"
rg -q 'environment: client-release-candidate' "$client_workflow"
for secret in \
  COSYNCING_ANDROID_KEYSTORE_B64 \
  COSYNCING_ANDROID_KEYSTORE_PASSWORD \
  COSYNCING_ANDROID_KEY_ALIAS \
  COSYNCING_ANDROID_KEY_PASSWORD; do
  rg -q "secrets\.${secret}" "$client_workflow" || {
    echo "ERROR: client release workflow is missing protected secret $secret." >&2
    exit 1
  }
done
rg -q "COSYNCING_REQUIRE_ANDROID_RELEASE_SIGNING: 'true'" "$client_workflow"
rg -q 'apksigner.*verify --verbose --print-certs' "$client_workflow"
rg -q 'scripts/client/extract-android-signer-digest\.sh' "$client_workflow"
rg -q 'docs/release/android-signing-certificate\.sha256' "$client_workflow"
rg -q 'actual_signer.*!=.*expected_signer' "$client_workflow"
rg -q 'macos-arm64-unsigned\.dmg' "$client_workflow"
rg -q 'windows-x64-unsigned\.zip' "$client_workflow"
if rg -n 'flutter build ios|client:build:.*ios|\.ipa\b' "$client_workflow"; then
  echo 'ERROR: iOS distribution is deferred until an Apple Developer Program membership exists.' >&2
  exit 1
fi
if rg -n 'build-broker\.ts|--compile|broker-v' "$client_workflow" "$client_promote"; then
  echo 'ERROR: client releases must not build or publish the native broker.' >&2
  exit 1
fi
rg -q '^    if: \$\{\{ inputs\.confirm == '\''PROMOTE'\'' \}\}$' "$client_promote" || {
  echo 'ERROR: stable client promotion must require typed PROMOTE confirmation.' >&2
  exit 1
}
rg -q '^    environment: client-production$' "$client_promote"
rg -q 'sha256sum --check SHA256SUMS' "$client_promote"
if rg -n 'flutter build|client:build|gh release upload' "$client_promote"; then
  echo 'ERROR: stable client promotion must not rebuild or replace candidate assets.' >&2
  exit 1
fi
rg -q -- '--prerelease=true --latest=false' "$client_workflow"
rg -q -- '--prerelease=false --latest' "$client_promote"
test "$(rg -c 'GH_REPO: \$\{\{ github\.repository \}\}' "$client_workflow")" = 1 || {
  echo 'ERROR: candidate publication must bind GitHub CLI to this repository.' >&2
  exit 1
}

# Broker reuse still has one full-check fallback. Clients prove complete coverage
# by combining isolated suite reports before any release writes.
test "$(rg -c 'bun run check$' "$workflow_dir/broker-release.yml")" = 1
rg -q 'client-check-evidence\.ts resolve' "$workflow_dir/broker-release.yml"
ruby -r yaml -e '
  jobs = YAML.load_file(ARGV[0]).fetch("jobs")
  require_control = ->(ok, message) { abort("ERROR: #{message}") unless ok }
  require_control.call(jobs.fetch("verify").fetch("needs") == "source", "release verification must follow source validation")
  require_control.call(jobs.fetch("gate").fetch("needs").sort == %w[source verify], "client gate must require every verification job")
  require_control.call(jobs.fetch("stage-verified").fetch("needs").sort == %w[android android-rehearsal gate harmonyos harmonyos-rehearsal linux macos windows], "verified retention must wait for verification and all builds")
  require_control.call(jobs.fetch("stage-verified").fetch("permissions").fetch("contents") == "read", "verified handoff must not write releases")
  require_control.call(jobs.fetch("prepare-draft").fetch("needs") == "stage-verified", "client draft writes must follow verified staging")
  require_control.call(jobs.fetch("publish-candidate").fetch("needs") == "prepare-draft", "client publication must follow guarded draft creation")
  %w[linux macos windows android harmonyos].each do |target|
    build = jobs.fetch(target)
    require_control.call(build.fetch("permissions").fetch("contents") == "read", "build jobs must not write releases")
    require_control.call(build.fetch("needs") == "source", "builds must overlap verification after source validation")
    commands = build.fetch("steps").map { |step| step["run"].to_s }.join("\n")
    require_control.call(!commands.match?(/gh release (upload|create|edit|delete)/), "build jobs must only stage workflow artifacts")
  end
  require_control.call(jobs.fetch("android").fetch("environment") == "client-release-candidate", "Android signing must remain protected")
  require_control.call(jobs.fetch("harmonyos").fetch("environment") == "client-release-candidate", "DevEco access must remain protected")
  require_control.call(jobs.fetch("verify").fetch("strategy").fetch("fail-fast") == false, "verification failures must preserve other suite diagnostics")
' "$client_workflow"

ruby -r yaml -e '
  jobs = YAML.load_file(ARGV[0]).fetch("jobs")
  control = ->(ok, message) { abort("ERROR: #{message}") unless ok }
  candidate = jobs.fetch("candidate")
  control.call(candidate.fetch("needs").sort == %w[gate javascript-package web-package], "broker assembly must wait for verification and both packages")
  control.call(candidate.fetch("environment") == "broker-release-candidate", "broker signing must remain protected")
  %w[javascript-package web-package].each do |name|
    build = jobs.fetch(name)
    control.call(!build.key?("environment") && !build.key?("needs"), "broker packaging must run during verification without a protected environment")
    control.call(build.fetch("permissions").fetch("contents") == "read", "broker packaging must have read-only repository access")
    text = build.to_yaml
    control.call(!text.include?("secrets.") && !text.match?(/gh release (upload|create|edit|delete)/), "broker packaging must only stage public workflow inputs")
    control.call(text.include?("actions/upload-artifact@"), "broker package outputs must be retained for guarded assembly")
  end
  control.call(jobs.values.count { |job| job["environment"] == "broker-release-candidate" } == 1, "only broker assembly may request candidate approval")
  commands = candidate.fetch("steps").map { |step| step["run"].to_s }.join("\n")
  control.call(commands.include?(%q[test "$RELEASE_KEY_ID" = "$(cat docs/release/release-key-id.txt)"]), "protected key ID must match committed package trust material")
' "$workflow_dir/broker-release.yml"
# CI runs every suite the manifest defines, each as its own job: a suite no job runs is a suite
# nothing tests.
for suite in $(bun run scripts/ci/run.ts --suites); do
  rg -q "^      - run: bun run check $suite\$|^          - suite: $suite\$" "$workflow_dir/ci.yml" || {
    echo "ERROR: ci.yml has no job that runs the $suite suite." >&2
    exit 1
  }
done

bun run scripts/ci/audit-release-matrix.ts

for workflow in ci.yml broker-release-gate.yml; do
  rg -Fq "format('{0}-{1}', github.event_name, github.sha)" "$workflow_dir/$workflow"
  rg -Fq "cancel-in-progress: \${{ github.event_name == 'pull_request' }}" "$workflow_dir/$workflow" || {
    echo 'ERROR: cancellation must preserve distinct main commits while superseding old PR revisions.' >&2
    exit 1
  }
done

if rg -n \
  'acceptance:broker-deterministic|rg[0-9]+:check|test:broker-release|bun run (client:check|contract:check|test:contract-revision-history|test:web-static-cache)' \
  "$workflow_dir"; then
  echo 'ERROR: workflow bypasses or duplicates the canonical verification graph.' >&2
  exit 1
fi

# Branch rulesets bind to check-run names, not the workflow/job display shown
# by the Actions UI. Keep the two aggregate jobs distinct so one passing
# workflow cannot satisfy both required checks and so the configured contexts
# actually exist.
test "$(rg -c '^    name: CI required$' "$workflow_dir/ci.yml")" = 1 || {
  echo 'ERROR: ci.yml must expose the unique check-run name CI required.' >&2
  exit 1
}
test "$(rg -c '^    name: Broker Release Gate required$' "$workflow_dir/broker-release-gate.yml")" = 1 || {
  echo 'ERROR: broker-release-gate.yml must expose the unique check-run name Broker Release Gate required.' >&2
  exit 1
}
if rg -n '^    name: required$' "$workflow_dir"; then
  echo 'ERROR: ambiguous required aggregate check-run name found.' >&2
  exit 1
fi

for workflow in ci.yml broker-release.yml client-release.yml; do
  hosted="$workflow_dir/$workflow"
  rg -q 'sudo apt-get install -y ripgrep' "$hosted" || {
    echo "ERROR: $hosted must install ripgrep for the policy suite." >&2
    exit 1
  }
  rg -q 'bash scripts/ci/install-browser\.sh' "$hosted" || {
    echo "ERROR: $hosted must use the pinned browser installer for the web suite." >&2
    exit 1
  }
done

ruby scripts/ci/tests/test-docs-only-policy.rb

echo 'PASS: the canonical public-hosted workflows satisfy runner, path, permission, release, and action-pin policy.'
