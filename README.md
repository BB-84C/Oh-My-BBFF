# Oh-My-BBFF
DSH's native subagents and team answer "can an agent manage a team." Oh-My-BBFF answers "how an agent manages a team."

[English](https://github.com/BB-84C/Oh-My-BBFF/blob/main/README.md) | [简体中文](https://github.com/BB-84C/Oh-My-BBFF/blob/main/README.zh-CN.md)

![Oh-My-BBFF wordmark](https://raw.githubusercontent.com/BB-84C/Oh-My-BBFF/main/docs/media/wordmark.png)

Building a team is open to anyone, but running one well is a craft. Oh-My-BBFF makes one mature way of running a team reproducible so every new session's team starts from the same method. Anyone can start a company and hire people, but not everyone can build an organisation that runs well.

[![Watch the 2-minute Oh-My-BBFF video](https://raw.githubusercontent.com/BB-84C/Oh-My-BBFF/main/docs/media/video-poster.png)](https://www.bilibili.com/video/BV1DKsJ6TE49/)

▶ Watch the 2-minute video on Bilibili: [bilibili.com/video/BV1DKsJ6TE49](https://www.bilibili.com/video/BV1DKsJ6TE49/)

## How the Lead runs the team

### The Lead is a Manager, not an Executor
The Lead orchestrates, decomposes work, picks a role for each task, briefs members, reviews results, and reports to you. It does not do the work itself.

![The Lead plans the work and briefs the team](https://raw.githubusercontent.com/BB-84C/Oh-My-BBFF/main/docs/media/lead-planning.gif)

### The Lead knows its people
The built-in roles are inspired by [oh-my-opencode](https://github.com/code-yeongyu/oh-my-opencode) and [oh-my-opencode-slim](https://github.com/alvinunreal/oh-my-opencode-slim). Of these, explorer, librarian, oracle, designer and fixer follow that role division, and Oh-My-BBFF adds writer and laborer. The Lead knows who to call for a job. Each role brief defines its deliverable and boundaries, and permissions are enforced at the tool level (e.g., explorer and oracle cannot write files). Each role's model tiers come from the models you have configured in DSH, with notes on when to use each (e.g., `deepseek-v4.1-flash`, `gpt-6.1-sol`, `claude-opus-5-5`, `gemini-4-argon-high`). The Lead picks a tier explicitly and never switches automatically. You can edit roles, prompts, and tiers in BBFF settings without a restart, and changes are recorded.

For example, a cautious reviewer model might tend to over-defend its findings. The Lead recognizes this trait and weighs its output, filtering out unnecessary defensiveness before passing the findings to the implementer, instead of forwarding them verbatim.

![Role and model configuration in BBFF settings](https://raw.githubusercontent.com/BB-84C/Oh-My-BBFF/main/docs/media/role-model.gif)

### The Lead sees what each member is doing
The Lead reads a roster with every member's role, model, running/idle status, context usage, and last report. It also checks a member's recent tool calls and outputs with timestamps, so it catches rabbit holes or commands that never return. Because the Lead knows what each member knows, it writes better briefs.

![Activity monitoring: the Lead catches a stuck member](https://raw.githubusercontent.com/BB-84C/Oh-My-BBFF/main/docs/media/activity.gif)

### The team evolves with the project
The Lead maintains core seats—long-lived members with standing responsibility (e.g., architecture, engine, levels in a game team)—and dispatches outsourced agents for bounded tasks, which are reusable for follow-ups. The Lead also compacts a member's context, changes its model (effective from its next turn), or rebinds its role as the project's needs change.

![The Lead compacts context and rebinds a role](https://raw.githubusercontent.com/BB-84C/Oh-My-BBFF/main/docs/media/context-rebinding.gif)

## What a good team also needs

### Memory
Two modes (resident vs. routed): resident keeps all memory in context, while routed injects only files matching the recent conversation (using an index and tools as fallback). The Dreaming Resident is a dedicated session that reviews what the user said, rewriting, merging, or archiving entries instead of only appending. Every change is archived and revertible, a no-change review is normal, and only the main session writes. The budget is a share of the context window (default 10%) counted with a real tokenizer.

![Memory card](https://raw.githubusercontent.com/BB-84C/Oh-My-BBFF/main/docs/media/memory-card.png)

![Dreaming Resident card](https://raw.githubusercontent.com/BB-84C/Oh-My-BBFF/main/docs/media/dreaming-card.png)

### Superpowers
Method-based skills: brainstorming, writing-plans, test-driven-development, systematic-debugging, verification-before-completion, independent-review, bbff-team-leading, bbff-team-member.

![Method skills and the evidence-before-done gate](https://raw.githubusercontent.com/BB-84C/Oh-My-BBFF/main/docs/media/superpowers.gif)

## You stay in charge
Everything comes back to the human. The BBFF panel opens from the **BBFF** tab in the conversation tab row (under **···** on narrow windows) or from the **BBFF** card on the right sidebar's **+** Start page, giving you a clear view of the team's state and progress. Cards cover exposed skills, tools and MCP servers, the goal and its history, the Team, team tasks, the decision inbox, agent todos, Memory, Dreaming, and team reports. **BBFF settings** in the left sidebar show the few most important settings first. Notes are never injected. The UI follows DSH's language, and a new language is one copied file.

![The BBFF status panel shows the team card](https://raw.githubusercontent.com/BB-84C/Oh-My-BBFF/main/docs/media/team-card.png)

![The Team card and the team tasks in the BBFF panel](https://raw.githubusercontent.com/BB-84C/Oh-My-BBFF/main/docs/media/panel-team-tasks.png)

## The family

| Package | What it is |
|---|---|
| `oh-my-bbff` | Family bundle (`1.1.0`) that installs Widgets, Team, Memory, and Superpowers together. |
| `oh-my-bbff-widgets` | Family root, the BBFF status panel and its dockable cards, BBFF settings, and Notes. |
| `oh-my-bbff-team` | Team management, roles, Lead tools, team task board, and decision inbox. |
| `oh-my-bbff-memory` | Memory routing and the Dreaming Resident. |
| `oh-my-bbff-superpowers` | Eight method-based skills for teams. |
| `oh-my-bbff-sdk` | Public plugin contract library for third-party extensions. |
| `oh-my-bbff-hub` | Optional Windows, Linux, and macOS supervisor for multiple DSH profiles, workspace assignment, and device pairing. |
| `oh-my-bbff-hub-admin` | Optional removable local MCP bundle for the Hub's clean escape hatch profile. |

`oh-my-bbff` (`1.1.0`) installs `oh-my-bbff-widgets`, `oh-my-bbff-team`, `oh-my-bbff-memory`, and `oh-my-bbff-superpowers` in one step. `oh-my-bbff-sdk` is a library for third-party plugin developers and is not needed by end users. `oh-my-bbff-hub` and `oh-my-bbff-hub-admin` are separate optional packages outside the bundle. `oh-my-bbff-scope` is retired in `1.1.0` and is removed from the profile when upgrading `oh-my-bbff` from `1.0.4`.

![Oh-My-BBFF family: Widgets as the family root, Team, Memory and Superpowers, with the SDK contract used by the modules](https://raw.githubusercontent.com/BB-84C/Oh-My-BBFF/main/docs/media/family-diagram.svg)

## Oh-My-BBFF Hub

DeepSeek Harness loads plugins, tools, and MCP servers per **profile**, not per workspace.
**Oh-My-BBFF Hub** (`oh-my-bbff-hub`, optional, Windows, Linux, and macOS) runs multiple DSH profiles as separate processes from one DSH home and assigns each workspace to one profile, so each workspace loads only that profile's tools.
Every other Oh-My-BBFF plugin runs **without** the Hub inside a single profile if you prefer a zero-setup route.

### Hub in one picture

Think of the Hub as `profiles × workspaces`:

```text
Hub page (default http://127.0.0.1:3079)
 ├── Work profile A (own DSH process) ──► Assigned workspaces (only Profile A's plugins, tools, MCP)
 ├── Work profile B (own DSH process) ──► Assigned workspaces (only Profile B's plugins, tools, MCP)
 ├── Escape hatch   (own DSH process) ──► Clean stock DSH + removable Hub admin tool (for repair)
 └── Dreaming       (runs in 1 profile) ──► Status and settings managed on the Hub page
```

- **One control page (`http://127.0.0.1:3079`).** Create profiles (from an existing profile, clean DSH, or clean DSH + BBFF) and assign folders right in the create form (**Add a folder** or **Bring an existing workspace**). Add plugins from **Locally available plugins** or by npm package or `file:` URL with a review preview first (applied live when supported, or on next start when stopped), review base updates (**Add**, **Update**, **Removed from base**) while keeping each profile's own plugins, change display names without changing internal profile IDs, delete unused profiles into a restorable recovery area, start or stop instances, check and configure Dreaming, pair or revoke devices, and declare how you reach the Hub. Work profiles share your DSH sessions, Markdown memory, Notes, and Team settings safely under file locks.
- **Always-available escape hatch and single-profile Dreaming.** A clean stock DSH profile (with only the removable `oh-my-bbff-hub-admin` local MCP tool) stays available on its own port to repair things even if a work profile's plugin set breaks. Dreaming runs in a single profile — your kept `web` profile under **Keep my current Web**, or the template profile under **Copy my Web, then reset it** and **Start with clean DSH + BBFF** — never duplicated across copies, and you view and manage its status and settings on the Hub page.
- **Your network stays yours.** The Hub listens locally by default and never edits your network routes, firewall, or reverse proxy. Expose it over Tailscale, LAN, your own reverse proxy, or keep it on `127.0.0.1`, and list the URLs you use in the **Connections** card. It works with no Tailscale at all.
- **Four CLI commands.** Everything on the command line fits into `dsh bbff-hub setup`, `dsh bbff-hub status`, `dsh bbff-hub pair`, and `dsh bbff-hub uninstall`. Pairing codes are issued only from the local command line, and a paired phone or browser stays valid until you click **Revoke** on the Hub page.

### With Hub vs. Without Hub

| | Without Hub (low-effort route) | With Hub (`oh-my-bbff-hub`) |
|---|---|---|
| **What you get** | Widgets, Team, Memory, Dreaming, and Superpowers running together inside one DSH profile and one process. | Everything in `oh-my-bbff`, plus `profiles × workspaces` tool isolation, live plugin impact previews, Dreaming status and settings on the Hub page (running in a single profile), a clean escape hatch, and phone/browser pairing. |
| **What it costs** | No per-workspace scoping. Every session in every workspace loads every installed plugin, tool, and MCP server, so unrelated tools and MCP definitions take up context in workspaces that do not use them. | One DSH process per running profile (more memory when several profiles run at once) and requires **Windows, Linux, or macOS**. See the system requirements below. |
| **Effort** | Install `oh-my-bbff` into your profile. No DSH restart and no extra service. Works on every OS that DSH supports. | Stop DSH once, run `dsh bbff-hub setup`, set up profiles on the Hub page, and assign workspaces. |

## Install

Requires DeepSeek Harness `0.2.2-rc.2` or newer and `pnpm`. Tested on `0.2.2-rc.2` and the current `0.2.2-rc.5` release. DSH installs plugins with `pnpm`, so `pnpm` must be on the `PATH` that DSH runs with. If `pnpm -v` fails in your terminal, run `npm install -g pnpm`, then restart DSH.

### Quick start: Without Hub (single profile, any OS)

Each of the four ways below installs the whole family (`oh-my-bbff`) into your single profile. Everything, including the Dreaming Resident, runs in that one DSH process. No restart is needed.

**1. Package name (recommended)**
- In the DSH Web UI, go to **Plugins → Add plugin**, enter `oh-my-bbff`, then click **Install** and **Enable now**.
- From a terminal:
  ```bash
  dsh plugin --profile web add oh-my-bbff
  ```

**2. GitHub repository**
- In **Plugins → Add plugin**, enter `https://github.com/BB-84C/Oh-My-BBFF`, then click **Install** and **Enable now**. From a terminal:
  ```bash
  dsh plugin --profile web add https://github.com/BB-84C/Oh-My-BBFF
  ```

**3. Discover (plugin index)**
1. In **Plugins → Experimental plugins**, turn on **Custom plugin indexes**. A **Discover** tab appears.
2. In **Discover → Add index source**, paste `https://raw.githubusercontent.com/BB-84C/Oh-My-BBFF/main/plugin-index.json`.
3. Install **oh-my-bbff**, then turn it on in **Installed → Installed plugins**.

**4. Local clone**
```bash
git clone https://github.com/BB-84C/Oh-My-BBFF.git
dsh plugin --profile web add "file:/absolute/path/to/Oh-My-BBFF"
```
Keep the `file:` prefix. On Windows, write the path as `file:D:\path\to\Oh-My-BBFF`. A plain directory path installs in development link mode, which needs `pnpm install` inside the clone first.

**Single plugins.** Every module can also be installed on its own: by package name (`oh-my-bbff-widgets`, `oh-my-bbff-team`, `oh-my-bbff-memory`, `oh-my-bbff-superpowers`), from GitHub with a path (`https://github.com/BB-84C/Oh-My-BBFF#path:packages/oh-my-bbff-widgets`), or from a local clone (`file:<clone>/packages/oh-my-bbff-widgets`). Install `oh-my-bbff-widgets` first, since it is the family root. Use either the bundle or single plugins, not both.

**First run:**
1. Choose a workspace folder (a fresh DSH install has none selected).
2. Turn on **Agent Teams** in the conversation before hiring core seats.
3. Open the BBFF panel from the conversation's **BBFF** tab (under **···** on narrow windows) or from **+** → Start page → **BBFF** in the right sidebar, and open **BBFF settings** in the left sidebar.

### Quick start: With Hub (Windows, Linux, and macOS)

Requires **Windows**, **Linux**, or **macOS** and DeepSeek Harness `0.2.2-rc.2` or newer. Follow the Node.js requirements for your DSH release (`oh-my-bbff-hub` itself requires Node.js 22+). The Hub was tested with DeepSeek Harness `0.2.2-rc.2` and `0.2.2-rc.5`, including on Ubuntu 24.04 with systemd 255.

On **Linux**, use an npm-installed DSH, a **systemd 254 or newer** user manager with lingering enabled (`loginctl enable-linger $USER`), and `DSH_HOME` on a local ext4, XFS, Btrfs, ZFS, or F2FS filesystem. `setup` checks these requirements before installing anything. For an older systemd (for example the default on Ubuntu 22.04 or Debian 12), use the route without Hub above. When a profile stops on Linux, processes started from its DSH sessions stop with it.

On **macOS**, use macOS 15 or newer on Apple silicon and Node.js 24.9 or newer. Tested on macOS 15.8 and 26.5 with Node 24 and 25 and DeepSeek Harness `0.2.2-rc.5`. Intel Macs are untested. Run `setup` from Terminal while signed in to the desktop.

Hub 0.8.13 checks the composed model configuration before restarting or starting a profile and refuses changes that would leave the default or Dreaming model without its provider.

Watch this two-minute Hub setup walkthrough (no audio).

https://github.com/user-attachments/assets/04a0ce0b-c820-4afd-8464-616a04a168eb

[中文](https://github.com/user-attachments/assets/48cf5702-d9c0-4074-8b23-ef69053bed26) · [Download MP4](https://github.com/BB-84C/Oh-My-BBFF/releases/download/v1.1.0/hub-bootstrap-en.mp4)

1. Install the Hub command bundle into its dedicated `bbff-hub` profile (do not install application plugins into `bbff-hub`):
   ```bash
   dsh plugin --profile bbff-hub add oh-my-bbff-hub
   ```
2. Stop your existing DSH process and any launcher that would restart it, then run:
   ```bash
   dsh bbff-hub setup
   ```
   `setup` registers a per-user Windows scheduled task. On Linux, it installs systemd user services. On macOS, it installs services for your user account. It refuses to start if another DSH process is running or an expected port is occupied.
3. Open the complete one-time sign-in link printed in the terminal within **60 seconds** (default local Hub address: `http://127.0.0.1:3079`). On later local visits, open `http://127.0.0.1:3079` directly and click **Continue**. Never paste a sign-in link or pairing code into logs or chat.
4. Pick one of the three bootstrap options on the Hub page:
   - **Keep my current Web** (default): keeps your existing `web` profile as it is, marks it as the template, and adds a separate clean escape hatch.
   - **Copy my Web, then reset it**: copies your `web` setup into a template and resets `web` to a clean escape hatch, with **Undo** available.
   - **Start with clean DSH + BBFF**: creates a new template with `oh-my-bbff` and a separate clean escape hatch, leaving your existing `web` untouched.
   After a full switch, the Hub page reconnects by itself (about 20 seconds for a small setup).
5. Under **Profiles → Create a profile**, enter a name, choose a template to start from, and optionally set up workspaces right there (**Add a folder** for a new folder, or **Bring an existing workspace** to move one from its current profile). Add any extra plugins from **Locally available plugins** or by npm package or `file:` URL (always reviewed first, and applied on next start when stopped), then click **Start** and **Open** — no separate switch step is needed after **Keep my current Web**.
6. Day-to-day commands:
   ```bash
   dsh bbff-hub status
   dsh bbff-hub pair "My phone"
   dsh bbff-hub uninstall
   ```
   `uninstall` stops the Hub-managed processes and removes the scheduled task or user services while keeping your DSH sessions, workspaces, and configuration intact. See the [Hub README](https://github.com/BB-84C/Oh-My-BBFF/blob/main/packages/oh-my-bbff-hub/README.md) and [recovery guide](https://github.com/BB-84C/Oh-My-BBFF/blob/main/packages/oh-my-bbff-hub/docs/RECOVERY.md) for optional `$DSH_HOME/hub.config.json` settings, upgrades, and recovery.

## Compatibility and known limitations
The minimum supported DSH version is `0.2.2-rc.2`. Tested on `0.2.2-rc.2` and `0.2.2-rc.5`. See [docs/KNOWN-LIMITATIONS.md](https://github.com/BB-84C/Oh-My-BBFF/blob/main/docs/KNOWN-LIMITATIONS.md).

## Acknowledgements
Thank you to the following projects, their creators, and their contributors. Oh-My-BBFF follows and has learned from their spirit in many places — from specialist agent roles and permission boundaries to disciplined planning, debugging, and evidence-based verification. Built-in roles are inspired by [oh-my-opencode](https://github.com/code-yeongyu/oh-my-opencode) and [oh-my-opencode-slim](https://github.com/alvinunreal/oh-my-opencode-slim):

- [oh-my-opencode-slim](https://github.com/alvinunreal/oh-my-opencode-slim) — created by Alvin ([@alvinunreal](https://github.com/alvinunreal))
- [Superpowers](https://github.com/obra/superpowers) — created by Jesse Vincent ([@obra](https://github.com/obra))
- **[GaugeForge PTE LTD](https://gauge-forge.com/)** — for supporting technical resources

See [THIRD_PARTY_NOTICES.md](https://github.com/BB-84C/Oh-My-BBFF/blob/main/THIRD_PARTY_NOTICES.md) for the MIT notice covering the adapted Superpowers skill texts.

## License
MIT, Copyright (c) 2026 Siyu Cheng.
