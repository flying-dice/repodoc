import * as path from 'node:path';
import {
  type BoardData,
  type CustomFieldValue,
  type GitFileStatus,
  type GitPort,
  statusByPath,
  storeErrorMessage,
} from '@repodoc/core';
import { hasMarkdownChanges } from '@repodoc/core/diff';
import * as vscode from 'vscode';
import { openRepoFile } from '../repoFiles';
import type { BoardSource } from './boardSource';
import { renderMarkdownWithDiagrams } from './diagrams';
import { renderMarkdownDiff } from './diffView';
import { type EditField, editBase, hasEditConflict, scenarioBaseText } from './editConflict';
import { collectGatePrompts, toBlockedGate } from './gateGuidance';
import { localIdentity } from './identity';
import { makeImageResolver, workspaceImageRoots } from './imageRoots';
import { sanitizeMetaPatch } from './metaPatch';
import { plantUmlServer } from './plantUml';
import type {
  DataMessage,
  EditConflictMessage,
  MoveBlockedMessage,
  OpenCardMessage,
  WebviewToHostMessage,
} from './protocol';
import { resolveReadingWidth } from './readingWidth';
import { buildWebviewHtml } from './webviewHtml';

/**
 * A kanban surface rendered in a webview — a card board or a feature set,
 * behind the {@link BoardSource} interface. One panel is kept per
 * `<kind>:<id>`.
 */
export class BoardPanel {
  public static readonly viewType = 'repodoc.board';

  private static readonly panels = new Map<string, BoardPanel>();

  private readonly disposables: vscode.Disposable[] = [];

  /** Card to open once the webview reports `ready` (see revealCard). */
  private pendingCardId: string | undefined;

