// Runs the speech helper (native/serra-voice) and speaks its JSON-lines protocol. The helper holds the microphone and
// the system voice; this process never touches audio. A helper that dies is started again, at most three times in five
// minutes; after that the bubble takes text only.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';

export type HelperEvent =
  | { type: 'ready'; voice: string; quality: 'premium' | 'enhanced' | 'compact'; microphone: 'granted' | 'ask' | 'denied' }
  | { type: 'permission'; microphone: 'granted' | 'denied' }
  | { type: 'listening'; session: string }
  | { type: 'level'; session: string; level: number }
  | { type: 'partial'; session: string; text: string }
  | { type: 'final'; session: string; text: string; reason: string; finalizeMs: number }
  | { type: 'cancelled'; session: string }
  | { type: 'speaking'; id: string }
  | { type: 'word'; id: string; start: number; length: number }
  | { type: 'spoken'; id: string; how: 'done' | 'stopped' }
  | { type: 'voices'; voices: { id: string; name: string; language: string; quality: 'premium' | 'enhanced' | 'compact' }[] }
  | { type: 'voice'; voice: string; id: string; quality: 'premium' | 'enhanced' | 'compact' }
  /** macOS added or removed a voice (a download in System Settings finished, say). */
  | { type: 'voicesChanged' }
  | { type: 'error'; session?: string; code: string; message: string }
  | { type: 'gone' };

export type HelperCommand =
  | { cmd: 'listen'; session: string; file?: string }
  | { cmd: 'stop' }
  | { cmd: 'cancel' }
  | { cmd: 'speak'; id: string; text: string; voice?: string }
  | { cmd: 'hush' }
  | { cmd: 'voices' }
  | { cmd: 'voice'; id: string | null };

export interface SpeechHelper {
  send(command: HelperCommand): void;
  close(): void;
}

const isEvent = (value: unknown): value is HelperEvent =>
  typeof value === 'object' && value !== null && typeof Reflect.get(value, 'type') === 'string';

export const startHelper = (bin: string, onEvent: (event: HelperEvent) => void, log: (line: string) => void = console.error): SpeechHelper | null => {
  if (process.platform !== 'darwin' || !existsSync(bin)) return null;
  let child: ChildProcessWithoutNullStreams | null = null;
  let closing = false;
  const restarts: number[] = [];

  const launch = (): void => {
    const started = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    child = started;
    createInterface({ input: started.stdout }).on('line', (line) => {
      try {
        const parsed: unknown = JSON.parse(line);
        if (isEvent(parsed)) onEvent(parsed);
      } catch { log(`[serra] voice helper said: ${line.slice(0, 200)}`); }
    });
    createInterface({ input: started.stderr }).on('line', (line) => log(`[serra] voice helper: ${line.slice(0, 300)}`));
    started.on('error', (error) => log(`[serra] voice helper failed: ${error.message}`));
    started.on('exit', (code, signal) => {
      if (child === started) child = null;
      if (closing) return;
      log(`[serra] voice helper exited (${signal ?? code})`);
      const now = Date.now();
      while (restarts.length && now - (restarts[0] ?? now) > 5 * 60_000) restarts.shift();
      if (restarts.length >= 3) { onEvent({ type: 'gone' }); return; }
      restarts.push(now);
      onEvent({ type: 'error', code: 'restart', message: 'The voice helper restarted.' });
      launch();
    });
  };
  launch();

  return {
    send: (command) => {
      if (!child || child.stdin.destroyed) return;
      child.stdin.write(`${JSON.stringify(command)}\n`);
    },
    close: () => {
      closing = true;
      if (child && !child.stdin.destroyed) child.stdin.end();
      child?.kill();
      child = null;
    },
  };
};
