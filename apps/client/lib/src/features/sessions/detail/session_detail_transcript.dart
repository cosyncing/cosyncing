part of 'session_detail_page.dart';

/// Keeps a following viewport pinned to the real tail during layout (U5b).
///
/// U5's opening reveal stays exactly as it is: it is the only correct answer
/// for an authoritative transcript REPLACEMENT, where the list must not paint
/// at all until the actual last row is measured. This physics covers the other,
/// far more frequent case — ordinary growth of an already-visible transcript.
///
/// The old mechanism was a post-frame `jumpTo(maxScrollExtent)` re-armed from
/// every build. That is one frame too late by construction: appending the
/// optimistic prompt, a streamed chunk, a tool row, or the terminal footer
/// paints once at the pre-append offset (the new content below the fold), and
/// only then corrects — the visible drop. And because a lazy list's
/// `maxScrollExtent` is an ESTIMATE until the trailing rows are built, the
/// correction itself lands short of or past the real end, which is the upward
/// reflection that follows.
///
/// [ScrollPhysics.adjustPositionForNewDimensions] is called from
/// `ScrollPosition.applyContentDimensions` — inside layout, before anything is
/// painted — and a returned offset is applied with `correctPixels`, which makes
/// the viewport re-run layout in the SAME frame. Pinning to the new extent
/// means every painted frame is already settled on the tail, and each later
/// estimate correction re-pins the same way. No animation, no timer, no delay,
/// no repeated post-frame chase, and nothing is hidden while it happens.
///
/// A reader who is not following the tail is held in place by the scroll
/// position instead (see [_TranscriptScrollPosition]).
class _TailFollowingScrollPhysics extends ScrollPhysics {
  const _TailFollowingScrollPhysics({
    required this.shouldFollowTail,
    super.parent,
  });

  /// Read at correction time, never captured: the user scrolling away must stop
  /// the correction on the very next layout, not on the next rebuild.
  final bool Function() shouldFollowTail;

  @override
  _TailFollowingScrollPhysics applyTo(ScrollPhysics? ancestor) =>
      _TailFollowingScrollPhysics(
        shouldFollowTail: shouldFollowTail,
        parent: buildParent(ancestor),
      );

  @override
  double adjustPositionForNewDimensions({
    required ScrollMetrics oldPosition,
    required ScrollMetrics newPosition,
    required bool isScrolling,
    required double velocity,
  }) {
    final adjusted = super.adjustPositionForNewDimensions(
      oldPosition: oldPosition,
      newPosition: newPosition,
      isScrolling: isScrolling,
      velocity: velocity,
    );
    // A drag or a fling owns the offset outright; correcting under the user's
    // finger is the one motion that would feel like the view fighting back.
    if (isScrolling || velocity != 0) return adjusted;
    if (!shouldFollowTail()) return adjusted;
    return newPosition.maxScrollExtent;
  }
}

/// Creates the transcript's scroll position (see [_TranscriptScrollPosition]).
final class _TranscriptScrollController extends ScrollController {
  _TranscriptScrollController({
    required this.contentEnd,
    required this.readerDrift,
  });

  /// See [_TranscriptScrollPosition.contentEnd].
  final double? Function() contentEnd;

  /// See [_TranscriptScrollPosition.readerDrift].
  final double Function(
    _TranscriptScrollPosition position,
    double minScrollExtent,
  )
  readerDrift;

  @override
  ScrollPosition createScrollPosition(
    ScrollPhysics physics,
    ScrollContext context,
    ScrollPosition? oldPosition,
  ) => _TranscriptScrollPosition(
    physics: physics,
    context: context,
    contentEnd: contentEnd,
    readerDrift: readerDrift,
    initialPixels: initialScrollOffset,
    keepScrollOffset: keepScrollOffset,
    oldPosition: oldPosition,
    debugLabel: debugLabel,
  );
}

/// The prefetch policy transcript surfaces created from now on use; tests
/// shorten or disable parts of it.
@visibleForTesting
TranscriptPrefetchPolicy? debugTranscriptPrefetchPolicy;

/// The prefetch bookkeeping of the transcript surface created last.
@visibleForTesting
TranscriptPrefetchController? debugTranscriptPrefetch;

/// The scroll position of a centered transcript.
///
/// It holds the reader's place through every layout. The transcript is a
/// centered scroll view, so rows inserted or released on either side of the
/// center never move the rows around it; what remains is a row between the
/// reader and the center changing height (a tool result, an expansion, a
/// reflow). After each layout pass, before anything is painted, the position
/// asks how far the reader's row moved ([readerDrift]) and moves the offset by
/// the same distance with `correctBy`, which makes the viewport lay out again
/// in the same frame. A drag keeps following the finger from there, and a
/// running fling is not stopped: `correctBy` makes the next pass report new
/// dimensions, and a ballistic activity then restarts from the corrected
/// offset with its current velocity.
///
/// It counts the corrections the viewport applies itself ([rebased]), so the
/// reader's row can tell a row that grew from content a sliver merely
/// re-based: a sliver that finds its estimate was off corrects the offset by
/// exactly the amount its rows moved, and nothing visible moves.
///
/// It also ends the scroll range at the last row. A centered viewport never
/// reports a maximum below zero, so when the rows from the center down are
/// shorter than the viewport it would let the list rest with the center row
/// at the top, blank space below the last row and the rows above the center
/// hidden. Ending the range at the last row's bottom instead keeps the tail
/// at the bottom of the viewport, or a transcript shorter than the viewport
/// at its top, exactly as a list that starts at its first row would.
final class _TranscriptScrollPosition extends ScrollPositionWithSingleContext {
  _TranscriptScrollPosition({
    required super.physics,
    required super.context,
    required this.contentEnd,
    required this.readerDrift,
    super.initialPixels,
    super.keepScrollOffset,
    super.oldPosition,
    super.debugLabel,
  });

  /// Where the last row's bottom is, in scroll coordinates, when it is laid
  /// out.
  final double? Function() contentEnd;

  /// How far the reader's row moved in the layout just completed, in scroll
  /// coordinates, given the new start of the range; zero when there is no
  /// reader to hold. Called only inside layout.
  final double Function(
    _TranscriptScrollPosition position,
    double minScrollExtent,
  )
  readerDrift;

  /// The sum of every [correctBy] the viewport (or a re-centering) applied.
  double rebased = 0;

  /// The sum of every correction that held the reader's row in place.
  double held = 0;

  /// The offset with every correction that moved nothing on screen taken
  /// out: it changes only when the reader scrolls.
  double get travelled => pixels - rebased - held;

  // The pointer resolver still decides which scrollable consumes the event.
  // Only extend a vertical mouse tick if it actually reaches this position.
  // Leave fine motion, diagonal trackpad gestures and touch physics alone.
  ({double input, double travel})? _wheel;

  double prepareWheel(PointerScrollEvent event) {
    final delta = event.scrollDelta.dy;
    _wheel = null;
    // Web engines can label a trackpad wheel gesture as a mouse wheel.
    if (kIsWeb ||
        event.kind != PointerDeviceKind.mouse ||
        event.scrollDelta.dx != 0 ||
        delta.abs() <= 16) {
      return delta;
    }
    final extra = math.min<double>(40, delta.abs() - 16);
    final travel = delta + delta.sign * extra;
    _wheel = (input: delta, travel: travel);
    return travel;
  }

  @override
  void pointerScroll(double delta) {
    final wheel = _wheel;
    _wheel = null;
    super.pointerScroll(
      wheel != null && wheel.input == delta ? wheel.travel : delta,
    );
  }

  /// The velocity of a fling under way, in pixels per second (positive
  /// toward the newest rows); zero when nothing is flinging.
  double get flingVelocity {
    final current = activity;
    return current is BallisticScrollActivity ? current.velocity : 0;
  }

  @override
  void correctBy(double correction) {
    rebased += correction;
    super.correctBy(correction);
  }

  @override
  bool applyContentDimensions(double minScrollExtent, double maxScrollExtent) {
    var max = maxScrollExtent;
    final end = contentEnd();
    if (end != null && hasViewportDimension) {
      final last = end - viewportDimension;
      if (last < max) max = last < minScrollExtent ? minScrollExtent : last;
    }
    if (haveDimensions) {
      final drift = readerDrift(this, minScrollExtent);
      if (drift != 0) {
        // Never further out of range than the offset already is.
        final low = pixels < minScrollExtent ? pixels : minScrollExtent;
        final high = pixels > max ? pixels : max;
        final target = (pixels + drift).clamp(low, high);
        if (target != pixels) {
          held += target - pixels;
          super.correctBy(target - pixels);
          return false;
        }
      }
    }
    return super.applyContentDimensions(minScrollExtent, max);
  }
}

/// Records a transcript row's own laid-out extent.
///
/// Row geometry is read while the viewport is still laying out (the reader
/// anchor), where reading another box's `size` is not permitted; this value
/// and the sliver's own layout offset are plain fields that are.
class _RowExtentReporter extends SingleChildRenderObjectWidget {
  const _RowExtentReporter({required super.child});

  @override
  _RenderRowExtentReporter createRenderObject(BuildContext context) =>
      _RenderRowExtentReporter();
}

class _RenderRowExtentReporter extends RenderProxyBox {
  double? laidOutHeight;
  double? laidOutWidth;

  @override
  void performLayout() {
    super.performLayout();
    laidOutHeight = size.height;
    laidOutWidth = size.width;
  }
}

/// A row's place in the transcript's scroll coordinates, where 0 is the top of
/// the center row and rows above it are negative.
typedef _RowGeometry = ({double top, double height, double width});

/// Where the last layout put the row whose [RenderObject] tree starts at
/// [element], or null when it is not laid out in a list right now.
///
/// Reads layout-owned fields only (the reporter's extent and the sliver's
/// child offset), so it is valid during layout as well as after it.
_RowGeometry? _laidOutRowGeometry(Element element) {
  final box = element.renderObject;
  if (box is! _RenderRowExtentReporter || !box.attached) return null;
  final height = box.laidOutHeight;
  final width = box.laidOutWidth;
  if (height == null || width == null) return null;
  RenderObject child = box;
  var parent = box.parent;
  while (parent != null && parent is! RenderSliverMultiBoxAdaptor) {
    child = parent;
    parent = parent.parent;
  }
  if (parent is! RenderSliverMultiBoxAdaptor) return null;
  final data = child.parentData;
  if (data is! SliverMultiBoxAdaptorParentData || data.keptAlive) return null;
  final offset = data.layoutOffset;
  if (offset == null) return null;
  // Rows above the center grow upward from it: their layout offset is the
  // distance from the center to their bottom edge.
  final reverse = parent.constraints.growthDirection == GrowthDirection.reverse;
  return (
    top: reverse ? -(offset + height) : offset,
    height: height,
    width: width,
  );
}

/// The transcript's centered scroll view, built on [_TranscriptViewport].
class _TranscriptScrollView extends CustomScrollView {
  const _TranscriptScrollView({
    super.key,
    super.controller,
    super.physics,
    super.center,
    super.scrollCacheExtent,
    super.semanticChildCount,
    super.slivers,
  });

  @override
  Widget buildViewport(
    BuildContext context,
    ViewportOffset offset,
    AxisDirection axisDirection,
    List<Widget> slivers,
  ) => _TranscriptViewport(
    axisDirection: axisDirection,
    offset: offset,
    slivers: slivers,
    center: center,
    anchor: anchor,
    scrollCacheExtent: scrollCacheExtent,
    paintOrder: paintOrder,
    clipBehavior: clipBehavior,
  );
}

class _TranscriptViewport extends Viewport {
  _TranscriptViewport({
    required super.axisDirection,
    required super.offset,
    required super.slivers,
    required super.center,
    required super.anchor,
    required super.scrollCacheExtent,
    required super.paintOrder,
    required super.clipBehavior,
  });

  @override
  RenderViewport createRenderObject(BuildContext context) =>
      _RenderTranscriptViewport(
        axisDirection: axisDirection,
        crossAxisDirection:
            crossAxisDirection ??
            Viewport.getDefaultCrossAxisDirection(context, axisDirection),
        anchor: anchor,
        offset: offset,
        scrollCacheExtent: scrollCacheExtent,
        paintOrder: paintOrder,
        clipBehavior: clipBehavior,
      );
}

/// Places the rows above the center where they are even when the center line
/// has scrolled above the viewport's top edge.
///
/// [RenderViewport] clamps the layout offset of a sliver before the center to
/// the viewport's extent once the center line is above the top edge, so every
/// row that sliver keeps laid out in its cache reports a transform pinned to
/// the top edge instead of its real place above the center. Nothing is
/// painted or hit-tested there, but selection orders and extends its
/// selectables through those transforms, and semantics reads their rects from
/// them: a page that landed above the reader during a drag selection was
/// ordered below rows it sits above, and left a hole in the copy. Only a
/// sliver with no paint extent is moved, so painting and hit testing are
/// unchanged.
final class _RenderTranscriptViewport extends RenderViewport {
  _RenderTranscriptViewport({
    required super.axisDirection,
    required super.crossAxisDirection,
    required super.offset,
    super.anchor,
    super.scrollCacheExtent,
    super.paintOrder,
    super.clipBehavior,
  });

  @override
  void updateChildLayoutOffset(
    RenderSliver child,
    double layoutOffset,
    GrowthDirection growthDirection,
  ) {
    var placed = layoutOffset;
    final center = this.center;
    if (growthDirection == GrowthDirection.reverse &&
        center != null &&
        !child.geometry!.visible) {
      final extent = axis == Axis.vertical ? size.height : size.width;
      // How far the center line sits from the viewport's leading edge; the
      // same value [RenderViewport] lays out from.
      final centerOffset =
          extent * anchor - (offset.pixels + center.centerOffsetAdjustment);
      if (centerOffset < 0) placed -= centerOffset;
    }
    super.updateChildLayoutOffset(child, placed, growthDirection);
  }
}

String _messageIdentity(AgentMessage message) {
  final type = message.type.wireValue;
  // An app-sent user row keeps ONE identity across its optimistic → queued →
  // delivered transitions: the send correlation token is the only key all
  // three emissions share, so keying by it is what stops the bubble from
  // remounting (and jumping) when the canonical echo replaces the local row.
  if (message.userMessageClientKey case final String clientKey?) {
    return 'clientkey:$type:$clientKey';
  }
  if (extractRequestIdFromMessage(message) case final String requestId
      when requestId.isNotEmpty) {
    return 'request:$type:$requestId';
  }
  final id = message.id;
  if (id != null && id.isNotEmpty) return 'id:$type:$id';
  final seq = message.seq;
  if (seq != null) return 'seq:$type:$seq';
  final rawKey = message.raw['key'];
  if (rawKey is String && rawKey.isNotEmpty) return 'rawkey:$type:$rawKey';
  return 'raw:$type:${identityHashCode(message)}';
}

String _toolTranscriptIdentity(ToolTranscriptDisplayEntry entry) {
  final callId = entry.callId;
  if (callId != null && callId.isNotEmpty) return 'call-id:$callId';
  final call = entry.call;
  if (call != null) return 'call:${_messageIdentity(call)}';
  return 'result:${_messageIdentity(entry.result!)}';
}

/// Builds a stable identity for a transcript row so positional `ListView`
/// reuse cannot re-pair a `State`-bearing row (e.g. question/permission/action)
/// with a different message after older-page prepends.
String _transcriptRowIdentity(SessionTranscriptDisplayEntry entry) =>
    switch (entry) {
      MessageTranscriptDisplayEntry(:final message) =>
        'message:${_messageIdentity(message)}',
      final ToolTranscriptDisplayEntry tool =>
        'tool:${_toolTranscriptIdentity(tool)}',
      // Named by its first call: a run grows at its end while the agent works,
      // and the line has to stay the same row.
      StepsTranscriptDisplayEntry(:final tools) =>
        'steps:${_toolTranscriptIdentity(tools.first)}',
    };

/// Test-only counter proving transcript row presentation work is bounded by
/// the retained window rather than by how much history has been paged in.
///
/// Row derivation — the identity string and the canonical message key — is
/// cached per message, per display entry, and per conversation turn, so a live
/// tail update only derives rows that actually changed. Reconciliation
/// (concatenating retained segments, de-duping identities, re-registering row
/// keys) stays deliberately linear in the RETAINED row count, which H1 bounds
/// at five pages / 500 messages / 4 MiB. Neither number grows with history
/// depth.
@visibleForTesting
final class TranscriptRowWorkCounter {
  /// Rows whose identity and canonical message key were computed from scratch.
  int derivedRows = 0;

  /// Rows reused from a cached message, entry, turn, or segment projection.
  int reusedRows = 0;

  /// Rows walked while reconciling identities and the row-key registry.
  int reconciledRows = 0;
}

/// Test-only sink for [TranscriptRowWorkCounter]; null in production builds.
@visibleForTesting
TranscriptRowWorkCounter? debugTranscriptRowWork;

/// One flattened chat row for the virtualized transcript list.
///
/// C2 groups the transcript into conversation turns, but the list stays flat so
/// N2-C's per-row virtualization, tail-follow, and anchor restoration are
/// preserved: a turn with many tool rows is still many list items, not one.
///
/// [identity] and [canonicalMessageKey] are computed once at construction, not
/// on every read: the build path reads both for every retained row, and a row
/// instance is cached for as long as the message, entry, or turn behind it
/// survives.
sealed class _ChatItem {
  const _ChatItem();

  /// Stable identity for the list registry and anchor keys.
  String get identity;

  /// Whether this row can serve as a history-anchor reference point.
  bool get isAnchorRow;

  /// Canonical controller identity used to preserve the visible decoded page.
  String? get canonicalMessageKey;
}

/// The turn's opening user message, right-aligned.
///
/// Identity is the user message's own stable identity, never the turn key: a
/// truncated leading turn's key is derived from its first content row and would
/// change under older-page prepends, breaking N2-C's anchor registry. Holding
/// the message rather than the turn is also what lets one instance outlive the
/// stitched turns that re-wrap it.
class _ChatUserItem extends _ChatItem {
  _ChatUserItem(this.message, {this.attachments = const []})
    : identity = 'user:${_messageIdentity(message)}',
      canonicalMessageKey = stableTranscriptMessageKey(message);

  final AgentMessage message;

  /// File artifacts the user sent with this prompt, drawn inside the bubble.
  final List<AgentMessage> attachments;

  @override
  final String identity;

  @override
  bool get isAnchorRow => true;

  @override
  final String? canonicalMessageKey;
}

/// One content row (model output, thinking, tool, request, error, …).
class _ChatEntryItem extends _ChatItem {
  _ChatEntryItem(this.entry, {this.ofOpenSteps = false})
    : identity = _transcriptRowIdentity(entry),
      canonicalMessageKey = stableTranscriptMessageKey(switch (entry) {
        MessageTranscriptDisplayEntry(:final message) => message,
        ToolTranscriptDisplayEntry(:final primaryMessage) => primaryMessage,
        StepsTranscriptDisplayEntry(:final tools) => tools.first.primaryMessage,
      });

  final SessionTranscriptDisplayEntry entry;

  /// Whether the row belongs to the open run of steps above it. Its identity
  /// is the same either way, so a call that is open stays open when the run
  /// around it folds or grows.
  final bool ofOpenSteps;

  @override
  final String identity;

  @override
  bool get isAnchorRow => true;

  @override
  final String? canonicalMessageKey;

  /// Every message a line of folded steps stands for; none for other rows.
  late final Set<String> foldedMessageKeys = switch (entry) {
    StepsTranscriptDisplayEntry(:final steps) => {
      for (final step in steps)
        for (final message in switch (step) {
          ToolTranscriptDisplayEntry(:final call, :final result) => [
            ?call,
            ?result,
          ],
          MessageTranscriptDisplayEntry(:final message) => [message],
          StepsTranscriptDisplayEntry() => const <AgentMessage>[],
        })
          ?stableTranscriptMessageKey(message),
    },
    _ => const {},
  };
}

/// The turn's action + runtime footer.
///
/// The footer is not an anchor row, so a leading turn's shifting key only
/// rebuilds the (stateless) footer under prepends — it never moves an anchor.
class _ChatFooterItem extends _ChatItem {
  _ChatFooterItem(this.turn) : identity = 'turn-footer:${turn.turnKey}';

  final ConversationTurn turn;

  @override
  final String identity;

  @override
  bool get isAnchorRow => false;

  @override
  String? get canonicalMessageKey => null;
}

/// Explicit omitted-range row. It prevents conversation-turn grouping from
/// pairing rows across an evicted middle range.
class _ChatHistoryGapItem extends _ChatItem {
  const _ChatHistoryGapItem(this.gap);

  final TranscriptHistoryGapSegment gap;

  @override
  String get identity => gap.id;

  @override
  bool get isAnchorRow => false;

  @override
  String? get canonicalMessageKey => null;
}

/// Returns [identities] with any repeat suffixed so every entry is unique.
///
/// The list registry maps identities to `GlobalKey`s; a duplicate would hand
/// two live rows the same key and crash the transcript. Order is preserved and
/// the first occurrence keeps its identity, so anchor stability is unaffected.
List<String> _uniqueRowIdentities(List<String> identities) {
  final seen = <String, int>{};
  return [
    for (final identity in identities)
      if (seen.update(identity, (count) => count + 1, ifAbsent: () => 0)
          case final count when count > 0)
        '$identity#$count'
      else
        identity,
  ];
}

final Expando<_FlattenedConversationTurnsCache>
_flattenedConversationTurnsCache = Expando<_FlattenedConversationTurnsCache>(
  'flattened conversation turns',
);
final Expando<_ChatUserItem> _chatUserRowCache = Expando<_ChatUserItem>(
  'transcript user row',
);
final Expando<_ChatEntryItem> _chatEntryRowCache = Expando<_ChatEntryItem>(
  'transcript entry row',
);
final Expando<_ChatEntryItem> _chatOpenStepRowCache = Expando<_ChatEntryItem>(
  'transcript open step row',
);
final Expando<_TurnRowCache> _turnRowCache = Expando<_TurnRowCache>(
  'transcript turn rows',
);

final class _FlattenedConversationTurnsCache {
  List<_ChatItem>? full;
  List<_ChatItem>? report;
}

final class _TurnRowCache {
  List<_ChatItem>? full;
  List<_ChatItem>? report;
  _ChatFooterItem? footer;
}

// Delivered files are report content, including download-only attachments.
bool _reportVisibleEntry(SessionTranscriptDisplayEntry entry) =>
    entry is MessageTranscriptDisplayEntry &&
    transcriptReportDraws(entry.message);