  private webviewReady = false;
  private readonly pendingBounces: WebviewToHostMessage[] = [];

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly extensionUri: vscode.Uri,
    /** Workspace root — used only to resolve files and the comment author. */
    private readonly root: string | undefined,
    private readonly git: GitPort,
    private readonly source: BoardSource,
  ) {
    this.panel.webview.html = this.getHtml(this.panel.webview);

    this.panel.webview.onDidReceiveMessage(
      (msg) => this.onMessage(msg),
      undefined,
      this.disposables,
    );

    this.panel.onDidDispose(() => this.dispose(), undefined, this.disposables);
  }

  public static createOrShow(
    extensionUri: vscode.Uri,
    root: string | undefined,
    git: GitPort,
    source: BoardSource,
  ): void {
    const key = panelKey(source.kind, source.id);
    const existing = BoardPanel.panels.get(key);
    if (existing) {
      existing.panel.reveal(vscode.ViewColumn.One);
      return;
    }

    const mediaUri = vscode.Uri.joinPath(extensionUri, 'media');
    const board = source.getBoard();
    const title = board ? board.name : source.id;

    const panel = vscode.window.createWebviewPanel(
      BoardPanel.viewType,
      title,
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        localResourceRoots: [mediaUri, ...workspaceImageRoots(root)],
        retainContextWhenHidden: true,
      },
    );

    BoardPanel.panels.set(key, new BoardPanel(panel, extensionUri, root, git, source));
  }

  /** Re-post data to every open panel and refresh panel titles. */
  public static refreshAll(): void {
    for (const panel of BoardPanel.panels.values()) {
      panel.postData();
    }
  }

  /**
   * Open a card's detail modal in an already-open board panel (tests /
   * automation). Returns false when the board has no open panel. `kind`
   * selects the surface — a feature set and a board may share an id (see
   * {@link panelKey}).
   */
  public static postOpenCard(
    boardId: string,
    cardId: string,
    kind: BoardSource['kind'] = 'board',
  ): boolean {
    const panel = BoardPanel.panels.get(panelKey(kind, boardId));
    if (!panel) {
      return false;
    }
    if (!panel.webviewReady) {
      panel.pendingCardId = cardId; // delivered by the `ready` handler
      return true;
    }
    const msg: OpenCardMessage = { type: 'openCard', cardId };
    void panel.panel.webview.postMessage(msg);
    return true;
  }

  /**
   * Test/automation: ask an open surface's webview to re-post `message` through
   * the real webview->host channel. Returns false when no panel is open.
   * `kind` selects the surface — a feature set and a board may share an id, and
   * a feature set's panel is keyed under `features:` (see {@link panelKey}).
   */
  public static postBounce(
    boardId: string,
    message: WebviewToHostMessage,
    kind: BoardSource['kind'] = 'board',
  ): boolean {
    const panel = BoardPanel.panels.get(panelKey(kind, boardId));
    if (!panel) {
      return false;
    }
    // A message posted before the webview's script has attached its listener
    // is silently dropped; hold it until the webview reports `ready`.
    if (!panel.webviewReady) {
      panel.pendingBounces.push(message);
      return true;
    }
    void panel.panel.webview.postMessage({ type: 'bounce', message });
    return true;
  }

  /**
   * Open (or reveal) a board panel and show a card's detail modal. If the
   * webview is still loading, the open is queued and flushed on its `ready`.
   */
  public static revealCard(
    extensionUri: vscode.Uri,
    root: string | undefined,
    git: GitPort,
    source: BoardSource,
    cardId: string,
  ): void {
    const boardId = source.id;
    const key = panelKey(source.kind, boardId);
    const existed = BoardPanel.panels.has(key);
    BoardPanel.createOrShow(extensionUri, root, git, source);
    const panel = BoardPanel.panels.get(key);
    if (!panel) {
      return;
    }
    if (existed) {
      // Live webview — the message lands now; queuing it would re-pop the
      // modal on a later webview reload.
      BoardPanel.postOpenCard(boardId, cardId, source.kind);
    } else {
      panel.pendingCardId = cardId;
    }
  }

  private dispose(): void {
    BoardPanel.panels.delete(panelKey(this.source.kind, this.source.id));
    while (this.disposables.length) {
      const d = this.disposables.pop();
      if (d) {
        d.dispose();
      }
    }
  }

  /**
   * Per-card git state for the webview: which card files differ from `HEAD`,
   * and a rendered diff of the description for those whose description is what
   * changed. Both are empty outside a repository.
   *
   * A card file changes for many reasons — a move, a comment, a field edit — so
   * a diff is offered only where the description itself moved. Sources whose
   * items are not cards expose no `cardAtHead`, and get status badges only.
   */
  private gitState(
    board: BoardData,
    cardFiles: Record<string, string>,
    plantUmlServerUrl: string,
  ): { gitStatus: Record<string, GitFileStatus>; descDiffHtml: Record<string, string> } {
    const gitStatus: Record<string, GitFileStatus> = {};
    const descDiffHtml: Record<string, string> = {};
    if (!this.git.isRepo()) {
      return { gitStatus, descDiffHtml };
    }
    const statuses = statusByPath(this.git.status());
    for (const card of Object.values(board.cards)) {
      const file = cardFiles[card.id];
      if (file === undefined) {
        continue;
      }
      const status = statuses.get(file);
      if (status === undefined) {
        continue; // unchanged since HEAD
      }
      gitStatus[card.id] = status;

      const headCard = this.source.cardAtHead?.(card.id, (relPath) => this.git.readAtHead(relPath));
      const headDesc = headCard?.desc ?? '';
      const desc = card.desc ?? '';
      if (this.source.cardAtHead && hasMarkdownChanges(headDesc, desc)) {
        descDiffHtml[card.id] = renderMarkdownDiff(headDesc, desc, {
          plantUmlServer: plantUmlServerUrl,
          resolveImage: this.imageResolver(file),
        }).html;
      }
    }
    return { gitStatus, descDiffHtml };
  }

  /** Rewrites workspace image sources to webview URIs, relative to `fromRelPath`. */
  private imageResolver(fromRelPath = ''): (src: string) => string | undefined {
    const root = this.root;
    if (root === undefined) {
      return () => undefined;
    }
    return makeImageResolver(fromRelPath, (rel) =>
      this.panel.webview
        .asWebviewUri(vscode.Uri.file(path.join(root, ...rel.split('/'))))
        .toString(),
    );
  }

  private postData(): void {
    const board = this.source.getBoard();
    if (!board) {
      return;
    }
    this.panel.title = board.name;
    const config = this.source.getConfig();

    // Every content block (descriptions, comment journal entries) is rendered
    // through the one shared renderer used by the Docs and Decision views:
    // GitHub Flavored Markdown, Mermaid, and PlantUML.
    const server = plantUmlServer();
    const render = (md: string, from = ''): string =>
      renderMarkdownWithDiagrams(md, {
        plantUmlServer: server,
        resolveImage: this.imageResolver(from),
      }).html;
    const descHtml: Record<string, string> = {};
    const commentHtml: Record<string, string[]> = {};
    const cardFiles: Record<string, string> = {};
    for (const card of Object.values(board.cards)) {
      if (card.desc) {
        descHtml[card.id] = render(card.desc, this.source.cardFilePath?.(card.id));
      }
      if (card.comments?.length) {
        commentHtml[card.id] = card.comments.map((c) =>
          render(c.text, this.source.cardFilePath?.(card.id)),
        );
      }
      const file = this.source.cardFilePath?.(card.id);
      if (file) {
        cardFiles[card.id] = file;
      }
    }

    // Gate and column prompts are authored markdown, so they go through the
    // same renderer as descriptions and comments — one renderer, every block.
    const gatePromptHtml: Record<string, string> = {};
    for (const { key, prompt } of collectGatePrompts(board.columns)) {
      gatePromptHtml[key] = render(prompt);
    }
    const columnPromptHtml: Record<string, string> = {};
    for (const column of board.columns) {
      if (column.prompt) {
        columnPromptHtml[column.id] = render(column.prompt);
      }
    }

    const { gitStatus, descDiffHtml } = this.gitState(board, cardFiles, server);

    const message: DataMessage = {
      type: 'data',
      boardId: this.source.id,
      board,
      config,
      boardPath: this.source.displayPath(),
      descHtml,
      commentHtml,
      readingWidth: resolveReadingWidth(),
      commentAuthor: resolveCommentAuthor(this.root),
      capabilities: this.source.capabilities,
      cardFiles,
      gatePromptHtml,
      columnPromptHtml,
      gitStatus,
      descDiffHtml,
    };
    void this.panel.webview.postMessage(message);
  }

  private onMessage(msg: unknown): void {
    // Inbound messages are untrusted: narrow to the protocol union by
    // validating the discriminant and payload fields at runtime.
    if (!msg || typeof msg !== 'object') {
      return;
    }
    const m = msg as Record<string, unknown>;
    switch (m['type'] as WebviewToHostMessage['type']) {
      case 'ready': {
        this.webviewReady = true;
        for (const queued of this.pendingBounces.splice(0)) {
          void this.panel.webview.postMessage({ type: 'bounce', message: queued });
        }
        this.postData();
        if (this.pendingCardId) {
          const msg: OpenCardMessage = { type: 'openCard', cardId: this.pendingCardId };
          this.pendingCardId = undefined;
          void this.panel.webview.postMessage(msg);
        }
        break;
      }
      case 'moveCard': {
        if (
          typeof m['cardId'] === 'string' &&
          typeof m['toColumn'] === 'string' &&
          typeof m['index'] === 'number'
        ) {
          this.handleMove(
            m['cardId'],
            m['toColumn'],
            m['index'],
            m['override'] === true,
            typeof m['reason'] === 'string' ? m['reason'] : undefined,
          );
        }
        break;
      }
      case 'setField': {
        if (typeof m['cardId'] === 'string' && typeof m['fieldId'] === 'string') {
          const value = m['value'];
          const ok =
            value === null ||
            typeof value === 'string' ||
            typeof value === 'number' ||
            typeof value === 'boolean' ||
            (Array.isArray(value) && value.every((v) => typeof v === 'string'));
          if (ok) {
            this.source.setCardField?.(
              m['cardId'],
              m['fieldId'],
              (value as CustomFieldValue | null) ?? undefined,
            );
          }
        }
        break;
      }
      case 'addComment': {
        if (typeof m['cardId'] === 'string' && typeof m['text'] === 'string') {
          const text = m['text'].trim();
          const who = sanitizeAuthor(typeof m['who'] === 'string' ? m['who'] : '');
          if (text && this.source.addComment) {
            const author = who || resolveCommentAuthor(this.root);
            this.source.addComment(m['cardId'], author, text);
            // Persist an edited name so it sticks across sessions.
            const config = vscode.workspace.getConfiguration('repodoc');
            if (who && who !== (config.get<string>('commentAuthor') ?? '').trim()) {
              void config.update('commentAuthor', who, vscode.ConfigurationTarget.Global);
            }
          }
        }
        break;
      }
      case 'copyRef': {
        if (typeof m['cardId'] === 'string') {
          void copyRefToClipboard(this.source.cardRef(m['cardId']));
        }
        break;
      }
      case 'openFile': {
        if (typeof m['path'] === 'string') {
          const line = m['line'];
          const endLine = m['endLine'];
          const lineOk =
            line === undefined || (typeof line === 'number' && Number.isFinite(line) && line > 0);
          const endOk =
            endLine === undefined ||
            (typeof endLine === 'number' && Number.isFinite(endLine) && endLine > 0);
          if (lineOk && endOk) {
            void this.openFile(
              m['path'],
              typeof line === 'number' ? line : undefined,
              typeof endLine === 'number' ? endLine : undefined,
            );
          }
        }
        break;
      }
      case 'addCard': {
        if (typeof m['column'] === 'string' && typeof m['title'] === 'string') {
          const title = m['title'].trim();
          if (title) {
            this.source.addCard(m['column'], title);
          }
        }
        break;
      }
      case 'addColumn': {
        void this.promptAddColumn();
        break;
      }
      case 'addChecklistItem': {
        if (typeof m['cardId'] === 'string' && typeof m['text'] === 'string') {
          const text = m['text'].trim();
          if (text) {
            this.source.addChecklistItem?.(m['cardId'], text);
          }
        }
        break;
      }
      case 'setDescription': {
        if (typeof m['cardId'] === 'string' && typeof m['text'] === 'string') {
          // The editor was opened over a value; refuse to write over anything
          // else that has since landed in the file (see editConflict.ts).
          if (this.baseIsStale(m['cardId'], 'description', m['base'])) {
            break;
          }
          this.source.setCardDescription?.(m['cardId'], m['text']);
        }
        break;
      }
      case 'updateMeta': {
        if (typeof m['cardId'] === 'string' && m['patch'] && typeof m['patch'] === 'object') {
          const patch = sanitizeMetaPatch(m['patch'] as Record<string, unknown>);
          if (patch) {
            // Only the title is edited over a value the webview was showing;
            // every other key is set from a control that renders the stored
            // value, so only a title patch carries — and needs — a base.
            if (
              patch.title !== undefined &&
              this.baseIsStale(m['cardId'], 'title', m['baseTitle'])
            ) {
              break;
            }
            this.source.updateCardMeta?.(m['cardId'], patch);
          }
        }
        break;
      }
      case 'recordGatePass': {
        if (
          typeof m['cardId'] === 'string' &&
          typeof m['gateId'] === 'string' &&
          typeof m['result'] === 'string'
        ) {
          const result = m['result'].replace(/[\r\n]/g, ' ').trim();
          // The gate id is written into the card body, so it must name a gate
          // the board declares — never free text from the webview.
          const gateId = this.knownGateId(m['gateId']);
          if (result && gateId !== undefined) {
            this.source.recordGateEvidence?.(
              m['cardId'],
              gateId,
              result,
              resolveCommentAuthor(this.root),
            );
          }
        }
        break;
      }
      case 'setScenario': {
        const index = scenarioIndex(m['index']);
        const name = scenarioName(m['name']);
        const steps = stepArray(m['steps']);
        if (typeof m['cardId'] === 'string' && index !== undefined && name && steps) {
          // The block was opened over a scenario; refuse to write over anything
          // else that has since landed in the file (see editConflict.ts).
          if (this.scenarioBaseIsStale(m['cardId'], index, m['base'])) {
            break;
          }
          this.source.setScenario?.(m['cardId'], index, { name, steps });
        }
        break;
      }
      case 'addScenario': {
        const name = scenarioName(m['name']);
        const steps = stepArray(m['steps']);
        if (typeof m['cardId'] === 'string' && name && steps) {
          this.source.addScenario?.(m['cardId'], { name, steps });
        }
        break;
      }
      case 'removeScenario': {
        const index = scenarioIndex(m['index']);
        if (typeof m['cardId'] === 'string' && index !== undefined) {
          this.source.removeScenario?.(m['cardId'], index);
        }
        break;
      }
      case 'toggleCheck': {
        if (typeof m['cardId'] === 'string' && typeof m['index'] === 'number') {
          this.source.toggleChecklistItem?.(m['cardId'], m['index']);
        }
        break;
      }
      default:
        break;
    }
  }

  /**
   * Whether a save must be refused because the value it was opened over is not
   * what the store holds now — or because it did not say what it was opened
   * over at all. A refusal writes nothing and tells the webview what is stored
   * instead, so it can offer Reload / Keep mine rather than losing a side.
   */
  /**
   * The scenario half of {@link baseIsStale}. A scenario is addressed by index
   * and carries two fields, so both sides are flattened by `scenarioBaseText`
   * and compared verbatim like any other managed edit. An index that no longer
   * names a scenario is itself a conflict: the file has moved under the editor.
   */
  private scenarioBaseIsStale(cardId: string, index: number, rawBase: unknown): boolean {
    const base = editBase(rawBase);
    if (base === undefined) {
      console.warn('RepoDoc: refused a scenario save that carried no base value.');
      return true;
    }
    const scenario = this.source.getBoard()?.cards[cardId]?.scenarios?.[index];
    const current = scenario === undefined ? '' : scenarioBaseText(scenario.name, scenario.steps);
    if (!hasEditConflict(base, current)) {
      return false;
    }
    const message: EditConflictMessage = {
      type: 'editConflict',
      cardId,
      field: 'scenario',
      current,
      index,
    };
    void this.panel.webview.postMessage(message);
    return true;
  }

  private baseIsStale(cardId: string, field: EditField, rawBase: unknown): boolean {
    const base = editBase(rawBase);
    if (base === undefined) {
      // A message from a webview that predates this check. Refusing it is the
      // point: it cannot say what it was opened over, so it cannot be trusted
      // to overwrite anything.
      console.warn(`RepoDoc: refused a ${field} save that carried no base value.`);
      return true;
    }
    const card = this.source.getBoard()?.cards[cardId];
    const current = (field === 'title' ? card?.title : card?.desc) ?? '';
    if (!hasEditConflict(base, current)) {
      return false;
    }
    const message: EditConflictMessage = { type: 'editConflict', cardId, field, current };
    void this.panel.webview.postMessage(message);
    return true;
  }

  /**
   * `raw` (CR/LF stripped) when it names a gate declared on one of the board's
   * columns, else undefined. Recording evidence for anything else would let the
   * webview write arbitrary lines into a card's `## Gates` section.
   */
  private knownGateId(raw: string): string | undefined {
    const gateId = raw.replace(/[\r\n]/g, '');
    const columns = this.source.getBoard()?.columns ?? [];
    const declared = columns.some((column) =>
      [...(column.enter ?? []), ...(column.exit ?? [])].some((gate) => gate.id === gateId),
    );
    return declared ? gateId : undefined;
  }

  /**
   * Ask core to move the card. When gates block and the move carries no usable
   * override, nothing is written and the webview is told why so it can show the
   * blocked-move dialog; an override without a reason is refused outright.
   */
  private handleMove(
    cardId: string,
    toColumn: string,
    index: number,
    override: boolean,
    reason?: string,
  ): void {
    const why = (reason ?? '').replace(/[\r\n]/g, ' ').trim();
    // The gate policy itself lives in core (RepoDocStore.moveCardGated), so the
    // webview and `repodoc card move` refuse, override and journal identically.
    // Same identity rule as comments, so both hosts write the same name.
    const result = this.source.moveCardGated(
      cardId,
      toColumn,
      index,
      override && why ? { override: { who: resolveCommentAuthor(this.root), reason: why } } : {},
    );
    if (result.ok) {
      return; // the store fired, which re-posts the board
    }
    if (!('blocked' in result)) {
      // The move was refused (duplicate slugs, an unknown column…) or only
      // half-completed (renumber-failed). Re-post either way — the webview
      // moved the card optimistically and must be shown what the files say —
      // and tell the user, or the board silently snapping back is the only
      // signal they get.
      this.postData();
      void vscode.window.showWarningMessage(`RepoDoc: ${storeErrorMessage(result.error)}`);
      return;
    }
    if (override) {
      // The CLI refuses `--override` without `--reason`; the UI must not write a
      // weaker audit line than an agent does.
      void vscode.window.showWarningMessage(
        'RepoDoc: an override needs a reason — say why the gate was bypassed.',
      );
      return;
    }
    const server = plantUmlServer();
    const message: MoveBlockedMessage = {
      type: 'moveBlocked',
      cardId,
      toColumn,
      results: result.blocked.map((r) => {
        const gate = toBlockedGate(r);
        gate.promptHtml = renderMarkdownWithDiagrams(gate.prompt ?? '', {
          plantUmlServer: server,
          resolveImage: this.imageResolver(''),
        }).html;
        return gate;
      }),
    };
    void this.panel.webview.postMessage(message);
  }

  /**
   * Open a repo file referenced from a comment link and reveal an optional line
   * range — through the same containment-checked helper the commands use.
   */
  private async openFile(rel: string, line?: number, endLine?: number): Promise<void> {
    await openRepoFile(
      this.root,
      rel,
      line === undefined ? undefined : { line, ...(endLine === undefined ? {} : { endLine }) },
    );
  }

  private async promptAddColumn(): Promise<void> {
    if (!this.source.addColumn) {
      return;
    }
    const name = await vscode.window.showInputBox({ prompt: 'List name' });
    if (name?.trim()) {
      this.source.addColumn(name.trim());
    }
  }

  private getHtml(webview: vscode.Webview): string {
    return buildWebviewHtml({
      webview,
      extensionUri: this.extensionUri,
      title: 'RepoDoc Board',
      bodyHtml: '  <div id="app"></div>',
      stylesheets: ['base.css', 'board.css'],
      scriptFileName: 'board.js',
      // Mermaid backs diagrams inside content blocks (descriptions, comments).
      extraScripts: ['mermaid.min.js'],
      // PlantUML content blocks load images from the configured/local server.
      extraImgSrc: ['https:', 'data:', 'http://localhost:*', 'http://127.0.0.1:*'],
    });
  }
}

