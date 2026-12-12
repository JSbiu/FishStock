import {
  StatusBarAlignment,
  window,
  type Disposable,
  type StatusBarItem,
} from 'vscode';
import {
  calculateHoldingMetrics,
  DEFAULT_HOLDING_HKD_RATE,
  formatSignedPercent,
  formatWeightPercent,
  portfolioCoverage,
  summarizePortfolio,
} from '../domain/holdings';
import { quoteDisplayKind, quoteOverview } from '../domain/quotePresentation';
import type {
  Holding,
  HoldingsState,
  Quote,
  Stock,
  WatchlistState,
} from '../domain/models';
import type { QuoteService } from '../data/quoteService';
import type { StatusBarDisplayMode } from '../storage/statusBarDisplayStore';
import type { StatusBarGroupKind } from '../storage/statusBarRotationStore';
import { createHoldingTooltip } from './holdingTooltip';
import { createQuoteTooltip, formatPrice } from './quoteTooltip';

const SELECT_GROUPS_COMMAND = 'fishStock.selectStatusBarGroups';

function displayText(stock: Stock, quote: Quote | undefined): string {
  const name = stock.name ?? quote?.name ?? stock.symbol;
  const kind = quoteDisplayKind(quote);
  if (!quote || kind === 'unavailable') {
    return `$(warning) ${name} --`;
  }
  if (kind === 'suspended') {
    return quote.price === null
      ? `$(debug-pause) ${name} 停牌`
      : `$(debug-pause) ${name} ${formatPrice(quote.price)} 停牌`;
  }
  if (quote.price === null || quote.changePercent === null) {
    return `$(warning) ${name} --`;
  }
  const change = `${quote.changePercent >= 0 ? '+' : ''}${quote.changePercent.toFixed(2)}%`;
  if (kind === 'closed') {
    return `$(clock) ${name} ${formatPrice(quote.price)} ${change}`;
  }
  if (kind === 'stale') {
    return `$(history) ${name} ${formatPrice(quote.price)} ${change}`;
  }
  return `$(pulse) ${name} ${formatPrice(quote.price)} ${change}`;
}

function holdingDisplayText(holding: Holding, quote: Quote | undefined): string {
  const name = holding.name ?? quote?.name ?? holding.symbol;
  const metrics = calculateHoldingMetrics(holding, quote);
  const kind = quoteDisplayKind(quote);
  if (kind === 'suspended') {
    if (!metrics) {
      return `$(debug-pause) ${name} --`;
    }
    const profit = `${metrics.profit >= 0 ? '+' : ''}${metrics.profit.toLocaleString('zh-CN', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })} ${metrics.currency}`;
    const percent = `${metrics.returnPercent >= 0 ? '+' : ''}${metrics.returnPercent.toFixed(2)}%`;
    return `$(debug-pause) ${name} ${profit} (${percent})`;
  }
  if (!metrics) {
    return `$(warning) ${name} --`;
  }
  const profit = `${metrics.profit >= 0 ? '+' : ''}${metrics.profit.toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${metrics.currency}`;
  const percent = `${metrics.returnPercent >= 0 ? '+' : ''}${metrics.returnPercent.toFixed(2)}%`;
  if (kind === 'closed') {
    return `$(clock) ${name} ${profit} (${percent})`;
  }
  if (kind === 'stale') {
    return `$(history) ${name} ${profit} (${percent})`;
  }
  return `$(pulse) ${name} ${profit} (${percent})`;
}

export class StatusBarController implements Disposable {
  private readonly item: StatusBarItem;
  private allEntries: QuoteStatusBarEntry[] = [];
  private holdingSource?: HoldingStatusBarSource;
  private privacy = false;
  private quoteEntries: QuoteStatusBarEntry[] = [];
  private holdingEntries: HoldingStatusBarEntry[] = [];
  private quoteIndex = 0;
  private holdingIndex = 0;
  private timer: NodeJS.Timeout | undefined;
  private hasIncludedQuoteGroups = true;

  public constructor(
    private rotationIntervalMs: number,
    private mode: StatusBarDisplayMode = 'quotes',
    private fixedKey?: string,
  ) {
    this.item = window.createStatusBarItem(StatusBarAlignment.Left, 10);
    this.item.name = 'FishStock 行情与持仓';
    this.item.command = 'fishStock.openWatchlist';
    this.item.show();
    this.restartTimer();
    this.render();
  }

