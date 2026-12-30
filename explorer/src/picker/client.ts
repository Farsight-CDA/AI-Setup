import { cycleTab, defaultTab, keyAction, preselect, recentTab, tabIds, tabLabel } from './navigation.ts';
import type { ClientMessage, HostMessage, MirrorView, PickerRepo, PickerState, RepoStatus } from './protocol.ts';

interface SavedState {
	state?: PickerState;
	tab?: string;
	status?: Record<string, RepoStatus>;
}

declare function acquireVsCodeApi(): {
	postMessage(message: ClientMessage): void;
	getState(): SavedState | undefined;
	setState(state: SavedState): void;
};

const vscode = acquireVsCodeApi();

const filterInput = document.getElementById('filter') as HTMLInputElement;
const tabsElement = document.getElementById('tabs') as HTMLDivElement;
const listElement = document.getElementById('list') as HTMLDivElement;

let state: PickerState | undefined;
let tab: string | undefined;
/** Git status by repository path; the last known values until fresh ones arrive. */
let status: Record<string, RepoStatus> = {};
let rows: PickerRepo[] = [];
let rowElements: HTMLElement[] = [];
let selected = 0;

// ---- State -------------------------------------------------------------------------------------

function tabs(current: PickerState): string[] {
	return tabIds(current.owners, current.recent.length > 0);
}

function initialTab(current: PickerState): string | undefined {
	return defaultTab(tabs(current), current.owners, current.current);
}

function allRepos(current: PickerState): PickerRepo[] {
	return current.owners.flatMap((owner) => owner.repos);
}

function visibleRepos(current: PickerState, query: string): PickerRepo[] {
	if (query) {
		return search(allRepos(current), query);
	}
	if (tab === recentTab) {
		const byPath = new Map(allRepos(current).map((repo) => [repo.path, repo]));
		return current.recent.map((repoPath) => byPath.get(repoPath)).filter((repo) => repo !== undefined);
	}
	return current.owners.find((owner) => owner.name === tab)?.repos ?? [];
}

/** Name matches first, then `owner/name` matches, then subsequence matches. */
function search(repos: PickerRepo[], query: string): PickerRepo[] {
	const needle = query.toLowerCase().replace(/\s+/g, '');
	const scored: [PickerRepo, number][] = [];
	for (const repo of repos) {
		const name = repo.name.toLowerCase();
		const full = `${repo.owner}/${repo.name}`.toLowerCase();
		const nameIndex = name.indexOf(needle);
		const fullIndex = full.indexOf(needle);
		if (nameIndex >= 0) {
			scored.push([repo, nameIndex]);
		} else if (fullIndex >= 0) {
			scored.push([repo, 100 + fullIndex]);
		} else if (isSubsequence(needle, full)) {
			scored.push([repo, 1000]);
		}
	}
	return scored
		.sort(([a, scoreA], [b, scoreB]) => scoreA - scoreB || a.name.localeCompare(b.name))
		.map(([repo]) => repo);
}

function isSubsequence(needle: string, haystack: string): boolean {
	let index = 0;
	for (const char of haystack) {
		if (char === needle[index]) {
			index++;
		}
	}
	return index === needle.length;
}

function save(): void {
	vscode.setState({ state, tab, status });
}

// ---- Rendering ---------------------------------------------------------------------------------

function element<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	className?: string,
	text?: string
): HTMLElementTagNameMap[K] {
	const created = document.createElement(tag);
	if (className) {
		created.className = className;
	}
	if (text !== undefined) {
		created.textContent = text;
	}
	return created;
}

function icon(name: string): HTMLElement {
	return element('i', `codicon codicon-${name}`);
}

