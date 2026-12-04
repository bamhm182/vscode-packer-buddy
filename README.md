# Packer Buddy

> ## ⚠️ Vibe-coded software — read before you run this
>
> **This entire project was built by an AI coding assistant (Claude) from a conversation with
> one person, with no professional security review, no production hardening pass, and no
> external audit.** There is no guarantee the real, end-to-end behavior is safe, correct, or fit
> for any particular purpose.
>
> A few concrete things worth knowing before you point this at anything you care about:
>
> - It **handles hypervisor credentials**: Proxmox API tokens and vSphere passwords are read from
>   the `packer build` process, the editor's environment or the extension's settings (where they
>   are stored in plain text) and are used to open consoles and query your hypervisor.
> - **TLS certificate verification can be turned off** for Proxmox and vSphere (the
>   `insecure` options), which means it will not detect a man-in-the-middle in that mode.
> - It **proxies VM consoles** through the editor machine, so anyone who can reach the editor's
>   port proxy can reach those consoles.
> - It **scans `/proc` and runs commands on your behalf** (for example the Docker *Open shell*
>   action and the `packer-buddy terminal` command).
> - **vSphere/ESXi support has not been tested against a real vCenter or ESXi host**, only
>   against a simulator, and Proxmox support only against Proxmox VE 9.
>
> Treat this as a hobby project / starting point, not as trusted infrastructure tooling.
> Read the code before you rely on it, especially anything touching credentials or console
> connections.

A VS Code / code-server extension for watching [Packer](https://www.packer.io/) builds. Every
running `packer build` gets its own editor tab:

```
┌──────────────────────────┬───────────────────────┐
│ VNC / CONSOLE            │ SERIAL CONSOLE        │
│ the VM's screen, live    │ the VM's serial port, │
│ and interactive (or the  │ followed live         │
│ container's status for   ├───────────────────────┤
│ Docker builds)           │ PACKER OUTPUT         │
│                          │ what `packer build`   │
│                          │ prints                │
└──────────────────────────┴───────────────────────┘
```

plus the build's **stage** (creating → boot command → waiting for SSH → provisioning →
shutting down / post-processing → finished or failed) as a colored indicator on the tab, in the
sidebar and in the `packer-buddy` CLI, which lets an LLM (or you) in a terminal list builds,
open their tabs and read their consoles.

