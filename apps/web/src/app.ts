import { content } from './content';
import { connect, newId, originOf, type Client, type Stream } from '@cosyncing/broker-client';
import { mount } from '@cosyncing/client-ui';

// A duplicated tab must not become a second editor for the same draft.
// The broker still makes all control and authorization decisions.
function withOwnership(client: Client, origin: string): Client {
  if (!navigator.locks) return client;
  return {
    ...client,
    attach(ref, options, receive) {
      const name = JSON.stringify(['cosyncing', origin, ref.tool, ref.id]);
      let stream: Stream | undefined;
      let done = false;
      let release: (() => void) | undefined;
      // On a pane move, let the previous attachment release its lock first.
      queueMicrotask(() => {
        if (done) return;
        void navigator.locks.request(name, { ifAvailable: true }, lock => {
          if (done) return;
          if (!lock) {
            receive({ kind: 'disconnected', occupied: true, reason: 'Close this session in the other tab before reconnecting.' });
            return;
          }
          stream = client.attach(ref, options, receive);
          return new Promise<void>(resolve => { release = resolve; });
        }).catch(() => { if (!done) receive({ kind: 'disconnected', reason: 'Cannot lock this tab.' }); });
      });
      return {
        send(frame) {
          if (done || !stream) throw Error('Session is not connected.');
          stream.send(frame);
        },
        close() { done = true; stream?.close(); release?.(); },
      };
    },
  };
}

// Access stays in memory. Reloading an authenticated browser asks for access again.
const profiles = new Map([[location.origin, { origin: location.origin, client: connect({ origin: location.origin }) }]]);
mount({
  desktop: false, content,
  async notify({ title, body, silent, id, tag }, clicked) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return 'failed';
    const n = new Notification(title, { body, silent, tag: id + ':' + tag });
    n.onclick = () => { window.focus(); clicked(); n.close(); };
    return new Promise(settle => {
      n.onshow = () => settle('shown');
      n.onerror = () => settle('failed');
      setTimeout(() => settle('failed'), 5000);
    });
  },
  async list() { return [...profiles].map(([id, { origin }]) => ({ id, origin, readingId: id === location.origin ? id : undefined })); },
  async add(input, _remember, renew) {
    const origin = originOf(input.origin);
    const known = renew?.startsWith('memory-') && profiles.get(renew)?.origin === origin ? renew : undefined;
    const identity = known?.slice(7) ?? (input.token ? newId() : origin);
    const id = known ?? (input.token ? 'memory-' + identity : origin);
    const client = connect(input, identity);
    await client.request('roster', false);
    if (input.token && origin === location.origin) await content(origin, 'clear').catch(() => {});
    profiles.set(id, { client, origin });
    return { id, origin, readingId: id === location.origin ? id : undefined };
  },
  async remove(id) { await content(id, 'clear'); profiles.delete(id); },
  client(id) {
    const client = profiles.get(id);
    if (!client) throw Error('Sign in again.');
    return withOwnership(client.client, client.origin);
  },
});
