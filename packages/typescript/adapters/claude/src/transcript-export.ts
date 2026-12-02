/**
 * A Claude transcript as an export carries it: Claude's own JSONL, less what identifies the account
 * the session ran under.
 *
 * The broker redacts every export after this, but its redactor looks for credentials and home paths,
 * not for account ids or an e-mail address, and a Claude transcript carries both. From Claude Code
 * 2.1.330 a transcript holds records that exist only to name the account and organization the session
 * belongs to (`session-owner`, `hybrid-organization`, `history-suppression`), the request journals
 * (`api-request`, `api-request-blob`, `api-request-shape`, `api-request-resumed`: about two fifths of
 * the bytes, and copies of the context Claude sent, the account e-mail included), and two attachments
 * that state the e-mail address and the organization id beside the conversation (`session_context`,
 * `credential_org`). None of that is the conversation, and none of it reaches a row in the app.
 *
 * So an export keeps every other record byte for byte, in order, and:
 *  - leaves out the identity records and the request journals whole;
 *  - replaces, in what it keeps, every occurrence of an id or address those records named, wherever
 *    it appears: the attachments themselves, the reminder Claude rendered from them, and anything else
 *    that repeats one;
 *  - leaves out a line that is not a JSON object, such as the half-written last line of a session that
 *    is still running.
 *
 * The ids and addresses are collected in a first pass over the file, because a record can repeat one
 * before the record that names it, and replaced in a second. Both passes read one descriptor, up to the
 * size it had when it was opened, so a file that grows during the export cannot carry the second pass
 * past the size the first one checked.
 */
import { closeSync, constants, fstatSync, openSync, readSync, writeSync } from 'node:fs';
import { TranscriptExportTooLargeError } from '@cosyncing/adapter-api';

/** Record types an export leaves out whole: they name the account and organization, and nothing else. */
const IDENTITY_RECORD_TYPES: ReadonlySet<string> = new Set(['session-owner', 'hybrid-organization', 'history-suppression']);

/** The request journals: every type Claude Code names with this prefix. */
const REQUEST_JOURNAL_PREFIX = 'api-request';

/** The fields of an identity record that hold an account or organization id. */
const IDENTITY_ID_FIELDS = ['accountUuid', 'organizationUuid', 'vetoedAgainstAccountUuid'] as const;

/** What an account or organization id is replaced with. */
export const CLAUDE_EXPORT_ID_MARKER = '[account id removed]';
/** What the account e-mail address is replaced with. */
export const CLAUDE_EXPORT_EMAIL_MARKER = '[e-mail removed]';

/** An id worth replacing: long enough that replacing it cannot rewrite ordinary text. */
const ID_SHAPE = /^[A-Za-z0-9-]{8,128}$/;
/** An address inside the sentence Claude writes around it ("The user's email address is …"). */
const EMAIL_IN_TEXT = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;

/** How much of the file one read takes. */
const READ_CHUNK_BYTES = 1 << 20;

export interface ClaudeExportOptions {
  maxBytes: number;
  timeoutMs: number;
  /** The clock the time limit is read from. Injectable so a suite can run out of time on purpose. */
  now?: () => number;
}

/** What the export kept and left out, by count. Never the values themselves. */
export interface ClaudeExportCounts {
  kept: number;
  identityRecords: number;
  requestJournals: number;
  malformed: number;
  replacedValues: number;
}

/** Whether a record type is one an export leaves out whole. */
export function claudeExportDropsRecordType(type: unknown): boolean {
  return typeof type === 'string' && (IDENTITY_RECORD_TYPES.has(type) || type.startsWith(REQUEST_JOURNAL_PREFIX));
}

/**
 * Write the export of the transcript at `sourcePath` to `outPath`, which must not exist yet.
 *
 * `sourcePath` is the caller's: already resolved and contained to a Claude store. Throws
 * {@link TranscriptExportTooLargeError} for a source over `maxBytes`, or an export that would grow past
 * it, and a plain error for a source that is not a regular file or an export that ran out of time.
 */
