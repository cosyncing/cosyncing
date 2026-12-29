import type { BrowserFile } from '@cosyncing/broker-client';
import { errorText } from '@cosyncing/client-core';
import type { Attachment } from './panels';
import { t } from './i18n';

export type ReaderFile = BrowserFile & { size?: number; limit?: number; originalPath?: string; attachment?: Blob; downloadOnly?: boolean; summary?: string };
export type Transform = { scale: number; x: number; y: number };
export type Position = { view?: string; top?: number; left?: number; wrap?: boolean; document?: number; patch?: number; image?: Transform };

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

export function readError(e: unknown) {
  const text = errorText(e);
  return /PATH_ESCAPE|escapes workspace|outside .*workspace/i.test(text) ? t('The server blocked access outside the project folder.') :
    /PATH_SYMLINK|symbolic link/i.test(text) ? t('The server cannot open a symbolic link.') : text;
}
export function deliveredFile(file: Attachment, data: Uint8Array): ReaderFile {
  const downloadOnly = file.deliveryClass === 'export-attachment';
  const text = !downloadOnly && (/^(text\/|application\/(json|xml|javascript))/.test(file.mimeType) ||
    /\.(md|markdown|html?|patch|diff|jsonl?|ipynb|csv|tsv)$/i.test(file.name));
  const limit = 8 * 1024 * 1024;
  return { path: file.name, originalPath: file.path, size: data.length, limit, downloadOnly, summary: file.redactionSummary,
    encoding: text ? 'utf8' : 'binary', mimeType: file.mimeType, truncated: text && data.length > limit,
    data: text ? new TextDecoder().decode(data.subarray(0, limit)) : '',
    attachment: new Blob([new Uint8Array(data)], { type: file.mimeType }) };
}
export function fileBlob(file: ReaderFile) {
  const type = mediaType(file) ?? file.mimeType;
  if (file.attachment) return file.attachment.slice(0, file.attachment.size, type);
  if (file.encoding === 'utf8') return new Blob([file.data], { type });
  const raw = atob(file.data);
  const data = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) data[i] = raw.charCodeAt(i);
  return new Blob([data], { type });
}
