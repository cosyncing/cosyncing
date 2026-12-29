import { execFile } from 'node:child_process';
import { join } from 'node:path';

// Never propagate child output or command details in errors.
export function output(file: string, args: string[], env = process.env): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { env, windowsHide: true, timeout: 20000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => error ? reject(Error('Command unavailable.')) : resolve(stdout.trim()));
  });
}

export function powershell(script: string, path: string) {
  return output(join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference='Stop'; " + script],
    { ...process.env, COSY_INPUT: path });
}
