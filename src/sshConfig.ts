/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

export const AUTHORITY_PREFIX = 'ensemble-ssh';

const DEFAULT_SERVER_COMMAND = 'cd $HOME/vscode && VSCODE_DEV=1 NODE_ENV=development node out/server-main.js --extensions-dir $HOME/.vscode-oss/extensions';

export interface IHostOverride {
	readonly serverCommand?: string;
	readonly trusted?: boolean;
}

export interface IServerCommandOptions {
	readonly hostOverrides?: Record<string, IHostOverride>;
	readonly defaultServerCommand?: string;
	readonly legacyTestResolverCommand?: string;
}

/** Encodes an SSH host or alias as a `vscode-remote` authority. */
export function encodeAuthority(host: string): string {
	return `${AUTHORITY_PREFIX}+${encodeURIComponent(host.trim())}`;
}

/** Extracts the SSH host or alias from an `ensemble-ssh+<host>` authority. */
export function decodeAuthorityHost(authority: string): string | undefined {
	const prefix = `${AUTHORITY_PREFIX}+`;
	if (!authority.startsWith(prefix)) {
		return undefined;
	}
	const encoded = authority.slice(prefix.length);
	if (!encoded) {
		return undefined;
	}
	try {
		const decoded = decodeURIComponent(encoded).trim();
		return decoded || undefined;
	} catch {
		return undefined;
	}
}

/** Produces a filesystem- and pgrep-safe identifier for an SSH host. */
export function sanitizeHostKey(host: string): string {
	return host.replace(/[^\w.-]/g, '_');
}

/** Extracts concrete host aliases from an OpenSSH config file, omitting wildcards and negated entries. */
export function parseSshConfigHosts(content: string): string[] {
	const hosts: string[] = [];
	const seen = new Set<string>();
	for (const rawLine of content.split(/\r?\n/)) {
		const line = rawLine.split('#', 1)[0].trim();
		if (!line) {
			continue;
		}
		const match = /^host\s+(.+)$/i.exec(line);
		if (!match) {
			continue;
		}
		for (const token of match[1].split(/\s+/)) {
			if (!token || token.startsWith('!') || token.includes('*') || token.includes('?')) {
				continue;
			}
			if (!seen.has(token)) {
				seen.add(token);
				hosts.push(token);
			}
		}
	}
	return hosts;
}

/** Quotes a string safely for POSIX single-quoted shell arguments. */
export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Resolves the remote server startup command for `host` by precedence. */
export function resolveServerCommand(host: string, options: IServerCommandOptions): string {
	const perHost = options.hostOverrides?.[host]?.serverCommand?.trim();
	if (perHost) {
		return perHost;
	}
	const defaultCommand = options.defaultServerCommand?.trim();
	if (defaultCommand) {
		return defaultCommand;
	}
	const legacyCommand = options.legacyTestResolverCommand?.trim();
	if (legacyCommand) {
		return legacyCommand;
	}
	return DEFAULT_SERVER_COMMAND;
}
