import * as esbuild from 'esbuild';

await esbuild.build({
	entryPoints: ['src/extension.ts'],
	bundle: true,
	platform: 'node',
	format: 'cjs',
	external: ['vscode'],
	sourcemap: true,
	target: 'node20',
	outfile: 'dist/extension.js',
});
