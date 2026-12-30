// Private fields cannot use `this.field` in named parameters.
// ignore_for_file: prefer_initializing_formals

import 'dart:async';
import 'dart:convert';

import 'package:broker_client/src/endpoint_resolver.dart';
import 'package:broker_client/src/websocket_adapter.dart';
import 'package:broker_contract/broker_contract.dart';
import 'package:dio/dio.dart';

/// Connection state for a [SessionConnection].
enum SessionConnectionState {
  /// Not yet connected or fully disconnected.
  disconnected,

  /// WebSocket is being established.
  connecting,

  /// WebSocket is open and receiving frames.
  connected,

  /// Connection dropped, attempting to reconnect with backoff.
  reconnecting,

  /// Permanently closed.
  closed,
}

/// Pure-Dart session transport over the broker WebSocket.
///
/// Opens a WebSocket via [EndpointResolver.streamEndpoint], parses
/// incoming frames into typed [WireEvent]s, tracks session state, and
/// provides outbound methods for the current broker frame contract.
///
/// Supports reconnect with exponential backoff and stale-event
/// suppression via generation IDs.
///
/// No Flutter dependency — testable with [FakeWebSocketAdapter].
///
/// See `docs/architecture/monorepo.md`.
class SessionConnection {
  /// Creates a [SessionConnection].
  ///
  /// [resolver] provides the WebSocket URL.
  /// [adapterFactory] creates a [WebSocketAdapter]; defaults to the
  /// platform implementation. Tests pass [FakeWebSocketAdapter.new]
  /// to avoid a live broker.
  SessionConnection({
    required EndpointResolver resolver,
    required String tool,
    required String sessionId,
    String artifactMode = 'reference',
    String? mode,
    String? reason,
    bool readOnly = false,
    SessionOwnerRevision? ownerRevision,
    int initialHistory = _defaultInitialHistory,
    WebSocketAdapter Function(String url)? adapterFactory,
    Dio? dio,
    Duration authRequestTimeout = const Duration(seconds: 10),
  }) : _resolver = resolver,
       _tool = tool,
       _sessionId = sessionId,
       _artifactMode = artifactMode,
       _mode = mode,
       _reason = reason,
       _readOnly = readOnly,
       _ownerRevision = ownerRevision,
       _initialHistory = initialHistory,
       _adapterFactory = adapterFactory ?? WebSocketAdapter.new,
       _dio = dio ?? Dio(),
       _authRequestTimeout = authRequestTimeout,
       _ownsDio = dio == null;

  static const int _defaultInitialHistory = 100;

  final EndpointResolver _resolver;
  final String _tool;
  final String _sessionId;
  final String _artifactMode;
  final WebSocketAdapter Function(String url) _adapterFactory;
  final int _initialHistory;
  final Dio _dio;
  final Duration _authRequestTimeout;
  final bool _ownsDio;
  bool _legacyCredentialQueryRequired = false;
  Future<int>? _checkedTicketRevision;

  // Restored tabs share a client. Only share the capability probe, never the
  // one-use ticket. Resolver identity scopes it to this client, credential
  // and route, even when two profiles have the same base URL.
  static final _ticketProbes =
      Expando<({Future<int> revision, Stopwatch age})>();
  static const _probeLifetime = Duration(seconds: 30);
  Object? _lastConnectionError;

  /// Control mode for the attach (`resume` to Drive, `live` to join an
  /// existing live owner, null to Observe). Mutated by [reattach] and applied
  /// on the next (re)connect's `streamEndpoint`.
  String? _mode;

  /// Drive-attach intent accompanying a drive attach: `create`, `app-restore`,
  /// `lease-restore` and `join-existing` on resume only, and `takeover` on
  /// either resume or live.
  String? _reason;

  /// Owner revision accompanying a `join-existing` request only.
  SessionOwnerRevision? _ownerRevision;

  /// Whether the broker is asked to enforce a read-only socket.
  ///
  /// MONOTONE: it can be raised, never lowered. [_mode] and [_reason] are
  /// authority REQUESTS, which a refusal must clear so a later reconnect does
  /// not silently retry them; this is the absence of a request, so clearing it
  /// would turn the one signal that fails closed into one that quietly stops
  /// applying. A connection that has once been told it cannot reason about
  /// this session keeps saying so until it is replaced.
  bool _readOnly;

  /// The current attach control mode (null = Observe).
  String? get mode => _mode;

  /// Whether this socket asks the broker to enforce read-only.
  bool get readOnly => _readOnly;

  /// The current drive-attach reason (null = mode-only attach).
  String? get reason => _reason;

