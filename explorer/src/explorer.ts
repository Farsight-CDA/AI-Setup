import * as path from 'node:path';
import * as vscode from 'vscode';
import { DirCache, type Entry } from './dirCache.ts';
import { readIgnored } from './git.ts';
import type { SolutionIcons } from './icons.ts';
import type { IgnoreIndex } from './ignoreIndex.ts';
import { matchNode } from './locate.ts';
import { countProjects, type SolutionFolder } from './slnx.ts';
import { loadSolutions, type Solution } from './solutions.ts';

export type Mode = 'picker' | 'files' | 'solution';

export interface CurrentRepo {
	root: string;
	name: string;
}

export type Node =
	| { kind: 'message'; id: string; label: string }
	| { kind: 'entry'; id: string; entry: Entry }
	| { kind: 'solution'; id: string; solution: Solution }
	| { kind: 'solutionFolder'; id: string; folder: SolutionFolder; solutionDir: string }
	| { kind: 'project'; id: string; name: string; file: string; dir: string }
	| { kind: 'solutionFile'; id: string; file: string };

/**
 * Where a file is shown in the current tree. `ignored`: hidden because it is git-ignored;
 * `notInTree`: not shown otherwise, with the deepest folder or project that would contain it.
 */
export type Located =
	| { kind: 'found'; node: Node }
	| { kind: 'outside' }
	| { kind: 'ignored' }
	| { kind: 'notInTree'; closest?: Node };

/** The file a node stands for, if any. */
export function nodeUri(node: Node): vscode.Uri | undefined {
	switch (node.kind) {
		case 'entry':
			return vscode.Uri.file(node.entry.path);
		case 'solution':
			return vscode.Uri.file(node.solution.file);
		case 'project':
		case 'solutionFile':
			return vscode.Uri.file(node.file);
		default:
			return undefined;
	}
}

const projectOutputDirectories = new Set(['bin', 'obj']);
const viewStateKey = 'view';
const hideIgnoredKey = 'hideIgnored';

export class Explorer implements vscode.TreeDataProvider<Node>, vscode.Disposable {
	private readonly changed = new vscode.EventEmitter<Node | undefined>();
	public readonly onDidChangeTreeData = this.changed.event;
	private readonly modeChanged = new vscode.EventEmitter<Mode>();
	public readonly onDidChangeMode = this.modeChanged.event;

	private mode: Mode = 'picker';
	private hideIgnored: boolean;
	private view?: vscode.TreeView<Node>;
	private readonly ready: Promise<void>;

	private readonly dirs = new DirCache();
	private ignore?: Promise<IgnoreIndex>;
	/** Last resolved index, used synchronously to classify file events. */
	private ignoreSnapshot?: IgnoreIndex;
	private solutions?: Promise<Solution[]>;

	private flushTimer?: NodeJS.Timeout;
	private pending = new PendingChanges();
	/** Parent of every node handed out by `getChildren`, by id; `undefined` for roots. Backs `getParent`. */
	private readonly parents = new Map<string, Node | undefined>();
	private readonly disposables: vscode.Disposable[] = [this.changed, this.modeChanged];

	public constructor(
		private readonly context: vscode.ExtensionContext,
		public readonly current: CurrentRepo | undefined,
		private readonly icons: SolutionIcons
	) {
		this.hideIgnored = context.globalState.get(hideIgnoredKey, true);
		if (current) {
			this.watch(current.root);
		}
		this.ready = this.initialize();
	}

	/**
	 * Listings stay cached when a folder collapses: VS Code keeps showing its children, so the
	 * watcher must still find the listing to know that a refresh is needed.
	 */
	public attach(view: vscode.TreeView<Node>): void {
		this.view = view;
		this.updateTitle();
	}

	public dispose(): void {
		clearTimeout(this.flushTimer);
		vscode.Disposable.from(...this.disposables).dispose();
	}

	// ---- Mode handling -------------------------------------------------------------------------

	public get showingPicker(): boolean {
		return this.mode === 'picker';
	}

	public get currentMode(): Mode {
		return this.mode;
	}

	public async showPicker(): Promise<void> {
		await this.setMode('picker');
	}

	public async showRepo(): Promise<void> {
		await this.setMode(await this.preferredMode());
	}

	public async showFiles(): Promise<void> {
		await this.context.workspaceState.update(viewStateKey, 'files');
		await this.setMode('files');
	}

	public async showSolution(): Promise<void> {
		await this.context.workspaceState.update(viewStateKey, 'solution');
		await this.setMode('solution');
	}

