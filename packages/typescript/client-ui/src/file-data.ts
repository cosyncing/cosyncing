import type { BrowserFile, Client, Ref } from '@cosyncing/broker-client';
import { errorText } from '@cosyncing/client-core';
import type { Attachment } from './panels';
import { t, tr } from './i18n';

export type ReaderFile = BrowserFile & { size?: number; limit?: number; originalPath?: string; attachment?: Blob; whole?: Blob; downloadOnly?: boolean; summary?: string };
export type Transform = { scale: number; x: number; y: number };
export type Sort = { column: number; descending: boolean };
export type Position = {
  table?: { top: number; left: number; sort?: Sort };
  json?: { top: number; depth: number; toggled: Set<number> }; notebook?: number; page?: number; pageOffset?: number; zoom?: number;
  view?: string; top?: number; left?: number; wrap?: boolean; document?: number; patch?: number; image?: Transform;
};

// The server returns a generic MIME type for some media extensions.
const media: Record<string, string> = {
  svg: 'image/svg+xml', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon',
  webp: 'image/webp', png: 'image/png', jpeg: 'image/jpeg', jpg: 'image/jpeg', gif: 'image/gif',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', ogv: 'video/ogg',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg',
};
export function mediaType(file: ReaderFile) {
  const ext = file.path.split('.').at(-1)!.toLowerCase();
  if (Object.hasOwn(media, ext)) return media[ext];
  if (/^(image|video|audio)\//i.test(file.mimeType)) return file.mimeType;
}

// The path exists or not: the server does not say, as it does not open it.
export const refused = (e: unknown) => /PATH_ESCAPE|escapes workspace|outside .*workspace/i.test(errorText(e));
export function readError(e: unknown) {
  const text = errorText(e);
  return refused(e) ? tr('sessionFilesPathOutsideWorkspace') :
    /PATH_SYMLINK|symbolic link/i.test(text) ? t('The server cannot open a symbolic link.') : text;
}
const textLimit = 8 * 1024 * 1024, mediaLimit = 64 * 1024 * 1024;
export async function readFile(client: Client, target: Ref, path: string): Promise<ReaderFile> {
  const file: ReaderFile = await client.request('read', { ...target, path });
  const text = file.encoding === 'utf8';
  const media = mediaType(file);
  // A read returns the start of a long file. Fetch the rest if it can be shown.
  if (file.truncated && file.size && (text ? file.size <= textLimit : (media || /\.pdf$/i.test(path)) && file.size <= mediaLimit)) {
    const data = await client.request('readWhole', { ...target, path });
    return { ...file, truncated: false, ...(text ? { data: new TextDecoder().decode(data) } :
      { data: '', whole: new Blob([new Uint8Array(data)]) }) };
  }
  // The server only recognises UTF-8 as text, and an empty file as neither.
  if (!text && !media && (!file.size || /^text\//.test(file.mimeType))) {
    const data = Uint8Array.from(atob(file.data), c => c.charCodeAt(0));
    const wide = data[0] === 0xff && data[1] === 0xfe ? 'utf-16le' : data[0] === 0xfe && data[1] === 0xff ? 'utf-16be' : undefined;
    return { ...file, encoding: 'utf8', data: new TextDecoder(wide ?? 'windows-1252').decode(data) };
  }
  return file;
}
export function deliveredFile(file: Attachment, data: Uint8Array): ReaderFile {
  const downloadOnly = file.deliveryClass === 'export-attachment';
  const text = !downloadOnly && (/^(text\/|application\/(json|xml|javascript))/.test(file.mimeType) ||
    /\.(md|markdown|html?|patch|diff|jsonl?|ipynb|csv|tsv)$/i.test(file.name));
  return { path: file.name, originalPath: file.path, size: data.length, limit: textLimit, downloadOnly, summary: file.redactionSummary,
    encoding: text ? 'utf8' : 'binary', mimeType: file.mimeType, truncated: text && data.length > textLimit,
    data: text ? new TextDecoder().decode(data.subarray(0, textLimit)) : '',
    attachment: new Blob([new Uint8Array(data)], { type: file.mimeType }) };
}
export function fileBlob(file: ReaderFile) {
  const type = mediaType(file) ?? file.mimeType;
  const data = file.attachment ?? file.whole;
  if (data) return data.slice(0, data.size, type);
  if (file.encoding === 'utf8') return new Blob([file.data], { type });
  const raw = atob(file.data);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return new Blob([bytes], { type });
}