  /// Exact owner revision the current join-existing attach is conditional on.
  SessionOwnerRevision? get ownerRevision => _ownerRevision;

  WebSocketAdapter? _adapter;
  StreamSubscription<Object?>? _messageSub;
  Timer? _reconnectTimer;
  int _generation = 0;
  bool _disposed = false;
  bool _reconnectEnabled = true;
  bool _bootstrapProjectionSeen = false;

  // --- Backoff config ---
  static const _initialBackoff = Duration(seconds: 1);
  static const _maxBackoff = Duration(seconds: 30);
  int _backoffMultiplier = 1;

  // --- State ---
  final _stateController = StreamController<SessionConnectionState>.broadcast();
  final _eventController = StreamController<WireEvent>.broadcast();
  SessionConnectionState _state = SessionConnectionState.disconnected;

  // --- Session projection ---
  SessionInfo? _sessionInfo;
  List<SlashCommand> _commands = [];
  List<ModelOption> _models = [];
  List<AgentOption> _agents = [];
  List<ModeOption>? _modes;
  String? _cursor;
  String? _attachTicket;
  String? _olderCursor;
  bool _hasEarlier = false;
  HistoryGap? _lastHistoryGap;
  HelloWireEvent? _hello;
  int _clientMessageCounter = 0;

  /// `history-refresh` requests awaiting their frame (contract revision 28),
  /// with the reconnect cursor each was sent from. Only such an answer may
  /// move [_cursor]; see [_onMessage]. Every new socket starts empty, so an
  /// entry always belongs to the current one.
  final Map<String, String> _pendingRefreshes = {};

  /// Newer `history-page` requests awaiting their page. Their answers never
  /// move [_olderCursor], which names the page before the oldest one.
  final Set<String> _pendingNewerPages = <String>{};

  static const int _maxPendingHistoryRequests = 64;

  // --- Public API ---

  /// Stream of connection state changes.
  Stream<SessionConnectionState> get stateStream => _stateController.stream;

  /// Current connection state.
  SessionConnectionState get state => _state;

  /// Stream of parsed [WireEvent]s from the broker.
  Stream<WireEvent> get events => _eventController.stream;

  /// The session info from the `session` frame.
  SessionInfo? get sessionInfo => _sessionInfo;

  /// Available slash commands.
  List<SlashCommand> get commands => List.unmodifiable(_commands);

  /// Available model options.
  List<ModelOption> get models => List.unmodifiable(_models);

  /// Available agent options.
  List<AgentOption> get agents => List.unmodifiable(_agents);

  /// Available mode options.
  List<ModeOption>? get modes =>
      _modes == null ? null : List.unmodifiable(_modes!);

  /// The last opaque history cursor from the broker.
  String? get cursor => _cursor;

  /// Seeds a previously committed reconnect cursor before the first connect.
  ///
  /// The cursor is opaque broker state. It is accepted only while fully
  /// disconnected so an in-flight socket can never change identity.
  void seedCursor(String cursor) {
    if (_state != SessionConnectionState.disconnected) {
      throw StateError('History cursor can only be seeded while disconnected.');
    }
    final normalized = cursor.trim();
    if (normalized.isEmpty) {
      throw ArgumentError.value(cursor, 'cursor', 'Must not be empty.');
    }
    _cursor = normalized;
  }

  /// The last attach ticket issued by a history frame.
  String? get attachTicket => _attachTicket;

  /// Cursor for the next page before the attach tail/current page.
  String? get olderCursor => _olderCursor;

  /// Whether the broker advertises retained earlier transcript history.
  bool get hasEarlier => _hasEarlier;

  /// Last history cursor gap reported by the broker, if any.
  HistoryGap? get lastHistoryGap => _lastHistoryGap;

  /// Latest broker identity and compatibility negotiation frame.
  HelloWireEvent? get hello => _hello;

  /// Whether this connection must refuse mutating controls.
  bool get compatibilityReadOnly => _hello?.compatibility.readOnly ?? false;

  /// Most recent transport setup failure, cleared after a successful connect.
  Object? get lastConnectionError => _lastConnectionError;