	public async setHideIgnored(hide: boolean): Promise<void> {
		this.hideIgnored = hide;
		this.ignore = undefined;
		this.ignoreSnapshot = undefined;
		await this.context.globalState.update(hideIgnoredKey, hide);
		await vscode.commands.executeCommand('setContext', 'devboxExplorer.hideIgnored', hide);
		this.changed.fire(undefined);
	}

	public async refresh(): Promise<void> {
		this.dirs.clear();
		this.ignore = undefined;
		this.ignoreSnapshot = undefined;
		this.solutions = undefined;
		this.parents.clear();
		await this.syncSolutionContext();
		this.changed.fire(undefined);
	}

	private async initialize(): Promise<void> {
		await Promise.all([
			vscode.commands.executeCommand('setContext', 'devboxExplorer.hasRepo', this.current !== undefined),
			vscode.commands.executeCommand('setContext', 'devboxExplorer.hideIgnored', this.hideIgnored)
		]);
		if (this.current) {
			await this.syncSolutionContext();
			this.mode = await this.preferredMode();
		}
		await this.applyMode();
	}

	private async setMode(mode: Mode): Promise<void> {
		await this.ready;
		this.mode = mode;
		this.parents.clear();
		await this.applyMode();
		this.changed.fire(undefined);
	}

	private async applyMode(): Promise<void> {
		await vscode.commands.executeCommand('setContext', 'devboxExplorer.mode', this.mode);
		this.updateTitle();
		this.modeChanged.fire(this.mode);
	}

	private async preferredMode(): Promise<Mode> {
		if (!this.current) {
			return 'picker';
		}
		const hasSolution = (await this.getSolutions()).length > 0;
		const stored = this.context.workspaceState.get<Mode>(viewStateKey);
		return hasSolution && stored !== 'files' ? 'solution' : 'files';
	}

	private async syncSolutionContext(): Promise<void> {
		const hasSolution = (await this.getSolutions()).length > 0;
		await vscode.commands.executeCommand('setContext', 'devboxExplorer.hasSolution', hasSolution);
		if (!hasSolution && this.mode === 'solution') {
			this.mode = 'files';
			await this.applyMode();
		}
	}

	/** With a single visible view, VS Code shows this as `DEVBOX: <REPO>` with the mode next to it. */
	private updateTitle(): void {
		if (this.view && this.current) {
			this.view.title = this.current.name;
			this.view.description = this.mode === 'solution' ? 'Solution' : 'Files';
		}
	}

	// ---- Tree data -----------------------------------------------------------------------------

	public async getChildren(node?: Node): Promise<Node[]> {
		await this.ready;
		const children = node ? await this.childrenOf(node) : await this.getRoots();
		for (const child of children) {
			this.parents.set(child.id, node);
		}
		return children;
	}

	/** Only called by `TreeView.reveal`, for nodes found through `getChildren`. */
	public getParent(node: Node): Node | undefined {
		return this.parents.get(node.id);
	}

	/**
	 * Finds the node showing `target` in the current tree by walking down from the roots, so the
	 * tree's own filtering decides what is shown. Every node on the way is registered for `getParent`.
	 */
	public async locate(target: string): Promise<Located> {
		await this.ready;
		const relative = this.relative(target);
		if (relative === undefined) {
			return { kind: 'outside' };
		}

		const search: Search = { target, closestDepth: -1 };
		const node = await this.search(await this.getChildren(), search, 0);
		if (node) {
			return { kind: 'found', node };
		}
		if (this.hideIgnored && (await this.getIgnore())?.isIgnored(relative)) {
			return { kind: 'ignored' };
		}
		return { kind: 'notInTree', closest: search.closest };
	}

	/** Depth-first, since a file can be inside any solution folder; directories prune by path. */
	private async search(nodes: Node[], search: Search, depth: number): Promise<Node | undefined> {
		for (const node of nodes) {
			const match = matchNode(node, search.target);
			if (match === 'exact') {
				return node;
			}
			if (match === 'inside') {
				if ((node.kind === 'entry' || node.kind === 'project') && depth > search.closestDepth) {
					search.closest = node;
					search.closestDepth = depth;
				}
				const found = await this.search(await this.getChildren(node), search, depth + 1);
				if (found) {
					return found;
				}
			}
		}
		return undefined;
	}

	private async childrenOf(node: Node): Promise<Node[]> {
		switch (node.kind) {
			case 'entry':
				return this.listEntries(node.entry.path, node.id);
			case 'solution':
				return this.solutionFolderChildren(
					node.solution.root,
					path.dirname(node.solution.file),
					node.id
				);
			case 'solutionFolder':
				return this.solutionFolderChildren(node.folder, node.solutionDir, node.id);
			case 'project':
				return this.listEntries(node.dir, node.id, node.file);
			default:
				return [];
		}
	}

