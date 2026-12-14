import { ChildProcess, spawn, SpawnOptions } from 'child_process';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import { LogCategory, ServiceState } from '../types';
import { prepareSpawnCommand, UNSUPPORTED_SHELL_PATTERNS } from '../services/LogStreamer';
import { now } from '../utils/fs';

/**
 * ProcessManager owns every long-running service RepoStart launches.
 *
 * Design rules:
 *  - Only processes spawned by this class (and tracked in `records`) are ever
 *    signalled. No API accepts an arbitrary PID.
 *  - Nothing is run through a shell: commands are an executable + args array.
 *  - The module has no `vscode` import so it can be unit-tested in plain Node.
 */

export type ManagedProcessState = ServiceState;

export interface LaunchSpec {
  /** Stable identifier (RepoStart uses the app's relative path). */
  id: string;
  /** Short human label, e.g. "Frontend". */
  label: string;
  /** Executable, e.g. "npm" or "node". Never a shell string. */
  executable: string;
  args: string[];
  cwd: string;
  category?: LogCategory;
  /** Human-readable command used for logs only. */
  displayCommand?: string;
}

export type LifecycleEventType =
  | 'starting'
  | 'running'
  | 'stop-requested'
  | 'stopped'
  | 'exited'
  | 'failed'
  | 'restarting'
  | 'duplicate-blocked'
  | 'port-in-use'
  | 'force-killed';

export interface LifecycleEvent {
  serviceId: string;
  label: string;
  type: LifecycleEventType;
  detail: string;
  at: string;
}

export interface ProcessSnapshot {
  serviceId: string;
  label: string;
  command: string;
  cwd: string;
  category?: LogCategory;
  state: ManagedProcessState;
  pid?: number;
  startedAt?: string;
  endedAt?: string;
  exitCode?: number | null;
  signal?: string | null;
  error?: string;
  lastOutput: string[];
  restartCount: number;
  /** Port parsed from an "address in use" message, if any. */
  conflictPort?: number;
}

export interface StartResult {
  ok: boolean;
  reason?: 'already-running' | 'invalid-spec' | 'spawn-failed' | 'disposed';
  snapshot?: ProcessSnapshot;
  message?: string;
}

export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;
export type KillTreeFn = (child: ChildProcess, pid: number, signal: 'SIGTERM' | 'SIGKILL') => void;

export interface ProcessManagerOptions {
  spawnFn?: SpawnFn;
  killTree?: KillTreeFn;
  platform?: NodeJS.Platform;
  /** Time a live process must survive before "starting" becomes "running". */
  readyGraceMs?: number;
  /** Time to wait after SIGTERM before escalating to SIGKILL. */
  stopTimeoutMs?: number;
  /** If set, every spec.cwd must resolve inside this directory (may be a getter). */
  allowedRoot?: string | (() => string | undefined);
  /** Env passed to children (defaults to process.env). */
  env?: NodeJS.ProcessEnv;
}

const READY_PATTERNS: RegExp[] = [
  /\blocalhost:\d+/i,
  /127\.0\.0\.1:\d+/,
  /0\.0\.0\.0:\d+/,
  /\blistening\b/i,
  /\bready (in|on|-)/i,
  /\bcompiled successfully\b/i,
  /\bserver (is )?(running|started)\b/i,
];

const PORT_IN_USE = /EADDRINUSE|address already in use|port\s+\d+\s+is\s+(already\s+)?in use/i;
const PORT_FALLBACK = /trying another|using .* instead|next available|retrying/i;
const PORT_NUMBER = /(?::|port\s+)(\d{2,5})\b/i;
const SECRET_KEY = /(SECRET|TOKEN|PASSWORD|PASSWD|PASS|API_?KEY|PRIVATE|CREDENTIAL|AUTH|KEY)/i;
const SAFE_SCRIPT_NAME = /^[A-Za-z0-9:_\-./@]+$/;
const OUTPUT_TAIL_LINES = 20;
const ACTIVE: ReadonlySet<ManagedProcessState> = new Set(['starting', 'running', 'stopping']);

/** Replace values of secret-looking env vars so they never reach logs. */
export function redactSecrets(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = text;
  for (const [key, value] of Object.entries(env)) {
    if (!value || value.length < 6 || !SECRET_KEY.test(key)) { continue; }
    if (out.includes(value)) { out = out.split(value).join('***'); }
  }
  return out;
}

