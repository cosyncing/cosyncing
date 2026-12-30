import { useCallback, useEffect, useState } from 'react';
import type { AttentionEventView } from '@cosyncing/protocol';
import { load, save } from './common';
import { msg } from './i18n';

export type Density = 'compact' | 'comfortable' | 'spacious';
export type Display = {
  theme: 'system' | 'light' | 'dark'; scale: number; density: Density;
  spacing: number; conversationWidth: 'full' | 'comfortable' | 'narrow'; hideTools: boolean; finalOnly: boolean;
  background: boolean; ide: boolean; debug: boolean;
  marks: { working: string; unread: string; input: string };
  glass: 'liquid' | 'frosted' | 'solid';
};
// Colors for the state of a session, on light and on dark. `none` leaves it out.
export const stateColors: Record<string, string> = {
  blue: '#2563eb,#4c8dff', green: '#15a04a,#34c96b', violet: '#7c3aed,#a78bfa', pink: '#d6247f,#ff5fa8',
  red: '#dc2626,#ff5a52', orange: '#dd6b0a,#ff9838', yellow: '#c99400,#f2c230', grey: '#7a7a80,#9b9ba1',
};
export const stateNames = [['blue', 'Blue'], ['green', 'Green'], ['violet', 'Violet'], ['pink', 'Pink'],
  ['red', 'Red'], ['orange', 'Orange'], ['yellow', 'Yellow'], ['grey', 'Grey'], ['none', 'None']] as const;
// Text sizes scale the 15 px root by the same steps as the Flutter client.
export const textSizes = [[13, msg('textSizeSmall')], [15, msg('textSizeStandard')], [17, msg('textSizeLarge')], [20, msg('textSizeExtraLarge')]] as const;
export const densities = [['compact', msg('densityCompact')], ['comfortable', msg('densityComfortable')], ['spacious', msg('densitySpacious')]] as const;
export const spacings = [[8, msg('densityCompact')], [12, msg('densityComfortable')], [20, msg('densitySpacious')]] as const;
export const displayDefaults: Display = { theme: 'system', scale: 15, density: 'comfortable', spacing: 12,
  conversationWidth: 'full', hideTools: false, finalOnly: false, background: false, ide: true, debug: false,
  marks: { working: 'blue', unread: 'orange', input: 'red' }, glass: 'liquid' };

// Earlier previews kept these one per key. Read them once as the starting point.
function savedDisplay(): Display {
  const transcript = load<string>('transcript', load('hideTools', false) ? 'concise' : 'full');
  const saved = load<Partial<Display>>('display', {});
  // Ctrl + and − used to change this size and could leave it between two steps.
  const size = saved.scale ?? load('scale', displayDefaults.scale);
  const scale = textSizes.map(([step]) => step).reduce((best, step) => Math.abs(step - size) < Math.abs(best - size) ? step : best);
  return { ...displayDefaults, theme: load('theme', displayDefaults.theme),
    density: load('compact', false) ? 'compact' : 'comfortable', hideTools: transcript !== 'full', finalOnly: transcript === 'answers',
    background: load('showBackground', false), ide: load('showIde', true), ...saved, scale,
    marks: { ...displayDefaults.marks, ...saved.marks } };
}

