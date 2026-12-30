# Local data and predecessor upgrades

The Electron desktop app uses its own `cosyncing-desktop` profile. It can
import servers, settings, drafts and available sign-ins from the previous
Flutter desktop app while leaving that app's files in place. See
[connections and migration](../../apps/desktop/README.md#connections-and-migration).

The Flutter app uses the `cosyncing_client` identity. It leaves data belonging
to its own predecessor untouched.

The client stores its database and preferences in the platform application-data
location and credentials in platform secure storage. Artifact previews and
downloads use platform cache or user-selected destinations. The broker stores
runtime state under the current user's `.cosyncing` directory unless an
operator selects another supported location.

One kind of broker state lives outside that directory: a file you attach to a
prompt is staged in `<workspace>/.cosyncing/inbox`, because the agent has to be
able to read it from its own working directory. That is inside a git working
tree, so the broker collects it — hourly, oldest first, on the retention and
size limits in the [changelog](../CHANGELOG.md). It only sweeps inboxes it
staged into, only when both `.cosyncing` and `inbox` resolve to themselves, and
never a file a staged upload still points at.

No runtime database, cache, transcript, credential, trace, screenshot, or
generated output belongs in Git. The public-tree CI policy rejects these paths
and file types.

Future migrations must be forward-only, tested from the previously supported
release, and documented before a tag is created. Installer-owned JavaScript
brokers (`bootstrap-js`) use the signed manifest, isolated installer, health
check, and rollback process in the
[release documentation](../release/broker-release-signing.md). When a release
raises the minimum Bun version, the same transaction installs that release's
pinned Bun beside the current one and switches the service, launchers and
receipt to it; a rollback restores both
([details](../installation/script-install.md#when-a-release-needs-a-newer-bun)).
Legacy npm-owned installations (`bun-js`) require the installer’s explicit
[takeover confirmation](../installation/script-install.md#npm-installations)
before they can use the signed update channel.

`cosy update` also reconciles an installer-recorded desktop client from the
signed release manifest after the broker is healthy. Close the client before
updating. A failed client replacement restores the previous client while the
broker stays updated. A current broker can update an older recorded client
without restarting the service. Eligible older clients can be recognized at the
installer's exact destination using ownership, executable and Flutter version
metadata, with a new record committed only after replacement. Invalid client
ownership or an unknown running state skips the client without blocking the
broker update. Unrecognized clients stay unchanged; see the
[installer registration and upgrade instructions](../installation/script-install.md#updating-the-installer-owned-desktop-client).