/** Parse a plain "bin arg arg" string; returns null if it needs a shell. */
export function parseSimpleCommand(command: string): { executable: string; args: string[] } | null {
  const trimmed = command.trim();
  if (!trimmed || UNSUPPORTED_SHELL_PATTERNS.some((p) => p.test(trimmed))) { return null; }
  const [executable, ...args] = trimmed.split(/\s+/);
  return { executable, args };
}

export function isValidScriptName(script: string): boolean {
  return SAFE_SCRIPT_NAME.test(script) && !script.startsWith('-');
}

/**
 * Default tree-kill. POSIX: children are spawned `detached` so they lead their
 * own process group and we signal that group only. Windows: `taskkill /T /F`
 * on the PID we spawned.
 */
export const defaultKillTree: KillTreeFn = (child, pid, signal) => {
  if (!Number.isInteger(pid) || pid <= 1) { return; }
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { shell: false, stdio: 'ignore', windowsHide: true });
      killer.on('error', () => { try { child.kill(signal); } catch { /* gone */ } });
    } catch {
      try { child.kill(signal); } catch { /* gone */ }
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* already gone */ }
  }
};

interface Record {
  spec: LaunchSpec;
  snap: ProcessSnapshot;
  child?: ChildProcess;
  readyTimer?: NodeJS.Timeout;
  killTimer?: NodeJS.Timeout;
  stopRequested: boolean;
  stopReason?: string;
  exited: Promise<void>;
  resolveExited: () => void;
  stdoutRemainder: string;
  stderrRemainder: string;
}

export class ProcessManager extends EventEmitter {
  private records = new Map<string, Record>();
  private locks = new Map<string, Promise<unknown>>();
  private disposed = false;

  private readonly spawnFn: SpawnFn;
  private readonly killTree: KillTreeFn;
  private readonly platform: NodeJS.Platform;
  private readonly readyGraceMs: number;
  private readonly stopTimeoutMs: number;
  private readonly allowedRoot?: string | (() => string | undefined);
  private readonly env: NodeJS.ProcessEnv;

  constructor(opts: ProcessManagerOptions = {}) {
    super();
    this.spawnFn = opts.spawnFn ?? ((c, a, o) => spawn(c, a, o));
    this.killTree = opts.killTree ?? defaultKillTree;
    this.platform = opts.platform ?? process.platform;
    this.readyGraceMs = opts.readyGraceMs ?? 2000;
    this.stopTimeoutMs = opts.stopTimeoutMs ?? 5000;
    this.allowedRoot = opts.allowedRoot;
    this.env = opts.env ?? process.env;
  }

  // ── Queries ────────────────────────────────────────────────────────────────

  get(serviceId: string): ProcessSnapshot | undefined {
    const r = this.records.get(serviceId);
    return r ? this.copy(r.snap) : undefined;
  }

  list(): ProcessSnapshot[] {
    return [...this.records.values()].map((r) => this.copy(r.snap));
  }

  isActive(serviceId: string): boolean {
    const r = this.records.get(serviceId);
    return !!r && ACTIVE.has(r.snap.state);
  }

  activeCount(): number {
    return [...this.records.values()].filter((r) => ACTIVE.has(r.snap.state)).length;
  }

  // ── Start ──────────────────────────────────────────────────────────────────

  /** Start a service. Refuses to launch a second copy of one that is still alive. */
  start(spec: LaunchSpec): Promise<StartResult> {
    return this.withLock(spec.id, () => this.startInternal(spec));
  }

