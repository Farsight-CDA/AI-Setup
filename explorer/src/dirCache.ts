import { readdir, stat } from 'node:fs/promises';
import * as path from 'node:path';

export interface Entry {
	name: string;
	path: string;
	isDirectory: boolean;
}

/** Caches directory listings of expanded folders; entries are dropped when invalidated. */
export class DirCache {
	private readonly listings = new Map<string, Promise<Entry[]>>();

	public list(directory: string): Promise<Entry[]> {
		let listing = this.listings.get(directory);
		if (!listing) {
			listing = readEntries(directory);
			this.listings.set(directory, listing);
			listing.catch(() => this.listings.delete(directory));
		}
		return listing.catch(() => []);
	}

	/** Returns whether a listing for `directory` was cached. */
	public invalidate(directory: string): boolean {
		return this.listings.delete(directory);
	}

	public invalidateTree(directory: string): void {
		const prefix = directory.endsWith(path.sep) ? directory : directory + path.sep;
		for (const key of this.listings.keys()) {
			if (key === directory || key.startsWith(prefix)) {
				this.listings.delete(key);
			}
		}
	}

	public clear(): void {
		this.listings.clear();
	}
}

async function readEntries(directory: string): Promise<Entry[]> {
	const dirents = await readdir(directory, { withFileTypes: true });

	const entries = await Promise.all(
		dirents.map(async (dirent): Promise<Entry> => {
			const entryPath = path.join(directory, dirent.name);
			let isDirectory = dirent.isDirectory();
			if (dirent.isSymbolicLink()) {
				isDirectory = await stat(entryPath).then(
					(target) => target.isDirectory(),
					() => false
				);
			}
			return { name: dirent.name, path: entryPath, isDirectory };
		})
	);

	return entries.sort(
		(a, b) =>
			Number(b.isDirectory) - Number(a.isDirectory) ||
			a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true })
	);
}