function render(): void {
	if (!state) {
		return;
	}
	const current = state;
	const query = filterInput.value.trim();

	tabsElement.classList.toggle('filtering', query.length > 0);
	tabsElement.replaceChildren(
		...tabs(current).map((id) => {
			const button = element('button', `tab${id === tab ? ' active' : ''}`);
			button.type = 'button';
			button.tabIndex = -1;
			button.setAttribute('role', 'tab');
			button.setAttribute('aria-selected', String(id === tab));
			if (id === recentTab) {
				button.append(icon('history'), element('span', undefined, tabLabel(id)));
			} else {
				const repos = current.owners.find((owner) => owner.name === id)?.repos ?? [];
				if (repos.some((repo) => repo.path === current.current)) {
					const dot = element('span', 'current-dot');
					button.title = 'Contains the repository open in this window';
					button.append(dot);
				}
				button.append(element('span', undefined, id), element('span', 'count', String(repos.length)));
			}
			button.addEventListener('click', () => showTab(id));
			return button;
		})
	);

	rows = visibleRepos(current, query);
	const showOwner = query.length > 0 || tab === recentTab;
	rowElements = rows.map((repo, index) => renderRow(repo, index, showOwner));

	if (rows.length === 0) {
		const message =
			current.owners.length === 0
				? `No repositories found in ${current.root}`
				: query
					? 'No repositories match'
					: 'No repositories';
		listElement.replaceChildren(element('div', 'empty', message));
	} else {
		listElement.replaceChildren(...rowElements);
	}
	select(Math.min(selected, Math.max(rows.length - 1, 0)));
}

function renderRow(repo: PickerRepo, index: number, showOwner: boolean): HTMLElement {
	const row = element('div', 'row');
	row.setAttribute('role', 'option');
	row.title = repo.path;
	// Read by VS Code for the `webview/context` menu; passed to the menu commands as argument.
	row.dataset.vscodeContext = JSON.stringify({
		webviewSection: 'repo',
		repoPath: repo.path,
		preventDefaultContextMenuItems: true
	});
	if (repo.path === state?.current) {
		row.classList.add('current');
		row.title += ' (open in this window)';
	}

	row.append(renderAvatar(repo), element('span', 'name', repo.name));
	if (showOwner) {
		row.append(element('span', 'owner', repo.owner));
	}
	row.append(element('span', 'spacer'));
	if (repo.branch) {
		row.title += `\nBranch: ${repo.branch}`;
	}

	// Only the tags that apply, packed against the right edge: what to review or commit, then what
	// to pull or push. The open repository is marked by the row's color alone.
	const { unstaged = 0, staged = 0, incoming = 0, unpushed = 0 } = status[repo.path] ?? {};
	const tags = element('span', 'tags');
	for (const segments of [
		[
			{ kind: 'unstaged', codicon: 'edit', count: unstaged, title: `${plural(unstaged, 'file')} to review (unstaged)` },
			{ kind: 'staged', codicon: 'check', count: staged, title: `${plural(staged, 'file')} reviewed (staged)` }
		],
		[
			{ kind: 'incoming', codicon: 'arrow-down', count: incoming, title: plural(incoming, 'incoming commit') },
			{ kind: 'unpushed', codicon: 'arrow-up', count: unpushed, title: plural(unpushed, 'unpushed commit') }
		]
	]) {
		const capsule = element('span', 'capsule');
		for (const { kind, codicon, count, title } of segments) {
			if (count > 0) {
				const segment = element('span', `segment ${kind}`);
				segment.title = title;
				segment.append(icon(codicon), element('span', undefined, count > 99 ? '99+' : String(count)));
				capsule.append(segment);
				row.title += `\n${title}`;
			}
		}
		if (capsule.childElementCount > 0) {
			tags.append(capsule);
		}
	}
	if (tags.childElementCount > 0) {
		row.append(tags);
	}

	const newWindow = element('button', 'new-window');
	newWindow.type = 'button';
	newWindow.tabIndex = -1;
	newWindow.title = 'Open in New Window';
	newWindow.append(icon('empty-window'));
	newWindow.addEventListener('click', (event) => {
		event.stopPropagation();
		open(repo, true);
	});
	row.append(newWindow);

	row.addEventListener('click', (event) => open(repo, event.ctrlKey || event.metaKey));
	row.addEventListener('auxclick', (event) => {
		if (event.button === 1) {
			open(repo, true);
		}
	});
	row.addEventListener('mousedown', (event) => {
		// Keep keyboard focus in the filter field.
		event.preventDefault();
		select(index);
	});
	return row;
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function renderAvatar(repo: PickerRepo): HTMLElement {
	const fallback = element('span', 'avatar initials', repo.initials);
	fallback.style.setProperty('--hue', String(repo.hue));
	if (!repo.icon) {
		return fallback;
	}
	const image = element('img', 'avatar');
	image.alt = '';
	image.src = repo.icon;
	image.addEventListener('error', () => image.replaceWith(fallback));
	return image;
}

// ---- Interaction -------------------------------------------------------------------------------

function select(index: number): void {
	rowElements[selected]?.classList.remove('selected');
	rowElements[selected]?.setAttribute('aria-selected', 'false');
	selected = index;
	const row = rowElements[selected];
	if (row) {
		row.classList.add('selected');
		row.setAttribute('aria-selected', 'true');
		row.scrollIntoView({ block: 'nearest' });
	}
}

/** Shows a tab without a search, highlighting the repository `preselect` picks. */
function showTab(id: string | undefined): void {
	tab = id;
	filterInput.value = '';
	save();
	render();
	select(preselect(tab, rows, state?.current));
}

function open(repo: PickerRepo | undefined, newWindow: boolean): void {
	if (repo) {
		vscode.postMessage({ type: 'open', path: repo.path, newWindow });
	}
}

/** The keys of the repository quick pick, from `navigation.ts`. */
function onKeyDown(event: KeyboardEvent): void {
	const action = keyAction(event);
	if (!action) {
		return;
	}
	event.preventDefault();
	switch (action) {
		case 'down':
			select(Math.min(selected + 1, rows.length - 1));
			break;
		case 'up':
			select(Math.max(selected - 1, 0));
			break;
		case 'pageDown':
			select(Math.min(selected + 10, rows.length - 1));
			break;
		case 'pageUp':
			select(Math.max(selected - 10, 0));
			break;
		case 'nextTab':
		case 'previousTab':
			if (state) {
				showTab(cycleTab(tabs(state), tab, action === 'nextTab' ? 1 : -1));
			}
			filterInput.focus();
			break;
		case 'open':
		case 'openInNewWindow':
			open(rows[selected], action === 'openInNewWindow');
			break;
		case 'close':
			vscode.postMessage({ type: 'close' });
			break;
	}
}

filterInput.addEventListener('keydown', onKeyDown);
filterInput.addEventListener('input', () => {
	selected = 0;
	render();
});

document.addEventListener('keydown', (event) => {
	if (event.target === filterInput) {
		return;
	}
	// Typing anywhere in the view filters; navigation keys work without focusing the field first.
	if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
		filterInput.focus();
		return;
	}
	onKeyDown(event);
});

