import * as vscode from 'vscode';

export { makeImageResolver } from './imageSrc';

/** Workspace folders (and the repo root) a webview may load images from. */
export function workspaceImageRoots(root: string | undefined): vscode.Uri[] {
  const roots = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri);
  if (root !== undefined && !roots.some((u) => u.fsPath === root)) {
    roots.push(vscode.Uri.file(root));
  }
  return roots;
}