  /// Opens the WebSocket connection and begins receiving frames.
  ///
  /// Subsequent calls while connecting/connected are no-ops.
  Future<void> connect() async {
    if (_state == SessionConnectionState.connecting ||
        _state == SessionConnectionState.connected) {
      return;
    }

    // Cancel any pending reconnect timer so it cannot
    // fire after we've started a fresh connection.
    _reconnectTimer?.cancel();
    _reconnectTimer = null;

    final gen = ++_generation;
    _pendingRefreshes.clear();
    _pendingNewerPages.clear();
    _reconnectEnabled = true;
    _bootstrapProjectionSeen = false;
    _backoffMultiplier = 1;
    _setState(SessionConnectionState.connecting);

    WebSocketAdapter? attemptAdapter;
    StreamSubscription<Object?>? attemptSub;
    var attemptEstablished = false;
    var endedBeforeEstablished = false;
    try {
      final url = await _streamUrl();
      final adapter = _adapterFactory(url);
      attemptAdapter = adapter;
      _adapter = adapter;
      final messageSub = adapter.messages.listen(
        (data) => _onMessage(data, gen),
        onError: (_) {
          if (attemptEstablished) {
            _onDisconnect(gen);
          } else {
            endedBeforeEstablished = true;
          }
        },
        onDone: () {
          if (attemptEstablished) {
            _onDisconnect(gen);
          } else {
            endedBeforeEstablished = true;
          }
        },
      );
      attemptSub = messageSub;
      _messageSub = messageSub;
      await adapter.connect();

      if (endedBeforeEstablished) {
        throw StateError('WebSocket closed while connecting.');
      }
      if (gen != _generation || !identical(_adapter, adapter)) {
        await _retireAdapterAttempt(adapter, messageSub);
        return;
      }
      if (!_reconnectEnabled || _state == SessionConnectionState.closed) {
        await _retireAdapterAttempt(adapter, messageSub);
        return;
      }
      attemptEstablished = true;
      _lastConnectionError = null;
      _setState(SessionConnectionState.connected);
      // Catching all exceptions during connect to trigger reconnect.
      // ignore: avoid_catches_without_on_clauses
    } catch (e) {
      if (attemptAdapter != null && attemptSub != null) {
        await _retireAdapterAttempt(attemptAdapter, attemptSub);
      }
      if (gen != _generation) return;
      _lastConnectionError = e;
      _invalidateWebSocketAuthCapabilityAfterConnectFailure();
      _onDisconnect(gen);
    }
  }

  // --- Outbound messages ---

  /// Sends a user prompt.
  ///
  /// The broker serializes prompts per-socket and spaces them ≥350ms.
  /// [draftRevision] is the shared draft revision this device had adopted, and
  /// [draftUpdateId] the token of a draft write it has not yet seen
  /// acknowledged, so the broker clears only the draft this send actually
  /// contained. Both are omitted against a legacy broker, which keeps its
  /// unconditional clear.
  ///
  /// [permissionMode] is the per-prompt approval mode, and must be an exact
  /// token this session advertised. Omitted leaves the session's own mode
  /// alone.
  String sendPrompt(
    String content, {
    SessionCurrentModel? model,
    List<PromptFileAttachment> files = const [],
    String? clientMessageId,
    int? draftRevision,
    String? draftUpdateId,
    String? permissionMode,
  }) {
    final id = _resolveClientMessageId(clientMessageId);
    _sendFrame(
      OutboundFrame.prompt(
        content,
        model: model,
        files: files,
        clientMessageId: id,
        draftRevision: draftRevision,
        draftUpdateId: draftUpdateId,
        permissionMode: permissionMode,
      ),
    );
    return id;
  }

  /// Replaces the broker-relayed unsent draft for this session.
  ///
  /// [updateId]/[baseRevision] carry the DR1 idempotency and optimistic
  /// concurrency tokens; both are omitted against a legacy broker.
  void sendDraft(String text, {String? updateId, int? baseRevision}) {
    _sendFrame(
      OutboundFrame.draft(text, updateId: updateId, baseRevision: baseRevision),
    );
  }

  /// Requests an older transcript page and returns its correlation id.
  String requestHistoryPage({
    String? cursor,
    int? limit,
    String? clientMessageId,
  }) {
    final pageCursor = (cursor ?? _olderCursor)?.trim();
    if (pageCursor == null || pageCursor.isEmpty) {
      throw StateError('No earlier history cursor is available.');
    }
    final id = _resolveClientMessageId(clientMessageId);
    _sendFrame(
      OutboundFrame.historyPage(
        cursor: pageCursor,
        limit: limit,
        clientMessageId: id,
      ),
    );
    return id;
  }