// A row loaded while tool calls were hidden, held without its body, draws once
// the page that replaces it arrives (see [transcriptRowBodyElided]).
bool _elidedEntry(SessionTranscriptDisplayEntry entry) => switch (entry) {
  MessageTranscriptDisplayEntry(:final message) => transcriptRowBodyElided(
    message,
  ),
  ToolTranscriptDisplayEntry(:final call, :final result) =>
    (call != null && transcriptRowBodyElided(call)) ||
        (result != null && transcriptRowBodyElided(result)),
  // Built from rows that were already filtered.
  StepsTranscriptDisplayEntry() => false,
};

_ChatUserItem _chatUserRow(
  AgentMessage message, {
  TranscriptRowWorkCounter? work,
}) {
  final cached = _chatUserRowCache[message];
  if (cached != null) {
    work?.reusedRows += 1;
    return cached;
  }
  work?.derivedRows += 1;
  return _chatUserRowCache[message] = _ChatUserItem(message);
}

_ChatEntryItem _chatEntryRow(
  SessionTranscriptDisplayEntry entry, {
  TranscriptRowWorkCounter? work,
}) {
  final cached = _chatEntryRowCache[entry];
  if (cached != null) {
    work?.reusedRows += 1;
    return cached;
  }
  work?.derivedRows += 1;
  return _chatEntryRowCache[entry] = _ChatEntryItem(entry);
}

/// The rows of [items] with every open run of steps followed by its own rows.
///
/// Which runs are open is the reader's choice and changes without the messages,
/// so it stays out of the cached rows.
List<_ChatItem> _withOpenSteps(
  List<_ChatItem> items,
  bool Function(StepsTranscriptDisplayEntry steps) isOpen,
) {
  if (!items.any((item) => _openStepsOf(item, isOpen) != null)) return items;
  return [
    for (final item in items) ...[
      item,
      if (_openStepsOf(item, isOpen) case final steps?)
        for (final step in steps.steps)
          _chatOpenStepRowCache[step] ??= _ChatEntryItem(
            step,
            ofOpenSteps: true,
          ),
    ],
  ];
}

StepsTranscriptDisplayEntry? _openStepsOf(
  _ChatItem item,
  bool Function(StepsTranscriptDisplayEntry steps) isOpen,
) {
  if (item is! _ChatEntryItem) return null;
  final entry = item.entry;
  return entry is StepsTranscriptDisplayEntry && isOpen(entry) ? entry : null;
}

/// Whether [item] is a one-line row, which stands close to another one.
///
/// Replies, prompts and open requests are text to read and keep the space the
/// reader chose around them. [isSettled] says whether a request is over, which
/// is when its card turns into a row.
bool _isLineRow(
  _ChatItem item, {
  required bool Function(String requestId) isSettled,
}) =>
    item is _ChatEntryItem &&
    switch (item.entry) {
      ToolTranscriptDisplayEntry() || StepsTranscriptDisplayEntry() => true,
      MessageTranscriptDisplayEntry(:final message) => switch (message.type) {
        AgentMessageType.modelOutput || AgentMessageType.userMessage => false,
        AgentMessageType.permissionRequest ||
        AgentMessageType.questionRequest => switch (extractRequestIdFromMessage(
          message,
        )) {
          final String id => isSettled(id),
          null => false,
        },
        _ => !message.isUserAttachment,
      },
    };

/// Rows for one conversation [turn], cached per turn and display filter.
///
/// A stitched page-boundary turn is a NEW `ConversationTurn` wrapping the SAME
/// entry objects, so this list is rebuilt while every row inside it is reused
/// from [_chatEntryRowCache] — the rebuild costs pointer copies, not identity
/// or canonical-key derivation.
List<_ChatItem> _turnRows(
  ConversationTurn turn, {
  required bool reportView,
  TranscriptRowWorkCounter? work,
}) {
  final cache = _turnRowCache[turn] ?? _TurnRowCache();
  _turnRowCache[turn] = cache;
  final cached = reportView ? cache.report : cache.full;
  if (cached != null) {
    work?.reusedRows += cached.length;
    return cached;
  }

  final items = <_ChatItem>[];
  if (turn.userMessage case final userMessage?) {
    if (turn.userAttachments.isEmpty) {
      items.add(_chatUserRow(userMessage, work: work));
    } else {
      // Not message-cached: an attachment can be delivered after its prompt
      // row, and the per-message cache would hand back the attachment-less
      // instance forever. The row identity is unchanged, so anchors hold.
      work?.derivedRows += 1;
      items.add(_ChatUserItem(userMessage, attachments: turn.userAttachments));
    }
  }
  final visible = [
    for (final entry in turn.content)
      if (reportView ? _reportVisibleEntry(entry) : !_elidedEntry(entry)) entry,
  ];
  for (final entry in reportView ? visible : foldTranscriptSteps(visible)) {
    items.add(_chatEntryRow(entry, work: work));
  }
  if (turn.hasModelText || turn.runSummary != null) {
    final footer = cache.footer;
    if (footer == null) {
      work?.derivedRows += 1;
      items.add(cache.footer = _ChatFooterItem(turn));
    } else {
      work?.reusedRows += 1;
      items.add(footer);
    }
  }
  final result = List<_ChatItem>.unmodifiable(items);
  if (reportView) {
    cache.report = result;
  } else {
    cache.full = result;
  }
  return result;
}

/// Flattens conversation [turns] into the virtualized chat row list.
List<_ChatItem> _flattenConversationTurns({
  required List<ConversationTurn> turns,
  required bool reportView,
  TranscriptRowWorkCounter? work,
}) {
  final cache =
      _flattenedConversationTurnsCache[turns] ??
      _FlattenedConversationTurnsCache();
  _flattenedConversationTurnsCache[turns] = cache;
  final cached = reportView ? cache.report : cache.full;
  if (cached != null) {
    work?.reusedRows += cached.length;
    return cached;
  }

  final items = <_ChatItem>[];
  for (final turn in turns) {
    items.addAll(_turnRows(turn, reportView: reportView, work: work));
  }
  final result = List<_ChatItem>.unmodifiable(items);
  if (reportView) {
    cache.report = result;
  } else {
    cache.full = result;
  }
  return result;
}

class _CompatibilityNotice extends StatelessWidget {
  const _CompatibilityNotice({required this.message});

  final String message;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final colors = Theme.of(context).colorScheme;
    return Container(
      key: const Key('session-detail-compatibility-notice'),
      width: double.infinity,
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
      decoration: BoxDecoration(
        color: colors.tertiaryContainer.withValues(alpha: 0.55),
        borderRadius: BorderRadius.circular(tokens.radiusMd),
      ),
      child: SelectionArea(
        child: Row(
          children: [
            Icon(Icons.system_update_alt, size: 18, color: colors.tertiary),
            const SizedBox(width: 8),
            Expanded(child: Text(message)),
          ],
        ),
      ),
    );
  }
}

final class _SemanticViewportCapture {
  const _SemanticViewportCapture({
    required this.key,
    required this.membershipGeneration,
    required this.followTail,
    this.anchorMessageKey,
    this.anchorViewportTop,
  });

  final SessionViewportKey key;
  final int membershipGeneration;
  final bool followTail;
  final String? anchorMessageKey;
  final double? anchorViewportTop;
}

class _TranscriptSurface extends ConsumerStatefulWidget {
  const _TranscriptSurface({
    required this.state,
    required this.composerTapGroup,
    required this.controller,
    required this.isConnected,
    required this.hasActiveBrokerClient,
    required this.canFork,
    required this.toolDisplayMode,
    required this.onForkFromMessage,
    required this.reportView,
    required this.toolsExpanded,
    required this.toolExpansionRevision,
    required this.bootstrapRetrying,
    required this.onRetryBootstrap,
    super.key,
  });

  final SessionDetailState state;
  final Object composerTapGroup;
  final SessionDetailController controller;
  final bool isConnected;
  final bool hasActiveBrokerClient;
  final bool canFork;
  final ToolDisplayMode toolDisplayMode;
  final ValueChanged<String> onForkFromMessage;
  final bool reportView;
  final bool toolsExpanded;
  final int toolExpansionRevision;

  /// Forwarded to the bootstrap loading treatment shown while the U5 tail
  /// reveal settles, so a failed bootstrap keeps its working retry action.
  final bool bootstrapRetrying;
  final Future<void> Function() onRetryBootstrap;

  @override
  ConsumerState<_TranscriptSurface> createState() => _TranscriptSurfaceState();
}

class _TranscriptSurfaceState extends ConsumerState<_TranscriptSurface> {
  /// Owned so the list is not the `primary` view (which would add a second,
  /// pixel-estimate-driven scrollbar on desktop), and so tail/paging behavior
  /// and the logical right-edge indicator share one position.
  late final _TranscriptScrollController _scrollController =
      _TranscriptScrollController(
        contentEnd: _contentEnd,
        readerDrift: _readerDrift,
      );
  late final FocusNode _historyShortcutFocusNode;
  final _TranscriptSelectionRegistry _selectionRegistry =
      _TranscriptSelectionRegistry();

  /// What is selected, as Markdown and as it is drawn.
  String? _selectedMarkdown;
  String? _selectedTranscriptText;
  TranscriptPlace? _pointedPlace;
  Offset? _fileSelectionPointerOrigin;
  final _fileSelectionDelegate = TranscriptSelectionDelegate();

  /// How close to the end counts as "at the bottom", in logical pixels.
  ///
  /// Not zero: a fractional layout, a resize, or the last row growing by a
  /// pixel would otherwise silently drop the user out of follow mode.
  static const double _bottomThreshold = 32;

  /// Whether new content should pull the view down.
  ///
  /// Starts true, which is what makes entering a session land on the newest
  /// message: the transcript is empty at first layout (history is loaded from
  /// the cache and then the broker, both after mount), so there is nothing to
  /// jump to yet. Rather than race that with a one-shot post-frame `jumpTo`,
  /// the surface simply follows the end of the list until the user scrolls
  /// away — which covers first paint, cache hydration, late history pages and
  /// live streaming with one rule.
  bool _followTail = true;

  /// The layout-phase tail invariant (U5b). Built once so the scroll view sees
  /// a stable physics instance across rebuilds.
  late final ScrollPhysics _transcriptPhysics = _TailFollowingScrollPhysics(
    shouldFollowTail: () => _followTail && !_tailRevealPending,
  );

  /// Whether transcript content is hidden behind the bootstrap loading
  /// treatment while the tail layout of an authoritative transcript settles
  /// (U5).
  ///
  /// A lazy variable-height list only discovers its real extent over several
  /// frames, so the opening `jumpTo(maxScrollExtent)` chase paints earlier
  /// positions before reaching the true tail — the visible drop/bounce. While
  /// this is set the list still lays out (so the extent can converge) but
  /// paints nothing; it is revealed once [_isTailSettled] confirms the actual
  /// last row's geometry, never on the estimate alone.
  bool _tailRevealPending = true;

  /// Settle attempts used by the current reveal generation (bounded, then the
  /// best-known tail is revealed rather than looping forever).
  int _tailRevealAttempts = 0;

  /// Set while a settle check is already queued.
  bool _tailRevealScheduled = false;

  /// The transcript-replacement generation this surface has consumed, or null
  /// before the first one.
  ///
  /// This is the ONLY re-arm signal for the reveal gate:
  /// [SessionDetailState.transcriptResetGeneration] advances exactly when the
  /// controller accepts a `HistoryWireEvent(reset: true)` — fresh open, cache
  /// hydration, cache replaced by broker history, retry, and the automatic
  /// reconnect replay that happens INSIDE the existing connection without a
  /// new bootstrap attempt. Display-row shape is deliberately NOT consulted —
  /// live appends, history prepends, notice/inline-row churn, and
  /// tool-projection changes all alter row identities and counts during an
  /// already-visible session without replacing it.
  int? _lastTranscriptResetGeneration;

  /// Hard bound on post-frame settle checks per reveal generation.
  static const int _maxTailRevealAttempts = 12;

  /// Index-to-key map used by the list's child-index callback.
  final Map<GlobalKey<State<StatefulWidget>>, int> _itemIndexByKey = {};

  /// Ordered list of keys for this build pass.
  final List<GlobalKey<State<StatefulWidget>>> _orderedItemKeys = [];

  /// The subset of item keys that are transcript message rows.
  final Set<GlobalKey<State<StatefulWidget>>> _messageItemKeys = {};
  final Map<GlobalKey<State<StatefulWidget>>, String>
  _messageStableKeyByItemKey = {};

  final Map<String, GlobalKey<State<StatefulWidget>>> _itemKeysByIdentity = {};
  final Map<GlobalKey<State<StatefulWidget>>, String> _identityByItemKey = {};
  final Map<String, GlobalKey<State<StatefulWidget>>>
  _itemKeyByStableMessageKey = {};

  /// The rows that stand for a closed run of steps in the current build.
  final Map<GlobalKey<State<StatefulWidget>>, _ChatEntryItem> _closedSteps = {};

  /// The runs of steps the reader opened, by the calls in them: earlier
  /// history can join a run at its front, and a failed call can split one.
  final Set<String> _openStepCalls = {};

  /// The row to hold in place through the next build, when the reader just
  /// changed what is around it.
  String? _heldRowIdentity;

  /// Currently laid-out row contexts, maintained by each row's
  /// [_TranscriptRowGeometryTracker] on mount/unmount, so one progress
  /// reading walks `O(visible rows)` — never the whole transcript.
  final Map<GlobalKey<State<StatefulWidget>>, BuildContext>
  _mountedRowContexts = {};

  /// Total flat row count of the current build, the progress denominator.
  int _totalRowCount = 0;

  final TranscriptReadingBar _readingBar = TranscriptReadingBar();

  /// Place and length of the reading bar's thumb, as parts of the bar.
  final ValueNotifier<({double place, double length})?> _progressThumb =
      ValueNotifier(null);

  /// Whether the passive indicator is currently shown (scroll activity).
  final ValueNotifier<bool> _progressActive = ValueNotifier<bool>(false);
  final ValueNotifier<bool> _showJumpLatest = ValueNotifier<bool>(false);
  Timer? _progressFadeTimer;
  bool _progressRefreshScheduled = false;

  bool _historyPageWasLoading = false;
  String? _automaticHistoryCursorInFlight;

  /// The way the reader moved while the attach had yet to bring its first
  /// history, so the page they asked for then is asked for once it has.
  TranscriptPrefetchDirection? _movedWhileAttaching;

  /// Which way the page in flight extends the transcript from the reader:
  /// earlier rows above them, or newer rows below. It names the loading row.
  bool _historyLoadUpward = true;

  /// The released range the page in flight fills, from its request through
  /// the frame it lands in; null for a page at the start of the list.
  String? _fillingRangeIdentity;

  /// Decides when the reader's movement asks for the next page (see
  /// [TranscriptPrefetchController]).
  late final TranscriptPrefetchController _prefetch =
      TranscriptPrefetchController(
        policy:
            debugTranscriptPrefetchPolicy ?? const TranscriptPrefetchPolicy(),
      );

  /// Which way the reader last moved.
  TranscriptPrefetchDirection? _movingToward;

  /// The reader's recent drag, wheel and trackpad movement, newest last, as
  /// (event time, signed distance toward the newest rows), for their speed.
  final ListQueue<({Duration time, double delta})> _movementSamples =
      ListQueue();

  /// Ends the reader's movement once it has been still for the policy's
  /// settle delay.
  Timer? _prefetchSettleTimer;

  /// Fires when a failed page may be asked for again.
  Timer? _prefetchRetryTimer;
  bool _prefetchEvaluationScheduled = false;
  ScrollMetrics? _pendingRetryMetrics;

  /// The boundary of the last page the window refused for want of room, and
  /// the row the reader was reading when it was answered (see
  /// [_awaitsReader]).
  ({String key, String readerKey})? _roomAwaited;

  /// Advances each time the transport connects again: a page asked for on
  /// an earlier connection answers nothing on this one.
  int _connectionEpoch = 0;

  /// Whether the scroll in progress began with the user's own drag, so the
  /// fling that continues it counts as the user's movement too.
  bool _userDrivenScroll = false;
  final Map<GlobalKey<State<StatefulWidget>>, TranscriptHistoryGapSegment>
  _reloadableGapByItemKey = {};

  /// Row identities of the last build, in order.
  List<String> _rowIdentities = const [];

  /// The built widget of each kept row (see [_rowSignature]), by the row's
  /// registry key.
  ///
  /// A page rebuild — every streamed chunk, every status tick — rebuilds this
  /// surface and so asks the list for every mounted row again, and a changed
  /// page re-projects its rows as new objects even where nothing in them
  /// changed. A row whose signature and [_rowWidgetInputs] are unchanged gets
  /// back the very widget it was built from, and the framework skips its whole
  /// subtree; without this, one streamed word rebuilt every row on screen.
  /// Rows read everything else they show (theme, locale, read-aloud state) in
  /// their own builds, so those still reach a kept row.
  Expando<_KeptTranscriptRow> _keptRows = Expando('kept transcript rows');

  /// What every kept row was built with besides its own item; a change
  /// drops them all.
  _TranscriptRowInputs? _rowWidgetInputs;

  /// The row the scroll view is centered on (scroll offset 0 is its top).
  ///
  /// Rows added or released above it grow the list upward and rows below it
  /// grow it downward, so neither moves what the reader sees. It changes only
  /// when a mutation reaches between it and the reader's row, or removes it;
  /// see [_resolveCenter].
  String? _centerIdentity;

  /// Advances with every re-centering, so both lists are rebuilt from the new
  /// center rather than re-indexing rows whose positions no longer hold.
  int _centerGeneration = 0;

  /// The reader anchor: the topmost visible row, where the last completed
  /// layout put it (see [_readerDrift]).
  GlobalKey<State<StatefulWidget>>? _anchorKey;
  double _anchorTop = 0;
  double _anchorHeight = 0;
  double _anchorWidth = 0;

  /// [_TranscriptScrollPosition.rebased] when the anchor was taken.
  double _anchorRebased = 0;

  /// Set when text reflows for a reason the anchor row's width cannot show (a
  /// text scale change), so the next layout keeps the reader's place inside
  /// the row proportionally.
  bool _anchorReflowPending = false;

  /// The anchor row's index when it was taken, and — when the reader was
  /// then resting at the very start of the range — that offset.
  int? _anchorIndex;
  double? _anchorStart;
  double? _lastTextScale;

  SessionViewportKey? _viewportKey;
  int? _viewportMembershipGeneration;
  SessionViewportRecord? _semanticRestoreRecord;
  GlobalKey<State<StatefulWidget>>? _semanticRestoreItemKey;
  bool _semanticViewportRestorePending = false;

  /// Whether the pending restore was armed by a transcript replacement under a
  /// mounted view, whose rows may still be where they were.
  bool _semanticRestoreAfterReset = false;
  bool _semanticViewportRestoreScheduled = false;
  int _semanticViewportRestoreAttempts = 0;
  int _semanticViewportStableChecks = 0;
  bool _viewportCaptureScheduled = false;
  late final SessionViewportRegistry _viewportRegistry;

  static const int _maxSemanticViewportRestoreAttempts = 24;
  static const int _requiredSemanticViewportStableChecks = 2;
  static const double _semanticViewportTolerance = 0.5;

  /// This page's ticker mode, followed without a build dependency: a retained
  /// page moving on or offstage must not rebuild its whole transcript just to
  /// tell the inline schedule controller.
  ValueListenable<TickerModeData>? _tickerMode;

  InlineScheduledMessageKey get _inlineTarget => InlineScheduledMessageKey(
    tool: widget.state.tool,
    sessionId: widget.state.sessionId,
  );

  bool get _hostVisible => _tickerMode?.value.enabled ?? true;

  void _followTickerMode() {
    final next = TickerMode.getValuesNotifier(context);
    if (identical(next, _tickerMode)) return;
    _tickerMode?.removeListener(_reportHostVisible);
    _tickerMode = next..addListener(_reportHostVisible);
  }

  /// The passive right-edge reading indicator. Built once: it follows its
  /// listenables, and rebuilding it with every streamed chunk only redrew the
  /// same thing.
  late final Widget _readingScrollbar = Positioned(
    top: 0,
    bottom: 0,
    right: 0,
    width: 8,
    child: _TranscriptReadingScrollbar(
      thumb: _progressThumb,
      active: _progressActive,
    ),
  );

  final _navigationRevision = ValueNotifier<int>(0);
  final Set<GlobalKey<State<StatefulWidget>>> _promptKeys = {};
  final Map<GlobalKey<State<StatefulWidget>>, TranscriptHistoryGapSegment>
  _promptGaps = {};
  bool _readingLatched = false;
  bool _promptBusy = false;
  bool _savedMessageScheduled = false;
  bool _promptWasFollowing = false;
  final List<int> _promptStopIndices = [];
  ({GlobalKey<State<StatefulWidget>>? key, String? cursor, String? blocked})?
  _promptTargetSnapshot;
  int _promptIntent = 0;
  ({int pointer, bool cancel, int intent})? _promptPress;
  String? _pendingPromptIdentity;
  String? _pendingPromptMessageKey;
  void _announcePromptNavigation(String message) {
    unawaited(
      SemanticsService.sendAnnouncement(
        View.of(context),
        message,
        Directionality.of(context),
      ),
    );
  }

