import { readdirSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';

type IconPath = vscode.TreeItem['iconPath'];

/**
 * Icons from vscode-solution-explorer (MIT, see `media/solution-icons/LICENSE.txt`), using the same
 * rules. Files without a matching icon return `undefined` so the file icon theme is used instead.
 */
export class SolutionIcons {
	private readonly available: Set<string>;

	public constructor(private readonly directory: vscode.Uri) {
		try {
			this.available = new Set(readdirSync(directory.fsPath));
		} catch {
			this.available = new Set();
		}
	}

	public solution(): IconPath {
		return this.icon('sln.svg');
	}

	public project(file: string): IconPath {
		return this.byExtension(file) ?? this.icon('csproj.svg');
	}

	public folder(name: string): IconPath {
		switch (name.toLowerCase()) {
			case 'wwwroot':
				return this.icon('WebFolderOpened.svg', 'WebFolderOpened-dark.svg');
			case 'properties':
				return this.icon('PropertiesFolderClosed.svg', 'PropertiesFolderClosed-dark.svg');
			case '.github':
				return this.icon('github.svg');
			default:
				return this.icon('folder.svg');
		}
	}

	public file(name: string): IconPath | undefined {
		return this.byExtension(name);
	}

	private byExtension(name: string): IconPath | undefined {
		const extension = path.extname(name).slice(1).toLowerCase();
		const file = `${extension}.svg`;
		return extension && this.available.has(file) ? this.icon(file) : undefined;
	}

	private icon(light: string, dark = light): IconPath {
		if (!this.available.has(light)) {
			return undefined;
		}
		return {
			light: vscode.Uri.joinPath(this.directory, light),
			dark: vscode.Uri.joinPath(this.directory, this.available.has(dark) ? dark : light)
		};
	}
}
