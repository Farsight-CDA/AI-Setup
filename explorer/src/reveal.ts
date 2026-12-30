import { existsSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { nodeUri, type Explorer, type Located, type Node } from './explorer.ts';
import { isWithin } from './locate.ts';

/** Stored as a string so further modes (e.g. collapsing everything else on reveal) can be added. */
export type FollowMode = 'off' | 'reveal';

const followKey = 'follow';
const followDelayMs = 100;
const showIgnoredAction = 'Show Ignored Files';

/**
 * Reveals files in the Devbox tree: on request, and in follow mode whenever the active editor
 * changes. Follow mode is quiet: files the tree does not show are skipped without messages or
 * view switches, and the tree never takes focus or is opened by it.
 */
export class Revealer implements vscode.Disposable {
	private follow: FollowMode;
	private followTimer?: NodeJS.Timeout;
	private followForced = false;
	private readonly disposables: vscode.Disposable[];

	public constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly explorer: Explorer,
		private readonly view: vscode.TreeView<Node>
	) {
		this.follow = context.globalState.get<FollowMode>(followKey, 'off');
		void vscode.commands.executeCommand('setContext', 'devboxExplorer.follow', this.follow);

		this.disposables = [
			vscode.window.onDidChangeActiveTextEditor(() => this.scheduleFollow(false)),
			vscode.window.tabGroups.onDidChangeTabs(() => this.scheduleFollow(false)),
			vscode.window.tabGroups.onDidChangeTabGroups(() => this.scheduleFollow(false)),
			// The tree is rebuilt in these cases, so the previous selection says nothing.
			view.onDidChangeVisibility((event) => event.visible && this.scheduleFollow(true)),
			explorer.onDidChangeMode(() => this.scheduleFollow(true))
		];
	}

	public dispose(): void {
		clearTimeout(this.followTimer);
		vscode.Disposable.from(...this.disposables).dispose();
	}

	public async setFollow(mode: FollowMode): Promise<void> {
		this.follow = mode;
		await this.context.globalState.update(followKey, mode);
		await vscode.commands.executeCommand('setContext', 'devboxExplorer.follow', mode);
		this.scheduleFollow(true);
	}

	/**
	 * `arg` is what menus pass: a URI from the editor tab menu, a resource state from the Source
	 * Control view. Without one, the active editor's file is revealed.
	 */
	public async reveal(arg?: unknown): Promise<void> {
		const uri = asUri(arg);
		const target = uri ? uriPath(uri) : activePath();
		if (!target) {
			void vscode.window.showInformationMessage('There is no file to reveal.');
			return;
		}
		const name = path.basename(target);
		const current = this.explorer.current;
		if (!current || !isWithin(current.root, target)) {
			void vscode.window.showInformationMessage(
				current ? `'${name}' is not in ${current.name}.` : 'No repository is open.'
			);
			return;
		}

		if (this.explorer.showingPicker) {
			await this.explorer.showRepo();
		}
		let located: Located = await this.explorer.locate(target);
		if (located.kind === 'ignored') {
			const choice = await vscode.window.showInformationMessage(
				`'${name}' is git-ignored and hidden.`,
				showIgnoredAction
			);
			if (choice !== showIgnoredAction) {
				return;
			}
			await this.explorer.setHideIgnored(false);
			located = await this.explorer.locate(target);
		}
		// Files outside every project, and hidden project parts such as bin/ and obj/.
		if (located.kind === 'notInTree' && this.explorer.currentMode === 'solution') {
			await this.explorer.showFiles();
			located = await this.explorer.locate(target);
		}

		switch (located.kind) {
			case 'found':
				await this.show(located.node);
				return;
			case 'notInTree':
				void vscode.window.showInformationMessage(
					existsSync(target) ? `'${name}' is not shown in the tree.` : `'${name}' no longer exists.`
				);
				if (located.closest) {
					await this.show(located.closest);
				}
				return;
			default:
				return;
		}
	}

	private async show(node: Node): Promise<void> {
		// Makes sure the tree is visible after a switch away from the repository list, in whichever
		// container the user put it.
		await vscode.commands.executeCommand('devboxExplorer.tree.focus');
		await this.view.reveal(node, { select: true, focus: true, expand: false });
	}

	// ---- Follow mode ---------------------------------------------------------------------------

	/** Opening several editors at once (e.g. all changes) only reveals the one that ends up active. */
	private scheduleFollow(force: boolean): void {
		if (this.follow === 'off') {
			return;
		}
		this.followForced ||= force;
		clearTimeout(this.followTimer);
		this.followTimer = setTimeout(() => {
			const forced = this.followForced;
			this.followForced = false;
			void this.syncFollow(forced).catch(() => undefined);
		}, followDelayMs);
	}

	/** `force` reveals even if the file looks selected already. */
	private async syncFollow(force: boolean): Promise<void> {
		// Revealing would open a hidden view.
		if (this.follow === 'off' || !this.view.visible || this.explorer.showingPicker) {
			return;
		}
		const target = activePath();
		// Clicking a file in the tree makes it active; it is selected already.
		if (!target || (!force && this.selectedPath() === target)) {
			return;
		}
		const located = await this.explorer.locate(target);
		// The active editor or the view may have changed during the search.
		if (located.kind !== 'found' || activePath() !== target || !this.view.visible) {
			return;
		}
		await this.view.reveal(located.node, { select: true, focus: false, expand: false });
	}

	private selectedPath(): string | undefined {
		const selected = this.view.selection[0];
		return selected ? nodeUri(selected)?.fsPath : undefined;
	}
}

/**
 * The focused text editor first, which is the focused side of a diff or the focused file of a
 * multi-file diff; then the active tab, which also covers images and custom editors.
 */
function activePath(): string | undefined {
	const fromEditor = uriPath(vscode.window.activeTextEditor?.document.uri);
	if (fromEditor) {
		return fromEditor;
	}
	const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
	if (input instanceof vscode.TabInputTextDiff || input instanceof vscode.TabInputNotebookDiff) {
		return uriPath(input.modified);
	}
	if (
		input instanceof vscode.TabInputText ||
		input instanceof vscode.TabInputCustom ||
		input instanceof vscode.TabInputNotebook
	) {
		return uriPath(input.uri);
	}
	return undefined;
}

/**
 * The file a URI shows. The git extension's `git:` URIs (diff sides at a revision or in the index)
 * carry the file's path in their JSON query.
 */
function uriPath(uri: vscode.Uri | undefined): string | undefined {
	switch (uri?.scheme) {
		case 'file':
			return uri.fsPath;
		case 'git':
			try {
				const query: unknown = JSON.parse(uri.query);
				if (query && typeof query === 'object' && 'path' in query && typeof query.path === 'string') {
					return query.path;
				}
			} catch {
				// Fall through to the URI's own path.
			}
			return uri.fsPath;
		default:
			return undefined;
	}
}

/** A URI, or an object with a `resourceUri` such as an SCM resource state. */
function asUri(arg: unknown): vscode.Uri | undefined {
	if (arg instanceof vscode.Uri) {
		return arg;
	}
	if (arg && typeof arg === 'object' && 'resourceUri' in arg && arg.resourceUri instanceof vscode.Uri) {
		return arg.resourceUri;
	}
	return undefined;
}