  /// Requests the page NEWER than [cursor] (contract revision 28), stopping at
  /// [until] when given, and returns its correlation id.
  ///
  /// Send only where a history frame carried `newerHistory`: a broker without
  /// the capability ignores the direction and answers with an older page,
  /// which the answer's missing direction exposes.
  String requestNewerHistoryPage({
    required String cursor,
    String? until,
    int? limit,
    String? clientMessageId,
  }) {
    final pageCursor = cursor.trim();
    if (pageCursor.isEmpty) {
      throw ArgumentError.value(cursor, 'cursor', 'Must not be empty.');
    }
    final id = _resolveClientMessageId(clientMessageId);
    _pendingNewerPages.add(id);
    while (_pendingNewerPages.length > _maxPendingHistoryRequests) {
      _pendingNewerPages.remove(_pendingNewerPages.first);
    }
    _sendFrame(
      OutboundFrame.historyPage(
        cursor: pageCursor,
        limit: limit,
        newer: true,
        until: until,
        clientMessageId: id,
      ),
    );
    return id;
  }

  /// Requests one incremental history frame from [cursor] (contract revision
  /// 28): the rows persisted since, with the boundaries after them.
  ///
  /// [cursor] must be this connection's current reconnect cursor, and the
  /// socket must be open; otherwise nothing is sent and null is returned. The
  /// answer is delivered only while [cursor] is still current, so a frame read
  /// from a position this connection has moved past can never move the
  /// reconnect cursor over rows the session view never received. Send only
  /// where a history frame carried `newerHistory`.
  String? requestHistoryRefresh({
    required String cursor,
    int? limit,
    String? clientMessageId,
  }) {
    final current = _cursor;
    final adapter = _adapter;
    if (current == null ||
        current != cursor ||
        adapter == null ||
        !adapter.isConnected) {
      return null;
    }
    final id = _resolveClientMessageId(clientMessageId);
    _pendingRefreshes[id] = current;
    while (_pendingRefreshes.length > _maxPendingHistoryRequests) {
      _pendingRefreshes.remove(_pendingRefreshes.keys.first);
    }
    _sendFrame(
      OutboundFrame.historyRefresh(
        cursor: current,
        clientMessageId: id,
        limit: limit,
      ),
    );
    return id;
  }

  /// Sends a semantic plan approve/revise/exit action.
  String sendPlanAction(
    PlanActionRequest request, {
    String? clientMessageId,
  }) {
    final id = _resolveClientMessageId(clientMessageId);
    _sendFrame(OutboundFrame.planAction(request, clientMessageId: id));
    return id;
  }

  /// Sends one validated interaction from a sandboxed HTML artifact.
  String sendArtifactInteraction(
    ArtifactInteractionRequest request, {
    String? clientMessageId,
  }) {
    final id = _resolveClientMessageId(clientMessageId);
    _sendFrame(
      OutboundFrame.artifactInteraction(request, clientMessageId: id),
    );
    return id;
  }

  /// Acknowledges one broker-issued attach ticket.
  void sendAck(String attachTicket, {String? clientMessageId}) {
    _sendFrame(
      OutboundFrame.ack(
        attachTicket: attachTicket,
        clientMessageId: clientMessageId,
      ),
    );
  }

  /// Negatively acknowledges one broker-issued attach ticket.
  void sendNack(String attachTicket, {String? clientMessageId}) {
    _sendFrame(
      OutboundFrame.nack(
        attachTicket: attachTicket,
        clientMessageId: clientMessageId,
      ),
    );
  }

  /// Sends a slash command.
  String sendCommand(
    String name, {
    Map<String, dynamic>? args,
    SessionCurrentModel? model,
    String? clientMessageId,
  }) {
    final id = _resolveClientMessageId(clientMessageId);
    _sendFrame(
      OutboundFrame.command(
        name,
        args: args,
        model: model,
        clientMessageId: id,
      ),
    );
    return id;
  }

  /// Switches the session's active agent/mode (e.g. build/plan).
  ///
  /// [agent] must be one of the advertised [agents] names; the broker
  /// validates against the adapter's live roster and nacks anything else.
  String sendSetAgent(
    String agent, {
    String? clientMessageId,
  }) {
    final id = _resolveClientMessageId(clientMessageId);
    _sendFrame(OutboundFrame.setAgent(agent, clientMessageId: id));
    return id;
  }

  /// Approves or rejects a permission request.
  String sendApprove(
    String requestId,
    String decision, {
    String? clientMessageId,
  }) {
    final id = _resolveClientMessageId(clientMessageId);
    _sendFrame(
      OutboundFrame.approve(
        requestId,
        decision,
        clientMessageId: id,
      ),
    );
    return id;
  }

  /// Answers a question from the agent.
  ///
  /// [answers] is `string[][]`: one list per question in the request.
  String sendAnswer(
    String requestId,
    List<List<String>> answers, {
    String? clientMessageId,
  }) {
    final id = _resolveClientMessageId(clientMessageId);
    _sendFrame(OutboundFrame.answer(requestId, answers, clientMessageId: id));
    return id;
  }

