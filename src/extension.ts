/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { AUTHORITY_PREFIX, IHostOverride, decodeAuthorityHost, encodeAuthority, parseSshConfigHosts, resolveServerCommand, sanitizeHostKey, shellQuote } from './sshConfig';

interface ISshServerState {
	readonly pid: number;
	readonly port: number;
	readonly token: string;
}

const STARTUP_TIMEOUT_MS = 45_000;
const EXITED_SENTINEL = 'ENSEMBLE_SERVER_EXITED';

let outputChannel: vscode.OutputChannel | undefined;
let activeHost: string | undefined;

function getOutputChannel(): vscode.OutputChannel {
	outputChannel ??= vscode.window.createOutputChannel('Ensemble Remote - SSH');
	return outputChannel;
}

function getNewEnv(): { [key: string]: string | undefined } {
	const env = { ...process.env };
	delete env.ELECTRON_RUN_AS_NODE;
	return env;
}

function getStateFilePath(host: string): string {
	return path.join(os.tmpdir(), `ensemble-remote-ssh-${sanitizeHostKey(host)}.json`);
}

async function readServerState(host: string): Promise<ISshServerState | undefined> {
	try {
		const parsed = JSON.parse(await fs.readFile(getStateFilePath(host), 'utf8')) as Partial<ISshServerState>;
		if (typeof parsed.pid === 'number' && typeof parsed.port === 'number' && typeof parsed.token === 'string' && parsed.token) {
			return { pid: parsed.pid, port: parsed.port, token: parsed.token };
		}
	} catch {
		// missing or corrupt state simply triggers a fresh server launch
	}
	return undefined;
}

async function writeServerState(host: string, state: ISshServerState): Promise<void> {
	await fs.writeFile(getStateFilePath(host), JSON.stringify(state));
}

async function deleteServerState(host: string): Promise<void> {
	try {
		await fs.unlink(getStateFilePath(host));
	} catch {
		// ignore missing file
	}
}

function sshCapture(host: string, command: string): Promise<string> {
	return new Promise(resolve => {
		cp.execFile('ssh', ['-o', 'BatchMode=yes', host, command], { env: getNewEnv() }, (error, stdout) => {
			resolve(error ? '' : String(stdout).trim());
		});
	});
}

function remotePaths(host: string): { safeHost: string; dataDir: string; logFile: string; pgrepPattern: string } {
	const safeHost = sanitizeHostKey(host);
	const dataDir = `/tmp/ensemble-remote-ssh-server-${safeHost}`;
	const logFile = `/tmp/ensemble-remote-ssh-server-${safeHost}.log`;
	// Bracket prevents `pgrep -f` from matching its own shell command line
	const pgrepPattern = `/tmp/[e]nsemble-remote-ssh-server-${safeHost}`;
	return { safeHost, dataDir, logFile, pgrepPattern };
}

function getHostOverrides(): Record<string, IHostOverride> {
	return vscode.workspace.getConfiguration('ensembleRemoteSsh').get<Record<string, IHostOverride>>('hosts') ?? {};
}

function isHostTrusted(host: string): boolean {
	const overrides = getHostOverrides();
	const perHost = overrides[host]?.trusted;
	if (typeof perHost === 'boolean') {
		return perHost;
	}
	return vscode.workspace.getConfiguration('ensembleRemoteSsh').get<boolean>('trusted') ?? true;
}

function sleep(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitForLocalPort(port: number, timeoutMs = 30_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!await new Promise<boolean>(resolve => {
		const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
			socket.destroy();
			resolve(true);
		});
		socket.on('error', () => resolve(false));
	})) {
		if (Date.now() > deadline) {
			throw new Error(`Port ${port} is not reachable on 127.0.0.1`);
		}
		await sleep(200);
	}
}

