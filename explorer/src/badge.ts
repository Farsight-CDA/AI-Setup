/** Two-letter initials from word, camel-case and separator boundaries: `OrderService` → `OS`. */
export function initials(name: string): string {
	const [first, second] = name.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g) ?? [];
	if (first && second) {
		return (first.charAt(0) + second.charAt(0)).toUpperCase();
	}
	const word = first ?? name;
	return word.slice(0, 1).toUpperCase() + word.slice(1, 2).toLowerCase();
}

/** Stable hue (0–359) derived from the name, so a repository keeps its color. */
export function hue(name: string): number {
	let hash = 0;
	for (const char of name) {
		hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
	}
	return hash % 360;
}
