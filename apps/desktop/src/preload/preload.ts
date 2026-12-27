import { contextBridge, ipcRenderer } from 'electron';
import type { Attach, Frame, Operation, Outgoing, Profile, Ref } from '@cosyncing/broker-client';
import type { Alert, RouteEdit } from '@cosyncing/client-core';

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('workspace', {
    isolated: process.contextIsolated && process.sandboxed,
    notify(input: Alert, clicked: () => void) {
      const ticket = crypto.randomUUID();
      const channel = 'notification-' + ticket;
      const clear = () => ipcRenderer.removeAllListeners(channel);
      const timer = setTimeout(clear, 300000);
      ipcRenderer.once(channel, (_event, open) => { clearTimeout(timer); if (open) clicked(); });
      void ipcRenderer.invoke('notify', input, ticket).catch(clear);
    },
    list: () => ipcRenderer.invoke('profiles'),
    routes: (id: string, edit: RouteEdit) => ipcRenderer.invoke('routes', id, edit),
    importAppearance: () => ipcRenderer.invoke('import-appearance'),
    speechAvailable: process.platform === 'win32' ?
      (language: string) => ipcRenderer.invoke('speech-available', language) : undefined,
    dictate: process.platform === 'win32' ? (language: string, level: (value: number) => void) => {
      const key = crypto.randomUUID();
      const channel = 'level-' + key;
      ipcRenderer.on(channel, (_event, value) => level(value));
      const result = ipcRenderer.invoke('dictate', key, language).finally(() => { ipcRenderer.removeAllListeners(channel); });
      return { result, cancel: () => { void ipcRenderer.invoke('stop-dictation', key); } };
    } : undefined,
    placement: (rect?: Electron.Rectangle) => ipcRenderer.invoke('placement', rect),
    openHtml: (text: string) => ipcRenderer.invoke('open-html', text),
    add: (profile: Profile, remember: boolean) => ipcRenderer.invoke('add', profile, remember),
    remove: (id: string) => ipcRenderer.invoke('forget', id),
    request: (id: string, operation: Operation, input: unknown) => ipcRenderer.invoke('request', id, operation, input),
    detach: (id: string, ref: Ref) => ipcRenderer.invoke('detach', id, ref),
    attach(id: string, ref: Ref, options: Attach, receive: (frame: Frame) => void) {
      const key = crypto.randomUUID();
      const channel = 'frame-' + key;
      const onFrame = (_event: unknown, frame: Frame) => receive(frame);
      ipcRenderer.on(channel, onFrame);
      void ipcRenderer.invoke('attach', id, key, ref, options).catch(() => {
        receive({ kind: 'disconnected', reason: 'Connection unavailable.' });
      });
      return {
        send: (frame: Outgoing) => ipcRenderer.invoke('send', key, frame).catch(() =>
          receive({ kind: 'nack', clientMessageId: frame.clientMessageId, message: 'Session is no longer active.' })),
        close() {
          ipcRenderer.removeListener(channel, onFrame);
          void ipcRenderer.invoke('close', key);
        },
      };
    },
  });
}
