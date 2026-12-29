import { randomBytes, randomUUID } from 'node:crypto';
import { generateIdentityKeyPair, generateX25519KeyPair, pairingAcceptanceProofBytes, parseQrPairingPayload,
  unwrapDataKey, verifySignature, type QrPairingPayloadV3 } from '@cosyncing/crypto';
import { originOf, type Endpoint } from '@cosyncing/broker-client';

// The person pairing confirms the address independently of the QR. Never
// redirect an acceptance request, forward the offer, or persist the link.
export async function redeem(origin: string, link: string, endpoint?: Endpoint, signal?: AbortSignal) {
  let offer;
  try { offer = parseQrPairingPayload(link); } catch { throw Error('Invalid pairing link.'); }
  if (offer.version !== 3 || offer.transport.kind !== 'broker-url') throw Error('Request a new direct pairing link.');
  const { pairingId, brokerId, publicKey } = offer as QrPairingPayloadV3;
  if (offer.transport.url && originOf(offer.transport.url) !== origin) throw Error('Use the server address shown when pairing.');
  const identity = generateIdentityKeyPair();
  const exchange = generateX25519KeyPair();
  const client = { peerId: 'desktop-' + randomUUID(), identityPublicKey: identity.publicKey, exchangePublicKey: exchange.publicKey };
  const path = '/api/transport/pairings/' + encodeURIComponent(pairingId) + '/accept';
  const options: RequestInit = {
    method: 'POST', credentials: 'omit', redirect: 'error', signal: signal ?? AbortSignal.timeout(20000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...client, peerToken: randomBytes(32).toString('base64url') }),
  };
  const response = await (endpoint ? endpoint.fetch(path, options) : fetch(origin + path, options));
  if (!response.ok) throw Error('Pairing declined. Check the address and request a fresh link.');
  try {
    const { broker, brokerProof, wrappedDataKey } = await response.json() as {
      broker: { peerId: string; peerToken: string; identityPublicKey: string };
      brokerProof: { version: number; algorithm: string; signature: string };
      wrappedDataKey: Parameters<typeof unwrapDataKey>[0];
    };
    if (broker.peerId !== brokerId || broker.identityPublicKey !== publicKey ||
        typeof broker.peerToken !== 'string' || !broker.peerToken || brokerProof.version !== 1 ||
        brokerProof.algorithm !== 'Ed25519' || !verifySignature(publicKey,
          pairingAcceptanceProofBytes({ pairingId, client, broker, wrappedDataKey }), brokerProof.signature)) throw Error();
    // Direct HTTP and WebSocket access only requires the issued peer credential.
    const key = unwrapDataKey(wrappedDataKey, exchange.privateKey);
    const valid = key.length === 32;
    key.fill(0);
    if (!valid) throw Error();
    return { origin, peer: true, token: broker.peerToken, boundKey: publicKey };
  } catch { throw Error('Could not verify the pairing response.'); }
}
