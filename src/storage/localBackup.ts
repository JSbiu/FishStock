import { isDeepStrictEqual } from 'node:util';
import {
  normalizeHoldingDescriptionFieldOrder,
  normalizeHoldingDescriptionFields,
  normalizeHoldingHkdRate,
} from '../domain/holdings';
import { normalizeHoldingSummaryMode } from '../domain/holdingGroups';
import type { HoldingsState, WatchlistState } from '../domain/models';
import { parseHoldingsState } from './holdingsRepository';
import { parseStatusBarDisplayState, type StatusBarDisplayState } from './statusBarDisplayStore';
import { parseStatusBarRotationState, type StatusBarRotationState } from './statusBarRotationStore';
import { parseViewOptionsState, type ViewOptionsState } from './viewOptionsStore';
import { parseWatchlistState } from './watchlistRepository';

export const displayKeys = [
  'holdings.treeViewFields', 'holdings.treeViewFieldOrder', 'holdings.summaryMode',
  'holdings.hkdToCnyRate', 'colorConvention', 'statusBar.rotationSeconds',
] as const;

export interface LocalBackup {
  format: 'FishStock';
  version: 1;
  stock: WatchlistState;
  fund: WatchlistState;
  futures: WatchlistState;
  portfolio: HoldingsState;
  views: ViewOptionsState;
  rotation: StatusBarRotationState;
  display: StatusBarDisplayState;
  settings: Partial<Record<typeof displayKeys[number], unknown>>;
}

function validSettings(settings: LocalBackup['settings']): boolean {
  return Object.entries(settings).every(([key, value]) => {
    switch (key) {
      case 'holdings.treeViewFields':
        return typeof value === 'object' && value !== null && !Array.isArray(value)
          && Object.entries(value).every(([field, flag]) =>
            Object.hasOwn(normalizeHoldingDescriptionFields(value), field) && typeof flag === 'boolean');
      case 'holdings.treeViewFieldOrder':
        return Array.isArray(value) && value.every((field, index) =>
          normalizeHoldingDescriptionFieldOrder(value)[index] === field);
      case 'holdings.hkdToCnyRate':
        return value === normalizeHoldingHkdRate(value);
      case 'holdings.summaryMode':
        return value === normalizeHoldingSummaryMode(value);
      case 'colorConvention':
        return value === 'china' || value === 'international';
      case 'statusBar.rotationSeconds':
        return typeof value === 'number' && value >= 3 && value <= 60;
      default:
        return false;
    }
  });
}

export function parseBackup(json: string): LocalBackup {
  const raw = JSON.parse(json) as Partial<LocalBackup>;
  if (raw?.format !== 'FishStock' || raw.version !== 1 || !raw.settings
    || typeof raw.settings !== 'object' || Array.isArray(raw.settings) || !validSettings(raw.settings)) {
    throw new Error('备份格式、版本或显示配置无效');
  }
  const parsed: LocalBackup = {
    format: 'FishStock', version: 1,
    stock: parseWatchlistState(raw.stock),
    fund: parseWatchlistState(raw.fund),
    futures: parseWatchlistState(raw.futures),
    portfolio: parseHoldingsState(raw.portfolio),
    views: parseViewOptionsState(raw.views),
    rotation: parseStatusBarRotationState(raw.rotation),
    display: parseStatusBarDisplayState(raw.display),
    settings: raw.settings,
  };
  // 本地升级允许回退；外部文件须完整匹配导出格式，不能静默替换用户数据。
  if (!isDeepStrictEqual(parsed, raw)
    || parsed.stock.groups.some(group => group.stocks.some(item => !['CN', 'HK'].includes(item.market)))
    || parsed.fund.groups.some(group => group.stocks.some(item => !/\.(SH|SZ)$/.test(item.symbol)))
    || parsed.futures.groups.some(group => group.stocks.some(item => item.market !== 'CNF'))) {
    throw new Error('备份字段不完整或品种错误');
  }
  return parsed;
}

function instruments(data: LocalBackup): Map<string, unknown> {
  const items = new Map<string, unknown>();
  for (const kind of ['stock', 'fund', 'futures'] as const) {
    for (const group of data[kind].groups) {
      for (const item of group.stocks) {
        items.set(kind + item.symbol, [group.name, item.name]);
      }
    }
  }
  for (const { symbol, name, kind, quantity, averageCost, tag } of data.portfolio.holdings) {
    items.set('holding' + symbol, [name, kind, quantity, averageCost, tag]);
  }
  return items;
}

export function backupChanges(before: LocalBackup, after: LocalBackup): string {
  const old = instruments(before);
  const next = instruments(after);
  let added = 0;
  let unchanged = 0;
  let changed = 0;
  for (const [key, value] of next) {
    if (!old.has(key)) {
      added++;
    } else if (isDeepStrictEqual(old.get(key), value)) {
      unchanged++;
    } else {
      changed++;
    }
  }
  const removed = old.size - unchanged - changed;
  const cash = isDeepStrictEqual(before.portfolio.cash, after.portfolio.cash) ? '不变' : '将替换';
  return `自选和持仓按品类分别统计：新增 ${added}，重复 ${unchanged}，变更 ${changed}，移除 ${removed}。\n`
    + `恢复后持仓 ${after.portfolio.holdings.length} 只，现金${cash}。分组、排序、状态栏和用户级显示设置将以备份为准。`;
}

export interface BackupChange {
  write(): PromiseLike<void>;
  undo(): PromiseLike<void>;
}

export async function applyBackup(changes: BackupChange[]): Promise<void> {
  const completed: BackupChange[] = [];
  try {
    for (const change of changes) {
      await change.write();
      completed.push(change);
    }
  } catch {
    let failed = false;
    for (const change of completed.reverse()) {
      try {
        await change.undo();
      } catch {
        failed = true;
      }
    }
    throw new Error(failed ? '恢复失败，部分数据未能还原，请核对本地数据。' : '恢复失败，已撤销本次写入。');
  }
}
