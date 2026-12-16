---
name: packer-buddy
description: Watch and inspect running Packer builds through the Packer Buddy editor extension, using the `packer-buddy` CLI. Use after starting `packer build` (or when asked to watch, monitor, debug or find out why a build is stuck): list builds and their stage, open the build's console tab, and read the serial console and Packer's output as plain text.
allowed-tools: Bash(packer-buddy *)
---

Packer Buddy is an editor (code-server / VS Code) extension that gives every running `packer build` its own tab: the VM's console, the serial console, Packer's output and a colored build **stage**. The `packer-buddy` CLI exposes the same information to you from a terminal. Run `packer-buddy help` for the exact options of the installed version.

## Commands

| Command | Does |
| --- | --- |
| `packer-buddy build [<template>] [--follow] [--no-open]` | Start a template's build, detached (it survives the editor closing), and have the editor open its tab. `<template>` is a path or the template's path below a template root; omitted, the template at or above the current directory. `--follow` streams the output and exits with the build's exit code |
| `packer-buddy validate [<template>]` | `packer init` and `packer validate` in the foreground; the exit code is the result |
| `packer-buddy stop [<run or template>]` | Ctrl+C a build Packer Buddy started, so Packer cancels and deletes its VM (a second `stop` makes it quit at once) |
| `packer-buddy runs [--json]` | Builds Packer Buddy started, running or finished, with their output files |
| `packer-buddy list [--json]` | Running builds: name, builder kind, stage, the VM it found, serial log and Packer output files, tab state |
| `packer-buddy open [<name>] [--all] [--wait <s>] [--focus]` | Open the build's tab. With `--wait` it waits for the build to start first. Focus stays in the terminal unless `--focus` is given |
| `packer-buddy log <name> [-n <lines>] [--packer] [--raw]` | End of the serial console (ANSI removed), or with `--packer` Packer's output |
| `packer-buddy close [<name>] [--all]` | Close build tabs |
| `packer-buddy terminal --name <title> [--cwd <dir>] -- <command...>` | Run a command in a new, named editor terminal |

`<name>` is the build's full name or any unique part of it; it may be left out when exactly one build is running. Use `--json` when you need to parse the output.

## Typical flow

1. Start the build with `packer-buddy build <template>`. It returns at once and the build keeps running on its own; use `--follow` only when you want to wait for it in that command. (For a `packer build` you started yourself in the background, run `packer-buddy open <build> --wait 300` to open its tab.)
2. The editor opens the tab as soon as Packer starts, if one is reachable; `list`, `log`, `runs` and `stop` work without one.
3. While it runs, check the stage with `packer-buddy list` and read output with `packer-buddy log <build> -n 80` and `packer-buddy log <build> --packer -n 80`. Do not poll in a tight loop; every 30 to 60 seconds is plenty, or wait for the background command to finish.
4. Give the user the console link that `open` / `list` print when they want to watch it themselves.

## What the stages mean

The stage is read from Packer's own output when it is available (`list` marks it "estimated" when it is inferred from network connections instead): *Creating VM*, *Typing boot commands*, *Waiting for SSH* (or IP / WinRM), *Provisioning via SSH*, *Shutting down* (also converting to a template, committing, post-processing), *Finished* or *Failed*. A long *Typing boot commands* or *Waiting for SSH* stage means the installer is stuck or the VM never got an address; look at the serial console and the VM's screen before giving up, and quote what you saw.

## Builder kinds

`list` reports a `kind`, which decides what is available:

- **qemu** (libvirt-style local VMs): VNC console through a local websockify + noVNC; the serial console is a log file, so `log <build>` works.
- **proxmox**: the console is proxied through the extension with the build's API token; the serial console (`serial0`) is recorded through the Proxmox API and shown in the tab. `log` reads Packer's output only (`--packer`).
- **vsphere** (vSphere/ESXi): `vsphere-iso`, or `vmware-iso` against a remote ESXi host (`remote_type = "esx5"`), where the extension finds the VM through the host's API and proxies its WebMKS console. A standalone ESXi serial console works if the template's VM has a file-backed serial port whose file exists before power-on (see the README); it is shown in the tab, not through `log`.
- **docker**: the container's status and an "Open shell" action; no serial console.
- **vmware** (Workstation/Fusion) and **other**: stage and Packer's output only.

`log --packer` only works when Packer's output goes to a file (for example a `tee` to a build log); when it goes to a terminal that the extension captured, read it in the tab instead.

## Rules

- Never kill a build or the extension's helper processes with `pkill -f` / `pgrep -f`. Stop a build with `packer-buddy stop` (or, for one you started yourself, your harness's own tool) so Packer can delete its VM.
- Do not start websockify or noVNC yourself; the extension manages them.
- Report what the console and Packer's output actually say. Do not guess at causes from the stage alone.
