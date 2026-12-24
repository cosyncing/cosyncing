import type { AttentionDelivery, AttentionStore } from './attention-store.ts';

type Timer = ReturnType<typeof setTimeout>;

export interface AttentionReminderSchedulerOptions<TTimer = ReturnType<typeof setTimeout>> {
  now?: () => number;
  listDeviceIds?: () => string[] | Promise<string[]>;
  /**
   * When a device's alerts begin (epoch ms), for a transport that never shows an alert raised before
   * then. Such an alert gets no reservation for that device. Otherwise a device that registers beside
   * a month of retained events reserves, dispatches and completes one delivery per event, each a
   * durable store write, only for the transport to skip every one. Undefined keeps the catch-up.
   */
  deviceAlertsStartAt?: (deviceId: string) => number | undefined;
  dispatchReservation: (delivery: AttentionDelivery) => Promise<unknown> | unknown;
  onError?: (error: unknown) => void;
  setTimer?: (callback: () => void, delayMs: number) => TTimer;
  clearTimer?: (timer: TTimer) => void;
  fallbackTickMs?: number;
  /** How long one reconcile may run before it lets other work in. Tests pass 0 to yield per event. */
  sliceMs?: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const FALLBACK_TICK_MS = 60_000;
// Every await in a reconcile resolves as a microtask, so without an explicit yield one pass holds the
// broker's only event loop for its whole length: HTTP, WebSockets and timers all wait behind it.
const SLICE_MS = 8;

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
const RETRY_DELAYS_MS = [5 * MINUTE, 30 * MINUTE, 2 * HOUR];
// Initial attempt plus all three documented retries (5m, 30m, 2h).
const MAX_RETRY_ATTEMPTS = RETRY_DELAYS_MS.length + 1;
/** Kinds born resolved that still deliver once. Every other resolved event is never dispatched. */
export const RESOLVED_ONE_SHOT_KINDS: ReadonlySet<string> = new Set([
  'goal-finished',
  'run-finished',
  'run-failed',
  'device-paired',
  'security-alert',
  // Scheduled-send failures/misses push once (D8). Successes use kind 'scheduled-send', which is
  // deliberately NOT listed: a quiet inbox row, no wake.
  'scheduled-send-failed',
  'usage-milestone',
]);

function normalizeList(values: string[]): string[] {
  const seen = new Set<string>();
  for (const value of values) {
    if (!value) continue;
    seen.add(value);
  }
  return [...seen];
}

function isDismissed(deviceId: string, eventId: string, store: AttentionStore): boolean {
  const clientState = store.getClientState(deviceId, eventId);
  return clientState?.dismissedAt !== undefined;
}

function parsePermissionStage(stage?: string): number {
  if (stage === 'immediate') return 1;
  if (stage === '15m') return 2;
  if (stage === '1h') return 3;

  const hourMatch = /^([1-9]\d*)h$/.exec(stage ?? '');
  if (!hourMatch) return 0;
  const hours = Number(hourMatch[1]);
  if (!Number.isSafeInteger(hours) || hours < 7) return 0;
  return 4 + Math.floor((hours - 7) / 6);
}

function parseMaintenanceStage(stage?: string): number {
  if (stage === 'immediate') return 1;
  if (stage === '2h') return 2;
  if (stage === '12h') return 3;
  if (stage?.startsWith('health-')) return 1;

  const hourMatch = /^([1-9]\d*)h$/.exec(stage ?? '');
  if (!hourMatch) return 0;
  const hours = Number(hourMatch[1]);
  if (!Number.isSafeInteger(hours) || hours < 24) return 0;
  return 4 + Math.floor((hours - 24) / 24);
}

function parseRuntimeStage(stage?: string): number {
  if (stage === 'immediate') return 1;
  if (stage === '2h') return 2;
  if (stage === '12h') return 3;
  if (stage === '24h') return 4;

  const hourMatch = /^([1-9]\d*)h$/.exec(stage ?? '');
  if (!hourMatch) return 0;
  const hours = Number(hourMatch[1]);
  if (!Number.isSafeInteger(hours) || hours < 24) return 0;
  return 4 + Math.floor((hours - 24) / 24);
}

function stageIndex(kind: string, stage?: string): number {
  switch (kind) {
    case 'permission-required':
    case 'question-required':
      return parsePermissionStage(stage);
    case 'runtime-update-ready':
      return parseRuntimeStage(stage);
    case 'broker-health':
    case 'sync-degraded':
      return parseMaintenanceStage(stage);
    default:
      return stage === 'immediate' ? 1 : 0;
  }
}

/**
 * The rung an event of this age has reached. Every event is presented once: an unanswered request
 * or an unchanged condition never alerts again on a timer. A runtime update waits two hours before
 * its one alert, so an update applied meanwhile never notifies. The later rungs that older brokers
 * stored ('15m', '7h', '24h', ...) still parse, so an event already past its first rung stays
 * where it is and is never re-presented.
 */
function dueIndex(kind: string, ageMs: number): number {
  if (kind === 'runtime-update-ready') return ageMs < 2 * HOUR ? 0 : 2;
  return 1;
}

/**
 * Returns the cadence rung that was current when a broker-health escalation
 * marker was created. The marker is an out-of-band presentation stage until
 * the next regular cadence boundary, so an escalation never collapses into an
 * already-delivered 2h/12h/24h reservation.
 */
function healthEscalationBaseIndex(
  kind: string,
  stage: string | undefined,
  createdAt: number,
  now: number,
): number | undefined {
  if (kind !== 'broker-health' || !stage?.startsWith('health-')) {
    return undefined;
  }
  const parsedAt = Number(stage.slice('health-'.length));
  const markerAt = Number.isSafeInteger(parsedAt) && parsedAt >= 0
    ? Math.min(now, parsedAt)
    : createdAt;
  return dueIndex(kind, Math.max(0, markerAt - createdAt));
}

function stageFromIndex(kind: string, index: number): string {
  if (index <= 0) return 'none';

  switch (kind) {
    case 'permission-required':
    case 'question-required':
      if (index <= 1) return 'immediate';
      if (index === 2) return '15m';
      if (index === 3) return '1h';
      return `${7 + 6 * (index - 4)}h`;
    case 'runtime-update-ready':
      if (index <= 2) return '2h';
      if (index === 3) return '12h';
      if (index === 4) return '24h';
      return `${24 + 24 * (index - 4)}h`;
    case 'broker-health':
    case 'sync-degraded':
      if (index <= 1) return 'immediate';
      if (index === 2) return '2h';
      if (index === 3) return '12h';
      if (index === 4) return '24h';
      return `${24 + 24 * (index - 4)}h`;
    default:
      return 'immediate';
  }
}

function nextStageAgeMs(kind: string, currentIndex: number): number | undefined {
  const nextIndex = currentIndex + 1;
  if (kind === 'runtime-update-ready') return nextIndex <= 2 ? 2 * HOUR : undefined;
  return nextIndex <= 1 ? 0 : undefined;
}

/**
 * When a stage's alert was raised (epoch ms), or undefined for a stage this broker cannot place.
 * A device that registered after it was never meant to receive it: its open app already lists the
 * event. Covers the stages older brokers stored, so an event that reached a later rung before an
 * upgrade is not replayed to a device that registers after it.
 */
export function presentationStageStartedAt(event: { createdAt: number }, stage: string): number | undefined {
  if (stage === 'immediate') return event.createdAt;
  const health = /^health-(\d+)$/.exec(stage);
  if (health) return Number(health[1]);
  const offset = /^([1-9]\d*)([mh])$/.exec(stage);
  if (!offset) return undefined;
  return event.createdAt + Number(offset[1]) * (offset[2] === 'm' ? MINUTE : HOUR);
}

function nextRetryDelay(attempts: number): number | undefined {
  return RETRY_DELAYS_MS[attempts] ?? undefined;
}

function minNextAttemptAt(
  deliveries: AttentionDelivery[],
  eventId: string,
  stage: string,
  now: number,
  isActiveForDevice: (deviceId: string, eventId: string) => boolean,
  isDismissedForEvent: (deviceId: string, eventId: string) => boolean,
  isInFlight: (key: string) => boolean,
): number | undefined {
  let next: number | undefined;
  for (const delivery of deliveries) {
    if (
      delivery.eventId !== eventId
      || delivery.stage !== stage
      || delivery.state !== 'reserved'
      || delivery.attempts >= MAX_RETRY_ATTEMPTS
      || isInFlight(delivery.key)
    ) {
      continue;
    }
    if (!isActiveForDevice(delivery.deviceId, eventId)) continue;
    if (isDismissedForEvent(delivery.deviceId, eventId)) continue;
    if (delivery.nextAttemptAt === undefined) return now;
    if (delivery.nextAttemptAt > now) {
      next = next === undefined ? delivery.nextAttemptAt : Math.min(next, delivery.nextAttemptAt);
    }
  }
  return next;
}

function hasReadyDeliveryNow(
  deliveries: AttentionDelivery[],
  eventId: string,
  stage: string,
  now: number,
  isActiveForDevice: (deviceId: string, eventId: string) => boolean,
  isDismissedForEvent: (deviceId: string, eventId: string) => boolean,
  isInFlight: (key: string) => boolean,
): boolean {
  return deliveries.some((delivery) =>
    delivery.eventId === eventId
    && delivery.stage === stage
    && delivery.state === 'reserved'
    && delivery.attempts < MAX_RETRY_ATTEMPTS
    && !isInFlight(delivery.key)
    && isActiveForDevice(delivery.deviceId, eventId)
    && !isDismissedForEvent(delivery.deviceId, eventId)
    && (delivery.nextAttemptAt === undefined || delivery.nextAttemptAt <= now),
  );
}

/**
 * Reminder scheduler for durable attention delivery.
 * Transport-level coalescing remains outside this class (`DeviceWakeCoalescer` owns it).
 *
 * A dispatch can be held for a long time: a phone's coalesced trailing wake waits out its window, a
 * push service can be slow to answer. Each device therefore has its own lane. A pass hands a device
 * the deliveries due for it and moves on; the lane dispatches them once that device's earlier
 * dispatches have settled. One device's held wake delays only that device, never a pass, and so
 * never another device's alert.
 */
export class AttentionReminderScheduler<TTimer = ReturnType<typeof setTimeout>> {
  private readonly now: () => number;
  private readonly listDeviceIds: () => string[] | Promise<string[]>;
  private readonly deviceAlertsStartAt: (deviceId: string) => number | undefined;
  private readonly dispatchReservation: (delivery: AttentionDelivery) => Promise<unknown> | unknown;
  private readonly onError?: (error: unknown) => void;
  private readonly setTimer: (callback: () => void, delayMs: number) => TTimer;
  private readonly clearTimer: (timer: TTimer) => void;
  private readonly fallbackTickMs: number;
  private readonly sliceMs: number;
  private timer: TTimer | undefined;
  private stopped = true;
  private runQueue: Promise<void> = Promise.resolve();
  private pendingTick: Promise<void> | undefined;
  /** Deliveries handed to a device lane that have not settled. A pass never hands one over twice. */
  private readonly inFlight = new Set<string>();
  /** Per device, settles once every dispatch handed to that device so far has settled. */
  private readonly deviceLanes = new Map<string, Promise<void>>();

