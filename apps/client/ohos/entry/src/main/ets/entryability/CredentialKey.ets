import { asset } from '@kit.AssetStoreKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { util } from '@kit.ArkTS';

const alias = new util.TextEncoder().encodeInto('cosyncing.credentials.v1');

async function readKey(): Promise<Uint8Array> {
  const query: asset.AssetMap = new Map();
  query.set(asset.Tag.ALIAS, alias);
  query.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ALL);
  const records = await asset.query(query);
  if (records.length !== 1) {
    throw new Error('Invalid credential key count');
  }
  const key = records[0].get(asset.Tag.SECRET);
  if (!(key instanceof Uint8Array) || key.length !== 32) {
    throw new Error('Invalid credential key');
  }
  return key;
}

export async function credentialKey(candidate: Object | null | undefined): Promise<Uint8Array> {
  try {
    return await readKey();
  } catch (error) {
    if ((error as BusinessError).code !== 24000002) {
      throw new Error('Cannot read the credential key');
    }
  }
  // Existing vaults never supply a candidate. Losing the device key must
  // not replace it or allow a later write to destroy the encrypted file.
  if (!(candidate instanceof Uint8Array) || candidate.length !== 32) {
    throw new Error('Missing device credential key');
  }
  const attributes: asset.AssetMap = new Map();
  attributes.set(asset.Tag.ALIAS, alias);
  attributes.set(asset.Tag.SECRET, candidate);
  attributes.set(asset.Tag.ACCESSIBILITY, asset.Accessibility.DEVICE_FIRST_UNLOCKED);
  attributes.set(asset.Tag.SYNC_TYPE, asset.SyncType.NEVER);
  try {
    await asset.add(attributes);
  } catch (error) {
    if ((error as BusinessError).code !== 24000003) {
      throw new Error('Cannot store the credential key');
    }
  }
  return readKey();
}