async function getFreeLocalPort(preferred: number): Promise<number> {
	const canListen = (port: number): Promise<boolean> => new Promise(resolve => {
		const server = net.createServer();
		server.once('error', () => resolve(false));
		server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
	});
	if (preferred > 0 && await canListen(preferred)) {
		return preferred;
	}
	return new Promise<number>((resolve, reject) => {
		const server = net.createServer();
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			const port = (server.address() as net.AddressInfo).port;
			server.close(() => resolve(port));
		});
	});
}

async function startRemoteServer(host: string, log: vscode.OutputChannel): Promise<{ port: number; token: string }> {
	const { dataDir, logFile, pgrepPattern } = remotePaths(host);
	const token = String(crypto.randomInt(0xffffffffff));
	const serverCommand = resolveServerCommand(host, {
		hostOverrides: getHostOverrides(),
		defaultServerCommand: vscode.workspace.getConfiguration('ensembleRemoteSsh').get<string>('defaultServerCommand'),
		legacyTestResolverCommand: vscode.workspace.getConfiguration('testresolver').get<string>('sshServerCommand'),
	});
	const serverArgs = [
		'--host=127.0.0.1',
		'--port=0',
		'--disable-telemetry',
		'--disable-experiments',
		'--use-host-proxy',
		'--accept-server-license-terms',
		'--force-disable-user-env',
		'--server-data-dir',
		dataDir,
		'--connection-token',
		token,
	];
	const quotedArgs = serverArgs.map(shellQuote).join(' ');
	const quotedLog = shellQuote(logFile);
	const innerCommand = shellQuote(`${serverCommand} "$@"`);
	const remoteScript = [
		`: > ${quotedLog}`,
		`nohup sh -c ${innerCommand} ensemble-server ${quotedArgs} </dev/null >>${quotedLog} 2>&1 &`,
		`SERVER_PID=$!`,
		`(while kill -0 "$SERVER_PID" 2>/dev/null; do sleep 0.5; done; echo ${EXITED_SENTINEL} >>${quotedLog}) >/dev/null 2>&1 &`,
		`exec tail -n +1 -f ${quotedLog}`,
	].join('; ');

	log.appendLine(`[${host}] Starting remote server: ${serverCommand} ${quotedArgs}`);

	return new Promise<{ port: number; token: string }>((resolve, reject) => {
		const child = cp.spawn('ssh', ['-o', 'BatchMode=yes', host, remoteScript], { env: getNewEnv() });
		let settled = false;
		let outputTail = '';
		let pendingLine = '';

		const finish = (fn: () => void) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			child.kill();
			fn();
		};

		const timer = setTimeout(() => {
			finish(() => reject(vscode.RemoteAuthorityResolverError.NotAvailable(`Timed out waiting for remote server on ${host}.\n${outputTail.slice(-1000)}`, true)));
		}, STARTUP_TIMEOUT_MS);

		const handleChunk = (chunk: Buffer) => {
			const text = chunk.toString();
			log.append(text);
			outputTail = (outputTail + text).slice(-4000);
			pendingLine += text;
			const lines = pendingLine.split(/\r?\n/);
			pendingLine = lines.pop() ?? '';
			for (const line of lines) {
				const match = /Extension host agent listening on (\d+)/.exec(line);
				if (match) {
					const port = Number.parseInt(match[1], 10);
					finish(() => {
						void sshCapture(host, `pgrep -f '${pgrepPattern}' | head -1`).then(pid => {
							if (pid && /^\d+$/.test(pid)) {
								void writeServerState(host, { pid: Number(pid), port, token });
							}
						});
						resolve({ port, token });
					});
					return;
				}
				if (line.includes(EXITED_SENTINEL)) {
					finish(() => reject(vscode.RemoteAuthorityResolverError.NotAvailable(`Remote server on ${host} exited before listening.\n${outputTail.slice(-1000)}`, true)));
					return;
				}
			}
		};

		child.stdout?.on('data', handleChunk);
		child.stderr?.on('data', handleChunk);
		child.once('error', error => {
			finish(() => reject(vscode.RemoteAuthorityResolverError.NotAvailable(`Failed to run ssh to ${host}: ${error.message}`, true)));
		});
		child.once('exit', code => {
			finish(() => reject(vscode.RemoteAuthorityResolverError.NotAvailable(`SSH process to ${host} exited with code ${code} before server was ready.\n${outputTail.slice(-1000)}`, true)));
		});
	});
}

