import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Node } from '../src/explorer.ts';
import { isWithin, matchNode } from '../src/locate.ts';

const entry = (entryPath: string, isDirectory: boolean): Node => ({
	kind: 'entry',
	id: entryPath,
	entry: { name: entryPath.split('/').at(-1) ?? '', path: entryPath, isDirectory }
});

test('isWithin only accepts strict descendants', () => {
	assert.equal(isWithin('/repo/src', '/repo/src/a.ts'), true);
	assert.equal(isWithin('/repo/src', '/repo/src/deep/a.ts'), true);
	assert.equal(isWithin('/repo/src', '/repo/src'), false);
	assert.equal(isWithin('/repo/src', '/repo/srcx/a.ts'), false);
	assert.equal(isWithin('/repo/src', '/repo/a.ts'), false);
	assert.equal(isWithin('/repo', '/repo/..hidden'), true);
});

test('matchNode follows directories in the file tree', () => {
	assert.equal(matchNode(entry('/repo/src', true), '/repo/src/a.ts'), 'inside');
	assert.equal(matchNode(entry('/repo/src', true), '/repo/src'), 'exact');
	assert.equal(matchNode(entry('/repo/srcx', true), '/repo/src/a.ts'), 'none');
	assert.equal(matchNode(entry('/repo/src/a.ts', false), '/repo/src/a.ts'), 'exact');
	assert.equal(matchNode(entry('/repo/src/a.ts', false), '/repo/src/a.ts/b'), 'none');
});

test('matchNode searches solutions, folders and projects', () => {
	const solution: Node = {
		kind: 'solution',
		id: 's',
		solution: { file: '/repo/App.slnx', name: 'App', root: { name: '', folders: [], items: [] } }
	};
	const folder: Node = {
		kind: 'solutionFolder',
		id: 'd',
		folder: { name: 'src', folders: [], items: [] },
		solutionDir: '/repo'
	};
	const project: Node = {
		kind: 'project',
		id: 'p',
		name: 'Core',
		file: '/repo/src/Core/Core.csproj',
		dir: '/repo/src/Core'
	};
	const solutionFile: Node = { kind: 'solutionFile', id: 'f', file: '/repo/.editorconfig' };

	assert.equal(matchNode(solution, '/repo/App.slnx'), 'exact');
	assert.equal(matchNode(solution, '/repo/README.md'), 'inside');
	assert.equal(matchNode(folder, '/repo/README.md'), 'inside');
	assert.equal(matchNode(project, '/repo/src/Core/Core.csproj'), 'exact');
	assert.equal(matchNode(project, '/repo/src/Core/Services/A.cs'), 'inside');
	assert.equal(matchNode(project, '/repo/src/CoreTests/A.cs'), 'none');
	assert.equal(matchNode(solutionFile, '/repo/.editorconfig'), 'exact');
	assert.equal(matchNode(solutionFile, '/repo/README.md'), 'none');
	assert.equal(matchNode({ kind: 'message', id: 'm', label: '' }, '/repo/a'), 'none');
});
