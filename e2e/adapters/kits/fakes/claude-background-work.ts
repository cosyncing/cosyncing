import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appendRows, claudeAssistantRow, claudeToolResultRow, claudeTranscriptPath, claudeUserRow } from './claude-agent.ts';

type Block = Parameters<typeof claudeAssistantRow>[3];
/**
 * A Claude session whose turn has ended while its background work has not: one agent, one command
 * and a task list still running, and one command that failed. Written as the agent's own files, so
 * the real adapter derives every activity from them.
 */
export function seedBackgroundWork(paths: { root: string }) {
  const cwd = join(paths.root, 'storefront');
  const sessionId = '7d1c2a50-1111-4222-8333-944455556666';
  const transcript = claudeTranscriptPath(join(paths.root, 'claude'), cwd, sessionId);
  // The broker reads command output only from the CLI's own scratch tree.
  const tasks = join(paths.root, 'claude-1000', 'storefront', sessionId, 'tasks');
  const agents = join(transcript.replace(/\.jsonl$/, ''), 'subagents');
  for (const dir of [cwd, tasks, agents]) mkdirSync(dir, { recursive: true });
  const context = { sessionId, cwd, entrypoint: 'cli' as const };
  const start = Date.now() - 8 * 60000;
  const rows: ReturnType<typeof claudeUserRow>[] = [];
  let step = 0;
  const parent = () => (rows.at(-1)?.uuid as string | undefined) ?? null;
  const at = () => start + step * 1000;
  const say = (block: Block) => {
    const calls = (block as { type: string }).type === 'tool_use';
    rows.push(claudeAssistantRow(context, parent(), 'msg_' + ++step, block, { at: at(), ...(calls && { stopReason: 'tool_use' }) }));
  };
  const call = (id: string, name: string, input: Record<string, unknown>, result: string, toolUseResult?: Record<string, unknown>) => {
    say({ type: 'tool_use', id, name, input } as Block);
    rows.push(claudeToolResultRow(context, parent(), id, result, { at: at() + 500, ...(toolUseResult && { toolUseResult }) }));
  };
  rows.push(claudeUserRow(context, null, 'Add CSV import to the product catalogue.', { at: at() }));
  call('todo', 'TodoWrite', { todos: [
    { content: 'Parse the sample files', status: 'completed', activeForm: 'Parsing' },
    { content: 'Build the upload screen', status: 'in_progress', activeForm: 'Building the upload screen' },
  ] }, 'Todos have been modified successfully.');
  const background = (task: string, command: string, description: string, output: string) => {
    const file = join(tasks, task + '.output');
    writeFileSync(file, output);
    call(task, 'Bash', { command, description, run_in_background: true },
      `Command running in background with ID: ${task}. Output is being written to: ${file}.`,
      { stdout: '', stderr: '', interrupted: false, backgroundTaskId: task });
    return file;
  };
  const types = background('btypes1', 'bun run typecheck', 'Type-check the workspace', 'Found 1 error.\n');
  background('be2e001', 'bun run e2e catalogue', 'Run the browser tests', 'imports a Shopify file (3.1s)\n');
  const agent = 'a1b2c3d4e5f6a7b81';
  const description = 'Review the error messages';
  call('review', 'Agent', { description, subagent_type: 'general-purpose', prompt: description, run_in_background: true },
    `Async agent launched successfully.\nagentId: ${agent} (internal ID)`);
  writeFileSync(join(agents, `agent-${agent}.meta.json`), JSON.stringify({ agentType: 'general-purpose', description, toolUseId: 'review' }));
  const side = { isSidechain: true, agentId: agent };
  const first: ReturnType<typeof claudeUserRow> = { ...claudeUserRow(context, null, description, { at: at() }), ...side };
  appendRows(join(agents, `agent-${agent}.jsonl`), [first, { ...claudeAssistantRow(context, first.uuid as string, 'msg_child',
    { type: 'tool_use', id: 'child', name: 'Bash', input: { command: 'rg -n error src' } } as Block, { at: Date.now(), stopReason: 'tool_use' }), ...side }]);
  say({ type: 'text', text: 'The checks are running.' } as Block);
  step += 60;
  rows.push(claudeUserRow(context, parent(), `<task-notification>\n<task-id>btypes1</task-id>\n<tool-use-id>btypes1</tool-use-id>
<output-file>${types}</output-file>\n<status>failed</status>\n<summary>Background command "Type-check the workspace" failed with exit code 1</summary>\n</task-notification>`,
    { at: at(), extra: { origin: { kind: 'task-notification' } } }));
  say({ type: 'text', text: 'The type check found one error.' } as Block);
  appendRows(transcript, rows);
}