Nothing about your environment is built in: builds are found from the `packer build` processes
on the machine the extension runs on, and remote hypervisors are reached with the connection
settings those processes already have (or with the extension's settings).

## Builders

| Builder | Left pane | Serial console | Packer output and stage |
| --- | --- | --- | --- |
| **QEMU** (`qemu`) | noVNC, through websockify (started for you) | the `-serial file:<path>` log, if the template sets one in `qemuargs` | yes |
| **Proxmox** (`proxmox-iso`, `proxmox-clone`) | the VM's console, proxied through this machine | `serial0`, recorded through the Proxmox API (if the template sets `serials = ["socket"]`) | yes |
| **vSphere / ESXi** (`vsphere-iso`, `vsphere-clone`) | the VM's WebMKS console, proxied through this machine | (none) | yes |
| **Docker** (`docker`) | the container: image, status, CPU, memory, I/O and its processes, plus *Open shell* | (none) | yes |
| **VMware desktop** (`vmware-iso`) and any other builder | (none) | (none) | yes |

Notes:

- `vmware-iso` cannot build on ESXi since version 2 of the VMware plugin; use `vsphere-iso`
  pointed at the ESXi host (or vCenter) instead.
- **Proxmox and vSphere support has been tested differently.** Proxmox has been tested against
  Proxmox VE 9 builds. vSphere has been tested against
  [vcsim](https://github.com/vmware/govmomi/tree/main/vcsim) (login, finding the VM, power
  state) but not against a real vCenter/ESXi, and the console (WebMKS tickets) not at all;
  see [vSphere checklist](#vsphere-checklist).

## Install

Needs Node in the editor (bundled with code-server/VS Code), and for QEMU and the proxied
consoles, `websockify` and noVNC (`apt install websockify novnc`).

```sh
npm install
npm run deploy      # builds dist/packer-buddy.vsix and installs it into code-server
```

then reload the editor window. For desktop VS Code, install the `.vsix` with
`code --install-extension dist/packer-buddy.vsix`.

### Building with Nix

`nix build` builds the extension into `result/packer-buddy-<version>.vsix` (dependencies come
from `package-lock.json`; every script's syntax is checked on the way, and `nix flake check`
runs the same build).

A CI workflow can run the same build for every push to `main`, upload the `.vsix` as an
artifact, and, for a `v*` tag, set the extension's version from the tag and attach the `.vsix`
to a release:

```sh
git tag v1.2.0 && git push origin v1.2.0
```

## Using it

- **Sidebar** (Packer Buddy icon in the activity bar): collapsible **Current** and
  **Completed** sections, grouped by builder. Current builds show their stage; click to open.
  Completed builds show ✓ finished / ✕ failed / ⊘ ended and how long ago; hover for when they
  finished, how long they took, their template and Packer output file; click to reopen their tab
  or their Packer output; ✕ removes one, the section's clear-all button removes all. The list
  is kept across reloads.
- **Badge**: the number of running builds, on the Packer Buddy icon in the activity bar
  (`packerBuddy.showBadge`).
- **Status bar**: the number of running builds; click to pick one.
- **A build's tab**: each pane has a colored header with its source and actions (*Reconnect*,
  *Pop out* into a browser tab, *Open file*, *Open shell*). Click the Serial or Packer header to
  fold it; ⤢ maximizes a pane; the buttons at the top show or hide panes; drag the dividers to
  resize. **Auto width** sizes the console column to the VM's screen. The template path in the
  top bar opens the template's `.pkr.hcl`.

### From a terminal (and for LLMs)

```sh
packer-buddy list                       # running builds: stage, console, serial log, Packer output
packer-buddy open ubuntu-24 --wait 300  # wait for the build to start, then open its tab
packer-buddy open --all
packer-buddy log ubuntu-24 -n 60        # end of the serial console as plain text
packer-buddy log ubuntu-24 --packer     # end of Packer's output
packer-buddy close --all
packer-buddy terminal --name "Packer: ubuntu-24" -- ./build.sh ubuntu-24   # run in a new, named editor terminal
```

`open` keeps focus in the terminal and prints the console URL. `terminal` is useful from VS Code tasks: a task
runs only once at a time and its terminal is named after the task, so a task can hand a build to
`packer-buddy terminal` and finish immediately, letting several builds run side by side. Names can be any unique part of a
build's name. `--json` gives machine-readable output.

`packer-buddy` is on `PATH` in terminals opened after the extension starts, and linked at
`~/.local/bin/packer-buddy`. It talks to the editor window it runs in (or the most recent one).

A snippet for an LLM's instructions:

> After starting `packer build` in the background, run `packer-buddy open <build> --wait 300`
> to open a tab with the build's console, serial output and Packer output for the user. Use
> `packer-buddy list` to see the build's stage and `packer-buddy log <build> -n 80` to read
> its serial console as plain text. Don't start websockify yourself.

### Agent skill

The extension ships a skill (`skills/packer-buddy/SKILL.md`) that tells coding agents what the CLI does and
how to read a build. Agents don't look inside an extension, so install it into the project:

```sh
packer-buddy skill install              # ./.claude/skills/packer-buddy/SKILL.md
packer-buddy skill install --agents     # ./.agents/skills/packer-buddy/SKILL.md
packer-buddy skill install --dir <dir>  # <dir>/packer-buddy/SKILL.md
packer-buddy skill                      # just print it
```

or run **Packer Buddy: Install Agent Skill into Workspace** from the command palette. Commit the installed file and
run the command again after updating the extension. Project-specific skills (how *your* repository builds
templates) belong in the project; they can simply tell the agent to use the `packer-buddy` skill for watching builds.

### Standalone ESXi

`vmware-iso` builds with `remote_type = "esx5"` are shown as ESXi builds when the `packer build` process has
the host's settings (`ESXI_HOST`, `ESXI_USERNAME`, `ESXI_PASSWORD`, `ESXI_INSECURE_SKIP_TLS_VERIFY`, or the
`VSPHERE_*` equivalents, as environment variables or `-var`s named like `esxi_host`). The console is the VM's WebMKS
console, the same as for vSphere.

For the serial console, give the VM a file-backed serial port whose file already exists when the VM powers on
(ESXi leaves the port disconnected otherwise), and make the guest use it (`console=ttyS0`):

