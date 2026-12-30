import { mkdir, writeFile, access } from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { hue, initials } from './badge.ts';
import { cycleTab, defaultTab, preselect, recentTab, tabIds, tabLabel } from './picker/navigation.ts';
import type { Owner, Repo } from './repos.ts';

export interface RepoQuickPickOptions {
	discover: Promise<Owner[]>;
	recent: string[];
	current?: string;
	/** Directory for generated initials icons. */
	badgeDirectory: vscode.Uri;
	open(repoPath: string, newWindow: boolean): Promise<void>;
	/** Called whenever the visible tab, the search text or the highlighted repository changes. */
	onDidChangeView?(view: RepoQuickPickView): void;
	/** Called once when the quick pick closes, with what the user did. */
	onDidClose?(result: RepoQuickPickResult): void;
}

export interface RepoQuickPickView {
	/** A tab id from `navigation.ts`. */
	tab: string;
	query: string;
	activePath?: string;
}

export type RepoQuickPickResult = 'cancelled' | 'thisWindow' | 'newWindow';

interface RepoItem extends vscode.QuickPickItem {
	repo: Repo;
}

/** The repository quick pick while it is open, for its keybindings. */
interface ActivePick {
	openInNewWindow(): void;
	switchTab(delta: number): void;
}

const visibleContext = 'devboxExplorer.repoQuickPickVisible';
const newWindowButton: vscode.QuickInputButton = {
	iconPath: new vscode.ThemeIcon('empty-window'),
	tooltip: 'Open in New Window (Ctrl+Enter)'
};

/** A tab, drawn as a toggle in the input field; the checked one gets the theme's highlight. */
interface TabButton extends vscode.QuickInputButton {
	tab: string;
}

let active: ActivePick | undefined;

/** `Ctrl+Enter` inside the repository quick pick. */
export function openActiveInNewWindow(): void {
	active?.openInNewWindow();
}

/** `Tab` / `Shift+Tab` inside the repository quick pick. */
export function switchActiveTab(delta: number): void {
	active?.switchTab(delta);
}

/**
 * The repository picker as a quick pick with the sidebar picker's tabs and keys (`navigation.ts`):
 * Recent, then one per owner, cycled with `Tab`. Typing searches across all owners.
 */
export async function showRepoQuickPick(options: RepoQuickPickOptions): Promise<void> {
	const pick = vscode.window.createQuickPick<RepoItem>();
	pick.placeholder = 'Search repositories';
	pick.matchOnDescription = false;
	pick.busy = true;

	let tabs: string[] = [];
	let tabIcons = new Map<string, TabIcons>();
	let tab: string | undefined;
	let tabItems = new Map<string, RepoItem[]>();
	let searchItems: RepoItem[] = [];
	let result: RepoQuickPickResult = 'cancelled';
	/** Set on hide; loading may still finish afterwards and must not render or report then. */
	let closed = false;

	let lastView = '';
	const reportView = () => {
		if (closed) {
			return;
		}
		if (tab === undefined) {
			return;
		}
		const view: RepoQuickPickView = { tab, query: pick.value, activePath: pick.activeItems[0]?.repo.path };
		const key = JSON.stringify(view);
		if (key !== lastView) {
			lastView = key;
			options.onDidChangeView?.(view);
		}
	};
	const openRepo = (repoPath: string, newWindow: boolean) => {
		result = newWindow ? 'newWindow' : 'thisWindow';
		pick.hide();
		void options.open(repoPath, newWindow);
	};
	const open = (newWindow: boolean) => {
		const repo = pick.activeItems[0]?.repo;
		if (repo) {
			openRepo(repo.path, newWindow);
		} else {
			pick.hide();
		}
	};
	const render = () => {
		pick.title = tab === undefined ? undefined : tabLabel(tab);
		const activeIndex = tab === undefined ? -1 : tabs.indexOf(tab);
		pick.buttons = tabs.map((id, index): TabButton => {
			const name = tabLabel(id);
			return {
				tab: id,
				iconPath: tabIcons.get(id)?.[id === tab ? 'active' : 'inactive'] ?? new vscode.ThemeIcon('organization'),
				tooltip: id === tab ? name : `${name} (${index < activeIndex ? 'Shift+Tab' : 'Tab'})`,
				location: vscode.QuickInputButtonLocation.Input,
				toggle: { checked: id === tab }
			};
		});
		if (pick.value) {
			pick.items = searchItems;
			return;
		}
		const items = (tab !== undefined && tabItems.get(tab)) || [];
		pick.items = items;
		const target = items[preselect(tab, items.map((item) => item.repo), options.current)];
		pick.activeItems = target ? [target] : [];
		reportView();
	};
	const showTab = (id: string | undefined) => {
		if (id !== undefined) {
			tab = id;
			pick.value = '';
			render();
		}
	};
	const switchTab = (delta: number) => showTab(cycleTab(tabs, tab, delta));

	const self: ActivePick = { openInNewWindow: () => open(true), switchTab };
	active = self;
	void vscode.commands.executeCommand('setContext', visibleContext, true);
	pick.show();

	pick.onDidAccept(() => open(false));
	pick.onDidTriggerButton((button) => showTab((button as TabButton).tab));
	pick.onDidTriggerItemButton(({ item }) => openRepo(item.repo.path, true));
	let searching = false;
	pick.onDidChangeValue((value) => {
		if (value.length > 0 !== searching) {
			searching = value.length > 0;
			render();
		}
		reportView();
	});
	pick.onDidChangeActive(reportView);
	pick.onDidHide(() => {
		closed = true;
		if (active === self) {
			active = undefined;
			void vscode.commands.executeCommand('setContext', visibleContext, false);
		}
		pick.dispose();
		options.onDidClose?.(result);
	});

	const owners = await options.discover;
	if (closed) {
		return;
	}
	const repos = owners.flatMap((owner) => owner.repos);
	const icons = new Map(
		await Promise.all(
			repos.map(async (repo) => [repo.path, await repoIcon(repo, options.badgeDirectory)] as const)
		)
	);
	const item = (repo: Repo, showOwner: boolean): RepoItem => {
		// Status tags are in the sidebar picker, which follows this quick pick.
		const parts: string[] = [];
		if (showOwner) {
			parts.push(repo.owner);
		}
		if (repo.path === options.current) {
			parts.push('$(check) open');
		}
		return {
			label: repo.name,
			description: parts.join('  ·  '),
			iconPath: icons.get(repo.path),
			buttons: repo.path === options.current ? [] : [newWindowButton],
			repo
		};
	};

	const byPath = new Map(repos.map((repo) => [repo.path, repo]));
	const recent = options.recent.map((repoPath) => byPath.get(repoPath)).filter((repo) => repo !== undefined);
	tabs = tabIds(owners, recent.length > 0);
	tabIcons = new Map(
		await Promise.all(
			tabs.map(async (id) => [id, await createTabIcons(tabLabel(id), id === recentTab, options.badgeDirectory)] as const)
		)
	);
	tabItems = new Map([
		[recentTab, recent.map((repo) => item(repo, true))],
		...owners.map((owner) => [owner.name, owner.repos.map((repo) => item(repo, false))] as const)
	]);
	searchItems = repos.map((repo) => item(repo, true));
	tab = defaultTab(tabs, owners, options.current);

	if (closed) {
		return;
	}
	render();
	pick.busy = false;
}

