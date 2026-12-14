import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'events';
import * as os from 'os';
import { LifecycleReporter } from '../LifecycleReporter';
import { ActivityTimeline } from '../ActivityTimeline';
import { LogEntry, ServiceStatus } from '../../types';
import { makeHarness, waitFor } from '../../runners/__tests__/helpers';

function setup() {
  const h = makeHarness();
  const timeline = new ActivityTimeline();
  const streamer = new EventEmitter();
  const logs: LogEntry[] = [];
  streamer.on('log', (e: LogEntry) => logs.push(e));
  const statuses: ServiceStatus[] = [];
  const reporter = new LifecycleReporter(h.manager, { getSinks: () => ({ timeline, streamer }), onStatus: (s) => statuses.push(s) });
  const spec = (id: string) => ({ id, label: id === 'c' ? 'Frontend' : 'Backend', category: id === 'c' ? 'FRONTEND' as const : 'BACKEND' as const,
    executable: 'npm', args: ['run', 'dev'], cwd: os.tmpdir() });
  return { h, timeline, logs, statuses, reporter, spec };
}

describe('LifecycleReporter', () => {
  it('records start, running, crash in the timeline, logs and status channel', async () => {
    const { h, timeline, logs, statuses, spec } = setup();
    await h.manager.start(spec('c'));
    await waitFor(() => h.manager.get('c')!.state === 'running');
    h.children[0].finish(1);

    const labels = timeline.getEvents().map((e) => `${e.label}:${e.status}`);
    expect(labels).toEqual(['Starting Frontend:success', 'Frontend crashed:error']);
    expect(logs.some((l) => l.level === 'error' && l.category === 'FRONTEND' && /crashed/.test(l.message))).toBe(true);
    expect(statuses.map((s) => s.state)).toEqual(['starting', 'starting', 'running', 'failed']);
    expect(statuses.at(-1)).toMatchObject({ serviceId: 'c', relativePath: 'c', exitCode: 1, label: 'Frontend' });
  });

  it('5/6. records user stop and restart', async () => {
    const { h, timeline, statuses, spec } = setup();
    await h.manager.start(spec('s'));
    await h.manager.restart('s');
    await h.manager.stop('s');
    const labels = timeline.getEvents().map((e) => e.label);
    expect(labels).toContain('Restarting Backend');
    expect(labels).toContain('Backend stopped');
    expect(statuses.map((s) => s.state)).toContain('stopping');
    expect(statuses.at(-1)!.state).toBe('stopped');
    expect(statuses.at(-1)!.restartCount).toBe(1);
  });

  it('8. logs a skipped duplicate start', async () => {
    const { h, timeline, logs, spec } = setup();
    await h.manager.start(spec('s'));
    await h.manager.start(spec('s'));
    expect(timeline.getEvents().some((e) => e.label === 'Backend already running' && e.status === 'skipped')).toBe(true);
    expect(logs.some((l) => /not launching a duplicate/.test(l.message))).toBe(true);
  });

  it('11. surfaces port conflicts as error events', async () => {
    const { h, timeline, spec } = setup();
    await h.manager.start(spec('s'));
    h.children[0].say('Error: listen EADDRINUSE: address already in use :::4000\n', 'stderr');
    h.children[0].finish(1);
    expect(timeline.getEvents().some((e) => e.label.startsWith('Port conflict') && /4000/.test(e.detail ?? ''))).toBe(true);
  });

  it('dispose detaches listeners', async () => {
    const { h, timeline, reporter, spec } = setup();
    reporter.dispose();
    await h.manager.start(spec('s'));
    expect(timeline.getEvents()).toHaveLength(0);
  });
});