  ({GlobalKey<State<StatefulWidget>>? key, String? cursor, String? blocked})?
  _previousPromptTarget() {
    final position = _transcriptPosition();
    if (position == null || !position.hasContentDimensions) return null;
    final pending = _pendingPromptIdentity;
    final pendingIndex = pending == null ? -1 : _rowIdentities.indexOf(pending);
    final reader = pendingIndex >= 0 ? null : _readerRow(position);
    if (pendingIndex < 0 && reader == null) return null;
    final start = pendingIndex >= 0
        ? pendingIndex - 1
        : (_itemIndexByKey[reader!.key] ?? 0);
    final l10n = AppLocalizations.of(context);
    for (final index in _promptStopIndices.reversed) {
      if (index > start) continue;
      final key = _orderedItemKeys[index];
      final geometry = _rowGeometry(key);
      if (pendingIndex < 0 &&
          geometry != null &&
          geometry.top - position.pixels >= 8) {
        continue;
      }
      if (_promptKeys.contains(key)) {
        if (geometry != null &&
            pendingIndex < 0 &&
            (geometry.top - 16).clamp(
                  position.minScrollExtent,
                  position.maxScrollExtent,
                ) >=
                position.pixels - 0.5) {
          // At the beginning, valid-range clamping is already the landing.
          continue;
        }
        return (key: key, cursor: null, blocked: null);
      }
      final gap = _promptGaps[key];
      if (gap != null) {
        final cursor = gap.reloadCursor;
        if (cursor != null && widget.controller.promptStartKnownAt(cursor)) {
          return null;
        }
        return (
          key: null,
          cursor: cursor,
          blocked: cursor == null || widget.state.historyGapRefused(gap)
              ? l10n.sessionHistoryPromptUnavailable
              : _promptLoadingBlock(cursor),
        );
      }
    }
    final state = widget.state;
    final cursor = state.olderHistoryCursor;
    if (cursor != null && widget.controller.promptStartKnownAt(cursor)) {
      return null;
    }
    if (state.historyStartReached &&
        cursor == null &&
        !state.activeTranscriptWindow.leadingEdgeReleased) {
      return null;
    }
    if (cursor == null &&
        !state.hasEarlierHistory &&
        !state.activeTranscriptWindow.leadingEdgeReleased &&
        state.activeTranscriptWindow.latestHistoryGap == null) {
      return null;
    }
    return (
      key: null,
      cursor: cursor,
      blocked: cursor == null
          ? l10n.sessionHistoryPromptUnavailable
          : _promptLoadingBlock(cursor),
    );
  }

  String? _promptLoadingBlock(String cursor) {
    final l10n = AppLocalizations.of(context);
    if (!widget.isConnected) return l10n.sessionHistoryPromptOffline;
    if (!widget.controller.canFindPreviousPrompt ||
        widget.state.historyPagingBlockedAt(cursor) ||
        widget.controller.promptSearchBlockedAt(cursor)) {
      return l10n.sessionHistoryPromptUnavailable;
    }
    return null;
  }

  late final Widget _jumpLatestButton = Positioned(
    right: 16,
    bottom: 16,
    child: TextFieldTapRegion(
      groupId: widget.composerTapGroup,
      child: AnimatedBuilder(
        animation: Listenable.merge([_showJumpLatest, _navigationRevision]),
        builder: (context, _) {
          final target = _promptTargetSnapshot;
          final l10n = AppLocalizations.of(context);
          return Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.end,
            children: [
              if (_promptBusy || target != null)
                Listener(
                  onPointerDown: (event) {
                    _promptPress ??= (
                      pointer: event.pointer,
                      cancel: _promptBusy,
                      intent: _promptIntent,
                    );
                  },
                  onPointerUp: (event) => _releasePromptPress(event.pointer),
                  onPointerCancel: (event) =>
                      _releasePromptPress(event.pointer, canceled: true),
                  child: IconButton.filledTonal(
                    key: const Key('session-history-previous-prompt'),
                    tooltip: _promptBusy
                        ? l10n.sessionHistoryPromptFinding
                        : target?.blocked ?? l10n.sessionHistoryPreviousPrompt,
                    onPressed: !_promptBusy && target?.blocked != null
                        ? null
                        : _activatePromptControl,
                    icon: _promptBusy
                        ? const SizedBox.square(
                            dimension: 16,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : const Icon(Icons.arrow_upward),
                  ),
                ),
              if ((_promptBusy || target != null) && _showJumpLatest.value)
                const SizedBox(height: 8),
              if (_showJumpLatest.value)
                IconButton.filledTonal(
                  key: const Key('session-history-jump-latest'),
                  onPressed: _jumpToLatest,
                  tooltip: l10n.sessionHistoryJumpLatest,
                  icon: const Icon(Icons.arrow_downward),
                ),
            ],
          );
        },
      ),
    ),
  );

  void _releasePromptPress(int pointer, {bool canceled = false}) {
    final press = _promptPress;
    if (press == null || press.pointer != pointer) return;
    if (canceled) {
      _promptPress = null;
      return;
    }
    // Tap recognition runs during this pointer-up dispatch. Keep its original
    // action until dispatch ends, even if the scan rebuilt the same button.
    scheduleMicrotask(() {
      if (_promptPress == press) _promptPress = null;
    });
  }

  void _activatePromptControl() {
    final press = _promptPress;
    if (press != null) {
      if (press.intent != _promptIntent) return;
      if (press.cancel) {
        if (_promptBusy) _cancelPromptNavigation(restoreFollow: true);
        return;
      }
      if (_promptBusy) return;
    }
    // Keyboard activation has no pointer press and uses the current action.
    if (_promptBusy) {
      _cancelPromptNavigation(restoreFollow: true);
    } else {
      unawaited(_jumpToPreviousPrompt());
    }
  }

  void _landOnMessage(
    GlobalKey<State<StatefulWidget>> key,
    String announcement,
  ) {
    // A scroll still under way would carry the list past the message.
    _transcriptPosition()?.goIdle();
    _pendingPromptIdentity = _identityByItemKey[key];
    _pendingPromptMessageKey = _messageStableKeyByItemKey[key];
    _readingLatched = true;
    _followTail = false;
    _showJumpLatest.value = true;
    _anchorKey = null;
    _announcePromptNavigation(announcement);
    setState(() {});
  }

  void _restorePromptFollow() {
    final position = _positionOrNull();
    if (_promptWasFollowing &&
        position != null &&
        position.pixels >= position.maxScrollExtent - _bottomThreshold) {
      _readingLatched = false;
      _followTail = true;
      _showJumpLatest.value = false;
    }
  }

  void _cancelPromptNavigation({required bool restoreFollow}) {
    final busy = _promptBusy;
    _promptIntent += 1;
    _promptBusy = false;
    _pendingPromptIdentity = null;
    _pendingPromptMessageKey = null;
    widget.controller.cancelPromptNavigation();
    if (busy && restoreFollow) _restorePromptFollow();
    if (busy && mounted) {
      _announcePromptNavigation(
        AppLocalizations.of(context).sessionHistoryPromptCanceled,
      );
      _navigationRevision.value += 1;
      _schedulePrefetchEvaluation();
    }
  }

