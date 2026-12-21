# Ensemble Remote - SSH

Built-in multi-host SSH remote resolver extension for [Ensemble](https://github.com/Sotdo/ensemble).

It reads host aliases from `~/.ssh/config`, launches or reuses Ensemble's own `server-main.js` over SSH (`BatchMode=yes`), forwards the remote port over an SSH tunnel, and supports remote port forwarding tunnels.

## Usage

1. Click the remote indicator in the bottom-left corner of Ensemble (or run **Ensemble SSH: Connect to Host...** from the Command Palette).
2. Select a host from `~/.ssh/config` or enter `user@host`.
3. Use **Ensemble SSH: Restart Remote Server** or **Ensemble SSH: Show Log** while connected.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `ensembleRemoteSsh.defaultServerCommand` | `""` | Default command that starts Ensemble's `server-main.js` on remote hosts. Falls back to `testresolver.sshServerCommand` when unset. |
| `ensembleRemoteSsh.hosts` | `{}` | Per-host overrides keyed by SSH host or alias (`{ serverCommand?: string, trusted?: boolean }`). |
| `ensembleRemoteSsh.trusted` | `true` | Report remote SSH workspaces as trusted so Agent Sessions worktree switches stay in-place without reloading. |

## Build & Package

This extension uses the proposed VS Code APIs `resolvers` and `tunnels`, so it is bundled with `esbuild` and packaged with a zero-dependency script instead of `vsce`:

```bash
pnpm install
pnpm test
pnpm run package
```

The output VSIX is written to `ensemble-remote-ssh-<version>.vsix`.

---

## 中文说明

[Ensemble](https://github.com/Sotdo/ensemble) 的内置多主机 SSH 远程解析插件。自动读取 `~/.ssh/config` 中的主机别名，通过 `ssh -o BatchMode=yes` 启动或复用远端 `server-main.js`，并建立本地端口转发与隧道支持。

### 常用配置

- `ensembleRemoteSsh.defaultServerCommand`：远端启动 `server-main.js` 的默认命令（未设置时回退到 `testresolver.sshServerCommand`）。
- `ensembleRemoteSsh.hosts`：按主机名或 SSH 别名覆盖配置（`{ serverCommand?: string, trusted?: boolean }`）。
- `ensembleRemoteSsh.trusted`：默认将远端 SSH 工作区标记为受信任。

### 构建与打包

```bash
pnpm install
pnpm test
pnpm run package
```
