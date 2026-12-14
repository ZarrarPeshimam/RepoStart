import { describe, it, expect, afterEach } from 'vitest';
import * as net from 'net';
import * as os from 'os';
import { spawn, ChildProcess, SpawnOptions } from 'child_process';
import { ProcessManager, LaunchSpec, redactSecrets, parseSimpleCommand, isValidScriptName } from '../ProcessManager';
import { FakeChild, makeHarness, sleep, waitFor } from './helpers';

const cwd = os.tmpdir();
const spec = (id: string, extra: Partial<LaunchSpec> = {}): LaunchSpec => ({
  id, label: id, executable: 'npm', args: ['run', 'dev'], cwd, ...extra,
});

describe('ProcessManager (fake children)', () => {
  it('1. starts a single app: tracks identity, command, cwd, pid and reaches running', async () => {
    const h = makeHarness();
    const res = await h.manager.start(spec('app', { label: 'App', displayCommand: 'npm run dev' }));
    expect(res.ok).toBe(true);
    let snap = h.manager.get('app')!;
    expect(snap).toMatchObject({ serviceId: 'app', label: 'App', command: 'npm run dev', cwd, pid: 4000 });
    expect(snap.state).toBe('starting');
    await waitFor(() => h.manager.get('app')!.state === 'running');
    snap = h.manager.get('app')!;
    expect(snap.startedAt).toBeTruthy();
    expect(h.events.map((e) => e.type)).toEqual(['starting', 'running']);
  });

  it('moves to running early when a readiness message is printed', async () => {
    const h = makeHarness({ readyGraceMs: 10_000 });
    await h.manager.start(spec('web'));
    h.children[0].say('  Local:   http://localhost:5173/\n');
    expect(h.manager.get('web')!.state).toBe('running');
  });

  it('2. runs frontend and backend simultaneously', async () => {
    const h = makeHarness();
    await Promise.all([h.manager.start(spec('client', { label: 'Frontend' })), h.manager.start(spec('server', { label: 'Backend' }))]);
    await waitFor(() => h.manager.list().every((s) => s.state === 'running'));
    expect(h.manager.list().map((s) => s.serviceId).sort()).toEqual(['client', 'server']);
    expect(h.manager.activeCount()).toBe(2);
    expect(new Set(h.manager.list().map((s) => s.pid)).size).toBe(2);
  });

  it('3. a process exiting with code 0 becomes "exited"', async () => {
    const h = makeHarness();
    await h.manager.start(spec('job'));
    h.children[0].finish(0);
    const s = h.manager.get('job')!;
    expect(s.state).toBe('exited');
    expect(s.exitCode).toBe(0);
    expect(s.endedAt).toBeTruthy();
    expect(h.events.at(-1)!.type).toBe('exited');
  });

  it('4. an unexpected crash becomes "failed" with exit code, error and output tail', async () => {
    const h = makeHarness();
    await h.manager.start(spec('api'));
    await waitFor(() => h.manager.get('api')!.state === 'running');
    h.children[0].say('TypeError: boom\n', 'stderr');
    h.children[0].finish(1);
    const s = h.manager.get('api')!;
    expect(s.state).toBe('failed');
    expect(s.exitCode).toBe(1);
    expect(s.error).toMatch(/unexpectedly \(exit code 1\)/);
    const ev = h.events.at(-1)!;
    expect(ev.type).toBe('failed');
    expect(ev.detail).toContain('TypeError: boom');
  });

  it('reports signal terminations that were not requested', async () => {
    const h = makeHarness();
    await h.manager.start(spec('api'));
    h.children[0].finish(null, 'SIGSEGV');
    expect(h.manager.get('api')).toMatchObject({ state: 'failed', signal: 'SIGSEGV' });
  });

  it('5. stops an individual service without touching others', async () => {
    const h = makeHarness();
    await h.manager.start(spec('a'));
    await h.manager.start(spec('b'));
    const snap = await h.manager.stop('a');
    expect(snap!.state).toBe('stopped');
    expect(h.manager.get('b')!.state).not.toBe('stopped');
    expect(h.kills.map((k) => k.pid)).toEqual([4000]); // only a's pid
    expect(h.kills[0].signal).toBe('SIGTERM');
  });

  it('escalates to SIGKILL when a process ignores SIGTERM', async () => {
    const h = makeHarness({}, false);
    await h.manager.start(spec('stubborn'));
    const stopping = h.manager.stop('stubborn');
    await waitFor(() => h.kills.some((k) => k.signal === 'SIGKILL'));
    h.children[0].finish(null, 'SIGKILL');
    expect((await stopping)!.state).toBe('stopped');
    expect(h.events.some((e) => e.type === 'force-killed')).toBe(true);
  });

  it('6. restarts a service: new pid, same spec, restartCount incremented', async () => {
    const h = makeHarness();
    await h.manager.start(spec('web'));
    const res = await h.manager.restart('web');
    expect(res.ok).toBe(true);
    const s = h.manager.get('web')!;
    expect(s.pid).toBe(4001);
    expect(s.restartCount).toBe(1);
    expect(h.kills.map((k) => k.pid)).toEqual([4000]);
    expect(h.events.map((e) => e.type)).toEqual(['starting', 'restarting', 'stop-requested', 'stopped', 'starting']);
  });

  it('restart on a crashed service simply starts it again', async () => {
    const h = makeHarness();
    await h.manager.start(spec('web'));
    h.children[0].finish(2);
    const res = await h.manager.restart('web');
    expect(res.ok).toBe(true);
    expect(h.manager.get('web')!.state).toBe('starting');
    expect(h.kills).toHaveLength(0);
  });

  it('7. stopAll stops every managed process', async () => {
    const h = makeHarness();
    await h.manager.start(spec('a'));
    await h.manager.start(spec('b'));
    await h.manager.start(spec('c'));
    h.children[2].finish(0); // c already finished
    await h.manager.stopAll();
    expect(h.manager.activeCount()).toBe(0);
    expect(h.manager.get('a')!.state).toBe('stopped');
    expect(h.manager.get('b')!.state).toBe('stopped');
    expect(h.manager.get('c')!.state).toBe('exited');
    expect(h.kills.map((k) => k.pid).sort()).toEqual([4000, 4001]);
  });

  it('8. refuses to launch a duplicate of a live service', async () => {
    const h = makeHarness();
    await h.manager.start(spec('web'));
    const again = await h.manager.start(spec('web'));
    expect(again).toMatchObject({ ok: false, reason: 'already-running' });
    expect(h.children).toHaveLength(1);
    expect(h.events.some((e) => e.type === 'duplicate-blocked')).toBe(true);
  });

  it('serialises concurrent starts of the same id (only one spawn)', async () => {
    const h = makeHarness();
    const [a, b] = await Promise.all([h.manager.start(spec('web')), h.manager.start(spec('web'))]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    expect(h.children).toHaveLength(1);
  });

  it('9. one service failing to launch does not affect a running one', async () => {
    const h = makeHarness();
    await h.manager.start(spec('good'));
    h.failNext(Object.assign(new Error('spawn npm ENOENT'), { code: 'ENOENT' }));
    const bad = await h.manager.start(spec('bad'));
    expect(bad).toMatchObject({ ok: false, reason: 'spawn-failed' });
    expect(h.manager.get('bad')).toMatchObject({ state: 'failed', error: 'spawn npm ENOENT' });
    await waitFor(() => h.manager.get('good')!.state === 'running');
    expect(h.manager.isActive('bad')).toBe(false);
  });

  it('rejects missing, relative and out-of-workspace working directories', async () => {
    const h = makeHarness({ allowedRoot: cwd });
    expect(await h.manager.start(spec('x', { cwd: '/definitely/not/here' }))).toMatchObject({ ok: false, reason: 'invalid-spec' });
    expect(await h.manager.start(spec('y', { cwd: 'relative/dir' }))).toMatchObject({ ok: false, reason: 'invalid-spec' });
    const outside = await h.manager.start(spec('z', { cwd: '/' }));
    expect(outside.message).toMatch(/outside the workspace/);
    expect(h.children).toHaveLength(0);
  });

  it('10. dispose stops everything and blocks further launches', async () => {
    const h = makeHarness();
    await h.manager.start(spec('a'));
    await h.manager.start(spec('b'));
    await h.manager.dispose();
    expect(h.manager.activeCount()).toBe(0);
    expect(h.manager.list().every((s) => s.state === 'stopped')).toBe(true);
    expect(await h.manager.start(spec('c'))).toMatchObject({ ok: false, reason: 'disposed' });
    await expect(h.manager.dispose()).resolves.toBeUndefined(); // idempotent
  });

  it('11a. detects a port conflict from output and keeps the port number', async () => {
    const h = makeHarness();
    await h.manager.start(spec('api'));
    h.children[0].say('Error: listen EADDRINUSE: address already in use :::3000\n', 'stderr');
    h.children[0].finish(1);
    const s = h.manager.get('api')!;
    expect(s).toMatchObject({ state: 'failed', conflictPort: 3000, error: 'Port 3000 is already in use' });
    expect(h.events.some((e) => e.type === 'port-in-use')).toBe(true);
  });

  it('does not treat Vite-style "trying another port" as a failure', async () => {
    const h = makeHarness();
    await h.manager.start(spec('web'));
    h.children[0].say('Port 5173 is in use, trying another one...\n');
    expect(h.manager.get('web')!.error).toBeUndefined();
  });

  it('12a. never signals an id it does not own, nor a process that already exited', async () => {
    const h = makeHarness();
    expect(await h.manager.stop('not-mine')).toBeUndefined();
    await h.manager.start(spec('a'));
    h.children[0].finish(0);
    await h.manager.stop('a');
    expect(h.kills).toHaveLength(0);
  });
});

describe('safety helpers', () => {
  it('redacts secret env values from text', () => {
    const env = { API_TOKEN: 'sup3r-secret-value', PORT: '3000', DB_PASSWORD: 'hunter2hunter2' };
    expect(redactSecrets('token=sup3r-secret-value port 3000 pw=hunter2hunter2', env)).toBe('token=*** port 3000 pw=***');
  });

  it('keeps secret values out of lifecycle logs and output tail', async () => {
    const h = makeHarness({ env: { SESSION_SECRET: 'abcdef123456' } });
    await h.manager.start(spec('api'));
    h.children[0].say('using abcdef123456 now\n');
    h.children[0].finish(1);
    expect(JSON.stringify(h.events)).not.toContain('abcdef123456');
    expect(h.manager.get('api')!.lastOutput.join()).not.toContain('abcdef123456');
  });

  it('parseSimpleCommand rejects shell syntax; script names are validated', () => {
    expect(parseSimpleCommand('node server.js')).toEqual({ executable: 'node', args: ['server.js'] });
    expect(parseSimpleCommand('node a.js && rm -rf /')).toBeNull();
    expect(parseSimpleCommand('node $(whoami)')).toBeNull();
    expect(isValidScriptName('dev:server')).toBe(true);
    expect(isValidScriptName('dev; rm -rf ~')).toBe(false);
    expect(isValidScriptName('--prefix')).toBe(false);
  });

  it('passes args as an array with shell:false and a detached group on POSIX', async () => {
    let seen: { cmd?: string; args?: string[]; opts?: SpawnOptions } = {};
    const h = makeHarness({
      spawnFn: (cmd, args, opts) => {
        seen = { cmd, args, opts };
        const c = new FakeChild(1234);
        setImmediate(() => c.emit('spawn'));
        return c as unknown as ChildProcess;
      },
    });
    await h.manager.start(spec('x', { args: ['run', 'dev'] }));
    expect(seen.cmd).toBe('npm');
    expect(seen.args).toEqual(['run', 'dev']);
    expect(seen.opts?.shell).toBe(false);
    expect(seen.opts?.detached).toBe(true);
  });
});

// ── Real processes (POSIX-safe node scripts; no repo commands are executed) ──

const NODE = process.execPath;
const real = (id: string, script: string): LaunchSpec => ({ id, label: id, executable: NODE, args: ['-e', script], cwd });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe('ProcessManager (real child processes)', () => {
  const managers: ProcessManager[] = [];
  const strays: ChildProcess[] = [];
  const mk = (o = {}) => { const m = new ProcessManager({ readyGraceMs: 100, stopTimeoutMs: 3000, ...o }); managers.push(m); return m; };
  afterEach(async () => {
    await Promise.all(managers.splice(0).map((m) => m.dispose()));
    for (const c of strays.splice(0)) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
  });

  it('runs, reaches running, and stop terminates the whole process tree', async () => {
    const m = mk();
    // Parent spawns a grandchild that would outlive a naive parent-only kill.
    const script = "const { spawn } = require('child_process');" +
      "const g = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });" +
      "console.log('GRANDCHILD ' + g.pid); setInterval(()=>{},1000);";
    const out: string[] = [];
    m.on('output', (e: { text: string }) => out.push(e.text));
    expect((await m.start(real('tree', script))).ok).toBe(true);
    await waitFor(() => m.get('tree')!.state === 'running');
    await waitFor(() => out.join('').includes('GRANDCHILD'));
    const grandchild = Number(/GRANDCHILD (\d+)/.exec(out.join(''))![1]);
    const parent = m.get('tree')!.pid!;
    expect(alive(parent) && alive(grandchild)).toBe(true);

    const snap = await m.stop('tree');
    expect(snap!.state).toBe('stopped');
    await waitFor(() => !alive(grandchild), 3000);
    expect(alive(parent)).toBe(false);
  });

  it('captures real exit codes: crash -> failed(3), clean exit -> exited(0)', async () => {
    const m = mk();
    await m.start(real('crash', 'console.error("kaboom"); process.exit(3)'));
    await m.start(real('ok', 'process.exit(0)'));
    await waitFor(() => !m.isActive('crash') && !m.isActive('ok'));
    expect(m.get('crash')).toMatchObject({ state: 'failed', exitCode: 3 });
    expect(m.get('crash')!.lastOutput.join()).toContain('kaboom');
    expect(m.get('ok')).toMatchObject({ state: 'exited', exitCode: 0 });
  });

  it('reports ENOENT for a missing executable as a launch failure', async () => {
    const m = mk();
    const r = await m.start({ id: 'nope', label: 'nope', executable: 'repostart-no-such-bin', args: [], cwd });
    expect(r).toMatchObject({ ok: false, reason: 'spawn-failed' });
    expect(m.get('nope')!.state).toBe('failed');
  });

  it('11b. a genuinely occupied port is reported as a port conflict', async () => {
    const blocker = net.createServer();
    await new Promise<void>((res) => blocker.listen(0, '127.0.0.1', res));
    const port = (blocker.address() as net.AddressInfo).port;
    try {
      const m = mk();
      await m.start(real('api', `require('net').createServer().on('error',e=>{console.error(e.message);process.exit(1)}).listen(${port},'127.0.0.1')`));
      await waitFor(() => !m.isActive('api'));
      expect(m.get('api')).toMatchObject({ state: 'failed', conflictPort: port, exitCode: 1 });
    } finally {
      blocker.close();
    }
  });

  it('restart really replaces the process', async () => {
    const m = mk();
    await m.start(real('svc', 'setInterval(()=>{},1000)'));
    const first = m.get('svc')!.pid!;
    await m.restart('svc');
    const second = m.get('svc')!.pid!;
    expect(second).not.toBe(first);
    expect(alive(second)).toBe(true);
    await waitFor(() => !alive(first));
  });

  it('12b. stopAll/dispose never terminate an unrelated process', async () => {
    const unrelated = spawn(NODE, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
    strays.push(unrelated);
    const unrelatedGroupLeader = spawn(NODE, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', detached: true });
    strays.push(unrelatedGroupLeader);
    await sleep(100);

    const m = mk();
    await m.start(real('a', 'setInterval(()=>{},1000)'));
    await m.start(real('b', 'setInterval(()=>{},1000)'));
    await m.stopAll();
    await m.dispose();

    expect(m.activeCount()).toBe(0);
    expect(alive(unrelated.pid!)).toBe(true);
    expect(alive(unrelatedGroupLeader.pid!)).toBe(true);
    // The manager exposes no way to signal an arbitrary pid.
    expect(await m.stop(String(unrelated.pid))).toBeUndefined();
    expect(alive(unrelated.pid!)).toBe(true);
  });
});
