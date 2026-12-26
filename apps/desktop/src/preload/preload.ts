import { contextBridge, ipcRenderer } from 'electron';
import type { Attach, Frame, Operation, Outgoing, Profile, Ref } from '@cosyncing/broker-client';

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('workspace', {
    isolated: process.contextIsolated && process.sandboxed,
    list: () => ipcRenderer.invoke('profiles'),
    placement: (rect?: Electron.Rectangle) => ipcRenderer.invoke('placement', rect),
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