  /// Leads to a message chosen in the search of the session list, once this
  /// conversation has settled on what it shows first.
  void _takeSavedMessage(SavedMessageRequest? request) {
    final session = widget.controller.arg;
    if (request == null ||
        request.session != session ||
        request.scope != widget.state.source?.storageKey ||
        _savedMessageScheduled ||
        _semanticViewportRestorePending ||
        !_hostVisible ||
        _bootstrapAwaitsHistory(widget.state.bootstrapState)) {
      return;
    }
    _savedMessageScheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _savedMessageScheduled = false;
      if (!mounted || ref.read(savedMessageRequestProvider) != request) return;
      ref.read(savedMessageRequestProvider.notifier).state = null;
      final tabs = ref.read(openSessionsControllerProvider.notifier);
      if (tabs.navigationRevision != request.navigation) return;
      unawaited(_showSavedMessage(request.messageKey));
    });
  }

  Future<void> _showSavedMessage(String messageKey) async {
    _cancelPromptNavigation(restoreFollow: true);
    final intent = ++_promptIntent;
    _promptWasFollowing = _followTail;
    _readingLatched = true;
    _followTail = false;
    _showJumpLatest.value = true;
    _promptBusy = true;
    _navigationRevision.value += 1;
    _protectVisibleHistoryRow();
    final outcome = await widget.controller.findSavedMessage(
      messageKey,
      displayMode: widget.toolDisplayMode,
    );
    if (!mounted || intent != _promptIntent) return;
    _promptBusy = false;
    if (outcome == PromptNavigationOutcome.found) {
      // The rows it brought are known once they are built.
      setState(() {});
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted && intent == _promptIntent) _showMessage(messageKey);
      });
    } else {
      _restorePromptFollow();
      if (outcome == PromptNavigationOutcome.failed) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(AppLocalizations.of(context).savedSearchGone),
          ),
        );
      }
    }
    _navigationRevision.value += 1;
    _schedulePrefetchEvaluation();
  }

  Future<void> _jumpToPreviousPrompt({
    String? resumeCursor,
    String? resumeSourceCursor,
  }) async {
    final target = _previousPromptTarget();
    if (resumeCursor != null && _promptLoadingBlock(resumeCursor) != null) {
      return;
    }
    if (resumeCursor == null && (target == null || target.blocked != null)) {
      return;
    }
    if (resumeCursor == null && target?.key != null) {
      _landOnMessage(
        target!.key!,
        AppLocalizations.of(context).sessionHistoryPreviousPrompt,
      );
      return;
    }
    final cursor = resumeCursor ?? target?.cursor;
    if (cursor == null) return;
    final intent = ++_promptIntent;
    _promptWasFollowing = _followTail;
    _readingLatched = true;
    _followTail = false;
    _showJumpLatest.value = true;
    _promptBusy = true;
    _announcePromptNavigation(
      AppLocalizations.of(context).sessionHistoryPromptFinding,
    );
    _navigationRevision.value += 1;
    _protectVisibleHistoryRow();
    final result = await widget.controller.findPreviousPrompt(
      cursor,
      sourceCursor: resumeSourceCursor,
    );
    if (!mounted || intent != _promptIntent) return;
    _promptBusy = false;
    final l10n = AppLocalizations.of(context);
    switch (result.outcome) {
      case PromptNavigationOutcome.found:
        _pendingPromptMessageKey = result.messageKey;
        _announcePromptNavigation(l10n.sessionHistoryPreviousPrompt);
        setState(() {});
      case PromptNavigationOutcome.start:
        _announcePromptNavigation(l10n.sessionHistoryPromptStart);
        _restorePromptFollow();
      case PromptNavigationOutcome.canceled:
        _announcePromptNavigation(l10n.sessionHistoryPromptCanceled);
        _restorePromptFollow();
      case PromptNavigationOutcome.failed:
      case PromptNavigationOutcome.limited:
        _restorePromptFollow();
        final canContinue = result.outcome == PromptNavigationOutcome.limited;
        final message = canContinue
            ? l10n.sessionHistoryPromptLimit
            : l10n.sessionHistoryPromptFailed;
        _announcePromptNavigation(message);
        final retryIntent = _promptIntent;
        final offerAction = canContinue || result.retryable;
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(message),
            persist: offerAction && MediaQuery.accessibleNavigationOf(context),
            showCloseIcon: true,
            action: offerAction
                ? SnackBarAction(
                    label: canContinue
                        ? l10n.sessionHistoryPromptContinue
                        : l10n.sessionHistoryPromptRetry,
                    onPressed: () {
                      if (mounted && retryIntent == _promptIntent) {
                        unawaited(
                          _jumpToPreviousPrompt(
                            resumeCursor: result.cursor,
                            resumeSourceCursor: result.sourceCursor,
                          ),
                        );
                      }
                    },
                  )
                : null,
          ),
        );
    }
    _navigationRevision.value += 1;
    _scheduleSemanticViewportCapture();
    _schedulePrefetchEvaluation();
  }

  /// The fork callback rows hold. A method, so it is the same function on
  /// every build however the page passes its own (see [_keptRows]).
  void _forkFromMessage(String messageId) =>
      widget.onForkFromMessage(messageId);

  void _reportHostVisible() {
    if (!mounted) return;
    if (!_hostVisible) _cancelPromptNavigation(restoreFollow: true);
    ref
        .read(inlineScheduledMessageControllerProvider(_inlineTarget).notifier)
        .setHostVisible(visible: _hostVisible);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _followTickerMode();
  }

  @override
  void activate() {
    super.activate();
    _followTickerMode();
  }

  @override
  void initState() {
    super.initState();
    _historyShortcutFocusNode = FocusNode(
      debugLabel: 'session-history-shortcuts',
      onKeyEvent: (_, event) => _handleHistoryKeyEvent(event),
    );
    _viewportRegistry = ref.read(sessionViewportRegistryProvider.notifier);
    _scrollController.addListener(_onScroll);
    _initializeSemanticViewport();
    _prefetch.startGeneration(_prefetchGeneration);
    debugTranscriptPrefetch = _prefetch;
  }

  @override
  void dispose() {
    _fileSelectionDelegate.dispose();
    _tickerMode?.removeListener(_reportHostVisible);
    _scheduleCapturedViewportCommit(_semanticViewportCapture());
    _progressFadeTimer?.cancel();
    _prefetchSettleTimer?.cancel();
    _prefetchRetryTimer?.cancel();
    _progressThumb.dispose();
    _progressActive.dispose();
    widget.controller.cancelPromptNavigation();
    _navigationRevision.dispose();
    _showJumpLatest.dispose();
    _selectionRegistry.dispose();
    _historyShortcutFocusNode.dispose();
    _scrollController
      ..removeListener(_onScroll)
      ..dispose();
    super.dispose();
  }

  @override
  void didUpdateWidget(_TranscriptSurface oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.state.source != widget.state.source ||
        oldWidget.state.transcriptResetGeneration !=
            widget.state.transcriptResetGeneration ||
        (oldWidget.isConnected && !widget.isConnected)) {
      _cancelPromptNavigation(restoreFollow: true);
    }
    if (oldWidget.state.source != widget.state.source) {
      _movedWhileAttaching = null;
      _viewportKey = null;
      _viewportMembershipGeneration = null;
      _semanticRestoreRecord = null;
      _semanticRestoreItemKey = null;
      _semanticViewportRestorePending = false;
      _readingLatched = false;
      _followTail = true;
      _showJumpLatest.value = false;
      _tailRevealPending = true;
      _tailRevealAttempts = 0;
      _initializeSemanticViewport();
    } else if (oldWidget.state.transcriptResetGeneration !=
            widget.state.transcriptResetGeneration &&
        !_semanticViewportRestorePending &&
        !_followTail) {
      // Capture against the still-mounted old row geometry. The build holds
      // the reader's row in place when the replacement kept it, and otherwise
      // hides the transcript until that semantic row is exact again.
      final capture = _semanticViewportCapture();
      _scheduleCapturedViewportCommit(capture);
      _armSemanticViewportRestore(capture: capture);
      _semanticRestoreAfterReset = _semanticViewportRestorePending;
    }
    if (!oldWidget.isConnected && widget.isConnected) _connectionEpoch += 1;
    if (oldWidget.isConnected != widget.isConnected ||
        oldWidget.state.sessionId != widget.state.sessionId ||
        oldWidget.state.source != widget.state.source) {
      _automaticHistoryCursorInFlight = null;
    }
    // A new session, source, connection or transcript replacement starts a
    // new generation: whatever was asked for before it answers nothing now.
    _startPrefetchGeneration();
    if (_bootstrapAwaitsHistory(oldWidget.state.bootstrapState) &&
        !_bootstrapAwaitsHistory(widget.state.bootstrapState)) {
      _resumeMovementAfterAttach();
    }
    if (oldWidget.state.historyPageLoading &&
        !widget.state.historyPageLoading) {
      _automaticHistoryCursorInFlight = null;
      _completePrefetchRequest();
    }
    // A request that waits for a background read has not been sent, so
    // neither of the two readings below says it finished.
    if (widget.controller.historyPageRequestWaiting) return;
    if (oldWidget.state.olderHistoryCursor != widget.state.olderHistoryCursor) {
      final hadRequest = _automaticHistoryCursorInFlight != null;
      _automaticHistoryCursorInFlight = null;
      // A healthy local/production page can round-trip inside one Flutter
      // frame. In that case build never observes `historyPageLoading == true`,
      // so the ordinary loading-to-ready transition never fires. Cursor
      // advancement is equivalent completion evidence, and keeps the fast path
      // from stranding the reader's remaining credit.
      if (hadRequest && !widget.state.historyPageLoading) {
        _completePrefetchRequest();
        _onHistoryPageSettled();
      }
    } else if (_automaticHistoryCursorInFlight != null &&
        !oldWidget.state.historyPageLoading &&
        !widget.state.historyPageLoading) {
      // A page into a gap, of either direction, leaves the oldest cursor
      // alone. Loading neither before nor after the request is the same
      // completion evidence: it settled before any frame showed it loading.
      _automaticHistoryCursorInFlight = null;
      _completePrefetchRequest();
      _onHistoryPageSettled();
    }
  }

  /// The rows laid out now. Never touches the estimated `maxScrollExtent`.
  Iterable<TranscriptRowGeometry> _laidOutRows(ScrollPosition position) sync* {
    for (final MapEntry(:key, value: element) in _mountedRowContexts.entries) {
      final index = _itemIndexByKey[key];
      if (index == null || !element.mounted || element is! Element) continue;
      final geometry = _laidOutRowGeometry(element);
      if (geometry == null) continue;
      yield TranscriptRowGeometry(
        index: index,
        viewportTop: geometry.top - position.pixels,
        height: geometry.height,
      );
    }
  }

  void _updateProgress() {
    if (!mounted) return;
    final position = _positionOrNull();
    if (position == null || !position.hasContentDimensions) return;
    _refreshReaderAnchor();
    if (_pendingPromptIdentity case final identity?) {
      final key = _itemKeysByIdentity[identity];
      if (key != null && _rowGeometry(key) != null) {
        _pendingPromptIdentity = null;
        _pendingPromptMessageKey = null;
      }
    }
    final target = _previousPromptTarget();
    if (target != _promptTargetSnapshot) {
      _promptTargetSnapshot = target;
      _navigationRevision.value += 1;
    }
    // The list is centered, so rows above its center have negative offsets
    // and a range can end below zero while the rows before it still scroll:
    // only the range between the two extents says whether anything does.
    if (position.maxScrollExtent - position.minScrollExtent <= 0) {
      // Nothing scrolls: no reading position to indicate.
      _progressThumb.value = null;
      _progressActive.value = false;
      return;
    }
    _readingBar.update(
      rows: _laidOutRows(position),
      totalRows: _totalRowCount,
      viewport: position.viewportDimension,
      // Corrections that held the reader or re-based the list are not the
      // reader moving.
      offset: position is _TranscriptScrollPosition
          ? position.travelled
          : position.pixels,
    );
    if (_readingBar.fraction case final place?) {
      _progressThumb.value = (place: place, length: _readingBar.length);
    }
  }

  /// Lights the passive indicator and arms its fade.
  ///
  /// Split from [_updateProgress] because the geometry reading is not legal
  /// in every context a scroll notification can arrive from (a ballistic
  /// start/stop dispatched while an extent correction applies mid-layout),
  /// while setting the flag always is.
  void _markProgressActive() {
    if (!_progressActive.value) _readingBar.rest();
    _progressActive.value = true;
    _progressFadeTimer?.cancel();
    _progressFadeTimer = Timer(const Duration(milliseconds: 1200), () {
      _progressFadeTimer = null;
      if (!mounted) return;
      // A lazy extent estimate can correct after the last notification of a
      // gesture (a trailing row re-measuring) with no rebuild at all;
      // re-read once before fading so the resting value is honest.
      _updateProgress();
      _progressActive.value = false;
    });
  }

  /// Refreshes the reading after this frame lays out (list growth, prepends,
  /// expansion) without marking scroll activity.
  void _scheduleProgressRefresh() {
    if (_progressRefreshScheduled) return;
    _progressRefreshScheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _progressRefreshScheduled = false;
      if (mounted) _updateProgress();
    });
  }

  bool _onScrollNotification(ScrollNotification notification) {
    if (notification.depth != 0) return false;
    // A fling is the user's movement as much as the drag that threw it: its
    // travel earns loading intent the way pointer movement does, so reaching a
    // released range or the loaded edge at speed asks for that side's page
    // instead of stopping there. Only a scroll that began with the user's own
    // drag or wheel/trackpad activity counts; a jump, an animation or a layout
    // correction never does.
    if (notification is UserScrollNotification) {
      _userDrivenScroll = notification.direction != ScrollDirection.idle;
    }
    if (notification is ScrollStartNotification) {
      _userDrivenScroll = notification.dragDetails != null || _userDrivenScroll;
    } else if (notification is ScrollUpdateNotification &&
        (notification.dragDetails != null || _userDrivenScroll)) {
      // After the list has moved, so the boundary ahead is measured from
      // where the reader now is. A drag's own speed comes from its pointer
      // events; a fling's from the fling.
      final delta = notification.scrollDelta ?? 0;
      if (delta > 0 && _readingLatched) {
        _readingLatched = false;
        _onScroll();
      }
      if (delta.abs() > 0.01) {
        _recordRealScrollMovement(
          upward: delta < 0,
          physical: notification.dragDetails != null,
        );
      }
    }
    if (notification is ScrollUpdateNotification ||
        notification is ScrollEndNotification) {
      // The flag is safe to set in any notification context, but the geometry
      // reading is not: a ballistic start/stop can be dispatched while an
      // extent correction applies mid-layout, so the reading is deferred to
      // after the frame (coalesced by `_scheduleProgressRefresh`).
      if (notification is ScrollUpdateNotification) _markProgressActive();
      _scheduleProgressRefresh();
      if (notification is ScrollEndNotification) {
        _userDrivenScroll = false;
        // Flutter ends each wheel tick separately. Keep the recent samples
        // until the gesture settles so the next tick sees the reader's speed.
        _scheduleSemanticViewportCapture();
      }
    }
    return false;
  }

  /// Records the reader's own movement: a drag, the fling it threw, a wheel,
  /// a trackpad or a key; never a layout correction, a jump or a page
  /// landing. [physical] is movement under the reader's hand, as opposed to a
  /// fling carrying on after the finger left. [delta] is the signed distance
  /// toward the newest rows, with [time] its event time, for the reader's
  /// speed; a fling reports its own.
  /// Raw input uses [confirmed] false to estimate prefetch speed without
  /// treating unrecognized touch jitter as reader movement or cancellation.
  void _recordRealScrollMovement({
    required bool upward,
    bool physical = true,
    Duration? time,
    double delta = 0,
    bool confirmed = true,
  }) {
    if (confirmed) {
      _forgetMissingViewportTarget();
      _cancelPromptNavigation(restoreFollow: false);
    }
    final direction = upward
        ? TranscriptPrefetchDirection.older
        : TranscriptPrefetchDirection.newer;
    if (_movingToward != direction) _movementSamples.clear();
    _movingToward = direction;
    if (time != null && delta != 0) {
      if (_movementSamples.isNotEmpty && time < _movementSamples.last.time) {
        _movementSamples.clear();
      }
      // Some platforms timestamp several wheel ticks together. Keep the
      // distance of all of them without growing a queue of identical times.
      final sameTick =
          _movementSamples.isNotEmpty && time == _movementSamples.last.time;
      final distance = sameTick
          ? _movementSamples.removeLast().delta + delta
          : delta;
      _movementSamples.addLast((time: time, delta: distance));
      while (_movementSamples.length > 1 &&
          time - _movementSamples.first.time > _velocityWindow) {
        _movementSamples.removeFirst();
      }
    }
    _prefetch.recordMovement(direction: direction, physical: physical);
    _prefetchSettleTimer?.cancel();
    _prefetchSettleTimer = Timer(
      _prefetch.policy.settleDelay,
      _onPrefetchSettleTimer,
    );
    _evaluatePrefetch();
  }

  /// The span the reader's pointer speed is averaged over.
  static const Duration _velocityWindow = Duration(milliseconds: 100);

  // Unlike natural settling, an explicit cancellation must not resume when
  // the outstanding request finally lands on another folded page.
  void _cancelPrefetchMovement() {
    // Keep the direction for a failed boundary the reader may return to.
    // Cancel only the right to chain a successful page into another one.
    _userDrivenScroll = false;
    _prefetchSettleTimer?.cancel();
    _prefetchRetryTimer?.cancel();
    _movementSamples.clear();
    _prefetch.settle(cancelContinuation: true);
  }

  void _onPrefetchSettleTimer() {
    if (!mounted) return;
    final position = _positionOrNull();
    if (position is _TranscriptScrollPosition && position.flingVelocity != 0) {
      // Still carried by a fling: it settles when the fling ends.
      _prefetchSettleTimer = Timer(
        _prefetch.policy.settleDelay,
        _onPrefetchSettleTimer,
      );
      return;
    }
    _prefetch.settle();
    _movementSamples.clear();
  }

  /// The reader's speed toward the newest rows, in pixels per second: the
  /// fling's while one carries the list, otherwise their pointer, wheel or
  /// trackpad movement over the last [_velocityWindow].
  double _readerVelocity(ScrollPosition position) {
    if (position is _TranscriptScrollPosition && position.flingVelocity != 0) {
      return position.flingVelocity;
    }
    if (_movementSamples.isEmpty) return 0;
    final newest = _movementSamples.last.time;
    var distance = 0.0;
    for (final sample in _movementSamples) {
      if (newest - sample.time <= _velocityWindow) distance += sample.delta;
    }
    return distance *
        Duration.microsecondsPerSecond /
        _velocityWindow.inMicroseconds;
  }

  /// The time the prefetch bookkeeping runs on: the current frame's.
  Duration _prefetchNow() =>
      WidgetsBinding.instance.currentSystemFrameTimeStamp;

  /// What the prefetch bookkeeping belongs to: this session, source,
  /// connection and transcript replacement.
  Object get _prefetchGeneration => (
    widget.state.source,
    widget.state.sessionId,
    widget.state.transcriptResetGeneration,
    _connectionEpoch,
  );

  /// The server answers, or the conversation is saved whole on this device.
  bool get _canLoadEarlier =>
      widget.isConnected || widget.controller.offersSavedHistory;

  /// Whether older messages have to wait for the server's first answer. Once
  /// it could not be reached, those saved on this device are shown meanwhile.
  bool get _awaitsFirstHistory =>
      _bootstrapAwaitsHistory(widget.state.bootstrapState) &&
      !(widget.controller.offersSavedHistory &&
          widget.state.connectionStatus ==
              SessionDetailConnectionStatus.reconnecting);

  void _startPrefetchGeneration() {
    final generation = _prefetchGeneration;
    if (_prefetch.generation == generation) return;
    _prefetch.startGeneration(generation);
    _movingToward = null;
    _roomAwaited = null;
    _movementSamples.clear();
    _prefetchSettleTimer?.cancel();
    _prefetchRetryTimer?.cancel();
  }

  /// Asks for the page beyond the boundary the reader is heading for when
  /// the prefetch policy says it is time (see [TranscriptPrefetchController]).
  void _evaluatePrefetch() {
    final direction = _movingToward;
    if (direction == null ||
        !mounted ||
        _promptBusy ||
        widget.controller.promptNavigationActive) {
      return;
    }
    final state = widget.state;
    if (_awaitsFirstHistory) {
      _movedWhileAttaching = direction;
      return;
    }
    if (!_canLoadEarlier ||
        state.historyPageLoading ||
        _automaticHistoryCursorInFlight != null) {
      return;
    }
    final position = _positionOrNull();
    if (position == null ||
        !position.hasContentDimensions ||
        position.viewportDimension <= 0) {
      return;
    }
    final target = _nearestPrefetchTarget(direction, position);
    if (target == null) return;
    final decision = _prefetch.decide(
      direction: direction,
      key: target.key,
      distance: target.distance,
      velocity: _readerVelocity(position),
      viewport: position.viewportDimension,
      now: _prefetchNow(),
      // Where little is drawn (tool calls hidden), the list can end before
      // the reader is half a viewport back from where they turned.
      atEnd: direction == TranscriptPrefetchDirection.older
          ? position.pixels <= position.minScrollExtent + 0.5
          : position.pixels >= position.maxScrollExtent - 0.5,
    );
    if (decision == TranscriptPrefetchDecision.request) target.request();
    _armPrefetchRetry();
  }

  /// Asks for what the reader scrolled toward while only saved messages were
  /// shown, if they are still there. The broker answers no page until the
  /// attach has brought its first history, so nothing was asked for then.
  void _resumeMovementAfterAttach() {
    final direction = _movedWhileAttaching;
    _movedWhileAttaching = null;
    if (direction == null) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || _semanticViewportRestorePending) return;
      _recordRealScrollMovement(
        upward: direction == TranscriptPrefetchDirection.older,
        confirmed: false,
      );
    });
  }

  /// Whether the window refused the page behind [key] for want of room while
  /// the reader was in the page they are still in.
  ///
  /// The window never releases the rows the reader can see, or reaches
  /// before, a page it takes in (see [TranscriptHistoryPageRejection.noRoom]),
  /// so asking again from the same page gets the same answer; once the reader
  /// reaches another page, the rows behind them can make room.
  bool _awaitsReader(String key) {
    final awaited = _roomAwaited;
    if (awaited == null || awaited.key != key) return false;
    final reading = _firstUsefulVisibleMessage()?.stableMessageKey;
    if (reading != null &&
        widget.state.activeTranscriptWindow.holdsInOnePage(
          awaited.readerKey,
          reading,
        )) {
      return true;
    }
    _roomAwaited = null;
    return false;
  }

  /// Evaluates after this frame lays out, when a page landed or the list
  /// changed under a reader who may still be moving.
  void _schedulePrefetchEvaluation({ScrollMetrics? retryMetrics}) {
    if (_prefetchEvaluationScheduled) {
      // Input and page completions take precedence over a passive retry.
      if (_pendingRetryMetrics != null) _pendingRetryMetrics = retryMetrics;
      return;
    }
    _pendingRetryMetrics = retryMetrics;
    _prefetchEvaluationScheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _prefetchEvaluationScheduled = false;
      final metrics = _pendingRetryMetrics;
      _pendingRetryMetrics = null;
      if (!mounted) return;
      if (metrics != null) {
        // A long jump through variable-height rows can revise the estimated
        // start several times. A changed extent gets its own notification.
        final position = _positionOrNull();
        if (position == null ||
            !position.hasContentDimensions ||
            position.extentBefore != metrics.extentBefore ||
            position.extentAfter != metrics.extentAfter) {
          return;
        }
      }
      _evaluatePrefetch();
    });
    WidgetsBinding.instance.scheduleFrame();
  }

  /// Wakes the evaluation when a failed boundary's backoff passes.
  ///
  /// Only a backoff still running is waited for. Once one has passed, its
  /// boundary is asked for by the next evaluation that finds the reader
  /// there, and everything that could bring them there (their movement, a
  /// page landing, the layout changing) evaluates by itself; waking for it
  /// meanwhile would schedule a frame whose evaluation wakes for it again,
  /// for as long as the reader stays away.
  void _armPrefetchRetry() {
    _prefetchRetryTimer?.cancel();
    _prefetchRetryTimer = null;
    final now = _prefetchNow();
    final at = _prefetch.nextRetryAfter(now);
    if (at == null) return;
    _prefetchRetryTimer = Timer(at - now, () {
      _prefetchRetryTimer = null;
      if (mounted) _schedulePrefetchEvaluation();
    });
  }

  /// The boundary nearest the reader in [direction] that can load: the start
  /// of what is loaded, or a released range, with its distance beyond the
  /// viewport edge (zero on screen) and how to ask for it. A range on screen
  /// that the reader is moving away from is not one (see [_belowReader]).
  ({String key, double distance, VoidCallback request})? _nearestPrefetchTarget(
    TranscriptPrefetchDirection direction,
    ScrollPosition position,
  ) {
    final upward = direction == TranscriptPrefetchDirection.older;
    final viewport = position.viewportDimension;
    ({String key, double distance, VoidCallback request})? nearest;
    void consider(String key, double distance, VoidCallback request) {
      if (_awaitsReader(key)) return;
      final value = distance < 0 ? 0.0 : distance;
      if (nearest == null || value < nearest!.distance) {
        nearest = (key: key, distance: value, request: request);
      }
    }

    final state = widget.state;
    final cursor = state.olderHistoryCursor;
    if (upward &&
        !state.historyStartReached &&
        cursor != null &&
        cursor.isNotEmpty &&
        !state.historyPagingBlockedAt(cursor)) {
      // The list is centered, so its start is the minimum extent, not zero.
      final key = 'older:$cursor';
      consider(
        key,
        position.pixels - position.minScrollExtent,
        () =>
            _requestHistoryCursor(cursor, leadingEdge: true, prefetchKey: key),
      );
    }
    // The usual case is a contiguous window. Its leading edge is already
    // known from the scroll metrics, so neither wheel nor fling needs to
    // walk the row registry looking for geometry.
    if (_reloadableGapByItemKey.isEmpty) return nearest;
    final estimate = _mountedRowSpan();
    for (final entry in _reloadableGapByItemKey.entries) {
      final gap = entry.value;
      // A gap the broker refused a position of loads no more on this attach.
      if (state.historyGapRefused(gap)) continue;
      double? top;
      double? bottom;
      final geometry = _rowGeometry(entry.key);
      if (geometry != null) {
        top = geometry.top - position.pixels;
        bottom = top + geometry.height;
      } else if (estimate != null) {
        // Not laid out: place it by its index among the rows that are.
        final index = _itemIndexByKey[entry.key];
        if (index == null) continue;
        if (index < estimate.firstIndex) {
          bottom =
              estimate.top -
              (estimate.firstIndex - index - 1) * estimate.rowHeight -
              position.pixels;
          top = bottom - estimate.rowHeight;
        } else if (index > estimate.lastIndex) {
          top =
              estimate.bottom +
              (index - estimate.lastIndex - 1) * estimate.rowHeight -
              position.pixels;
          bottom = top + estimate.rowHeight;
        }
      }
      if (top == null || bottom == null) continue;
      final onScreen = bottom >= 0 && top <= viewport;
      final key = 'gap:${gap.id}';
      void request() => _requestGapFill(gap, upward: upward, prefetchKey: key);
      if (onScreen) {
        if (_belowReader(top, viewport) != upward) consider(key, 0, request);
      } else if (upward && bottom < 0) {
        consider(key, -bottom, request);
      } else if (!upward && top > viewport) {
        consider(key, top - viewport, request);
      }
    }
    return nearest;
  }

  /// The laid-out rows' first and last index, their extent, and their mean
  /// height, for placing rows that are not laid out.
  ({
    int firstIndex,
    int lastIndex,
    double top,
    double bottom,
    double rowHeight,
  })?
  _mountedRowSpan() {
    int? firstIndex;
    int? lastIndex;
    double? top;
    double? bottom;
    for (final entry in _mountedRowContexts.entries) {
      final index = _itemIndexByKey[entry.key];
      final element = entry.value;
      if (index == null || !element.mounted || element is! Element) continue;
      final geometry = _laidOutRowGeometry(element);
      if (geometry == null) continue;
      if (firstIndex == null || index < firstIndex) {
        firstIndex = index;
        top = geometry.top;
      }
      if (lastIndex == null || index > lastIndex) {
        lastIndex = index;
        bottom = geometry.top + geometry.height;
      }
    }
    if (firstIndex == null || lastIndex == null || top == null) return null;
    final rows = lastIndex - firstIndex + 1;
    return (
      firstIndex: firstIndex,
      lastIndex: lastIndex,
      top: top,
      bottom: bottom!,
      rowHeight: (bottom - top) / rows,
    );
  }

  /// Settles the prefetch bookkeeping for the page that just finished,
  /// successful or not.
  void _completePrefetchRequest() {
    if (_prefetch.inFlightKey == null) return;
    final now = _prefetchNow();
    final reading = widget.controller.lastHistoryPageAwaitsReader
        ? _firstUsefulVisibleMessage()?.stableMessageKey
        : null;
    _roomAwaited = reading == null
        ? null
        : (key: _prefetch.inFlightKey!, readerKey: reading);
    if (widget.state.historyPageError == null) {
      _prefetch.finish(now, applied: true);
    } else {
      _prefetch.fail(
        now,
        transient: isTransientHistoryPageErrorCode(
          widget.state.historyPageErrorCode,
        ),
      );
    }
    _armPrefetchRetry();
  }

  /// Settles a request the controller declined to send. Its refusal is in
  /// the state the next build brings. A local decline without a broker error
  /// remains transient; only a recorded permanent error blocks this edge.
  void _declinePrefetchRequest(String key) {
    if (_prefetch.inFlightKey != key) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || _prefetch.inFlightKey != key) return;
      final code = widget.state.historyPageErrorCode;
      _prefetch.fail(
        _prefetchNow(),
        transient:
            widget.state.historyPageError == null ||
            isTransientHistoryPageErrorCode(code),
      );
      _armPrefetchRetry();
    });
    WidgetsBinding.instance.scheduleFrame();
  }

  /// Loads into [gap].
  ///
  /// The rows always arrive next to the reader. Moving down, the gap fills
  /// from its older edge with a newer page where the broker pages forward
  /// (contract revision 28). Moving up, it fills from its newer edge, unless
  /// nothing loaded shows where the range began (see
  /// [TranscriptHistoryNavigation.reloadsOnlyForward]). Without forward
  /// paging, both directions page back from the newer edge.
  void _requestGapFill(
    TranscriptHistoryGapSegment gap, {
    required bool upward,
    required String prefetchKey,
  }) {
    final reload = gap.reloadCursor!;
    final forward = gap.forwardCursor;
    final fromOlderEdge =
        !upward ||
        widget.state.activeTranscriptWindow.reloadsOnlyForward(reload);
    if (fromOlderEdge &&
        forward != null &&
        widget.controller.canLoadNewerHistory) {
      _requestNewerHistoryCursor(
        forward,
        until: reload,
        upward: upward,
        range: gap.id,
        prefetchKey: prefetchKey,
      );
      return;
    }
    _requestHistoryCursor(
      reload,
      leadingEdge: false,
      upward: upward,
      range: gap.id,
      prefetchKey: prefetchKey,
    );
  }

  void _requestNewerHistoryCursor(
    String cursor, {
    required String until,
    required bool upward,
    required String range,
    required String prefetchKey,
  }) {
    if (!widget.isConnected ||
        _bootstrapAwaitsHistory(widget.state.bootstrapState) ||
        widget.state.historyPageLoading ||
        cursor.isEmpty ||
        _automaticHistoryCursorInFlight == cursor) {
      return;
    }
    _beginPrefetchRequest(prefetchKey, upward: upward);
    _automaticHistoryCursorInFlight = cursor;
    _historyLoadUpward = upward;
    _fillingRangeIdentity = range;
    _protectVisibleHistoryRow();
    unawaited(
      widget.controller.loadNewerHistory(cursor: cursor, until: until).then((
        sent,
      ) {
        // A request the controller declined never loads, so nothing would
        // release the slot.
        if (sent || !mounted || _automaticHistoryCursorInFlight != cursor) {
          return;
        }
        _automaticHistoryCursorInFlight = null;
        _declinePrefetchRequest(prefetchKey);
        _onHistoryPageSettled();
      }),
    );
  }

  void _beginPrefetchRequest(String key, {required bool upward}) {
    _prefetch
      ..begin(
        key: key,
        direction: upward
            ? TranscriptPrefetchDirection.older
            : TranscriptPrefetchDirection.newer,
      )
      ..markSent(_prefetchNow());
  }

  /// Tracks whether the user has scrolled away from the end.
  ///
  /// Reading history turns following off; scrolling back to the end turns it
  /// on again, so the user can opt back in without a dedicated control.
  void _onScroll() {
    final position = _positionOrNull();
    if (position == null) return;
    if (position is _TranscriptScrollPosition) {
      _prefetch.observeOffset(position.travelled);
    }
    final atBottom =
        !_readingLatched &&
        position.pixels >= position.maxScrollExtent - _bottomThreshold;
    if (atBottom != _followTail) {
      _followTail = atBottom;
      _showJumpLatest.value = !atBottom;
      _scheduleSemanticViewportCapture();
    }
  }

  void _requestEarlierExplicitly() {
    final state = widget.state;
    final cursor = state.olderHistoryCursor;
    final terminalFailure = state.historyPagingBlockedAt(cursor);
    if (!_canLoadEarlier ||
        state.historyStartReached ||
        state.historyPageLoading ||
        terminalFailure ||
        cursor == null ||
        cursor.isEmpty) {
      return;
    }
    // Asking explicitly is its own retry: whatever the automatic backoff
    // holds for this boundary no longer applies.
    final key = 'older:$cursor';
    _prefetch.forgetFailure(key);
    _requestHistoryCursor(cursor, leadingEdge: true, prefetchKey: key);
  }

  KeyEventResult _handleHistoryKeyEvent(KeyEvent event) {
    if (event is! KeyDownEvent && event is! KeyRepeatEvent) {
      return KeyEventResult.ignored;
    }
    final key = event.logicalKey;
    final upward =
        key == LogicalKeyboardKey.arrowUp ||
        key == LogicalKeyboardKey.pageUp ||
        key == LogicalKeyboardKey.home;
    final downward =
        key == LogicalKeyboardKey.arrowDown ||
        key == LogicalKeyboardKey.pageDown ||
        key == LogicalKeyboardKey.end;
    if (!upward && !downward) return KeyEventResult.ignored;

    if (key == LogicalKeyboardKey.end) {
      // End is explicit tail intent even when its offset is already the end.
      _jumpToLatest();
      if (!_historyShortcutFocusNode.hasFocus) {
        _historyShortcutFocusNode.requestFocus();
      }
      return KeyEventResult.handled;
    }
    // Before the jump, from what the reader was looking at when they
    // pressed it: a released range on screen is filled even when the jump
    // carries them past it.
    _movementSamples.clear();
    _recordRealScrollMovement(upward: upward);
    final position = _positionOrNull();
    if (position == null || !position.hasContentDimensions) {
      return KeyEventResult.handled;
    }
    final page = position.viewportDimension * 0.9;
    final target = switch (key) {
      LogicalKeyboardKey.home => position.minScrollExtent,
      LogicalKeyboardKey.pageUp => (position.pixels - page).clamp(
        position.minScrollExtent,
        position.maxScrollExtent,
      ),
      LogicalKeyboardKey.pageDown => (position.pixels + page).clamp(
        position.minScrollExtent,
        position.maxScrollExtent,
      ),
      LogicalKeyboardKey.arrowUp => (position.pixels - 40).clamp(
        position.minScrollExtent,
        position.maxScrollExtent,
      ),
      _ => (position.pixels + 40).clamp(
        position.minScrollExtent,
        position.maxScrollExtent,
      ),
    };
    final before = position.pixels;
    position.jumpTo(target);
    if (target > before &&
        position.pixels >= position.maxScrollExtent - _bottomThreshold) {
      _readingLatched = false;
      _onScroll();
    }
    // And again from where the jump put them.
    _schedulePrefetchEvaluation();
    // Handling the key ourselves prevents the browser's page-scroll default
    // from moving focus outside the transcript after lazy-list reshaping.
    if (!_historyShortcutFocusNode.hasFocus) {
      _historyShortcutFocusNode.requestFocus();
    }
    return KeyEventResult.handled;
  }

  void _requestHistoryCursor(
    String cursor, {
    required bool leadingEdge,
    required String prefetchKey,
    bool upward = true,
    String? range,
  }) {
    final state = widget.state;
    if (!_canLoadEarlier ||
        _awaitsFirstHistory ||
        (leadingEdge && state.historyStartReached) ||
        state.historyPageLoading ||
        cursor.isEmpty ||
        // Every automatic or explicit request passes here; a position the
        // broker refused loads no more on this attach.
        state.historyPagingBlockedAt(cursor) ||
        _automaticHistoryCursorInFlight == cursor) {
      return;
    }
    _beginPrefetchRequest(prefetchKey, upward: upward);
    _automaticHistoryCursorInFlight = cursor;
    _historyLoadUpward = upward;
    _fillingRangeIdentity = range;
    _protectVisibleHistoryRow();
    unawaited(
      widget.controller.loadEarlierHistory(cursor: cursor).then((sent) {
        // A request the controller declined never loads, so nothing would
        // release the slot.
        if (sent || !mounted || _automaticHistoryCursorInFlight != cursor) {
          return;
        }
        _automaticHistoryCursorInFlight = null;
        _declinePrefetchRequest(prefetchKey);
        _onHistoryPageSettled();
      }),
    );
  }

  /// Whether a range whose row starts at [top] in a viewport [viewport] tall
  /// sits in its lower half or below it, so the rows it holds are newer than
  /// what the reader is reading.
  static bool _belowReader(double top, double viewport) => top > viewport / 2;

  /// Whether [gap]'s row is below the reader (see [_belowReader]).
  bool _gapBelowReader(TranscriptHistoryGapSegment gap) {
    final position = _positionOrNull();
    final key = _itemKeysByIdentity[gap.id];
    if (position == null || !position.hasContentDimensions || key == null) {
      return false;
    }
    final row = _rowGeometry(key);
    if (row == null) return false;
    return _belowReader(
      row.top - position.pixels,
      position.viewportDimension,
    );
  }

  /// The bottom of the last row, when the viewport has laid it out.
  double? _contentEnd() {
    if (_orderedItemKeys.isEmpty) return null;
    final row = _rowGeometry(_orderedItemKeys.last);
    return row == null ? null : row.top + row.height;
  }

  /// Where the last layout put the row for [key] (see [_laidOutRowGeometry]).
  _RowGeometry? _rowGeometry(GlobalKey<State<StatefulWidget>> key) {
    final element = key.currentContext;
    if (element is! Element) return null;
    return _laidOutRowGeometry(element);
  }

  /// The row the reader is reading, optionally only among [survivors]: a
  /// message row over a footer, notice or gap, and the first one that starts
  /// in the upper half of the viewport over one that only reaches into it
  /// from above; failing both, the topmost row on screen.
  ///
  /// While a page fills a released range on screen, the rows on the reader's
  /// side of that range come first: below it for a page that brings the rows
  /// above them (they are moving up into it), above it for one that brings
  /// the rows below. The page then lands on the far side of the reader's row
  /// instead of pushing it away.
  ({GlobalKey<State<StatefulWidget>> key, String identity, _RowGeometry row})?
  _readerRow(
    ScrollPosition position, {
    Set<String>? survivors,
    Set<String>? visibleKeys,
  }) {
    if (!position.hasPixels || position.viewportDimension <= 0) return null;
    final viewportTop = position.pixels;
    final viewportBottom = viewportTop + position.viewportDimension;
    final rangeKey = _fillingRangeIdentity == null
        ? null
        : _itemKeysByIdentity[_fillingRangeIdentity];
    final range = rangeKey == null ? null : _rowGeometry(rangeKey);
    final onScreenRange =
        range != null &&
            range.top + range.height > viewportTop &&
            range.top < viewportBottom
        ? range
        : null;
    ({GlobalKey<State<StatefulWidget>> key, String identity, _RowGeometry row})?
    best;
    var bestIsMessage = false;
    var bestOnReaderSide = false;
    var bestStartsOnScreen = false;
    final upperHalf = viewportTop + position.viewportDimension / 2;
    for (final entry in _mountedRowContexts.entries) {
      final element = entry.value;
      if (element is! Element) continue;
      final identity = _identityByItemKey[entry.key];
      if (identity == null) continue;
      if (survivors != null && !survivors.contains(identity)) continue;
      final row = _laidOutRowGeometry(element);
      if (row == null || row.height <= 0) continue;
      if (row.top + row.height <= viewportTop || row.top >= viewportBottom) {
        continue;
      }
      if (visibleKeys != null) _collectRowKeys(entry.key, visibleKeys);
      final isMessage = _messageItemKeys.contains(entry.key);
      final onReaderSide =
          onScreenRange != null &&
          (_historyLoadUpward
              ? row.top >= onScreenRange.top + onScreenRange.height - 0.5
              : row.top + row.height <= onScreenRange.top + 0.5);
      final startsOnScreen =
          row.top >= viewportTop - 0.5 && row.top < upperHalf;
      final better =
          best == null ||
          (onReaderSide && !bestOnReaderSide) ||
          (onReaderSide == bestOnReaderSide &&
              ((isMessage && !bestIsMessage) ||
                  (isMessage == bestIsMessage &&
                      ((startsOnScreen && !bestStartsOnScreen) ||
                          (startsOnScreen == bestStartsOnScreen &&
                              row.top < best.row.top)))));
      if (better) {
        best = (key: entry.key, identity: identity, row: row);
        bestIsMessage = isMessage;
        bestOnReaderSide = onReaderSide;
        bestStartsOnScreen = startsOnScreen;
      }
    }
    return best;
  }

  /// Re-takes the reader anchor from the completed layout, and — for a
  /// transcript whose reading place is recorded at all — tells the window
  /// which row the reader is on, so a page released to fit the budget while a
  /// fling is still moving is not the one they have reached.
  void _refreshReaderAnchor() {
    final position = _transcriptPosition();
    if (position == null || !position.hasContentDimensions) return;
    // Collect membership in the same layout walk as the anchor. A live
    // event can arrive between requests, including just after a gap fills.
    // A reader at the end sees rows too: with steps folded, earlier pages they
    // loaded can still fit on screen there.
    final visibleKeys =
        _viewportKey != null &&
            _viewportMembershipGeneration != null &&
            !_semanticViewportRestorePending
        ? <String>{}
        : null;
    final reader = _readerRow(position, visibleKeys: visibleKeys);
    widget.controller.liveHistoryViewportRowKeys = visibleKeys ?? const {};
    if (reader == null) return;
    _anchorKey = reader.key;
    _anchorTop = reader.row.top;
    _anchorHeight = reader.row.height;
    _anchorWidth = reader.row.width;
    _anchorRebased = position.rebased;
    _anchorIndex = _itemIndexByKey[reader.key];
    _anchorStart = position.pixels <= position.minScrollExtent + 0.5
        ? position.pixels
        : null;
    if (visibleKeys != null && !_followTail) {
      final stableKey = _messageStableKeyByItemKey[reader.key];
      if (stableKey != null) {
        widget.controller.protectHistoryViewportAnchor(stableKey);
      }
      // A request protects the rows present when it started until its
      // loading state reaches the view. A layout in between must not clear
      // that snapshot, even when the transcript still fits on screen.
      if (widget.state.historyPageLoading) {
        widget.controller
          ..historyViewportRowKeys = visibleKeys
          ..historyReportView = widget.reportView;
      }
    }
  }

  /// How far the reader's row moved in the layout just completed (see
  /// [_TranscriptScrollPosition]).
  ///
  /// Called from inside the viewport's layout, after every row this frame
  /// needs has been laid out. The anchor is where the last completed layout
  /// put the reader's row, so the reader's own movement since — a drag, a
  /// fling, a key press, however long a page took to arrive — is already in
  /// the position and is kept; only the row's displacement by the content
  /// around it is undone.
  double _readerDrift(
    _TranscriptScrollPosition position,
    double minScrollExtent,
  ) {
    if (_followTail || _tailRevealPending || _semanticViewportRestorePending) {
      return 0;
    }
    final key = _anchorKey;
    if (key == null) return 0;
    final row = _rowGeometry(key);
    if (row == null) return 0;
    // A sliver that re-bases its rows corrects the offset by the same amount;
    // for rows in that sliver, that moved nothing the reader can see.
    final rebasedSince = position.rebased - _anchorRebased;
    final expectedTop = _anchorTop + rebasedSince;
    final pixels = position.pixels;
    var drift = row.top - expectedTop;
    final reflowed =
        _anchorReflowPending || (row.width - _anchorWidth).abs() > 0.5;
    final into = pixels - expectedTop;
    if (reflowed && _anchorHeight > 0 && into > 0 && into < _anchorHeight) {
      // The row's own text re-wrapped: keep the same share of it above the
      // reader, so the line they were on stays near the top.
      drift = row.top + into / _anchorHeight * row.height - pixels;
    }
    final start = _anchorStart;
    if (start != null &&
        _itemIndexByKey[key] == _anchorIndex &&
        (pixels - rebasedSince - start).abs() <= 0.5) {
      // A reader resting at the very start sees the rows above their row
      // too: the history notice, the start marker. With nothing inserted
      // above, one of those changing size keeps its top edge, as the start of
      // a list does, and moves what is below it.
      drift = minScrollExtent - pixels;
      _anchorStart = minScrollExtent;
    } else {
      _anchorStart = null;
    }
    _anchorTop = row.top;
    _anchorHeight = row.height;
    _anchorWidth = row.width;
    _anchorRebased = position.rebased;
    _anchorReflowPending = false;
    return drift;
  }

  bool _stepsOpen(StepsTranscriptDisplayEntry steps) =>
      _openStepCalls.isNotEmpty &&
      steps.tools.map(_toolTranscriptIdentity).any(_openStepCalls.contains);

  /// Opens or closes a run of steps where its line is.
  ///
  /// The line stays under the reader's finger and its rows go below it.
  /// Following the end instead would push the line off the top by the height
  /// of everything it opens.
  void _toggleSteps(StepsTranscriptDisplayEntry steps) {
    final calls = steps.tools.map(_toolTranscriptIdentity).toList();
    _heldRowIdentity = _transcriptRowIdentity(steps);
    _followTail = false;
    setState(() {
      if (_stepsOpen(steps)) {
        _openStepCalls.removeAll(calls);
      } else {
        _openStepCalls.addAll(calls);
      }
    });
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      // Still at the end once the run is closed, or when it was short.
      _onScroll();
      _showJumpLatest.value = !_followTail;
    });
  }

  void _jumpToLatest() {
    _cancelPrefetchMovement();
    // End wins even if a target was found and is still settling offstage.
    _finishSemanticViewportRestore();
    _cancelPromptNavigation(restoreFollow: false);
    _readingLatched = false;
    final position = _positionOrNull();
    if (position == null || !position.hasContentDimensions) return;
    _followTail = true;
    _showJumpLatest.value = false;
    _scheduleSemanticViewportCapture();
    // One jump to the best-known end; the tail physics keeps it there as the
    // lazy extent converges, so this needs no post-frame chase of its own.
    position.jumpTo(position.maxScrollExtent);
  }

  /// The single attached position, or null.
  ///
  /// [ScrollController.position] throws when a controller has no clients or
  /// more than one, which can happen for a frame while the layout swaps
  /// between the roomy and compact chat branches.
  ScrollPosition? _positionOrNull() {
    if (_scrollController.positions.length != 1) return null;
    return _scrollController.positions.first;
  }

  _TranscriptScrollPosition? _transcriptPosition() {
    final position = _positionOrNull();
    return position is _TranscriptScrollPosition ? position : null;
  }

  /// Queues one post-frame settle check for the hidden opening reveal (U5).
  ///
  /// The loop self-chains, so it also covers lazy extent corrections that
  /// arrive without a rebuild — the case a build-driven jump cannot see.
  /// `addPostFrameCallback` alone does NOT schedule a frame: when a settle
  /// step neither jumps nor reveals (the estimated extent already equals the
  /// offset while the real last row is still unmounted), nothing else may be
  /// left to produce the next frame, and the gate would stay hidden forever.
  /// So every queue also requests the frame explicitly.
  void _scheduleTailRevealSettle() {
    if (_tailRevealScheduled) return;
    _tailRevealScheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _tailRevealScheduled = false;
      if (!mounted || !_tailRevealPending) return;
      _settleTailReveal();
    });
    WidgetsBinding.instance.scheduleFrame();
  }

  /// One settle step: chase the best-known tail, then reveal only when the
  /// actual last row is laid out at it. Bounded per reveal generation; on
  /// exhaustion the best-known tail is revealed rather than looping forever.
  void _settleTailReveal() {
    // Nothing to chase: the user scrolled away before the reveal, or the
    // transcript is empty (the genuine empty state needs no settle).
    if (!_followTail || _orderedItemKeys.isEmpty) {
      _revealTail();
      return;
    }
    _tailRevealAttempts += 1;
    final position = _positionOrNull();
    if (position != null && position.hasContentDimensions) {
      final target = position.maxScrollExtent;
      // An over-estimated lazy extent can leave the offset BEYOND the real
      // end after a jump, and nothing clamps that on its own — so the chase
      // must correct in both directions, not only downward.
      if ((target - position.pixels).abs() > 0.5) position.jumpTo(target);
      if (_isTailSettled(position)) {
        _revealTail();
        return;
      }
    }
    if (_tailRevealAttempts >= _maxTailRevealAttempts) {
      _revealTail();
      return;
    }
    _scheduleTailRevealSettle();
  }

  /// Whether the actual last row is laid out and fully inside the viewport
  /// with the scroll offset at the real extent.
  ///
  /// This deliberately reads the last row's own geometry instead of trusting
  /// the lazy list's estimated `maxScrollExtent`, which converges only over
  /// several frames for variable-height rows.
  bool _isTailSettled(ScrollPosition position) {
    if (_orderedItemKeys.isEmpty) return true;
    if (!position.hasContentDimensions) return false;
    // The offset must sit AT the real extent — neither short of it nor past
    // it (an over-estimated jump can overshoot, which is not a settled tail).
    if ((position.pixels - position.maxScrollExtent).abs() > 0.5) return false;
    final last = _rowGeometry(_orderedItemKeys.last);
    if (last == null) return false;
    final rowBottom = last.top + last.height;
    final viewportBottom = position.pixels + position.viewportDimension;
    return rowBottom <= viewportBottom + 0.5;
  }

  void _revealTail() {
    if (!_tailRevealPending) return;
    setState(() => _tailRevealPending = false);
    // The shortcut Focus is initially offstage while the bounded tail-settle
    // gate runs, so its autofocus request can be skipped. Arm it once the
    // transcript is visible, but never steal focus from the composer or
    // another editor the user already entered.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      final primary = FocusManager.instance.primaryFocus;
      final focusContext = primary?.context;
      final editorOwnsFocus =
          focusContext?.widget is EditableText ||
          focusContext?.findAncestorStateOfType<EditableTextState>() != null;
      // An open question inside the transcript may hold the focus already.
      if (!editorOwnsFocus && !_historyShortcutFocusNode.hasFocus) {
        _historyShortcutFocusNode.requestFocus();
      }
    });
  }

  void _onTranscriptSelectionChanged(SelectedContent? content) {
    _selectedMarkdown = content?.plainText;
    _selectedTranscriptText = content == null
        ? null
        : _fileSelectionDelegate.drawnText;
  }

  void _focusHistoryAfterCompletedTap() {
    _historyShortcutFocusNode.requestFocus();
  }

  Widget _listenToTranscriptPointers(Widget child) => Listener(
    behavior: HitTestBehavior.translucent,
    onPointerDown: _preparePointedPlace,
    onPointerUp: (_) => _openPointedPlace(),
    // A drag moves the content with the finger, so the reader
    // heads the other way; a wheel scrolls the way it turns.
    onPointerMove: (event) {
      if (_fileSelectionPointerOrigin case final origin?) {
        if ((event.position - origin).distance > 4) {
          _pointedPlace = null;
        }
      }
      if (event.delta.dy.abs() > 0.01) {
        _recordRealScrollMovement(
          upward: event.delta.dy > 0,
          time: event.timeStamp,
          delta: -event.delta.dy,
          confirmed: false,
        );
      }
    },
    onPointerCancel: (_) {
      _pointedPlace = null;
      _cancelPrefetchMovement();
    },
    onPointerSignal: (event) {
      if (event is PointerScrollEvent) {
        final delta =
            _transcriptPosition()?.prepareWheel(event) ?? event.scrollDelta.dy;
        if (delta.abs() <= 0.01) return;
        _recordRealScrollMovement(
          upward: delta < 0,
          time: event.timeStamp,
          delta: delta,
          confirmed: false,
        );
        // The wheel moves the list after this event; the
        // boundary ahead is measured again from there.
        _schedulePrefetchEvaluation();
      }
    },
    onPointerPanZoomUpdate: (event) {
      if (event.panDelta.dy.abs() > 0.01) {
        _recordRealScrollMovement(
          upward: event.panDelta.dy > 0,
          time: event.timeStamp,
          delta: -event.panDelta.dy,
          confirmed: false,
        );
      }
    },
    child: child,
  );

  /// With Ctrl or Cmd held, a press picks the selected path, or else the
  /// address or file name under the pointer.
  void _preparePointedPlace(PointerDownEvent event) {
    _pointedPlace = null;
    _fileSelectionPointerOrigin = null;
    final keyboard = HardwareKeyboard.instance;
    if (event.buttons != kPrimaryButton ||
        !(keyboard.isControlPressed || keyboard.isMetaPressed)) {
      return;
    }
    final selected = transcriptFileReference(
      _selectedTranscriptText ?? '',
      explicit: true,
    );
    final hits = HitTestResult();
    WidgetsBinding.instance.hitTestInView(hits, event.position, event.viewId);
    // Interactive children keep their own action, even with a stale selection.
    if (hits.path.any((hit) {
      final target = hit.target;
      return target is RenderSemanticsAnnotations &&
          ((target.properties.link ?? false) ||
              (target.properties.button ?? false));
    })) {
      return;
    }
    final transform = _fileSelectionDelegate.getTransformTo(null);
    final onSelection = _fileSelectionDelegate.value.selectionRects.any(
      (rect) =>
          MatrixUtils.transformRect(transform, rect).contains(event.position),
    );
    _pointedPlace = selected != null && onSelection
        ? (file: selected, address: null)
        : transcriptPlaceUnder(hits, event.position);
    if (_pointedPlace != null) _fileSelectionPointerOrigin = event.position;
  }

  void _openPointedPlace() {
    final place = _pointedPlace;
    _pointedPlace = null;
    if (place == null) return;
    if (place.address case final address?) {
      transcriptLinkOpener?.call(address);
      return;
    }
    final scope = SessionFileLinkScope.maybeOf(context);
    if (scope?.onFind != null &&
        (scope!.linksEnabled || scope.gate == SessionFileLinkGate.unknown)) {
      scope.onFind!(place.file!);
    }
  }

  void _readTranscriptSelection(
    SelectableRegionState selection,
    List<_TranscriptSelectionMessage> selectedMessages,
  ) {
    final text = _selectedTranscriptText;
    if (text == null || text.isEmpty) return;
    selection.hideToolbar();
    final anchor = selectedMessages.firstOrNull?.message;
    unawaited(
      ref
          .read(readAloudControllerProvider.notifier)
          .speakText(
            messageKey: anchor == null
                ? 'transcript-selection'
                : resolveReadAloudIdentity(anchor) ?? _messageIdentity(anchor),
            text: text,
          ),
    );
  }

  Widget _transcriptSelectionMenu(
    BuildContext context,
    SelectableRegionState selection,
  ) {
    final fileScope = SessionFileLinkScope.maybeOf(this.context);
    final selectedFile = transcriptFileReference(
      _selectedTranscriptText ?? '',
      explicit: true,
    );
    final selectedMessages = _selectionRegistry.selectedMessages;
    final singleMessage = selectedMessages.length == 1
        ? selectedMessages.single
        : null;
    final messageId = singleMessage?.message.id;
    final canReadAloud = ref
        .read(readAloudControllerProvider)
        .capabilities
        .canAttemptSynthesis;
    return AdaptiveTextSelectionToolbar.buttonItems(
      anchors: selection.contextMenuAnchors,
      buttonItems: [
        for (final item in selection.contextMenuButtonItems)
          if (item.type != ContextMenuButtonType.selectAll) item,
        if (SessionQuoteScope.menuItem(
              this.context,
              selection,
              _selectedMarkdown,
            )
            case final quote?)
          quote,
        if (selectedFile != null &&
            fileScope?.onFind != null &&
            (fileScope!.linksEnabled ||
                fileScope.gate == SessionFileLinkGate.unknown))
          ContextMenuButtonItem(
            label: AppLocalizations.of(context).sessionSelectionFindFile,
            onPressed: () {
              selection.hideToolbar();
              fileScope.onFind!(selectedFile);
            },
          ),
        if (canReadAloud && (_selectedTranscriptText?.isNotEmpty ?? false))
          ContextMenuButtonItem(
            label: AppLocalizations.of(context).sessionSelectionReadAloud,
            onPressed: () =>
                _readTranscriptSelection(selection, selectedMessages),
          ),
        if (singleMessage != null &&
            singleMessage.canFork &&
            messageId != null &&
            messageId.isNotEmpty)
          ContextMenuButtonItem(
            label: AppLocalizations.of(context).sessionSelectionForkFromHere,
            onPressed: () {
              selection.hideToolbar();
              singleMessage.onForkFromMessage(messageId);
            },
          ),
        if (singleMessage != null)
          ContextMenuButtonItem(
            label: AppLocalizations.of(context).sessionSelectionDetails,
            onPressed: () {
              selection.hideToolbar();
              unawaited(
                showDialog<void>(
                  context: context,
                  builder: (context) =>
                      _MessageDetailsDialog(message: singleMessage.message),
                ),
              );
            },
          ),
      ],
    );
  }

  /// A page request of either direction finished (or was declined): record
  /// the reader's place, and see whether a reader still moving needs the
  /// next page.
  void _onHistoryPageSettled() {
    _forgetFillingRangeAfterFrame();
    final record = _viewportRecord();
    widget.controller.protectHistoryViewportAnchor(
      (record?.followTail ?? true) ? null : record?.anchorMessageKey,
    );
    _scheduleSemanticViewportCapture();
    _schedulePrefetchEvaluation();
  }

  /// Keeps [_fillingRangeIdentity] through the frame being built — the one
  /// the page lands in, whose re-centering still needs to know which side of
  /// the range the reader is on — and forgets it after.
  void _forgetFillingRangeAfterFrame() {
    final range = _fillingRangeIdentity;
    if (range == null) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (_fillingRangeIdentity == range && !widget.state.historyPageLoading) {
        _fillingRangeIdentity = null;
      }
    });
  }

  int? _findChildIndex(Key? key) {
    if (key == null) return null;
    if (key is! GlobalKey<State<StatefulWidget>>) return null;
    return _itemIndexByKey[key];
  }

  /// Chooses the row the scroll view is centered on for this build, from last
  /// frame's rows and geometry.
  ///
  /// The center is kept while every row from it to the reader's row is the
  /// same, in the same order, as last frame: whatever was added or released
  /// then lies beyond one of the two, and the list grows or shrinks away from
  /// the reader. Otherwise — a page landed or was released between them, the
  /// center row itself left, or the text of the rows between them reflows — the
  /// list is re-centered on the reader's row (see [_centerOn]).
  void _resolveCenter(List<String> identities, {required int preferredIndex}) {
    final previous = _rowIdentities;
    _rowIdentities = identities;
    if (identities.isEmpty) {
      _centerIdentity = null;
      return;
    }
    final pending = _pendingPromptIdentity;
    final pendingIndex = pending == null ? -1 : identities.indexOf(pending);
    if (pendingIndex >= 0) {
      // correctBy does not notify the viewport. Rebuild its slivers even
      // when this prompt was already the center, so layout applies the jump.
      _centerGeneration += 1;
      _centerIdentity = pending;
      _anchorKey = null;
      final position = _transcriptPosition();
      if (position != null) position.correctBy(-16 - position.pixels);
      return;
    }
    final oldCenter = _centerIdentity;
    final centerIndex = oldCenter == null ? -1 : identities.indexOf(oldCenter);
    final position = _transcriptPosition();
    final held = _takeHeldRow(identities);
    final reader = position == null || !position.hasContentDimensions
        ? null
        : held ?? _readerRow(position, survivors: identities.toSet());
    if (position == null || reader == null) {
      if (centerIndex >= 0) return;
      // Nothing laid out survives to hold the place: start over.
      final start = preferredIndex.clamp(0, identities.length - 1);
      _centerIdentity = identities[start];
      _centerGeneration += 1;
      _anchorKey = null;
      return;
    }
    if (held == null &&
        centerIndex >= 0 &&
        !(_anchorReflowPending && _reflowLosesReader(position, reader.row)) &&
        _runUnchanged(previous, identities, oldCenter!, reader.identity)) {
      return;
    }
    _centerOn(reader, position);
  }

  /// Whether the reader's [row] is so far from the center that rows between
  /// the two changing their height would carry it out of what is laid out,
  /// where nothing could hold it.
  bool _reflowLosesReader(
    _TranscriptScrollPosition position,
    _RowGeometry row,
  ) =>
      !_followTail &&
      !_tailRevealPending &&
      !_semanticViewportRestorePending &&
      row.top.abs() > position.viewportDimension;

  /// The width the list was last laid out at, and the center it had then.
  double? _listWidth;
  int _laidOutCenterGeneration = -1;

  /// The center for a layout [width] wide. A new width reflows every row, and
  /// it can change without a build: a pane beside the chat opens, or its line
  /// is moved.
  int _centerAtWidth(double width) {
    final reflows = _listWidth != null && (width - _listWidth!).abs() > 0.5;
    final settled = _laidOutCenterGeneration == _centerGeneration;
    _listWidth = width;
    final position = _transcriptPosition();
    // A center chosen by this very build is at the reader already, and the
    // rows are not where it says until they are laid out.
    if (reflows &&
        settled &&
        position != null &&
        position.hasContentDimensions) {
      final reader = _readerRow(position, survivors: _rowIdentities.toSet());
      if (reader != null && _reflowLosesReader(position, reader.row)) {
        _centerOn(reader, position);
      }
    }
    _laidOutCenterGeneration = _centerGeneration;
    final center = _centerIdentity;
    return center == null ? 0 : _rowIdentities.indexOf(center);
  }

  /// Centers the list on the [reader]'s row.
  ///
  /// That row becomes scroll offset 0: the offset moves by the same distance,
  /// so its place on screen is unchanged. This runs before the layout that
  /// first lays out the new center.
  void _centerOn(
    ({GlobalKey<State<StatefulWidget>> key, String identity, _RowGeometry row})
    reader,
    _TranscriptScrollPosition position,
  ) {
    _centerIdentity = reader.identity;
    _centerGeneration += 1;
    position.correctBy(-reader.row.top);
    _anchorKey = reader.key;
    _anchorTop = 0;
    _anchorHeight = reader.row.height;
    _anchorWidth = reader.row.width;
    _anchorRebased = position.rebased;
    _anchorStart = null;
  }

  /// Where last frame put the row [_heldRowIdentity] names, once.
  ({GlobalKey<State<StatefulWidget>> key, String identity, _RowGeometry row})?
  _takeHeldRow(List<String> identities) {
    final identity = _heldRowIdentity;
    _heldRowIdentity = null;
    if (identity == null || !identities.contains(identity)) return null;
    final key = _itemKeysByIdentity[identity];
    final row = key == null ? null : _rowGeometry(key);
    return row == null ? null : (key: key!, identity: identity, row: row);
  }

  /// Whether the rows from [from] to [to] (inclusive) are the same rows, in
  /// the same order, in [previous] and [next].
  static bool _runUnchanged(
    List<String> previous,
    List<String> next,
    String from,
    String to,
  ) {
    final oldFrom = previous.indexOf(from);
    final oldTo = previous.indexOf(to);
    final newFrom = next.indexOf(from);
    final newTo = next.indexOf(to);
    if (oldFrom < 0 || oldTo < 0 || newFrom < 0 || newTo < 0) return false;
    if (oldTo - oldFrom != newTo - newFrom) return false;
    final shift = newFrom - oldFrom;
    final low = oldFrom < oldTo ? oldFrom : oldTo;
    final high = oldFrom < oldTo ? oldTo : oldFrom;
    for (var index = low; index <= high; index++) {
      if (previous[index] != next[index + shift]) return false;
    }
    return true;
  }

  void _syncItemRegistry({
    required List<String> identities,
    required Set<int> messageIndices,
    required List<String?> canonicalMessageKeys,
  }) {
    final activeIdentities = identities.toSet();
    _itemKeysByIdentity.removeWhere(
      (identity, key) => !activeIdentities.contains(identity),
    );
    _orderedItemKeys.clear();
    _itemIndexByKey.clear();
    _identityByItemKey.clear();
    _messageItemKeys.clear();
    _messageStableKeyByItemKey.clear();
    _itemKeyByStableMessageKey.clear();

    for (var index = 0; index < identities.length; index++) {
      final identity = identities[index];
      final key = _itemKeysByIdentity.putIfAbsent(
        identity,
        () => GlobalKey<State<StatefulWidget>>(debugLabel: identity),
      );
      _orderedItemKeys.add(key);
      _itemIndexByKey[key] = index;
      _identityByItemKey[key] = identity;
      if (messageIndices.contains(index)) {
        _messageItemKeys.add(key);
        final stableMessageKey = canonicalMessageKeys[index];
        if (stableMessageKey != null) {
          _messageStableKeyByItemKey[key] = stableMessageKey;
          _itemKeyByStableMessageKey.putIfAbsent(stableMessageKey, () => key);
        }
      }
    }
  }

  /// Tells the window which row the reader is on as a page is requested, so
  /// the budget the page is fitted into keeps it. The position itself needs no
  /// capture here: the reader anchor is re-taken from every layout, so the
  /// page lands against where the reader is when it arrives.
  void _protectVisibleHistoryRow() {
    widget.controller
      ..historyViewportRowKeys = _visibleMessageKeys()
      ..historyReportView = widget.reportView;
    final visible = _firstUsefulVisibleMessage();
    if (visible == null) return;
    widget.controller.protectHistoryViewportAnchor(visible.stableMessageKey);
  }

  /// The canonical keys of the message rows on screen.
  ///
  /// A line of folded steps shows all of its messages, which can span pages:
  /// releasing one of those pages would change the line and leave a range
  /// beside it that is loaded again at once.
  Set<String> _visibleMessageKeys() {
    final position = _positionOrNull();
    if (position == null || position.viewportDimension <= 0) return const {};
    final keys = <String>{};
    for (final entry in _mountedRowContexts.entries) {
      final stableKey = _messageStableKeyByItemKey[entry.key];
      final element = entry.value;
      if (stableKey == null || element is! Element || !element.mounted) {
        continue;
      }
      final row = _laidOutRowGeometry(element);
      if (row == null) continue;
      final top = row.top - position.pixels;
      if (top + row.height <= 0 || top >= position.viewportDimension) continue;
      _collectRowKeys(entry.key, keys);
    }
    return keys;
  }

  void _collectRowKeys(GlobalKey<State<StatefulWidget>> key, Set<String> keys) {
    final stableKey = _messageStableKeyByItemKey[key];
    if (stableKey == null) return;
    keys
      ..add(stableKey)
      ..addAll(_closedSteps[key]?.foldedMessageKeys ?? const {});
  }

  void _initializeSemanticViewport() {
    final source = widget.state.source;
    if (source == null) return;
    final key = SessionViewportKey.forSource(
      source: source,
      tool: widget.state.tool,
      sessionId: widget.state.sessionId,
    );
    final registry = _viewportRegistry;
    final generation = registry.membershipGenerationFor(key);
    if (generation == null) return;
    _viewportKey = key;
    _viewportMembershipGeneration = generation;
    final record = registry.recordFor(key);
    if (record == null || record.membershipGeneration != generation) return;
    _followTail = record.followTail;
    _showJumpLatest.value = !record.followTail;
    if (!record.followTail &&
        record.anchorMessageKey != null &&
        record.anchorViewportTop != null) {
      _semanticRestoreRecord = record;
      _semanticViewportRestorePending = true;
      _tailRevealPending = false;
      widget.controller.protectHistoryViewportAnchor(record.anchorMessageKey);
    }
  }

  void _ensureViewportAdmission() {
    if (_viewportKey != null && _viewportMembershipGeneration != null) return;
    final source = widget.state.source;
    if (source == null) return;
    final key = SessionViewportKey.forSource(
      source: source,
      tool: widget.state.tool,
      sessionId: widget.state.sessionId,
    );
    final generation = _viewportRegistry.membershipGenerationFor(key);
    if (generation == null) return;
    _viewportKey = key;
    _viewportMembershipGeneration = generation;
  }

  SessionViewportRecord? _viewportRecord() {
    final key = _viewportKey;
    if (key == null) return null;
    return _viewportRegistry.recordFor(key);
  }

  void _scheduleSemanticViewportCapture() {
    if (_viewportCaptureScheduled) return;
    _viewportCaptureScheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _viewportCaptureScheduled = false;
      if (mounted) _captureSemanticViewport();
    });
  }

  void _captureSemanticViewport() {
    final capture = _semanticViewportCapture();
    if (capture == null) return;
    _commitSemanticViewportCapture(capture);
  }

  _SemanticViewportCapture? _semanticViewportCapture() {
    if (_semanticViewportRestorePending) return null;
    _ensureViewportAdmission();
    final key = _viewportKey;
    final generation = _viewportMembershipGeneration;
    if (key == null || generation == null) return null;
    if (_followTail) {
      return _SemanticViewportCapture(
        key: key,
        membershipGeneration: generation,
        followTail: true,
      );
    }

    final anchor = _firstUsefulVisibleMessage();
    if (anchor == null) return null;
    return _SemanticViewportCapture(
      key: key,
      membershipGeneration: generation,
      followTail: false,
      anchorMessageKey: anchor.stableMessageKey,
      anchorViewportTop: anchor.viewportTop,
    );
  }

  void _commitSemanticViewportCapture(_SemanticViewportCapture capture) {
    _viewportRegistry.capture(
      key: capture.key,
      membershipGeneration: capture.membershipGeneration,
      followTail: capture.followTail,
      anchorMessageKey: capture.anchorMessageKey,
      anchorViewportTop: capture.anchorViewportTop,
    );
    widget.controller.protectHistoryViewportAnchor(
      capture.followTail ? null : capture.anchorMessageKey,
    );
  }

  void _scheduleCapturedViewportCommit(_SemanticViewportCapture? capture) {
    if (capture == null) return;
    final registry = _viewportRegistry;
    final controller = widget.controller;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      registry.capture(
        key: capture.key,
        membershipGeneration: capture.membershipGeneration,
        followTail: capture.followTail,
        anchorMessageKey: capture.anchorMessageKey,
        anchorViewportTop: capture.anchorViewportTop,
      );
      controller.protectHistoryViewportAnchor(
        capture.followTail ? null : capture.anchorMessageKey,
      );
    });
    WidgetsBinding.instance.scheduleFrame();
  }

  ({String stableMessageKey, double viewportTop})?
  _firstUsefulVisibleMessage() {
    final position = _positionOrNull();
    if (position == null || position.viewportDimension <= 0) return null;
    for (final key in _orderedItemKeys) {
      final stableMessageKey = _messageStableKeyByItemKey[key];
      if (stableMessageKey == null) continue;
      final row = _rowGeometry(key);
      if (row == null) continue;
      final viewportTop = row.top - position.pixels;
      final viewportBottom = viewportTop + row.height;
      if (viewportBottom < 0 || viewportTop > position.viewportDimension) {
        continue;
      }
      return (stableMessageKey: stableMessageKey, viewportTop: viewportTop);
    }
    return null;
  }

  void _armSemanticViewportRestore({_SemanticViewportCapture? capture}) {
    final record = capture == null
        ? _viewportRecord()
        : SessionViewportRecord(
            followTail: capture.followTail,
            anchorMessageKey: capture.anchorMessageKey,
            anchorViewportTop: capture.anchorViewportTop,
            membershipGeneration: capture.membershipGeneration,
          );
    if (record == null ||
        record.followTail ||
        record.anchorMessageKey == null ||
        record.anchorViewportTop == null) {
      return;
    }
    _semanticRestoreRecord = record;
    _semanticRestoreItemKey = null;
    _followTail = false;
    _showJumpLatest.value = true;
    _semanticViewportRestoreAttempts = 0;
    _semanticViewportStableChecks = 0;
    _semanticViewportRestorePending = true;
    widget.controller.protectHistoryViewportAnchor(record.anchorMessageKey);
  }

  // When the saved anchor is outside the cached tail, show what is available
  // while waiting for history. Actual reading in that preview takes priority.
  void _forgetMissingViewportTarget() {
    if (!_semanticViewportRestorePending || _semanticRestoreItemKey != null) {
      return;
    }
    _semanticViewportRestorePending = false;
    _semanticRestoreRecord = null;
    _semanticViewportRestoreAttempts = 0;
    _semanticViewportStableChecks = 0;
    _scheduleSemanticViewportCapture();
  }

  void _prepareSemanticViewportRestore() {
    final afterReset = _semanticRestoreAfterReset;
    _semanticRestoreAfterReset = false;
    if (!_semanticViewportRestorePending) return;
    final record = _semanticRestoreRecord;
    final stableKey = record?.anchorMessageKey;
    if (record == null || stableKey == null) {
      _finishSemanticViewportRestore();
      return;
    }
    final target =
        _itemKeyByStableMessageKey[stableKey] ?? _closedStepsHolding(stableKey);
    if (target != null) {
      if (afterReset && _rowGeometry(target) != null) {
        // The replacement kept the row where the reader sees it. The list is
        // already centered to hold it, so there is nothing to hide, and
        // whatever gesture is moving the transcript carries on.
        _semanticViewportRestorePending = false;
        _semanticRestoreRecord = null;
        return;
      }
      _semanticRestoreItemKey = target;
      _scheduleSemanticViewportRestore();
      return;
    }
    if (_orderedItemKeys.isEmpty ||
        !_bootstrapHasSettledTranscript(widget.state)) {
      // Wait for a state change. Layout retries are only for a row that
      // actually exists, never a timer for a pending network response.
      _semanticRestoreItemKey = null;
      _semanticViewportRestoreAttempts = 0;
      _semanticViewportStableChecks = 0;
      return;
    }

    // The canonical row was genuinely compacted out. Clear that stale memory,
    // then fall back to the deterministic oldest retained message boundary.
    final viewportKey = _viewportKey;
    final generation = _viewportMembershipGeneration;
    if (viewportKey != null && generation != null) {
      final registry = _viewportRegistry;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        registry.clearRecord(
          key: viewportKey,
          membershipGeneration: generation,
        );
      });
      WidgetsBinding.instance.scheduleFrame();
    }
    _semanticRestoreItemKey = _messageItemKeys.isEmpty
        ? _orderedItemKeys.first
        : _orderedItemKeys.firstWhere(_messageItemKeys.contains);
    _semanticRestoreRecord = SessionViewportRecord(
      followTail: false,
      anchorMessageKey: _messageStableKeyByItemKey[_semanticRestoreItemKey!],
      anchorViewportTop: 0,
      membershipGeneration: generation ?? record.membershipGeneration,
    );
    _scheduleSemanticViewportRestore();
  }

  /// The line of the closed run that holds the message the reader was on. It
  /// may have had a row of its own when they left.
  GlobalKey<State<StatefulWidget>>? _closedStepsHolding(String stableKey) {
    for (final MapEntry(:key, value: item) in _closedSteps.entries) {
      if (item.foldedMessageKeys.contains(stableKey)) return key;
    }
    return null;
  }

  void _scheduleSemanticViewportRestore() {
    if (_semanticViewportRestoreScheduled) return;
    _semanticViewportRestoreScheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _semanticViewportRestoreScheduled = false;
      if (mounted) _restoreSemanticViewport();
    });
    WidgetsBinding.instance.scheduleFrame();
  }

  void _restoreSemanticViewport() {
    final targetKey = _semanticRestoreItemKey;
    if (!_semanticViewportRestorePending || targetKey == null) return;
    _semanticViewportRestoreAttempts++;
    final position = _positionOrNull();
    final record = _semanticRestoreRecord;
    if (position == null ||
        !position.hasContentDimensions ||
        record?.anchorViewportTop == null) {
      _retrySemanticViewportRestore();
      return;
    }

    if (targetKey.currentContext == null) {
      _seekSemanticViewportTarget(position, targetKey);
      _retrySemanticViewportRestore();
      return;
    }
    final target = _rowGeometry(targetKey);
    if (target == null) {
      _retrySemanticViewportRestore();
      return;
    }
    final targetOffset = (target.top - record!.anchorViewportTop!).clamp(
      position.minScrollExtent,
      position.maxScrollExtent,
    );
    final delta = targetOffset - position.pixels;
    if (delta.abs() <= _semanticViewportTolerance) {
      _semanticViewportStableChecks++;
      if (_semanticViewportStableChecks >=
          _requiredSemanticViewportStableChecks) {
        _finishSemanticViewportRestore();
      } else {
        _retrySemanticViewportRestore();
      }
      return;
    }
    _semanticViewportStableChecks = 0;
    position.jumpTo(targetOffset);
    _retrySemanticViewportRestore();
  }

  void _seekSemanticViewportTarget(
    ScrollPosition position,
    GlobalKey<State<StatefulWidget>> targetKey,
  ) {
    final targetIndex = _itemIndexByKey[targetKey];
    if (targetIndex == null || _mountedRowContexts.isEmpty) return;
    final mounted = <({int index, double offset, double height})>[];
    for (final entry in _mountedRowContexts.entries) {
      final index = _itemIndexByKey[entry.key];
      final element = entry.value;
      if (index == null || element is! Element) continue;
      final row = _laidOutRowGeometry(element);
      if (row == null) continue;
      mounted.add((index: index, offset: row.top, height: row.height));
    }
    if (mounted.isEmpty) return;
    mounted.sort((a, b) => a.index.compareTo(b.index));
    final first = mounted.first;
    final last = mounted.last;
    final averageExtent =
        mounted.fold<double>(0, (sum, row) => sum + row.height) /
        mounted.length;
    final estimated = targetIndex < first.index
        ? first.offset - (first.index - targetIndex) * averageExtent
        : last.offset + (targetIndex - last.index) * averageExtent;
    final target = estimated.clamp(
      position.minScrollExtent,
      position.maxScrollExtent,
    );
    if ((target - position.pixels).abs() > _semanticViewportTolerance) {
      position.jumpTo(target);
    }
  }

  void _retrySemanticViewportRestore() {
    if (_semanticViewportRestoreAttempts >=
        _maxSemanticViewportRestoreAttempts) {
      _finishSemanticViewportRestore();
      return;
    }
    _scheduleSemanticViewportRestore();
  }

  void _finishSemanticViewportRestore() {
    if (!_semanticViewportRestorePending) return;
    _semanticViewportRestorePending = false;
    _semanticViewportStableChecks = 0;
    _semanticViewportRestoreAttempts = 0;
    _semanticRestoreItemKey = null;
    _semanticRestoreRecord = null;
    _captureSemanticViewport();
    setState(() {});
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    // A new text size re-wraps every row without changing the reader's row
    // width, which is how the anchor otherwise recognizes a reflow.
    final textScale = MediaQuery.textScalerOf(
      context,
    ).scale(theme.textTheme.bodyMedium?.fontSize ?? 16);
    if (_lastTextScale != null && _lastTextScale != textScale) {
      _anchorReflowPending = true;
    }
    _lastTextScale = textScale;
    _takeSavedMessage(ref.watch(savedMessageRequestProvider));
    final inlineTarget = _inlineTarget;
    // Only what this surface renders: a poll's loading flip, or a refresh that
    // returns the same empty list, must not rebuild every transcript row.
    final inlineState = ref.watch(
      inlineScheduledMessageControllerProvider(
        inlineTarget,
      ).select(_InlineScheduleView.of),
    );
    // U6: the schedule controller's automatic work rides the transport state
    // this surface already renders — no probe, endpoint, or second timer. It is
    // reported rather than watched, and it is NOT part of the family key: both
    // would rebuild the notifier on every connect/disconnect frame and drop the
    // cached cards. Repeated frames of the same value are a no-op inside the
    // controller, and nothing here writes provider state during this build.
    // Onstage changes arrive through [_reportHostVisible] instead of a rebuild.
    final inlineController =
        ref.read(
            inlineScheduledMessageControllerProvider(inlineTarget).notifier,
          )
          ..setHostVisible(visible: _hostVisible)
          ..setTransportConnected(connected: widget.isConnected);
    final rowWork = debugTranscriptRowWork;
    final conversationPageSegments = widget.state
        .transcriptConversationSegments(widget.toolDisplayMode);
    final leadingTranscriptGap = widget.state.leadingTranscriptHistoryGap;
    final historyGap = widget.state.latestHistoryGap;
    final chatItems = <_ChatItem>[];
    if (leadingTranscriptGap != null) {
      chatItems.add(_ChatHistoryGapItem(leadingTranscriptGap));
    }
    for (final segment in conversationPageSegments) {
      // With tool calls hidden, a range of nothing but tool calls draws
      // nothing: no notice, and no page is asked for to fill it.
      if (segment.gapBefore case final gap?
          when !widget.reportView || gap.holdsReportRows) {
        chatItems.add(_ChatHistoryGapItem(gap));
      }
      chatItems.addAll(
        _withOpenSteps(
          _flattenConversationTurns(
            turns: segment.turns,
            reportView: widget.reportView,
            work: rowWork,
          ),
          _stepsOpen,
        ),
      );
    }
    // Requests whose resolution already arrived — locally, or from another
    // client of the shared owner (incl. `decision: external`) — must not keep a
    // live action card. The gate is the *presence* of a `*-resolved` message
    // for the requestId, not its decision value, so external/unknown/any future
    // decision all deactivate the card. Pairing is by canonical request id
    // ONLY — never by text, nearest row, event type alone, or turn position —
    // and the ids come from the canonical transcript, so the request card
    // keeps its compact outcome even though resolution frames render no
    // standalone clean-Chat row (CR2).
    // See docs/project/implementation-status.md (WP1).
    final resolvedRequestDecisions = widget.state.resolvedRequestDecisions;
    final resolvedRequestAttributions =
        widget.state.resolvedRequestAttributions;
    final resolvedQuestionAnswers = widget.state.resolvedQuestionAnswers;
    final resolvedRequestIds = resolvedRequestDecisions.keys.toSet();
    bool isSettledRequest(String requestId) =>
        resolvedRequestIds.contains(requestId) ||
        widget.state.withdrawnRequestIds.contains(requestId);
    // Permission/question cards are mutating (not prompt-class), so they ride
    // the broader gate: actionable only when the app owns input (driving or
    // active sync, incl. answer-only). On a read-only Observe session the
    // broker rejects the answer, so the buttons stay inert here too. — WP2.
    final canMutate =
        !widget.state.compatibilityReadOnly &&
        SessionControlView.fromSessionDetailState(widget.state).canMutate;
    final inlineWidgets = <Widget>[
      for (final schedule in inlineState.schedules)
        InlineScheduledMessageCard(
          schedule: schedule,
          busy: inlineState.mutatingIds.contains(schedule.id),
          onEdit: () => unawaited(
            _editInlineSchedule(context, schedule, inlineController),
          ),
          onCancel: () => unawaited(inlineController.cancel(schedule.id)),
        ),
    ];

    return ToolDisplayModeScope(
      mode: widget.toolDisplayMode,
      toolsExpanded: widget.toolsExpanded,
      expansionRevision: widget.toolExpansionRevision,
      child: Builder(
        builder: (scopedContext) {
          final showHistoryNotice =
              historyGap != null ||
              widget.state.hasEarlierHistory ||
              widget.state.historyPageLoading ||
              widget.state.historyPageError != null ||
              widget.state.historyStartReached;
          // Every explicit edit, cancellation, or manual refresh failure
          // reaches this row. A passive lifecycle refresh reaches it only when
          // the next poll cannot resolve the failure without the user —
          // authentication and structured rejections. Ordinary connectivity
          // noise records staleness in controller state instead, so a dropped
          // connection no longer paints red transcript text that a later
          // successful poll silently removes.
          final inlineError = inlineState.mutationError;
          final historyLoading = widget.state.historyPageLoading;
          // A page that finished while the reader is still moving may call
          // for the next. The page itself needs no settling: the centered
          // list and the layout-time anchor placed it already.
          if (_historyPageWasLoading && !historyLoading) {
            _forgetFillingRangeAfterFrame();
            // A whole page of finished steps can fold into the existing row.
            // A list that still fits on screen is at both ends at once.
            _schedulePrefetchEvaluation();
          }
          _historyPageWasLoading = historyLoading;
          // Which way the page in flight extends the list, and the one place
          // it loads into: the range its position is an edge of, or else the
          // start of what is loaded. The controller knows the position even
          // for a page it asked for again itself; a search shows its own
          // progress and has none here.
          final loadingUpward = _historyLoadUpward;
          final cursorInFlight = !historyLoading
              ? null
              : widget.controller.promptNavigationActive
              ? widget.controller.historyPageCursorInFlight
              : widget.controller.historyPageCursorInFlight ??
                    _automaticHistoryCursorInFlight;
          bool loadsInto(TranscriptHistoryGapSegment gap) =>
              cursorInFlight != null &&
              (cursorInFlight == gap.reloadCursor ||
                  cursorInFlight == gap.forwardCursor);
          final loadingEarlier =
              cursorInFlight != null &&
              cursorInFlight == widget.state.olderHistoryCursor &&
              !chatItems.any(
                (item) => item is _ChatHistoryGapItem && loadsInto(item.gap),
              );

          Widget wrapContextRegion(AgentMessage message, Widget child) {
            return _MessageContextRegion(
              message: message,
              canFork: widget.isConnected && widget.canFork,
              onForkFromMessage: _forkFromMessage,
              child: TranscriptMessageMetadataScope(
                timestamp: message.timestamp,
                child: child,
              ),
            );
          }

          Widget buildTurnEntryRow(SessionTranscriptDisplayEntry entry) {
            return switch (entry) {
              MessageTranscriptDisplayEntry(:final message) =>
                switch (message.type) {
                  AgentMessageType.modelOutput => wrapContextRegion(
                    message,
                    buildConversationModelOutput(scopedContext, message),
                  ),
                  AgentMessageType.thinking => wrapContextRegion(
                    message,
                    buildConversationThinkingRow(scopedContext, message),
                  ),
                  // A queued prompt inside a turn is still a user bubble (the
                  // opener is rendered separately); route it to the same clean,
                  // header-less bubble so it dims with a localized badge.
                  AgentMessageType.userMessage => wrapContextRegion(
                    message,
                    buildConversationUserBubble(scopedContext, message),
                  ),
                  // Requests, errors, notices, artifacts, and system surfaces
                  // keep their dedicated row (permission/question actions).
                  _ => _MessageRow(
                    message: message,
                    controller: widget.controller,
                    isConnected: widget.isConnected,
                    hasActiveBrokerClient: widget.hasActiveBrokerClient,
                    canFork: widget.canFork,
                    canMutate: canMutate,
                    onExtractRequestId: extractRequestIdFromMessage,
                    isNewestEligibleForIdentity: false,
                    resolvedRequestIds: resolvedRequestIds,
                    resolvedRequestDecisions: resolvedRequestDecisions,
                    withdrawnRequestIds: widget.state.withdrawnRequestIds,
                    resolvedRequestAttributions: resolvedRequestAttributions,
                    resolvedQuestionAnswers: resolvedQuestionAnswers,
                    onForkFromMessage: widget.onForkFromMessage,
                    artifactActionState: _artifactActionStateForMessage(
                      widget.state,
                      message,
                    ),
                  ),
                },
              ToolTranscriptDisplayEntry(:final primaryMessage) =>
                _MessageContextRegion(
                  message: primaryMessage,
                  canFork: widget.isConnected && widget.canFork,
                  onForkFromMessage: _forkFromMessage,
                  child: TranscriptMessageMetadataScope(
                    timestamp: primaryMessage.timestamp,
                    child: buildToolTranscriptRenderer(
                      scopedContext,
                      entry,
                      toolsExpanded: widget.toolsExpanded,
                      expansionRevision: widget.toolExpansionRevision,
                    ),
                  ),
                ),
              StepsTranscriptDisplayEntry() => buildStepsRenderer(
                scopedContext,
                entry,
                open: _stepsOpen(entry),
                onToggle: () => _toggleSteps(entry),
              ),
            };
          }

          // The artifact the user sent keeps the same download/open control
          // the standalone artifact row has; only its placement changes.
          Widget? userAttachmentAction(AgentMessage attachment) {
            final descriptor = SessionArtifactDescriptor.fromMessage(
              attachment,
            );
            if (descriptor == null ||
                (!descriptor.isDownloadable && !descriptor.isRemoved)) {
              return null;
            }
            return _TranscriptArtifactDownloadAction(
              descriptor: descriptor,
              actionState: _artifactActionStateForMessage(
                widget.state,
                attachment,
              ),
              hasActiveBrokerClient: widget.hasActiveBrokerClient,
              onDownload: () => widget.controller.downloadArtifact(descriptor),
            );
          }

          Widget buildChatItem(_ChatItem item) {
            return switch (item) {
              _ChatUserItem(:final message, :final attachments) =>
                wrapContextRegion(
                  message,
                  buildConversationUserBubble(
                    scopedContext,
                    message,
                    attachments: attachments,
                    attachmentActionBuilder: userAttachmentAction,
                  ),
                ),
              _ChatEntryItem(:final entry) => buildTurnEntryRow(entry),
              _ChatFooterItem(:final turn) => _ConversationTurnFooter(
                key: ValueKey('turn-footer-${turn.turnKey}'),
                turn: turn,
              ),
              _ChatHistoryGapItem(:final gap) => _HistoryDecodedGapRow(
                gap: gap,
                connected: widget.isConnected,
                loading: loadsInto(gap) && !widget.state.historyGapRefused(gap),
                loadingNewer: !loadingUpward,
                errorCode: widget.state.historyPageErrorCode,
                failed:
                    widget.state.historyPageError != null ||
                    widget.state.historyGapRefused(gap),
                terminalFailure:
                    isTerminalHistoryPageErrorCode(
                      widget.state.historyPageErrorCode,
                    ) ||
                    widget.state.historyGapRefused(gap),
                onLoad:
                    gap.reloadCursor == null || widget.state.historyPageLoading
                    ? null
                    : () {
                        // Asking explicitly is its own retry: whatever the
                        // automatic backoff holds for this range no longer
                        // applies.
                        final key = 'gap:${gap.id}';
                        _prefetch.forgetFailure(key);
                        _roomAwaited = null;
                        _requestGapFill(
                          gap,
                          upward: !_gapBelowReader(gap),
                          prefetchKey: key,
                        );
                      },
              ),
            };
          }

          // "No messages in this session yet" is a claim about the SESSION. A
          // history the broker could not read says nothing about it, and
          // pairing that copy with the recovery notice above is exactly the
          // contradiction H1c reproduces. The notice is the whole answer here.
          final showEmptyTranscript =
              chatItems.isEmpty &&
              inlineWidgets.isEmpty &&
              !isHistoryUnavailableGapCode(historyGap?.code) &&
              _bootstrapHasSettledTranscript(widget.state);
          final emptyTranscript = !widget.state.hasTranscriptMessages
              ? AppLocalizations.of(context).sessionDetailTranscriptEmpty
              : AppLocalizations.of(context).sessionDetailTranscriptReportEmpty;

          final messageCount = chatItems.length;
          final noticeCount = showHistoryNotice ? 1 : 0;
          final messageOffset = noticeCount;
          final emptyOffset = messageOffset + messageCount;
          final emptyCount = showEmptyTranscript ? 1 : 0;
          final inlineOffset = emptyOffset + emptyCount;
          final inlineCount = inlineWidgets.length;
          final errorOffset = inlineOffset + inlineCount;
          final totalItems =
              noticeCount +
              messageCount +
              emptyCount +
              inlineCount +
              (inlineError == null ? 0 : 1);
          // De-dupe so no two rows ever share a GlobalKey. A split tool
          // call/result pair (call in one turn, result in the next) resolves to
          // the same call-id identity; suffixing a repeat keeps that a harmless
          // duplicate row instead of a duplicate-GlobalKey crash.
          final itemIdentities = _uniqueRowIdentities(<String>[
            if (showHistoryNotice) 'history-notice',
            for (final item in chatItems) item.identity,
            if (showEmptyTranscript) 'session-detail-empty-row',
            for (final schedule in inlineState.schedules)
              'inline:${schedule.id}',
            if (inlineError != null) 'inline-error',
          ]);
          final canonicalMessageKeys = <String?>[
            if (showHistoryNotice) null,
            for (final item in chatItems) item.canonicalMessageKey,
            if (showEmptyTranscript) null,
            for (final _ in inlineState.schedules) null,
            if (inlineError != null) null,
          ];
          final messageIndices = <int>{
            for (var index = 0; index < chatItems.length; index++)
              if (chatItems[index].isAnchorRow) messageOffset + index,
          };
          assert(
            itemIdentities.length == totalItems,
            'Every logical transcript item must have a stable identity.',
          );
          // Identity de-duping and the row-key registry walk every retained
          // row, by design: both are order-sensitive over the whole list.
          // H1 caps that list, so the cost is bounded (five pages / 500
          // messages / 4 MiB) and constant in history depth — unlike the
          // per-row derivation above, which is cached and only touches rows
          // that actually changed.
          rowWork?.reconciledRows += totalItems;
          // Decided against last frame's rows and geometry, so this runs
          // before the registry below is replaced.
          if (_pendingPromptMessageKey case final key?) {
            final index = canonicalMessageKeys.indexOf(key);
            if (index >= 0) _pendingPromptIdentity = itemIdentities[index];
          }
          _resolveCenter(
            itemIdentities,
            // A paged history opens at the latest message. Measure that
            // end first instead of building the oldest rows offstage and
            // jumping across an estimated extent to discover the last row.
            // Existing centers and restored reading positions win above.
            preferredIndex:
                _followTail &&
                    (widget.state.hasEarlierHistory ||
                        widget.state.activeTranscriptWindow.leadingEdgeReleased)
                ? totalItems - 1
                : messageCount > 0
                ? messageOffset
                : 0,
          );
          _syncItemRegistry(
            identities: itemIdentities,
            messageIndices: messageIndices,
            canonicalMessageKeys: canonicalMessageKeys,
          );
          _closedSteps.clear();
          for (var index = 0; index < chatItems.length; index++) {
            if (chatItems[index] case final _ChatEntryItem item) {
              if (item.entry case final StepsTranscriptDisplayEntry steps
                  when !_stepsOpen(steps)) {
                _closedSteps[_orderedItemKeys[messageOffset + index]] = item;
              }
            }
          }
          _promptKeys.clear();
          _promptGaps.clear();
          _promptStopIndices.clear();
          for (var index = 0; index < chatItems.length; index++) {
            final item = chatItems[index];
            final key = _orderedItemKeys[messageOffset + index];
            if (item is _ChatUserItem ||
                (item is _ChatEntryItem &&
                    item.entry is MessageTranscriptDisplayEntry &&
                    (item.entry as MessageTranscriptDisplayEntry)
                            .message
                            .type ==
                        AgentMessageType.userMessage)) {
              _promptKeys.add(key);
              _promptStopIndices.add(messageOffset + index);
            }
            if (item is _ChatHistoryGapItem) {
              _promptGaps[key] = item.gap;
              _promptStopIndices.add(messageOffset + index);
            }
          }
          _reloadableGapByItemKey.clear();
          for (var index = 0; index < chatItems.length; index++) {
            final item = chatItems[index];
            if (item case _ChatHistoryGapItem(
              gap: final gap &&
                  TranscriptHistoryGapSegment(
                    kind: TranscriptHistoryGapKind.reloadable,
                    reloadCursor: _?,
                  ),
            )) {
              _reloadableGapByItemKey[_orderedItemKeys[messageOffset + index]] =
                  gap;
            }
          }
          _totalRowCount = totalItems;
          _prepareSemanticViewportRestore();

          // Read once per build, not once per row: every row shares the same
          // spacing and reading measure.
          final display =
              ref.watch(conversationDisplayControllerProvider).valueOrNull ??
              const ConversationDisplayPreferences();
          final rowInputs = (
            canFork: widget.isConnected && widget.canFork,
            toolsExpanded: widget.toolsExpanded,
            expansionRevision: widget.toolExpansionRevision,
            messageSpacing: display.messageSpacing,
          );
          if (rowInputs != _rowWidgetInputs) {
            _rowWidgetInputs = rowInputs;
            _keptRows = Expando('kept transcript rows');
          }

          // Every row registers its laid-out geometry under its stable key so
          // the logical progress reading walks only mounted rows.
          Widget rowShell(
            GlobalKey<State<StatefulWidget>> key,
            Widget child,
          ) => _TranscriptRowGeometryTracker(
            key: key,
            registryKey: key,
            registry: _mountedRowContexts,
            // A row entering/leaving layout is exactly when the lazy extent
            // estimate corrects — often with no notification and no rebuild —
            // so it must refresh the reading itself.
            onGeometryChanged: _scheduleProgressRefresh,
            child: _ReadableColumn(child: child),
          );

          Widget buildScrollItem(int index) {
            final key = _orderedItemKeys[index];
            if (showHistoryNotice && index == 0) {
              return rowShell(
                key,
                Padding(
                  padding: const EdgeInsets.only(bottom: 8),
                  child: _HistoryScopeNotice(
                    gap: historyGap,
                    hasEarlier: widget.state.hasEarlierHistory,
                    startReached: widget.state.historyStartReached,
                    connected: widget.isConnected,
                    // Only a page that extends the start; a range that is
                    // filling says so where it is.
                    loading: loadingEarlier,
                    pagingError:
                        widget.state.historyPageError ??
                        (widget.state.olderHistoryRefusal == null
                            ? null
                            : const LocalizedFailure.notice(
                                FailureLead.historyPageDiverged,
                              )),
                    pagingErrorCode:
                        widget.state.historyPageErrorCode ??
                        widget.state.olderHistoryRefusal,
                    onLoadEarlier: widget.isConnected
                        ? _requestEarlierExplicitly
                        : null,
                  ),
                ),
              );
            }

            final messageIndex = index - messageOffset;
            if (messageIndex >= 0 && messageIndex < messageCount) {
              final item = chatItems[messageIndex];
              final next = messageIndex + 1 < messageCount
                  ? chatItems[messageIndex + 1]
                  : null;
              final close =
                  next != null &&
                  _isLineRow(item, isSettled: isSettledRequest) &&
                  _isLineRow(next, isSettled: isSettledRequest);
              final open = _openStepsOf(item, _stepsOpen) != null;
              Widget build() {
                final row = Padding(
                  padding: EdgeInsets.only(
                    bottom: close ? 0 : display.messageSpacing,
                  ),
                  child: buildChatItem(item),
                );
                return rowShell(
                  key,
                  item is _ChatEntryItem && item.ofOpenSteps
                      ? _OpenStepIndent(child: row)
                      : row,
                );
              }

              final signature = _rowSignature(item, close: close, open: open);
              if (signature == null) return build();
              final kept = _keptRows[key];
              if (kept != null && kept.signature.matches(signature)) {
                return kept.widget;
              }
              final row = build();
              _keptRows[key] = (signature: signature, widget: row);
              return row;
            }

            if (showEmptyTranscript && index == emptyOffset) {
              return rowShell(
                key,
                Padding(
                  padding: const EdgeInsets.only(bottom: 12),
                  child: Text(
                    emptyTranscript,
                    key: const Key('session-detail-transcript-empty'),
                    style: theme.textTheme.bodyMedium?.copyWith(
                      color: context.tokens.textSecondary,
                    ),
                  ),
                ),
              );
            }

            final inlineIndex = index - inlineOffset;
            if (inlineIndex >= 0 && inlineIndex < inlineCount) {
              return rowShell(
                key,
                Padding(
                  padding: const EdgeInsets.only(bottom: 8),
                  child: inlineWidgets[inlineIndex],
                ),
              );
            }

            if (inlineError != null && index == errorOffset) {
              return rowShell(
                key,
                Padding(
                  padding: const EdgeInsets.only(bottom: 8),
                  child: Text(
                    inlineScheduleActionMessage(
                      AppLocalizations.of(scopedContext),
                      inlineError,
                    ),
                    key: const Key('schedule-inline-error'),
                    style: theme.textTheme.bodyMedium?.copyWith(
                      color: context.tokens.statusError,
                    ),
                  ),
                ),
              );
            }

            return rowShell(key, const SizedBox.shrink());
          }

          // U5b: nothing to re-arm here. The tail invariant lives in the
          // scroll physics below, which corrects during layout — so growth
          // never paints an un-settled frame that a post-frame jump then has
          // to walk back.
          // U5: an accepted `HistoryWireEvent(reset: true)` is the modeled
          // boundary at which an authoritative transcript replaces the visible
          // one (fresh open, cached snapshot replaced by broker history,
          // reconnect replay, retry after failure). Only that boundary re-arms
          // the gate — never display-row shape: live appends, history
          // prepends, notice/inline-row churn, and tool-projection changes all
          // alter row identities and counts during an already-visible session
          // without replacing it, and hiding an already-open transcript on
          // those would be a blank flash. The generation marker still advances
          // while the user reads history (`!_followTail`), so a replacement
          // that lands mid-read is consumed without a later re-arm.
          final resetGeneration = widget.state.transcriptResetGeneration;
          if (resetGeneration != _lastTranscriptResetGeneration) {
            _lastTranscriptResetGeneration = resetGeneration;
            if (_followTail && totalItems > 0) {
              _tailRevealPending = true;
              _tailRevealAttempts = 0;
            }
          }
          if (_tailRevealPending && !_semanticViewportRestorePending) {
            _scheduleTailRevealSettle();
          }
          // List growth, prepends, and expansion change row geometry without a
          // gesture; refresh the reading once this frame lays out.
          _scheduleProgressRefresh();
          // The scroll view spans the full tab width; readability comes from
          // constraining each row instead of the viewport (see
          // `_ReadableColumn`). The native scrollbar is suppressed: its thumb
          // position derives from the ESTIMATED extent of unbuilt
          // variable-height rows, which reverses mid-gesture as estimates
          // correct. The passive right-edge thumb below uses logical row
          // progress instead (N2-D); drag-to-position would need a real
          // index-aware virtualized controller, so no fake draggable thumb is
          // offered.
          final scrollSurface = NotificationListener<ScrollMetricsNotification>(
            // Fired when the scrollable's metrics change WITHOUT a scroll —
            // exactly the lazy-extent correction case — so the reading (and
            // its at-tail latch) never goes stale between gestures. The
            // notification is dispatched mid-layout, and reading row geometry
            // there is illegal, so the reading is deferred to after the frame.
            onNotification: (notification) {
              if (notification.depth == 0) {
                _scheduleProgressRefresh();
                if (_prefetch.retryDue(_prefetchNow())) {
                  _schedulePrefetchEvaluation(
                    retryMetrics: notification.metrics,
                  );
                }
              }
              return false;
            },
            child: NotificationListener<ScrollNotification>(
              onNotification: _onScrollNotification,
              child: GestureDetector(
                behavior: HitTestBehavior.translucent,
                onTap: _focusHistoryAfterCompletedTap,
                child: CallbackShortcuts(
                  bindings: {
                    const SingleActivator(
                      LogicalKeyboardKey.pageUp,
                      alt: true,
                    ): _requestEarlierExplicitly,
                  },
                  child: SelectionArea(
                    key: const Key('session-history-shortcut-focus'),
                    focusNode: _historyShortcutFocusNode,
                    onSelectionChanged: _onTranscriptSelectionChanged,
                    contextMenuBuilder: _transcriptSelectionMenu,
                    child: _TranscriptSelectionScope(
                      selectionDelegate: _fileSelectionDelegate,
                      registry: _selectionRegistry,
                      child: Stack(
                        children: [
                          _listenToTranscriptPointers(
                            ScrollConfiguration(
                              behavior: ScrollConfiguration.of(
                                context,
                              ).copyWith(scrollbars: false),
                              child: _MeasuredTranscriptList(
                                readingWidth: display.readingWidth,
                                builder: (context, width) {
                                  final centerIndex = _centerAtWidth(width);
                                  final centerGeneration = _centerGeneration;
                                  return _TranscriptScrollView(
                                    key: const Key(
                                      'session-detail-chat-scroll',
                                    ),
                                    controller: _scrollController,
                                    // Scroll offset 0 is the center row's top:
                                    // rows before it are laid out upward from
                                    // there, rows after it downward, so adding
                                    // or releasing rows at either end never
                                    // shifts the ones around the reader.
                                    center: ValueKey<String>(
                                      'transcript-rows-from-$centerGeneration',
                                    ),
                                    scrollCacheExtent:
                                        const ScrollCacheExtent.viewport(2),
                                    // U5b: the tail invariant. Applied to the
                                    // ambient physics so platform scroll feel
                                    // (bounce, clamp, fling) is untouched.
                                    physics: _transcriptPhysics.applyTo(
                                      ScrollConfiguration.of(
                                        context,
                                      ).getScrollPhysics(context),
                                    ),
                                    semanticChildCount: totalItems,
                                    slivers: [
                                      SliverList(
                                        key: ValueKey<String>(
                                          'transcript-rows-before-'
                                          '$centerGeneration',
                                        ),
                                        delegate: SliverChildBuilderDelegate(
                                          (context, index) => buildScrollItem(
                                            centerIndex - 1 - index,
                                          ),
                                          childCount: centerIndex,
                                          findChildIndexCallback: (key) {
                                            final index = _findChildIndex(key);
                                            if (index == null ||
                                                index >= centerIndex) {
                                              return null;
                                            }
                                            return centerIndex - 1 - index;
                                          },
                                          semanticIndexCallback: (_, index) =>
                                              centerIndex - 1 - index,
                                        ),
                                      ),
                                      SliverList(
                                        key: ValueKey<String>(
                                          'transcript-rows-from-'
                                          '$centerGeneration',
                                        ),
                                        delegate: SliverChildBuilderDelegate(
                                          (context, index) => buildScrollItem(
                                            centerIndex + index,
                                          ),
                                          childCount: totalItems - centerIndex,
                                          findChildIndexCallback: (key) {
                                            final index = _findChildIndex(key);
                                            if (index == null ||
                                                index < centerIndex) {
                                              return null;
                                            }
                                            return index - centerIndex;
                                          },
                                          semanticIndexCallback: (_, index) =>
                                              centerIndex + index,
                                        ),
                                      ),
                                    ],
                                  );
                                },
                              ),
                            ),
                          ),
                          _readingScrollbar,
                          _jumpLatestButton,
                        ],
                      ),
                    ),
                  ),
                ),
              ),
            ),
          );
          // U5 opening gate: the list keeps laying out (the lazy extent must
          // converge) but paints nothing until `_isTailSettled` confirms the
          // actual last row at the real tail, so the opening chase never
          // becomes visible motion. Revealed once, in place — no delay or
          // animation is added. While hidden, the region shows the same
          // bootstrap loading treatment the page uses before the transcript
          // is ready — never a blank region. The [Offstage] and [Stack]
          // shapes are constant, so toggling never remounts the scroll
          // subtree or its rows.
          final hideUntilPositioned =
              _tailRevealPending ||
              (_semanticViewportRestorePending &&
                  _semanticRestoreItemKey != null);
          return Stack(
            children: [
              Offstage(
                key: const Key('session-transcript-tail-reveal-gate'),
                offstage: hideUntilPositioned,
                child: scrollSurface,
              ),
              if (hideUntilPositioned)
                Positioned.fill(
                  child: _SessionDetailBootstrapSurface(
                    bootstrap: widget.state.bootstrapState,
                    retrying: widget.bootstrapRetrying,
                    onRetry: widget.onRetryBootstrap,
                    // Above saved messages the page already shows that it is
                    // waiting for the server.
                    showProgress: !_bootstrapShowsInlineStatus(
                      widget.state.bootstrapState,
                    ),
                  ),
                ),
            ],
          );
        },
      ),
    );
  }
}

