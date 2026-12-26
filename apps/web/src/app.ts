import { connect, newId, originOf } from '@cosyncing/broker-client';
import { mount } from '@cosyncing/client-ui';

// Access stays in memory. Reloading an authenticated browser asks for access again.
const profiles = new Map([[location.origin, { origin: location.origin, client: connect({ origin: location.origin }) }]]);
mount({
  desktop: false,
  async list() { return [...profiles].map(([id, { origin }]) => ({ id, origin })); },
  async add(input) {
    const origin = originOf(input.origin);
    const id = input.token ? newId() : origin;
    const client = connect(input);
    await client.request('roster', false);
    profiles.set(id, { client, origin });
    return { id, origin };
  },
  async remove(id) { profiles.delete(id); },
  client(id) {
    const client = profiles.get(id);
    if (!client) throw Error('Sign in again.');
    return client.client;
  },
});
