import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { hue, initials } from '../badge.ts';
import { configuredRoot } from '../config.ts';
import { countChanges, countIncoming, countUnpushed } from '../git.ts';
import { GitWatcher } from '../gitWatch.ts';
import { discoverRepos, type Owner } from '../repos.ts';
import type { ClientMessage, HostMessage, MirrorView, PickerState, RepoStatus } from './protocol.ts';

export interface PickerHost {
	current?: string;
	recent(): string[];
	open(repoPath: string, newWindow: boolean): Promise<void>;
	/** Leaves the picker for the open repository's tree. */
	close(): Thenable<unknown>;
}

/** Repositories whose git status is collected concurrently. */
const statusConcurrency = 6;
/** Batches statuses that finish close together into one message. */
const statusFlushDelayMs = 40;

export class PickerView implements vscode.WebviewViewProvider {
	public static readonly id = 'devboxExplorer.picker';

	private view?: vscode.WebviewView;
	private owners?: Promise<Owner[]>;
	/** Incremented per state post, so statuses of an outdated listing are dropped. */
	private generation = 0;
	/** The quick pick's view while it is open; re-sent when the webview is (re)created. */
	private mirrored?: MirrorView;
	/** Whether the webview script is running and receives messages. */
	private ready = false;
	/** Focus asked for before the webview was ready. */
	private focusPending = false;
	/** The next state post uses `owners` as set by `useDiscovery` instead of discovering again. */
	private reuseOwners = false;
	/** Recounts a repository's status after git changes it, while the list is visible. */
	private gitWatcher?: GitWatcher;
	/** Latest status read started per repository, so a slower, older read cannot overwrite it. */
	private readonly statusReads = new Map<string, number>();
	private statusReadCount = 0;

