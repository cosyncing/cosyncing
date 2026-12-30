import { join } from 'node:path';
import type { RosterPin, RosterPins, SessionInfo } from '@cosyncing/protocol';
import { atomicWriteOwnerOnly, inspectOwnerOnlyFile, readOwnerOnlyText } from '../security/secure-files.ts';
import type { SessionVisibilityStore } from './session-visibility-store.ts';

function validText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
}

export function validPins(items: unknown): items is RosterPin[] {
  return Array.isArray(items) && items.length <= 200 && items.every((item) =>
    item?.kind === 'project' ? validText(item.path) && Object.keys(item).length === 2
      : item?.kind === 'session' && validText(item.tool) && validText(item.id) && Object.keys(item).length === 3);
}

type SessionPin = {
  pin: Extract<RosterPin, { kind: 'session' }>;
  // A lookup token reserves one attempt. A fresh row or an all-time miss supersedes it.
  row?: SessionInfo | symbol | null;
};

export class SessionPinStore {
  private readonly file: string;
  private current: RosterPins = { revision: 0, items: [] };
  private readonly sessions = new Map<string, SessionPin>();
  readonly tools = new Set<string>();

  constructor(stateHome: string, private readonly visibility: SessionVisibilityStore) {
    this.file = join(stateHome, 'session-pins.json');
    if (inspectOwnerOnlyFile(this.file).status === 'missing') {
      visibility.retainAliases(false);
      return;
    }
    const { version, revision, items } = JSON.parse(readOwnerOnlyText(this.file));
    if (version !== 1 || !Number.isSafeInteger(revision) || revision < 0 || !validPins(items)) throw new Error('Invalid pins');
    this.current = { revision, items };
    this.index();
    visibility.retainAliases(this.tools.size > 0);
  }

  get snapshot(): RosterPins { return this.current; }

  private index(): void {
    const previous = new Map<string, SessionPin['row']>();
    for (const entry of this.sessions.values()) {
      previous.set(this.visibility.identity(entry.pin.tool, entry.pin.id), entry.row);
    }
    this.sessions.clear();
    this.tools.clear();
    const seen = new Set<string>();
    this.current.items = this.current.items.filter((item) => {
      const key = item.kind === 'session' ? this.visibility.identity(item.tool, item.id) : item.path;
      if (seen.has(item.kind + key)) return false;
      seen.add(item.kind + key);
      if (item.kind === 'session') {
        this.tools.add(item.tool);
        this.sessions.set(key, { pin: item, row: previous.get(key) });
      }
      return true;
    });
  }

  /** Resolve the stored handle through the same native links as hidden marks.
   * Absence is never evidence that the user wanted to remove a pin. */
  observe(rows: SessionInfo[], source: { allTool?: string; lookup?: symbol } = {}): SessionInfo[] {
    const changed = this.visibility.observe(rows);
    const found: SessionInfo[] = [];
    if (!this.tools.size) return found;
    if (changed) this.index();
    // Only a completed all-time leg can establish that an old row is gone.
    if (source.allTool) {
      for (const entry of this.sessions.values()) {
        if (entry.pin.tool === source.allTool) entry.row = null;
      }
    }
    for (const row of rows) {
      if (!this.tools.has(row.tool)) continue;
      const entry = this.sessions.get(this.visibility.identity(row.tool, row.id));
      if (!entry || (source.lookup && entry.row !== source.lookup)) continue;
      entry.pin.id = row.id;
      entry.row = row;
      found.push(row);
    }
    return found;
  }

  /** After observing the bounded roster, fill gaps and group cold pins by agent. */
  supplement(rows: SessionInfo[], settled: boolean): Map<string, symbol> {
    const lookups = new Map<string, symbol>();
    const present = new Set(rows);
    for (const entry of this.sessions.values()) {
      const { row, pin } = entry;
      if (row && typeof row !== 'symbol' && !present.has(row)) rows.push({ ...row });
      if (settled && row === undefined) {
        if (!lookups.has(pin.tool)) lookups.set(pin.tool, Symbol());
        entry.row = lookups.get(pin.tool)!;
      }
    }
    return lookups;
  }

  readonly includes = (row: SessionInfo): boolean =>
    this.tools.has(row.tool) && this.sessions.has(this.visibility.identity(row.tool, row.id));

  replace(items: RosterPin[]): void {
    const next = { revision: this.current.revision + 1, items };
    const sessions = items.some((item) => item.kind === 'session');
    if (sessions) this.visibility.retainAliases(true);
    atomicWriteOwnerOnly(this.file, JSON.stringify({ version: 1, ...next }));
    this.current = next;
    this.index();
    if (!sessions) this.visibility.retainAliases(false);
  }
}
