import { cp, mkdir } from 'node:fs/promises';
import { basename } from 'node:path';
import * as esbuild from 'esbuild';

const watch = process.argv.includes('--watch');

const common = {
	bundle: true,
	minify: !watch,
	sourcemap: true,
	logLevel: 'info'
};

const contexts = await Promise.all([
	esbuild.context({
		...common,
		entryPoints: ['src/extension.ts'],
		platform: 'node',
		format: 'cjs',
		target: 'node20',
		external: ['vscode'],
		outfile: 'dist/extension.js'
	}),
	esbuild.context({
		...common,
		entryPoints: ['src/picker/client.ts'],
		platform: 'browser',
		format: 'iife',
		target: 'es2022',
		outfile: 'dist/picker.js'
	})
]);

await mkdir('dist/codicons', { recursive: true });
for (const file of ['dist/codicon.css', 'dist/codicon.ttf', 'LICENSE', 'LICENSE-CODE']) {
	await cp(`node_modules/@vscode/codicons/${file}`, `dist/codicons/${basename(file)}`);
}

if (watch) {
	await Promise.all(contexts.map((context) => context.watch()));
} else {
	await Promise.all(contexts.map((context) => context.rebuild()));
	await Promise.all(contexts.map((context) => context.dispose()));
}
