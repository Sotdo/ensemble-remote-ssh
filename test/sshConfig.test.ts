import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
	decodeAuthorityHost,
	encodeAuthority,
	parseSshConfigHosts,
	resolveServerCommand,
	sanitizeHostKey,
	shellQuote,
} from '../src/sshConfig.ts';

describe('sshConfig', () => {
	it('round-trips host authority encoding', () => {
		const authority = encodeAuthority(' dev@example.com ');
		assert.equal(authority, 'ensemble-ssh+dev%40example.com');
		assert.equal(decodeAuthorityHost(authority), 'dev@example.com');
	});

	it('rejects invalid authorities', () => {
		assert.equal(decodeAuthorityHost('other+host'), undefined);
		assert.equal(decodeAuthorityHost('ensemble-ssh+'), undefined);
		assert.equal(decodeAuthorityHost('ensemble-ssh+%E0%A4%A'), undefined);
	});

	it('sanitizes host keys for paths and pgrep', () => {
		assert.equal(sanitizeHostKey('user@192.168.1.2:2222'), 'user_192.168.1.2_2222');
	});

	it('parses concrete hosts from SSH config and ignores wildcards/negations/comments', () => {
		const config = `
# global defaults
Host *
  ServerAliveInterval 30

Host lab-gpu gpu01 !gpu-old web-* dev-? # inline comment
  User alice

Host lab-gpu
  Port 2222
`;
		assert.deepEqual(parseSshConfigHosts(config), ['lab-gpu', 'gpu01']);
	});

	it('quotes POSIX shell arguments safely', () => {
		assert.equal(shellQuote("it's a test"), `'it'\\''s a test'`);
	});

	it('resolves server command by precedence', () => {
		const options = {
			hostOverrides: {
				'lab-gpu': { serverCommand: ' /opt/ensemble/server ' },
			},
			defaultServerCommand: ' /usr/local/bin/server ',
			legacyTestResolverCommand: ' /legacy/server ',
		};
		assert.equal(resolveServerCommand('lab-gpu', options), '/opt/ensemble/server');
		assert.equal(resolveServerCommand('other', options), '/usr/local/bin/server');
		assert.equal(resolveServerCommand('other', { legacyTestResolverCommand: '/legacy/server' }), '/legacy/server');
		assert.match(resolveServerCommand('other', {}), /out\/server-main\.js/);
	});
});
