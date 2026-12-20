/**
 * The in-app update surface over authenticated HTTP.
 *
 * The unit tests beside the module prove the planning and job rules against a signed fake
 * channel. This proves the parts that only exist once a request arrives: who is allowed to
 * ask at all, which of those answers a paired phone gets versus the owner, and that the
 * endpoint someone already deploys to keeps behaving exactly as it did.
 *
 * The fixture runs with no release channel configured, which is itself a case worth
 * pinning: a broker that cannot reach a signed channel must say so, and must never make
 * an update look available or committed because a route exists.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { atomicWriteJsonOwnerOnly } from '../../packages/typescript/broker/src/security/secure-files.ts';
import { atomicWriteOwnerOnly } from '../../packages/typescript/broker/src/security/secure-files.ts';
import { inspectInstallState, writeInstallState } from '../../packages/typescript/broker/src/installation/install-state.ts';
import { type BrokerClient } from '../harness/index.ts';
import { type InstalledBroker, startInstalledBroker } from '../harness/installed.ts';
import { pairDevice } from '../harness/pairing.ts';

/**
 * Plant a delegated commit the way a crashed updater leaves one.
 *
 * These records are what the process that was told to replace this broker would have written
 * before it died, which is the only honest way to ask a running broker what it does about them:
 * the updater is not coming back, the deadline question is about a machine state nobody here
 * caused, and the answer has to come from the files.
 */
function plantDelegatedJob(home: string, job: Record<string, unknown>): string {
  const jobId = String(job.jobId);
  atomicWriteJsonOwnerOnly(join(home, 'updates', 'jobs', `${jobId}.json`), job);
  return jobId;
}

/**
 * Plant a device's review and the job it bought, with the ownership record kept beside them.
 *
 * `principal` is written verbatim into both, so a record an older build wrote can be planted
 * exactly as that build wrote it. The review itself is still open; only its owner is in question.
 */
function plantPeerJob(home: string, principal: Record<string, unknown>, job: Record<string, unknown>): string {
  const jobId = String(job.jobId);
  atomicWriteJsonOwnerOnly(join(home, 'updates', 'plans', `${String(job.planId)}.json`), {
    schemaVersion: 1,
    plan: {
      schemaVersion: 1, planId: job.planId, releaseId: job.releaseId,
      installationId: job.installationId, installationGeneration: job.installationGeneration,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      components: [{ component: 'broker', from: {}, to: { version: '9.9.9' }, order: 0, impacts: [] }],
      order: ['broker'], requiredAcknowledgements: [], outstandingAcknowledgements: [], blockers: [],
      excluded: [], compatibility: null, updateManagementVersion: 1,
    },
    principal,
    acknowledged: [],
    fingerprint: 'planted',
    createdAt: job.createdAt,
  });
  atomicWriteJsonOwnerOnly(join(home, 'updates', 'authority', `${jobId}.json`),
    { schemaVersion: 1, jobId, principal, createdAt: job.createdAt });
  return plantDelegatedJob(home, job);
}

/** A prepared review, not yet committed, the way the store leaves one at `ready`. */
function readyJob(inventory: any, jobId: string, at: string): Record<string, unknown> {
  return {
    schemaVersion: 1,
    jobId,
    planId: `plan-for-${jobId}`,
    releaseId: 'rel-9.9.9+aaaaaaa',
    installationId: inventory.installationId,
    installationGeneration: inventory.installationGeneration,
    phase: 'ready',
    sequence: 3,
    createdAt: at,
    updatedAt: at,
    components: [{ component: 'broker', outcome: 'prepared', stage: 'verifying', detailCode: 'preparation-verified', actual: {} }],
    events: [{ at, phase: 'ready', detailCode: 'preparation-verified' }],
  };
}

const PLAN_BODY = {
  releaseId: 'rel-9.9.9+aaaaaaa',
  components: ['broker'],
  expected: { version: '0.0.0' },
};

