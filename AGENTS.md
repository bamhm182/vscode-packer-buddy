# Packer Buddy

A VS Code / code-server extension that gives every running `packer build` its own editor tab:
the VM's console (noVNC, or a proxied Proxmox / vSphere console), the serial console, Packer's
own output, and a colored build **stage**. A bundled CLI (`packer-buddy`) lets an agent list
builds, open tabs and read consoles. `README.md` is the user-facing documentation; read it first.

The extension is called "Packer Buddy" everywhere: extension id `packer-buddy`, commands and settings
`packerBuddy.*`, CLI `packer-buddy`, environment variables `PACKER_BUDDY_*`.

The README opens with an AI-authorship disclaimer (modelled on the one in
`github.com/bamhm182/ansiblaster`). Keep it, and keep its bullets true when behaviour changes.

## Publishing

This project is published at `github.com/bamhm182/vscode-packer-buddy`, one-way, from `main`.
Only the CI configuration directory is left out of what is published, so everything else in the
repository, including commit messages, is public: never put hostnames, internal URLs, addresses,
credentials or other details of the maintainer's own environment in it. Examples use
`example.com`-style placeholders. Never rewrite `main`'s history (no rebase, amend or force
push): people pull the published repository.

Releases are `v*` tags on `main` (for example `v1.3.0`); a tag publishes a GitHub release with the
built `.vsix`. Never move or delete a tag once it is pushed.

## Layout

| Path | Purpose |
| --- | --- |
| `package.json` | Manifest: commands, sidebar, settings (`packerBuddy.*`) |
| `src/extension.js` | Activation, discovery loop, commands, sidebar, status bar, CLI requests |
| `src/discovery.js` | `/proc` scanning for builds, builders, QEMU VMs, containers, Packer output |
| `src/stages.js` | Build stage from Packer's output or connections |
| `src/templates.js`, `src/templatesview.js` | Templates under the configured roots (`packerBuddy.templates.*`); the sidebar's Templates view. `templates.js` has no VS Code imports, so the CLI can use it |
| `src/config.js`, `src/runs.js`, `bin/packer-buddy-run.js` | Build settings (`packerBuddy.build.*`, `.packer-buddy.json`); the registry of builds Packer Buddy started (per-user state dir, no VS Code imports); the detached supervisor that runs one. The supervisor must keep working with the editor closed |
| `src/panel.js`, `media/panel.*` | A build's tab (webview) |
| `src/websockify.js`, `src/vncsize.js` | noVNC for local QEMU VMs |
| `src/consoleproxy.js`, `src/vncauth.js` | Proxied Proxmox / vSphere consoles |
| `src/proxmox.js`, `src/vsphere.js`, `src/docker.js` | Hypervisor and container APIs |
| `src/tail.js`, `src/terminals.js`, `src/history.js` | Log following, terminal capture, completed builds |
| `src/ipc.js`, `bin/packer-buddy*` | The CLI and its socket |
| `flake.nix` | `nix build` produces the `.vsix`; `nix flake check` runs the same build |

## Working on it

- Plain Node, no bundler or TypeScript. `npm run check` syntax-checks every script.
- `npm run deploy` builds `dist/packer-buddy.vsix` and installs it into code-server; reload the
  window afterwards. `dist/`, `node_modules/` and `*.vsix` are git-ignored.
- Nothing environment-specific belongs in the source: hosts, credentials and paths come from the
  `packer build` process, extension settings or the editor's environment.
- Nothing may assume how a user's template folders are organised: a template is a folder with the
  marker file, and its place in a list is its path below a configured root, nothing more.
- Keep the README accurate when behaviour or settings change.
