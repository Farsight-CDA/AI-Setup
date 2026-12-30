import { readdir, readFile } from 'node:fs/promises';
import * as path from 'node:path';

export interface Repo {
	owner: string;
	name: string;
	path: string;
	/** The repository's git directory; differs from `<path>/.git` for worktrees and submodules. */
	gitDir: string;
	/** Directory holding refs shared by all worktrees; `gitDir` except for linked worktrees. */
	commonDir: string;
	/** Current branch, or the short commit hash for a detached HEAD. */
	branch?: string;
	/** Absolute path of the repository's icon, if one was found. */
	icon?: string;
}

export interface Owner {
	name: string;
	repos: Repo[];
}

const compareNames = (a: string, b: string) =>
	a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true });

/** Directories searched for an icon, in order. */
const iconDirectories = ['', 'resources', 'img', 'images', 'assets', '.github'];
/** File names accepted as icon, in order of preference. */
const iconNames = ['icon.svg', 'icon.png', 'logo.svg', 'logo.png'];

/**
 * Finds `<root>/<owner>/<repo>` directories that contain a `.git` entry, including their current
 * branch and icon. Reads files only; no git process is started.
 */
export async function discoverRepos(root: string): Promise<Owner[]> {
	const owners = await Promise.all(
		(await listDirectories(root)).map(async (owner): Promise<Owner> => {
			const names = await listDirectories(path.join(root, owner));
			const repos = await Promise.all(names.map((name) => readRepo(owner, name, path.join(root, owner, name))));
			return {
				name: owner,
				repos: repos.filter((repo) => repo !== undefined).sort((a, b) => compareNames(a.name, b.name))
			};
		})
	);
	return owners.filter((owner) => owner.repos.length > 0).sort((a, b) => compareNames(a.name, b.name));
}

async function readRepo(owner: string, name: string, repoPath: string): Promise<Repo | undefined> {
	const gitDir = await resolveGitDir(repoPath);
	if (!gitDir) {
		return undefined;
	}
	const [head, commonDir, icon] = await Promise.all([
		readFile(path.join(gitDir, 'HEAD'), 'utf8').catch(() => ''),
		readFile(path.join(gitDir, 'commondir'), 'utf8').then(
			(content) => path.resolve(gitDir, content.trim()),
			() => gitDir
		),
		findIcon(repoPath)
	]);
	return { owner, name, path: repoPath, gitDir, commonDir, branch: parseHead(head), icon };
}

/** `.git` is a directory for normal clones and a `gitdir:` file for worktrees and submodules. */
async function resolveGitDir(repoPath: string): Promise<string | undefined> {
	const dotGit = path.join(repoPath, '.git');
	try {
		const content = await readFile(dotGit, 'utf8');
		const match = /^gitdir:\s*(.+)$/m.exec(content);
		return match ? path.resolve(repoPath, match[1].trim()) : undefined;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EISDIR' ? dotGit : undefined;
	}
}

export function parseHead(content: string): string | undefined {
	const head = content.trim();
	if (head.startsWith('ref:')) {
		return head.slice('ref:'.length).trim().replace(/^refs\/heads\//, '');
	}
	return /^[0-9a-f]{7,}$/i.test(head) ? head.slice(0, 7) : undefined;
}

async function findIcon(repoPath: string): Promise<string | undefined> {
	for (const directory of iconDirectories) {
		const files = await readdir(path.join(repoPath, directory)).catch(() => []);
		const byLowerName = new Map(files.map((file) => [file.toLowerCase(), file]));
		for (const candidate of iconNames) {
			const file = byLowerName.get(candidate);
			if (file) {
				return path.join(repoPath, directory, file);
			}
		}
	}
	return undefined;
}

async function listDirectories(directory: string): Promise<string[]> {
	try {
		const entries = await readdir(directory, { withFileTypes: true });
		return entries
			.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
			.map((entry) => entry.name);
	} catch {
		return [];
	}
}
