import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

/// The CPF embedding adds an enum case absent from upstream Flutter.
bool isHarmonyPlatform(TargetPlatform platform) => platform.name == 'ohos';

/// True only in the native HarmonyOS embedding.
bool get isHarmonyDevice => !kIsWeb && isHarmonyPlatform(defaultTargetPlatform);

/// Mobile interactions shared by the three phone and tablet clients.
bool isHandheld(TargetPlatform platform) =>
    platform == TargetPlatform.android ||
    platform == TargetPlatform.iOS ||
    isHarmonyPlatform(platform);

/// Device services provided by EntryAbility.
const harmonyServices = MethodChannel('com.cosyncing.client/harmony');

/// Platforms that export cached files through an OS document URI.
bool get usesDocumentExport =>
    !kIsWeb &&
    (defaultTargetPlatform == TargetPlatform.android || isHarmonyDevice);
