import { contextBridge, ipcRenderer } from 'electron';
import type { Attach, Frame, Operation, Outgoing, Profile, Ref } from '@cosyncing/broker-client';
import { applyPrevious } from './import';
import type { InstallProgress, PreviousChoices, PreviousResult, Alert, ProxyEdit, RouteEdit, WindowEvent, Tab, Drop } from '@cosyncing/client-core';

async function invoke(channel: string, ...args: unknown[]) {
  try { return await ipcRenderer.invoke(channel, ...args); }
  catch (error) {
    if (!error || typeof error !== 'object' || !('message' in error) || typeof error.message !== 'string') throw error;
    throw Error(error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''));
  }
}

if (process.isMainFrame) {
  // Chromium can switch networks while remaining online.
  const changed = () => { void invoke('network-change').catch(() => {}); };
  window.addEventListener('online', changed);
  window.addEventListener('offline', changed);
  (navigator as Navigator & { connection?: EventTarget }).connection?.addEventListener('change', changed);
  contextBridge.exposeInMainWorld('workspace', {
    isolated: process.contextIsolated && process.sandboxed,
    notify(input: Alert, clicked: () => void) {
      const ticket = crypto.randomUUID();
      const channel = 'notification-' + ticket;
      const clear = () => ipcRenderer.removeAllListeners(channel);
      const timer = setTimeout(clear, 300000);
      ipcRenderer.once(channel, (_event, open) => { clearTimeout(timer); if (open) clicked(); });
      return invoke('notify', input, ticket).catch(() => { clear(); return 'failed'; });
    },
    keepRunning: process.platform === 'win32' || process.platform === 'darwin' ?
      (value?: boolean) => invoke('keep-running', value) : undefined,
    canRemember: () => invoke('can-remember'),
    async list() {
      const { accounts, selection } = await invoke('profiles');
      if (selection) {
        const names = JSON.parse(localStorage.getItem('cosy:names') ?? '{}');
        names[selection.id] ??= selection.name;
        localStorage.setItem('cosy:names', JSON.stringify(names));
        localStorage.setItem('cosy:active', JSON.stringify(selection.id));
      }
      return accounts;
    },
    content: (id: string, edit: unknown) => invoke('content', id, edit),
    proxies: (edit: ProxyEdit) => invoke('proxies', edit),
    routes: (id: string, edit: RouteEdit) => invoke('routes', id, edit),
    previousApp: {
      look: (source?: 'file') => invoke('previous-look', source === 'file'),
      take: async (choices: PreviousChoices) => applyPrevious(await invoke('previous-take', choices)),
      listen(added: (result: PreviousResult, first: boolean) => void) {
        async function receive() {
          const pending = await invoke('previous-pending');
          if (pending) added(applyPrevious(pending.transfer), pending.first);
        }
        ipcRenderer.on('previous-added', receive);
        void receive();
        return () => { ipcRenderer.removeListener('previous-added', receive); };
      },
    },
    release: {
      version: process.argv.find(arg => arg.startsWith('--app-version='))!.slice('--app-version='.length),
      check: () => invoke('release'),
      download: () => { void invoke('release-download'); },
      listen(found: (version: string, say: boolean) => void) {
        const receive = async () => { const news = await invoke('release-new'); if (news) found(news.version, news.say); };
        ipcRenderer.on('release-new', receive);
        void receive();
        return () => { ipcRenderer.removeListener('release-new', receive); };
      },
    },
    localServer: {
      look: () => invoke('local-look'), connect: () => invoke('local-connect'),
      install: () => invoke('local-install'), cancel: () => invoke('local-cancel'),
      copyDetails: () => invoke('local-details'),
      listen(progress: (value?: InstallProgress) => void) {
        const listener = (_event: unknown, value?: InstallProgress) => progress(value);
        ipcRenderer.on('local-progress', listener);
        return () => { ipcRenderer.removeListener('local-progress', listener); };
      },
    },
    speechAvailable: process.platform === 'win32' ?
      (language: string) => invoke('speech-available', language) : undefined,
    dictate: process.platform === 'win32' ? (language: string, level: (value: number) => void) => {
      const key = crypto.randomUUID();
      const channel = 'level-' + key;
      ipcRenderer.on(channel, (_event, value) => level(value));
      const result = invoke('dictate', key, language).finally(() => { ipcRenderer.removeAllListeners(channel); });
      return { result, cancel: () => { void invoke('stop-dictation', key); } };
    } : undefined,
    placement: (rect?: Electron.Rectangle) => invoke('placement', rect),
    usageImage: (action: 'save' | 'copy', png: ArrayBuffer) => invoke('usage-image', action, png),
    openHtml: (text: string) => invoke('open-html', text),
    add: (profile: Profile, remember: boolean, renew?: string) => invoke('add', profile, remember, renew),
    remove: (id: string) => invoke('forget', id),
    request: (id: string, operation: Operation, input: unknown) => invoke('request', id, operation, input),
    waitForDeltas(id: string, after: number) {
      const key = crypto.randomUUID();
      return { result: invoke('roster-wait', id, key, after), cancel: () => { void invoke('roster-cancel', key); } };
    },
    windows: {
      id: process.argv.find(arg => arg.startsWith('--workspace-id='))!.slice('--workspace-id='.length),
      platform: process.platform,
      glass: process.argv.includes('--glass'),
      look: (theme: 'system' | 'light' | 'dark', glass: boolean) => { void invoke('look', theme, glass); },
      zoom(receive: (change: { factor: number; say?: boolean }) => void) {
        const listener = (_event: unknown, change: { factor: number; say?: boolean }) => receive(change);
        ipcRenderer.on('zoom', listener);
        void invoke('zoom').then(factor => receive({ factor }));
        return () => { ipcRenderer.removeListener('zoom', listener); };
      },
      setZoom: (to: 'in' | 'out' | 1) => { void invoke('zoom', to); },
      listen(receive: (event: WindowEvent) => void) {
        const listener = (_event: unknown, value: WindowEvent) => receive(value);
        ipcRenderer.on('tab-event', listener);
        void invoke('tabs-ready');
        return () => { ipcRenderer.removeListener('tab-event', listener); };
      },
      register: (server: string, tabs: [string, string][]) => invoke('tabs', server, tabs),
      focus: (server: string, key: string, row?: string, text?: string, path?: string, position?: number) =>
        invoke('focus-tab', server, key, row, text, path, position),
      move: (tab: Tab, to: string) => invoke('move-tab', tab, to),
      confirm: (ticket: string, pane?: string) => invoke('confirm-tab', ticket, pane),
      drag: (tab: Tab, ticket: string) => { void invoke('drag-tab', tab, ticket); },
      end: (ticket: string, outside: boolean) => { void invoke('drag-end', ticket, outside); },
      drop: (ticket: string, drop: Drop) => { void invoke('drop-tab', ticket, drop); },
    },
    attach(id: string, pane: string, ref: Ref, options: Attach, receive: (frame: Frame) => void) {
      const key = crypto.randomUUID();
      const channel = 'frame-' + key;
      let parts = '';
      const onFrame = (_event: unknown, frame: Frame | string, last?: boolean) => {
        if (typeof frame !== 'string') return receive(frame);
        parts += frame;
        if (last) {
          const page = JSON.parse(parts);
          parts = '';
          receive(page);
        }
      };
      ipcRenderer.on(channel, onFrame);
      void invoke('attach', id, pane, key, ref, options).catch(() => {
        receive({ kind: 'disconnected', reason: 'Connection unavailable.' });
      });
      return {
        send: (frame: Outgoing) => invoke('send', pane, key, frame).catch(() =>
          receive({ kind: 'nack', clientMessageId: frame.clientMessageId, message: 'Session is no longer active.' })),
        close() {
          ipcRenderer.removeListener(channel, onFrame);
          void invoke('close', pane, key);
        },
      };
    },
  });
}
