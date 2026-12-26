import { connect, newId, originOf, type Client, type Stream } from '@cosyncing/broker-client';
import { mount } from '@cosyncing/client-ui';

// A duplicated tab must not become a second editor for the same draft.
// The broker still makes all control and authorization decisions.
function withOwnership(client: Client, origin: string): Client {
  if (!navigator.locks) return client;
  return {
    request: client.request,
    attach(ref, options, receive) {
      const name = JSON.stringify(['cosyncing', origin, ref.tool, ref.id]);
      let stream: Stream | undefined;
      let done = false;
      let release: (() => void) | undefined;
      void navigator.locks.request(name, { ifAvailable: true }, lock => {
        if (done) return;
        if (!lock) {
          receive({ kind: 'disconnected', occupied: true, reason: 'Close this session in the other tab before reconnecting.' });
          return;
        }
        stream = client.attach(ref, options, receive);
        return new Promise<void>(resolve => { release = resolve; });
      }).catch(() => { if (!done) receive({ kind: 'disconnected', reason: 'Cannot lock this tab.' }); });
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
  desktop: false,
  notify({ title, body, silent, id, tag }, clicked) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const n = new Notification(title, { body, silent, tag: id + ':' + tag });
    n.onclick = () => { window.focus(); clicked(); n.close(); };
  },
  async list() { return [...profiles].map(([id, { origin }]) => ({ id, origin })); },
  async add(input) {
    const origin = originOf(input.origin);
    const identity = input.token ? newId() : origin;
    const id = input.token ? 'memory-' + identity : origin;
    const client = connect(input, identity);
    await client.request('roster', false);
    profiles.set(id, { client, origin });
    return { id, origin };
  },
  async remove(id) { profiles.delete(id); },
  client(id) {
    const client = profiles.get(id);
    if (!client) throw Error('Sign in again.');
    return withOwnership(client.client, client.origin);
  },
});