/**
 * A scenario index from the webview: a non-negative integer, else undefined.
 * The index addresses a line span in a user's source file, so a float or a
 * negative number is refused rather than coerced into addressing something.
 */
function scenarioIndex(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/** A scenario name: one non-empty line, or undefined. */
function scenarioName(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  // One line: a newline in a name would forge Gherkin structure. Core collapses
  // it too — this is the host refusing to pass on what it cannot mean.
  const name = value.replace(/\s+/g, ' ').trim();
  return name === '' ? undefined : name;
}

/** A scenario body: an array of strings (possibly empty), or undefined. */
function stepArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((v) => typeof v === 'string')
    ? (value as string[])
    : undefined;
}

/** Panel identity: two surfaces may share an id, so the kind is part of it. */
function panelKey(kind: BoardSource['kind'], id: string): string {
  return `${kind}:${id}`;
}

/** The comment author: the setting when set, else the local git identity. */
function resolveCommentAuthor(root: string | undefined): string {
  const configured = sanitizeAuthor(
    vscode.workspace.getConfiguration('repodoc').get<string>('commentAuthor') ?? '',
  );
  return configured || localIdentity(root);
}

/** One line, trimmed, capped — author names never carry markup or newlines. */
function sanitizeAuthor(raw: string): string {
  return raw
    .replace(/[\r\n*]/g, ' ')
    .trim()
    .slice(0, 60);
}

/** Writes a card reference to the clipboard and confirms briefly in the status bar. */
export async function copyRefToClipboard(ref: string | undefined): Promise<void> {
  if (!ref) {
    void vscode.window.showWarningMessage('RepoDoc: could not build a reference for that card.');
    return;
  }
  await vscode.env.clipboard.writeText(ref);
  vscode.window.setStatusBarMessage(`RepoDoc: copied ${ref.split(' — ')[0] ?? ref}`, 3000);
}
