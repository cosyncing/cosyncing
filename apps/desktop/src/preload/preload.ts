import { contextBridge, ipcRenderer } from 'electron';
import type { Attach, Frame, Operation, Outgoing, Profile, Ref } from '@cosyncing/broker-client';
import type { Alert, RouteEdit } from '@cosyncing/client-core';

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
    list: () => invoke('profiles'),
    routes: (id: string, edit: RouteEdit) => invoke('routes', id, edit),
    importAppearance: () => invoke('import-appearance'),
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
    openHtml: (text: string) => invoke('open-html', text),
    add: (profile: Profile, remember: boolean, renew?: string) => invoke('add', profile, remember, renew),
    remove: (id: string) => invoke('forget', id),
    request: (id: string, operation: Operation, input: unknown) => invoke('request', id, operation, input),
    waitForDeltas(id: string, after: number) {
      const key = crypto.randomUUID();
      return { result: invoke('roster-wait', id, key, after), cancel: () => { void invoke('roster-cancel', key); } };
    },
    detach: (id: string, ref: Ref) => invoke('detach', id, ref),
    attach(id: string, ref: Ref, options: Attach, receive: (frame: Frame) => void) {
      const key = crypto.randomUUID();
      const channel = 'frame-' + key;
      const onFrame = (_event: unknown, frame: Frame) => receive(frame);
      ipcRenderer.on(channel, onFrame);
      void invoke('attach', id, key, ref, options).catch(() => {
        receive({ kind: 'disconnected', reason: 'Connection unavailable.' });
      });
      return {
        send: (frame: Outgoing) => invoke('send', key, frame).catch(() =>
          receive({ kind: 'nack', clientMessageId: frame.clientMessageId, message: 'Session is no longer active.' })),
        close() {
          ipcRenderer.removeListener(channel, onFrame);
          void invoke('close', key);
        },
      };
    },
  });
}