/** The repository's own icon, or a generated initials badge in the repository's color. */
async function repoIcon(repo: Repo, badgeDirectory: vscode.Uri): Promise<vscode.Uri> {
	return repo.icon ? vscode.Uri.file(repo.icon) : badgeIcon(repo.name, badgeDirectory);
}

/** A rounded initials badge in the name's color. */
function badgeIcon(name: string, badgeDirectory: vscode.Uri): Promise<vscode.Uri> {
	const letters = initials(name);
	const color = hue(name);
	return svgIcon(
		badgeDirectory,
		`${encodeURIComponent(letters)}-${color}.svg`,
		`<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">` +
			`<rect width="16" height="16" rx="3.5" fill="hsl(${color}, 42%, 40%)"/>` +
			`<text x="8" y="11.2" text-anchor="middle" font-family="${font}" ` +
			`font-size="7.6" font-weight="700" fill="#fff">${escapeXml(letters)}</text></svg>`
	);
}

interface TabIcons {
	active: vscode.Uri;
	inactive: vscode.Uri;
}

/**
 * Tab toggles: a solid badge in the tab's color when active, a muted outline otherwise. Sized to
 * the toggle's 22px inner box, since VS Code tiles smaller images instead of centering them.
 */
async function createTabIcons(name: string, isRecent: boolean, badgeDirectory: vscode.Uri): Promise<TabIcons> {
	const color = isRecent ? 210 : hue(name);
	const letters = isRecent ? '' : initials(name);
	const svg = (active: boolean) => {
		const ink = active ? '#fff' : `hsl(${color}, 14%, 60%)`;
		const box = active
			? `<rect x="2" y="2" width="18" height="18" rx="4" fill="hsl(${color}, 50%, 42%)"/>`
			: `<rect x="2.6" y="2.6" width="16.8" height="16.8" rx="3.6" fill="none" stroke="${ink}" stroke-width="1.2"/>`;
		const content = isRecent
			? `<circle cx="11" cy="11" r="4.8" fill="none" stroke="${ink}" stroke-width="1.4"/>` +
				`<path d="M11 8.4V11l1.9 1.3" fill="none" stroke="${ink}" stroke-width="1.4" stroke-linecap="round"/>`
			: `<text x="11" y="14.1" text-anchor="middle" font-family="${font}" font-size="8.2" ` +
				`font-weight="700" fill="${ink}">${escapeXml(letters)}</text>`;
		return `<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 22 22">${box}${content}</svg>`;
	};
	const id = `tab-${isRecent ? 'recent' : encodeURIComponent(letters)}-${color}`;
	const [active, inactive] = await Promise.all([
		svgIcon(badgeDirectory, `${id}-active.svg`, svg(true)),
		svgIcon(badgeDirectory, `${id}-inactive.svg`, svg(false))
	]);
	return { active, inactive };
}

const font = 'Segoe UI, Ubuntu, Arial, sans-serif';

/** Writes a generated SVG once; the content is fully determined by the file name. */
async function svgIcon(directory: vscode.Uri, fileName: string, svg: string): Promise<vscode.Uri> {
	const file = path.join(directory.fsPath, fileName);
	const exists = await access(file).then(
		() => true,
		() => false
	);
	if (!exists) {
		await mkdir(directory.fsPath, { recursive: true });
		await writeFile(file, svg);
	}
	return vscode.Uri.file(file);
}

function escapeXml(value: string): string {
	return value.replace(/[<>&"']/g, (char) => `&#${char.charCodeAt(0)};`);
}
