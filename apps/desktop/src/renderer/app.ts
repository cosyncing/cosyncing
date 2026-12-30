import type { Host } from '@cosyncing/client-core';
import type { Api, Client } from '@cosyncing/broker-client';
import { mount } from '@cosyncing/client-ui';

const api = (window as unknown as { workspace: Omit<Host, 'client'> & {
  request: (id: string, ...args: Parameters<Api>) => Promise<unknown>;
  waitForDeltas: (id: string, after: number) => ReturnType<Client['waitForDeltas']>;
  attach: (id: string, pane: string, ...args: Parameters<Client['attach']>) => ReturnType<Client['attach']>;
} }).workspace;
mount({
  usageImage: api.usageImage,
  content: api.content,
  openHtml: api.openHtml,
  routes: api.routes, proxies: api.proxies,
  release: api.release, previousApp: api.previousApp, localServer: api.localServer, dictate: api.dictate,
  speechAvailable: api.speechAvailable,
  keepRunning: api.keepRunning, canRemember: api.canRemember,
  desktop: true, list: api.list, add: api.add, remove: api.remove, windows: api.windows, placement: api.placement, notify: api.notify,
  client: (id, pane = 'p0') => ({
    request: ((operation, input) => api.request(id, operation, input)) as Api,
    waitForDeltas: after => api.waitForDeltas(id, after),
    attach: (...args) => api.attach(id, pane, ...args),
  }),
});