export type AlertRule = { enabled: boolean; sound: boolean; title: boolean };
export type Alerts = { enabled: boolean; types: Record<string, Partial<AlertRule>>; muted: string[] };
export const alertTypes = [
  { id: 'permission_request', family: msg('notificationFamilySessions'), enabled: true, sound: true,
    title: msg('notificationTypeTitlePermissionRequest'), name: msg('notificationTypeNamePermissionRequests'), about: msg('notificationTypeDescriptionPermissionRequests') },
  { id: 'question', family: msg('notificationFamilySessions'), enabled: true, sound: true,
    title: msg('notificationTypeTitleQuestion'), name: msg('notificationTypeNameQuestions'), about: msg('notificationTypeDescriptionQuestions') },
  { id: 'turn_finished', family: msg('notificationFamilySessions'), enabled: true, sound: false,
    title: msg('notificationTypeTitleTurnFinished'), name: msg('notificationTypeNameTurnFinished'), about: msg('notificationTypeDescriptionTurnFinished') },
  { id: 'goal_finished', family: msg('notificationFamilySessions'), enabled: true, sound: false,
    title: msg('notificationTypeTitleGoalFinished'), name: msg('notificationTypeNameGoalFinished'), about: msg('notificationTypeDescriptionGoalFinished') },
  { id: 'turn_failed', family: msg('notificationFamilySessions'), enabled: true, sound: true,
    title: msg('notificationTypeTitleTurnFailed'), name: msg('notificationTypeNameTurnFailed'), about: msg('notificationTypeDescriptionTurnFailed') },
  { id: 'scheduled_send_failed', family: msg('notificationFamilySessions'), enabled: true, sound: true,
    title: msg('notificationTypeTitleScheduledSendFailed'), name: msg('notificationTypeNameScheduledSendFailed'), about: msg('notificationTypeDescriptionScheduledSendFailed') },
  { id: 'security_alert', family: msg('notificationFamilySecurity'), enabled: true, sound: true,
    title: msg('notificationTypeTitleSecurityAlert'), name: msg('notificationTypeNameSecurityAlerts'), about: msg('notificationTypeDescriptionSecurityAlerts') },
  { id: 'device_paired', family: msg('notificationFamilySecurity'), enabled: true, sound: false,
    title: msg('notificationTypeTitleDevicePaired'), name: msg('notificationTypeNameDevicePaired'), about: msg('notificationTypeDescriptionDevicePaired') },
  { id: 'server_problem', family: msg('notificationFamilyServer'), enabled: true, sound: true,
    title: msg('notificationTypeTitleServerProblem'), name: msg('notificationTypeNameServerProblems'), about: msg('notificationTypeDescriptionServerProblems') },
  { id: 'runtime_update', family: msg('notificationFamilyServer'), enabled: false, sound: false,
    title: msg('notificationTypeTitleRuntimeUpdate'), name: msg('notificationTypeNameRuntimeUpdates'), about: msg('notificationTypeDescriptionRuntimeUpdates') },
  { id: 'usage_quota', family: msg('notificationFamilyServer'), enabled: false, sound: false,
    title: msg('notificationTypeTitleUsageQuota'), name: msg('notificationTypeNameUsageQuota'), about: msg('notificationTypeDescriptionUsageQuota') },
  { id: 'usage_milestone', family: msg('notificationFamilyServer'), enabled: true, sound: false,
    title: msg('notificationTypeTitleUsageMilestone'), name: msg('notificationTypeNameUsageMilestone'), about: msg('notificationTypeDescriptionUsageMilestone') },
];
export function alertRule(alerts: Alerts, id: string): AlertRule {
  const type = alertTypes.find(item => item.id === id);
  return { enabled: type?.enabled ?? false, sound: type?.sound ?? false, title: true, ...alerts.types[id] };
}
// One switch for the device. Carry over a server that already had it on.
function savedAlerts(): Alerts {
  let enabled = false;
  for (const key of Object.keys(localStorage)) {
    if (/^cosy:.+:alerts$/.test(key)) enabled ||= load(key.slice(5), { enabled: false }).enabled;
  }
  return { enabled, types: {}, muted: [], ...load<Partial<Alerts>>('notify', {}) };
}

// Preferences belong to the device, so another open window follows a change.
function useShared<T>(key: string, read: () => T) {
  const [value, set] = useState(read);
  useEffect(() => {
    const changed = (event: StorageEvent) => { if (event.key === 'cosy:' + key) set(read()); };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [key]);
  const change = useCallback((patch: Partial<T>) => set(current => {
    const next = { ...current, ...patch };
    save(key, next);
    return next;
  }), [key]);
  return [value, change] as const;
}
export const useDisplay = () => useShared('display', savedDisplay);
export const useAlerts = () => useShared('notify', savedAlerts);

// An event is worth interrupting for once, while it still needs attention.
export class AlertFeed {
  private known?: Set<string>;
  take(events: AttentionEventView[], alerts: Alerts, focused: boolean) {
    const identity = (e: AttentionEventView) => e.id + ':' + e.presentationRevision;
    const last = this.known;
    this.known = new Set(events.map(identity));
    if (!last || !alerts.enabled || focused) return [];
    const slots = new Set<string>();
    return events.flatMap(event => {
      const type = alertTypes.find(item => item.id === event.notificationType);
      const tag = event.collapseKey || event.dedupeKey;
      if (!type || last.has(identity(event)) || slots.has(tag) || event.seenAt || event.readAt ||
          event.severity === 'action-required' && event.state !== 'active') return [];
      const rule = alertRule(alerts, type.id);
      if (!rule.enabled) return [];
      slots.add(tag);
      return [{ event, type, tag, rule }];
    }).slice(0, 3);
  }
}

export function quotaSelection(id: string) {
  return load<string[] | undefined>(id + ':quota', undefined);
}
