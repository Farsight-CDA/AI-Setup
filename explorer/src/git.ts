import { execFile } from 'node:child_process';
import { IgnoreIndex } from './ignoreIndex.ts';

function git(cwd: string, args: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			'git',
			// No index writes, and no repository-configured fsmonitor command: these calls also run
			// in repositories that are only listed, not opened.
			['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args],
			{
				cwd,
				encoding: 'utf8',
				maxBuffer: 64 * 1024 * 1024,
				timeout: 15_000,
				env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }
			},
			(error, stdout) => (error ? reject(error) : resolve(stdout))
		);
	});
}

/** Returns an empty index when `cwd` is not inside a git repository. */
export async function readIgnored(cwd: string): Promise<IgnoreIndex> {
	try {
		return IgnoreIndex.parse(
			await git(cwd, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'])
		);
	} catch {
		return new IgnoreIndex([]);
	}
}

export interface ChangeCounts {
	/** Files with changes in the index. */
	staged: number;
	/** Files with changes in the working tree that are not staged, including untracked files. */
	unstaged: number;
}

/**
 * Files with uncommitted changes (not ignored), or `undefined` if git fails. A file staged and
 * then edited again counts on both sides.
 */
export async function countChanges(cwd: string): Promise<ChangeCounts | undefined> {
	try {
		return parseStatus(
			await git(cwd, [
				'status',
				'--porcelain=v1',
				'-z',
				'--no-renames',
				// Lists each untracked file, not just its new directory, so the count matches files.
				'--untracked-files=all',
				'--ignore-submodules=dirty'
			])
		);
	} catch {
		return undefined;
	}
}

/** Counts `git status --porcelain=v1 -z --no-renames` entries: `XY path`, X index, Y worktree. */
export function parseStatus(output: string): ChangeCounts {
	const counts: ChangeCounts = { staged: 0, unstaged: 0 };
	for (const entry of output.split('\0')) {
		if (entry.length < 3) {
			continue;
		}
		if (entry.startsWith('??')) {
			counts.unstaged++;
			continue;
		}
		if (entry[0] !== ' ') {
			counts.staged++;
		}
		if (entry[1] !== ' ') {
			counts.unstaged++;
		}
	}
	return counts;
}

/**
 * Number of commits reachable from `HEAD` that are on no remote-tracking branch, or `undefined` if
 * git fails or the repository has no remote. Unlike ahead-of-upstream, this also counts commits on
 * branches that were never pushed. Remote-tracking branches are as of the last fetch.
 */
export async function countUnpushed(cwd: string): Promise<number | undefined> {
	try {
		const count = Number.parseInt(await git(cwd, ['rev-list', '--count', 'HEAD', '--not', '--remotes']), 10);
		if (!Number.isFinite(count)) {
			return undefined;
		}
		// Without remotes every commit counts as unpushed, which says nothing.
		if (count > 0 && (await git(cwd, ['remote'])).trim() === '') {
			return undefined;
		}
		return count;
	} catch {
		return undefined;
	}
}

/**
 * Number of commits on the current branch's upstream that `HEAD` does not have, as of the last
 * fetch, or `undefined` if git fails or there is no upstream.
 */
export async function countIncoming(cwd: string): Promise<number | undefined> {
	try {
		const count = Number.parseInt(await git(cwd, ['rev-list', '--count', 'HEAD..@{upstream}']), 10);
		return Number.isFinite(count) ? count : undefined;
	} catch {
		return undefined;
	}
}
