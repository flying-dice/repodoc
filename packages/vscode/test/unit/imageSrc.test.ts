import { describe, test } from 'bun:test';
import * as assert from 'node:assert';
import { renderMarkdownWithDiagrams } from '../../src/panels/diagrams';
import { makeImageResolver, resolveWorkspaceImage } from '../../src/panels/imageSrc';

const card = 'boards/uikit-parity/006-uitabgroup.md';

describe('resolveWorkspaceImage', () => {
  test('relative resolves against the file directory', () => {
    assert.strictEqual(
      resolveWorkspaceImage(card, 'evidence/006-uitabgroup/swift.png'),
      'boards/uikit-parity/evidence/006-uitabgroup/swift.png',
    );
    assert.strictEqual(resolveWorkspaceImage(card, '../x.png'), 'boards/x.png');
  });
  test('workspace-absolute resolves from the root', () => {
    assert.strictEqual(resolveWorkspaceImage(card, '/docs/a.png'), 'docs/a.png');
  });
  test('remote, data, fragment and escaping sources are left alone', () => {
    for (const s of [
      'https://x/a.png',
      'data:image/png;base64,AA',
      '#f',
      '//cdn/a.png',
      '../../../a.png',
      '',
    ]) {
      assert.strictEqual(resolveWorkspaceImage(card, s), undefined, s);
    }
  });
});

describe('image rewrite in the renderer', () => {
  const resolveImage = makeImageResolver(card, (rel) => `vscode-webview://x/${rel}`);
  test('relative src is rewritten, https is untouched', () => {
    const { html } = renderMarkdownWithDiagrams(
      '![UIKit](evidence/a.png)\n\n![r](https://e.com/b.png)',
      { resolveImage },
    );
    assert.ok(html.includes('src="vscode-webview://x/boards/uikit-parity/evidence/a.png"'));
    assert.ok(html.includes('src="https://e.com/b.png"'));
  });
});