	public constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly host: PickerHost
	) {}

	/** Repository discovery is a few directory and file reads, so it is redone whenever the picker is shown. */
	public discover(fresh = false): Promise<Owner[]> {
		if (fresh || !this.owners) {
			this.owners = discoverRepos(configuredRoot());
		}
		return this.owners;
	}

	/** Lists the repositories of `owners`, e.g. the quick pick's, so both show the same list. */
	public useDiscovery(owners: Promise<Owner[]>): void {
		this.owners = owners;
		this.reuseOwners = true;
		if (this.ready) {
			void this.postState(false);
		}
	}

	public resolveWebviewView(view: vscode.WebviewView): void {
		this.view = view;
		this.ready = false;
		view.webview.options = this.webviewOptions();
		view.webview.html = this.html(view.webview);
		view.webview.onDidReceiveMessage((message: ClientMessage) => void this.onMessage(message));
		view.onDidChangeVisibility(() => {
			if (this.view !== view) {
				return;
			}
			if (!view.visible) {
				this.stopWatching();
			} else if (this.ready) {
				// Git may have changed repositories while hidden; a webview that was unloaded meanwhile
				// asks again with `ready`.
				void this.postState(false);
			}
		});
		view.onDidDispose(() => {
			if (this.view === view) {
				this.view = undefined;
				this.ready = false;
				this.stopWatching();
			}
		});
	}

	public async refresh(): Promise<void> {
		await this.postState(true);
	}

	public rootChanged(): void {
		if (this.view) {
			this.view.webview.options = this.webviewOptions();
		}
		void this.postState(true);
	}

	/** Puts the cursor in the filter field, once the webview has loaded if necessary. */
	public focus(): void {
		if (this.ready) {
			this.post({ type: 'focus' });
		} else {
			this.focusPending = true;
		}
	}

	/** Shows what the repository quick pick shows; `undefined` once it has closed. */
	public mirror(view: MirrorView | undefined): void {
		this.mirrored = view;
		// The quick pick has the focus; the webview must not take it when it loads.
		this.focusPending = false;
		this.post({ type: 'mirror', view });
	}

	/** Opens a repository the picker listed; other paths are ignored. */
	public async open(repoPath: unknown, newWindow: boolean): Promise<void> {
		const listed = await this.listedPath(repoPath);
		if (listed) {
			await this.host.open(listed, newWindow);
		}
	}

	/** Returns `repoPath` if the picker lists it. */
	public async listedPath(repoPath: unknown): Promise<string | undefined> {
		const owners = await this.discover();
		return owners.flatMap((owner) => owner.repos).find((repo) => repo.path === repoPath)?.path;
	}

	private async onMessage(message: ClientMessage): Promise<void> {
		switch (message.type) {
			case 'ready':
				this.ready = true;
				await this.postState(true);
				if (this.focusPending) {
					this.focusPending = false;
					this.post({ type: 'focus' });
				}
				break;
			case 'open':
				await this.open(message.path, message.newWindow);
				break;
			case 'close':
				if (this.host.current) {
					await this.host.close();
				}
				break;
		}
	}

	private async postState(fresh: boolean): Promise<void> {
		const owners = await this.discover(fresh && !this.reuseOwners);
		this.reuseOwners = false;
		const webview = this.view?.webview;
		if (!webview) {
			return;
		}

		const known = new Set(owners.flatMap((owner) => owner.repos.map((repo) => repo.path)));
		const state: PickerState = {
			root: configuredRoot(),
			current: this.host.current,
			recent: this.host.recent().filter((repoPath) => known.has(repoPath)),
			owners: owners.map((owner) => ({
				name: owner.name,
				repos: owner.repos.map((repo) => ({
					path: repo.path,
					owner: repo.owner,
					name: repo.name,
					branch: repo.branch,
					icon: repo.icon ? webview.asWebviewUri(vscode.Uri.file(repo.icon)).toString() : undefined,
					initials: initials(repo.name),
					hue: hue(repo.name)
				}))
			}))
		};
		this.post({ type: 'state', state });
		if (this.mirrored) {
			this.post({ type: 'mirror', view: this.mirrored });
		}
		const repos = owners.flatMap((owner) => owner.repos);
		this.stopWatching();
		if (this.view?.visible) {
			this.gitWatcher = new GitWatcher(repos, (repoPath) => void this.postRepoStatus(repoPath));
		}
		void this.postStatus(repos.map((repo) => repo.path));
	}

	private stopWatching(): void {
		this.gitWatcher?.dispose();
		this.gitWatcher = undefined;
	}

	/** Recounts one repository, e.g. after a commit, push or fetch, and sends it to the webview. */
	private async postRepoStatus(repoPath: string): Promise<void> {
		const generation = this.generation;
		const status = await this.readStatus(repoPath);
		if (status && generation === this.generation) {
			this.post({ type: 'status', status: { [repoPath]: status } });
		}
	}

	/** `undefined` if git failed or a later read of the same repository was started meanwhile. */
	private async readStatus(repoPath: string): Promise<RepoStatus | undefined> {
		const read = ++this.statusReadCount;
		this.statusReads.set(repoPath, read);
		const [changes, incoming, unpushed] = await Promise.all([
			countChanges(repoPath),
			countIncoming(repoPath),
			countUnpushed(repoPath)
		]);
		if (this.statusReads.get(repoPath) !== read) {
			return undefined;
		}
		this.statusReads.delete(repoPath);
		if (!changes && incoming === undefined && unpushed === undefined) {
			return undefined;
		}
		return { unstaged: changes?.unstaged, staged: changes?.staged, incoming, unpushed };
	}

	/**
	 * Counts unstaged and staged files, incoming and unpushed commits per repository in the
	 * background and streams them to the webview.
	 */
	private async postStatus(repoPaths: string[]): Promise<void> {
		const generation = ++this.generation;
		let pending: Record<string, RepoStatus> = {};
		let flushTimer: NodeJS.Timeout | undefined;
		const flush = () => {
			flushTimer = undefined;
			if (generation === this.generation && Object.keys(pending).length > 0) {
				this.post({ type: 'status', status: pending });
			}
			pending = {};
		};

		const queue = [...repoPaths];
		const worker = async () => {
			for (let repoPath = queue.shift(); repoPath !== undefined; repoPath = queue.shift()) {
				if (generation !== this.generation) {
					return;
				}
				const status = await this.readStatus(repoPath);
				if (status) {
					pending[repoPath] = status;
					flushTimer ??= setTimeout(flush, statusFlushDelayMs);
				}
			}
		};
		await Promise.all(Array.from({ length: statusConcurrency }, worker));
	}

	private post(message: HostMessage): void {
		void this.view?.webview.postMessage(message);
	}

	private webviewOptions(): vscode.WebviewOptions {
		return {
			enableScripts: true,
			localResourceRoots: [
				vscode.Uri.joinPath(this.extensionUri, 'dist'),
				vscode.Uri.joinPath(this.extensionUri, 'media'),
				vscode.Uri.file(configuredRoot())
			]
		};
	}

	private html(webview: vscode.Webview): string {
		const nonce = randomBytes(16).toString('base64');
		const asset = (...segments: string[]) =>
			webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, ...segments)).toString();

		return /* html */ `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource}; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<link rel="stylesheet" href="${asset('dist', 'codicons', 'codicon.css')}">
	<link rel="stylesheet" href="${asset('media', 'picker.css')}">
</head>
<body data-vscode-context='{"preventDefaultContextMenuItems": true}'>
	<label class="search">
		<i class="codicon codicon-search"></i>
		<input id="filter" type="text" placeholder="Filter repositories" spellcheck="false" autocomplete="off" data-vscode-context='{"preventDefaultContextMenuItems": false}'>
	</label>
	<div id="tabs" class="tabs" role="tablist"></div>
	<div class="divider"></div>
	<div id="list" class="list" role="listbox" aria-label="Repositories"></div>
	<script nonce="${nonce}" src="${asset('dist', 'picker.js')}"></script>
</body>
</html>`;
	}
}
