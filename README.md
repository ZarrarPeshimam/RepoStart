# RepoStart

### Developer Onboarding Tool for Cloned, Collaborative and Open Source Projects

> Clone any repo → Click once → Start contributing.

Website(Download Portal): https://repostart.vercel.app

RepoStart is a VS Code extension that automates repository onboarding by detecting project configuration, installing dependencies, generating environment templates, and running projects with minimal manual setup.

Originally inspired by the challenges of open-source onboarding, RepoStart also helps with:

* open-source contributions
* internship onboarding
* startup development workflows
* collaborative team repositories
* hackathon repositories

---

# Problem

Open-source contributor and even Developers often spend hours configuring repositories before they can contribute.

Common onboarding issues:

* missing dependencies
* missing environment variables
* database configuration confusion
* unclear setup instructions
* package conflicts

This friction slows down both open-source contributions and team productivity.

---

# Solution

RepoStart automates the path between:

```bash
git clone
```

and

```bash
project running successfully
```

directly inside VS Code.

RepoStart:

* Analyzes repository structure
* Detects frameworks and package managers
* Installs dependencies automatically
* Generates environment files from `.env.example`
* Launches applications
* Streams logs in real time

---

## Preview:
<img width="1918" height="914" alt="Screenshot 2026-06-07 204739" src="https://github.com/user-attachments/assets/3b11343a-bccf-4a3e-9efc-972ad468066f" />

---

## Folder Structure
```
repostart/
├── src/
│   ├── analyzers/
│   │   └── RepositoryAnalyzer.ts   
│   ├── runners/
│   │   ├── SetupEngine.ts          
│   │   ├── StartupRunner.ts        
│   │   ├── ProcessManager.ts       # process tracking, monitoring, stop/restart
│   │   └── EnvBootstrap.ts         
│   ├── services/
│   │   ├── ActivityTimeline.ts     
│   │   ├── LifecycleReporter.ts    # process events -> timeline/logs/dashboard
│   │   ├── LogStreamer.ts          
│   │   └── SettingsManager.ts    
│   ├── ui/
│   │   ├── SidebarProvider.ts     
│   │   ├── ServiceTerminals.ts     # VS Code terminal view of managed processes
│   │   └── DashboardWebview.ts     
│   ├── utils/
│   │   └── fs.ts                  
│   ├── types.ts                 
│   └── extension.ts              
├── assets/                       
├── package.json                   
├── tsconfig.json   
```

---

# MVP Features

## Repository Detection

Detect:

* package.json
* framework type
* package manager
* startup scripts
* repository structure

Supported stack (MVP):

* Node.js
* React
* Vite
* Express
* Next.js

---

## Repository Architecture Analysis

RepoStart automatically detects:

- Single App
- Client–Server
- Frontend–Backend
- Multi-App / Monorepo layouts

and configures onboarding workflows accordingly.

---

## Multi-Folder Dependency Installation

RepoStart installs dependencies in the correct locations automatically.

Example:

```text
client/
└── npm install

server/
└── npm install
```

---

## Environment Bootstrap

```text
.env.example exists
→ Generate .env
```

---

## One-Click Setup Workflow

Launch onboarding directly from the dashboard.

```text
[ Run Setup ]
```

Workflow:

```text
Analyze Repository
        ↓
Install Dependencies
        ↓
Generate Environment File
        ↓
Launch Applications
```

---

## Multi-Terminal Execution

Applications run inside visible VS Code terminals.

Examples:

```text
RepoStart Frontend

RepoStart Backend
```

Each terminal mirrors the output of a RepoStart-managed process (see below). You can type into it, press `Ctrl+C` to stop that service, or close the tab to stop it.

---

## Process Lifecycle Manager

RepoStart tracks and manages every service it launches, instead of just typing a command into a terminal.

**How it works.** Services are started as Node.js child processes (no shell; the command is an executable plus an argument array) owned by a single `ProcessManager`. The VS Code terminal is a view onto that process, so RepoStart knows the real PID and exit code, which VS Code's terminal API does not expose for commands sent with `sendText`.

**What you get**

