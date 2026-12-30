import { watch, type FSWatcher } from 'node:fs';
import * as path from 'node:path';
import type { Repo } from './repos.ts';

/** Git writes several files per operation (lock, rename, reflog); one recount after they settle. */
const settleDelayMs = 300;
/** Files directly in the git directory whose change can change the status counts. */
const gitDirFiles = new Set(['HEAD', 'index', 'packed-refs']);

/**
 * Calls `onChange` with the repository path after git changes refs, `HEAD` or the index of a
 * repository: commits, checkouts, staging, pushes and fetches (both update remote-tracking
 * branches). Working tree edits are not seen; they do not touch the git directory.
 */
export class GitWatcher {
	private readonly watchers: FSWatcher[] = [];
	private readonly timers = new Map<string, NodeJS.Timeout>();

	public constructor(
		repos: readonly Repo[],
		private readonly onChange: (repoPath: string) => void
	) {
		for (const repo of repos) {
			this.watch(repo.gitDir, false, repo.path, (file) => gitDirFiles.has(file));
			this.watch(path.join(repo.commonDir, 'refs'), true, repo.path, () => true);
			if (repo.commonDir !== repo.gitDir) {
				// Linked worktrees: branches packed by `git pack-refs` are shared.
				this.watch(repo.commonDir, false, repo.path, (file) => file === 'packed-refs');
			}
		}
	}

	public dispose(): void {
		for (const watcher of this.watchers) {
			watcher.close();
		}
		this.watchers.length = 0;
		for (const timer of this.timers.values()) {
			clearTimeout(timer);
		}
		this.timers.clear();
	}

	private watch(directory: string, recursive: boolean, repoPath: string, relevant: (file: string) => boolean): void {
		try {
			const watcher = watch(directory, { recursive, persistent: false }, (_event, file) => {
				// `file` can be missing on some platforms; recount then rather than miss a change.
				if (file === null || relevant(file.toString())) {
					this.schedule(repoPath);
				}
			});
			// E.g. the directory was deleted; the next listing starts new watchers.
			watcher.on('error', () => watcher.close());
			this.watchers.push(watcher);
		} catch {
			// Missing directory or no watches left: the counts update the next time the list is shown.
		}
	}

	private schedule(repoPath: string): void {
		clearTimeout(this.timers.get(repoPath));
		this.timers.set(
			repoPath,
			setTimeout(() => {
				this.timers.delete(repoPath);
				this.onChange(repoPath);
			}, settleDelayMs)
		);
	}
}
