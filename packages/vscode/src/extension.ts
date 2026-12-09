/**
 * @setuptrail/vscode — the only package allowed to import `vscode`.
 *
 * It subscribes to @setuptrail/core events and renders a TreeView of
 * trail.yaml steps. The full extension lands in step 14; this shell
 * proves the workspace wiring compiles.
 */
import * as vscode from 'vscode';
import { coreBanner } from '@setuptrail/core';

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('setuptrail.banner', () => {
      void vscode.window.showInformationMessage(coreBanner());
    }),
  );
}

export function deactivate(): void {
  // no-op
}