/// What a kept transcript row is built from besides its own chat item (see
/// `_TranscriptSurfaceState._keptRows`).
typedef _TranscriptRowInputs = ({
  bool canFork,
  bool toolsExpanded,
  int expansionRevision,
  double messageSpacing,
});

/// One kept row: what it was built from, and the widget.
typedef _KeptTranscriptRow = ({_RowSignature signature, Widget widget});

/// What one kept row's widget was built from, besides the
/// [_TranscriptRowInputs]: the messages it renders, compared by identity (a
/// message is immutable, so a changed one is a new object), and for a turn
/// footer the turn's derived text and counts, compared by value.
final class _RowSignature {
  const _RowSignature(this.kind, this.parts);

  /// Which row builder the parts feed, so two kinds never match.
  final int kind;
  final List<Object?> parts;

  bool matches(_RowSignature other) {
    if (kind != other.kind || parts.length != other.parts.length) return false;
    for (var index = 0; index < parts.length; index++) {
      final a = parts[index];
      final b = other.parts[index];
      if (identical(a, b) || (a is String && b is String && a == b)) continue;
      return false;
    }
    return true;
  }
}

/// [item]'s signature when its row is built from the item and the
/// [_TranscriptRowInputs] alone, so its widget can be kept across builds;
/// null when it is not.
///
/// A request, artifact or other dedicated row, a prompt carrying attachments
/// and a history gap all read per-build state (resolved requests, transfer
/// phases, paging), so they are always built afresh.
_RowSignature? _rowSignature(
  _ChatItem item, {
  required bool close,
  required bool open,
}) => switch (item) {
  _ChatUserItem(:final message, :final attachments) =>
    attachments.isEmpty ? _RowSignature(0, [message]) : null,
  _ChatEntryItem(:final entry, :final ofOpenSteps) => switch (entry) {
    MessageTranscriptDisplayEntry(:final message) => switch (message.type) {
      AgentMessageType.modelOutput ||
      AgentMessageType.thinking ||
      AgentMessageType.userMessage => _RowSignature(1, [
        message,
        close,
        ofOpenSteps,
      ]),
      _ => null,
    },
    ToolTranscriptDisplayEntry(:final call, :final result) => _RowSignature(2, [
      call,
      result,
      close,
      ofOpenSteps,
    ]),
    StepsTranscriptDisplayEntry(:final tools) => _RowSignature(3, [
      for (final tool in tools) ...[tool.call, tool.result],
      close,
      open,
    ]),
  },
  // Everything the footer reads from its turn.
  _ChatFooterItem(:final turn) => _RowSignature(4, [
    turn.turnKey,
    turn.modelText,
    turn.openReason,
    turn.distinctToolCallCount,
    turn.runSummary,
  ]),
  _ChatHistoryGapItem() => null,
};