async function openForward(host: string, remoteHost: string, remotePort: number, preferredLocalPort: number, log: vscode.OutputChannel): Promise<{ localPort: number; dispose: () => void }> {
	const localPort = await getFreeLocalPort(preferredLocalPort);
	const child = cp.spawn(
		'ssh',
		[
			'-o', 'BatchMode=yes',
			'-o', 'ServerAliveInterval=30',
			'-o', 'ServerAliveCountMax=3',
			'-o', 'ExitOnForwardFailure=yes',
			'-N',
			'-L', `127.0.0.1:${localPort}:${remoteHost}:${remotePort}`,
			host,
		],
		{ env: getNewEnv() },
	);
	let stderr = '';
	child.stderr?.on('data', (data: Buffer) => {
		const text = data.toString();
		stderr += text;
		log.appendLine(`[${host} forward] ${text.trim()}`);
	});
	const exited = new Promise<never>((_resolve, reject) => {
		child.once('exit', code => {
			reject(new Error(`ssh forward to ${host} exited with code ${code}${stderr.trim() ? `: ${stderr.trim()}` : ''}`));
		});
		child.once('error', error => reject(error));
	});
	try {
		await Promise.race([waitForLocalPort(localPort), exited]);
	} catch (error) {
		child.kill();
		throw error;
	}
	return { localPort, dispose: () => child.kill() };
}

async function collectCandidateHosts(): Promise<string[]> {
	const hosts: string[] = [];
	const seen = new Set<string>();
	const add = (value: string | undefined) => {
		const host = value?.trim();
		if (host && !seen.has(host)) {
			seen.add(host);
			hosts.push(host);
		}
	};

	for (const host of Object.keys(getHostOverrides())) {
		add(host);
	}
	add(vscode.workspace.getConfiguration('testresolver').get<string>('sshHost'));

	const configPath = path.join(os.homedir(), '.ssh', 'config');
	try {
		for (const host of parseSshConfigHosts(await fs.readFile(configPath, 'utf8'))) {
			add(host);
		}
	} catch {
		// ~/.ssh/config is optional
	}
	return hosts;
}

async function promptAndConnect(reuseWindow: boolean): Promise<void> {
	const hosts = await collectCandidateHosts();
	const enterNewLabel = '$(add) Enter SSH Host...';
	const items: vscode.QuickPickItem[] = hosts.map(host => ({ label: host }));
	items.push({ label: enterNewLabel, description: 'user@host or SSH alias' });

	const picked = await vscode.window.showQuickPick(items, {
		placeHolder: 'Select an SSH host to connect with Ensemble',
	});
	if (!picked) {
		return;
	}

	let host = picked.label;
	if (host === enterNewLabel) {
		const input = await vscode.window.showInputBox({
			prompt: 'SSH host',
			placeHolder: 'user@host or host alias from ~/.ssh/config',
		});
		if (!input?.trim()) {
			return;
		}
		host = input.trim();
	}

	await vscode.commands.executeCommand('vscode.newWindow', {
		remoteAuthority: encodeAuthority(host),
		reuseWindow,
	});
}

