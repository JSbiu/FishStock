import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import test, { type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import type { registerBackupCommands } from '../commands/registerBackupCommands';
import { HoldingsRepository } from '../storage/holdingsRepository';
import { applyBackup, backupChanges, parseBackup } from '../storage/localBackup';
import { StatusBarDisplayStore } from '../storage/statusBarDisplayStore';
import { StatusBarRotationStore } from '../storage/statusBarRotationStore';
import { ViewOptionsStore } from '../storage/viewOptionsStore';
import {
  createDefaultFundWatchlist, createDefaultFuturesWatchlist, WatchlistRepository,
} from '../storage/watchlistRepository';

async function harness(context: TestContext) {
  const data = new Map<string, unknown>();
  let failAt = '';
  const store = {
    get: <T>(key: string) => data.get(key) as T | undefined,
    update: async (key: string, value: unknown) => {
      if (key === failAt) {
        throw new Error('disk full');
      }
      data.set(key, structuredClone(value));
    },
  };
  const options = {
    stock: new WatchlistRepository(store),
    fund: new WatchlistRepository(store, { storageKey: 'fund', createDefault: createDefaultFundWatchlist }),
    futures: new WatchlistRepository(store, { storageKey: 'futures', createDefault: createDefaultFuturesWatchlist }),
    portfolio: new HoldingsRepository(store), views: new ViewOptionsStore(store),
    rotation: new StatusBarRotationStore(store), display: new StatusBarDisplayStore(store),
  };
  for (const repo of Object.values(options)) {
    await repo.load();
  }
  await options.display.setMode('fixed', 'stock:00700.HK');
  await options.portfolio.replacePortfolio([{
    kind: 'stock', symbol: '00700.HK', market: 'HK', id: '1', quantity: 123,
    averageCost: 350, tag: '核心',
  }], { currency: 'HKD', amount: 12345 });
  const directory = mkdtempSync(join(tmpdir(), 'fishstock-backup-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = { scheme: 'file', fsPath: join(directory, '自选和持仓.json') };
  const state = {
    get content() { return readFileSync(file.fsPath, 'utf8'); },
    set content(json: string) { writeFileSync(file.fsPath, json); },
    confirm: true, blocked: false, refresh: 0, error: '',
    failAt: (key: string) => { failAt = key; },
  };
  const actions = new Map<string, () => Promise<void>>();
  const settings = new Map<string, unknown>([['holdings.hkdToCnyRate', null]]);
  const vscode = {
    commands: { registerCommand: (id: string, action: () => Promise<void>) => actions.set(id, action) },
    env: {}, Uri: { file: () => file }, ConfigurationTarget: { Global: 1 },
    workspace: { getConfiguration: () => ({
      inspect: (key: string) => ({ globalValue: settings.get(key) }),
      update: async (key: string, value: unknown) => settings.set(key, value),
    }) },
    window: {
      showWarningMessage: async (_: string, _options: unknown, action: string) =>
        action === '确认覆盖' && !state.confirm ? undefined : action,
      showErrorMessage: async (message: string) => { state.error = message; },
      showSaveDialog: async () => file, showOpenDialog: async () => [file],
      setStatusBarMessage: () => {},
    },
  };
  const path = require.resolve('../commands/registerBackupCommands');
  const localRequire = createRequire(path);
  const exports = {} as { registerBackupCommands: typeof registerBackupCommands };
  runInNewContext(readFileSync(path, 'utf8'), {
    exports, Error, require: (key: string) => key === 'vscode' ? vscode : localRequire(key),
  });
  exports.registerBackupCommands({ ...options, blocked: () => state.blocked, refresh: () => { state.refresh++; } });
  const run = (command: string) => actions.get('fishStock.' + command + 'Backup')!();
  await run('export');
  assert.ok(state.content, state.error);
  return { ...options, state, settings, run, data };
}

test('JSON backup round trip restores holdings, cash, groups and preferences only after confirmation', async (context) => {
  const { state, run, stock, portfolio, display, settings } = await harness(context);
  const saved = parseBackup(state.content);
  assert.equal(saved.portfolio.holdings[0].tag, '核心');
  assert.equal(saved.portfolio.cash?.amount, 12345);
  assert.equal(saved.display.fixedKey, 'stock:00700.HK');
  assert.equal(saved.settings['holdings.hkdToCnyRate'], null);
  await stock.clear();
  await portfolio.clear();
  await display.setMode('daily');
  settings.set('holdings.hkdToCnyRate', 0.85);
  state.confirm = false;
  await run('restore');
  assert.equal(portfolio.getSnapshot().holdings.length, 0);
  assert.equal(state.refresh, 0);
  state.confirm = true;
  await run('restore');
  assert.equal(state.error, '');
  assert.equal(state.refresh, 1);
  assert.deepEqual(stock.getSnapshot(), saved.stock);
  assert.deepEqual(portfolio.getSnapshot(), saved.portfolio);
  assert.equal(display.getFixedKey(), saved.display.fixedKey);
  assert.equal(settings.get('holdings.hkdToCnyRate'), null);
});

test('restore rejects incomplete backups, invalid holdings, crossed markets and extra settings', async (context) => {
  const { state, run, data } = await harness(context);
  const saved = parseBackup(state.content);
  const old = structuredClone(data);
  for (const invalid of [
    { ...saved, views: undefined }, { ...saved, version: 2 }, { ...saved, fund: saved.futures },
    { ...saved, settings: { arbitrary: true } }, { ...saved, settings: { 'holdings.hkdToCnyRate': 10 } },
    { ...saved, portfolio: { version: 1, holdings: [...saved.portfolio.holdings, ...saved.portfolio.holdings] } },
  ]) {
    state.content = JSON.stringify(invalid);
    await run('restore');
    assert.match(state.error, /无法读取/);
    assert.deepEqual(data, old);
    state.error = '';
  }
  state.blocked = true;
  await run('export');
  assert.equal(state.refresh, 0);
  assert.notEqual(state.content, JSON.stringify(saved, null, 2));
});

test('restore rolls back earlier writes in storage and in memory after a failed portfolio update', async (context) => {
  const { stock, portfolio, state, data, run } = await harness(context);
  await stock.clear();
  await portfolio.clear();
  const before = stock.getSnapshot();
  const previous = structuredClone(data);
  state.failAt('fishStock.holdings.v1');
  await run('restore');
  assert.match(state.error, /已撤销/);
  assert.deepEqual(data, previous);
  assert.deepEqual(stock.getSnapshot(), before);
  assert.equal(portfolio.getSnapshot().holdings.length, 0);
});

test('preview counts additions, changed costs and removals without disclosing costs', async (context) => {
  const { state } = await harness(context);
  const saved = parseBackup(state.content);
  const next = structuredClone(saved);
  next.stock.groups[0].stocks.shift();
  next.portfolio.holdings[0].averageCost = 421.57;
  next.portfolio.holdings.push({ ...next.portfolio.holdings[0], id: '2', symbol: '00005.HK' });
  const preview = backupChanges(saved, next);
  assert.match(preview, /新增 1，重复 \d+，变更 1，移除 1/);
  assert.doesNotMatch(preview, /421\.57|00700|12345/);
});

test('reports incomplete rollback and still reverts the remaining writes', async () => {
  const steps: number[] = [];
  const fail = async () => { throw new Error('failed'); };
  await assert.rejects(applyBackup([
    { write: async () => {}, undo: async () => { steps.push(1); } },
    { write: async () => {}, undo: fail },
    { write: fail, undo: async () => {} },
  ]), /部分数据未能还原/);
  assert.deepEqual(steps, [1]);
});