/// Indent an open run of steps under its header.
class _OpenStepIndent extends StatelessWidget {
  const _OpenStepIndent({required this.child});

  final Widget child;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(left: 20),
    child: child,
  );
}

SessionArtifactActionState _artifactActionStateForMessage(
  SessionDetailState state,
  AgentMessage message,
) {
  final descriptor = SessionArtifactDescriptor.fromMessage(message);
  return descriptor == null
      ? const SessionArtifactActionState(phase: SessionArtifactActionPhase.idle)
      : state.actionStateFor(descriptor.actionStateKey);
}

/// Registers one transcript row's [BuildContext] while it is mounted, so the
/// progress reading can measure exactly the laid-out rows — `O(visible rows)`
/// per reading — instead of scanning the whole transcript.
///
/// Carries the row's registry [GlobalKey] itself (as its widget key), so the
/// anchor-restore machinery keeps resolving `key.currentContext` to the same
/// render subtree as before.
class _TranscriptRowGeometryTracker extends StatefulWidget {
  const _TranscriptRowGeometryTracker({
    required this.registryKey,
    required this.registry,
    required this.onGeometryChanged,
    required this.child,
    super.key,
  });

  final GlobalKey<State<StatefulWidget>> registryKey;
  final Map<GlobalKey<State<StatefulWidget>>, BuildContext> registry;
  final VoidCallback onGeometryChanged;
  final Widget child;