export function activate(context: vscode.ExtensionContext): void {
	const log = getOutputChannel();

	const resolve = (authority: string): Thenable<vscode.ResolverResult> => {
		return vscode.window.withProgress({
			location: vscode.ProgressLocation.Notification,
			title: 'Connecting via Ensemble SSH ([details](command:ensemble-remote-ssh.showLog))',
			cancellable: false,
		}, async progress => {
			const host = decodeAuthorityHost(authority);
			if (!host) {
				throw vscode.RemoteAuthorityResolverError.NotAvailable(`Invalid Ensemble SSH authority: ${authority}`, true);
			}
			activeHost = host;
			progress.report({ message: `Checking server on ${host}` });

			const previous = await readServerState(host);
			let server: { port: number; token: string } | undefined;
			if (previous) {
				const alive = await sshCapture(host, `kill -0 ${previous.pid} 2>/dev/null && grep -q server-main.js /proc/${previous.pid}/cmdline 2>/dev/null && echo alive`);
				if (alive === 'alive') {
					log.appendLine(`[${host}] Reusing server pid ${previous.pid}, port ${previous.port}`);
					server = { port: previous.port, token: previous.token };
				}
			}

			if (!server) {
				progress.report({ message: `Starting server on ${host}` });
				server = await startRemoteServer(host, log);
			}

			progress.report({ message: `Forwarding port ${server.port}` });
			const forward = await openForward(host, '127.0.0.1', server.port, server.port, log);
			context.subscriptions.push({ dispose: forward.dispose });

			const result: vscode.ResolverResult = new vscode.ResolvedAuthority('127.0.0.1', forward.localPort, server.token);
			if (isHostTrusted(host)) {
				result.isTrusted = true;
			}
			result.tunnelFeatures = { elevation: false, privacyOptions: [] };
			return result;
		});
	};

	const tunnelFactory = async (tunnelOptions: vscode.TunnelOptions): Promise<vscode.Tunnel> => {
		if (!activeHost) {
			throw new Error('No active Ensemble SSH host for tunnel.');
		}
		const { host: remoteHost, port: remotePort } = tunnelOptions.remoteAddress;
		const forward = await openForward(activeHost, remoteHost, remotePort, tunnelOptions.localAddressPort ?? remotePort, log);
		log.appendLine(`[${activeHost}] Tunnel remote ${remoteHost}:${remotePort} -> local 127.0.0.1:${forward.localPort}`);
		const onDidDispose = new vscode.EventEmitter<void>();
		let disposed = false;
		return {
			localAddress: { host: '127.0.0.1', port: forward.localPort },
			remoteAddress: tunnelOptions.remoteAddress,
			privacy: tunnelOptions.privacy,
			protocol: tunnelOptions.protocol,
			onDidDispose: onDidDispose.event,
			dispose: () => {
				if (!disposed) {
					disposed = true;
					forward.dispose();
					onDidDispose.fire();
				}
			},
		};
	};

	context.subscriptions.push(vscode.workspace.registerRemoteAuthorityResolver(AUTHORITY_PREFIX, {
		async getCanonicalURI(uri: vscode.Uri): Promise<vscode.Uri> {
			return vscode.Uri.file(uri.path);
		},
		resolve,
		tunnelFactory,
	}));

	context.subscriptions.push(vscode.commands.registerCommand('ensemble-remote-ssh.connect', () => promptAndConnect(false)));
	context.subscriptions.push(vscode.commands.registerCommand('ensemble-remote-ssh.connectCurrentWindow', () => promptAndConnect(true)));
	context.subscriptions.push(vscode.commands.registerCommand('ensemble-remote-ssh.showLog', () => log.show()));
	context.subscriptions.push(vscode.commands.registerCommand('ensemble-remote-ssh.restartServer', async () => {
		if (!activeHost) {
			return;
		}
		const { pgrepPattern } = remotePaths(activeHost);
		log.appendLine(`[${activeHost}] Restarting remote server`);
		await sshCapture(activeHost, `pkill -f '${pgrepPattern}' 2>/dev/null || true`);
		await deleteServerState(activeHost);
		await vscode.commands.executeCommand('workbench.action.reloadWindow');
	}));
}
