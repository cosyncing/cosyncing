import { randomBytes } from 'node:crypto';
import { subscribe } from 'node:diagnostics_channel';
import type { Duplex } from 'node:stream';
import { ping, WebSocket as Socket, type Dispatcher } from 'undici';

const streams = new Map<Socket, { check(): void; pong(payload: Buffer): void }>();

// Undici reports control frames through its diagnostics channel. Match both
// the connection and the challenge, even when several windows use one route.
subscribe('undici:websocket:pong', event => {
  const { websocket, payload } = event as { websocket: Socket; payload: Buffer };
  if (Buffer.isBuffer(payload)) streams.get(websocket)?.pong(payload);
});

export function recheckStreams() {
  for (const stream of streams.values()) stream.check();
}

export function openSocket(url: string, dispatcher: Dispatcher, suspect: () => void, taken: () => void) {
  // A blackholed peer never completes a WebSocket close handshake. Keep
  // just this upgraded stream so we can release it without closing the pool.
  let connection: Duplex | undefined;
  const socket = new Socket(url, { dispatcher: dispatcher.compose(dispatch => (options, handler) => {
    const upgrade = handler.onRequestUpgrade?.bind(handler);
    handler.onRequestUpgrade = (controller, status, headers, stream) => {
      connection = stream;
      upgrade?.(controller, status, headers, stream);
      taken();
    };
    return dispatch(options, handler);
  }) });
  let challenge: Buffer | undefined;
  let timer: ReturnType<typeof setTimeout>;
  function expire() {
    if (socket.readyState === Socket.OPEN) suspect();
    socket.close();
    connection?.destroy();
  }
  // Waking up or changing networks usually means the stream is dead, so ask
  // for a quick answer. A routine check allows for a server that is busy
  // reading a large session.
  function check(deadline = 4000) {
    // Repeated network notifications must not postpone a missed pong.
    if (challenge) return;
    clearTimeout(timer);
    if (socket.readyState !== Socket.OPEN) return expire();
    challenge = randomBytes(12);
    timer = setTimeout(expire, deadline);
    try { ping(socket, challenge); }
    catch { expire(); }
  }
  function schedule() {
    clearTimeout(timer);
    challenge = undefined;
    timer = setTimeout(check, 20000, 12000);
  }
  // A pong can be queued behind a single large history frame. Undici
  // delivers the message only when complete, so measure silence on the wire.
  function progress() {
    if (challenge && socket.readyState === Socket.OPEN) timer.refresh();
  }
  socket.addEventListener('open', () => {
    connection?.on('data', progress);
    streams.set(socket, { check, pong(payload) {
      if (challenge?.equals(payload)) schedule();
    } });
    schedule();
  }, { once: true });
  socket.addEventListener('close', () => {
    connection?.off('data', progress);
    clearTimeout(timer);
    streams.delete(socket);
  }, { once: true });
  return socket as unknown as WebSocket;
}
