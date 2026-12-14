import * as vscode from 'vscode';
import { ServiceTerminalHost } from '../runners/StartupRunner';
import { LifecycleEvent, ProcessManager } from '../runners/ProcessManager';

/**
 * A VS Code terminal that is a *view* of a ProcessManager-owned process.
 * The process is a real child_process (so RepoStart has its PID and exit
 * code); the terminal only displays its output and forwards input.
 * Closing the terminal or pressing Ctrl+C stops that one service.
 */
class ServicePty implements vscode.Pseudoterminal {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  private readonly closeEmitter = new vscode.EventEmitter<number | void>();
  readonly onDidWrite = this.writeEmitter.event;
  readonly onDidClose = this.closeEmitter.event;
  private opened = false;
  private buffer: string[] = [];

  constructor(
    private readonly serviceId: string,
    private readonly manager: ProcessManager,
    private readonly onClosedByUser: () => void
  ) {}

  open(): void {
    this.opened = true;
    for (const chunk of this.buffer) { this.writeEmitter.fire(chunk); }
    this.buffer = [];
  }

  close(): void {
    // Invoked when the user closes the terminal tab (or the window closes).
    this.onClosedByUser();
    if (this.manager.isActive(this.serviceId)) {
      void this.manager.stop(this.serviceId, 'Terminal closed');
    }
  }

  handleInput(data: string): void {
    if (data === '\x03') {
      if (this.manager.isActive(this.serviceId)) {
        void this.manager.stop(this.serviceId, 'Stopped via Ctrl+C in terminal');
      }
      return;
    }
    this.manager.writeInput(this.serviceId, data.replace(/\r/g, '\n'));
    this.write(data.replace(/\r/g, '\r\n'));
  }

  write(text: string): void {
    const out = text.replace(/\r?\n/g, '\r\n');
    if (this.opened) { this.writeEmitter.fire(out); } else { this.buffer.push(out); }
  }

  end(): void { this.closeEmitter.fire(); }
}

export class ServiceTerminals implements ServiceTerminalHost {
  private entries = new Map<string, { terminal: vscode.Terminal; pty: ServicePty }>();
  private readonly onOutput = (e: { serviceId: string; text: string }) => this.entries.get(e.serviceId)?.pty.write(e.text);
  private readonly onLifecycle = (ev: LifecycleEvent) => {
    if (ev.type === 'starting') {
      // Restart from the dashboard after the terminal was closed: recreate it.
      this.open(ev.serviceId, ev.label);
    }
    if (['running', 'stopped', 'exited', 'failed', 'port-in-use', 'force-killed'].includes(ev.type)) {
      this.entries.get(ev.serviceId)?.pty.write(`\r\n\x1b[2m[RepoStart] ${ev.detail}\x1b[0m\r\n`);
    }
  };

  constructor(private readonly manager: ProcessManager) {
    manager.on('output', this.onOutput);
    manager.on('lifecycle', this.onLifecycle);
  }

  open(serviceId: string, label: string, splitWithServiceId?: string): void {
    if (this.entries.has(serviceId)) { return; }
    const parent = splitWithServiceId ? this.entries.get(splitWithServiceId)?.terminal : undefined;
    const pty = new ServicePty(serviceId, this.manager, () => this.entries.delete(serviceId));
    const terminal = vscode.window.createTerminal({
      name: `RepoStart ${label}`,
      pty,
      ...(parent ? { location: { parentTerminal: parent } } : {}),
    });
    this.entries.set(serviceId, { terminal, pty });
    terminal.show(true); // reveal without stealing focus
  }

  dispose(): void {
    this.manager.off('output', this.onOutput);
    this.manager.off('lifecycle', this.onLifecycle);
    const all = [...this.entries.values()];
    this.entries.clear();
    for (const { terminal } of all) {
      try { terminal.dispose(); } catch { /* already disposed */ }
    }
  }
}