window.addEventListener('message', (event: MessageEvent<HostMessage>) => {
	const message = event.data;
	if (message.type === 'focus') {
		filterInput.focus();
		filterInput.select();
		return;
	}
	if (message.type === 'mirror') {
		if (message.view) {
			mirror(message.view);
		} else {
			// The quick pick closed: drop its search and tab, back to where the sidebar starts.
			showTab(state ? initialTab(state) : tab);
		}
		return;
	}
	if (message.type === 'status') {
		status = { ...status, ...message.status };
		save();
		render();
		return;
	}

	const firstState = state === undefined;
	state = message.state;
	if (firstState || !tab || !tabs(state).includes(tab)) {
		showTab(tab && tabs(state).includes(tab) ? tab : initialTab(state));
		return;
	}
	save();
	render();
});

/** Shows the quick pick's tab and search and highlights its active row, without taking focus. */
function mirror(view: MirrorView): void {
	if (!state) {
		return;
	}
	if (tabs(state).includes(view.tab)) {
		tab = view.tab;
	}
	filterInput.value = view.query;
	save();
	render();
	const index = rows.findIndex((repo) => repo.path === view.activePath);
	if (index >= 0) {
		select(index);
	}
}

// Render the last known state immediately, then ask the host for a fresh one.
const saved = vscode.getState();
if (saved?.state) {
	state = saved.state;
	status = saved.status ?? {};
	showTab(saved.tab && tabs(saved.state).includes(saved.tab) ? saved.tab : initialTab(saved.state));
}
// No focus() here: the host sends `focus` when the picker was opened for typing, and stealing the
// focus while the repository quick pick is open would close it.
vscode.postMessage({ type: 'ready' });