export function writeClaudeTranscriptExport(sourcePath: string, outPath: string, options: ClaudeExportOptions): ClaudeExportCounts {
  const now = options.now ?? Date.now;
  const deadline = now() + Math.max(0, options.timeoutMs);
  const counts: ClaudeExportCounts = { kept: 0, identityRecords: 0, requestJournals: 0, malformed: 0, replacedValues: 0 };
  const source = openSync(sourcePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const st = fstatSync(source);
    if (!st.isFile()) throw new Error('Claude transcript path is not a regular file.');
    if (st.size > options.maxBytes) throw new TranscriptExportTooLargeError('Claude transcript exceeds the export size cap.', options.maxBytes);
    const size = st.size;

    const emails = new Set<string>();
    const ids = new Set<string>();
    for (const text of transcriptLines(source, size, deadline, now)) {
      const record = parseRecord(text);
      if (record) collectIdentity(record, ids, emails);
    }
    // Longest first, so a value that contains another is replaced whole.
    const replacements = [
      ...[...emails].map((value) => [value, CLAUDE_EXPORT_EMAIL_MARKER] as const),
      ...[...ids].map((value) => [value, CLAUDE_EXPORT_ID_MARKER] as const),
    ].sort((a, b) => b[0].length - a[0].length);

    const out = openSync(outPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      let written = 0;
      for (const text of transcriptLines(source, size, deadline, now)) {
        if (text.trim() === '') continue;
        const record = parseRecord(text);
        if (!record) {
          counts.malformed += 1;
          continue;
        }
        if (typeof record.type === 'string' && IDENTITY_RECORD_TYPES.has(record.type)) {
          counts.identityRecords += 1;
          continue;
        }
        if (claudeExportDropsRecordType(record.type)) {
          counts.requestJournals += 1;
          continue;
        }
        let line = text;
        for (const [value, marker] of replacements) {
          if (!line.includes(value)) continue;
          const parts = line.split(value);
          counts.replacedValues += parts.length - 1;
          line = parts.join(marker);
        }
        const bytes = Buffer.from(line + '\n', 'utf8');
        written += bytes.length;
        if (written > options.maxBytes) throw new TranscriptExportTooLargeError('Claude transcript export exceeds the export size cap.', options.maxBytes);
        writeSync(out, bytes);
        counts.kept += 1;
      }
    } finally {
      closeSync(out);
    }
  } finally {
    closeSync(source);
  }
  return counts;
}

/** One line of the file as text, without its newline, in order, up to `size` bytes. */
function* transcriptLines(fd: number, size: number, deadline: number, now: () => number): Generator<string> {
  const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(1, size)));
  let carry: Buffer[] = [];
  let position = 0;
  while (position < size) {
    if (now() > deadline) throw new Error('Claude transcript export ran out of time.');
    const read = readSync(fd, chunk, 0, Math.min(chunk.length, size - position), position);
    if (read <= 0) break;
    position += read;
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf(0x0a, start);
      if (newline < 0 || newline >= read) break;
      const piece = Buffer.from(chunk.subarray(start, newline));
      yield (carry.length > 0 ? Buffer.concat([...carry, piece]) : piece).toString('utf8');
      carry = [];
      start = newline + 1;
    }
    if (start < read) carry.push(Buffer.from(chunk.subarray(start, read)));
  }
  // A last line with no newline after it: a complete record, or one still being written.
  if (carry.length > 0) yield Buffer.concat(carry).toString('utf8');
}

function parseRecord(text: string): Record<string, unknown> | undefined {
  if (text.trim() === '') return undefined;
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The ids and addresses a record names, in the shapes Claude Code 2.1.330 writes them. */
function collectIdentity(record: Record<string, unknown>, ids: Set<string>, emails: Set<string>): void {
  if (typeof record.type === 'string' && IDENTITY_RECORD_TYPES.has(record.type)) {
    for (const field of IDENTITY_ID_FIELDS) addId(ids, record[field]);
    return;
  }
  const attachment = record.attachment as Record<string, unknown> | undefined;
  if (record.type !== 'attachment' || !attachment || typeof attachment !== 'object') return;
  if (attachment.type === 'credential_org') {
    addId(ids, attachment.organizationUuid);
  } else if (attachment.type === 'session_context') {
    const context = attachment.context as Record<string, unknown> | undefined;
    const text = context && typeof context === 'object' ? context.userEmail : undefined;
    if (typeof text === 'string') for (const match of text.matchAll(EMAIL_IN_TEXT)) emails.add(match[0]);
  }
}

function addId(ids: Set<string>, value: unknown): void {
  if (typeof value === 'string' && ID_SHAPE.test(value)) ids.add(value);
}
