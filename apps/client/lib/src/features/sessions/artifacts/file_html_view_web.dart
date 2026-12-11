import 'dart:async';
import 'dart:js_interop';

import 'package:cosyncing_client/src/features/sessions/artifacts/html_document_lifetime.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/html_document_storage.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/session_artifact_preview_html_policy.dart';
import 'package:flutter/widgets.dart';
import 'package:web/web.dart' as web;

/// Web composites an inline frame inside the pane.
bool get canRenderHtmlInPane => true;

/// [document] is prepared once per revision; [storage] is its `localStorage`.
Widget buildInteractiveHtmlView({
  required InteractiveHtmlDocument document,
  HtmlDocumentStorage? storage,
  void Function({bool Function()? isCurrent})? onError,
  Key? key,
}) => _HtmlView(
  key: key,
  document: document,
  storage: storage,
  onError: onError,
);

class _HtmlView extends StatefulWidget {
  const _HtmlView({
    required this.document,
    this.storage,
    this.onError,
    super.key,
  });
  final InteractiveHtmlDocument document;
  final HtmlDocumentStorage? storage;
  final void Function({bool Function()? isCurrent})? onError;

  @override
  State<_HtmlView> createState() => _HtmlViewState();
}

class _HtmlViewState extends HtmlDocumentState<_HtmlView> {
  web.HTMLIFrameElement? _frame;
  late final JSFunction _visibilityChanged;
  late final JSFunction _message;

  /// The current generation's storage; null while it loads.
  Map<String, String>? _seed;

  /// Whether the saved snapshot was read, so the page may replace it.
  bool _persist = false;

  @override
  void initState() {
    super.initState();
    _visibilityChanged = ((web.Event _) {
      // Destroy before another Flutter frame, including while the tab is
      // frozen.
      if (mounted) setState(replaceDocument);
    }).toJS;
    _message = ((web.MessageEvent event) {
      final window = _frame?.contentWindow;
      final storage = widget.storage;
      final data = event.data;
      // Only the wrapper this view created relays, and only its own child.
      if (window == null ||
          storage == null ||
          !_persist ||
          !event.source.strictEquals(window).toDart ||
          !data.isA<JSString>()) {
        return;
      }
      final items = decodeInteractiveHtmlStorageMessage(
        (data! as JSString).toDart,
      );
      if (items != null) unawaited(storage.save(items));
    }).toJS;
    web.document.addEventListener('visibilitychange', _visibilityChanged);
    web.window.addEventListener('message', _message);
  }

  @override
  void startDocument(int generation) {
    final storage = widget.storage;
    _persist = false;
    if (storage == null) {
      _seed = const {};
      return;
    }
    _seed = null;
    storage.load().then(
      (items) {
        if (!isCurrentDocument(generation)) return;
        setState(() {
          _seed = items;
          _persist = true;
        });
      },
      onError: (Object _) {
        // The page still runs, keeping storage for its own lifetime. An
        // unread snapshot is never replaced by one that started empty.
        if (isCurrentDocument(generation)) setState(() => _seed = const {});
      },
    );
  }

  @override
  void stopDocument() {
    _seed = null;
    final frame = _frame;
    _frame = null;
    if (frame == null) return;
    // Removes the wrapper and all of its execution contexts.
    frame
      ..onerror = null
      ..remove()
      ..srcdoc = ''.toJS;
  }

  @override
  void didUpdateWidget(covariant _HtmlView oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.document != widget.document ||
        oldWidget.storage != widget.storage) {
      replaceDocument();
    }
  }

  @override
  void dispose() {
    web.document.removeEventListener('visibilitychange', _visibilityChanged);
    web.window.removeEventListener('message', _message);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final seed = _seed;
    if (!documentActive || seed == null || web.document.hidden) {
      return const SizedBox.expand();
    }
    final generation = documentGeneration;
    return HtmlElementView.fromTagName(
      key: ValueKey(generation),
      // Flutter owns this container; we own only its child iframe.
      tagName: 'div',
      onElementCreated: (element) {
        if (!isCurrentDocument(generation) || web.document.hidden) return;
        final container = element as web.HTMLElement;
        container.style.cssText = 'width:100%;height:100%';
        final frame = web.HTMLIFrameElement()
          ..setAttribute('sandbox', 'allow-scripts')
          ..setAttribute('referrerpolicy', 'no-referrer')
          ..setAttribute('title', 'HTML')
          ..style.cssText = 'border:none;width:100%;height:100%'
          ..onerror = ((web.Event _) {
            if (isCurrentDocument(generation)) {
              widget.onError?.call(
                isCurrent: () => isCurrentDocument(generation),
              );
            }
          }).toJS
          ..srcdoc = widget.document.wrapper(seed).toJS;
        _frame = frame;
        container.appendChild(frame);
      },
    );
  }
}
