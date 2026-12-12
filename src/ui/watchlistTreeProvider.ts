import {
  EventEmitter,
  ThemeColor,
  ThemeIcon,
  TreeItem,
  TreeItemCollapsibleState,
  Uri,
  type TreeDataProvider,
} from 'vscode';
import type { ColorConvention } from '../config';
import type { Quote, Stock, WatchGroup } from '../domain/models';
import { quoteDisplayKind, quoteOverview } from '../domain/quotePresentation';
import { applyViewOptions, type ViewMode } from '../domain/viewOptions';
import type { QuoteService } from '../data/quoteService';
import type { WatchlistRepository } from '../storage/watchlistRepository';
import { HOLDING_DECORATION_SCHEME } from './holdingFileDecorationProvider';
import {
  createQuoteTooltip,
  formatPercent,
  formatPrice,
  quoteStaleLabel,
} from './quoteTooltip';

export class GroupNode {
  public readonly kind = 'group';

  public constructor(public readonly group: WatchGroup) {}
}

export class StockNode {
  public readonly kind = 'stock';

  public constructor(
    public readonly groupId: string,
    public readonly stock: Stock,
    public readonly quote: Quote | undefined,
  ) {}
}

export type FishTreeNode = GroupNode | StockNode;

const NO_HOLDING_KEYS: ReadonlySet<string> = new Set();

export interface WatchlistTreeOptions {
  groupContextValue?: string;
  itemContextValue?: string;
}

function quoteDescription(stock: Stock, quote: Quote | undefined): string {
  const kind = quoteDisplayKind(quote);
  if (!quote || kind === 'unavailable') {
    return `${stock.symbol} · 暂不可用`;
  }
  if (kind === 'suspended') {
    return quote.price === null
      ? '停牌'
      : `${formatPrice(quote.price)} · 停牌`;
  }
  if (quote.price === null || quote.changePercent === null) {
    return `${stock.symbol} · 暂不可用`;
  }
  const suffix =
    kind === 'closed'
      ? ` · ${quote.sessionLabel ?? '休市'}`
      : kind === 'stale'
        ? ` · ${quoteStaleLabel(quote)}`
        : '';
  return `${formatPrice(quote.price)}  ${formatPercent(quote.changePercent)}${suffix}`;
}

function quoteIcon(
  quote: Quote | undefined,
  convention: ColorConvention,
): ThemeIcon {
  const kind = quoteDisplayKind(quote);
  if (kind === 'unavailable') {
    return new ThemeIcon('warning');
  }
  if (kind === 'suspended') {
    return new ThemeIcon('debug-pause');
  }
  if (kind === 'stale') {
    return new ThemeIcon('history');
  }
  if (kind === 'closed') {
    return new ThemeIcon('clock');
  }
  if (!quote) {
    return new ThemeIcon('warning');
  }
  if (quote.change === null || quote.change === 0) {
    return new ThemeIcon('dash');
  }
  const isUp = quote.change > 0;
  const color =
    convention === 'china'
      ? isUp
        ? 'charts.red'
        : 'charts.green'
      : isUp
        ? 'charts.green'
        : 'charts.red';
  return new ThemeIcon(isUp ? 'arrow-up' : 'arrow-down', new ThemeColor(color));
}

export class WatchlistTreeProvider implements TreeDataProvider<FishTreeNode> {
  private readonly emitter = new EventEmitter<FishTreeNode | undefined>();
  public readonly onDidChangeTreeData = this.emitter.event;

  public constructor(
    private readonly repository: WatchlistRepository,
    private readonly quotes: QuoteService,
    private colorConvention: ColorConvention,
    private readonly providerName: string,
    private readonly options: WatchlistTreeOptions = {},
    private viewMode: ViewMode = 'default',
    private holdingKeys: () => ReadonlySet<string> = () => NO_HOLDING_KEYS,
  ) {}

  public setColorConvention(value: ColorConvention): void {
    this.colorConvention = value;
    this.refresh();
  }

  public setHoldingKeys(resolver: () => ReadonlySet<string>): void {
    this.holdingKeys = resolver;
    this.refresh();
  }

  public setViewMode(mode: ViewMode): void {
    this.viewMode = mode;
    this.refresh();
  }

  public refresh(): void {
    this.emitter.fire(undefined);
  }

  public getGroupNodes(): GroupNode[] {
    return this.repository.getSnapshot().groups.map((group) => new GroupNode(group));
  }

  public getParent(element: FishTreeNode): GroupNode | undefined {
    if (!(element instanceof StockNode)) {
      return undefined;
    }
    const group = this.repository
      .getSnapshot()
      .groups.find((item) => item.id === element.groupId);
    return group ? new GroupNode(group) : undefined;
  }

  public getTreeItem(element: FishTreeNode): TreeItem {
    if (element instanceof GroupNode) {
      const item = new TreeItem(
        element.group.name,
        element.group.collapsed
          ? TreeItemCollapsibleState.Collapsed
          : TreeItemCollapsibleState.Expanded,
      );
      item.id = `group:${element.group.id}`;
      item.contextValue = this.options.groupContextValue ?? 'fishStock.group';
      const stocks = element.group.stocks;
      const overview = quoteOverview(stocks.map((stock) => ({
        stock, quote: this.quotes.get(stock.symbol),
      })));
      item.description = stocks.length ? overview.text : '0';
      item.tooltip = overview.detail;
      item.iconPath = new ThemeIcon(element.group.collapsed ? 'folder' : 'folder-opened');
      return item;
    }

    const name = element.stock.name ?? element.quote?.name ?? element.stock.symbol;
    const item = new TreeItem(name);
    item.id = `stock:${element.stock.id}`;
    if (this.holdingKeys().has(element.stock.symbol)) {
      item.resourceUri = Uri.parse(`${HOLDING_DECORATION_SCHEME}:${element.stock.symbol}`);
    }
    item.contextValue = this.options.itemContextValue ?? 'fishStock.stock';
    item.description = quoteDescription(element.stock, element.quote);
    item.tooltip = createQuoteTooltip(element.stock, element.quote, this.providerName);
    item.iconPath = quoteIcon(element.quote, this.colorConvention);
    item.command = {
      command: 'fishStock.openQuote',
      title: '打开行情',
      arguments: [element],
    };
    return item;
  }

  public getChildren(element?: FishTreeNode): FishTreeNode[] {
    const state = this.repository.getSnapshot();
    if (!element) {
      return this.getGroupNodes();
    }
    if (element instanceof GroupNode) {
      const group = state.groups.find((item) => item.id === element.group.id);
      if (!group) {
        return [];
      }
      const stocks = applyViewOptions(group.stocks, this.viewMode, (symbol) =>
        this.quotes.get(symbol),
      );
      return stocks.map((stock) => new StockNode(group.id, stock, this.quotes.get(stock.symbol)));
    }
    return [];
  }
}