	public getTreeItem(node: Node): vscode.TreeItem {
		switch (node.kind) {
			case 'message': {
				const item = new vscode.TreeItem(node.label);
				item.id = node.id;
				return item;
			}
			case 'entry': {
				const uri = vscode.Uri.file(node.entry.path);
				const item = new vscode.TreeItem(
					uri,
					node.entry.isDirectory
						? vscode.TreeItemCollapsibleState.Collapsed
						: vscode.TreeItemCollapsibleState.None
				);
				item.id = node.id;
				if (node.entry.isDirectory) {
					item.contextValue = 'folder';
					item.iconPath = this.icons.folder(node.entry.name);
				} else {
					item.contextValue = 'file';
					item.iconPath = this.icons.file(node.entry.name);
					item.command = { command: 'vscode.open', title: 'Open', arguments: [uri] };
				}
				return item;
			}
			case 'solution': {
				const projects = countProjects(node.solution.root);
				const item = new vscode.TreeItem(
					`Solution '${node.solution.name}'`,
					vscode.TreeItemCollapsibleState.Expanded
				);
				item.id = node.id;
				item.resourceUri = vscode.Uri.file(node.solution.file);
				item.iconPath = this.icons.solution() ?? vscode.ThemeIcon.File;
				item.description = `${projects} project${projects === 1 ? '' : 's'}`;
				item.tooltip = node.solution.file;
				item.contextValue = 'solution';
				return item;
			}
			case 'solutionFolder': {
				const item = new vscode.TreeItem(node.folder.name, vscode.TreeItemCollapsibleState.Collapsed);
				item.id = node.id;
				item.iconPath = this.icons.folder(node.folder.name) ?? vscode.ThemeIcon.Folder;
				item.contextValue = 'solutionFolder';
				return item;
			}
			case 'project': {
				const item = new vscode.TreeItem(node.name, vscode.TreeItemCollapsibleState.Collapsed);
				item.id = node.id;
				item.resourceUri = vscode.Uri.file(node.file);
				item.iconPath = this.icons.project(node.file) ?? vscode.ThemeIcon.File;
				item.tooltip = node.file;
				item.contextValue = 'project';
				return item;
			}
			case 'solutionFile': {
				const uri = vscode.Uri.file(node.file);
				const item = new vscode.TreeItem(uri);
				item.id = node.id;
				item.iconPath = this.icons.file(node.file);
				item.contextValue = 'file';
				item.command = { command: 'vscode.open', title: 'Open', arguments: [uri] };
				return item;
			}
		}
	}

	private async getRoots(): Promise<Node[]> {
		// The tree is hidden while the repository picker is shown.
		if (this.mode === 'picker' || !this.current) {
			return [];
		}

		if (this.mode === 'files') {
			return this.listEntries(this.current.root, 'f:');
		}

		const solutions = await this.getSolutions();
		if (solutions.length === 0) {
			return [{ kind: 'message', id: 'm:nosolution', label: 'No .slnx file found' }];
		}
		return solutions.map((solution) => ({ kind: 'solution', id: `s:${solution.file}`, solution }));
	}

	/** `projectFile` is set for the top level of a project, where VS hides `bin`, `obj` and the project file. */
	private async listEntries(directory: string, parentId: string, projectFile?: string): Promise<Node[]> {
		const [entries, ignore] = await Promise.all([
			this.dirs.list(directory),
			this.hideIgnored ? this.getIgnore() : undefined
		]);

		return entries
			.filter((entry) => {
				if (entry.name === '.git') {
					return false;
				}
				if (
					projectFile &&
					(entry.isDirectory ? projectOutputDirectories.has(entry.name) : entry.path === projectFile)
				) {
					return false;
				}
				return !ignore?.isIgnored(this.relative(entry.path));
			})
			.map((entry) => ({ kind: 'entry', id: `${parentId}/${entry.name}`, entry }));
	}