  constructor(
    private readonly store: AttentionStore,
    options: AttentionReminderSchedulerOptions<TTimer>,
  ) {
    this.now = options.now ?? Date.now;
    this.listDeviceIds = options.listDeviceIds ?? (() => []);
    this.deviceAlertsStartAt = options.deviceAlertsStartAt ?? (() => undefined);
    this.dispatchReservation = options.dispatchReservation;
    this.onError = options.onError;
    this.setTimer = options.setTimer
      ?? ((callback, delayMs) => setTimeout(callback, delayMs) as TTimer);
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as Timer));
    this.fallbackTickMs = Math.max(1_000, options.fallbackTickMs ?? FALLBACK_TICK_MS);
    this.sliceMs = Math.max(0, options.sliceMs ?? SLICE_MS);
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule(0);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) {
      this.clearTimer(this.timer);
      this.timer = undefined;
    }
  }

  /**
   * Requests a reconcile that starts after this call. Requests made while one is still waiting to
   * start share it: every store mutation asks for a tick, so a pass that reserved N deliveries used
   * to queue N further passes behind itself.
   *
   * Resolves once the dispatches that pass handed out have settled. The next pass does not wait for
   * them: passes are serialized, dispatches are not.
   */
  async tick(): Promise<void> {
    if (this.pendingTick) return this.pendingTick;
    const pass = this.queue(() => {
      if (this.pendingTick === pending) this.pendingTick = undefined;
      return this.reconcile();
    });
    const pending = pass.then(async (dispatches) => { await Promise.all(dispatches); });
    this.pendingTick = pending;
    await pending;
  }

  private queue<T>(task: () => Promise<T>): Promise<T> {
    const scheduled = this.runQueue.then(task, task);
    this.runQueue = scheduled.then(() => undefined, () => undefined);
    return scheduled;
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;

    if (this.timer !== undefined) {
      this.clearTimer(this.timer);
    }

    this.timer = this.setTimer(() => {
      void this.queue(async () => {
        try {
          await this.reconcile();
        } catch (error) {
          this.onError?.(error);
        } finally {
          if (!this.stopped) {
            this.schedule(this.computeDelayMs());
          }
        }
      });
    }, Math.max(0, delayMs));

    const unref = this.timer as { unref?: () => void };
    unref.unref?.();
  }

  /**
   * Hands `deliveries` to the device's lane. They are dispatched together once the device's earlier
   * dispatches have settled, so a device's alerts keep their order and a burst found in one pass
   * still reaches its transport (and its wake coalescer) at once.
   */
  private handToDevice(deviceId: string, deliveries: AttentionDelivery[]): Promise<void> {
    for (const delivery of deliveries) this.inFlight.add(delivery.key);
    const previous = this.deviceLanes.get(deviceId) ?? Promise.resolve();
    const run = async (): Promise<void> => {
      await Promise.all(deliveries.map((delivery) => this.dispatch(delivery)));
      // A settled batch may leave a retry to time; the timer must know about it.
      try {
        if (!this.stopped) this.schedule(this.computeDelayMs());
      } catch (error) {
        this.onError?.(error);
      }
    };
    // Whatever the earlier batch came to, this one still runs: a lane never stalls its device.
    const dispatched = previous.then(run, run);
    const lane = dispatched.finally(() => {
      if (this.deviceLanes.get(deviceId) === lane) this.deviceLanes.delete(deviceId);
    });
    this.deviceLanes.set(deviceId, lane);
    return dispatched;
  }

  private async dispatch(delivery: AttentionDelivery): Promise<void> {
    try {
      // A lane may have waited on the device's earlier dispatches: what was due when the pass ran may
      // have been answered, dismissed or superseded since.
      const current = this.store.getDelivery(delivery.key);
      if (!current || current.state !== 'reserved' || current.attempts >= MAX_RETRY_ATTEMPTS) return;
      const event = this.store.getEvent(current.eventId);
      if (!event || !this.isScheduledEvent(event)) return;
      if (isDismissed(current.deviceId, current.eventId, this.store)) return;
      try {
        await Promise.resolve(this.dispatchReservation(current));
        await this.store.completeDelivery(current.key);
      } catch (error) {
        const delay = nextRetryDelay(current.attempts);
        const nextAttemptAt = delay === undefined ? undefined : this.now() + delay;
        await this.store.recordDeliveryFailure(current.key, nextAttemptAt);
        this.onError?.(error);
      }
    } catch (error) {
      this.onError?.(error);
    } finally {
      this.inFlight.delete(delivery.key);
    }
  }

  private async reconcile(): Promise<Promise<void>[]> {
    const now = this.now();
    const allDevices = normalizeList(await Promise.resolve(this.listDeviceIds()));
    const deviceSet = new Set(allDevices);
    const isActiveForDevice = (deviceId: string, _eventId: string): boolean =>
      deviceSet.has(deviceId);
    const alertsStartAt = allDevices.map((deviceId) => [deviceId, this.deviceAlertsStartAt(deviceId)] as const);
    const dueByDevice = new Map<string, AttentionDelivery[]>();
    let sliceStartedAt = performance.now();

    for (const event of this.scheduledEvents()) {
      if (performance.now() - sliceStartedAt >= this.sliceMs) {
        await yieldToEventLoop();
        sliceStartedAt = performance.now();
      }
      const elapsed = Math.max(0, now - event.createdAt);
      const due = dueIndex(event.kind, elapsed);
      if (due <= 0) continue;

      const escalationBase = healthEscalationBaseIndex(
        event.kind,
        event.presentationStage,
        event.createdAt,
        now,
      );
      const current = escalationBase
        ?? stageIndex(event.kind, event.presentationStage);
      const dueStage = stageFromIndex(event.kind, due);
      const escalationPending = escalationBase !== undefined
        && due <= escalationBase;
      const targetStage = escalationPending
        ? event.presentationStage!
        : current < due ? dueStage : (event.presentationStage ?? dueStage);
      const raisedAt = presentationStageStartedAt(event, targetStage);
      const devices = raisedAt === undefined
        ? allDevices
        : alertsStartAt.filter(([, startsAt]) => !(startsAt !== undefined && raisedAt < startsAt))
          .map(([deviceId]) => deviceId);
      const advanceResult = await this.store.advancePresentationAndReserve(
        event.id,
        targetStage,
        devices,
      );
      if (!advanceResult) continue;

      if (!escalationPending && current < due) {
        await this.store.supersedeDeliveries(event.id, targetStage);
      }
      const liveEvent = this.store.getEvent(event.id);
      if (!liveEvent || !this.isScheduledEvent(liveEvent)) continue;

      const dueDeliveries = this.store.listDeliveriesFor(event.id, targetStage).filter((delivery) =>
        delivery.state === 'reserved'
        && delivery.attempts < MAX_RETRY_ATTEMPTS
        && deviceSet.has(delivery.deviceId),
      );
      for (const delivery of dueDeliveries) {
        if (!deviceSet.has(delivery.deviceId)) continue;
        if (this.inFlight.has(delivery.key)) continue;
        const currentDelivery = this.store.getDelivery(delivery.key);
        if (!currentDelivery || currentDelivery.state !== 'reserved') continue;
        const dispatchEvent = this.store.getEvent(currentDelivery.eventId);
        if (!dispatchEvent || !this.isScheduledEvent(dispatchEvent)) continue;
        if (isDismissed(currentDelivery.deviceId, currentDelivery.eventId, this.store)) continue;
        if (currentDelivery.attempts >= MAX_RETRY_ATTEMPTS) continue;
        if (
          currentDelivery.nextAttemptAt !== undefined
          && currentDelivery.nextAttemptAt > now
        ) {
          continue;
        }
        const forDevice = dueByDevice.get(currentDelivery.deviceId);
        if (forDevice) forDevice.push(currentDelivery);
        else dueByDevice.set(currentDelivery.deviceId, [currentDelivery]);
      }
    }
    // Every due reservation is handed out before any is awaited, and none is awaited here: a
    // trailing coalesced wake would otherwise hold this pass, and every pass queued behind it, for
    // the whole window.
    return [...dueByDevice].map(([deviceId, deliveries]) => this.handToDevice(deviceId, deliveries));
  }

  private computeDelayMs(): number {
    const now = this.now();
    let next = now + this.fallbackTickMs;
    const active = this.scheduledEvents();
    // Grouped once, so each event scans its own deliveries rather than every delivery in the store.
    const deliveriesByEvent = new Map<string, AttentionDelivery[]>();
    for (const delivery of this.store.listDeliveries()) {
      const forEvent = deliveriesByEvent.get(delivery.eventId);
      if (forEvent) forEvent.push(delivery);
      else deliveriesByEvent.set(delivery.eventId, [delivery]);
    }
    const listedDevices = this.listDeviceIds();
    const allDevices = normalizeList(Array.isArray(listedDevices) ? listedDevices : []);
    const deviceSet = new Set(allDevices);
    const isActiveForDevice = (deviceId: string, _eventId: string): boolean =>
      deviceSet.has(deviceId);

    const isDismissedForEvent = (deviceId: string, eventId: string): boolean =>
      isDismissed(deviceId, eventId, this.store);
    // A delivery in a device lane is not due again: its settling reschedules the timer.
    const isInFlight = (key: string): boolean => this.inFlight.has(key);

    for (const event of active) {
      const elapsed = Math.max(0, now - event.createdAt);
      const due = dueIndex(event.kind, elapsed);
      const escalationBase = healthEscalationBaseIndex(
        event.kind,
        event.presentationStage,
        event.createdAt,
        now,
      );
      const current = escalationBase
        ?? stageIndex(event.kind, event.presentationStage);
      const dueStage = stageFromIndex(event.kind, Math.max(0, due, current));
      const escalationPending = escalationBase !== undefined
        && due <= escalationBase;
      const targetStage = escalationPending
        ? event.presentationStage!
        : current < due ? dueStage : (event.presentationStage ?? dueStage);
      if (dueStage === 'none') {
        const nextAge = nextStageAgeMs(event.kind, Math.max(current, due));
        if (nextAge !== undefined) {
          next = Math.min(next, event.createdAt + nextAge);
        }
        continue;
      }

      const deliveries = deliveriesByEvent.get(event.id) ?? [];
      const hasNow = hasReadyDeliveryNow(
        deliveries,
        event.id,
        targetStage,
        now,
        isActiveForDevice,
        isDismissedForEvent,
        isInFlight,
      );
      if (hasNow) {
        next = now;
        continue;
      }

      const retryAt = minNextAttemptAt(
        deliveries,
        event.id,
        targetStage,
        now,
        isActiveForDevice,
        isDismissedForEvent,
        isInFlight,
      );
      if (retryAt !== undefined && retryAt > now) {
        next = Math.min(next, retryAt);
        continue;
      }

      const nextAge = nextStageAgeMs(event.kind, Math.max(due, current));
      if (nextAge !== undefined) {
        next = Math.min(next, event.createdAt + nextAge);
      }
    }

    return Math.max(0, next - now);
  }

  private scheduledEvents() {
    return this.store.listEvents().filter((event) => this.isScheduledEvent(event));
  }

  private isScheduledEvent(event: { kind: string; state: string }): boolean {
    return event.state === 'active'
      || (event.state === 'resolved' && RESOLVED_ONE_SHOT_KINDS.has(event.kind));
  }
}
