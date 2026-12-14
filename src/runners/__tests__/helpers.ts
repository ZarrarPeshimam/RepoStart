import { EventEmitter } from 'events';
import { ChildProcess } from 'child_process';
import { ProcessManager, ProcessManagerOptions, LifecycleEvent, SpawnFn } from '../ProcessManager';

export class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = Object.assign(new EventEmitter(), { destroyed: false, write: () => true });
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed: string[] = [];
  constructor(public pid: number) { super(); }
  kill(sig: string): boolean { this.killed.push(sig); return true; }
  say(text: string, stream: 'stdout' | 'stderr' = 'stdout'): void {
    (stream === 'stdout' ? this.stdout : this.stderr).emit('data', Buffer.from(text));
  }
  finish(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code; this.signalCode = signal;
    this.emit('exit', code, signal);
    this.emit('close', code, signal);
  }
}

export interface Harness {
  manager: ProcessManager;
  children: FakeChild[];
  kills: Array<{ pid: number; signal: string }>;
  events: LifecycleEvent[];
  failNext: (err: Error) => void;
}

/** ProcessManager wired to fake children; kill requests finish the child. */
export function makeHarness(opts: ProcessManagerOptions = {}, autoExitOnKill = true): Harness {
  const children: FakeChild[] = [];
  const kills: Harness['kills'] = [];
  let nextPid = 4000;
  let pendingError: Error | undefined;

  const spawnFn: SpawnFn = () => {
    const c = new FakeChild(nextPid++);
    children.push(c);
    if (pendingError) {
      const err = pendingError; pendingError = undefined;
      c.pid = undefined as unknown as number;
      setImmediate(() => { c.emit('error', err); c.finish(null); });
    } else {
      setImmediate(() => c.emit('spawn'));
    }
    return c as unknown as ChildProcess;
  };
  const manager = new ProcessManager({
    spawnFn,
    platform: 'linux',
    readyGraceMs: 15,
    stopTimeoutMs: 60,
    killTree: (child, pid, signal) => {
      kills.push({ pid, signal });
      if (autoExitOnKill) { setImmediate(() => (child as unknown as FakeChild).finish(null, signal)); }
    },
    ...opts,
  });
  const events: LifecycleEvent[] = [];
  manager.on('lifecycle', (e: LifecycleEvent) => events.push(e));
  return { manager, children, kills, events, failNext: (e) => { pendingError = e; } };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) { throw new Error('waitFor timed out'); }
    await sleep(10);
  }
}
