import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:broker_client/broker_client.dart';
import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/features/connection/data/broker_route_transport.dart';
import 'package:cosyncing_client/src/features/connection/model/broker_route_context.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/session_artifact_file_service.dart';
import 'package:cosyncing_client/src/platform/connection/broker_media_relay_io.dart';
import 'package:cosyncing_client/src/platform/connection/broker_route_transport_io.dart';
import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test(
    'saved proxy carries HTTP, TLS, streams and WebSockets without bypass',
    () async {
      final root = Directory.current.path.endsWith('/apps/client')
          ? Directory.current.parent.parent.path
          : Directory.current.path;
      final fixture = await Process.start(
        'bun',
        ['run', 'e2e/harness/fakes/native-proxy-fixture.ts'],
        workingDirectory: root,
        environment: {'COSYNCING_TEST_PROXY_IPV6': '1'},
      );
      final errors = StringBuffer();
      final stderr = fixture.stderr
          .transform(utf8.decoder)
          .listen(errors.write);
      final output = StreamIterator(
        fixture.stdout.transform(utf8.decoder).transform(const LineSplitter()),
      );
      addTearDown(() async {
        await fixture.stdin.close();
        try {
          expect(
            await fixture.exitCode.timeout(const Duration(seconds: 5)),
            0,
            reason: errors.toString(),
          );
        } on TimeoutException {
          fixture.kill(ProcessSignal.sigkill);
          await fixture.exitCode;
          fail('Proxy fixture did not close: $errors');
        } finally {
          await output.cancel();
          await stderr.cancel();
        }
      });
      expect(
        await output.moveNext().timeout(const Duration(seconds: 5)),
        isTrue,
      );
      final config = jsonDecode(output.current) as Map<String, dynamic>;
      SecurityContext.defaultContext.setTrustedCertificatesBytes(
        utf8.encode(config['caPem'] as String),
      );
      BrokerRouteContext context(
        BrokerProxyProtocol protocol, {
        bool tls = false,
        bool remoteDns = false,
        bool wrongPassword = false,
        bool ipv6 = false,
        String? destinationHost,
      }) {
        final proxy = BrokerProxyProfile(
          id: protocol.name,
          name: 'Local fixture',
          protocol: protocol,
          host: '127.0.0.1',
          port:
              config[protocol == BrokerProxyProtocol.http
                      ? 'httpPort'
                      : 'socksPort']
                  as int,
          generation: 1,
          credentialKey: 'fixture-secret',
        );
        return BrokerRouteContext(
          profileId: 'fixture',
          incarnation: 'one',
          routeId: 'primary',
          routeGeneration: 1,
          networkGeneration: 1,
          origin: Uri(
            scheme: tls ? 'https' : 'http',
            host:
                destinationHost ??
                (ipv6
                    ? '::1'
                    : (remoteDns ? 'proxy-only.invalid' : '127.0.0.1')),
            port:
                config[ipv6
                        ? (tls ? 'tls6Port' : 'plain6Port')
                        : (tls ? 'tlsPort' : 'plainPort')]
                    as int,
          ),
          proxyId: proxy.id,
          proxy: proxy,
          proxyCredentials: BrokerProxyCredentials(
            'fixture-user',
            wrongPassword ? 'wrong' : 'fixture-password',
          ),
        );
      }

      Dio client(BrokerRouteContext route) => Dio(
        BaseOptions(
          baseUrl: route.origin.toString(),
          followRedirects: false,
          connectTimeout: const Duration(seconds: 10),
          receiveTimeout: const Duration(seconds: 10),
          headers: {'x-cosyncing-token': 'broker-fixture-token'},
        ),
      )..httpClientAdapter = routeHttpAdapter(route);

      for (final protocol in BrokerProxyProtocol.values) {
        for (final tls in [false, true]) {
          final route = context(protocol, tls: tls, remoteDns: !tls);
          final http = client(route);
          try {
            expect(
              (await http.get<Map<String, dynamic>>('/ready')).data!['ok'],
              isTrue,
            );
            final range = await http.get<List<int>>(
              '/file',
              options: Options(
                headers: {'Range': 'bytes=32-63'},
                responseType: ResponseType.bytes,
              ),
            );
            expect(range.statusCode, 206);
            expect(range.data, List.filled(32, 97));
            final download = await http.get<ResponseBody>(
              '/file',
              options: Options(responseType: ResponseType.stream),
            );
            expect(
              await download.data!.stream.fold<int>(
                0,
                (n, data) => n + data.length,
              ),
              256 * 1024,
            );
            // Platform decoders only see a local capability. The relay sends
            // ranged media through the same proxy, retaining that approved path
            // during a healthy handoff and stopping it on sign-out/removal.
            final lease = BrokerRouteTransport(route);
            final (mediaUri, closeRelay) = await createBrokerMediaRelay(
              route,
              route.origin.replace(path: '/api/media-previews/${'A' * 43}'),
            );
            final release = lease.retainResource(closeRelay);
            final decoder = HttpClient()..findProxy = (_) => 'DIRECT';
            try {
              lease.retire(allowPinned: true);
              final mediaRequest = await decoder.getUrl(mediaUri);
              mediaRequest.headers.set('range', 'bytes=32-63');
              final media = await mediaRequest.close();
              expect(media.statusCode, 206);
              expect(
                await media.expand((bytes) => bytes).toList(),
                List.filled(32, 97),
              );
              final invalid = await decoder.getUrl(
                mediaUri.replace(path: '/not-the-capability'),
              );
              expect((await invalid.close()).statusCode, 404);
              lease.retire();
              await expectLater(
                () async => (await decoder.getUrl(mediaUri)).close(),
                throwsA(anyOf(isA<SocketException>(), isA<HttpException>())),
              );
            } finally {
              decoder.close(force: true);
              closeRelay();
              release();
            }
            final transferRoute = BrokerRouteTransport(route);
            final ordinary = BrokerClient(
              baseUrl: route.origin.toString(),
              token: 'broker-fixture-token',
              dio: transferRoute.dio(),
            );
            bindResolverRoute(ordinary.resolver, transferRoute);
            final backend = BrokerArtifactDownloadBackend(ordinary);
            try {
              final sessions = transferRoute.sessionClient();
              final probe = transferRoute.probeClient();
              expect(probe, isNot(same(sessions)));
              transferRoute.abandonProbeClient(probe);
              expect(transferRoute.sessionClient(), same(sessions));
              final ready = await sessions.getUri<Map<String, dynamic>>(
                route.origin.replace(path: '/ready'),
                options: Options(
                  headers: {'x-cosyncing-token': 'broker-fixture-token'},
                ),
              );
              expect(ready.data!['ok'], isTrue);
              await withPinnedBrokerRoute(ordinary, () async {
                final first = await backend.fetchArtifactUrlRangeBounded(
                  '/file',
                  rangeStart: 0,
                  rangeEnd: 31,
                  maxBytes: 32,
                );
                expect(first.bytes, List.filled(32, 97));
                // A provider replacing its REST client must not cancel the
                // already admitted transfer's next range on the old path.
                ordinary.close();
                transferRoute.retire(allowPinned: true);
                expect(
                  transferRoute.sessionClient,
                  throwsA(isA<BrokerRouteException>()),
                );
                await expectLater(
                  sessions.getUri<void>(
                    route.origin.replace(path: '/must-not-arrive'),
                  ),
                  throwsA(isA<DioException>()),
                );
                final next = await backend.fetchArtifactUrlRangeBounded(
                  '/file',
                  rangeStart: 32,
                  rangeEnd: 63,
                  maxBytes: 32,
                  ifRange: first.etag,
                );
                expect(next.bytes, List.filled(32, 97));
                expect(
                  transferRoute.dio,
                  throwsA(isA<BrokerRouteException>()),
                );
                transferRoute.retire();
                await expectLater(
                  backend.fetchArtifactUrlRangeBounded(
                    '/file',
                    rangeStart: 64,
                    rangeEnd: 95,
                    maxBytes: 32,
                  ),
                  throwsA(isA<BrokerException>()),
                );
              });
            } finally {
              ordinary.close();
              transferRoute.retire();
            }
            await expectLater(
              http.get<Object>('/redirect'),
              throwsA(isA<DioException>()),
            );
            final upload = await http.post<Map<String, dynamic>>(
              '/upload',
              data: Stream<List<int>>.fromIterable(
                List.generate(8, (_) => List.filled(8192, 42)),
              ),
              options: Options(
                headers: {'content-length': 65536},
                contentType: 'application/octet-stream',
              ),
            );
            expect(upload.data!['bytes'], 65536);
            final socket = routeSocketAdapter(
              route,
              route.origin
                  .replace(scheme: tls ? 'wss' : 'ws', path: '/stream')
                  .toString(),
            );
            final frames = StreamIterator(socket.messages);
            try {
              await socket.connect();
              expect(
                await frames.moveNext().timeout(const Duration(seconds: 10)),
                isTrue,
              );
              expect(frames.current, {'kind': 'ready'});
              socket.sendJson({'echo': protocol.name});
              expect(
                await frames.moveNext().timeout(const Duration(seconds: 10)),
                isTrue,
              );
              expect(frames.current, {'echo': protocol.name});
            } finally {
              await frames.cancel();
              await socket.close();
            }
          } on Object catch (error, stack) {
            final inspection = Dio();
            final evidence = await inspection.get<Object>(
              'http://127.0.0.1:${config['controlPort']}/',
            );
            inspection.close(force: true);
            Error.throwWithStackTrace(
              StateError(
                '${protocol.name} TLS=$tls: $error; ${evidence.data}; $errors',
              ),
              stack,
            );
          } finally {
            http.close(force: true);
          }
        }
        // These destinations listen on ::1; the fixture cannot silently map
        // IPv6 onto IPv4. Exercise both CONNECT/TLS and ordinary proxy HTTP,
        // including SOCKS address-type 4 and WebSocket framing.
        for (final tls in [false, true]) {
          final route = context(protocol, tls: tls, ipv6: true);
          final http = client(route);
          try {
            final range = await http.get<List<int>>(
              '/file',
              options: Options(
                headers: {'Range': 'bytes=32-63'},
                responseType: ResponseType.bytes,
              ),
            );
            expect(range.statusCode, 206);
            expect(range.data, List.filled(32, 97));
            final socket = routeSocketAdapter(
              route,
              route.origin
                  .replace(scheme: tls ? 'wss' : 'ws', path: '/stream')
                  .toString(),
            );
            final frames = StreamIterator(socket.messages);
            try {
              await socket.connect();
              expect(
                await frames.moveNext().timeout(const Duration(seconds: 10)),
                isTrue,
              );
              expect(frames.current, {'kind': 'ready'});
            } finally {
              await frames.cancel();
              await socket.close();
            }
          } finally {
            http.close(force: true);
          }
        }
        final failedDns = client(
          context(
            protocol,
            tls: true,
            destinationHost: 'missing.proxy-only.invalid',
          ),
        );
        try {
          await expectLater(
            failedDns.get<Object>('/must-not-arrive'),
            throwsA(
              isA<DioException>().having(
                (error) => error.error,
                'proxy failure',
                isA<BrokerRouteException>().having(
                  (error) => error.code,
                  'stage',
                  protocol == BrokerProxyProtocol.http
                      ? 'PROXY_TUNNEL_REFUSED'
                      : 'DESTINATION_UNAVAILABLE',
                ),
              ),
            ),
          );
        } finally {
          failedDns.close(force: true);
        }
        final hanging = client(
          context(protocol, tls: true, destinationHost: 'proxy-hang.invalid'),
        );
        final cancellation = CancelToken();
        try {
          final canceled = expectLater(
            hanging.get<Object>('/must-not-arrive', cancelToken: cancellation),
            throwsA(
              isA<DioException>().having(
                (error) => error.type,
                'kind',
                DioExceptionType.cancel,
              ),
            ),
          );
          expect(
            await output.moveNext().timeout(
              const Duration(seconds: 5),
              onTimeout: () => throw TimeoutException(
                '${protocol.name} did not reach the pending handshake',
              ),
            ),
            isTrue,
          );
          expect(jsonDecode(output.current), {'waiting': protocol.name});
          cancellation.cancel('Fixture cancellation');
          await canceled;
          expect(
            await output.moveNext().timeout(
              const Duration(seconds: 5),
              onTimeout: () => throw TimeoutException(
                '${protocol.name} socket stayed open after cancellation',
              ),
            ),
            isTrue,
          );
          expect(
            jsonDecode(output.current),
            {'closed': protocol.name},
            reason: 'Canceling a pending handshake must close the proxy socket',
          );
        } finally {
          cancellation.cancel();
          hanging.close(force: true);
        }
        final badCertificate = client(
          context(protocol, tls: true, remoteDns: true),
        );
        try {
          await expectLater(
            badCertificate.get<Object>('/bad-certificate'),
            throwsA(isA<DioException>()),
          );
        } finally {
          badCertificate.close(force: true);
        }
        final wrong = client(context(protocol, wrongPassword: true));
        try {
          await expectLater(
            wrong.get<Object>('/must-not-arrive'),
            throwsA(isA<DioException>()),
          );
        } finally {
          wrong.close(force: true);
        }
      }
      // Saved addresses usually omit the scheme's default port, as in
      // https://host.example. A Direct route must still open its socket there.
      // Tests cannot bind 443, so only the TCP target moves to the fixture's
      // listener; URL handling and the destination check run unchanged.
      final standardPort = BrokerRouteContext(
        profileId: 'fixture',
        incarnation: 'one',
        routeId: 'standard-port',
        routeGeneration: 1,
        networkGeneration: 1,
        origin: Uri.parse('https://127.0.0.1'),
      );
      await HttpOverrides.runWithHttpOverrides(() async {
        final socket = routeSocketAdapter(
          standardPort,
          'wss://127.0.0.1/stream',
        );
        final frames = StreamIterator(socket.messages);
        try {
          await socket.connect();
          expect(
            await frames.moveNext().timeout(const Duration(seconds: 10)),
            isTrue,
          );
          expect(frames.current, {'kind': 'ready'});
          // A live update following a large history frame must arrive after
          // its base, even though the page is decoded on another isolate.
          final history = {
            'kind': 'history',
            'messages': [
              {'type': 'model-output', 'text': 'a' * (160 * 1024)},
            ],
          };
          const live = {
            'kind': 'message',
            'message': {'type': 'model-output', 'text': 'next'},
          };
          socket
            ..sendJson(history)
            ..sendJson(live);
          for (final expected in [history, live]) {
            expect(
              await frames.moveNext().timeout(const Duration(seconds: 10)),
              isTrue,
            );
            expect(frames.current, expected);
          }
        } finally {
          await frames.cancel();
          await socket.close();
        }
      }, _StandardPortListener(config['tlsPort'] as int));
      final control = Dio();
      // A path can die without closing the socket. The regular ping, and the
      // check made when the app returns, must each end it as a loss so that its
      // session reconnects, and must leave an answering socket alone.
      final idleRoute = context(BrokerProxyProtocol.socks5);
      final idleUrl = idleRoute.origin
          .replace(scheme: 'ws', path: '/stream')
          .toString();
      final pinged = routeSocketAdapter(
        idleRoute,
        idleUrl,
        ping: const Duration(seconds: 1),
      );
      final checked = routeSocketAdapter(
        idleRoute,
        idleUrl,
        ping: const Duration(minutes: 1),
        check: const Duration(milliseconds: 500),
      );
      final returns = Timer.periodic(
        const Duration(milliseconds: 100),
        (_) => (checked as WebSocketLivenessCheck).checkAlive(),
      );
      try {
        final ends = [
          for (final socket in [pinged, checked])
            () async {
              final frames = StreamIterator(socket.messages);
              await socket.connect();
              expect(await frames.moveNext(), isTrue);
              expect(frames.current, {'kind': 'ready'});
              return frames.moveNext();
            }(),
        ];
        await expectLater(
          Future.any(ends).timeout(const Duration(seconds: 4)),
          throwsA(isA<TimeoutException>()),
          reason: 'An answering socket stays open through several checks',
        );
        await control.get<Object>(
          'http://127.0.0.1:${config['controlPort']}/silence',
        );
        expect(
          await Future.wait(ends).timeout(const Duration(seconds: 15)),
          [isFalse, isFalse],
          reason: 'A silent path ends both sockets',
        );
        for (final socket in [pinged, checked]) {
          expect((socket as WebSocketCloseDetails).closeCode, 1001);
        }
      } finally {
        returns.cancel();
        await pinged.close();
        await checked.close();
      }
      final evidence = (await control.get<Map<String, dynamic>>(
        'http://127.0.0.1:${config['controlPort']}/',
      )).data!;
      control.close(force: true);
      final requests = (evidence['requests'] as List)
          .cast<Map<String, dynamic>>();
      expect(
        requests.where((row) => row['path'] == '/must-not-arrive'),
        isEmpty,
      );
      expect(
        requests.every((row) => row['proxyAuthorization'] == false),
        isTrue,
        reason: requests.toString(),
      );
      expect(
        requests
            .where(
              (row) =>
                  row['path'] != '/stream' &&
                  !(row['path'] as String).startsWith('/api/media-previews/'),
            )
            .every((row) => row['token'] == 'broker-fixture-token'),
        isTrue,
      );
      final paths = (evidence['proxyRequests'] as List)
          .cast<Map<String, dynamic>>();
      for (final protocol in ['http', 'http-connect', 'socks5']) {
        expect(
          paths.any(
            (row) =>
                row['protocol'] == protocol &&
                ['::1', '[::1]'].contains(row['host']),
          ),
          isTrue,
          reason: '$protocol must carry the literal IPv6 destination',
        );
      }
      for (final protocol in ['http-connect', 'socks5']) {
        expect(
          paths.any(
            (row) =>
                row['protocol'] == protocol &&
                row['host'] == 'missing.proxy-only.invalid',
          ),
          isTrue,
          reason: 'Destination DNS failure must originate at the chosen proxy',
        );
      }
      expect(paths.any((row) => row['host'] == 'unapproved.invalid'), isFalse);
      expect(requests.any((row) => row['path'] == '/bad-certificate'), isFalse);
      expect(
        paths.any(
          (row) =>
              row['protocol'] == 'socks5' &&
              row['host'] == 'proxy-only.invalid',
        ),
        isTrue,
      );
      expect(
        paths.any(
          (row) =>
              row['protocol'] == 'http-connect' && row['authenticated'] == true,
        ),
        isTrue,
      );
    },
    timeout: const Timeout(Duration(seconds: 90)),
  );

  test(
    'a session socket starts on the connection its requests used, and giving '
    'up on one request leaves the others alone',
    () async {
      final server = await HttpServer.bind('127.0.0.1', 0);
      addTearDown(() => server.close(force: true));
      final seen = <({String path, int line})>[];
      final held = <HttpRequest>[];
      final arrived = StreamController<String>.broadcast();
      server.listen((request) async {
        final path = request.uri.path;
        seen.add((path: path, line: request.connectionInfo!.remotePort));
        arrived.add(path);
        if (path.endsWith('/held')) return held.add(request);
        if (path.endsWith('/stream')) {
          final socket = await WebSocketTransformer.upgrade(request);
          return socket.listen(socket.add).asFuture<void>();
        }
        request.response.headers.contentType = ContentType.json;
        request.response.write(
          jsonEncode({'ok': true, 'wsAuthTicket': 'one-use'}),
        );
        await request.response.close();
      });
      final origin = Uri.parse('http://127.0.0.1:${server.port}');
      final route = BrokerRouteTransport(
        BrokerRouteContext(
          profileId: 'fixture',
          incarnation: 'one',
          routeId: 'direct',
          routeGeneration: 1,
          networkGeneration: 1,
          origin: origin,
        ),
      );
      addTearDown(route.retire);
      final list = route.dio(shared: true);
      Future<void> get(Dio client, String path) =>
          client.getUri<Object?>(origin.replace(path: path));

      await get(list, '/api/sessions');
      final session = SessionConnection(
        resolver: EndpointResolver(baseUrl: '$origin', token: 'secret'),
        tool: 'codex',
        sessionId: 'one',
        adapterFactory: route.socket,
        dio: route.sessionClient(),
      );
      addTearDown(session.dispose);
      await session.connect();
      expect(session.state, SessionConnectionState.connected);
      expect(seen.map((row) => row.path), [
        '/api/sessions',
        '/api/ws-auth-tickets',
        '/api/sessions/codex/one/stream',
      ]);
      expect({for (final row in seen) row.line}, hasLength(1));

      // The socket took that connection with it.
      await get(list, '/api/sessions');
      expect(seen.last.line, isNot(seen.first.line));

      // A socket that is given up while the server still thinks about it, and
      // a closed client, end only their own requests.
      final waiting = expectLater(get(list, '/held'), throwsA(anything));
      final sibling = get(route.sessionClient(), '/sibling/held');
      while (held.length < 2) {
        await arrived.stream.first;
      }
      final abandoned = route.socket(
        origin.replace(scheme: 'ws', path: '/socket/held').toString(),
      );
      final givenUp = expectLater(abandoned.connect(), throwsA(anything));
      await arrived.stream.firstWhere((path) => path == '/socket/held');
      await abandoned.close();
      await givenUp;
      list.close(force: true);
      await waiting;
      held.singleWhere((r) => r.uri.path == '/sibling/held').response
        ..headers.contentType = ContentType.json
        ..write('{}');
      await held
          .singleWhere((r) => r.uri.path == '/sibling/held')
          .response
          .close();
      await sibling;
      expect(session.state, SessionConnectionState.connected);

      // New requests after a reset connect anew; the socket stays.
      final before = seen.last.line;
      route.resetConnections(sockets: false);
      await get(route.sessionClient(), '/api/sessions');
      expect(seen.last.line, isNot(before));
      expect(session.state, SessionConnectionState.connected);
      await arrived.close();
    },
  );
}

/// Stands one local TLS listener in for a host's standard HTTPS port.
final class _StandardPortListener extends HttpOverrides {
  _StandardPortListener(this.port);
  final int port;

  @override
  HttpClient createHttpClient(SecurityContext? context) =>
      super.createHttpClient(context)
        ..connectionFactory = (uri, _, _) =>
            SecureSocket.startConnect(uri.host, port);
}