```hcl
vmx_data = {
  "serial0.present"        = "TRUE"
  "serial0.startConnected" = "TRUE"
  "serial0.fileType"       = "file"
  "serial0.fileName"       = "[datastore1] packer_cache/<vm name>-serial.log"
}
```

The extension follows `packer_cache/<vm name>-serial.log` on the VM's datastore through the host's datastore
file browser, so create that file empty before `packer build` (for example with `curl -T /dev/null` against
`https://<host>/folder/packer_cache/<vm name>-serial.log?dcPath=ha-datacenter&dsName=<datastore>`).

## How builds are found and named

Every `packer build` process is a build. Its builder comes from the plugin it starts
(`packer-plugin-qemu`, `-proxmox`, `-vsphere`, `-docker`, …), its template from the path
given to `packer build`.

Builds are named from their template folder (the name is what tabs, the sidebar and the CLI use):

- `packerBuddy.templateRoot` picks the part of the path that names it: the path below a folder
  with that name (`auto`: the nearest `src`, `templates` or `packer`, else the git repository
  root, else the last three folders).
- `packerBuddy.buildNameStyle`: `path` joins the parts with `-`
  (`proxmox/linux/ubuntu/24.04/base` → `proxmox-linux-ubuntu-24-04-base`); `prefixed` treats the
  first two parts as a prefix (`proxmox-linux_ubuntu-24-04-base`), and the rest is the short name.

**Remote builders find the build VM by this name**: set the template's `vm_name` to the build's
name or its short name (the last three parts, or the part after `_` with `prefixed`).

## Connection settings for remote builders

Each setting is looked up in this order:

1. the `packer build` process: `-var name=…` on its command line, `PKR_VAR_name`, then its
   environment;
2. the extension setting;
3. the editor's environment.

| | Packer variable / environment | Extension setting | Editor environment |
| --- | --- | --- | --- |
| Proxmox URL | `proxmox_url` / `PROXMOX_URL` | `packerBuddy.proxmox.url` | `PROXMOX_URL` |
| Proxmox token ID | `proxmox_username` / `PROXMOX_USERNAME` | `packerBuddy.proxmox.username` | `PROXMOX_USERNAME` |
| Proxmox token secret | `proxmox_token` / `PROXMOX_TOKEN` | `packerBuddy.proxmox.token` | `PROXMOX_TOKEN` |
| Proxmox self-signed cert | `proxmox_insecure_skip_tls_verify` | `packerBuddy.proxmox.insecure` | `PROXMOX_INSECURE_SKIP_TLS_VERIFY` |
| vSphere server | `vsphere_server`, `vcenter_server` / `VSPHERE_SERVER`, `GOVC_URL` | `packerBuddy.vsphere.server` | `VSPHERE_SERVER` |
| vSphere user | `vsphere_username`, `vcenter_username` / `VSPHERE_USERNAME`, `GOVC_USERNAME` | `packerBuddy.vsphere.username` | `VSPHERE_USERNAME` |
| vSphere password | `vsphere_password`, `vcenter_password` / `VSPHERE_PASSWORD`, `GOVC_PASSWORD` | `packerBuddy.vsphere.password` | `VSPHERE_PASSWORD` |
| vSphere self-signed cert | `vsphere_insecure`, `insecure_connection` / `VSPHERE_INSECURE`, `GOVC_INSECURE` | `packerBuddy.vsphere.insecure` | `VSPHERE_INSECURE` |

Tokens and passwords in settings are stored in plain text; prefer the environment.

The Proxmox token needs `VM.Audit` and `VM.Console` on the build VM; vSphere users need to read
the inventory and `VirtualMachine.Interact.ConsoleInteract`.

**Consoles are proxied**: the extension serves noVNC on a local port (reached through
code-server's port proxy or `$VSCODE_PROXY_URI`, so e.g. Coder's subdomain proxy) and bridges
each connection to the hypervisor, so the browser only needs to reach the editor. For Proxmox it
opens the VM's vncwebsocket with the API token and answers Proxmox's VNC ticket challenge; for
vSphere it connects to a WebMKS ticket URL on the ESXi host running the VM (which this machine
must be able to reach).

### vSphere checklist

When a vCenter or ESXi host is available, check:

1. `packer-buddy list` shows the build as `vSphere/ESXi` and finds its VM (`vm_name` must match
   the build name, see above).
2. The console pane connects. If it doesn't, **Packer Buddy: Show Extension Log** shows the
   WebMKS error; the ticket host may need to be reachable, or the subprotocol (`binary`) may
   need changing in `src/consoleproxy.js`.