* **Tracking:** each service has an id (its folder), command, working directory, PID, start/end time and state. Frontend, backend and other services run side by side.
* **States:** `starting`, `running`, `stopping`, `stopped` (you stopped it), `exited` (exit code 0 on its own) and `failed` (could not launch, non-zero exit, or killed by a signal).
* **Monitoring:** unexpected exits are detected with their exit code/signal and the last lines of output. "Port already in use" (`EADDRINUSE`) is recognised and reported with the port number.
* **Stop / Restart / Stop All:** per-service buttons in the dashboard's Service Status section, plus Stop All. Stopping signals the service's whole process tree (process group on macOS/Linux, `taskkill /T` on Windows), escalating to a force kill after 5 seconds.
* **Duplicate protection:** Run Project skips services that are already running. Restart is the explicit way to replace one.
* **Partial failure:** if one service fails to launch, the others keep running and the failure is reported.
* **Cleanup:** closing a service's terminal stops that service; deactivating the extension stops everything RepoStart started.
* **Timeline and logs:** lifecycle events (start, running, crash, stop, restart, port conflict, skipped duplicate) appear in the existing Timeline and Logs tabs and in the downloadable report.

**Safety.** Only processes RepoStart spawned are ever signalled; there is no way to target an arbitrary PID. Script names and custom start commands containing shell syntax are refused. Working directories must exist and be inside the workspace. Values of secret-looking environment variables (names containing `SECRET`, `TOKEN`, `PASSWORD`, `KEY`, etc.) are redacted from logs.

**Limitations**

* "Running" is a heuristic: a process is marked running when it prints a readiness message (e.g. `localhost:3000`) or stays alive for 2 seconds. RepoStart does not probe ports or HTTP health.
* Port conflicts are detected from the service's own output, not by checking ports beforehand.
* Output is piped rather than attached to a real TTY, so some tools may not show colours or interactive prompts.
* On macOS/Linux services run in their own process group. If the VS Code extension host is killed abruptly (crash or `kill -9`), `deactivate` does not run and those services can be left running.
* Only services launched by RepoStart in the current VS Code session are tracked. Processes started earlier or elsewhere are never adopted or stopped.

---

## Setup Activity Timeline

RepoStart visualizes onboarding progress.

Example:

```text
✓ Repository detected

✓ Package manager detected

✓ Installing frontend dependencies

```

---

## Live Logs

Logs stream directly into the dashboard.

Example:

```text
[SYSTEM]
Repository detected

[SETUP]
Installing dependencies

[FRONTEND]
Vite ready

[BACKEND]
Server running on port 5000
```

---

## Downloadable Reports

Generate onboarding reports and logs directly from the RepoStart dashboard.

```text
[ Download Report ]
```

Useful for:

* Open-source onboarding
* Contributor support
* Team onboarding
* Debugging workflows
* Sharing setup results with maintainers
---

# Roadmap

## Phase 1 — Onboarding MVP

* Repository Detection
* Architecture Analysis
* Multi-Folder Dependency Installation
* Environment Bootstrap
* Setup Activity Timeline
* Live Logs
* Multi-Terminal Execution
* Process Lifecycle Manager
* Downloadable Reports

---

## Phase 2

Expand support beyond MVP.

* README Setup Parsing
* Multi-Language Support - Python, Java
* Service Validations

---

## Phase 3 — AI-Assisted Onboarding

Provide contextual assistance during repository setup and troubleshooting.

- AI error explanations
- Setup suggestions
- Troubleshooting assistante

---

## Phase 4 — Agentic Automation (Future Direction)

Move from onboarding automation to autonomous onboarding assistance.

* Automated Retry Workflows
* Dependency Conflict Resolution
* Environment Auto-Repair
* Service Recovery Workflows
* Docker Support
* Dev Containers
* GitHub Codespaces Integration
* Intelligent Setup Recovery

---

# Contributing

Contributions are welcome.

See [CONTRIBUTING.md](./CONTRIBUTING.md) for contribution guidelines, setup instructions, and project roadmap areas.

Areas for contribution:

* Framework adapters
* Onboarding recipes
* Error parsers
* Workflow automation
* Dashboard enhancements
* Service integrations

---

# License

MIT License
