import { AbilityConstant, Want } from '@kit.AbilityKit';
import { updateManager } from '@kit.AppGalleryKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { notificationManager } from '@kit.NotificationKit';
import { pushService } from '@kit.PushKit';
import { scanBarcode, scanCore } from '@kit.ScanKit';
import {
  FlutterAbility, FlutterEngine, MethodCall, MethodCallHandler, MethodChannel, MethodResult
} from '@ohos/flutter_ohos';
import { GeneratedPluginRegistrant } from '../plugins/GeneratedPluginRegistrant';
import { AttachmentDrop, readFiles, readPaste } from './AttachmentInput';
import { credentialKey } from './CredentialKey';
import { DocumentExport } from './DocumentExport';
import { Downloads } from './Downloads';
import { enablePush } from './PushConfig';

export default class EntryAbility extends FlutterAbility implements MethodCallHandler {
  private services?: MethodChannel;
  private documents?: MethodChannel;
  private downloads?: Downloads;
  private drop?: AttachmentDrop;
  private push?: MethodChannel;

  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    super.onCreate(want, launchParam);
    if (!enablePush) return;
    try {
      pushService.receiveMessage('BACKGROUND', this, () => {
        // The device probe does not forward message contents or credentials.
        this.push?.invokeMethod('wake', null);
      });
    } catch (error) {
      // Normal attention feed catch-up remains available without Push Kit.
    }
    try {
      pushService.on('tokenUpdate', this, () => {
        this.push?.invokeMethod('tokenUpdate', null);
      });
    } catch (error) {
      // Older versions only support an explicit token read.
    }
  }

  configureFlutterEngine(engine: FlutterEngine): void {
    super.configureFlutterEngine(engine);
    GeneratedPluginRegistrant.registerWith(engine);
    this.services = new MethodChannel(engine.dartExecutor.getBinaryMessenger(), 'com.cosyncing.client/harmony');
    this.services.setMethodCallHandler(this);
    if (enablePush) {
      this.push = new MethodChannel(engine.dartExecutor.getBinaryMessenger(), 'com.cosyncing.client/push');
      this.push.setMethodCallHandler(this);
    }
    this.documents = new MethodChannel(engine.dartExecutor.getBinaryMessenger(), 'com.cosyncing.client/file_export');
    this.documents.setMethodCallHandler(new DocumentExport(this.context));
    this.drop = new AttachmentDrop(new MethodChannel(engine.dartExecutor.getBinaryMessenger(), 'desktop_drop'));
    this.downloads = new Downloads(this.context,
      new MethodChannel(engine.dartExecutor.getBinaryMessenger(), 'com.cosyncing.client/downloads'));
  }

  cleanUpFlutterEngine(engine: FlutterEngine): void {
    this.push?.setMethodCallHandler(null);
    this.push = undefined;
    this.services?.setMethodCallHandler(null);
    this.services = undefined;
    this.documents?.setMethodCallHandler(null);
    this.documents = undefined;
    this.downloads?.dispose();
    this.downloads = undefined;
    this.drop?.dispose();
    this.drop = undefined;
    super.cleanUpFlutterEngine(engine);
  }

  async onMethodCall(call: MethodCall, result: MethodResult): Promise<void> {
    try {
      switch (call.method) {
        case 'probeToken':
          if (!enablePush) {
            result.notImplemented();
            return;
          }
          result.success((await pushService.getToken()).trim().length > 0);
          return;
        case 'openNotificationSettings':
          await notificationManager.openNotificationSettings(this.context);
          result.success(null);
          return;
        case 'readPaste':
          result.success(await readPaste(this.context, call.argument('count') as number,
            call.argument('bytes') as number, call.argument('decoded') as number));
          return;
        case 'readDrop':
          result.success(await readFiles(call.argument('uris') as string[], call.argument('count') as number,
            call.argument('bytes') as number));
          return;
        case 'credentialKey':
          result.success(await credentialKey(call.argument('candidate')));
          return;
        case 'scanPairingQr': {
          const scan = await scanBarcode.startScanForResult(this.context, {
            scanTypes: [scanCore.ScanType.QR_CODE]
          });
          result.success(scan.originalValue);
          return;
        }
        case 'checkAppUpdate': {
          const update = await updateManager.checkAppUpdate(this.context);
          result.success(update.updateAvailable === updateManager.UpdateAvailableCode.LATER_VERSION_EXIST);
          return;
        }
        case 'showAppUpdate':
          await updateManager.showUpdateDialog(this.context);
          result.success(null);
          return;
        default:
          result.notImplemented();
      }
    } catch (error) {
      if (call.method === 'scanPairingQr' && (error as BusinessError).code === 1000500002) {
        result.success(null);
        return;
      }
      // Never forward platform exception details containing a scanned payload.
      result.error('harmony_service_failed', 'Device service unavailable', null);
    }
  }
}
