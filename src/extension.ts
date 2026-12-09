import * as vscode from 'vscode';
import { InheritanceStore } from './inheritanceStore';
import { InheritanceView } from './inheritanceView';
import { registerNavigationCommands } from './navigation';
import { createWorkspaceIndex } from './workspaceIndex';

let shutdown: (() => Promise<void>) | undefined;

/** Загружает индекс и регистрирует представление, команды и обработчики текущей активации. */
export async function activate(context: vscode.ExtensionContext) {
  const output = vscode.window.createOutputChannel('Python Inheritance', { log: true });
  output.info('Extension "vscode-python-inheritance" is now active!');
  const store = new InheritanceStore(context);
  try { await store.load(); } catch (error) { output.error(`Failed to load inheritance cache: ${error}`); }
  output.info(`Version ${store.version} is now ready!`);
  const view = new InheritanceView(context, store);
  /** Регистрирует команду с журналированием ошибок и уведомлением пользователя. */
  const registerCommand = (commandId: string, callback: (...args: any[]) => any) =>
    vscode.commands.registerCommand(commandId, async (...args: any[]) => {
      try { await callback(...args); }
      catch (err: any) {
        output.error(`Error executing command ${commandId}: ${err.message}`);
        if (err.stack) output.error(err.stack);
        vscode.window.showErrorMessage(`Python Inheritance error: ${err.message}`);
      }
    });
  const index = createWorkspaceIndex(context, store, output, view);
  context.subscriptions.push(output, view, vscode.languages.registerCodeLensProvider({ language: 'python' }, view),
    ...registerNavigationCommands(store, registerCommand),
    registerCommand('pythonInheritance.resetCache', async () => {
      await store.clear();
      vscode.window.showInformationMessage('Inheritance Cache cleared. Reload window to re-index.');
    }),
    registerCommand('pythonInheritance.reindex', () => index.runIndexing(true)));
  /** Останавливает таймеры индекса и сохраняет накопленные изменения при завершении. */
  shutdown = async () => {
    index.dispose();
    try { await store.save(); } catch (error) { output.error(`Failed to save inheritance cache during shutdown: ${error}`); }
  };
}

/** Завершает работу индекса текущей активации и ожидает сохранения кэша. */
export async function deactivate() { await shutdown?.(); }
