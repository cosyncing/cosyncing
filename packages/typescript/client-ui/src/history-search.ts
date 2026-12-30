import { useEffect, useState } from 'react';
import { catalogLimit, livePosition, words, type Host, type Row, type TranscriptIndex } from '@cosyncing/client-core';

export type SearchSource = { host: Host; server?: string; after?: number };
type Hit = { key: string; id: string; title: string; text: string; at: number; position?: number };

function searchable(message: Row['message']) {
  switch (message.type) {
    case 'user-message': case 'model-output': case 'thinking': return words(message);
    case 'tool-call': return [message.toolName, message.title, JSON.stringify(message.args)].join(' ');
    case 'tool-result': return [message.toolName, message.title, message.path, message.diff,
      typeof message.result === 'string' ? message.result : JSON.stringify(message.result ?? message.semantic)].join(' ');
    case 'fs-edit': return [message.path, message.description, message.diff].join(' ');
    case 'notice': case 'error': return message.message;
    case 'event': return [message.name, JSON.stringify(message.payload)].join(' ');
    case 'history-reset': return message.notice ?? '';
    case 'question-resolved': return message.answers?.flat().join(' ') ?? '';
    case 'permission-resolved': return message.decision ?? '';
    case 'run-summary': return message.status;
    default: return '';
  }
}

export function useHistorySearch(source: SearchSource, session: string | undefined, needle: string,
  excluded: string[], entries: [string, { title: string; rows: Row[] }][], start?: number) {
  const { host, server, after } = source;
  const [catalog, list] = useState<TranscriptIndex[]>([]);
  const [saved, show] = useState<Hit[]>([]);
  const [busy, search] = useState(false);
  useEffect(() => {
    if (!server) return;
    let current = true;
    async function read() {
      if (session) {
        const { index } = await host.content(server!, { transcript: session });
        return index ? [index] : [];
      }
      const items: TranscriptIndex[] = [];
      while (current) {
        const { catalog } = await host.content(server!, { catalog: items.length });
        if (!catalog) break;
        items.push(...catalog);
        if (catalog.length < catalogLimit) break;
      }
      return items;
    }
    void read().then(items => {
      if (current) list(items.filter(item => !after || item.opened > after)
        .sort((a, b) => b.opened - a.opened));
    }).catch(() => {});
    return () => { current = false; };
  }, [server, session, after, start]);
  const choices = new Map(entries.map(([id, entry]) => [id, { title: entry.title, count: entry.rows.length }]));
  for (const item of catalog) choices.set(item.key, { title: item.title, count: item.stop - item.start });

  function match(hits: Hit[], id: string, title: string, rows: Row[], offset?: number) {
    for (let i = rows.length - 1; i >= 0 && hits.length < 100; i--) {
      const { key, message } = rows[i]!;
      const text = searchable(message);
      const at = text.toLowerCase().indexOf(needle);
      if (at < 0) continue;
      const from = Math.max(0, at - 30);
      hits.push({ key, id, title, text: text.slice(from, at + needle.length + 60), at: at - from,
        position: offset === undefined ? undefined : offset + i });
    }
  }
  const live: Hit[] = [];
  if (needle) for (const [id, entry] of entries) if (!excluded.includes(id)) match(live, id, entry.title, entry.rows);
  useEffect(() => {
    show([]);
    search(false);
    if (!needle || !server || !catalog.length) return;
    let current = true;
    async function scan() {
      search(true);
      const found: Hit[] = [];
      for (const index of catalog) {
        if (excluded.includes(index.key)) continue;
        if (index.liveBytes) {
          const { live } = await host.content(server!, { transcript: index.key, readAt: livePosition });
          if (!current) return;
          if (live) {
            match(found, index.key, index.title, live);
            show(found.slice());
          }
        }
        let pos = index.stop - 1;
        while (pos >= index.start && current) {
          const page = await host.content(server!, { transcript: index.key, readAt: pos });
          if (!current) return;
          if (!page.part || page.index?.replay !== index.replay) break;
          const before = found.length;
          match(found, index.key, index.title, page.part.rows, page.part.start);
          if (found.length !== before) show(found.slice());
          if (found.length === 100) return;
          pos = page.part.start - 1;
        }
      }
    }
    void scan().catch(() => {}).finally(() => { if (current) search(false); });
    return () => { current = false; };
  }, [needle, excluded, catalog, server]);
  const hits = live.slice();
  for (const hit of saved) {
    const existing = hits.find(h => h.id === hit.id && h.key === hit.key);
    if (existing) existing.position = hit.position;
    else if (hits.length < 100) hits.push(hit);
  }
  return { hits, choices, busy };
}
