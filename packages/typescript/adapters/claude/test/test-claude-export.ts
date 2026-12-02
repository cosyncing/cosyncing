/**
 * Zero-cost L0/L1 test for Claude `exportTranscript` (gated R2 transcriptExport) — closed the discovered
 * Claude export gap 2026-07-08. Claude has no native export; its session JSONL is the transcript, so the
 * adapter copies it into the broker temp dir (the broker then redacts + delivers via the generic R2
 * pipeline). Verifies: happy-path copy + format; the attach-style path-containment guard refuses an id
 * resolving outside the known store roots (incl. a planted symlink); the size cap is enforced before the
 * copy; the broker hook-endpoint guard (`isClaudeTranscriptPathAllowed`) shares the same realpath
 * containment; and, on a captured Claude Code 2.1.330 transcript, the export leaves out the records that
 * identify the account and the request journals, replaces the account e-mail and organization id where
 * other records repeat them, drops a half-written last line, and keeps everything else byte for byte.
 * No model, no cost.
 *
 *   bun run packages/typescript/adapters/claude/test/test-claude-export.ts
 */
export {};
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const results: { name: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const enc = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

// Point the Claude default store at a temp config dir BEFORE importing the adapter (DEFAULT_CONFIG_DIR is
// frozen at module load from CLAUDE_CONFIG_DIR), then dynamic-import so the store roots see our temp tree.
const configDir = mkdtempSync(join(tmpdir(), 'cosyncing-claude-export-'));
process.env.CLAUDE_CONFIG_DIR = configDir;
process.env.COSYNCING_CLAUDE_WRAPPER_DIR = join(configDir, 'no-bin'); // isolate: no wrappers

const projectsRoot = join(configDir, 'projects', 'proj-a');
mkdirSync(projectsRoot, { recursive: true });
const jsonlPath = join(projectsRoot, '11111111-1111-4111-8111-111111111111.jsonl');
const transcriptBody =
  JSON.stringify({ type: 'session_meta', cwd: projectsRoot }) + '\n' +
  JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello export' } }) + '\n' +
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'hi' } }) + '\n';
writeFileSync(jsonlPath, transcriptBody);

const { ClaudeAdapter, isClaudeTranscriptPathAllowed } = await import('../src/index.ts');
const { isTranscriptExportTooLargeError } = await import('@cosyncing/adapter-api');
const adapter = new ClaudeAdapter();
const tempDir = mkdtempSync(join(tmpdir(), 'cosyncing-claude-export-out-'));