describe('the update-management surface', () => {
  // Installed, not a bare source run: a peer credential only means "peer" once there is a
  // real owner credential beside it, and this surface is all about telling those apart.
  let installed: InstalledBroker;
  let owner: BrokerClient;

  beforeAll(async () => {
    const env: Record<string, string> = {};
    installed = await startInstalledBroker({ name: 'in-app-updates', machineLabel: 'e2e-updates', env,
      setup: (paths) => {
        const web = join(paths.root, 'web app');
        atomicWriteOwnerOnly(join(web, 'index.html'), '<html>isolated update web shell</html>');
        atomicWriteJsonOwnerOnly(join(web, 'version.json'), { version: '2.0.0' });
        atomicWriteOwnerOnly(join(web, 'assets', 'hello world.txt'), 'nested asset');
        atomicWriteOwnerOnly(join(paths.root, 'outside.txt'), 'must stay private');
        env.COSYNCING_WEB_DIR = web;
      } });
    owner = installed.owner;
  });
  afterAll(async () => {
    await installed.stop();
  });

  test('web version and shell remain reachable on the native filesystem, while traversal stays refused', async () => {
    const base = installed.internalUrl;
    const version = await fetch(`${base}/cosy/version.json`);
    expect(version.status).toBe(200);
    expect(await version.json()).toEqual({ version: '2.0.0' });
    expect(version.headers.get('cache-control')).toBe('no-store');
    for (const path of ['/cosy/', '/cosy/index.html', '/cosy/settings/deep-link']) {
      const response = await fetch(base + path);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('isolated update web shell');
    }
    expect(await (await fetch(`${base}/cosy/assets/hello%20world.txt`)).text()).toBe('nested asset');
    for (const path of ['..%2foutside.txt', '..%5coutside.txt', '%2foutside.txt', 'C:%5coutside.txt', '%zz']) {
      const response = await fetch(`${base}/cosy/${path}`);
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(await response.text()).not.toContain('must stay private');
    }
  });

  test('the surface is not a public discovery endpoint', async () => {
    for (const path of ['/api/broker/updates', '/api/broker/updates/check', '/api/broker/updates/history']) {
      expect((await fetch(`${installed.internalUrl}${path}`)).status).toBe(401);
    }
  });

  test('the owner reads an inventory that says what this build cannot do', async () => {
    const response = await owner.get('/api/broker/updates');
    expect(response.status).toBe(200);
    const inventory = response.body.inventory;
    expect(inventory.updateManagementVersion).toBe(1);
    expect(inventory.installationGeneration).toBeGreaterThan(0);
    expect(inventory.components.map((row: any) => row.component)).toContain('broker');
    // Honest uncertainty beats a fabricated answer: with no configured channel the broker
    // reports the reason rather than an empty "up to date" or an imagined candidate.
    expect(inventory.busy.state).toBe('unknown');
    const history = await owner.get('/api/broker/updates/history');
    expect(history.status).toBe(200);
    expect(history.body.history).toEqual([]);
  });

  test('a plan refuses to be steered by a caller-supplied URL, path, or component', async () => {
    const hostile = await owner.post('/api/broker/updates/plans', {
      ...PLAN_BODY,
      components: ['broker'],
      manifestUrl: 'https://releases.attacker.example/manifest.json',
      executablePath: '/bin/sh',
    });
    // The extra keys are ignored rather than read: the broker resolves the channel it
    // already trusts, so the answer is about THIS installation, not the attacker's.
    expect(hostile.status).toBe(400);
    expect(hostile.body.code).toBe('UPDATE_CAPABILITY_UNSUPPORTED');
    expect(JSON.stringify(hostile.body)).not.toContain('attacker.example');

    expect((await owner.post('/api/broker/updates/plans', { releaseId: '../../etc/passwd', components: ['broker'] })).status).toBe(400);
    expect((await owner.post('/api/broker/updates/plans', { ...PLAN_BODY, components: ['desktop'] })).status).toBe(400);
    expect((await owner.post('/api/broker/updates/jobs', { planId: 'plan-1' })).status).toBe(400);
    expect((await owner.post('/api/broker/updates/jobs/job-1/apply', {})).status).toBe(400);
    expect((await owner.get('/api/broker/updates/jobs/job-does-not-exist')).body.code).toBe('UPDATE_JOB_NOT_FOUND');
  });

  test('pairing and owner token reach the same channel checks without approval', async () => {
    const device = await pairDevice(owner, { peerId: 'update-phone' });
    const peer = owner.as({ kind: 'peer', peerToken: device.peerToken });
    const planned = await peer.post('/api/broker/updates/plans', PLAN_BODY);
    const ownPlan = await owner.post('/api/broker/updates/plans', PLAN_BODY);
    expect(planned.status).toBe(ownPlan.status);
    expect(planned.body.code).toBe('UPDATE_CAPABILITY_UNSUPPORTED');
    expect(ownPlan.body.code).toBe(planned.body.code);
    expect((await owner.request('DELETE', '/api/transport/peers/update-phone')).status).toBe(200);
    expect((await peer.post('/api/broker/updates/plans', PLAN_BODY)).status).toBe(401);
  });

  test('retired approval routes expose no records and cannot change access', async () => {
    const device = await pairDevice(owner, { peerId: 'older-client' });
    const peer = owner.as({ kind: 'peer', peerToken: device.peerToken });
    expect((await peer.get('/api/broker/update-grants')).body).toEqual({ ok: true, grants: [], requests: [] });
    expect((await peer.post('/api/broker/update-grants/request', {})).status).toBe(410);
    expect((await owner.post('/api/broker/update-grants', { peerId: device.peerId })).status).toBe(410);
    expect((await owner.request('DELETE', '/api/broker/update-grants/older-client')).status).toBe(410);
  });

  test('discovery stays readable to the peer that may already watch this machine', async () => {
    const device = await pairDevice(owner, { peerId: 'watcher' });
    const peer = owner.as({ kind: 'peer', peerToken: device.peerToken });
    expect((await peer.get('/api/broker/updates')).status).toBe(200);
    expect((await peer.get('/api/broker/updates/history')).status).toBe(200);
    // Sanitized: no state-home path and no command line reaches a paired device.
    const text = JSON.stringify((await peer.get('/api/broker/updates')).body);
    expect(text).not.toContain(installed.paths.root);
  });

  /**
   * A commit this host delegated and never heard of again has exactly one witness left: what
   * the files on disk say now. Both cases below are read through the same authenticated route a
   * phone watches while an update is in flight, so the question is not whether the surface can
   * compute a verdict but whether the caller who is waiting for one ever gets it.
   */
  test('a handoff that expired is settled by the read that renders it', async () => {
    const inventory = (await owner.get('/api/broker/updates')).body.inventory;
    const stale = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const jobId = plantDelegatedJob(installed.paths.cosyncingHome, {
      schemaVersion: 1,
      jobId: 'job-e2e-expired-handoff',
      planId: 'plan-e2e-expired',
      releaseId: 'rel-9.9.9+aaaaaaa',
      installationId: inventory.installationId,
      installationGeneration: inventory.installationGeneration,
      phase: 'verifying',
      sequence: 4,
      createdAt: stale,
      updatedAt: stale,
      applyAcceptedAt: stale,
      runner: { identity: 'broker-host', leaseExpiresAt: stale },
      components: [{ component: 'broker', outcome: 'committed', stage: 'replacing', detailCode: 'handoff-accepted', actual: {} }],
      events: [{ at: stale, phase: 'verifying', detailCode: 'handoff-accepted' }],
    });

    const read = await owner.get(`/api/broker/updates/jobs/${jobId}`);
    expect(read.status).toBe(200);
    expect(read.body.job.phase).toBe('needs_attention');
    expect(read.body.job.result).toBe('needs-attention');

    const history = await owner.get('/api/broker/updates/history');
    const entry = history.body.history.find((row: any) => row.jobId === jobId);
    expect(entry.detailCodes).toContain('delegated-update-unconfirmed');
    // A failure that keeps holding the server is a failure the user cannot act on, so the
    // inventory that renders the Updates screen has to stop saying an update is running.
    const after = (await owner.get('/api/broker/updates')).body.inventory;
    expect(after.components.find((row: any) => row.component === 'broker').activeJobId).toBeUndefined();
  });

  test('a job left by a re-installed broker settles now instead of at its deadline', async () => {
    const inventory = (await owner.get('/api/broker/updates')).body.inventory;
    const age = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const jobId = plantDelegatedJob(installed.paths.cosyncingHome, {
      schemaVersion: 1,
      jobId: 'job-e2e-superseded-installation',
      planId: 'plan-e2e-superseded',
      releaseId: 'rel-9.9.9+aaaaaaa',
      installationId: inventory.installationId,
      // Re-running setup re-commits the installation. This is the number the tree that was
      // approved carried, and no observation of this home can settle what it predicted.
      installationGeneration: inventory.installationGeneration - 1,
      phase: 'verifying',
      sequence: 4,
      createdAt: age,
      updatedAt: age,
      applyAcceptedAt: age,
      // Deliberately still inside its lease: waiting for a deadline is what used to make a
      // re-run of setup strand this host's updates for good.
      runner: { identity: 'broker-host', leaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString() },
      components: [{ component: 'broker', outcome: 'committed', stage: 'replacing', detailCode: 'handoff-accepted', actual: {} }],
      events: [{ at: age, phase: 'verifying', detailCode: 'handoff-accepted' }],
    });

    const read = await owner.get(`/api/broker/updates/jobs/${jobId}`);
    expect(read.body.job.phase).toBe('needs_attention');
    const history = await owner.get('/api/broker/updates/history');
    const entry = history.body.history.find((row: any) => row.jobId === jobId);
    expect(entry.result).toBe('needs-attention');
    expect(entry.detailCodes).toContain('installation-superseded');
  });

  /**
   * The poll a device keeps up across its own update. A broker from before pairing-based
   * updates recorded the device that asked but not which pairing of it, and this build is the
   * one that answers once that update lands. The device still gets its answer, and nothing else.
   */
  test('a job an older build recorded for a device stays readable to it, and only readable', async () => {
    const phone = await pairDevice(owner, { peerId: 'older-build-phone' });
    const asPhone = owner.as({ kind: 'peer', peerToken: phone.peerToken });
    const asTablet = owner.as({ kind: 'peer', peerToken: (await pairDevice(owner, { peerId: 'older-build-tablet' })).peerToken });
    const inventory = (await owner.get('/api/broker/updates')).body.inventory;
    const home = installed.paths.cosyncingHome;
    const recordedAs = { kind: 'peer', id: phone.peerId };
    const stale = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const delegated = plantPeerJob(home, recordedAs, {
      ...readyJob(inventory, 'job-e2e-older-build-delegated', stale),
      phase: 'verifying',
      sequence: 4,
      applyAcceptedAt: stale,
      runner: { identity: 'broker-host', leaseExpiresAt: stale },
      components: [{ component: 'broker', outcome: 'committed', stage: 'replacing', detailCode: 'handoff-accepted', actual: {} }],
      events: [{ at: stale, phase: 'verifying', detailCode: 'handoff-accepted' }],
    });
    const reviewed = plantPeerJob(home, recordedAs, readyJob(inventory, 'job-e2e-older-build-review', stale));

    // Asked before any read has settled either record, so neither refusal is about a finished job.
    for (const jobId of [delegated, reviewed]) {
      const applied = await asPhone.post(`/api/broker/updates/jobs/${jobId}/apply`, { idempotencyKey: `apply-${jobId}` });
      expect([applied.status, applied.body.code]).toEqual([403, 'UPDATE_PERMISSION_REQUIRED']);
      const cancelled = await asPhone.post(`/api/broker/updates/jobs/${jobId}/cancel`, {});
      expect([cancelled.status, cancelled.body.code]).toEqual([403, 'UPDATE_PERMISSION_REQUIRED']);
    }

    const polled = await asPhone.get(`/api/broker/updates/jobs/${delegated}`);
    expect(polled.status).toBe(200);
    expect(polled.body.job.phase).toBe('needs_attention');
    const stranger = await asTablet.get(`/api/broker/updates/jobs/${delegated}`);
    expect([stranger.status, stranger.body.code]).toEqual([403, 'UPDATE_PERMISSION_REQUIRED']);
    // A review this build can never commit is released as one to make again: nobody unpaired.
    const review = await asPhone.get(`/api/broker/updates/jobs/${reviewed}`);
    expect(review.body.job.phase).toBe('failed');
    expect(review.body.job.events.at(-1).detailCode).toBe('prepared-review-expired');
    const after = (await owner.get('/api/broker/updates')).body.inventory;
    expect(after.components.find((row: any) => row.component === 'broker').activeJobId).toBeUndefined();
  });

  /**
   * A review belongs to the pairing that made it. Pairing the same device again is a new
   * pairing, so it inherits none of the old one's reviews, and unpairing releases the server.
   */
  test('a device paired again under the same id cannot take over its earlier review', async () => {
    const earlier = await pairDevice(owner, { peerId: 'repaired-phone' });
    const listed = (await owner.get('/api/transport/peers')).body.peers;
    const generation = listed.find((peer: any) => peer.peerId === earlier.peerId).authGeneration;
    const inventory = (await owner.get('/api/broker/updates')).body.inventory;
    const jobId = plantPeerJob(installed.paths.cosyncingHome,
      { kind: 'peer', id: earlier.peerId, authGeneration: generation },
      readyJob(inventory, 'job-e2e-repaired-phone', new Date().toISOString()));
    const asEarlier = owner.as({ kind: 'peer', peerToken: earlier.peerToken });
    expect((await asEarlier.get(`/api/broker/updates/jobs/${jobId}`)).body.job.phase).toBe('ready');

    expect((await owner.request('DELETE', `/api/transport/peers/${earlier.peerId}`)).status).toBe(200);
    const again = owner.as({ kind: 'peer', peerToken: (await pairDevice(owner, { peerId: earlier.peerId })).peerToken });
    const applied = await again.post(`/api/broker/updates/jobs/${jobId}/apply`, { idempotencyKey: 'repaired' });
    expect([applied.status, applied.body.code]).toEqual([403, 'UPDATE_PERMISSION_REQUIRED']);
    const cancelled = await again.post(`/api/broker/updates/jobs/${jobId}/cancel`, {});
    expect([cancelled.status, cancelled.body.code]).toEqual([403, 'UPDATE_PERMISSION_REQUIRED']);
    expect((await again.get(`/api/broker/updates/jobs/${jobId}`)).status).toBe(403);

    const settled = (await owner.get(`/api/broker/updates/jobs/${jobId}`)).body.job;
    expect(settled.phase).toBe('failed');
    expect(settled.events.at(-1).detailCode).toBe('pairing-revoked');
    const after = (await owner.get('/api/broker/updates')).body.inventory;
    expect(after.components.find((row: any) => row.component === 'broker').activeJobId).toBeUndefined();
  });

  test('paired devices can check the version but cannot use the legacy unreviewed trigger', async () => {
    const device = await pairDevice(owner, { peerId: 'legacy-caller' });
    const peer = owner.as({ kind: 'peer', peerToken: device.peerToken });
    expect((await peer.get('/api/broker/update')).status).toBe(200);
    const override = await peer.post('/api/broker/update', { manifestUrl: 'https://releases.attacker.example/manifest.json' });
    expect(override.status).toBe(403);
    const ownerOverride = await owner.post('/api/broker/update', { manifestUrl: 'https://releases.attacker.example/manifest.json' });
    expect(ownerOverride.status).toBe(400);
  });

  test('an existing pairing retains update access across installation changes and restarts', async () => {
    const device = await pairDevice(owner, { peerId: 'existing-phone' });
    const peer = owner.as({ kind: 'peer', peerToken: device.peerToken });
    const receipt = inspectInstallState(installed.paths.cosyncingHome);
    if (!receipt.committed) throw new Error('fixture installation is not committed');
    const replacementId = 'replacement-update-installation';
    writeInstallState({ ...receipt.state, installationId: replacementId }, installed.paths.cosyncingHome);

    await installed.broker.restart();
    expect((await peer.get('/api/broker/updates')).body.inventory.installationId).toBe(replacementId);
    const planned = await peer.post('/api/broker/updates/plans', PLAN_BODY);
    expect(planned.body.code).toBe('UPDATE_CAPABILITY_UNSUPPORTED');
  });
});
