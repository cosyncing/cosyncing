import { connect, originOf } from '@cosyncing/broker-client';
import { mount } from '@cosyncing/client-ui';

// Access stays in memory. Reloading an authenticated browser asks for access again.
const profiles = new Map([[location.origin, connect({ origin: location.origin })]]);
mount({
  desktop: false,
  async list() { return [...profiles.keys()].map(id => ({ id, origin: id })); },
  async add(input) {
    const id = originOf(input.origin);
    const client = connect(input);
    await client.request('health', null);
    profiles.set(id, client);
    return { id, origin: id };
  },
  async remove(id) { profiles.delete(id); },
  client(id) {
    const client = profiles.get(id);
    if (!client) throw Error('Sign in again.');
    return client;
  },
});
