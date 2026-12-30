/** Messages between the extension host and the repository picker webview. */

export interface PickerRepo {
	path: string;
	owner: string;
	name: string;
	branch?: string;
	/** Webview URI of the repository icon. */
	icon?: string;
	initials: string;
	hue: number;
}

/** Counts are `undefined` where git failed or does not apply (no remote, no upstream). */
export interface RepoStatus {
	/** Files with unstaged or untracked changes: still to review. */
	unstaged?: number;
	/** Files with staged changes: reviewed, not committed. */
	staged?: number;
	/** Commits on the upstream branch that `HEAD` does not have, as of the last fetch. */
	incoming?: number;
	/** Commits on no remote-tracking branch. */
	unpushed?: number;
}

export interface PickerOwner {
	name: string;
	repos: PickerRepo[];
}

export interface PickerState {
	root: string;
	owners: PickerOwner[];
	/** Paths of recently opened repositories, most recent first. */
	recent: string[];
	/** Path of the repository open in this window. */
	current?: string;
}

export type HostMessage =
	| { type: 'state'; state: PickerState }
	/** Git status by repository path; arrives after `state`, possibly in parts. */
	| { type: 'status'; status: Record<string, RepoStatus> }
	| { type: 'focus' }
	/** Follow the repository quick pick: show its tab and search, highlight its active row. */
	| { type: 'mirror'; view?: MirrorView };

export interface MirrorView {
	/** A tab id from `navigation.ts`. */
	tab: string;
	query: string;
	activePath?: string;
}

export type ClientMessage =
	| { type: 'ready' }
	| { type: 'open'; path: string; newWindow: boolean }
	/** Escape: back to the open repository. */
	| { type: 'close' };