  public setSources(sources: readonly StatusBarSource[]): void {
    const currentKey = this.quoteEntries[this.quoteIndex]?.key;
    let includedGroupCount = 0;
    this.allEntries = sources.flatMap((source) =>
      source.state.groups.flatMap((group) => {
        const included = source.isGroupIncluded(group.id);
        if (included) {
          includedGroupCount++;
        }
        return group.stocks.map((stock) => ({
          key: `${source.kind}:${stock.symbol}`,
          included,
          stock,
          quotes: source.quotes,
          providerName: source.providerName,
          openCommand: source.openCommand,
        }));
      }),
    );
    this.quoteEntries = this.allEntries.filter((entry) => entry.included);
    this.hasIncludedQuoteGroups = includedGroupCount > 0;
    const currentIndex = currentKey
      ? this.quoteEntries.findIndex((entry) => entry.key === currentKey)
      : -1;
    if (currentIndex >= 0) {
      this.quoteIndex = currentIndex;
    } else if (this.quoteIndex >= this.quoteEntries.length) {
      this.quoteIndex = 0;
    }
    this.render();
  }

  public setHoldingSource(source: HoldingStatusBarSource): void {
    this.holdingSource = source;
    const currentKey = this.holdingEntries[this.holdingIndex]?.key;
    this.holdingEntries = source.state.holdings.map((holding) => ({
      key: `holding:${holding.id}`,
      holding,
      quoteOf: source.quoteOf,
      providerNameOf: source.providerNameOf,
      openCommand: source.openCommand,
    }));
    const currentIndex = currentKey
      ? this.holdingEntries.findIndex((entry) => entry.key === currentKey)
      : -1;
    if (currentIndex >= 0) {
      this.holdingIndex = currentIndex;
    } else if (this.holdingIndex >= this.holdingEntries.length) {
      this.holdingIndex = 0;
    }
    this.render();
  }

  public fixedChoices(): { label: string; description: string; key: string }[] {
    return this.allEntries.map(({ key, stock }) => ({
      key,
      label: stock.name ?? stock.symbol,
      description: stock.symbol + (key === this.fixedKey ? '（当前）' : ''),
    }));
  }

  public setPrivacy(enabled: boolean): void {
    this.privacy = enabled;
    this.render();
  }

  public setMode(mode: StatusBarDisplayMode, fixedKey?: string): void {
    this.fixedKey = fixedKey;
    this.mode = mode;
    this.render();
  }

  public configure(rotationIntervalMs: number): void {
    this.rotationIntervalMs = rotationIntervalMs;
    this.restartTimer();
  }