  /// Dismisses a question from the agent.
  String sendRejectQuestion(
    String requestId, {
    String? clientMessageId,
  }) {
    final id = _resolveClientMessageId(clientMessageId);
    _sendFrame(OutboundFrame.rejectQuestion(requestId, clientMessageId: id));
    return id;
  }

  /// Sends a file to the session.
  ///
  /// The broker reads `msg.data` (not `content`).
  String sendFile({
    required String name,
    required String data,
    String? mimeType,
    String? clientMessageId,
  }) {
    final id = _resolveClientMessageId(clientMessageId);
    _sendFrame(
      OutboundFrame.file(
        name: name,
        data: data,
        mimeType: mimeType,
        clientMessageId: id,
      ),
    );
    return id;
  }

  /// Requests terminal handoff on this exact Drive socket.
  String sendHandoff({String? clientMessageId}) {
    final id = _resolveClientMessageId(clientMessageId);
    _sendFrame(OutboundFrame.handoff(clientMessageId: id));
    return id;
  }

  /// Closes the connection.
  ///
  /// Set [reconnect] to `true` to allow automatic reconnect.
  Future<void> close({bool reconnect = false}) async {
    _reconnectEnabled = reconnect;
    // Invalidate every in-flight connect/disconnect continuation before the
    // adapter is torn down. Reattach starts a fresh generation in connect().
    _generation++;
    await _closeAdapter();
    _setState(SessionConnectionState.closed);
  }

  /// Re-attaches the stream under a new control [mode] — `resume` to Drive
  /// (Take over), `live` to join an existing live owner, or null to Observe
  /// (hand back). [reason] carries the
  /// drive-attach intent for a `resume` attach so the broker can arbitrate
  /// ownership atomically; [ownerRevision] qualifies `join-existing` only.
  /// Null keeps the legacy mode-only attach. Closes the current socket and
  /// reconnects; the fresh `connect()` bumps the generation so any late
  /// disconnect from the old socket is ignored. The history cursor is kept so
  /// the broker resumes from where we were.
  Future<void> reattach({
    String? mode,
    String? reason,
    bool readOnly = false,
    SessionOwnerRevision? ownerRevision,
  }) async {
    if (_disposed) return;
    _mode = mode;
    _reason = reason;
    _readOnly = _readOnly || readOnly;
    _ownerRevision = reason == 'join-existing' ? ownerRevision : null;
    // A fresh attach must not inherit the previous attempt's failure. `close()`
    // below emits `closed` synchronously-ish, and `connect()` does not clear
    // this until after it has awaited the auth ticket — so a listener
    // reading
    // "closed + an error is present" saw the OLD error and declared the new
    // attach terminally failed before it had even started. Not cleared in
    // `close()` itself: a broker `STREAM_ATTACH_FAILED` sets this and then the
    // socket closes, and that pairing is exactly what the listener is for.
    _lastConnectionError = null;
    await close();
    await connect();
  }

  /// Closes the socket and attaches again as it was: the same control mode,
  /// drive-attach reason and owner revision, the read-only latch, and the
  /// history cursor as the ticket — what a dropped socket's reconnect sends.
  /// A broker that no longer has that position answers with a capped reset
  /// whose positions are valid.
  Future<void> restartAttach() async {
    if (_disposed) return;
    // As for [reattach]: the new attach must not inherit the old failure.
    _lastConnectionError = null;
    await close();
    await connect();
  }

  /// Raises the read-only latch without touching the socket, so the NEXT
  /// (re)connect declares it. Used before the first connect, which is what
  /// keeps a session this client cannot reason about from ever having a
  /// mutable socket — not even for the round trip a re-attach would take.
  void requireReadOnly() {
    _readOnly = true;
  }

  /// Drops any requested control mode/reason without touching the socket, so
  /// the next (re)connect attaches as Observe. Called when an explicit
  /// authority request fails, times out, or loses its live owner — a later
  /// automatic reconnect must never silently retry it.
  void disarmDriveAuthority() {
    _mode = null;
    _reason = null;
    _ownerRevision = null;
  }

  /// Releases all resources. Cannot be reused after this.
  Future<void> dispose() async {
    _disposed = true;
    _reconnectEnabled = false;
    _generation++;
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
    await _closeAdapter();
    if (_ownsDio) _dio.close();
    _setState(SessionConnectionState.closed);
    await _stateController.close();
    await _eventController.close();
  }

  // --- Internal ---

