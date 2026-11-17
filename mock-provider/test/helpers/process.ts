import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export interface Running {
  child: ChildProcess;
  /** Every line the process wrote to stdout, parsed. A line that isn't JSON fails the test. */
  lines: Record<string, unknown>[];
  /** Lines that were not JSON. Must stay empty. */
  notJson: string[];
  stderr: string[];
  /** Resolves with the exit code (or the signal name) when the process ends. */
  exited: Promise<number | string>;
  line(msg: string): Record<string, unknown> | undefined;
}

/** Starts the compiled service as its own process, the way `npm start` does. */
export function run(entry: string, env: Record<string, string>): Running {
  const script = fileURLToPath(new URL(`../../src/${entry}`, import.meta.url));
  const child = spawn(process.execPath, [script], {
    env: { PATH: process.env.PATH ?? '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines: Record<string, unknown>[] = [];
  const notJson: string[] = [];
  const stderr: string[] = [];
  let partial = '';
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    partial += chunk;
    const parts = partial.split('\n');
    partial = parts.pop() ?? '';
    for (const part of parts) {
      try {
        lines.push(JSON.parse(part) as Record<string, unknown>);
      } catch {
        notJson.push(part);
      }
    }
  });
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => stderr.push(chunk));
  const exited = new Promise<number | string>((resolve) => {
    child.on('exit', (code, signal) => resolve(code ?? signal ?? 'unknown'));
  });
  return { child, lines, notJson, stderr, exited, line: (msg) => lines.find((l) => l.msg === msg) };
}