  @override
  State<_TranscriptRowGeometryTracker> createState() =>
      _TranscriptRowGeometryTrackerState();
}

class _TranscriptRowGeometryTrackerState
    extends State<_TranscriptRowGeometryTracker> {
  @override
  void initState() {
    super.initState();
    widget.registry[widget.registryKey] = context;
    widget.onGeometryChanged();
  }

  @override
  void didUpdateWidget(_TranscriptRowGeometryTracker oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.registryKey != widget.registryKey) {
      if (identical(oldWidget.registry[oldWidget.registryKey], context)) {
        oldWidget.registry.remove(oldWidget.registryKey);
      }
      widget.registry[widget.registryKey] = context;
    }
  }

  @override
  void dispose() {
    if (identical(widget.registry[widget.registryKey], context)) {
      widget.registry.remove(widget.registryKey);
    }
    widget.onGeometryChanged();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => _RowExtentReporter(child: widget.child);
}

/// Passive right-edge scrollbar for the transcript (N2-D).
///
/// It looks and behaves visually like the platform's auto-hiding vertical
/// indicator, but its thumb follows [TranscriptReadingBar] rather than
/// Flutter's unstable estimated pixel extent. It is intentionally passive: a
/// trustworthy draggable thumb requires an index-aware virtualized controller.
class _TranscriptReadingScrollbar extends StatelessWidget {
  const _TranscriptReadingScrollbar({
    required this.thumb,
    required this.active,
  });

