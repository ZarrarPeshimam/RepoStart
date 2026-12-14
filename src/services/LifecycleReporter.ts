import { EventEmitter } from 'events';
import { LogCategory, LogEntry, LogLevel, ServiceStatus, TimelineEventStatus } from '../types';
import { ActivityTimeline } from './ActivityTimeline';
import { LifecycleEvent, LifecycleEventType, ProcessManager, ProcessSnapshot } from '../runners/ProcessManager';
import { now, uid } from '../utils/fs';

export interface ReporterSinks {
  timeline: ActivityTimeline;
  streamer: EventEmitter;
}

export function toServiceStatus(s: ProcessSnapshot): ServiceStatus {
  return {
    label: s.label,
    relativePath: s.serviceId,
    serviceId: s.serviceId,
    state: s.state,
    pid: s.pid,
    command: s.command,
    cwd: s.cwd,
    startedAt: s.startedAt,
    endedAt: s.endedAt,
    exitCode: s.exitCode,
    signal: s.signal,
    error: s.error,
    restartCount: s.restartCount,
  };
}

const LOG_LEVEL: Record<LifecycleEventType, LogLevel> = {
  starting: 'system',
  running: 'success',
  'stop-requested': 'system',
  stopped: 'system',
  exited: 'warn',
  failed: 'error',
  restarting: 'system',
  'duplicate-blocked': 'warn',
  'port-in-use': 'error',
  'force-killed': 'warn',
};

/**
 * Bridges ProcessManager events into the *existing* timeline, log stream and
 * dashboard status channel — it adds no parallel logging system.
 */
export class LifecycleReporter {
  /** serviceId -> timeline event id for the in-flight "Starting X" step. */
  private startEvents = new Map<string, string>();
  private readonly onLifecycle = (ev: LifecycleEvent) => this.handleLifecycle(ev);
  private readonly onStatus = (snap: ProcessSnapshot) => this.opts.onStatus(toServiceStatus(snap));

  constructor(
    private readonly manager: ProcessManager,
    private readonly opts: {
      getSinks: () => ReporterSinks;
      onStatus: (status: ServiceStatus) => void;
    }
  ) {
    manager.on('lifecycle', this.onLifecycle);
    manager.on('status', this.onStatus);
  }

  dispose(): void {
    this.manager.off('lifecycle', this.onLifecycle);
    this.manager.off('status', this.onStatus);
  }

  private categoryFor(serviceId: string): LogCategory {
    const cat = this.manager.get(serviceId)?.category;
    return cat ?? 'SYSTEM';
  }

  private handleLifecycle(ev: LifecycleEvent): void {
    const { timeline, streamer } = this.opts.getSinks();

    const entry: LogEntry = {
      id: uid(),
      level: LOG_LEVEL[ev.type],
      source: `${ev.label} [${ev.serviceId}]`,
      message: `${ev.type === 'running' ? '▶' : '•'} ${ev.detail}`,
      timestamp: ev.at || now(),
      category: this.categoryFor(ev.serviceId),
    };
    streamer.emit('log', entry);

    switch (ev.type) {
      case 'starting': {
        const e = timeline.addEvent(`Starting ${ev.label}`, 'running');
        this.startEvents.set(ev.serviceId, e.id);
        break;
      }
      case 'running':
        this.finishStart(timeline, ev, 'success', ev.detail);
        break;
      case 'failed':
        if (!this.finishStart(timeline, ev, 'error', ev.detail)) {
          timeline.updateEvent(timeline.addEvent(`${ev.label} crashed`, 'running').id, 'error', ev.detail);
        }
        break;
      case 'stopped':
        this.finishStart(timeline, ev, 'skipped', 'Stopped before becoming ready');
        timeline.updateEvent(timeline.addEvent(`${ev.label} stopped`, 'running').id, 'success', ev.detail);
        break;
      case 'exited':
        this.finishStart(timeline, ev, 'error', 'Exited before becoming ready');
        timeline.updateEvent(timeline.addEvent(`${ev.label} exited`, 'running').id, 'error', ev.detail);
        break;
      case 'restarting':
        timeline.updateEvent(timeline.addEvent(`Restarting ${ev.label}`, 'running').id, 'success', ev.detail);
        break;
      case 'duplicate-blocked':
        timeline.updateEvent(timeline.addEvent(`${ev.label} already running`, 'running').id, 'skipped', ev.detail);
        break;
      case 'port-in-use':
        timeline.updateEvent(timeline.addEvent(`Port conflict (${ev.label})`, 'running').id, 'error', ev.detail);
        break;
      case 'force-killed':
        timeline.updateEvent(timeline.addEvent(`Force-killed ${ev.label}`, 'running').id, 'error', ev.detail);
        break;
      case 'stop-requested':
        break;
    }
  }

  /** Resolve the pending "Starting X" step. Returns false if there was none. */
  private finishStart(
    timeline: ActivityTimeline,
    ev: LifecycleEvent,
    status: TimelineEventStatus,
    detail: string
  ): boolean {
    const id = this.startEvents.get(ev.serviceId);
    if (!id) { return false; }
    this.startEvents.delete(ev.serviceId);
    timeline.updateEvent(id, status, detail);
    return true;
  }
}