	private solutionFolderChildren(folder: SolutionFolder, solutionDir: string, parentId: string): Node[] {
		const byName = (a: { name: string }, b: { name: string }) =>
			a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });

		const folders: Node[] = [...folder.folders].sort(byName).map((child) => ({
			kind: 'solutionFolder',
			id: `${parentId}/d:${child.name}`,
			folder: child,
			solutionDir
		}));

		const projects = folder.items
			.filter((item) => item.kind === 'project')
			.map((item) => {
				const file = path.resolve(solutionDir, item.path);
				return {
					kind: 'project' as const,
					id: `${parentId}/p:${item.path}`,
					name: path.basename(file, path.extname(file)),
					file,
					dir: path.dirname(file)
				};
			})
			.sort(byName);

		const files: Node[] = folder.items
			.filter((item) => item.kind === 'file')
			.map((item) => ({
				kind: 'solutionFile',
				id: `${parentId}/f:${item.path}`,
				file: path.resolve(solutionDir, item.path)
			}));

		return [...folders, ...projects, ...files];
	}

	private getSolutions(): Promise<Solution[]> {
		if (!this.current) {
			return Promise.resolve([]);
		}
		this.solutions ??= loadSolutions(this.current.root);
		return this.solutions;
	}

	private getIgnore(): Promise<IgnoreIndex> | undefined {
		if (!this.current) {
			return undefined;
		}
		if (!this.ignore) {
			const scan: Promise<IgnoreIndex> = readIgnored(this.current.root).then((index) => {
				// A scan replaced while running (e.g. .gitignore changed) must not overwrite a newer one.
				if (this.ignore === scan) {
					this.ignoreSnapshot = index;
				}
				return index;
			});
			this.ignore = scan;
		}
		return this.ignore;
	}

	private relative(target: string): string | undefined {
		if (!this.current) {
			return undefined;
		}
		const relative = path.relative(this.current.root, target);
		if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
			return undefined;
		}
		return relative.split(path.sep).join('/');
	}

	// ---- File watching -------------------------------------------------------------------------

	private watch(root: string): void {
		const base = vscode.Uri.file(root);
		// Content changes only matter for these files, so the catch-all watcher ignores them.
		const structure = vscode.workspace.createFileSystemWatcher(
			new vscode.RelativePattern(base, '**/*'),
			false,
			true,
			false
		);
		const metadata = vscode.workspace.createFileSystemWatcher(
			new vscode.RelativePattern(base, '**/{.gitignore,*.slnx}'),
			true,
			false,
			true
		);

		const exclude = vscode.workspace.createFileSystemWatcher(
			new vscode.RelativePattern(base, '.git/info/exclude')
		);

		this.disposables.push(
			structure,
			metadata,
			exclude,
			structure.onDidCreate((uri) => this.onFileEvent(uri.fsPath, 'created')),
			structure.onDidDelete((uri) => this.onFileEvent(uri.fsPath, 'deleted')),
			metadata.onDidChange((uri) => this.onFileEvent(uri.fsPath, 'changed')),
			exclude.onDidChange((uri) => this.onFileEvent(uri.fsPath, 'changed'))
		);
	}

	private onFileEvent(target: string, kind: 'created' | 'deleted' | 'changed'): void {
		const relative = this.relative(target);
		if (relative === undefined) {
			return;
		}

		const segments = relative.split('/');
		if (segments.includes('.git')) {
			if (relative === '.git/info/exclude') {
				this.pending.ignoreChanged = true;
				this.scheduleFlush();
			}
			return;
		}

		const name = segments.at(-1) ?? '';
		if (name === '.gitignore') {
			this.pending.ignoreChanged = true;
		}
		if (name.endsWith('.slnx')) {
			this.pending.solutionsChanged = true;
		}

		if (kind !== 'changed') {
			// Solutions are found at most one directory deep: a top-level folder moved in or out can
			// add or remove one without an event for the .slnx itself.
			if (segments.length === 1) {
				this.pending.solutionsChanged = true;
			}
			const parent = path.dirname(target);
			this.pending.directories.add(parent);
			if (kind === 'deleted') {
				this.pending.deleted.add(target);
			}
			// Build output inside already ignored folders (bin/, obj/, node_modules/) cannot change
			// the ignore index, so a build does not trigger a git call per batch.
			if (this.ignoreSnapshot && !this.ignoreSnapshot.isIgnored(this.relative(parent))) {
				this.pending.ignoreChanged = true;
			}
		}

		this.scheduleFlush();
	}

	private scheduleFlush(): void {
		clearTimeout(this.flushTimer);
		this.flushTimer = setTimeout(() => void this.flush(), 300);
	}

	private async flush(): Promise<void> {
		const pending = this.pending;
		this.pending = new PendingChanges();

		let changed = false;
		for (const deleted of pending.deleted) {
			this.dirs.invalidateTree(deleted);
		}
		for (const directory of pending.directories) {
			changed = this.dirs.invalidate(directory) || changed;
		}
		// Also while the first scan is still running, so it is redone with the change.
		if (pending.ignoreChanged && this.ignore) {
			this.ignore = undefined;
			changed = true;
		}
		if (pending.solutionsChanged) {
			this.solutions = undefined;
			await this.syncSolutionContext();
			changed = true;
		}

		if (changed && this.mode !== 'picker') {
			this.changed.fire(undefined);
		}
	}
}

interface Search {
	target: string;
	closest?: Node;
	closestDepth: number;
}

class PendingChanges {
	public readonly directories = new Set<string>();
	public readonly deleted = new Set<string>();
	public ignoreChanged = false;
	public solutionsChanged = false;
}