  final ValueListenable<({double place, double length})?> thumb;
  final ValueListenable<bool> active;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    return IgnorePointer(
      child: ExcludeSemantics(
        child: ValueListenableBuilder<bool>(
          valueListenable: active,
          builder: (context, visible, child) => AnimatedOpacity(
            key: const Key('session-transcript-scrollbar'),
            opacity: visible ? 1 : 0,
            duration: const Duration(milliseconds: 200),
            child: child,
          ),
          child: Stack(
            fit: StackFit.expand,
            children: [
              Align(
                alignment: AlignmentDirectional.centerEnd,
                child: SizedBox(
                  width: 2,
                  height: double.infinity,
                  child: ColoredBox(color: tokens.separator),
                ),
              ),
              ValueListenableBuilder(
                valueListenable: thumb,
                builder: (context, value, _) => value == null
                    ? const SizedBox.shrink()
                    : LayoutBuilder(
                        builder: (context, constraints) => Align(
                          key: const Key('session-transcript-scrollbar-thumb'),
                          alignment: AlignmentDirectional(
                            1,
                            value.place * 2 - 1,
                          ),
                          child: SizedBox(
                            width: 4,
                            height: math.min(
                              constraints.maxHeight,
                              math.max(
                                40,
                                constraints.maxHeight * value.length,
                              ),
                            ),
                            child: ColoredBox(color: tokens.textSecondary),
                          ),
                        ),
                      ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// The reading measure shared by every row of one list.
///
/// Measured once by the list's own `LayoutBuilder`; rows read it rather than
/// each running a layout builder and a preference subscription of their own.
/// Measures the transcript list once and hands every row that measure, so
/// no row runs a LayoutBuilder of its own.
class _MeasuredTranscriptList extends StatelessWidget {
  const _MeasuredTranscriptList({
    required this.readingWidth,
    required this.builder,
  });

  final bool readingWidth;

  /// Builds the list for a width, before it is laid out at it.
  final Widget Function(BuildContext context, double width) builder;

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, constraints) => _ReadableMeasure.fromWidth(
      constraints.maxWidth,
      readingWidth: readingWidth,
      child: builder(context, constraints.maxWidth),
    ),
  );
}

class _ReadableMeasure extends InheritedWidget {
  _ReadableMeasure.fromWidth(
    double available, {
    required bool readingWidth,
    required super.child,
  }) : gutter = _ReadableColumn.gutterFor(available),
       maxWidth = readingWidth
           ? 900 + _ReadableColumn.gutterFor(available) * 2
           : available;

  final double gutter;
  final double maxWidth;

  static _ReadableMeasure? maybeOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<_ReadableMeasure>();

  @override
  bool updateShouldNotify(_ReadableMeasure oldWidget) =>
      oldWidget.gutter != gutter || oldWidget.maxWidth != maxWidth;
}

/// Constrains one transcript/composer row to a readable measure while keeping
/// the phone gutter.
///
/// Full-width conversation surface, optionally limited to a 900dp reading
/// measure. The same preference governs transcript rows and composer gutters.
/// Inside a [_ReadableMeasure] the row reuses the list's measurement;
/// elsewhere (composer, bootstrap views) it measures itself.
class _ReadableColumn extends StatelessWidget {
  const _ReadableColumn({required this.child});

  static double measureFor(double available) => available;

  static double gutterFor(double available) => available < 600 ? 16.0 : 24.0;

  final Widget child;

  Widget _constrained(double maxWidth, double gutter) => Center(
    child: ConstrainedBox(
      constraints: BoxConstraints(maxWidth: maxWidth),
      child: Padding(
        padding: EdgeInsets.symmetric(horizontal: gutter),
        child: child,
      ),
    ),
  );

  @override
  Widget build(BuildContext context) {
    final measure = _ReadableMeasure.maybeOf(context);
    if (measure != null) return _constrained(measure.maxWidth, measure.gutter);
    return Consumer(
      builder: (context, ref, _) {
        final display =
            ref.watch(conversationDisplayControllerProvider).valueOrNull ??
            const ConversationDisplayPreferences();
        return LayoutBuilder(
          builder: (context, constraints) {
            final gutter = gutterFor(constraints.maxWidth);
            return _constrained(
              display.readingWidth ? 900 + gutter * 2 : constraints.maxWidth,
              gutter,
            );
          },
        );
      },
    );
  }
}

Future<void> _editInlineSchedule(
  BuildContext context,
  ScheduleRecord schedule,
  InlineScheduledMessageController controller,
) async {
  final update = await showScheduleMessageEditSheet(
    context,
    schedule: schedule,
  );
  if (update != null) await controller.update(schedule.id, update);
}

String _historyPagingFailureMessage(AppLocalizations l10n, String? code) =>
    switch (code) {
      'HISTORY_PAGE_RESOURCE_LIMIT' => l10n.sessionHistoryServerResourceLimit,
      'HISTORY_PAGE_CLIENT_RESOURCE_LIMIT' => l10n.sessionHistoryResourceLimit,
      'HISTORY_PAGE_SOURCE_UNVERSIONED' => l10n.sessionHistorySourceUnversioned,
      'HISTORY_PAGE_SOURCE_CHANGED' => l10n.sessionHistoryRetryable,
      _ => l10n.sessionHistoryLoadFailed,
    };

class _HistoryDecodedGapRow extends StatelessWidget {
  const _HistoryDecodedGapRow({
    required this.gap,
    required this.connected,
    required this.loading,
    required this.loadingNewer,
    required this.failed,
    required this.terminalFailure,
    required this.onLoad,
    this.errorCode,
  });

  final TranscriptHistoryGapSegment gap;
  final bool connected;
  final bool loading;

  /// Whether the page filling this range brings the rows below the reader
  /// (newer than what they are reading) rather than the rows above.
  final bool loadingNewer;
  final bool failed;
  final bool terminalFailure;
  final String? errorCode;
  final VoidCallback? onLoad;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final tokens = context.tokens;
    final reloadable = gap.kind == TranscriptHistoryGapKind.reloadable;
    final label = switch (gap.kind) {
      TranscriptHistoryGapKind.reloadable when failed =>
        _historyPagingFailureMessage(l10n, errorCode),
      TranscriptHistoryGapKind.reloadable when loading =>
        loadingNewer
            ? l10n.sessionHistoryLoadingNewer
            : l10n.sessionHistoryLoadingEarlier,
      TranscriptHistoryGapKind.reloadable => l10n.sessionHistoryDecodedGap,
      TranscriptHistoryGapKind.reconnectRequired =>
        l10n.sessionHistoryDecodedGapReconnect,
      TranscriptHistoryGapKind.unsavedReleased =>
        l10n.sessionHistoryUnsavedReleased,
    };
    if (reloadable && connected && !failed && !loading) {
      return Center(
        key: Key(gap.id),
        child: TextButton.icon(
          onPressed: onLoad,
          icon: const Icon(Icons.more_horiz, size: 16),
          label: Text(l10n.sessionHistoryLoadGap),
        ),
      );
    }
    return Semantics(
      container: true,
      label: label,
      child: ConstrainedBox(
        key: Key(gap.id),
        constraints: const BoxConstraints(minHeight: 40),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
          child: Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              if (loading && reloadable)
                const SizedBox.square(
                  dimension: 14,
                  child: CircularProgressIndicator(strokeWidth: 2),
                )
              else
                Icon(
                  failed && reloadable ? Icons.error_outline : Icons.more_horiz,
                  size: 16,
                  color: failed && reloadable
                      ? tokens.statusError
                      : tokens.textTertiary,
                ),
              const SizedBox(width: 8),
              Flexible(
                child: Text(
                  label,
                  style: Theme.of(context).textTheme.labelSmall?.copyWith(
                    color: failed && reloadable
                        ? tokens.statusError
                        : tokens.textTertiary,
                  ),
                  textAlign: TextAlign.center,
                ),
              ),
              if (reloadable && failed && !terminalFailure) ...[
                const SizedBox(width: 8),
                TextButton(
                  key: Key('${gap.id}-reload'),
                  onPressed: connected && !loading ? onLoad : null,
                  child: Text(l10n.sessionHistoryRetry),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

class _HistoryScopeNotice extends StatefulWidget {
  const _HistoryScopeNotice({
    required this.gap,
    required this.hasEarlier,
    required this.startReached,
    required this.connected,
    required this.loading,
    required this.pagingError,
    required this.pagingErrorCode,
    required this.onLoadEarlier,
  });

  final HistoryGap? gap;
  final bool hasEarlier;
  final bool startReached;
  final bool connected;
  final bool loading;
  final LocalizedFailure? pagingError;
  final String? pagingErrorCode;
  final VoidCallback? onLoadEarlier;

  @override
  State<_HistoryScopeNotice> createState() => _HistoryScopeNoticeState();
}

class _HistoryScopeNoticeState extends State<_HistoryScopeNotice> {
  final _statusSelection = StaticSelectionContainerDelegate();

  @override
  void dispose() {
    _statusSelection.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final gap = widget.gap;
    final hasEarlier = widget.hasEarlier;
    final startReached = widget.startReached;
    final connected = widget.connected;
    final loading = widget.loading;
    final pagingError = widget.pagingError;
    final pagingErrorCode = widget.pagingErrorCode;
    final onLoadEarlier = widget.onLoadEarlier;
    final theme = Theme.of(context);
    final tokens = context.tokens;
    final l10n = AppLocalizations.of(context);
    final gapMessage = gap?.message.trim();
    final failure = pagingError != null;
    final terminalFailure = isTerminalHistoryPageErrorCode(pagingErrorCode);

    Widget statusRow() {
      if (startReached) {
        return Row(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            Icon(Icons.first_page, size: 16, color: tokens.textTertiary),
            const SizedBox(width: 8),
            Text(
              l10n.sessionHistoryStart,
              key: const Key('session-history-start-marker'),
              style: theme.textTheme.labelSmall?.copyWith(
                color: tokens.textTertiary,
              ),
            ),
          ],
        );
      }
      if (loading) {
        return Semantics(
          liveRegion: true,
          child: Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              const SizedBox.square(
                dimension: 16,
                child: CircularProgressIndicator(strokeWidth: 2),
              ),
              const SizedBox(width: 8),
              Text(
                l10n.sessionHistoryLoadingEarlier,
                style: theme.textTheme.labelSmall?.copyWith(
                  color: tokens.textSecondary,
                ),
              ),
            ],
          ),
        );
      }
      if (failure) {
        final failureMessage = _historyPagingFailureMessage(
          l10n,
          pagingErrorCode,
        );
        return Semantics(
          liveRegion: true,
          child: Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              Icon(Icons.error_outline, size: 16, color: tokens.statusError),
              const SizedBox(width: 8),
              Flexible(
                child: Text(
                  failureMessage,
                  key: const Key('session-history-page-error'),
                  style: theme.textTheme.labelSmall?.copyWith(
                    color: tokens.statusError,
                  ),
                ),
              ),
              if (!terminalFailure) ...[
                const SizedBox(width: 8),
                TextButton(
                  key: const Key('session-history-load-earlier'),
                  onPressed: connected ? onLoadEarlier : null,
                  child: Text(l10n.sessionHistoryRetry),
                ),
              ],
            ],
          ),
        );
      }
      if (hasEarlier) {
        // Keep the healthy/loading row height identical (including at large
        // text scale) without exposing idle copy or an animating hidden
        // progress indicator. The slot is what prevents a loading flash from
        // shifting the variable-height transcript before anchor restoration.
        return ExcludeSemantics(
          child: Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              const SizedBox.square(dimension: 16),
              const SizedBox(width: 8),
              Text(
                '\u200b',
                style: theme.textTheme.labelSmall?.copyWith(
                  color: tokens.textSecondary,
                ),
              ),
            ],
          ),
        );
      }
      return const SizedBox.shrink();
    }

    return Padding(
      key: const Key('session-history-recovery-notice'),
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (gap case final value?) ...[
            // Localized copy ONLY. The broker's `gap.message` is English prose
            // written for an operator; appending it here rendered a Chinese
            // sentence followed by an English one. The code it carries is
            // already in the localized string, and the raw text stays one tap
            // away below. (H1c / S2 boundary.)
            ContextualDetails(
              key: const Key('session-history-diagnostic-item'),
              label: l10n.technicalDetails,
              detail: gapMessage,
              child: Text(
                // "the broker sent a full replay" is true of a stale CURSOR,
                // and
                // false of a history the broker could not read — which is
                // when it
                // used to be printed above an empty transcript.
                isHistoryUnavailableGapCode(value.code)
                    ? l10n.sessionHistoryUnavailable(value.code)
                    : l10n.sessionHistoryCursorUnavailable(value.code),
                key: const Key('session-history-gap-text'),
                style: theme.textTheme.bodySmall?.copyWith(
                  color: tokens.textSecondary,
                ),
                textAlign: TextAlign.center,
              ),
            ),
          ],
          // Its own selection container. The slot trades its Retry button,
          // its loading line and its placeholder as a page is asked for and
          // lands. A tap on Retry leaves a selection here, which keeps the
          // notice alive above the landed page without layout; a line that
          // registered with the transcript then had to be ordered against
          // laid-out rows and tripped the registrar. Inside this container
          // it is ordered against this slot alone.
          SelectionContainer(delegate: _statusSelection, child: statusRow()),
        ],
      ),
    );
  }
}

/// The inline schedule fields the transcript renders, compared by value.
///
/// Records carry no value equality, so a refresh that returns rows still
/// rebuilds; one that returns the same empty list, or only flips `loading`,
/// does not.
@immutable
final class _InlineScheduleView {
  const _InlineScheduleView(
    this.schedules,
    this.mutatingIds,
    this.mutationError,
  );

  factory _InlineScheduleView.of(InlineScheduledMessageState state) =>
      _InlineScheduleView(
        state.schedules,
        state.mutatingIds,
        state.mutationError,
      );

  final List<ScheduleRecord> schedules;
  final Set<String> mutatingIds;
  final InlineScheduleActionError? mutationError;

  @override
  bool operator ==(Object other) =>
      other is _InlineScheduleView &&
      listEquals(schedules, other.schedules) &&
      setEquals(mutatingIds, other.mutatingIds) &&
      mutationError == other.mutationError;

  @override
  int get hashCode =>
      Object.hash(schedules.length, mutatingIds.length, mutationError);
}