  Future<String> _streamUrl() async {
    final params = _resolver.streamAttachParameters(
      mode: _mode,
      reason: _reason,
      readOnly: _readOnly,
      ownerRevision: _ownerRevision,
      ticket: _cursor,
      initialHistory: _initialHistory,
      artifactMode: _artifactMode,
    );
    String? wsAuthTicket;
    if (_resolver.hasCredential && _checkedTicketRevision == null) {
      await _probeWebSocketAuthCapability();
    }
    if (_resolver.hasCredential && !_legacyCredentialQueryRequired) {
      final response = await _dio
          .post<Map<String, dynamic>>(
            _resolver.wsAuthTicketEndpoint,
            data: {'tool': _tool, 'sessionId': _sessionId, 'params': params},
            options: Options(headers: _resolver.jsonHeaders),
          )
          .timeout(_authRequestTimeout);
      wsAuthTicket = response.data?['wsAuthTicket'] as String?;
      if (wsAuthTicket == null || wsAuthTicket.isEmpty) {
        throw const FormatException(
          'Broker did not return a WebSocket authorization ticket.',
        );
      }
    }
    return _resolver.streamEndpoint(
      _tool,
      _sessionId,
      mode: _mode,
      reason: _reason,
      readOnly: _readOnly,
      ownerRevision: _ownerRevision,
      ticket: _cursor,
      initialHistory: _initialHistory,
      artifactMode: _artifactMode,
      wsAuthTicket: wsAuthTicket,
      legacyCredentialQuery: _legacyCredentialQueryRequired,
    );
  }

  Future<void> _probeWebSocketAuthCapability() async {
    var probe = _ticketProbes[_resolver];
    if (probe == null || probe.age.elapsed >= _probeLifetime) {
      probe = (
        revision: _readWebSocketAuthRevision(),
        age: Stopwatch()..start(),
      );
      _ticketProbes[_resolver] = probe;
    }
    final revisionFuture = probe.revision;
    try {
      final revision = await revisionFuture.timeout(_authRequestTimeout);
      _legacyCredentialQueryRequired = revision == 15;
      if (!_legacyCredentialQueryRequired) {
        _checkedTicketRevision = revisionFuture;
      }
    } finally {
      if (_checkedTicketRevision == null &&
          identical(_ticketProbes[_resolver]?.revision, revisionFuture)) {
        _ticketProbes[_resolver] = null;
      }
    }
  }

  Future<int> _readWebSocketAuthRevision() async {
    final health = await _dio.get<Map<String, dynamic>>(
      _resolver.healthEndpoint,
      options: Options(headers: _resolver.authHeaders),
    );
    final contract = health.data?['contract'];
    final revision = contract is Map<String, dynamic>
        ? contract['revision']
        : null;
    if (revision is! int) {
      throw const BrokerException(
        statusCode: 401,
        message:
            'Broker credential was rejected or authenticated health is '
            'unavailable.',
        error: BrokerError(
          error:
              'Authenticated broker health did not include a contract '
              'identity.',
          code: 'AUTH_REQUIRED',
        ),
      );
    }
    if (revision < cosyncingClientMinimumBrokerRevision) {
      throw UnsupportedError(
        'Broker contract revision $revision is older than client minimum '
        '$cosyncingClientMinimumBrokerRevision.',
      );
    }
    return revision;
  }

  void _invalidateWebSocketAuthCapabilityAfterConnectFailure() {
    if (!_resolver.hasCredential) return;
    // A late failure from one tab cannot invalidate a newer probe.
    if (identical(_ticketProbes[_resolver]?.revision, _checkedTicketRevision)) {
      _ticketProbes[_resolver] = null;
    }
    _checkedTicketRevision = null;
  }

  void _setState(SessionConnectionState s) {
    _state = s;
    if (!_stateController.isClosed) {
      _stateController.add(s);
    }
  }

  void _sendFrame(Map<String, dynamic> frame) {
    final adapter = _adapter;
    if (adapter == null || !adapter.isConnected) {
      return;
    }
    adapter.sendJson(frame);
  }

  String _resolveClientMessageId(String? explicit) {
    if (explicit != null) {
      final trimmed = explicit.trim();
      if (!_isValidClientMessageId(trimmed)) {
        throw ArgumentError.value(
          explicit,
          'clientMessageId',
          'Must match [A-Za-z0-9._:-] and be at most 160 characters.',
        );
      }
      return trimmed;
    }
    return _nextClientMessageId();
  }

  String _nextClientMessageId() {
    final now = DateTime.now().microsecondsSinceEpoch.toRadixString(36);
    final sequence = (_clientMessageCounter++).toRadixString(36);
    return 'ca.$now.$sequence';
  }