try {
  check('transcriptExportFormat is json', adapter.transcriptExportFormat === 'json');

  // Happy path: copies the JSONL into the broker temp dir, returns { path, format }.
  const out = await adapter.exportTranscript(enc(jsonlPath), { tempDir, maxBytes: 25 * 1024 * 1024, timeoutMs: 10_000 });
  const copied = out.path.startsWith(tempDir) && existsSync(out.path) && readFileSync(out.path, 'utf8') === transcriptBody;
  check('export copies the session JSONL into the broker tempDir with format json', out.format === 'json' && copied, `path=${out.path}`);

  // Path containment: an id resolving OUTSIDE the known store roots is refused (crafted-id exfiltration).
  let escaped = false;
  try {
    await adapter.exportTranscript(enc('/etc/passwd'), { tempDir, maxBytes: 25 * 1024 * 1024, timeoutMs: 10_000 });
  } catch {
    escaped = true;
  }
  check('export REFUSES an id outside the known projects roots', escaped);

  // A .jsonl path inside the root but non-existent is refused (not-found), not a silent empty export.
  let missing = false;
  try {
    await adapter.exportTranscript(enc(join(projectsRoot, 'does-not-exist.jsonl')), { tempDir, maxBytes: 25 * 1024 * 1024, timeoutMs: 10_000 });
  } catch {
    missing = true;
  }
  check('export refuses a missing transcript file', missing);

  // Finding #1 (Fable review 2026-07-08): a symlink INSIDE the projects root pointing OUTSIDE it must be
  // refused. The target is itself a small regular `.jsonl`, so it passes every OTHER check (extension,
  // exists, isFile, size) — only the realpath containment can reject it. Pre-fix (resolve()+statSync) it
  // would have exported the out-of-root file.
  const outsideSecret = join(configDir, 'outside-secret.jsonl');
  writeFileSync(outsideSecret, JSON.stringify({ type: 'secret', value: 'id_rsa contents' }) + '\n');
  const planted = join(projectsRoot, 'evil.jsonl');
  let symlinkRefused = false;
  try {
    symlinkSync(outsideSecret, planted);
    await adapter.exportTranscript(enc(planted), { tempDir, maxBytes: 25 * 1024 * 1024, timeoutMs: 10_000 });
  } catch {
    symlinkRefused = true;
  }
  check('export REFUSES a symlink escaping the projects root (realpath containment, finding #1)', symlinkRefused);

  // Fable re-review 2026-07-09: the broker hook-endpoint guard shares the SAME realpath containment
  // (it feeds ClaudeObserveConnection, which tails and broadcasts the file UNREDACTED — a resolve()-only
  // check would accept the planted symlink above). Missing files stay allowed: SessionStart can fire
  // before the JSONL exists, and a nonexistent path cannot exfiltrate anything.
  check('hook guard allows a real transcript inside the projects root', isClaudeTranscriptPathAllowed(jsonlPath));
  check('hook guard allows a not-yet-written transcript inside the root', isClaudeTranscriptPathAllowed(join(projectsRoot, 'not-yet-written.jsonl')));
  check('hook guard REFUSES a path outside the projects roots', !isClaudeTranscriptPathAllowed('/etc/passwd.jsonl'));
  check('hook guard REFUSES a symlink escaping the projects root (realpath containment)', !isClaudeTranscriptPathAllowed(planted));

  // Size cap enforced BEFORE the copy, as the typed refusal the broker answers 413 for.
  let tooLarge = false;
  try {
    await adapter.exportTranscript(enc(jsonlPath), { tempDir, maxBytes: 8, timeoutMs: 10_000 });
  } catch (error) {
    tooLarge = isTranscriptExportTooLargeError(error);
  }
  check('export enforces the size cap before copying, as a typed too-large refusal', tooLarge);

  // A real Claude Code 2.1.330 transcript (the mapping corpus case, whose account e-mail and ids were
  // replaced by placeholders when it was captured): `session-owner` records, the `api-request*`
  // journals, and the `session_context` / `credential_org` attachments that state the account e-mail
  // and the organization id. The session is still running, so its last line is half written.
  const corpus = new URL('../../../../../e2e/adapters/mapping/corpus/claude/captured-2.1.330/', import.meta.url);
  const capturedLines = ['history.jsonl', 'tail.jsonl']
    .flatMap((name) => readFileSync(new URL(name, corpus), 'utf8').split('\n'))
    .filter((line) => line.length > 0);
  const lastAssistant = [...capturedLines].reverse().find((line) => JSON.parse(line).type === 'assistant')!;
  const halfWritten = lastAssistant.slice(0, Math.floor(lastAssistant.length / 2));
  const capturedPath = join(projectsRoot, '54ac4a6e-ce4b-4285-a9f7-7e5d4bac8dba.jsonl');
  writeFileSync(capturedPath, capturedLines.join('\n') + '\n' + halfWritten);
  const exportDir = mkdtempSync(join(tmpdir(), 'cosyncing-claude-export-captured-'));
  try {
    const captured = await adapter.exportTranscript(enc(capturedPath), { tempDir: exportDir, maxBytes: 25 * 1024 * 1024, timeoutMs: 10_000 });
    const exported = readFileSync(captured.path, 'utf8');
    const exportedLines = exported.split('\n').filter((line) => line.length > 0);
    const parsed = exportedLines.map((line) => {
      try {
        return JSON.parse(line) as { type?: string; uuid?: string; attachment?: { type?: string } };
      } catch {
        return undefined;
      }
    });
    const typeOf = (line: string) => (JSON.parse(line) as { type?: string }).type ?? '';
    const accountTypes = new Set(['session-owner', 'hybrid-organization', 'history-suppression']);
    const leftOut = (line: string) => accountTypes.has(typeOf(line)) || typeOf(line).startsWith('api-request');
    const expectedKept = capturedLines.filter((line) => !leftOut(line));
    check('export of a captured transcript: every line it keeps is a JSON record, and the half-written last line is left out',
      parsed.every((record) => record !== undefined && typeof record === 'object') && !exported.includes(halfWritten + '\n')
        && exportedLines.length === expectedKept.length,
      `kept ${exportedLines.length} of ${capturedLines.length} + 1 half-written; expected ${expectedKept.length}`);
    check('export of a captured transcript: no session-owner record and no api-request journal leaves',
      capturedLines.some((line) => typeOf(line) === 'session-owner') && capturedLines.some((line) => typeOf(line).startsWith('api-request'))
        && !parsed.some((record) => record?.type && (accountTypes.has(record.type) || record.type.startsWith('api-request'))),
      JSON.stringify([...new Set(parsed.map((record) => record?.type))]));
    check('export of a captured transcript: the account e-mail and the organization id appear nowhere in it',
      capturedLines.join('\n').includes('user@example.com') && capturedLines.join('\n').includes('00000000-0000-0000-0000-000000000000')
        && !exported.includes('user@example.com') && !exported.includes('00000000-0000-0000-0000-000000000000'));
    const attachmentTypes = parsed.map((record) => record?.attachment?.type);
    const sessionContext = exportedLines.find((line) => line.includes('"type":"session_context"')) ?? '';
    check('export of a captured transcript: the session_context and credential_org attachments stay, with the address and id replaced',
      attachmentTypes.includes('session_context') && attachmentTypes.includes('credential_org')
        && sessionContext.includes("The user's email address is [e-mail removed].")
        && exportedLines.some((line) => line.includes('"organizationUuid":"[account id removed]"')));
    // Everything else is the conversation as Claude wrote it: the same lines, byte for byte, in order.
    const untouched = expectedKept.filter((line) => !line.includes('user@example.com') && !line.includes('00000000-0000-0000-0000-000000000000'));
    check('export of a captured transcript: every other record is kept byte for byte, in order',
      untouched.length === expectedKept.length - 2
        && JSON.stringify(exportedLines.filter((line) => untouched.includes(line))) === JSON.stringify(untouched),
      `${untouched.length} untouched lines`);
    const conversation = (lines: string[]) => lines.map((line) => JSON.parse(line) as { type?: string; uuid?: string })
      .filter((record) => record.type === 'user' || record.type === 'assistant').map((record) => record.uuid);
    check('export of a captured transcript: every user and assistant record is there',
      JSON.stringify(conversation(exportedLines)) === JSON.stringify(conversation(capturedLines)) && conversation(capturedLines).length === 6,
      `${conversation(exportedLines).length} conversation records`);

    // The time limit, on a clock that has already passed it by the first read.
    let ranOut = false;
    try {
      const { writeClaudeTranscriptExport } = await import('../src/transcript-export.ts');
      let clock = 0;
      writeClaudeTranscriptExport(capturedPath, join(exportDir, 'late.json'), { maxBytes: 25 * 1024 * 1024, timeoutMs: 5, now: () => (clock += 10) });
    } catch (error) {
      ranOut = /ran out of time/.test(String((error as Error)?.message));
    }
    check('export stops at its time limit, read on the clock it is given', ranOut);
  } finally {
    rmSync(exportDir, { recursive: true, force: true });
  }
} finally {
  rmSync(configDir, { recursive: true, force: true });
  rmSync(tempDir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
if (failed.length) {
  console.error(`\nFAIL: ${failed.length}/${results.length} claude export check(s) failed.`);
  process.exit(1);
}
console.log(`\nPASS ${results.length}/${results.length} claude export checks`);