  private async startInternal(spec: LaunchSpec, restartCount?: number): Promise<StartResult> {
    if (this.disposed) { return { ok: false, reason: 'disposed', message: 'RepoStart is shutting down.' }; }

    const existing = this.records.get(spec.id);
    if (existing && ACTIVE.has(existing.snap.state)) {
      const detail = `${spec.label} is already ${existing.snap.state}` +
        (existing.snap.pid ? ` (pid ${existing.snap.pid})` : '') + ' — not launching a duplicate.';
      this.lifecycle(existing, 'duplicate-blocked', detail);
      return { ok: false, reason: 'already-running', snapshot: this.copy(existing.snap), message: detail };
    }

    const display = spec.displayCommand ?? [spec.executable, ...spec.args].join(' ');
    const rec = this.newRecord(spec, display, restartCount ?? existing?.snap.restartCount ?? 0);
    this.records.set(spec.id, rec);

    const invalid = this.validate(spec);
    if (invalid) {
      rec.snap.state = 'failed';
      rec.snap.error = invalid;
      rec.snap.endedAt = now();
      rec.resolveExited();
      this.lifecycle(rec, 'failed', invalid);
      this.pushStatus(rec);
      return { ok: false, reason: 'invalid-spec', snapshot: this.copy(rec.snap), message: invalid };
    }

    rec.snap.state = 'starting';
    this.lifecycle(rec, 'starting', `Launching: ${display}`);
    this.pushStatus(rec);

    const prepared = prepareSpawnCommand(spec.executable, spec.args, this.platform);
    let child: ChildProcess;
    try {
      child = this.spawnFn(prepared.executable, prepared.args, {
        cwd: spec.cwd,
        shell: false,
        env: { ...this.env },
        detached: this.platform !== 'win32',
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      return this.failLaunch(rec, (err as Error).message);
    }
    rec.child = child;

    return new Promise<StartResult>((resolve) => {
      let settled = false;
      const settle = (r: StartResult) => { if (!settled) { settled = true; resolve(r); } };

      child.once('spawn', () => {
        rec.snap.pid = child.pid;
        this.pushStatus(rec);
        rec.readyTimer = setTimeout(() => this.markRunning(rec, 'process stayed alive'), this.readyGraceMs);
        rec.readyTimer.unref?.();
        settle({ ok: true, snapshot: this.copy(rec.snap) });
      });

      child.stdout?.on('data', (c: Buffer) => this.onData(rec, 'stdout', c));
      child.stderr?.on('data', (c: Buffer) => this.onData(rec, 'stderr', c));
      // Writing to a closed stdin must never crash the extension host.
      child.stdin?.on('error', () => undefined);

      child.on('error', (err: Error) => {
        // 'error' before 'spawn' = launch failure (ENOENT, EACCES, bad cwd…).
        if (rec.snap.pid === undefined) {
          settle(this.failLaunchSync(rec, err.message));
        } else {
          this.lifecycle(rec, 'failed', `Process error: ${redactSecrets(err.message, this.env)}`);
        }
      });

      // 'close' fires after stdio drains (so trailing error output is captured),
      // but a grandchild holding the pipes can delay it — 'exit' is the fallback.
      child.once('exit', (code, signal) => {
        const t = setTimeout(() => this.onExit(rec, code, signal), 500);
        t.unref?.();
      });
      child.once('close', (code, signal) => {
        this.onExit(rec, code, signal);
        settle({ ok: false, reason: 'spawn-failed', snapshot: this.copy(rec.snap), message: rec.snap.error });
      });
    });
  }

  // ── Stop / restart ─────────────────────────────────────────────────────────

  /** Stop one service this manager owns. Resolves once the process has exited. */
  stop(serviceId: string, reason = 'Stopped by user'): Promise<ProcessSnapshot | undefined> {
    return this.withLock(serviceId, () => this.stopInternal(serviceId, reason));
  }

  private async stopInternal(serviceId: string, reason: string): Promise<ProcessSnapshot | undefined> {
    const rec = this.records.get(serviceId);
    if (!rec) { return undefined; }
    if (!ACTIVE.has(rec.snap.state)) { return this.copy(rec.snap); }

    if (rec.snap.state !== 'stopping') {
      rec.stopRequested = true;
      rec.stopReason = reason;
      rec.snap.state = 'stopping';
      this.lifecycle(rec, 'stop-requested', `${reason} — sending SIGTERM${this.platform === 'win32' ? ' (taskkill /T)' : ' to process group'}`);
      this.pushStatus(rec);
      this.signal(rec, 'SIGTERM');

      rec.killTimer = setTimeout(() => {
        if (ACTIVE.has(rec.snap.state)) {
          this.lifecycle(rec, 'force-killed', `${rec.snap.label} did not exit within ${this.stopTimeoutMs}ms — sending SIGKILL`);
          this.signal(rec, 'SIGKILL');
        }
      }, this.stopTimeoutMs);
      rec.killTimer.unref?.();
    }
    await rec.exited;
    return this.copy(rec.snap);
  }

  /** Stop (if needed) then start again with the same spec. Starts it if not running. */
  restart(serviceId: string): Promise<StartResult> {
    return this.withLock(serviceId, async () => {
      const rec = this.records.get(serviceId);
      if (!rec) { return { ok: false, reason: 'invalid-spec', message: `Unknown service "${serviceId}"` } as StartResult; }
      const spec = rec.spec;
      const count = rec.snap.restartCount + 1;
      this.lifecycle(rec, 'restarting', `Restarting ${spec.label}…`);
      if (ACTIVE.has(rec.snap.state)) { await this.stopInternal(serviceId, 'Stopping for restart'); }
      return this.startInternal(spec, count);
    });
  }

  /** Stop every process this manager launched. */
  async stopAll(reason = 'Stopped by user (Stop All)'): Promise<void> {
    const ids = [...this.records.entries()].filter(([, r]) => ACTIVE.has(r.snap.state)).map(([id]) => id);
    await Promise.all(ids.map((id) => this.stop(id, reason)));
  }

  /** Stop everything and refuse further launches. Safe to call repeatedly. */
  async dispose(): Promise<void> {
    this.disposed = true;
    await this.stopAll('Extension shutting down');
    for (const r of this.records.values()) {
      if (r.readyTimer) { clearTimeout(r.readyTimer); }
      if (r.killTimer) { clearTimeout(r.killTimer); }
    }
  }

  /** Forget finished services (never touches live ones). */
  forget(serviceId: string): void {
    const r = this.records.get(serviceId);
    if (r && !ACTIVE.has(r.snap.state)) { this.records.delete(serviceId); }
  }

  /** Forward keyboard input to a service's stdin (used by the terminal view). */
  writeInput(serviceId: string, data: string): void {
    const r = this.records.get(serviceId);
    if (r?.child?.stdin && !r.child.stdin.destroyed && r.snap.state !== 'stopping') {
      try { r.child.stdin.write(data); } catch { /* ignore */ }
    }
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  private validate(spec: LaunchSpec): string | null {
    if (!spec.id || !spec.executable) { return 'Invalid launch specification.'; }
    if (!path.isAbsolute(spec.cwd)) { return 'Working directory must be an absolute path.'; }
    let real: string;
    try {
      real = fs.realpathSync(spec.cwd);
      if (!fs.statSync(real).isDirectory()) { return `Working directory is not a directory: ${spec.cwd}`; }
    } catch {
      return `Working directory does not exist: ${spec.cwd}`;
    }
    const allowed = typeof this.allowedRoot === 'function' ? this.allowedRoot() : this.allowedRoot;
    if (allowed) {
      let root: string;
      try { root = fs.realpathSync(allowed); } catch { root = path.resolve(allowed); }
      const rel = path.relative(root, real);
      if (rel.startsWith('..') || path.isAbsolute(rel)) { return `Working directory is outside the workspace: ${spec.cwd}`; }
    }
    if (this.platform === 'win32') {
      // cmd.exe re-parses arguments, so metacharacters must be rejected up front.
      if ([spec.executable, ...spec.args].some((a) => /[&|<>^%"\r\n]/.test(a))) {
        return 'Command contains characters that are unsafe on Windows.';
      }
    }
    if ([spec.executable, ...spec.args].some((a) => /[\0\r\n]/.test(a))) {
      return 'Command contains control characters.';
    }
    return null;
  }

  private newRecord(spec: LaunchSpec, command: string, restartCount: number): Record {
    let resolveExited!: () => void;
    const exited = new Promise<void>((res) => { resolveExited = res; });
    return {
      spec,
      snap: {
        serviceId: spec.id,
        label: spec.label,
        command,
        cwd: spec.cwd,
        category: spec.category,
        state: 'starting',
        startedAt: now(),
        lastOutput: [],
        restartCount,
      },
      stopRequested: false,
      exited,
      resolveExited,
      stdoutRemainder: '',
      stderrRemainder: '',
    };
  }

  private failLaunchSync(rec: Record, message: string): StartResult {
    const clean = redactSecrets(message, this.env);
    rec.snap.state = 'failed';
    rec.snap.error = clean;
    rec.snap.endedAt = now();
    if (rec.readyTimer) { clearTimeout(rec.readyTimer); }
    rec.resolveExited();
    this.lifecycle(rec, 'failed', `Failed to launch: ${clean}`);
    this.pushStatus(rec);
    return { ok: false, reason: 'spawn-failed', snapshot: this.copy(rec.snap), message: clean };
  }

  private failLaunch(rec: Record, message: string): StartResult {
    return this.failLaunchSync(rec, message);
  }

  private markRunning(rec: Record, why: string): void {
    if (rec.snap.state !== 'starting') { return; }
    if (rec.readyTimer) { clearTimeout(rec.readyTimer); rec.readyTimer = undefined; }
    rec.snap.state = 'running';
    this.lifecycle(rec, 'running', `${rec.snap.label} is running${rec.snap.pid ? ` (pid ${rec.snap.pid})` : ''} — ${why}`);
    this.pushStatus(rec);
  }

  private onData(rec: Record, stream: 'stdout' | 'stderr', chunk: Buffer): void {
    const text = chunk.toString();
    this.emit('output', { serviceId: rec.spec.id, stream, text });

    const key = stream === 'stdout' ? 'stdoutRemainder' : 'stderrRemainder';
    const lines = (rec[key] + text).split(/\r?\n/);
    rec[key] = lines.pop() ?? '';
    for (const line of lines) { this.inspectLine(rec, line); }
    if (rec[key].length > 4096) { rec[key] = ''; }
  }

  private inspectLine(rec: Record, line: string): void {
    if (!line.trim()) { return; }
    const safe = redactSecrets(line.trim(), this.env);
    rec.snap.lastOutput.push(safe);
    if (rec.snap.lastOutput.length > OUTPUT_TAIL_LINES) { rec.snap.lastOutput.shift(); }

    if (PORT_IN_USE.test(line) && rec.snap.conflictPort === undefined && !rec.snap.error) {
      const m = PORT_NUMBER.exec(line);
      const port = m ? Number(m[1]) : undefined;
      if (PORT_FALLBACK.test(line)) {
        // Tool recovers on its own (e.g. Vite picks another port): informational only.
        this.lifecycle(rec, 'port-in-use', `${port ? `Port ${port}` : 'A port'} was busy; the tool is trying another one.`);
      } else {
        rec.snap.conflictPort = port;
        rec.snap.error = port ? `Port ${port} is already in use` : 'A required port is already in use';
        this.lifecycle(rec, 'port-in-use', `${rec.snap.error}. Stop the other process or change the port.`);
        this.pushStatus(rec);
      }
    }
    if (rec.snap.state === 'starting' && READY_PATTERNS.some((p) => p.test(line)) && !PORT_IN_USE.test(line)) {
      this.markRunning(rec, 'readiness message detected');
    }
  }

  private onExit(rec: Record, code: number | null, signal: NodeJS.Signals | null): void {
    if (rec.readyTimer) { clearTimeout(rec.readyTimer); rec.readyTimer = undefined; }
    if (rec.killTimer) { clearTimeout(rec.killTimer); rec.killTimer = undefined; }
    if (['stopped', 'exited', 'failed'].includes(rec.snap.state)) { rec.resolveExited(); return; }

    // flush partial trailing lines for error context
    this.inspectLine(rec, rec.stdoutRemainder);
    this.inspectLine(rec, rec.stderrRemainder);
    rec.stdoutRemainder = rec.stderrRemainder = '';

    rec.snap.exitCode = code;
    rec.snap.signal = signal;
    rec.snap.endedAt = now();
    const pidText = rec.snap.pid ? ` (pid ${rec.snap.pid})` : '';

    if (rec.stopRequested) {
      rec.snap.state = 'stopped';
      this.lifecycle(rec, 'stopped', `${rec.snap.label} stopped${pidText}${code !== null ? `, exit code ${code}` : signal ? `, signal ${signal}` : ''}`);
    } else if (code === 0) {
      rec.snap.state = 'exited';
      this.lifecycle(rec, 'exited', `${rec.snap.label} exited with code 0${pidText}`);
    } else {
      rec.snap.state = 'failed';
      const how = code !== null ? `exit code ${code}` : `signal ${signal ?? 'unknown'}`;
      rec.snap.error = rec.snap.error ?? `Process terminated unexpectedly (${how})`;
      const tail = rec.snap.lastOutput.slice(-3).join(' | ');
      this.lifecycle(rec, 'failed',
        `${rec.snap.label} crashed — ${how}${pidText}. ${rec.snap.error}.${tail ? ` Last output: ${tail}` : ''}`);
    }
    this.pushStatus(rec);
    rec.resolveExited();
  }

  /** Signal only the child we spawned (and its group/tree). */
  private signal(rec: Record, signal: 'SIGTERM' | 'SIGKILL'): void {
    const child = rec.child;
    const pid = rec.snap.pid;
    if (!child) { return; }
    // Never signal a process that has already exited (its PID may be reused).
    if (child.exitCode !== null || child.signalCode !== null) { return; }
    if (pid === undefined) {
      try { child.kill(signal); } catch { /* already gone */ }
      return;
    }
    this.killTree(child, pid, signal);
  }

  private async withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.locks.set(id, tail);
    try { return await run; } finally { if (this.locks.get(id) === tail) { this.locks.delete(id); } }
  }

  private lifecycle(rec: Record, type: LifecycleEventType, detail: string): void {
    const ev: LifecycleEvent = { serviceId: rec.spec.id, label: rec.snap.label, type, detail, at: now() };
    this.emit('lifecycle', ev);
  }

  private pushStatus(rec: Record): void {
    this.emit('status', this.copy(rec.snap));
  }

  private copy(s: ProcessSnapshot): ProcessSnapshot {
    return { ...s, lastOutput: [...s.lastOutput] };
  }
}
