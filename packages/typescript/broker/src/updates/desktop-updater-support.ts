import type { DesktopClientHost } from './desktop-client-types.ts';
import type { BrokerServiceProvider } from '../runtime/service-boundary.ts';

/**
 * The installed broker bundle is the bundled client's helper, so a helper fix
 * reaches a host only through `cosy update`. 1.1.0: canonical Windows path
 * identity, sharing-violation retry around the swap, absolute System32 tar and
 * the relaunch environment. 1.2.0: an app that is still closing is waited for.
 * Releases require it through `minimumHelperVersion`.
 */
export const DESKTOP_UPDATE_HELPER_VERSION = '1.2.0';
export const DESKTOP_HELPER_RESOURCE_ID = 'desktop-update-helper';

/**
 * Signed feed enablement is separate from compiling the native adapter. Keep a
 * host absent until replacement, relaunch, failed-start recovery and tray exit
 * have been accepted on that host with this helper format. An empty list ships
 * the bootstrap helper and truthful download guidance, never a false promise.
 */
export const QUALIFIED_DESKTOP_UPDATER_HOSTS: readonly DesktopClientHost[] = [];

/**
 * The saved-data version (`schemaVersion` in app_database.dart) of the desktop apps that can update in
 * place. The app refuses to open data newer than itself, so a failed start is undone automatically only
 * for a release still at this version: after a release that raised it, the previous app would not start
 * either. Raise this only when `DESKTOP_UPDATE_HELPER_VERSION` also stops older apps from updating.
 */
export const IN_APP_UPDATE_SAVED_DATA_VERSION = 21;

/** Native providers require independent handoff, restart and rollback acceptance.
 * Windows uses the isolated signed-upgrade journey in the native Windows suite. */
export const QUALIFIED_BROKER_UPDATE_PROVIDERS: readonly BrokerServiceProvider[] = ['systemd', 'task-scheduler'];

/**
 * The standalone client updater (a downloaded ZIP, tar archive or DMG copy that
 * replaces itself) is a different engine from the bundled helper above: the
 * app stages the release and a pinned script swaps and relaunches it. A host
 * is added only once enrollment, replacement, relaunch, failed-start recovery
 * and every refusal have been accepted on real hardware for that host. Empty:
 * the signed manifest carries no `standaloneUpdater` key and every standalone
 * copy keeps download guidance.
 */
export const QUALIFIED_STANDALONE_CLIENT_HOSTS: readonly DesktopClientHost[] = [];
/** Format of the standalone helper scripts the client ships (apps/client/assets/updater). */
export const STANDALONE_CLIENT_HELPER_VERSION = '1.0.0';
export const STANDALONE_UPDATER_CAPABILITIES = ['replace', 'relaunch', 'rollback'] as const;

/**
 * The signed advertisement for standalone self-update.
 *
 * A top-level manifest key on purpose. `parseManifest` rebuilds the `updater`
 * block field by field before the canonical signature check, so a key added
 * inside `updater` (or a new capability string there) would fail signature
 * verification on every deployed broker. Unknown top-level keys stay in the
 * signed payload untouched; the installers' digest walk ignores this key
 * because it holds no `name` or `sha256`.
 */
export interface StandaloneUpdaterAdvertisement {
  schemaVersion: 1;
  minimumHelperVersion: string;
  hosts: Partial<Record<DesktopClientHost, { capabilities: Array<(typeof STANDALONE_UPDATER_CAPABILITIES)[number]> }>>;
}

/** The key to sign into a release for `hosts`, or nothing while no host is qualified. */
export function standaloneUpdaterAdvertisement(
  hosts: readonly DesktopClientHost[],
): StandaloneUpdaterAdvertisement | undefined {
  if (hosts.length === 0) return undefined;
  return {
    schemaVersion: 1,
    minimumHelperVersion: STANDALONE_CLIENT_HELPER_VERSION,
    hosts: Object.fromEntries(hosts.map((host) => [host, { capabilities: [...STANDALONE_UPDATER_CAPABILITIES] }])),
  };
}
