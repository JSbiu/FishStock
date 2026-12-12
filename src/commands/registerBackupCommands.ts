import { readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  commands, ConfigurationTarget, env, Uri, window, workspace, type Disposable,
} from 'vscode';
import {
  applyBackup, backupChanges, displayKeys, parseBackup, type BackupChange, type LocalBackup,
} from '../storage/localBackup';
import type { WatchlistRepository } from '../storage/watchlistRepository';
import type { HoldingsRepository } from '../storage/holdingsRepository';
import type { ViewOptionsStore } from '../storage/viewOptionsStore';
import type { StatusBarDisplayStore } from '../storage/statusBarDisplayStore';
import type { StatusBarRotationStore } from '../storage/statusBarRotationStore';

interface BackupOptions {
  stock: WatchlistRepository;
  fund: WatchlistRepository;
  futures: WatchlistRepository;
  portfolio: HoldingsRepository;
  views: ViewOptionsStore;
  rotation: StatusBarRotationStore;
  display: StatusBarDisplayStore;
  blocked(): boolean;
  refresh(): void;
}

async function snapshot(options: BackupOptions): Promise<LocalBackup> {
  const config = workspace.getConfiguration('fishStock');
  const settings: LocalBackup['settings'] = {};
  for (const key of displayKeys) {
    const value = config.inspect(key)?.globalValue;
    if (value !== undefined) {
      settings[key] = value;
    }
  }
  return {
    format: 'FishStock', version: 1,
    stock: options.stock.getSnapshot(), fund: options.fund.getSnapshot(),
    futures: options.futures.getSnapshot(), portfolio: options.portfolio.getSnapshot(),
    views: options.views.getSnapshot(), rotation: await options.rotation.load(),
    display: await options.display.load(), settings,
  };
}

function changesFor(options: BackupOptions, before: LocalBackup, after: LocalBackup): BackupChange[] {
  const changes: BackupChange[] = [];
  function change<T>(old: T, next: T, write: (value: T) => PromiseLike<void>): void {
    if (!isDeepStrictEqual(old, next)) {
      changes.push({ write: () => write(next), undo: () => write(old) });
    }
  }
  for (const key of ['stock', 'fund', 'futures'] as const) {
    change(before[key], after[key], value => options[key].replace(value));
  }
  change(before.portfolio, after.portfolio, value => options.portfolio.replace(value));
  change(before.views, after.views, value => options.views.replace(value));
  change(before.rotation, after.rotation, value => options.rotation.replace(value));
  change(before.display, after.display, value => options.display.setMode(value.mode, value.fixedKey));
  for (const key of displayKeys) {
    change(before.settings[key], after.settings[key], value =>
      workspace.getConfiguration('fishStock').update(key, value, ConfigurationTarget.Global));
  }
  return changes;
}

export function registerBackupCommands(options: BackupOptions): Disposable[] {
  const filters = { 'FishStock JSON': ['json'] };
  let busy = false;
  async function run(restore: boolean): Promise<void> {
    if (busy) {
      return;
    }
    if (env.remoteName || options.blocked()) {
      await window.showWarningMessage('请在本地窗口关闭持仓隐私模式并处理未保存的持仓草稿后重试。');
      return;
    }
    busy = true;
    try {
      const action = restore ? '选择备份' : '选择保存位置';
      const answer = await window.showWarningMessage(
        '备份是明文 JSON，含自选、持仓数量、成本、标签和现金余额。',
        { modal: true, detail: restore ? '只打开可信的本地备份。预览后需再次确认覆盖。'
          : '请保存在私人目录，避免放入代码仓库或同步目录。' }, action);
      if (answer !== action) {
        return;
      }
      const file = restore
        ? (await window.showOpenDialog({ filters, canSelectMany: false, openLabel: '预览备份' }))?.[0]
        : await window.showSaveDialog({ filters, defaultUri: Uri.file(join(homedir(), 'FishStock.json')) });
      if (!file || options.blocked()) {
        return;
      }
      if (file.scheme !== 'file' || file.authority || !file.fsPath.toLowerCase().endsWith('.json')) {
        await window.showWarningMessage('请选择本机 .json 文件。');
        return;
      }
      const before = await snapshot(options);
      if (!restore) {
        const json = JSON.stringify(before, null, 2);
        parseBackup(json);
        await writeFile(file.fsPath, json, { encoding: 'utf8', mode: 0o600 });
        window.setStatusBarMessage('FishStock: 本地备份已导出', 3000);
        return;
      }
      const next = parseBackup(await readFile(file.fsPath, 'utf8'));
      const changes = changesFor(options, before, next);
      if (changes.length === 0) {
        await window.showInformationMessage('FishStock: 备份与当前数据一致。');
        return;
      }
      const choice = await window.showWarningMessage('用备份完整替换当前 FishStock 数据？', {
        modal: true, detail: backupChanges(before, next) + '\n本地独有的条目将被移除，覆盖后无法一键撤销。',
      }, '确认覆盖');
      if (choice !== '确认覆盖') {
        return;
      }
      if (options.blocked() || !isDeepStrictEqual(before, await snapshot(options))) {
        await window.showWarningMessage('本地状态已变化，请重新预览。');
        return;
      }
      try {
        await applyBackup(changes);
      } catch (error) {
        void window.showErrorMessage(error instanceof Error ? error.message : '恢复失败');
        return;
      } finally {
        options.refresh();
      }
      window.setStatusBarMessage('FishStock: 本地备份已恢复', 3000);
    } catch {
      await window.showErrorMessage(restore ? '无法读取备份，请检查文件权限、格式和数据。'
        : '无法导出备份，请检查显示设置和文件写入权限。');
    } finally {
      busy = false;
    }
  }
  return [
    commands.registerCommand('fishStock.exportBackup', () => run(false)),
    commands.registerCommand('fishStock.restoreBackup', () => run(true)),
  ];
}