  static bool _isValidClientMessageId(String id) {
    return id.isNotEmpty &&
        id.length <= 160 &&
        RegExp(r'^[A-Za-z0-9._:-]+$').hasMatch(id);
  }

  Future<void> _closeAdapter() async {
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
    await _messageSub?.cancel();
    _messageSub = null;
    await _adapter?.close();
    _adapter = null;
  }

  void _onMessage(Object? data, int gen) {
    if (gen != _generation || _disposed) return;

    final Map<String, dynamic> json;
    if (data is Map<String, dynamic>) {
      json = data;
    } else if (data is String) {
      try {
        json = jsonDecode(data) as Map<String, dynamic>;
      } on FormatException {
        return;
      }
    } else {
      return;
    }

    final event = WireEvent.fromJson(json);
    if (event is HistoryWireEvent && event.clientMessageId != null) {
      // A refresh answer (contract revision 28) is an increment from the
      // cursor it was requested at. One nobody is waiting for, or one from a
      // cursor this connection has since moved past, would carry the reconnect
      // cursor over rows the session view never received: drop it whole.
      final requestedFrom = _pendingRefreshes.remove(event.clientMessageId);
      if (requestedFrom == null || requestedFrom != _cursor || event.reset) {
        return;
      }
    } else if (event is HistoryWireEvent && event.reset) {
      // A reset replaces the history every earlier refresh was asked of, so
      // none of them can be answered any more, even one whose cursor the
      // reset happens to restore (a revert of exactly the refreshed rows).
      _pendingRefreshes.clear();
    } else if (event is NackWireEvent && event.clientMessageId != null) {
      _pendingRefreshes.remove(event.clientMessageId);
      _pendingNewerPages.remove(event.clientMessageId);
    }
    _updateState(event);
    if (!_eventController.isClosed) {
      _eventController.add(event);
    }
  }

  void _updateState(WireEvent event) {
    switch (event) {
      case HelloWireEvent():
        _hello = event;
      case SessionWireEvent(:final info):
        _bootstrapProjectionSeen = true;
        _sessionInfo = info;
        final drive = info.control?.drive;
        final isDriving =
            (drive?.supported ?? false) && drive?.state == DriveState.driving;
        if (isDriving) {
          _reason = switch (_reason) {
            'create' => 'app-restore',
            'takeover' => 'lease-restore',
            final reason => reason,
          };
        }
      case HistoryWireEvent(:final cursor, :final clientMessageId)
          when clientMessageId != null:
        // A refresh answer [_onMessage] accepted: it advances the reconnect
        // position only. It issues no attach ticket, and it restates no
        // paging start or reconnect gap to replace.
        if (cursor != null) _cursor = cursor;
      case HistoryWireEvent(:final reset, :final cursor):
        // The transport forwards transcript rows to [events] and keeps only
        // scalar paging state. The session view's bounded history window is
        // the single owner of decoded rows; a second unbounded copy here grew
        // with every live frame and every repeated page.
        _bootstrapProjectionSeen = true;
        if (cursor != null) {
          _cursor = cursor;
        }
        _attachTicket = event.attachTicket ?? cursor ?? _attachTicket;
        // An incremental unavailable-history gap deliberately omits paging
        // metadata because it has nothing authoritative to replace it with.
        // Keep the last accepted backward cursor; only a reset or a newly
        // supplied cursor can replace that paging position.
        if (reset || event.olderCursor != null) {
          _olderCursor = event.olderCursor;
          _hasEarlier = event.hasEarlier && event.olderCursor != null;
        }
        _lastHistoryGap = event.gap;
      case HistoryPageWireEvent(:final clientMessageId)
          when _pendingNewerPages.remove(clientMessageId):
        // A newer page moves no older boundary, whatever it answered.
        break;
      case HistoryPageWireEvent(:final cursor, :final hasMore):
        _olderCursor = cursor;
        _hasEarlier = hasMore && cursor != null;
      case MessageWireEvent():
        // Live rows go to [events] only; see the history case above.
        break;
      case CommandsWireEvent(:final commands):
        _commands = commands;
      case OptionsWireEvent(
        :final models,
        :final agents,
        :final modes,
      ):
        _models = models;
        _agents = agents;
        _modes = modes;
      case EndedWireEvent():
        _reconnectEnabled = false;
        unawaited(_closeAdapter());
        _setState(SessionConnectionState.closed);
      case AttachConflictWireEvent():
        // Explicit create/takeover reasons are one-shot authority requests.
        // A denied attach continues as Observe and must never silently retry
        // the same authority request on a later transport reconnect.
        _mode = null;
        _reason = null;
        _ownerRevision = null;
      case ErrorWireEvent(:final message) when !_bootstrapProjectionSeen:
        // A broker-declared error before either session identity or history
        // is an attach refusal, not a transient network drop. Retrying the
        // identical ticket/mode can only loop and hides the real cause behind
        // a later client-side timeout.
        final detail = message.trim().isEmpty
            ? 'The broker could not attach this session.'
            : message.trim();
        _lastConnectionError = BrokerException(
          statusCode: 500,
          message: detail,
          error: BrokerError(error: detail, code: 'STREAM_ATTACH_FAILED'),
        );
        _reconnectEnabled = false;
        _reconnectTimer?.cancel();
        _reconnectTimer = null;
        unawaited(_closeAdapter());
        _setState(SessionConnectionState.closed);
      case ErrorWireEvent():
      case NoticeWireEvent():
      case UnknownWireEvent():
      case DraftWireEvent():
      case AckWireEvent():
      case NackWireEvent():
        // Ordinary frames carry no attach-authority answer; the requested
        // mode/reason must survive them so a mid-stream notice or ack cannot
        // demote the next reconnect to Observe.
        break;
    }
  }

