import * as path from 'node:path';

/**
 * Resolve a markdown image `src` to a repo-relative posix path, or `undefined`
 * when it must be left alone (remote, `data:`, fragment, empty, or escaping the
 * workspace). A leading `/` is workspace-absolute; anything else is relative to
 * the directory of the markdown file being rendered (`fromRelPath`).
 *
 * Kept vscode-free so it is unit-testable.
 */
export function resolveWorkspaceImage(fromRelPath: string, src: string): string | undefined {
  const raw = src.trim();
  if (!raw || raw.startsWith('#') || raw.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    return undefined;
  }
  const clean = raw.split(/[?#]/, 1)[0] ?? '';
  let decoded = clean;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    // keep the raw text
  }
  const joined = decoded.startsWith('/')
    ? path.posix.normalize(decoded.slice(1))
    : path.posix.normalize(path.posix.join(path.posix.dirname(fromRelPath), decoded));
  if (!joined || joined === '.' || joined === '..' || joined.startsWith('../')) {
    return undefined;
  }
  return joined;
}

/** Build the `resolveImage` hook the renderer takes from a host URI mapper. */
export function makeImageResolver(
  fromRelPath: string,
  toUri: (repoRelPath: string) => string,
): (src: string) => string | undefined {
  return (src) => {
    const rel = resolveWorkspaceImage(fromRelPath, src);
    return rel === undefined ? undefined : toUri(rel);
  };
}
