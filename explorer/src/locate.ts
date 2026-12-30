import * as path from 'node:path';
import type { Node } from './explorer.ts';

/** `exact`: the node shows the file; `inside`: the file may be among its descendants. */
export type Match = 'exact' | 'inside' | 'none';

/** Whether `target` is strictly below `directory`. */
export function isWithin(directory: string, target: string): boolean {
	const relative = path.relative(directory, target);
	return (
		relative !== '' &&
		relative !== '..' &&
		!relative.startsWith(`..${path.sep}`) &&
		!path.isAbsolute(relative)
	);
}

/**
 * How a node relates to the file at `target`. Solutions and solution folders are not tied to a
 * directory, so any of them may contain it; the search descends into all of them.
 */
export function matchNode(node: Node, target: string): Match {
	switch (node.kind) {
		case 'entry':
			if (node.entry.path === target) {
				return 'exact';
			}
			return node.entry.isDirectory && isWithin(node.entry.path, target) ? 'inside' : 'none';
		case 'solution':
			return node.solution.file === target ? 'exact' : 'inside';
		case 'solutionFolder':
			return 'inside';
		case 'project':
			if (node.file === target) {
				return 'exact';
			}
			return isWithin(node.dir, target) ? 'inside' : 'none';
		case 'solutionFile':
			return node.file === target ? 'exact' : 'none';
		case 'message':
			return 'none';
	}
}
