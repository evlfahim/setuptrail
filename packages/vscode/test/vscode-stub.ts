/**
 * Minimal stub of the `vscode` module for unit tests.
 *
 * The real module only exists inside a VS Code host. This stub provides
 * just enough surface for the extension shell to be imported and for its
 * pure logic (tree model, event wiring) to be exercised in vitest.
 */

export class EventEmitter<T> {
  private listeners: Array<(value: T) => void> = [];
  readonly event = (listener: (value: T) => void): { dispose: () => void } => {
    this.listeners.push(listener);
    return {
      dispose: () => {
        this.listeners = this.listeners.filter((l) => l !== listener);
      },
    };
  };
  fire(value: T): void {
    for (const listener of this.listeners) listener(value);
  }
  dispose(): void {
    this.listeners = [];
  }
}

export class TreeItem {
  label: string;
  collapsibleState?: number;
  id?: string;
  description?: string;
  tooltip?: string;
  iconPath?: unknown;
  contextValue?: string;
  constructor(label: string, collapsibleState?: number) {
    this.label = label;
    this.collapsibleState = collapsibleState;
  }
}

export const TreeItemCollapsibleState = {
  None: 0,
  Collapsed: 1,
  Expanded: 2,
} as const;

export class ThemeIcon {
  constructor(readonly id: string) {}
}

export const window = {
  createTreeView: (_viewId: string, _options: unknown) => ({
    dispose: () => {},
  }),
  createTerminal: (_name: string) => ({
    show: (_preserveFocus?: boolean) => {},
    sendText: (_text: string, _shouldExecute?: boolean) => {},
    dispose: () => {},
  }),
  showInformationMessage: (_message: string) => Promise.resolve(undefined),
  showWarningMessage: (_message: string) => Promise.resolve(undefined),
  showErrorMessage: (_message: string) => Promise.resolve(undefined),
};

export const commands = {
  registerCommand: (
    command: string,
    handler: (...args: unknown[]) => unknown,
  ) => ({
    command,
    handler,
    dispose: () => {},
  }),
};

export const workspace = {
  workspaceFolders: undefined as Array<{ uri: { fsPath: string } }> | undefined,
};