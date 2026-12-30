import { execFile, spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

// PowerShell 7 passes on a module path with which Windows PowerShell cannot
// load its own modules. Without one it uses its default.
if (process.platform === 'win32') delete process.env.PSModulePath;

// Never propagate child output or command details in errors.
export function output(file: string, args: string[], env = process.env): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { env, windowsHide: true, timeout: 20000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => error ? reject(Error('Command unavailable.')) : resolve(stdout.trim()));
  });
}

export const windowsShell = () => join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe');
export function powershell(script: string, path: string, signal?: AbortSignal) {
  const args = ['-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference='Stop'; " + script];
  const env = { ...process.env, COSY_INPUT: path };
  return signal ? run(windowsShell(), args, signal, { env, capture: true }) : output(windowsShell(), args, env);
}

// The bootstrapper starts other downloaders and the CLI can start Bun.
// Cancelling just the immediate child would leave them writing files.
export function run(file: string, args: string[], signal: AbortSignal, options: {
  input?: string; env?: NodeJS.ProcessEnv; line?: (text: string) => void; capture?: boolean;
} = {}): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const windows = process.platform === 'win32';
    const child = spawn(file, args, { detached: !windows, env: options.env, stdio: 'pipe' });
    let stopped = false;
    function stop() {
      if (stopped || !child.pid) return;
      stopped = true;
      if (windows) {
        const result = spawnSync(join(process.env.SystemRoot!, 'System32/taskkill.exe'),
          ['/T', '/F', '/PID', String(child.pid)], { timeout: 5000, stdio: 'ignore' });
        if (result.status !== 0) child.kill();
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already exited. */ }
      }
    }
    signal.addEventListener('abort', stop, { once: true });
    let stdout = '';
    // A downloaded program and the JSON returned by status and pair never enter the log.
    if (options.capture) child.stdout.setEncoding('utf8').on('data', data => {
      stdout += data;
      if (stdout.length > 1024 * 1024) stop();
    });
    for (const stream of options.capture ? [child.stderr] : [child.stdout, child.stderr]) {
      const lines = createInterface({ input: stream });
      lines.on('line', text => options.line?.(text));
    }
    child.stdin.on('error', () => stop());
    child.stdin.end(options.input);
    child.on('error', () => reject(Error('Command unavailable.')));
    child.on('close', code => {
      signal.removeEventListener('abort', stop);
      if (code !== 0 || stopped || signal.aborted) reject(Error('Command failed.'));
      else resolve(stdout);
    });
  });
}
