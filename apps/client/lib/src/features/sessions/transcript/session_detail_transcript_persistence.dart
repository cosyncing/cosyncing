part of '../detail/session_detail_controller.dart';

// Capture the repository on enqueue: a final flush during provider disposal
// must not look up a provider through an already disposed ref.
typedef _PendingTranscript = ({
  SessionTranscriptSnapshot snapshot,
  SessionCacheWriteAdmission admission,
  SessionTranscriptRepository repository,
});

extension _SessionDetailTranscriptPersistence on SessionDetailController {
  void _flushTranscriptPersistence({bool retiring = false}) {
    _transcriptSaveTimer?.cancel();
    _transcriptSaveTimer = null;
    _drainTranscriptPersistence(retiring: retiring);
  }

  void _drainTranscriptPersistence({bool retiring = false}) {
    if (_transcriptSaveTimer != null ||
        (_transcriptCommitInFlight && !retiring)) {
      return;
    }
    final pending = _pendingTranscript;
    if (pending == null) return;
    _pendingTranscript = null;
    final tickets = List<_PendingAttachTicket>.of(_pendingTranscriptTickets);
    _pendingTranscriptTickets.clear();
    if (retiring) {
      // Enter the repository FIFO while the old scope still owns this last
      // snapshot. An earlier save may be in flight, but the controller can
      // no longer retain this slot across disposal or a source switch.
      unawaited(_commitTranscriptSnapshot(pending, tickets: const []));
      return;
    }
    _transcriptCommitInFlight = true;
    unawaited(
      _commitTranscriptSnapshot(
        pending,
        tickets: tickets,
      ).whenComplete(() {
        _transcriptCommitInFlight = false;
        if (!_disposed) _drainTranscriptPersistence();
      }),
    );
  }
}