3. The stage moves through creating → typing boot command → waiting for IP/SSH → provisioning →
   finishing (the rules in `src/stages.js` come from the vsphere plugin's messages).

## Build stages

| Color | Stage | Packer prints, e.g. |
| --- | --- | --- |
| grey | Creating VM | `Retrieving ISO`, `Creating virtual machine`, `Starting VM`, `Waiting 10s for boot` |
| red | Typing boot commands | `Typing the boot command over VNC`, `Typing boot command` |
| yellow | Waiting for IP / SSH / WinRM | `Waiting for IP`, `Waiting for SSH to become available` |
| green | Provisioning | `Connected to SSH!`, `Provisioning with ...` |
| blue | Shutting down / Converting to template / Committing image / Post-processing | `Gracefully halting`, `Stopping VM`, `Converting VM to template`, `Committing the container`, post-processor output |
| ✓ / ✕ | Finished / Failed | `Build '…' finished` / `errored` |

Stages come from Packer's output, read from wherever it goes: a file Packer writes to
(`> build.log`, or an LLM tool's output file), a file it pipes into (`| tee build.log`), a
`packer build` command run in an editor terminal (through shell integration), or
`PACKER_LOG_PATH`. Without any of those (a build in tmux or over SSH), QEMU builds estimate the
stage from Packer's connections to the VM (marked *est.*).

Builds started under another group with `sg` (`sg kvm -c "packer build ."`) are hidden from
other processes by Linux: they get a tab but no Packer output or stage.

Docker builds run the `docker` CLI, through `sg docker` when the editor was started before the
user joined the `docker` group.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `packerBuddy.templateRoot` | `auto` | Folder above the templates, for naming builds |
| `packerBuddy.buildNameStyle` | `path` | `path` or `prefixed` |
| `packerBuddy.proxmox.*`, `packerBuddy.vsphere.*` | | Connection settings (see above) |
| `packerBuddy.showBadge` | `true` | Running-build count on the activity bar icon |
| `packerBuddy.autoOpen` | `false` | Open a tab when a build starts |
| `packerBuddy.openBeside` | `false` | Open tabs beside the active editor |
| `packerBuddy.vncResize` | `scale` | noVNC resize mode: `scale`, `remote` or `off` |
| `packerBuddy.requirePacker` | `true` | Only VMs started by Packer (off: every `qemu-system-*`) |
| `packerBuddy.backlogKiB` | `2048` | How much of an existing log a new tab loads |
| `packerBuddy.scrollback` | `20000` | Lines kept in each console pane |
| `packerBuddy.pollIntervalMs` | `2000` | How often to look for builds |
| `packerBuddy.packerCommandPattern` | `\bpacker\b…\bbuild\b` | Terminal commands captured as Packer output |
| `packerBuddy.websockifyPath` | `websockify` | websockify executable |
| `packerBuddy.novncPath` | (auto) | noVNC folder; `$NOVNC_PATH`, else the usual install locations |
| `packerBuddy.proxyUriTemplate` | | Override for `$VSCODE_PROXY_URI` (a URL with `{{port}}`) |
| `packerBuddy.installCliSymlink` | `true` | Keep `~/.local/bin/packer-buddy` linked to the CLI |

## Layout

| Path | |
| --- | --- |
| `package.json` | Manifest: commands, sidebar, settings |
| `src/extension.js` | Activation, discovery loop, commands, sidebar, status bar, CLI requests |
| `src/discovery.js` | `/proc` scanning: builds, their builder, QEMU VMs, containers, Packer's output (shared with the CLI) |
| `src/stages.js` | Build stage from Packer's output or connections |
| `src/panel.js`, `media/panel.*` | A build's tab |
| `src/websockify.js`, `src/vncsize.js` | noVNC for local QEMU VMs; their screen size |
| `src/consoleproxy.js`, `src/vncauth.js` | Proxied Proxmox / vSphere consoles; VNC password auth (DES) |
| `src/proxmox.js`, `src/vsphere.js`, `src/docker.js` | Proxmox API, vSphere SOAP API, Docker CLI |
| `src/tail.js`, `src/terminals.js` | Following log files; capturing terminal commands |
| `src/history.js` | Completed builds |
| `src/ipc.js`, `bin/packer-buddy*` | The CLI and its socket |
