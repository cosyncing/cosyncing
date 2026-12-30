import { common } from '@kit.AbilityKit';
import { fileIo as fs, picker } from '@kit.CoreFileKit';
import { MethodCall, MethodCallHandler, MethodResult } from '@ohos/flutter_ohos';

// The picker grants access to a URI. Dart must never treat it as a sandbox path.
export class DocumentExport implements MethodCallHandler {
  private context: common.UIAbilityContext;
  private active?: number;

  constructor(context: common.UIAbilityContext) {
    this.context = context;
  }

  async onMethodCall(call: MethodCall, result: MethodResult): Promise<void> {
    const id = call.argument('requestId') as number;
    if (call.method === 'cancelSaveAs') {
      if (this.active === id) {
        this.active = undefined;
      }
      result.success(null);
      return;
    }
    if (call.method !== 'saveAs') {
      result.notImplemented();
      return;
    }
    const source = call.argument('sourcePath') as string;
    const name = call.argument('suggestedName') as string;
    if (this.active !== undefined) {
      result.error('busy', 'A document picker is already open', null);
      return;
    }
    if (!source.startsWith(this.context.cacheDir + '/') ||
      source.includes('/../') || !name || name.includes('/') || name.includes('\\')) {
      result.error('invalid_export', 'Cannot export this file', null);
      return;
    }
    this.active = id;
    try {
      const dialog = new picker.DocumentViewPicker(this.context);
      const choices = await dialog.save({ newFileNames: [name] });
      if (choices.length === 0 || this.active !== id) {
        result.success(null);
        return;
      }
      const uri = choices[0];
      const displayName = decodeURIComponent(uri.substring(uri.lastIndexOf('/') + 1));
      const target = await fs.open(uri, fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
      try {
        await fs.copyFile(source, target.fd);
      } finally {
        await fs.close(target);
      }
      const receipt = new Map<string, string>();
      receipt.set('uri', uri);
      receipt.set('displayName', displayName);
      result.success(receipt);
    } catch (error) {
      result.error('export_failed', 'Unable to save document', null);
    } finally {
      if (this.active === id) {
        this.active = undefined;
      }
    }
  }
}
