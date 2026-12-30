import { existsSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { Explorer, nodeUri, type CurrentRepo, type Node } from './explorer.ts';
import { configuredRoot } from './config.ts';
import { SolutionIcons } from './icons.ts';
import { PickerView } from './picker/view.ts';
import { discoverRepos } from './repos.ts';
import { openActiveInNewWindow, showRepoQuickPick, switchActiveTab } from './repoQuickPick.ts';
import { Revealer } from './reveal.ts';

const treeFocusCommand = 'devboxExplorer.tree.focus';
const pendingRevealKey = 'pendingReveal';
const pendingRevealMaxAgeMs = 2 * 60 * 1000;
/** Workspace state: set once the repository has been opened with this extension. */
const openedBeforeKey = 'openedBefore';
const recentKey = 'recent';
const recentLimit = 6;

interface PendingReveal {
	path: string;
	at: number;
}

interface PickerRowContext {
	repoPath?: unknown;
}

export function activate(context: vscode.ExtensionContext): void {
	const current = currentRepo();
	// First thing on startup: every millisecond here is time the built-in Explorer stays visible.
	revealIfRequested(context, current);

	const recent = () => context.globalState.get<string[]>(recentKey, []);
	const addRecent = (repoPath: string) =>
		context.globalState.update(
			recentKey,
			[repoPath, ...recent().filter((entry) => entry !== repoPath)].slice(0, recentLimit)
		);
	// Only repositories: an owner directory or the root opened as a folder is not worth a slot.
	if (current && existsSync(path.join(current.root, '.git'))) {
		void addRecent(current.root);
	}

	const icons = new SolutionIcons(vscode.Uri.joinPath(context.extensionUri, 'media', 'solution-icons'));
	const explorer = new Explorer(context, current, icons);
	const view = vscode.window.createTreeView('devboxExplorer.tree', {
		treeDataProvider: explorer,
		showCollapseAll: true
	});
	explorer.attach(view);
	const revealer = new Revealer(context, explorer, view);

	const command = (id: string, handler: (...args: any[]) => unknown) =>
		context.subscriptions.push(vscode.commands.registerCommand(id, handler));

	/**
	 * Shows the open repository's file or solution tree and focuses it. Views are revealed by id,
	 * after the mode makes them visible: users can move them to other containers, such as Source
	 * Control, and opening the Devbox container without a visible view would close the sidebar.
	 */
	const showRepository = async () => {
		await explorer.showRepo();
		await vscode.commands.executeCommand(treeFocusCommand);
	};
	const openRepo = async (repoPath: string, newWindow: boolean) => {
		if (!newWindow && repoPath === current?.root) {
			await showRepository();
			return;
		}
		await addRecent(repoPath);
		// The target window starts with its own extension host; it reveals this view on startup.
		await context.globalState.update(pendingRevealKey, { path: repoPath, at: Date.now() } satisfies PendingReveal);
		await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(repoPath), {
			forceNewWindow: newWindow
		});
	};
	const picker = new PickerView(context.extensionUri, {
		current: current?.root,
		recent,
		open: openRepo,
		close: showRepository
	});
	/** Shows the Devbox panel with the sidebar picker and puts the cursor in its filter field. */
	const showPicker = async () => {
		await explorer.showPicker();
		await vscode.commands.executeCommand(`${PickerView.id}.focus`);
		picker.focus();
	};
	/**
	 * The repository list as a quick pick over the editor, with the sidebar picker following it to
	 * show uncommitted changes and unpushed commits. Discovery is redone on every open.
	 */
	const searchRepositories = async () => {
		const wasShowingPicker = explorer.showingPicker;
		// One discovery for both lists, so the sidebar can highlight every repository the quick pick shows.
		const discovery = discoverRepos(configuredRoot());
		picker.useDiscovery(discovery);
		// Before the quick pick: revealing the view moves focus, the quick pick then takes it back.
		await explorer.showPicker();
		await vscode.commands.executeCommand(`${PickerView.id}.focus`);
		await showRepoQuickPick({
			discover: discovery,
			recent: recent(),
			current: current?.root,
			badgeDirectory: vscode.Uri.joinPath(context.globalStorageUri, 'badges'),
			open: openRepo,
			onDidChangeView: (view) => picker.mirror(view),
			onDidClose: (result) => {
				picker.mirror(undefined);
				// Opening here reloads the window (or shows the tree for the open repository).
				if (result !== 'thisWindow' && current && !wasShowingPicker) {
					void explorer.showRepo();
				}
			}
		});
	};
	command('devboxExplorer.back', showPicker);
	command('devboxExplorer.searchRepositories', searchRepositories);
	command('devboxExplorer.openSelectedInNewWindow', openActiveInNewWindow);
	command('devboxExplorer.nextRepositoryTab', () => switchActiveTab(1));
	command('devboxExplorer.previousRepositoryTab', () => switchActiveTab(-1));
	command('devboxExplorer.showRepository', () => (current ? showRepository() : showPicker()));
	command('devboxExplorer.showFiles', () => explorer.showFiles());
	command('devboxExplorer.showSolution', () => explorer.showSolution());
	command('devboxExplorer.hideIgnored', () => explorer.setHideIgnored(true));
	command('devboxExplorer.showIgnored', () => explorer.setHideIgnored(false));
	command('devboxExplorer.refresh', () => explorer.refresh());
	command('devboxExplorer.revealFile', (arg?: unknown) => revealer.reveal(arg));
	command('devboxExplorer.followActiveEditor', () => revealer.setFollow('reveal'));
	command('devboxExplorer.unfollowActiveEditor', () => revealer.setFollow('off'));
	command('devboxExplorer.refreshRepositories', () => picker.refresh());
	// Right-click menu of picker rows; the argument is the row's `data-vscode-context`.
	command('devboxExplorer.pickerOpen', (row?: PickerRowContext) => picker.open(row?.repoPath, false));
	command('devboxExplorer.pickerOpenInNewWindow', (row?: PickerRowContext) => picker.open(row?.repoPath, true));
	command('devboxExplorer.pickerCopyPath', async (row?: PickerRowContext) => {
		const listed = await picker.listedPath(row?.repoPath);
		if (listed) {
			await vscode.env.clipboard.writeText(listed);
		}
	});

	command('devboxExplorer.openFile', (node: Node) =>
		withUri(node, (uri) => vscode.commands.executeCommand('vscode.open', uri))
	);
	command('devboxExplorer.openToSide', (node: Node) =>
		withUri(node, (uri) =>
			vscode.commands.executeCommand('vscode.open', uri, { viewColumn: vscode.ViewColumn.Beside, preview: false })
		)
	);
	command('devboxExplorer.copyPath', (node: Node) =>
		withUri(node, (uri) => vscode.env.clipboard.writeText(uri.fsPath))
	);
	command('devboxExplorer.copyRelativePath', (node: Node) =>
		withUri(node, (uri) => vscode.env.clipboard.writeText(vscode.workspace.asRelativePath(uri, false)))
	);
	command('devboxExplorer.findInFolder', (node: Node) =>
		withUri(node, (uri) =>
			vscode.commands.executeCommand('workbench.action.findInFiles', {
				filesToInclude: `./${vscode.workspace.asRelativePath(uri, false)}`,
				triggerSearch: false
			})
		)
	);

	const statusItem = vscode.window.createStatusBarItem(
		'devboxExplorer.repository',
		vscode.StatusBarAlignment.Left,
		1000
	);
	statusItem.name = 'Devbox Repository';
	statusItem.text = `$(repo) ${current?.name ?? 'Open Repository'}`;
	statusItem.tooltip = 'Switch repository (Ctrl+O)';
	statusItem.command = 'devboxExplorer.searchRepositories';
	statusItem.show();
	context.subscriptions.push(statusItem);

	context.subscriptions.push(
		view,
		explorer,
		revealer,
		vscode.window.registerWebviewViewProvider(PickerView.id, picker),
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration('devboxExplorer.root')) {
				picker.rootChanged();
			}
		})
	);
}

