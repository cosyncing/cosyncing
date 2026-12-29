import type { Transfer } from '../main/import';

// These stores belong to the page. Merge before returning the counts so
// neither an old draft nor an explicit preference gets replaced.
export function applyPrevious({ result, names, active, settings, drafts }: Transfer) {
  const edits = new Map<string, Record<string, unknown>>();
  function change(key: string) {
    if (!edits.has(key)) edits.set(key, JSON.parse(localStorage.getItem('cosy:' + key) ?? '{}'));
    return edits.get(key)!;
  }
  for (const [id, name] of Object.entries(names)) change('names')[id] ??= name;
  if (active) localStorage.setItem('cosy:active', JSON.stringify(active));
  const legacy: Record<string, string> = { theme: 'theme', scale: 'scale', density: 'compact', hideTools: 'hideTools',
    finalOnly: 'transcript', background: 'showBackground', ide: 'showIde' };
  const hasAlerts = localStorage.getItem('cosy:notify') !== null;
  for (const { group, key, value, server } of settings) {
    if (group === 'language') {
      if (localStorage.getItem('cosy:language') !== null) continue;
      localStorage.setItem('cosy:language', String(value));
    } else if (group === 'muted') {
      if (hasAlerts && !Object.hasOwn(names, server!)) continue;
      const alerts = change('notify');
      const muted = (alerts.muted ??= []) as string[];
      if (muted.includes(server!)) continue;
      muted.push(server!);
    } else {
      if (group === 'display' && legacy[key] && localStorage.getItem('cosy:' + legacy[key]) !== null) continue;
      const fields = group === 'types' ? (change('notify').types ??= {}) as Record<string, unknown> :
        change(group === 'filters' ? server + ':filters' : group);
      if (Object.hasOwn(fields, key)) continue;
      fields[key] = value;
    }
    result.settings++;
  }
  for (const [key, value] of edits) localStorage.setItem('cosy:' + key, JSON.stringify(value));
  if (settings.length > result.settings) result.skipped.push({ group: 'settings', reason: 'existing', count: settings.length - result.settings });
  let full = 0;
  for (const draft of drafts) {
    const key = 'cosy:' + draft.server + ':draft:' + draft.key;
    if (localStorage.getItem(key) !== null) continue;
    try {
      localStorage.setItem(key, JSON.stringify(draft.text));
      result.drafts++;
    } catch { full++; }
  }
  const existing = drafts.length - result.drafts - full;
  if (existing) result.skipped.push({ group: 'drafts', reason: 'existing', count: existing });
  if (full) result.skipped.push({ group: 'drafts', reason: 'full', count: full });
  return result;
}
