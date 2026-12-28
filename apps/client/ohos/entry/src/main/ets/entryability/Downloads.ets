import { common } from '@kit.AbilityKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import request from '@ohos.request';
import { MethodCall, MethodCallHandler, MethodChannel, MethodResult } from '@ohos/flutter_ohos';

interface DownloadExtras {
  cosyncingId: string;
  stagingName: string;
}

function status(state: request.agent.State): string {
  switch (state) {
    case request.agent.State.INITIALIZED:
    case request.agent.State.WAITING: return 'enqueued';
    case request.agent.State.RUNNING: return 'running';
    case request.agent.State.RETRYING: return 'waitingToRetry';
    case request.agent.State.PAUSED: return 'paused';
    case request.agent.State.STOPPED:
    case request.agent.State.REMOVED: return 'canceled';
    case request.agent.State.COMPLETED: return 'complete';
    default: return 'failed';
  }
}

function snapshot(id: string, file: string, progress: request.agent.Progress,
  mime?: string): Map<string, Object> {
  const record = new Map<string, Object>();
  record.set('id', id);
  record.set('status', status(progress.state));
  record.set('bytes', progress.processed);
  if (progress.sizes[0] > 0) record.set('total', progress.sizes[0]);
  if (mime) record.set('mime', mime);
  if (progress.state === request.agent.State.COMPLETED) record.set('file', file);
  return record;
}

// Only the agent owns the persisted HTTP configuration. The app ledger keeps
// the transfer identity, and the callback sends no URL, headers or response.
export class Downloads implements MethodCallHandler {
  private channel: MethodChannel;
  private context: common.UIAbilityContext;
  private ids = new Map<string, string>();
  private listeners = new Map<string, request.agent.Task>();

  constructor(context: common.UIAbilityContext, channel: MethodChannel) {
    this.context = context;
    this.channel = channel;
    channel.setMethodCallHandler(this);
  }

  private path(name: string): string {
    if (!name || name.includes('/') || name.includes('\\') || !name.endsWith('.part')) {
      throw new Error('Invalid staging name');
    }
    return this.context.cacheDir + '/cosyncing_client_artifacts/' + name;
  }

  private detach(id: string): void {
    const task = this.listeners.get(id);
    if (!task) return;
    this.listeners.delete(id);
    task.off('progress');
    task.off('completed');
    task.off('failed');
    task.off('pause');
    task.off('remove');
  }

  dispose(): void {
    this.channel.setMethodCallHandler(null);
    this.listeners.forEach((_task, id) => this.detach(id));
  }

  private attach(id: string, file: string, task: request.agent.Task): void {
    if (this.listeners.has(id)) return;
    this.listeners.set(id, task);
    const emit = (progress: request.agent.Progress): void => {
      if (this.listeners.get(id)?.tid === task.tid) {
        this.channel.invokeMethod('update', snapshot(id, file, progress));
      }
    };
    task.on('progress', emit);
    task.on('completed', emit);
    task.on('failed', emit);
    task.on('pause', emit);
    task.on('remove', emit);
  }

  private async enqueue(call: MethodCall): Promise<void> {
    const id = call.argument('id') as string;
    const name = call.argument('name') as string;
    const url = call.argument('url') as string;
    const file = this.path(name);
    if (this.ids.has(id) || !(url.startsWith('http://') || url.startsWith('https://'))) {
      throw new Error('Invalid download');
    }
    const headers: Record<string, string> = {};
    (call.argument('headers') as Map<string, string>).forEach((value, key) => {
      headers[key] = value;
    });
    const dir = this.context.cacheDir + '/cosyncing_client_artifacts';
    if (!await fs.access(dir)) await fs.mkdir(dir, true);
    const extras: DownloadExtras = { cosyncingId: id, stagingName: name };
    const task = await request.agent.create(this.context, {
      action: request.agent.Action.DOWNLOAD,
      mode: request.agent.Mode.BACKGROUND,
      title: 'cosyncing',
      url: url,
      headers: headers,
      redirect: false,
      overwrite: true,
      retry: true,
      saveas: file,
      extras: extras
    });
    this.ids.set(id, task.tid);
    try {
      this.attach(id, file, task);
      await task.start();
    } catch {
      this.detach(id);
      this.ids.delete(id);
      await request.agent.remove(task.tid);
      throw new Error('Cannot start the download');
    }
  }

  private async read(tid: string): Promise<Map<string, Object> | null> {
    const info = await request.agent.show(tid);
    const extras = info.extras as DownloadExtras;
    if (!extras || !extras.cosyncingId) return null;
    const id = extras.cosyncingId;
    const file = this.path(extras.stagingName);
    this.ids.set(id, tid);
    const current = status(info.progress.state);
    if (current === 'complete' || current === 'canceled' || current === 'failed') {
      return snapshot(id, file, info.progress, info.mimeType);
    }
    const task = await request.agent.getTask(this.context, tid);
    this.attach(id, file, task);
    if (info.progress.state === request.agent.State.INITIALIZED) await task.start();
    // Read again after attaching so a completion during startup cannot be lost.
    const latest = await request.agent.show(tid);
    return snapshot(id, file, latest.progress, latest.mimeType);
  }

  async onMethodCall(call: MethodCall, result: MethodResult): Promise<void> {
    try {
      if (call.method === 'isAvailable') {
        result.success(canIUse('SystemCapability.Request.FileTransferAgent'));
        return;
      }
      if (call.method === 'enqueue') {
        await this.enqueue(call);
        result.success(true);
        return;
      }
      if (call.method === 'list') {
        const records: Map<string, Object>[] = [];
        const tids = await request.agent.search({ action: request.agent.Action.DOWNLOAD, after: 0 });
        for (const tid of tids) {
          const record = await this.read(tid);
          if (record) records.push(record);
        }
        result.success(records);
        return;
      }
      const id = call.argument('id') as string;
      const tid = this.ids.get(id);
      if (!tid) {
        result.success(null);
        return;
      }
      switch (call.method) {
        case 'read':
          result.success(await this.read(tid));
          return;
        case 'cancel':
        case 'forget':
          this.detach(id);
          await request.agent.remove(tid);
          this.ids.delete(id);
          result.success(null);
          return;
        default:
          result.notImplemented();
      }
    } catch (error) {
      result.error('download_failed', 'Download service unavailable', null);
    }
  }
}