export function deactivate(): void {}

function currentRepo(): CurrentRepo | undefined {
	const folder = vscode.workspace.workspaceFolders?.[0];
	if (!folder || folder.uri.scheme !== 'file') {
		return undefined;
	}
	return { root: folder.uri.fsPath, name: path.basename(folder.uri.fsPath) };
}

function withUri(node: Node | undefined, action: (uri: vscode.Uri) => unknown): unknown {
	const uri = node ? nodeUri(node) : undefined;
	return uri ? action(uri) : undefined;
}

/**
 * VS Code restores the last sidebar view per workspace, but a repository opened for the first time
 * starts in the built-in Explorer. Only then is this view revealed: over Remote-SSH activation can
 * take a moment, and a later reveal would override whatever the user picked in the meantime.
 */
function revealIfRequested(context: vscode.ExtensionContext, current: CurrentRepo | undefined): void {
	const pending = context.globalState.get<PendingReveal>(pendingRevealKey);
	const openedBefore = context.workspaceState.get<boolean>(openedBeforeKey, false);
	if (current && !openedBefore) {
		void context.workspaceState.update(openedBeforeKey, true);
	}
	if (!pending || !current || pending.path !== current.root) {
		return;
	}
	if (!openedBefore && Date.now() - pending.at < pendingRevealMaxAgeMs) {
		void vscode.commands.executeCommand(treeFocusCommand);
	}
	void context.globalState.update(pendingRevealKey, undefined);
}
