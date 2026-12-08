import 'dart:async';

import 'package:cosyncing_client/src/platform/desktop/desktop_keep_running.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Keeps the platform's own window chrome on the app's resolved light/dark
/// mode, whether it follows the system or is forced in Settings.
///
/// - Status bar (Android, iOS): dark icons over the light theme, light icons
///   over the dark one. Screens with an app bar set their own, deeper region.
///   Only brightness is set: no bar colours (the web maps the status bar
///   colour to the page's `theme-color`), and not the Android navigation bar,
///   whose background stays the window theme's black on Android 14 and older.
/// - Windows title bar: the runner is told the mode, so the frame matches.
///
/// Installed once at the [MaterialApp.builder] root, below the app [Theme].
class SystemChromeFollowsTheme extends ConsumerStatefulWidget {
  /// Wraps [child], the rest of the app.
  const SystemChromeFollowsTheme({required this.child, super.key});

  /// The app below the builder root.
  final Widget child;

  @override
  ConsumerState<SystemChromeFollowsTheme> createState() =>
      _SystemChromeFollowsThemeState();
}

class _SystemChromeFollowsThemeState
    extends ConsumerState<SystemChromeFollowsTheme> {
  static const _overDarkTheme = SystemUiOverlayStyle(
    statusBarIconBrightness: Brightness.light,
    statusBarBrightness: Brightness.dark,
  );
  static const _overLightTheme = SystemUiOverlayStyle(
    statusBarIconBrightness: Brightness.dark,
    statusBarBrightness: Brightness.light,
  );

  bool? _sentDarkFrame;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final dark = Theme.of(context).brightness == Brightness.dark;
    if (kIsWeb ||
        defaultTargetPlatform != TargetPlatform.windows ||
        _sentDarkFrame == dark) {
      return;
    }
    _sentDarkFrame = dark;
    unawaited(
      ref
          .read(desktopWindowChannelProvider)
          .setDarkFrame(dark: dark)
          .catchError((Object _) {
            // An older runner keeps the title bar on the system's mode.
          }),
    );
  }

  @override
  Widget build(BuildContext context) {
    final dark = Theme.of(context).brightness == Brightness.dark;
    return AnnotatedRegion<SystemUiOverlayStyle>(
      value: dark ? _overDarkTheme : _overLightTheme,
      child: widget.child,
    );
  }
}