  void _onDisconnect(int gen) {
    if (gen != _generation || _disposed) return;

    _messageSub?.cancel();
    _messageSub = null;
    _adapter = null;

    if (!_reconnectEnabled) {
      _setState(SessionConnectionState.closed);
      return;
    }

    _setState(SessionConnectionState.reconnecting);
    _scheduleReconnect(gen);
  }

  Future<void> _retireAdapterAttempt(
    WebSocketAdapter adapter,
    StreamSubscription<Object?> messageSub,
  ) async {
    if (identical(_messageSub, messageSub)) _messageSub = null;
    if (identical(_adapter, adapter)) _adapter = null;
    try {
      await messageSub.cancel();
    } on Object {
      // Retirement still closes the underlying adapter below.
    }
    try {
      await adapter.close();
    } on Object {
      // A failed close cannot reactivate a generation-fenced attempt.
    }
  }

  void _scheduleReconnect(int gen) {
    final delay = _initialBackoff * _backoffMultiplier;
    _reconnectTimer = Timer(delay, () async {
      // If a newer connect() or another reconnect already
      // bumped the generation, this timer is stale.
      if (gen != _generation || !_reconnectEnabled || _disposed) {
        return;
      }
      // Bump generation so events from any prior adapter
      // are suppressed by the gen check in _onMessage.
      final reconnectGen = ++_generation;
      _pendingRefreshes.clear();
      _pendingNewerPages.clear();
      _bootstrapProjectionSeen = false;

      WebSocketAdapter? attemptAdapter;
      StreamSubscription<Object?>? attemptSub;
      var attemptEstablished = false;
      var endedBeforeEstablished = false;
      try {
        final url = await _streamUrl();
        final adapter = _adapterFactory(url);
        attemptAdapter = adapter;
        _adapter = adapter;
        final messageSub = adapter.messages.listen(
          (data) => _onMessage(data, reconnectGen),
          onError: (_) {
            if (attemptEstablished) {
              _onDisconnect(reconnectGen);
            } else {
              endedBeforeEstablished = true;
            }
          },
          onDone: () {
            if (attemptEstablished) {
              _onDisconnect(reconnectGen);
            } else {
              endedBeforeEstablished = true;
            }
          },
        );
        attemptSub = messageSub;
        _messageSub = messageSub;
        await adapter.connect();

        if (endedBeforeEstablished) {
          throw StateError('WebSocket closed while reconnecting.');
        }
        if (reconnectGen != _generation || !identical(_adapter, adapter)) {
          await _retireAdapterAttempt(adapter, messageSub);
          return;
        }
        if (!_reconnectEnabled || _state == SessionConnectionState.closed) {
          await _retireAdapterAttempt(adapter, messageSub);
          return;
        }
        attemptEstablished = true;
        _lastConnectionError = null;
        _setState(SessionConnectionState.connected);
        _backoffMultiplier = 1;
        // Catching all exceptions during reconnect to retry.
        // ignore: avoid_catches_without_on_clauses
      } catch (e) {
        if (attemptAdapter != null && attemptSub != null) {
          await _retireAdapterAttempt(attemptAdapter, attemptSub);
        }
        if (reconnectGen != _generation) return;
        _lastConnectionError = e;
        _invalidateWebSocketAuthCapabilityAfterConnectFailure();
        _backoffMultiplier = (_backoffMultiplier * 2).clamp(
          1,
          _maxBackoff.inSeconds,
        );
        _scheduleReconnect(reconnectGen);
      }
    });
  }
}
