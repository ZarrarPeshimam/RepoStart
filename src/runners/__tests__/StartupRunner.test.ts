import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'events';
import * as os from 'os';
import { StartupRunner, buildLaunchSpec } from '../StartupRunner';
import { ActivityTimeline } from '../../services/ActivityTimeline';
import { AppFolder } from '../../types';
import { makeHarness, waitFor } from './helpers';

const app = (over: Partial<AppFolder>): AppFolder => ({
  path: os.tmpdir(), relativePath: 'app', label: 'app', framework: 'unknown',
  isFrontend: false, isBackend: false, startScript: 'dev', availableScripts: ['dev'], packageManager: 'npm', ...over,
});

function setup(harnessOpts = {}) {
  const h = makeHarness(harnessOpts);
  const timeline = new ActivityTimeline();
  const streamer = Object.assign(new EventEmitter(), { system: (_m: string) => undefined });
  const opened: Array<{ id: string; label: string; split?: string }> = [];
  const terminals = { open: (id: string, label: string, split?: string) => opened.push({ id, label, split }) };
  const run = (apps: AppFolder[]) => new StartupRunner({ apps, timeline, streamer, manager: h.manager, terminals }).start();
  return { h, timeline, run, opened };
}

describe('StartupRunner', () => {
  it('1. launches a single app through the manager', async () => {
    const { h, run, opened } = setup();
    const summary = await run([app({ relativePath: '.', label: 'root' })]);
    expect(summary).toEqual({ started: ['.'], failed: [], skipped: [] });
    expect(h.manager.get('.')).toMatchObject({ label: 'root', command: 'npm run dev' });
    expect(opened).toHaveLength(1);
  });

  it('2. launches frontend + backend, splitting the backend terminal off the frontend', async () => {
    const { h, run, opened, timeline } = setup();
    const summary = await run([
      app({ relativePath: 'server', isBackend: true, startScript: 'start' }),
      app({ relativePath: 'client', isFrontend: true, packageManager: 'pnpm' }),
    ]);
    expect(summary.started).toEqual(['client', 'server']);
    expect(h.manager.get('client')!.command).toBe('pnpm run dev');
    expect(h.manager.get('server')!.command).toBe('npm run start');
    expect(opened.find((o) => o.id === 'server')!.split).toBe('client');
    await waitFor(() => h.manager.list().every((s) => s.state === 'running'));
    const parent = timeline.getEvents().find((e) => e.label === 'Starting services')!;
    expect(parent.status).toBe('success');
  });

  it('8. a second "Run Project" skips services that are already running', async () => {
    const { h, run } = setup();
    await run([app({ relativePath: 'client', isFrontend: true })]);
    const again = await run([app({ relativePath: 'client', isFrontend: true }), app({ relativePath: 'api', isBackend: true })]);
    expect(again).toEqual({ started: ['api'], failed: [], skipped: ['client'] });
    expect(h.children).toHaveLength(2);
  });

  it('9. partial failure: failed service is reported, the other keeps running', async () => {
    const { h, run, timeline } = setup();
    h.failNext(new Error('spawn npm ENOENT'));
    const summary = await run([
      app({ relativePath: 'client', isFrontend: true }),
      app({ relativePath: 'server', isBackend: true }),
    ]);
    expect(summary.failed).toEqual(['client']);
    expect(summary.started).toEqual(['server']);
    await waitFor(() => h.manager.get('server')!.state === 'running');
    const parent = timeline.getEvents().find((e) => e.label === 'Starting services')!;
    expect(parent.status).toBe('error');
    expect(parent.detail).toContain('1 failed (client)');
  });

  it('refuses script names / commands that need a shell instead of running them', async () => {
    const { h, run } = setup();
    const summary = await run([
      app({ relativePath: 'a', startScript: 'dev; rm -rf ~' }),
      app({ relativePath: 'b', startScript: null, startCommand: 'node x.js && curl evil' }),
    ]);
    expect(summary.failed).toEqual(['a', 'b']);
    expect(h.children).toHaveLength(0);
  });

  it('skips cleanly when no start scripts exist', async () => {
    const { run } = setup();
    expect(await run([app({ startScript: null })])).toEqual({ started: [], failed: [], skipped: [] });
  });

  it('buildLaunchSpec uses argv arrays, never a shell string', () => {
    const { spec } = buildLaunchSpec(app({ startScript: null, startCommand: 'node server.js' }));
    expect(spec).toMatchObject({ executable: 'node', args: ['server.js'] });
    expect(buildLaunchSpec(app({ packageManager: 'yarn' })).spec).toMatchObject({ executable: 'yarn', args: ['run', 'dev'] });
  });
});
