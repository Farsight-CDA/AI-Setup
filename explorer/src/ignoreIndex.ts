/**
 * Ignored paths as reported by `git ls-files --others --ignored --exclude-standard --directory`.
 * Fully ignored directories are reported once, so lookups also check every ancestor.
 */
export class IgnoreIndex {
	private readonly paths: Set<string>;

	public constructor(paths: Iterable<string>) {
		this.paths = new Set(paths);
	}

	public static parse(output: string): IgnoreIndex {
		return new IgnoreIndex(
			output
				.split('\0')
				.filter((entry) => entry.length > 0)
				.map((entry) => (entry.endsWith('/') ? entry.slice(0, -1) : entry))
		);
	}

	/** `relativePath` is `/`-separated and relative to the directory git ran in. */
	public isIgnored(relativePath: string | undefined): boolean {
		if (!relativePath) {
			return false;
		}

		let current = relativePath;
		while (true) {
			if (this.paths.has(current)) {
				return true;
			}
			const separator = current.lastIndexOf('/');
			if (separator < 0) {
				return false;
			}
			current = current.slice(0, separator);
		}
	}
}
