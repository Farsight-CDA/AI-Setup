import { readdir, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { parseSlnx, type SolutionFolder } from './slnx.ts';

export interface Solution {
	file: string;
	name: string;
	root: SolutionFolder;
}

const skippedDirectories = new Set(['node_modules', 'bin', 'obj']);

/** Looks for `.slnx` files in the repository root, then one directory level below it. */
export async function findSolutionFiles(root: string): Promise<string[]> {
	const topLevel = await readdir(root, { withFileTypes: true }).catch(() => []);
	const solutionsIn = (directory: string, entries: typeof topLevel) =>
		entries
			.filter((entry) => entry.isFile() && entry.name.endsWith('.slnx'))
			.map((entry) => path.join(directory, entry.name));

	const direct = solutionsIn(root, topLevel);
	if (direct.length > 0) {
		return direct.sort();
	}

	const nested = await Promise.all(
		topLevel
			.filter(
				(entry) =>
					entry.isDirectory() && !entry.name.startsWith('.') && !skippedDirectories.has(entry.name)
			)
			.map(async (entry) => {
				const directory = path.join(root, entry.name);
				return solutionsIn(directory, await readdir(directory, { withFileTypes: true }).catch(() => []));
			})
	);
	return nested.flat().sort();
}

export async function loadSolutions(root: string): Promise<Solution[]> {
	const files = await findSolutionFiles(root);
	const solutions = await Promise.all(
		files.map(async (file) => {
			try {
				return { file, name: path.basename(file, '.slnx'), root: parseSlnx(await readFile(file, 'utf8')) };
			} catch {
				return undefined;
			}
		})
	);
	return solutions.filter((solution) => solution !== undefined);
}
