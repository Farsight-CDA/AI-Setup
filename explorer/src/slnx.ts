export interface SolutionItem {
	kind: 'project' | 'file';
	/** Path relative to the solution file's directory, `/`-separated. */
	path: string;
}

export interface SolutionFolder {
	name: string;
	folders: SolutionFolder[];
	items: SolutionItem[];
}

const commentPattern = /<!--[\s\S]*?-->/g;
// Quoted attribute values may contain `>`.
const tagPattern = /<(\/?)(Folder|Project|File)\b((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
const attributePattern = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

const entities: Record<string, string> = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'"
};

/**
 * Parses the parts of an `.slnx` file needed for display: solution folders, projects and files.
 * Folder names in `.slnx` are absolute (`/src/modules/`), so nesting is derived from the name.
 */
export function parseSlnx(xml: string): SolutionFolder {
	const root: SolutionFolder = { name: '', folders: [], items: [] };
	const stack: SolutionFolder[] = [];

	for (const match of xml.replace(commentPattern, '').matchAll(tagPattern)) {
		const [, closing, tag, rawAttributes, selfClosing] = match;

		if (closing) {
			if (tag === 'Folder') {
				stack.pop();
			}
			continue;
		}

		const attributes = parseAttributes(rawAttributes);

		if (tag === 'Folder') {
			const folder = getOrCreateFolder(root, attributes.get('Name') ?? '');
			if (!selfClosing) {
				stack.push(folder);
			}
			continue;
		}

		const itemPath = attributes.get('Path');
		if (!itemPath) {
			continue;
		}

		const parent = stack.at(-1) ?? root;
		parent.items.push({
			kind: tag === 'Project' ? 'project' : 'file',
			path: itemPath.replaceAll('\\', '/')
		});
	}

	return root;
}

export function countProjects(folder: SolutionFolder): number {
	return folder.folders.reduce(
		(count, child) => count + countProjects(child),
		folder.items.filter((item) => item.kind === 'project').length
	);
}

function getOrCreateFolder(root: SolutionFolder, name: string): SolutionFolder {
	let current = root;
	for (const segment of name.split('/').filter((part) => part.length > 0)) {
		let next = current.folders.find((folder) => folder.name === segment);
		if (!next) {
			next = { name: segment, folders: [], items: [] };
			current.folders.push(next);
		}
		current = next;
	}
	return current;
}

function parseAttributes(raw: string): Map<string, string> {
	const attributes = new Map<string, string>();
	for (const [, name, doubleQuoted, singleQuoted] of raw.matchAll(attributePattern)) {
		attributes.set(name, decodeEntities(doubleQuoted ?? singleQuoted ?? ''));
	}
	return attributes;
}

function decodeEntities(value: string): string {
	return value.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (entity, body: string) => {
		if (body.startsWith('#x') || body.startsWith('#X')) {
			return String.fromCodePoint(Number.parseInt(body.slice(2), 16));
		}
		if (body.startsWith('#')) {
			return String.fromCodePoint(Number.parseInt(body.slice(1), 10));
		}
		return entities[body] ?? entity;
	});
}
