/**
 * Navigation shared by the sidebar picker and the repository quick pick (`Ctrl+O`), so both behave
 * the same: which tabs exist and in which order, the tab shown first, the repository highlighted on
 * a tab, and what each key does. No `vscode` or DOM imports: the webview bundles this too.
 */

/** Id of the Recent tab; owner tabs use the owner name. Not a valid directory name. */
export const recentTab = '\u0000recent';

export interface NavigationRepo {
	path: string;
}

export interface NavigationOwner {
	name: string;
	repos: readonly NavigationRepo[];
}

/** Recent, if anything was opened before, then one tab per owner. */
export function tabIds(owners: readonly NavigationOwner[], hasRecent: boolean): string[] {
	return [...(hasRecent ? [recentTab] : []), ...owners.map((owner) => owner.name)];
}

export function tabLabel(id: string): string {
	return id === recentTab ? 'Recent' : id;
}

/** The open repository's owner, else the first tab. */
export function defaultTab(
	tabs: readonly string[],
	owners: readonly NavigationOwner[],
	current: string | undefined
): string | undefined {
	const owner = owners.find((candidate) => candidate.repos.some((repo) => repo.path === current));
	return owner && tabs.includes(owner.name) ? owner.name : tabs[0];
}

/** The tab `delta` steps from `tab`, wrapping around. */
export function cycleTab(tabs: readonly string[], tab: string | undefined, delta: number): string | undefined {
	if (tabs.length === 0) {
		return undefined;
	}
	const index = tab === undefined ? -1 : tabs.indexOf(tab);
	return tabs[(((index + delta) % tabs.length) + tabs.length) % tabs.length];
}

/**
 * Index of the repository highlighted when `tab` is shown without a search. On Recent it is the
 * most recent other repository, so `Shift+Tab`, `Enter` switches back; on owner tabs it is the open
 * repository; otherwise the first.
 */
export function preselect(tab: string | undefined, repos: readonly NavigationRepo[], current: string | undefined): number {
	const index =
		tab === recentTab
			? repos.findIndex((repo) => repo.path !== current)
			: repos.findIndex((repo) => repo.path === current);
	return Math.max(index, 0);
}

export type NavigationAction =
	| 'down'
	| 'up'
	| 'pageDown'
	| 'pageUp'
	| 'nextTab'
	| 'previousTab'
	| 'open'
	| 'openInNewWindow'
	| 'close';

export interface Keystroke {
	key: string;
	shiftKey: boolean;
	ctrlKey: boolean;
	metaKey: boolean;
	altKey: boolean;
}

/**
 * What a key does in either picker. The quick pick handles the arrows, page keys, `Enter` and
 * `Escape` itself; `Tab`, `Shift+Tab` and `Ctrl+Enter` reach it through the keybindings in
 * `package.json`, which must stay in line with this.
 */
export function keyAction(keystroke: Keystroke): NavigationAction | undefined {
	if (keystroke.altKey) {
		return undefined;
	}
	const modified = keystroke.ctrlKey || keystroke.metaKey;
	switch (keystroke.key) {
		case 'ArrowDown':
			return modified ? undefined : 'down';
		case 'ArrowUp':
			return modified ? undefined : 'up';
		case 'PageDown':
			return modified ? undefined : 'pageDown';
		case 'PageUp':
			return modified ? undefined : 'pageUp';
		case 'Tab':
			return modified ? undefined : keystroke.shiftKey ? 'previousTab' : 'nextTab';
		case 'Enter':
			return modified ? 'openInNewWindow' : 'open';
		case 'Escape':
			return 'close';
		default:
			return undefined;
	}
}