  public dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.item.dispose();
  }

  private restartTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
    }
    this.timer = setInterval(() => {
      if (this.mode === 'holdings') {
        if (this.holdingEntries.length > 0) {
          this.holdingIndex = (this.holdingIndex + 1) % this.holdingEntries.length;
        }
      } else if (this.quoteEntries.length > 0) {
        this.quoteIndex = (this.quoteIndex + 1) % this.quoteEntries.length;
      }
      this.render();
    }, this.rotationIntervalMs);
  }

  private render(): void {
    if (this.privacy && ['holdings', 'daily', 'portfolio'].includes(this.mode)) {
      this.item.text = '$(eye-closed) 持仓已隐藏';
      this.item.tooltip = '隐私模式已开启';
      this.item.command = 'fishStock.openHoldings';
      return;
    }
    if (this.mode === 'daily' || this.mode === 'portfolio') {
      this.renderPortfolio();
      return;
    }
    if (this.mode === 'overview' && this.quoteEntries.length) {
      const overview = quoteOverview(this.quoteEntries.map(({ stock, quotes }) => ({
        stock, quote: quotes.get(stock.symbol),
      })));
      this.item.text = overview.text;
      this.item.tooltip = '所选自选分组\n' + overview.detail;
      this.item.command = SELECT_GROUPS_COMMAND;
      return;
    }
    if (this.mode === 'holdings') {
      this.renderHolding();
      return;
    }
    this.renderQuote();
  }

  private renderPortfolio(): void {
    const source = this.holdingSource;
    this.item.command = 'fishStock.openHoldings';
    if (!source || (!source.state.holdings.length && !source.state.cash?.amount)) {
      this.item.text = '$(briefcase) 暂无持仓';
      this.item.tooltip = '点击打开 Holdings 添加持仓';
      return;
    }
    const { holdings, cash } = source.state;
    const s = summarizePortfolio(holdings, cash, source.quoteOf, new Date(), source.hkdRate);
    if (!s.currency) {
      this.item.text = '$(briefcase) 混币未合并';
      this.item.tooltip = '港币折算已关闭，请在持仓管理页查看分币种小计。';
      return;
    }
    const money = (value: number | null): string => value === null ? '—'
      : value.toLocaleString('zh-CN', {
        minimumFractionDigits: 2, maximumFractionDigits: 2, signDisplay: 'exceptZero',
      }) + ' ' + s.currency;
    const day = '今日 ' + money(s.dayProfit);
    const profit = s.returnPercent === null ? '—' : formatSignedPercent(s.returnPercent);
    const overview = `浮盈 ${profit} · 仓位 ${formatWeightPercent(s.investedPercent)}`;
    const count = this.mode === 'daily' ? s.dayItemCount : s.pricedItemCount;
    const partial = count < s.itemCount ? ` [${count}/${s.itemCount}]` : '';
    this.item.text = (s.staleItemCount ? '$(history) 含过期 ' : '$(briefcase) ')
      + (this.mode === 'daily' ? day : overview) + partial;
    this.item.tooltip = [
      day, overview, portfolioCoverage(s),
      s.hkdRate && `港币折算 ${s.hkdRate}${s.hkdRate === DEFAULT_HOLDING_HKD_RATE ? '（默认占位值）' : ''}`,
      '按当前数量估算，未计入当日交易及费用。第三方行情以券商为准。',
    ].filter(Boolean).join('\n');
  }

  private renderQuote(): void {
    const entry = this.mode === 'fixed'
      ? this.allEntries.find((candidate) => candidate.key === this.fixedKey)
      : this.quoteEntries[this.quoteIndex];
    if (!entry && this.mode === 'fixed') {
      this.item.text = '$(pin) 请选择标的';
      this.item.tooltip = '固定标的已移出自选，点击重新选择。';
      this.item.command = 'fishStock.selectStatusBarMode';
      return;
    }
    if (!entry) {
      this.item.text = this.hasIncludedQuoteGroups
        ? '$(pulse) FishStock'
        : '$(debug-pause) FishStock';
      this.item.tooltip = this.hasIncludedQuoteGroups
        ? '已选择的轮播分组暂无自选行情。点击重新选择轮播分组。'
        : '状态栏轮播已关闭。点击选择参与轮播的分组。';
      this.item.command = SELECT_GROUPS_COMMAND;
      return;
    }
    const quote = entry.quotes.get(entry.stock.symbol);
    this.item.text = displayText(entry.stock, quote);
    this.item.tooltip = createQuoteTooltip(
      entry.stock,
      quote,
      entry.providerName,
      '点击打开自选列表',
    );
    this.item.command = entry.openCommand;
  }

  private renderHolding(): void {
    const entry = this.holdingEntries[this.holdingIndex];
    if (!entry) {
      this.item.text = '$(briefcase) FishStock';
      this.item.tooltip = '暂无持仓。点击打开 Holdings 添加持仓。';
      this.item.command = 'fishStock.openHoldings';
      return;
    }
    const quote = entry.quoteOf(entry.holding);
    this.item.text = holdingDisplayText(entry.holding, quote);
    this.item.tooltip = createHoldingTooltip(
      entry.holding,
      quote,
      entry.providerNameOf(entry.holding),
      '点击打开持仓列表',
    );
    this.item.command = entry.openCommand;
  }
}

export interface StatusBarSource {
  kind: StatusBarGroupKind;
  state: WatchlistState;
  quotes: QuoteService;
  providerName: string;
  openCommand: string;
  isGroupIncluded(groupId: string): boolean;
}

export interface HoldingStatusBarSource {
  state: HoldingsState;
  hkdRate?: number | null;
  quoteOf(holding: Holding): Quote | undefined;
  providerNameOf(holding: Holding): string;
  openCommand: string;
}

interface QuoteStatusBarEntry {
  included: boolean;
  key: string;
  stock: Stock;
  quotes: QuoteService;
  providerName: string;
  openCommand: string;
}

interface HoldingStatusBarEntry {
  key: string;
  holding: Holding;
  quoteOf(holding: Holding): Quote | undefined;
  providerNameOf(holding: Holding): string;
  openCommand: string;
}
