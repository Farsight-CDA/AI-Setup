import * as vscode from 'vscode';

export function configuredRoot(): string {
	return vscode.workspace.getConfiguration('devboxExplorer').get<string>('root', '/workspace');
}
