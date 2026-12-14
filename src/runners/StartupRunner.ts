import { EventEmitter } from 'events';
import { AppFolder, LogEntry } from '../types';
import { ActivityTimeline, TimelineStep } from '../services/ActivityTimeline';
import { now, uid } from '../utils/fs';
import { isValidScriptName, LaunchSpec, parseSimpleCommand, ProcessManager } from './ProcessManager';

/** Role-based label used for the service card and terminal name. */
export function serviceLabel(app: AppFolder): string {
  return app.isFrontend ? 'Frontend' : app.isBackend ? 'Backend' : app.label;
}

/**
 * Build a shell-free launch spec for an app. Script names and custom commands
 * are validated because the executable + args array is never passed to a shell
 * on POSIX, and is re-parsed by cmd.exe on Windows.
 */
export function buildLaunchSpec(app: AppFolder): { spec?: LaunchSpec; error?: string } {
  const base = {
    id: app.relativePath,
    label: serviceLabel(app),
    cwd: app.path,
    category: app.isFrontend ? 'FRONTEND' as const : app.isBackend ? 'BACKEND' as const : 'SYSTEM' as const,
  };

  if (app.startScript !== null) {
    if (!isValidScriptName(app.startScript)) {
      return { error: `Refusing to run script "${app.startScript}": name contains unsupported characters.` };
    }
    const bin = app.packageManager === 'pnpm' ? 'pnpm' : app.packageManager === 'yarn' ? 'yarn' : 'npm';
    return { spec: { ...base, executable: bin, args: ['run', app.startScript], displayCommand: `${bin} run ${app.startScript}` } };
  }

  const parsed = app.startCommand ? parseSimpleCommand(app.startCommand) : null;
  if (!parsed) {
    return { error: `Unsupported start command "${app.startCommand ?? ''}" (shell syntax is not allowed).` };
  }
  return { spec: { ...base, ...parsed, displayCommand: app.startCommand } };
}

/** Optional UI hook: opens a VS Code terminal that mirrors a service's output. */
export interface ServiceTerminalHost {
  open(serviceId: string, label: string, splitWithServiceId?: string): void;
}

export interface StartupRunnerOptions {
  apps: AppFolder[];
  timeline: ActivityTimeline;
  streamer: EventEmitter & { system: (msg: string, src?: string) => void };
  manager: ProcessManager;
  terminals?: ServiceTerminalHost;
}

export interface StartSummary {
  started: string[];
  failed: string[];
  skipped: string[];
}

export class StartupRunner {
  private apps: AppFolder[];
  private timeline: ActivityTimeline;
  private streamer: StartupRunnerOptions['streamer'];
  private manager: ProcessManager;
  private terminals?: ServiceTerminalHost;

  constructor(opts: StartupRunnerOptions) {
    this.apps = opts.apps;
    this.timeline = opts.timeline;
    this.streamer = opts.streamer;
    this.manager = opts.manager;
    this.terminals = opts.terminals;
  }

  async start(): Promise<StartSummary> {
    const summary: StartSummary = { started: [], failed: [], skipped: [] };
    const appsWithScript = this.apps.filter((a) => a.startScript !== null || a.startCommand !== undefined);

    if (appsWithScript.length === 0) {
      this.streamer.system('No startup scripts detected — skipping service launch.');
      const event = this.timeline.addEvent(TimelineStep.STARTING_SERVICES, 'skipped');
      this.timeline.updateEvent(event.id, 'skipped', 'No start scripts found');
      return summary;
    }

    const parentEvent = this.timeline.addEvent(TimelineStep.STARTING_SERVICES, 'running');
    this.streamer.system('Launching services as RepoStart-managed processes (output mirrored to VS Code terminals)…');

    const frontend = appsWithScript.find((a) => a.isFrontend);
    const backend = appsWithScript.find((a) => a.isBackend);
    const others = appsWithScript.filter((a) => !a.isFrontend && !a.isBackend);
    const ordered = [frontend, backend, ...others].filter((a): a is AppFolder => !!a);

    // Partial failure is expected: one service failing must not block the rest.
    let splitParent: string | undefined;
    for (const app of ordered) {
      const { spec, error } = buildLaunchSpec(app);
      if (!spec) {
        summary.failed.push(app.relativePath);
        this.reportLaunchError(app, error ?? 'Invalid start configuration.');
        continue;
      }

      const splitWith = app === backend && frontend ? splitParent : undefined;
      this.terminals?.open(spec.id, spec.label, splitWith);
      if (app === frontend) { splitParent = spec.id; }

      const result = await this.manager.start(spec);
      if (result.ok) { summary.started.push(app.relativePath); }
      else if (result.reason === 'already-running') { summary.skipped.push(app.relativePath); }
      else { summary.failed.push(app.relativePath); }
    }

    const detail =
      `${summary.started.length} started` +
      (summary.skipped.length ? `, ${summary.skipped.length} already running` : '') +
      (summary.failed.length ? `, ${summary.failed.length} failed (${summary.failed.join(', ')})` : '');
    this.timeline.updateEvent(parentEvent.id, summary.failed.length ? 'error' : 'success', detail);
    this.streamer.system(`${summary.failed.length ? '⚠' : '✓'} Services: ${detail}`);
    return summary;
  }

  /** Stop everything RepoStart launched (compat wrapper). */
  async killAll(): Promise<void> {
    await this.manager.stopAll();
  }

  private reportLaunchError(app: AppFolder, message: string): void {
    const label = serviceLabel(app);
    const ev = this.timeline.addEvent(`Starting ${label}`, 'running');
    this.timeline.updateEvent(ev.id, 'error', message);
    const entry: LogEntry = {
      id: uid(),
      level: 'error',
      source: `${label} [${app.relativePath}]`,
      message,
      timestamp: now(),
      category: app.isFrontend ? 'FRONTEND' : app.isBackend ? 'BACKEND' : 'SYSTEM',
    };
    this.streamer.emit('log', entry);
  }
}
