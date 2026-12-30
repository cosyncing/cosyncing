import { abilityAccessCtrl, common } from '@kit.AbilityKit';
import { unifiedDataChannel } from '@kit.ArkData';
import { pasteboard } from '@kit.BasicServicesKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { image } from '@kit.ImageKit';
import { DragDropCallback, FlutterManager, MethodCall, MethodChannel, MethodResult } from '@ohos/flutter_ohos';

// Only document and media picker grants can be read. Never resolve a clipboard
// or drag payload to a raw path in the application's own private sandbox.
export async function readFiles(uris: string[], count: number, budget: number): Promise<Map<string, Object>[]> {
  if (uris.length > count) throw new Error('Too many files');
  const files: Map<string, Object>[] = [];
  for (const uri of uris) {
    if (!uri.startsWith('file://docs/') && !uri.startsWith('file://media/')) {
      throw new Error('Unsupported file provider');
    }
    const source = await fs.open(uri, fs.OpenMode.READ_ONLY);
    try {
      const stat = await fs.stat(source.fd);
      if (!stat.isFile() || stat.size < 0 || stat.size > budget) throw new Error('Invalid attachment');
      budget -= stat.size;
      const bytes = new ArrayBuffer(stat.size);
      if (stat.size > 0 && await fs.read(source.fd, bytes) !== stat.size) throw new Error('File changed');
      const item = new Map<string, Object>();
      item.set('bytes', new Uint8Array(bytes));
      item.set('name', source.name);
      files.push(item);
    } finally {
      await fs.close(source);
    }
  }
  return files;
}

export async function readPaste(context: common.UIAbilityContext, count: number,
  budget: number, decodedBudget: number): Promise<Object> {
  const grant = await abilityAccessCtrl.createAtManager().requestPermissionsFromUser(context,
    ['ohos.permission.READ_PASTEBOARD']);
  if (grant.authResults[0] !== 0) throw new Error('Clipboard unavailable');
  const data = await pasteboard.getSystemPasteboard().getData();
  if (data.getRecordCount() > count) throw new Error('Selection too large');
  const uris: string[] = [];
  for (let index = 0; index < data.getRecordCount(); index++) {
    const uri = data.getRecord(index).uri;
    if (uri && uri.startsWith('file:')) uris.push(uri);
  }
  if (uris.length > 0) return readFiles(uris, count, budget);
  const pixels = data.getPrimaryPixelMap();
  if (!pixels) return data.getPrimaryText() ?? '';
  const packer = image.createImagePacker();
  try {
    if (pixels.getPixelBytesNumber() > decodedBudget) throw new Error('Image too large');
    const encoded = await packer.packing(pixels, { format: 'image/png', quality: 100 });
    if (encoded.byteLength > budget) throw new Error('Image too large');
    return new Uint8Array(encoded);
  } finally {
    await packer.release();
    await pixels.release();
  }
}

class DragCallback implements DragDropCallback {
  private callback: (event: DragEvent) => void;

  constructor(callback: (event: DragEvent) => void) {
    this.callback = callback;
  }

  do(event: DragEvent, extraParams: string): void {
    this.callback(event);
  }
}

// Feed Flutter's existing hit-tested drop target. The Dart composer requests
// file bytes only after accepting the gesture for the current route.
export class AttachmentDrop {
  private channel: MethodChannel;
  private limit: number = 0;
  private enter: number;
  private move: number;
  private leave: number;
  private drop: number;

  constructor(channel: MethodChannel) {
    this.channel = channel;
    channel.setMethodCallHandler(this);
    const manager = FlutterManager.getInstance();
    this.enter = manager.addDragEnterCb(new DragCallback((event) => {
      channel.invokeMethod('entered', [event.getWindowX(), event.getWindowY()]);
    }));
    this.move = manager.addDragMoveCb(new DragCallback((event) => {
      channel.invokeMethod('updated', [event.getWindowX(), event.getWindowY()]);
    }));
    this.leave = manager.addDragLeaveCb(new DragCallback((event) => {
      channel.invokeMethod('exited', null);
    }));
    this.drop = manager.addDropCb(new DragCallback((event) => this.receive(event)));
  }

  onMethodCall(call: MethodCall, result: MethodResult): void {
    if (call.method !== 'setFileLimit') {
      result.notImplemented();
      return;
    }
    this.limit = call.argument('limit') as number;
    result.success(null);
  }

  private receive(event: DragEvent): void {
    try {
      const records = event.getData().getRecords();
      const uris: string[] = [];
      for (let i = 0; i < records.length && i < this.limit; i++) {
        const record = records[i];
        if (record instanceof unifiedDataChannel.Image) uris.push(record.imageUri);
        else if (record instanceof unifiedDataChannel.Audio) uris.push(record.audioUri);
        else if (record instanceof unifiedDataChannel.Video) uris.push(record.videoUri);
        else if (record instanceof unifiedDataChannel.File) uris.push(record.uri);
        else throw new Error('Unsupported drop');
      }
      this.channel.invokeMethod('performOperation', uris);
    } catch (error) {
      this.channel.invokeMethod('exited', null);
    }
  }

  dispose(): void {
    this.channel.setMethodCallHandler(null);
    const manager = FlutterManager.getInstance();
    manager.removeDragEnterCb(this.enter);
    manager.removeDragMoveCb(this.move);
    manager.removeDragLeaveCb(this.leave);
    manager.removeDropCb(this.drop);
  }
}
