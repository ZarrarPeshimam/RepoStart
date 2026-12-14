import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as os from 'os';

const created: Array<{ options: any; terminal: any }> = [];

vi.mock('vscode', () => {
  class EventEmitter<T> {
    private ls: Array<(e: T) => void> = [];
    event = (l: (e: T) => void) => { this.ls.push(l); return { dispose: () => undefined }; };
    fire(e: T) { this.ls.forEach((l) => l(e)); }
  }
  return {
    EventEmitter,
    window: {
      createTerminal: (options: any) => {
        const terminal = { options, show: vi.fn(), dispose: vi.fn(() => options.pty.close()) };
        created.push({ options, terminal });
        return terminal;
      },
    },
  };
});

import { ServiceTerminals } from '../ServiceTerminals';
import { makeHarness, waitFor } from '../../runners/__tests__/helpers';

const spec = { id: 'client', label: 'Frontend', executable: 'npm', args: ['run', 'dev'], cwd: os.tmpdir() };

describe('ServiceTerminals (mocked VS Code)', () => {
  beforeEach(() => { created.length = 0; });

  it('creates one pseudoterminal per service and mirrors output to it', async () => {
    const h = makeHarness();
    const host = new ServiceTerminals(h.manager);
    host.open('client', 'Frontend');
    host.open('client', 'Frontend'); // idempotent
    expect(created).toHaveLength(1);
    expect(created[0].options.name).toBe('RepoStart Frontend');

    const written: string[] = [];
    created[0].options.pty.onDidWrite((t: string) => written.push(t));
    created[0].options.pty.open();
    await h.manager.start(spec);
    h.children[0].say('hello\nworld\n');
    expect(written.join('')).toContain('hello\r\nworld\r\n');
  });

  it('Ctrl+C in the terminal stops only that service', async () => {
    const h = makeHarness();
    const host = new ServiceTerminals(h.manager);
    host.open('client', 'Frontend');
    await h.manager.start(spec);
    await h.manager.start({ ...spec, id: 'server', label: 'Backend' });
    created[0].options.pty.handleInput('\x03');
    await waitFor(() => h.manager.get('client')!.state === 'stopped');
    expect(h.manager.isActive('server')).toBe(true);
  });

  it('closing the terminal tab stops its service; restart recreates the terminal', async () => {
    const h = makeHarness();
    const host = new ServiceTerminals(h.manager);
    host.open('client', 'Frontend');
    await h.manager.start(spec);
    created[0].options.pty.close(); // user closes the tab
    await waitFor(() => h.manager.get('client')!.state === 'stopped');
    expect(created).toHaveLength(1);

    await h.manager.restart('client'); // from the dashboard
    expect(created).toHaveLength(2);
    expect(h.manager.isActive('client')).toBe(true);
  });

  it('10. dispose closes terminals and stops listening', async () => {
    const h = makeHarness();
    const host = new ServiceTerminals(h.manager);
    host.open('client', 'Frontend');
    await h.manager.start(spec);
    host.dispose();
    await waitFor(() => !h.manager.isActive('client'));
    expect(created[0].terminal.dispose).toHaveBeenCalled();
    expect(h.manager.listenerCount('output')).toBe(0);
  });
});
