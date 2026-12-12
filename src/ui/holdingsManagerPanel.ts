import { randomUUID } from 'node:crypto';
import {
  env,
  Uri,
  ViewColumn,
  window,
  type Disposable,
  type WebviewPanel,
} from 'vscode';
import {
  materializeHoldingDraft,
  type HoldingDraftInput,
} from '../domain/holdingDraft';
import {
  cashBalanceOf,
  holdingDayChange,
  normalizeHoldingDescriptionFieldOrder,
  normalizeHoldingDescriptionFields,
  type HoldingDescriptionField,
  type HoldingDescriptionFields,
} from '../domain/holdings';
import {
  normalizeHoldingSummaryMode,
  type HoldingSummaryMode,
} from '../domain/holdingGroups';
import { quoteDisplayKind } from '../domain/quotePresentation';
import {
  applyHoldingAdjustment,
  type AdjustmentDirection,
  type HoldingAdjustmentResult,
} from '../domain/holdingAdjustment';
import type {
  CashBalance,
  Holding,
  HoldingCurrency,
  HoldingSearchResult,
  Quote,
} from '../domain/models';
import type { ColorConvention } from '../config';
import { buildQuoteUrl } from '../domain/quoteUrl';
import type { HoldingsRepository } from '../storage/holdingsRepository';
import { quoteStaleLabel } from './quoteTooltip';

const MANAGER_TITLE = 'FishStock 持仓管理';
const MANAGER_DIRTY_TITLE = `${MANAGER_TITLE}（有未保存更改）`;

export type HoldingsManagerFocus =
  | { type: 'search' }
  | { type: 'cash' }
  | { type: 'holding'; holdingId: string };

export interface HoldingsManagerOptions {
  repository: HoldingsRepository;
  search(query: string, signal?: AbortSignal): Promise<HoldingSearchResult[]>;
  watchlistEntries(): HoldingSearchResult[];
  quoteOf(holding: Pick<Holding, 'symbol' | 'market' | 'kind'>): Quote | undefined;
  refresh(): Promise<void>;
  afterSave(added: readonly Holding[]): Promise<void>;
  colorConvention(): ColorConvention;
  hkdRate(): number | null;
  setHkdRate(rate: number | null): Promise<void>;
  descriptionFields(): HoldingDescriptionFields;
  descriptionFieldOrder(): readonly HoldingDescriptionField[];
  summaryMode(): HoldingSummaryMode;
  setDescriptionDisplay(
    fields: HoldingDescriptionFields,
    order: readonly HoldingDescriptionField[],
  ): Promise<void>;
  setSummaryMode(mode: HoldingSummaryMode): Promise<void>;
}

interface ManagerQuoteFields {
  currentPrice: number | null;
  currency: HoldingCurrency;
  quoteState: Quote['state'] | 'missing';
  quoteStateLabel: string;
  dayChange: number | null;
}

interface ManagerRow extends ManagerQuoteFields {
  id?: string;
  symbol: string;
  market: 'CN' | 'HK';
  kind: Holding['kind'];
  name: string;
  quantity: unknown;
  averageCost: unknown;
  tag: unknown;
}

interface ManagerSearchResult extends ManagerQuoteFields {
  symbol: string;
  market: 'CN' | 'HK';
  kind: Holding['kind'];
  name: string;
  abbreviation?: string;
}

interface AdjustmentPayload {
  symbol: string;
  direction: AdjustmentDirection;
  quantity: number;
  price: number;
}

interface AdjustmentBaseline {
  quantity: number;
  averageCost: number;
}

interface AdjustmentOutcome {
  before: AdjustmentBaseline;
  result: HoldingAdjustmentResult;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败';
}

function formatQuantityValue(value: number): string {
  return value.toLocaleString('zh-CN');
}

function formatPriceValue(value: number): string {
  return value.toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  });
}

function formatAmountValue(value: number): string {
  return value.toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function formatSignedAmount(value: number): string {
  return `${value >= 0 ? '+' : '-'}${formatAmountValue(Math.abs(value))}`;
}

function adjustmentMessage(
  payload: AdjustmentPayload,
  before: AdjustmentBaseline,
  result: HoldingAdjustmentResult,
): string {
  const traded = `${formatQuantityValue(payload.quantity)} @ ${formatPriceValue(payload.price)}`;
  if (payload.direction === 'buy') {
    return `已加仓 ${traded}：平均成本 ${formatPriceValue(before.averageCost)} → ${formatPriceValue(result.averageCost)}`;
  }
  const realized = `已实现盈亏 ${formatSignedAmount(result.realizedProfit)} 不计入`;
  if (result.cleared) {
    return `已清仓 ${traded}：保存后移除该持仓，${realized}`;
  }
  return `已减仓 ${traded}：平均成本保持 ${formatPriceValue(result.averageCost)}，${realized}`;
}

function readAdjustmentPayload(
  message: Record<string, unknown>,
): AdjustmentPayload | undefined {
  const symbol = typeof message.symbol === 'string' ? message.symbol.trim() : '';
  const direction: AdjustmentDirection | undefined =
    message.direction === 'buy' || message.direction === 'sell'
      ? message.direction
      : undefined;
  if (!symbol || direction === undefined) {
    return undefined;
  }
  return {
    symbol,
    direction,
    quantity: Number(message.quantity),
    price: Number(message.price),
  };
}

function readDraftInputs(value: unknown): HoldingDraftInput[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.map((row) => {
    if (!isRecord(row)) {
      return {};
    }
    return {
      ...(row.id !== undefined ? { id: row.id } : {}),
      symbol: row.symbol,
      tag: row.tag,
      quantity: row.quantity,
      averageCost: row.averageCost,
    };
  });
}

function readCashInput(value: unknown): CashBalance | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  // 页面可能发 number 或数字字符串；null / 布尔 / 数组 / 空白经 Number() 也会变成 0 或 1，这里明确拒绝。
  const rawAmount = value.amount;
  const amount = typeof rawAmount === 'number'
    ? rawAmount
    : typeof rawAmount === 'string' && rawAmount.trim()
      ? Number(rawAmount)
      : NaN;
  if (!Number.isFinite(amount) || amount < 0) {
    return undefined;
  }
  if (value.currency !== 'CNY' && value.currency !== 'HKD') {
    return undefined;
  }
  return { amount, currency: value.currency };
}

function toDraftInputs(holdings: readonly Holding[]): HoldingDraftInput[] {
  return holdings.map((holding) => ({
    id: holding.id,
    symbol: holding.symbol,
    tag: holding.tag ?? '',
    quantity: String(holding.quantity),
    averageCost: String(holding.averageCost),
  }));
}

function quoteFields(
  instrument: Pick<Holding, 'symbol' | 'market' | 'kind'>,
  quoteOf: HoldingsManagerOptions['quoteOf'],
): ManagerQuoteFields {
  const quote = quoteOf(instrument);
  const currency: HoldingCurrency = instrument.market === 'HK' ? 'HKD' : 'CNY';
  if (!quote || quote.state === 'error' || quote.price === null || quote.price <= 0) {
    return {
      currentPrice: null,
      currency,
      quoteState: quote?.state ?? 'missing',
      quoteStateLabel: '暂不可用',
      dayChange: null,
    };
  }
  return {
    currentPrice: quote.price,
    currency,
    quoteState: quote.state,
    quoteStateLabel: quoteStateLabelOf(quote),
    dayChange: quote.previousClose !== null && quote.previousClose > 0 ? holdingDayChange(quote) : null,
  };
}

function quoteStateLabelOf(quote: Quote): string {
  const kind = quoteDisplayKind(quote);
  if (kind === 'suspended') {
    return '停牌';
  }
  if (kind === 'stale') {
    return quoteStaleLabel(quote);
  }
  const fallback = kind === 'closed' ? '休市' : '实时';
  return quote.sessionLabel ?? fallback;
}

export class HoldingsManagerPanel implements Disposable {
  private privacy = false;
  private panel: WebviewPanel | undefined;
  private draft: HoldingDraftInput[] | undefined;
  private cashDraft: CashBalance | undefined;
  private cashDraftInvalid = false;
  private dirty = false;
  private pendingFocus: HoldingsManagerFocus | undefined;
  private searchController: AbortController | undefined;
  private readonly allowedNewInstruments = new Map<string, HoldingSearchResult>();
  private disposing = false;
  private webviewReady = false;
  private saveOperation: Promise<boolean> | undefined;
  private saveError: string | undefined;

  public constructor(private readonly options: HoldingsManagerOptions) {}

  public setPrivacy(enabled: boolean): void {
    this.privacy = enabled;
    if (this.webviewReady) {
      void this.panel?.webview.postMessage({ type: 'privacy', enabled });
    }
  }

  public get hasPendingEdits(): boolean {
    return this.dirty || Boolean(this.saveOperation);
  }

  public show(focus?: HoldingsManagerFocus): void {
    this.pendingFocus = focus;
    if (this.panel) {
      this.panel.reveal(ViewColumn.Active, true);
      if (this.webviewReady) {
        this.pendingFocus = undefined;
        if (focus) {
          void this.panel.webview.postMessage({ type: 'focus', focus });
        }
      }
      return;
    }

    const panel = window.createWebviewPanel(
      'fishStock.holdingsManager',
      this.dirty ? MANAGER_DIRTY_TITLE : MANAGER_TITLE,
      ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
      },
    );
    this.panel = panel;
    this.syncPanelTitle();
    this.webviewReady = false;
    panel.webview.html = this.html();
    panel.webview.onDidReceiveMessage((message: unknown) => {
      void this.handleMessage(message);
    });
    panel.onDidDispose(() => {
      this.cancelSearch();
      this.panel = undefined;
      this.webviewReady = false;
      if (!this.disposing && this.dirty && this.draft) {
        void this.confirmUnsavedDraft();
      }
    });
  }

  public updateQuotes(): void {
    if (this.panel && this.webviewReady) {
      void this.panel.webview.postMessage({
        type: 'quoteUpdate',
        colorConvention: this.options.colorConvention(),
        hkdRate: this.options.hkdRate(),
        quotes: this.managerRows().map((row) => ({
          symbol: row.symbol,
          currentPrice: row.currentPrice,
          currency: row.currency,
          quoteState: row.quoteState,
          quoteStateLabel: row.quoteStateLabel,
          dayChange: row.dayChange,
        })),
      });
    }
  }

  public repositoryChanged(): void {
    if (this.dirty) {
      this.updateQuotes();
      return;
    }
    this.draft = undefined;
    this.cashDraft = undefined;
    this.cashDraftInvalid = false;
    this.postState();
  }

  public descriptionDisplayChanged(): void {
    if (this.panel && this.webviewReady) {
      this.postDescriptionDisplay();
    }
  }

  public summaryModeChanged(): void {
    if (this.panel && this.webviewReady) {
      this.postSummaryMode();
    }
  }

  public dispose(): void {
    this.disposing = true;
    this.cancelSearch();
    this.panel?.dispose();
    this.panel = undefined;
  }

  private currentDraft(): HoldingDraftInput[] {
    return this.draft ?? toDraftInputs(this.options.repository.getSnapshot().holdings);
  }

  private currentCash(): CashBalance {
    return this.cashDraft ?? cashBalanceOf(this.options.repository.getSnapshot());
  }

  private managerRows(): ManagerRow[] {
    const existingById = new Map(
      this.options.repository.getSnapshot().holdings.map((holding) => [holding.id, holding]),
    );
    return this.currentDraft().flatMap((input) => {
      const existing = typeof input.id === 'string'
        ? existingById.get(input.id)
        : undefined;
      const symbol = typeof input.symbol === 'string' ? input.symbol : '';
      const instrument = existing ?? this.allowedNewInstruments.get(symbol);
      if (!instrument) {
        return [];
      }
      return [{
        ...(existing ? { id: existing.id } : {}),
        symbol: instrument.symbol,
        market: instrument.market,
        kind: instrument.kind,
        name: instrument.name ?? instrument.symbol,
        tag: input.tag,
        quantity: input.quantity,
        averageCost: input.averageCost,
        ...quoteFields(instrument, this.options.quoteOf),
      }];
    });
  }

  private watchlistSnapshot(): ManagerSearchResult[] {
    const entries = this.options.watchlistEntries();
    for (const entry of entries) {
      this.allowedNewInstruments.set(entry.symbol, entry);
    }
    return entries.map((entry) => ({
      symbol: entry.symbol,
      market: entry.market,
      kind: entry.kind,
      name: entry.name,
      ...quoteFields(entry, this.options.quoteOf),
    }));
  }

  private postState(message?: string, clearSearch = false): void {
    if (clearSearch) {
      this.cancelSearch();
    }
    const panel = this.panel;
    if (!panel || !this.webviewReady) {
      return;
    }
    const focus = this.pendingFocus;
    this.pendingFocus = undefined;
    void panel.webview.postMessage({
      type: 'state',
      privacy: this.privacy,
      rows: this.managerRows(),
      dirty: this.dirty,
      saving: Boolean(this.saveOperation),
      saveError: this.saveError,
      colorConvention: this.options.colorConvention(),
      hkdRate: this.options.hkdRate(),
      descriptionFields: this.options.descriptionFields(),
      descriptionFieldOrder: this.options.descriptionFieldOrder(),
      summaryMode: this.options.summaryMode(),
      cash: this.currentCash(),
      clearSearch,
      watchlistEntries: this.watchlistSnapshot(),
      ...(focus ? { focus } : {}),
      ...(message ? { message } : {}),
    });
  }

  private postDescriptionDisplay(): void {
    void this.panel?.webview.postMessage({
      type: 'descriptionDisplay',
      fields: this.options.descriptionFields(),
      order: this.options.descriptionFieldOrder(),
    });
  }

  private postSummaryMode(): void {
    void this.panel?.webview.postMessage({
      type: 'summaryMode',
      mode: this.options.summaryMode(),
    });
  }

  private async handleMessage(message: unknown): Promise<void> {
    if (!isRecord(message) || typeof message.type !== 'string') {
      return;
    }
    if (this.saveOperation && ['draftChanged', 'discard', 'save', 'adjustApply'].includes(message.type)) {
      return;
    }
    switch (message.type) {
      case 'ready':
        this.webviewReady = true;
        this.postState();
        return;
      case 'draftChanged': {
        const rows = readDraftInputs(message.rows);
        if (!rows) {
          return;
        }
        const cash = message.cash === undefined
          ? undefined
          : readCashInput(message.cash);
        if (message.cash !== undefined) {
          this.cashDraft = cash;
          this.cashDraftInvalid = !cash;
        }
        this.draft = rows;
        this.dirty = true;
        this.syncPanelTitle();
        return;
      }
      case 'discard':
        this.draft = undefined;
        this.cashDraft = undefined;
        this.cashDraftInvalid = false;
        this.dirty = false;
        this.saveError = undefined;
        this.allowedNewInstruments.clear();
        this.syncPanelTitle();
        this.postState('未保存更改已放弃', true);
        return;
      case 'setHkdRate': {
        const rate = message.value;
        if (rate !== null && (typeof rate !== 'number' || !Number.isFinite(rate)
          || rate < 0.1 || rate > 2)) {
          return;
        }
        try {
          await this.options.setHkdRate(rate);
          this.updateQuotes();
        } catch (error) {
          void this.panel?.webview.postMessage({
            type: 'operationError',
            message: messageOf(error),
            hkdRate: this.options.hkdRate(),
          });
        }
        return;
      }
      case 'setDescriptionDisplay': {
        const fields = normalizeHoldingDescriptionFields(message.fields);
        const order = normalizeHoldingDescriptionFieldOrder(message.order);
        try {
          await this.options.setDescriptionDisplay(fields, order);
          this.postDescriptionDisplay();
        } catch (error: unknown) {
          void this.panel?.webview.postMessage({
            type: 'operationError',
            message: messageOf(error),
            descriptionFields: this.options.descriptionFields(),
            descriptionFieldOrder: this.options.descriptionFieldOrder(),
          });
        }
        return;
      }
      case 'setSummaryMode': {
        const mode = normalizeHoldingSummaryMode(message.mode);
        try {
          await this.options.setSummaryMode(mode);
          this.postSummaryMode();
        } catch (error: unknown) {
          void this.panel?.webview.postMessage({
            type: 'operationError',
            message: messageOf(error),
            summaryMode: this.options.summaryMode(),
          });
        }
        return;
      }
      case 'save': {
        const rows = readDraftInputs(message.rows);
        if (!rows) {
          return;
        }
        const cash = message.cash === undefined
          ? this.currentCash()
          : readCashInput(message.cash);
        if (!cash) {
          this.saveError = '现金金额必须是大于等于 0 的数字';
          this.cashDraftInvalid = true;
          this.draft = rows;
          this.dirty = true;
          this.syncPanelTitle();
          void this.panel?.webview.postMessage({
            type: 'saveError',
            message: this.saveError,
          });
          void this.panel?.webview.postMessage({
            type: 'saving',
            value: false,
          });
          return;
        }
        this.draft = rows;
        this.cashDraft = cash;
        this.cashDraftInvalid = false;
        this.dirty = true;
        this.syncPanelTitle();
        await this.saveCurrentDraft();
        return;
      }
      case 'search':
        await this.search(message);
        return;
      case 'cancelSearch':
        this.cancelSearch();
        return;
      case 'watchlist':
        void this.panel?.webview.postMessage({
          type: 'watchlistEntries',
          entries: this.watchlistSnapshot(),
        });
        return;
      case 'adjustPreview':
        await this.adjustPreview(message);
        return;
      case 'adjustApply':
        await this.adjustApply(message);
        return;
      case 'refresh':
        await this.refreshQuotes();
        return;
      case 'openQuote':
        await this.openQuote(message.symbol);
        return;
      default:
        return;
    }
  }

  private cancelSearch(): void {
    this.searchController?.abort();
    this.searchController = undefined;
  }

  private async search(message: Record<string, unknown>): Promise<void> {
    if (typeof message.query !== 'string' || typeof message.requestId !== 'number') {
      return;
    }
    const query = message.query.trim();
    if (!query) {
      return;
    }
    this.cancelSearch();
    const controller = new AbortController();
    this.searchController = controller;
    try {
      const results = await this.options.search(query, controller.signal);
      if (controller.signal.aborted || this.searchController !== controller) {
        return;
      }
      for (const result of results) {
        this.allowedNewInstruments.set(result.symbol, result);
      }
      const payload: ManagerSearchResult[] = results.map((result) => ({
        symbol: result.symbol,
        market: result.market,
        kind: result.kind,
        name: result.name,
        ...(result.abbreviation ? { abbreviation: result.abbreviation } : {}),
        ...quoteFields(result, this.options.quoteOf),
      }));
      void this.panel?.webview.postMessage({
        type: 'searchResults',
        requestId: message.requestId,
        results: payload,
      });
    } catch (error: unknown) {
      if (controller.signal.aborted || this.searchController !== controller) {
        return;
      }
      void this.panel?.webview.postMessage({
        type: 'searchError',
        requestId: message.requestId,
        message: messageOf(error),
      });
    } finally {
      if (this.searchController === controller) {
        this.searchController = undefined;
      }
    }
  }

  private async refreshQuotes(): Promise<void> {
    void this.panel?.webview.postMessage({ type: 'busy', value: true });
    try {
      await this.options.refresh();
      this.updateQuotes();
      void this.panel?.webview.postMessage({ type: 'operationNotice', message: '行情已刷新' });
    } catch (error: unknown) {
      void this.panel?.webview.postMessage({
        type: 'operationError',
        message: messageOf(error),
      });
    } finally {
      void this.panel?.webview.postMessage({ type: 'busy', value: false });
    }
  }

  private computeAdjustment(
    payload: AdjustmentPayload,
  ): AdjustmentOutcome | { error: string } {
    const row = this.currentDraft().find((input) => input.symbol === payload.symbol);
    if (!row) {
      return { error: '草稿中找不到该持仓' };
    }
    const before: AdjustmentBaseline = {
      quantity: Number(row.quantity),
      averageCost: Number(row.averageCost),
    };
    try {
      return {
        before,
        result: applyHoldingAdjustment(before, {
          direction: payload.direction,
          quantity: payload.quantity,
          price: payload.price,
        }),
      };
    } catch (error: unknown) {
      return { error: messageOf(error) };
    }
  }

  private async adjustPreview(message: Record<string, unknown>): Promise<void> {
    if (typeof message.requestId !== 'number') {
      return;
    }
    const payload = readAdjustmentPayload(message);
    if (!payload) {
      return;
    }
    const base = {
      type: 'adjustPreviewResult',
      requestId: message.requestId,
      symbol: payload.symbol,
    };
    const outcome = this.computeAdjustment(payload);
    if ('error' in outcome) {
      void this.panel?.webview.postMessage({
        ...base,
        ok: false,
        message: outcome.error,
      });
      return;
    }
    void this.panel?.webview.postMessage({
      ...base,
      ok: true,
      quantity: outcome.result.quantity,
      averageCost: outcome.result.averageCost,
      previousAverageCost: outcome.before.averageCost,
      realizedProfit: outcome.result.realizedProfit,
      cleared: outcome.result.cleared,
    });
  }

  private async adjustApply(message: Record<string, unknown>): Promise<void> {
    const payload = readAdjustmentPayload(message);
    if (!payload) {
      return;
    }
    const outcome = this.computeAdjustment(payload);
    if ('error' in outcome) {
      void this.panel?.webview.postMessage({
        type: 'operationError',
        message: outcome.error,
      });
      return;
    }
    const draft = [...this.currentDraft()];
    const index = draft.findIndex((row) => row.symbol === payload.symbol);
    if (index === -1) {
      return;
    }
    const { before, result } = outcome;
    if (result.cleared) {
      draft.splice(index, 1);
    } else {
      draft[index] = {
        ...draft[index],
        quantity: String(result.quantity),
        averageCost: String(result.averageCost),
      };
    }
    this.draft = draft;
    this.dirty = true;
    this.syncPanelTitle();
    this.postState(adjustmentMessage(payload, before, result));
  }

  private saveCurrentDraft(): Promise<boolean> {
    if (this.saveOperation) {
      return this.saveOperation;
    }
    const draft = this.draft;
    if (!draft) {
      return Promise.resolve(true);
    }
    this.saveError = undefined;
    void this.panel?.webview.postMessage({ type: 'saving', value: true });
    this.saveOperation = this.persistDraft(draft).finally(() => {
      this.saveOperation = undefined;
      void this.panel?.webview.postMessage({ type: 'saving', value: false });
    });
    return this.saveOperation;
  }

  private async persistDraft(draft: HoldingDraftInput[]): Promise<boolean> {
    if (this.cashDraftInvalid) {
      this.saveError = '现金金额必须是大于等于 0 的数字';
      void this.panel?.webview.postMessage({
        type: 'saveError',
        message: this.saveError,
      });
      return false;
    }
    try {
      const beforeState = this.options.repository.getSnapshot();
      const before = beforeState.holdings;
      const cash = this.cashDraft ?? cashBalanceOf(beforeState);
      const holdings = materializeHoldingDraft(
        draft,
        before,
        this.allowedNewInstruments,
        randomUUID,
      );
      await this.options.repository.replacePortfolio(holdings, cash);
      const previousSymbols = new Set(before.map((holding) => holding.symbol));
      const added = holdings.filter((holding) => !previousSymbols.has(holding.symbol));
      this.draft = toDraftInputs(holdings);
      this.cashDraft = undefined;
      this.cashDraftInvalid = false;
      this.dirty = false;
      this.syncPanelTitle();
      this.allowedNewInstruments.clear();
      const afterSave = this.options.afterSave(added);
      this.postState('持仓已保存', true);
      window.setStatusBarMessage('FishStock: 持仓已保存', 2_500);
      void afterSave.catch(async (error: unknown) => {
        await window.showWarningMessage(`FishStock: ${messageOf(error)}`);
      });
      return true;
    } catch (error: unknown) {
      this.saveError = messageOf(error);
      void this.panel?.webview.postMessage({ type: 'saveError', message: this.saveError });
      return false;
    }
  }

  private async confirmUnsavedDraft(): Promise<void> {
    await this.saveOperation;
    if (this.disposing || this.panel || !this.dirty || !this.draft) {
      return;
    }
    const choice = await window.showWarningMessage(
      '持仓管理中有未保存的更改。',
      {
        modal: true,
        detail: '可以保存全部更改、重新打开继续编辑，或放弃草稿。',
      },
      '保存',
      '继续编辑',
      '放弃',
    );
    if (choice === '保存') {
      const saved = await this.saveCurrentDraft();
      if (!saved) {
        await window.showWarningMessage(this.privacy ? 'FishStock: 持仓保存失败'
          : `FishStock: ${this.saveError}`);
        this.show();
      }
      return;
    }
    if (choice === '继续编辑') {
      this.show();
      return;
    }
    if (choice === '放弃') {
      this.draft = undefined;
      this.cashDraft = undefined;
      this.cashDraftInvalid = false;
      this.dirty = false;
      this.saveError = undefined;
      this.allowedNewInstruments.clear();
      this.syncPanelTitle();
    }
  }

  private syncPanelTitle(): void {
    if (this.panel) {
      this.panel.title = this.dirty ? MANAGER_DIRTY_TITLE : MANAGER_TITLE;
    }
  }

  private async openQuote(value: unknown): Promise<void> {
    if (typeof value !== 'string') {
      return;
    }
    const url = buildQuoteUrl(value);
    if (!url) {
      await window.showInformationMessage(`FishStock: ${value} 暂不支持行情页跳转`);
      return;
    }
    await env.openExternal(Uri.parse(url));
  }

  private html(): string {
    const nonce = randomUUID().replaceAll('-', '');
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
  <title>FishStock 持仓管理</title>
  <style nonce="${nonce}">
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body.private > :not(#privacyNote), body:not(.private) > #privacyNote { display: none !important; }
    body { margin: 0; padding: 24px 28px 36px; color: var(--vscode-foreground); background: var(--vscode-editor-background); font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); }
    button, input { font: inherit; }
    button { border: 1px solid var(--vscode-button-border, transparent); border-radius: 3px; padding: 6px 12px; color: var(--vscode-button-foreground); background: var(--vscode-button-background); cursor: pointer; }
    button:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }
    button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
    button.secondary:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground); }
    button.danger { color: var(--vscode-errorForeground); background: transparent; border-color: var(--vscode-inputValidation-errorBorder); }
    button:disabled { cursor: default; opacity: .55; }
    input[type="search"], input[type="number"], input[type="text"] { color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); border-radius: 3px; padding: 6px 8px; outline: none; }
    input:focus { border-color: var(--vscode-focusBorder); }
    input.invalid { border-color: var(--vscode-inputValidation-errorBorder); background: var(--vscode-inputValidation-errorBackground); }
    header { display: flex; align-items: flex-start; justify-content: space-between; gap: 24px; margin-bottom: 22px; }
    h1 { margin: 0 0 6px; font-size: 22px; font-weight: 600; }
    .subtitle, .muted { color: var(--vscode-descriptionForeground); }
    .summary { white-space: nowrap; padding-top: 5px; color: var(--vscode-descriptionForeground); }
    .card { border: 1px solid var(--vscode-panel-border); border-radius: 6px; background: var(--vscode-sideBar-background); margin-bottom: 18px; }
    .asset-card { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 16px 24px; padding: 14px 16px; }
    .asset-stats { display: grid; grid-template-columns: repeat(4, minmax(120px, 1fr)); gap: 10px 24px; flex: 1 1 520px; }
    .asset-stat { display: flex; flex-direction: column; gap: 3px; }
    .asset-stat span { color: var(--vscode-descriptionForeground); font-size: 12px; }
    .asset-stat strong { font-weight: 600; }
    .cash-field { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 12px; color: var(--vscode-descriptionForeground); }
    .cash-field input[type="number"] { width: 112px; }
    .cash-field select { color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); border-radius: 3px; padding: 6px 8px; font: inherit; }
    .analysis { padding: 12px 16px; font-variant-numeric: tabular-nums; line-height: 1.8; }
    .analysis summary { cursor: pointer; font-weight: 600; overflow-wrap: anywhere; }
    .analysis p { margin: 6px 0; }
    .analysis details { padding: 6px 0; border-top: 1px solid var(--vscode-panel-border); }
    .analysis .entry { padding-left: 16px; overflow-wrap: anywhere; }
    .asset-note { flex: 1 1 100%; color: var(--vscode-descriptionForeground); font-size: 12px; line-height: 1.6; }
    .display-card { display: flex; align-items: flex-start; gap: 18px 28px; padding: 14px 16px; flex-wrap: wrap; }
    .display-copy { flex: 1 1 260px; display: flex; flex-direction: column; gap: 4px; }
    .display-copy strong { font-weight: 600; }
    .display-copy span { color: var(--vscode-descriptionForeground); font-size: 12px; line-height: 1.6; }
    .field-order-list { flex: 2 1 520px; display: flex; flex-wrap: wrap; gap: 8px; }
    .field-order-row { display: inline-flex; align-items: center; gap: 6px; padding: 5px 7px; border: 1px solid var(--vscode-panel-border); border-radius: 4px; background: var(--vscode-editor-background); }
    .field-order-row label { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; white-space: nowrap; }
    .field-order-actions { display: inline-flex; gap: 3px; }
    .field-order-actions button { padding: 1px 6px; font-size: 12px; line-height: 1.4; }
    .search-card { padding: 16px; }
    .add-tabs { display: flex; gap: 8px; margin-bottom: 12px; }
    .tab { padding: 5px 14px; font-size: 12px; }
    .tab:not(.active) { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
    .tab:not(.active):hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground); }
    .search-row { display: flex; gap: 8px; }
    #searchInput { flex: 1; min-width: 180px; }
    #searchStatus { min-height: 20px; margin-top: 8px; color: var(--vscode-descriptionForeground); }
    .search-results { display: grid; gap: 6px; margin-top: 10px; }
    .search-result { display: grid; grid-template-columns: 22px minmax(160px, 1fr) auto; align-items: center; gap: 8px; padding: 8px 10px; border: 1px solid var(--vscode-panel-border); border-radius: 4px; background: var(--vscode-editor-background); }
    .search-result.disabled { opacity: .6; }
    .search-result strong { display: block; font-weight: 500; }
    .result-meta { color: var(--vscode-descriptionForeground); font-size: 12px; }
    .search-actions { display: flex; justify-content: flex-end; margin-top: 10px; }
    .toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 12px 14px; border-bottom: 1px solid var(--vscode-panel-border); }
    .toolbar .spacer { flex: 1; }
    /* 汇率是「设一次就基本不动」的值，放工具栏右侧、与操作按钮隔开。 */
    .rate-field { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--vscode-descriptionForeground); white-space: nowrap; }
    .rate-field input[type="number"] { width: 74px; }
    .rate-field label { display: inline-flex; align-items: center; gap: 4px; }
    .summary-field { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--vscode-descriptionForeground); white-space: nowrap; }
    .summary-field select { color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); border-radius: 3px; padding: 5px 7px; font: inherit; }
    #dirtyBadge { color: var(--vscode-descriptionForeground); }
    #dirtyBadge.dirty { color: var(--vscode-notificationsWarningIcon-foreground); }
    .validation-status { padding: 10px 14px; border-bottom: 1px solid var(--vscode-panel-border); color: var(--vscode-notificationsWarningIcon-foreground); }
    .validation-status button { margin-left: 8px; padding: 3px 9px; }
    .table-wrap { overflow-x: auto; }
    table { width: 100%; min-width: 1240px; border-collapse: collapse; }
    th, td { padding: 9px 10px; border-bottom: 1px solid var(--vscode-panel-border); text-align: right; vertical-align: middle; }
    th { position: sticky; top: 0; z-index: 1; color: var(--vscode-descriptionForeground); background: var(--vscode-sideBar-background); font-size: 12px; font-weight: 500; }
    th:first-child, td:first-child { width: 38px; text-align: center; }
    th:nth-child(2), td:nth-child(2) { min-width: 180px; text-align: left; }
    th:nth-child(3), td:nth-child(3) { text-align: left; }
    td input[type="number"] { width: 112px; text-align: right; }
    td input[type="text"] { width: 96px; }
    .instrument { padding: 0; color: var(--vscode-textLink-foreground); background: transparent; border: 0; cursor: pointer; }
    .instrument:hover { text-decoration: underline; }
    .symbol { margin-top: 2px; color: var(--vscode-descriptionForeground); font-size: 12px; }
    .state { display: inline-block; border-radius: 10px; padding: 2px 8px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); white-space: nowrap; }
    tfoot td { border-bottom: 0; border-top: 1px solid var(--vscode-panel-border); background: var(--vscode-sideBar-background); }
    tfoot .total-label { font-weight: 500; }
    tfoot .muted { font-size: 12px; }
    .state.stale, .state.error, .state.missing { color: var(--vscode-notificationsWarningIcon-foreground); background: transparent; border: 1px solid currentColor; }
    .up { color: var(--vscode-charts-red); }
    .down { color: var(--vscode-charts-green); }
    body.international .up { color: var(--vscode-charts-green); }
    body.international .down { color: var(--vscode-charts-red); }
    .row-action { padding: 3px 9px; font-size: 12px; }
    .adjust-row > td { padding: 0 10px 14px; background: var(--vscode-editor-background); }
    .adjust-panel { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 10px 14px; padding: 12px 14px; border: 1px solid var(--vscode-panel-border); border-radius: 4px; }
    .adjust-field { display: flex; flex-direction: column; gap: 4px; min-width: 92px; }
    .adjust-field > span { color: var(--vscode-descriptionForeground); font-size: 12px; }
    .adjust-field input, .adjust-field select { color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); border-radius: 3px; padding: 5px 8px; outline: none; }
    .adjust-field input:focus, .adjust-field select:focus { border-color: var(--vscode-focusBorder); }
    .adjust-field input.invalid { border-color: var(--vscode-inputValidation-errorBorder); background: var(--vscode-inputValidation-errorBackground); }
    .adjust-preview { flex: 1 1 260px; color: var(--vscode-descriptionForeground); font-size: 12px; line-height: 1.7; }
    .adjust-preview strong { color: var(--vscode-foreground); font-weight: 500; }
    .adjust-preview.is-error { color: var(--vscode-errorForeground); }
    .adjust-hint { flex: 1 1 100%; color: var(--vscode-descriptionForeground); font-size: 12px; line-height: 1.7; }
    .adjust-actions { display: flex; gap: 8px; }
    .empty { padding: 42px 20px; text-align: center; color: var(--vscode-descriptionForeground); }
    .notice { min-height: 22px; padding: 0 14px 10px; color: var(--vscode-descriptionForeground); }
    .notice.error { color: var(--vscode-errorForeground); }
    footer { color: var(--vscode-descriptionForeground); line-height: 1.6; }
    @media (max-width: 720px) { body { padding: 18px 14px 28px; } header { display: block; } .summary { margin-top: 8px; } .asset-stats { grid-template-columns: repeat(2, minmax(120px, 1fr)); } .field-order-list { flex-basis: 100%; } .search-row { flex-wrap: wrap; } #searchInput { flex-basis: 100%; } }
  </style>
</head>
<body class="private">
  <p id="privacyNote" role="status">持仓已隐藏。使用「FishStock: 切换持仓隐私模式」恢复显示。</p>
  <header>
    <div>
      <h1>持仓管理</h1>
      <div class="subtitle">集中添加和修改多只持仓，确认后一次保存到当前 VS Code Profile。</div>
    </div>
    <div id="summary" class="summary">0 项持仓</div>
  </header>

  <section class="card asset-card" aria-label="资产概览">
    <div class="asset-stats">
      <div class="asset-stat"><span>总资产</span><strong id="assetTotal">—</strong></div>
      <div class="asset-stat"><span>持仓市值</span><strong id="assetHoldings">—</strong></div>
      <div class="asset-stat"><span>总仓位</span><strong id="assetInvested">—</strong></div>
      <div class="asset-stat"><span>现金占比</span><strong id="assetCashPercent">—</strong></div>
    </div>
    <div class="cash-field">
      <label for="cashAmount">现金</label>
      <input id="cashAmount" type="number" min="0" step="0.01" inputmode="decimal" value="0" aria-label="现金余额">
      <select id="cashCurrency" aria-label="现金币种">
        <option value="CNY">CNY</option>
        <option value="HKD">HKD</option>
      </select>
    </div>
    <div id="assetNote" class="asset-note">现金是手动余额，不参与浮动盈亏或当日盈亏；总资产 = 持仓市值 + 现金，单只占比按总资产计算。</div>
  </section>

  <details class="card analysis" id="analysis" hidden>
    <summary id="analysisTitle">持仓分析</summary>
    <div id="analysisContent"></div>
  </details>

  <section class="card display-card" aria-label="Holdings Tree View 描述字段">
    <div class="display-copy">
      <strong>Tree View 描述行</strong>
      <span>勾选要展示的字段，用 ↑ ↓ 调整左右顺序。这里只改变 Holdings 条目描述，不影响管理页表格或悬浮卡详情。</span>
    </div>
    <div id="fieldOrderList" class="field-order-list"></div>
  </section>

  <section class="card search-card" aria-label="添加持仓">
    <div class="add-tabs" role="tablist" aria-label="添加方式">
      <button id="tabSearch" class="tab active" type="button" role="tab" aria-selected="true">搜索标的</button>
      <button id="tabWatchlist" class="tab" type="button" role="tab" aria-selected="false">从自选股添加</button>
    </div>
    <div id="searchPane">
      <div class="search-row">
        <input id="searchInput" type="search" autocomplete="off" placeholder="搜索 A 股、港股或境内 ETF 的名称、简称或代码">
        <button id="searchButton" type="button">搜索</button>
      </div>
      <div id="searchStatus">可连续搜索并勾选多个结果，再统一填写数量与平均成本。</div>
      <div id="searchResults" class="search-results"></div>
      <div id="searchActions" class="search-actions" hidden>
        <button id="addSelectedButton" type="button" disabled>添加所选标的</button>
      </div>
    </div>
    <div id="watchlistPane" hidden>
      <div id="watchlistStatus">从股票与 ETF 自选中勾选标的，批量加入下方表格。</div>
      <div id="watchlistResults" class="search-results"></div>
      <div id="watchlistActions" class="search-actions" hidden>
        <button id="watchlistSelectAllButton" class="secondary" type="button">全选</button>
        <button id="addWatchlistButton" type="button" disabled>添加所选标的</button>
      </div>
    </div>
  </section>

  <section class="card">
    <div class="toolbar">
      <span id="dirtyBadge">没有未保存更改</span>
      <span class="spacer"></span>
      <div class="summary-field" title="控制总资产悬窗按 Stock / Fund 自选分组或持仓标签汇总。">
        <label for="summaryMode">汇总</label>
        <select id="summaryMode" aria-label="持仓汇总方式">
          <option value="group">按自选分组</option>
          <option value="tag">按标签</option>
        </select>
      </div>
      <div class="rate-field" title="1 港币对应多少人民币。取消勾选按原币种显示；默认 0.9 是占位近似值，请按实际汇率调整。">
        <label><input id="hkdRateEnabled" type="checkbox" checked>港币折算</label>
        <input id="hkdRateInput" type="number" min="0.1" max="2" step="0.0001" inputmode="decimal" placeholder="已关闭" aria-label="1 港币对应的人民币金额">
        <button id="hkdRateReset" class="secondary" type="button" title="恢复默认值 0.9">默认</button>
      </div>
      <button id="refreshButton" class="secondary" type="button">刷新行情</button>
      <button id="discardButton" class="secondary" type="button" disabled>放弃更改</button>
      <button id="deleteButton" class="danger" type="button" disabled>删除所选</button>
      <button id="saveButton" type="button" aria-keyshortcuts="Control+S Meta+S" disabled>保存全部</button>
    </div>
    <div id="validationStatus" class="validation-status" role="status" hidden>
      <span id="validationMessage"></span>
      <button id="focusInvalidButton" class="secondary" type="button">定位填写</button>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th><input id="selectAll" type="checkbox" aria-label="选择全部持仓"></th>
            <th>名称 / 代码</th>
            <th>市场</th>
            <th>标签</th>
            <th>数量</th>
            <th>平均成本</th>
            <th>现价</th>
            <th>市值</th>
            <th>仓位</th>
            <th>浮动盈亏</th>
            <th>收益率</th>
            <th>当日盈亏</th>
            <th>状态</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody id="rows"></tbody>
        <tfoot id="totals"></tfoot>
      </table>
      <div id="emptyState" class="empty">暂无持仓。请搜索标的或从自选股批量添加；现金余额已计入上方总资产。</div>
    </div>
    <div id="notice" class="notice"></div>
  </section>

  <footer>港币金额按工具栏汇率折算为人民币；取消“港币折算”后按原币种展示。平均成本与现价始终使用原币种，数量与平均成本按原币种保存，百分比不受折算影响。浮动盈亏未计入手续费、税费、分红或公司行动影响；当日盈亏按表中当前数量估算，未计入当日交易与费用，非交易日或行情不属于当日时显示 —。休市或过期行情会保留状态标识。调仓按移动加权平均成本计算：加仓摊薄成本，减仓只改数量且成本不变。</footer>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const rowsElement = document.getElementById('rows');
    const totalsElement = document.getElementById('totals');
    const emptyState = document.getElementById('emptyState');
    const summary = document.getElementById('summary');
    const assetTotal = document.getElementById('assetTotal');
    const assetHoldings = document.getElementById('assetHoldings');
    const assetInvested = document.getElementById('assetInvested');
    const assetCashPercent = document.getElementById('assetCashPercent');
    const assetNote = document.getElementById('assetNote');
    const fieldOrderList = document.getElementById('fieldOrderList');
    const dirtyBadge = document.getElementById('dirtyBadge');
    const validationStatus = document.getElementById('validationStatus');
    const validationMessage = document.getElementById('validationMessage');
    const focusInvalidButton = document.getElementById('focusInvalidButton');
    const notice = document.getElementById('notice');
    const searchInput = document.getElementById('searchInput');
    const hkdRateEnabled = document.getElementById('hkdRateEnabled');
    const hkdRateInput = document.getElementById('hkdRateInput');
    const hkdRateReset = document.getElementById('hkdRateReset');
    const summaryModeSelect = document.getElementById('summaryMode');
    const cashAmountInput = document.getElementById('cashAmount');
    const cashCurrencySelect = document.getElementById('cashCurrency');
    const searchButton = document.getElementById('searchButton');
    const searchStatus = document.getElementById('searchStatus');
    const searchResultsElement = document.getElementById('searchResults');
    const searchActions = document.getElementById('searchActions');
    const addSelectedButton = document.getElementById('addSelectedButton');
    const tabSearch = document.getElementById('tabSearch');
    const tabWatchlist = document.getElementById('tabWatchlist');
    const searchPane = document.getElementById('searchPane');
    const watchlistPane = document.getElementById('watchlistPane');
    const watchlistStatus = document.getElementById('watchlistStatus');
    const watchlistResultsElement = document.getElementById('watchlistResults');
    const watchlistActions = document.getElementById('watchlistActions');
    const watchlistSelectAllButton = document.getElementById('watchlistSelectAllButton');
    const addWatchlistButton = document.getElementById('addWatchlistButton');
    const refreshButton = document.getElementById('refreshButton');
    const discardButton = document.getElementById('discardButton');
    const deleteButton = document.getElementById('deleteButton');
    const saveButton = document.getElementById('saveButton');
    const selectAll = document.getElementById('selectAll');
    const selectedRows = new Set();
    const selectedResults = new Set();
    const selectedWatchlist = new Set();
    let rows = [];
    let searchResults = [];
    let watchlistEntries = [];
    let activePane = 'search';
    let dirty = false;
    let busy = false;
    let saving = false;
    let requestId = 0;
    let latestRequestId = 0;
    let searchTimer;
    let colorConvention = 'china';
    let hkdRate = null;
    let lastHkdRate = 0.9;
    let summaryMode = 'group';
    let cash = { amount: '0', currency: 'CNY' };
    const descriptionFieldLabels = {
      quantity: '数量',
      marketValue: '市值',
      weight: '仓位',
      profit: '浮动盈亏',
      dayProfit: '当日盈亏'
    };
    const descriptionFieldKeys = ['quantity', 'marketValue', 'weight', 'profit', 'dayProfit'];
    let descriptionFields = {
      quantity: true,
      marketValue: true,
      weight: true,
      profit: true,
      dayProfit: true
    };
    let descriptionFieldOrder = descriptionFieldKeys.slice();
    let descriptionSaving = false;
    let openAdjustSymbol = '';
    let adjustState = null;
    let adjustCanApply = false;
    let adjustPreviewId = 0;
    let latestAdjustPreviewId = 0;
    let adjustTimer;

    function rowKey(row) {
      return row.id ? 'id:' + row.id : 'new:' + row.symbol;
    }

    function closeAdjustPanel() {
      clearTimeout(adjustTimer);
      openAdjustSymbol = '';
      adjustState = null;
      adjustCanApply = false;
    }

    function adjustPreviewText(message) {
      if (!message.ok) return message.message || '无法计算';
      const quantity = formatNumber(message.quantity, 0, 0);
      if (adjustState && adjustState.direction === 'sell') {
        const realized = '已实现盈亏 ' + (message.realizedProfit >= 0 ? '+' : '-') + formatNumber(Math.abs(message.realizedProfit), 2, 2) + ' 不计入';
        if (message.cleared) return '新数量 0 · 保存后移除该持仓 · ' + realized;
        return '新数量 ' + quantity + ' · 平均成本保持 ' + formatNumber(message.averageCost, 2, 4) + ' · ' + realized;
      }
      return '新数量 ' + quantity + ' · 平均成本 ' + formatNumber(message.previousAverageCost, 2, 4) + ' → ' + formatNumber(message.averageCost, 2, 4);
    }

    function requestAdjustPreview() {
      if (!adjustState) return;
      adjustPreviewId += 1;
      latestAdjustPreviewId = adjustPreviewId;
      vscode.postMessage({
        type: 'adjustPreview',
        requestId: adjustPreviewId,
        symbol: adjustState.symbol,
        direction: adjustState.direction,
        quantity: adjustState.quantity,
        price: adjustState.price
      });
    }

    function scheduleAdjustPreview() {
      clearTimeout(adjustTimer);
      adjustTimer = setTimeout(requestAdjustPreview, 150);
    }

    function buildAdjustRow(row) {
      const tr = document.createElement('tr');
      tr.className = 'adjust-row';
      const td = document.createElement('td');
      td.colSpan = 14;
      const panel = document.createElement('div');
      panel.className = 'adjust-panel';

      const directionField = document.createElement('div');
      directionField.className = 'adjust-field';
      const directionLabel = document.createElement('span');
      directionLabel.textContent = '方向';
      const directionSelect = document.createElement('select');
      const buyOption = document.createElement('option');
      buyOption.value = 'buy';
      buyOption.textContent = '买入';
      const sellOption = document.createElement('option');
      sellOption.value = 'sell';
      sellOption.textContent = '卖出';
      directionSelect.append(buyOption, sellOption);
      directionSelect.value = adjustState.direction;
      directionSelect.setAttribute('aria-label', row.name + ' 调仓方向');
      directionSelect.addEventListener('change', function () {
        adjustState.direction = directionSelect.value;
        requestAdjustPreview();
      });
      directionField.append(directionLabel, directionSelect);

      const quantityField = document.createElement('div');
      quantityField.className = 'adjust-field';
      const quantityLabel = document.createElement('span');
      quantityLabel.textContent = '变动数量';
      const quantityInput = document.createElement('input');
      quantityInput.type = 'number';
      quantityInput.min = '1';
      quantityInput.step = '1';
      quantityInput.value = adjustState.quantity;
      quantityInput.setAttribute('aria-label', row.name + ' 调仓变动数量');
      quantityInput.addEventListener('input', function () {
        adjustState.quantity = quantityInput.value;
        scheduleAdjustPreview();
      });
      quantityField.append(quantityLabel, quantityInput);

      const priceField = document.createElement('div');
      priceField.className = 'adjust-field';
      const priceLabel = document.createElement('span');
      priceLabel.textContent = '成交价';
      const priceInput = document.createElement('input');
      priceInput.type = 'number';
      priceInput.min = '0';
      priceInput.step = 'any';
      priceInput.value = adjustState.price;
      priceInput.setAttribute('aria-label', row.name + ' 调仓成交价');
      priceInput.addEventListener('input', function () {
        adjustState.price = priceInput.value;
        scheduleAdjustPreview();
      });
      priceField.append(priceLabel, priceInput);

      const preview = document.createElement('div');
      preview.className = 'adjust-preview';
      preview.dataset.role = 'adjustPreview';
      preview.textContent = '填写变动数量和成交价后显示新的数量与平均成本。';

      const actions = document.createElement('div');
      actions.className = 'adjust-actions';
      const applyButton = document.createElement('button');
      applyButton.type = 'button';
      applyButton.textContent = '应用';
      applyButton.disabled = !adjustCanApply || busy || saving;
      applyButton.addEventListener('click', function () {
        if (!adjustState) return;
        vscode.postMessage({
          type: 'adjustApply',
          symbol: adjustState.symbol,
          direction: adjustState.direction,
          quantity: adjustState.quantity,
          price: adjustState.price
        });
      });
      const cancelButton = document.createElement('button');
      cancelButton.type = 'button';
      cancelButton.className = 'secondary';
      cancelButton.textContent = '取消';
      cancelButton.addEventListener('click', function () {
        closeAdjustPanel();
        renderRows();
      });
      actions.append(applyButton, cancelButton);

      const hint = document.createElement('div');
      hint.className = 'adjust-hint';
      hint.textContent = '现金余额需要手动调整。加仓按数量加权摊薄平均成本；减仓只改数量、平均成本不变。已实现盈亏不计入，FishStock 不记录交易流水。';

      const panelKeyDown = function (event) {
        if (event.key === 'Enter') {
          event.preventDefault();
          if (!applyButton.disabled) applyButton.click();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          cancelButton.click();
        }
      };
      quantityInput.addEventListener('keydown', panelKeyDown);
      priceInput.addEventListener('keydown', panelKeyDown);

      panel.append(directionField, quantityField, priceField, preview, actions, hint);
      td.appendChild(panel);
      tr.appendChild(td);
      if (adjustState.quantity !== '' && adjustState.price !== '') {
        scheduleAdjustPreview();
      }
      return tr;
    }

    function formatNumber(value, minimumFractionDigits, maximumFractionDigits) {
      if (!Number.isFinite(value)) return '—';
      return value.toLocaleString('zh-CN', {
        minimumFractionDigits: minimumFractionDigits,
        maximumFractionDigits: maximumFractionDigits
      });
    }

    function parseQuantity(value) {
      const number = Number(String(value).trim());
      return Number.isSafeInteger(number) && number > 0 ? number : null;
    }

    function parseCost(value) {
      const number = Number(String(value).trim());
      return Number.isFinite(number) && number > 0 ? number : null;
    }

    function parseCashAmount(value) {
      const text = String(value).trim();
      const number = text === '' ? 0 : Number(text);
      return Number.isFinite(number) && number >= 0 ? number : null;
    }

    function cashValidationError() {
      return parseCashAmount(cash.amount) === null
        ? '现金金额必须是大于等于 0 的数字'
        : '';
    }

    function serializeRows() {
      return rows.map(function (row) {
        const payload = {
          symbol: row.symbol,
          tag: row.tag,
          quantity: row.quantity,
          averageCost: row.averageCost
        };
        if (row.id) payload.id = row.id;
        return payload;
      });
    }

    function serializeCash() {
      return { amount: cash.amount, currency: cash.currency };
    }

    function postDraft() {
      vscode.postMessage({
        type: 'draftChanged',
        rows: serializeRows(),
        cash: serializeCash()
      });
    }

    function markDirty() {
      dirty = true;
      updateControls();
      postDraft();
    }

    function validationError(row) {
      if (parseQuantity(row.quantity) === null) return '数量必须是正整数';
      if (parseCost(row.averageCost) === null) return '平均成本必须大于 0';
      return '';
    }

    function updateControls() {
      const blocked = busy || saving;
      const invalidRows = rows.filter(function (row) { return validationError(row); });
      const firstInvalid = invalidRows[0];
      const cashError = cashValidationError();
      const cny = rows.filter(function (row) { return row.currency === 'CNY'; }).length;
      const hkd = rows.length - cny;
      summary.textContent = rows.length + ' 项持仓 · CNY ' + cny + ' · HKD ' + hkd;
      dirtyBadge.textContent = saving ? '正在保存…' : invalidRows.length > 0
        ? invalidRows.length + ' 项待填写' : dirty ? '有未保存更改' : '没有未保存更改';
      dirtyBadge.classList.toggle('dirty', dirty);
      validationStatus.hidden = !firstInvalid && !cashError;
      validationMessage.textContent = cashError
        ? '现金：' + cashError + '。'
        : firstInvalid
        ? '第 ' + (rows.indexOf(firstInvalid) + 1) + ' 行 ' + firstInvalid.name + '：' + validationError(firstInvalid) + '。'
        : '';
      focusInvalidButton.disabled = saving;
      discardButton.disabled = !dirty || blocked;
      deleteButton.disabled = selectedRows.size === 0 || blocked;
      saveButton.disabled = !dirty || invalidRows.length > 0 || Boolean(cashError) || blocked;
      saveButton.textContent = saving ? '保存中…' : '保存全部';
      saveButton.title = firstInvalid || cashError ? validationMessage.textContent
        : saving ? '正在保存，请稍候' : dirty ? '保存全部更改（Ctrl+S）' : '没有未保存更改';
      refreshButton.disabled = blocked;
      refreshButton.textContent = busy ? '刷新中…' : '刷新行情';
      searchButton.disabled = blocked;
      searchInput.disabled = saving;
      cashAmountInput.disabled = saving;
      cashCurrencySelect.disabled = saving;
      summaryModeSelect.disabled = saving;
      selectAll.disabled = saving;
      rowsElement.querySelectorAll('input, select, .adjust-actions .secondary').forEach(function (control) {
        control.disabled = saving;
      });
      addSelectedButton.disabled = selectedResults.size === 0 || saving;
      rows.forEach(function (row) {
        const tr = rowsElement.querySelector('[data-key="' + CSS.escape(rowKey(row)) + '"]');
        const adjustButton = tr && tr.querySelector('.row-action');
        if (adjustButton) adjustButton.disabled = blocked || Boolean(validationError(row));
      });
      const applyButton = rowsElement.querySelector('.adjust-actions button');
      if (applyButton) applyButton.disabled = blocked || !adjustCanApply;
      updateWatchlistControls();
      selectAll.checked = rows.length > 0 && selectedRows.size === rows.length;
      selectAll.indeterminate = selectedRows.size > 0 && selectedRows.size < rows.length;
    }

    function updateDescriptionState(fields, order) {
      const nextFields = {};
      descriptionFieldKeys.forEach(function (key) {
        nextFields[key] = Boolean(fields && fields[key]);
      });
      if (!descriptionFieldKeys.some(function (key) { return nextFields[key]; })) {
        nextFields.marketValue = true;
      }
      descriptionFields = nextFields;
      const seen = new Set();
      const nextOrder = [];
      if (Array.isArray(order)) {
        order.forEach(function (key) {
          if (descriptionFieldKeys.includes(key) && !seen.has(key)) {
            seen.add(key);
            nextOrder.push(key);
          }
        });
      }
      descriptionFieldKeys.forEach(function (key) {
        if (!seen.has(key)) {
          seen.add(key);
          nextOrder.push(key);
        }
      });
      descriptionFieldOrder = nextOrder;
    }

    function commitDescriptionDisplay() {
      if (descriptionSaving) return;
      descriptionSaving = true;
      renderDescriptionFields();
      vscode.postMessage({
        type: 'setDescriptionDisplay',
        fields: Object.assign({}, descriptionFields),
        order: descriptionFieldOrder.slice()
      });
    }

    function renderDescriptionFields() {
      fieldOrderList.replaceChildren();
      descriptionFieldOrder.forEach(function (key, index) {
        const row = document.createElement('div');
        row.className = 'field-order-row';

        const label = document.createElement('label');
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = Boolean(descriptionFields[key]);
        checkbox.disabled = descriptionSaving;
        checkbox.setAttribute('aria-label', '在 Tree View 展示' + descriptionFieldLabels[key]);
        checkbox.addEventListener('change', function () {
          const next = Object.assign({}, descriptionFields, { [key]: checkbox.checked });
          if (!descriptionFieldKeys.some(function (field) { return next[field]; })) {
            next.marketValue = true;
          }
          descriptionFields = next;
          commitDescriptionDisplay();
        });
        label.append(checkbox, document.createTextNode(descriptionFieldLabels[key]));
        row.appendChild(label);

        const actions = document.createElement('div');
        actions.className = 'field-order-actions';
        const up = document.createElement('button');
        up.type = 'button';
        up.className = 'secondary';
        up.textContent = '↑';
        up.title = '向前移动';
        up.disabled = descriptionSaving || index === 0;
        up.setAttribute('aria-label', '将' + descriptionFieldLabels[key] + '向前移动');
        up.addEventListener('click', function () {
          if (descriptionSaving || index === 0) return;
          const next = descriptionFieldOrder.slice();
          const moved = next.splice(index, 1)[0];
          next.splice(index - 1, 0, moved);
          descriptionFieldOrder = next;
          commitDescriptionDisplay();
        });
        const down = document.createElement('button');
        down.type = 'button';
        down.className = 'secondary';
        down.textContent = '↓';
        down.title = '向后移动';
        down.disabled = descriptionSaving || index === descriptionFieldOrder.length - 1;
        down.setAttribute('aria-label', '将' + descriptionFieldLabels[key] + '向后移动');
        down.addEventListener('click', function () {
          if (descriptionSaving || index === descriptionFieldOrder.length - 1) return;
          const next = descriptionFieldOrder.slice();
          const moved = next.splice(index, 1)[0];
          next.splice(index + 1, 0, moved);
          descriptionFieldOrder = next;
          commitDescriptionDisplay();
        });
        actions.append(up, down);
        row.appendChild(actions);
        fieldOrderList.appendChild(row);
      });
    }

    function setNotice(message, isError) {
      notice.textContent = message || '';
      notice.classList.toggle('error', Boolean(isError));
    }

    // 港币折算人民币只影响展示：costValue / marketValue / dayProfit 是金额，百分比
    // 是相对值，汇率在分子分母里约掉了。hkdRate 为 null 时原样输出。
    function convertAmount(row, value) {
      return row.currency === 'HKD' && hkdRate ? value * hkdRate : value;
    }

    function displayCurrency(row) {
      return row.currency === 'HKD' && hkdRate ? 'CNY' : row.currency;
    }

    function updateMetrics(row, tr) {
      const quantity = parseQuantity(row.quantity);
      const cost = parseCost(row.averageCost);
      const canCalculate = quantity !== null && cost !== null && Number.isFinite(row.currentPrice) && row.currentPrice > 0 && row.quoteState !== 'error' && row.quoteState !== 'missing';
      const marketValueCell = tr.querySelector('[data-field="marketValue"]');
      const profitCell = tr.querySelector('[data-field="profit"]');
      const returnCell = tr.querySelector('[data-field="return"]');
      const dayProfitCell = tr.querySelector('[data-field="dayProfit"]');
      profitCell.classList.remove('up', 'down');
      returnCell.classList.remove('up', 'down');
      dayProfitCell.classList.remove('up', 'down');
      if (!canCalculate) {
        marketValueCell.textContent = '—';
        profitCell.textContent = '—';
        returnCell.textContent = '—';
        dayProfitCell.textContent = '—';
        return;
      }
      const costValue = quantity * cost;
      const marketValue = quantity * row.currentPrice;
      const profit = marketValue - costValue;
      const percent = profit / costValue * 100;
      marketValueCell.textContent = formatNumber(convertAmount(row, marketValue), 2, 2) + ' ' + displayCurrency(row);
      profitCell.textContent = (profit >= 0 ? '+' : '') + formatNumber(convertAmount(row, profit), 2, 2) + ' ' + displayCurrency(row);
      returnCell.textContent = (percent >= 0 ? '+' : '') + formatNumber(percent, 2, 2) + '%';
      const className = profit > 0 ? 'up' : profit < 0 ? 'down' : '';
      if (className) {
        profitCell.classList.add(className);
        returnCell.classList.add(className);
      }
      const dayProfit = Number.isFinite(row.dayChange) ? quantity * row.dayChange : null;
      if (dayProfit === null) {
        dayProfitCell.textContent = '—';
      } else {
        dayProfitCell.textContent = (dayProfit >= 0 ? '+' : '') + formatNumber(convertAmount(row, dayProfit), 2, 2) + ' ' + displayCurrency(row);
        const dayClassName = dayProfit > 0 ? 'up' : dayProfit < 0 ? 'down' : '';
        if (dayClassName) {
          dayProfitCell.classList.add(dayClassName);
        }
      }
    }

    function updateQuoteCells(row, tr) {
      const priceCell = tr.querySelector('[data-field="currentPrice"]');
      const state = tr.querySelector('.state');
      priceCell.textContent = Number.isFinite(row.currentPrice)
        ? formatNumber(row.currentPrice, 2, 4) + ' ' + row.currency
        : '—';
      state.className = 'state ' + row.quoteState;
      state.textContent = row.quoteStateLabel;
      updateMetrics(row, tr);
    }

    function createCell(text) {
      const td = document.createElement('td');
      td.textContent = text;
      return td;
    }

    function blankCell() {
      return document.createElement('td');
    }

    function signedNumber(value) {
      return (value >= 0 ? '+' : '') + formatNumber(value, 2, 2);
    }

    function signedPercent(value) {
      return (value >= 0 ? '+' : '') + formatNumber(value, 2, 2) + '%';
    }

    function toneCell(text, value) {
      const cell = createCell(text);
      if (value > 0) cell.classList.add('up');
      if (value < 0) cell.classList.add('down');
      return cell;
    }

    function totalLabel(text) {
      const span = document.createElement('span');
      span.className = 'total-label';
      span.textContent = text;
      return span;
    }

    function mutedNote(text) {
      const span = document.createElement('span');
      span.className = 'muted';
      span.textContent = text;
      return span;
    }

    function renderTotals() {
      totalsElement.replaceChildren();
      const groups = new Map();
      rows.forEach(function (row) {
        const currency = row.currency === 'HKD' ? 'HKD' : 'CNY';
        if (!groups.has(currency)) {
          groups.set(currency, {
            currency: currency,
            itemCount: 0,
            pending: 0,
            costValue: 0,
            marketValue: 0,
            dayProfit: null,
            dayCount: 0,
          });
        }
        const group = groups.get(currency);
        group.itemCount += 1;
        const quantity = parseQuantity(row.quantity);
        const cost = parseCost(row.averageCost);
        const priced = Number.isFinite(row.currentPrice)
          && row.currentPrice > 0
          && row.quoteState !== 'error'
          && row.quoteState !== 'missing';
        if (quantity === null || cost === null || !priced) {
          group.pending += 1;
          return;
        }
        group.costValue += convertAmount(row, quantity * cost);
        group.marketValue += convertAmount(row, quantity * row.currentPrice);
        if (Number.isFinite(row.dayChange)) {
          group.dayProfit = (group.dayProfit === null ? 0 : group.dayProfit) + convertAmount(row, quantity * row.dayChange);
          group.dayCount += 1;
        }
      });
      groups.forEach(function (group) {
        const priced = group.costValue > 0;
        const profit = group.marketValue - group.costValue;
        const pricedCount = group.itemCount - group.pending;
        const tr = document.createElement('tr');
        tr.appendChild(blankCell());
        const labelCell = document.createElement('td');
        const convertedGroup = group.currency === 'HKD' && hkdRate;
        const groupUnit = convertedGroup ? 'CNY' : group.currency;
        labelCell.appendChild(totalLabel('合计 ' + (convertedGroup ? '港币折 CNY' : group.currency)));
        if (group.pending > 0) {
          labelCell.appendChild(mutedNote(' · ' + group.pending + ' 项待填写'));
        }
        tr.appendChild(labelCell);
        for (let index = 0; index < 5; index += 1) {
          tr.appendChild(blankCell());
        }
        tr.appendChild(createCell(priced ? formatNumber(group.marketValue, 2, 2) + ' ' + groupUnit : '—'));
        tr.appendChild(blankCell());
        tr.appendChild(toneCell(priced ? signedNumber(profit) : '—', priced ? profit : 0));
        tr.appendChild(toneCell(priced ? signedPercent(profit / group.costValue * 100) : '—', priced ? profit : 0));
        const dayCell = toneCell(
          group.dayProfit === null ? '—' : signedNumber(group.dayProfit),
          group.dayProfit === null ? 0 : group.dayProfit,
        );
        if (group.dayProfit !== null && group.dayCount < pricedCount) {
          dayCell.title = '仅 ' + group.dayCount + ' 项有当日行情';
        }
        tr.appendChild(dayCell);
        tr.appendChild(blankCell());
        tr.appendChild(blankCell());
        totalsElement.appendChild(tr);
      });
      renderAssetSummary();
    }

    function convertCashAmount(value) {
      return cash.currency === 'HKD' && hkdRate ? value * hkdRate : value;
    }

    function portfolioSummary(source = rows) {
      const cashAmount = parseCashAmount(cash.amount);
      const cashKnown = cashAmount !== null;
      const currencies = new Set();
      source.forEach(function (row) {
        currencies.add(row.currency === 'HKD' ? 'HKD' : 'CNY');
      });
      if (cashKnown && cashAmount > 0) {
        currencies.add(cash.currency === 'HKD' ? 'HKD' : 'CNY');
      }
      let currency;
      if (hkdRate) {
        currency = 'CNY';
      } else if (currencies.size === 0) {
        currency = 'CNY';
      } else if (currencies.size === 1) {
        currency = Array.from(currencies)[0];
      } else {
        currency = null;
      }
      let holdingsValue = 0;
      let pricedCount = 0;
      let pending = 0;
      const entries = [];
      source.forEach(function (row) {
        const quantity = parseQuantity(row.quantity);
        const cost = parseCost(row.averageCost);
        const priced = Number.isFinite(row.currentPrice)
          && row.currentPrice > 0
          && row.quoteState !== 'error'
          && row.quoteState !== 'missing';
        if (quantity === null || cost === null || !priced) {
          pending += 1;
          return;
        }
        pricedCount += 1;
        if (currency !== null) {
          const value = convertAmount(row, quantity * row.currentPrice);
          holdingsValue += value;
          entries.push({
            row, value, cost: convertAmount(row, quantity * cost),
            day: Number.isFinite(row.dayChange) ? convertAmount(row, quantity * row.dayChange) : null
          });
        }
      });
      const cashValue = currency === null || !cashKnown
        ? null
        : convertCashAmount(cashAmount);
      const totalAssets = currency === null || cashValue === null
        ? null
        : holdingsValue + cashValue;
      const investedPercent = totalAssets !== null && totalAssets > 0
        ? holdingsValue / totalAssets * 100
        : null;
      const cashPercent = totalAssets !== null && totalAssets > 0 && cashValue !== null
        ? cashValue / totalAssets * 100
        : null;
      return {
        currency: currency,
        holdingsValue: holdingsValue,
        cashValue: cashValue,
        totalAssets: totalAssets,
        investedPercent: investedPercent,
        cashPercent: cashPercent,
        entries, pricedCount: pricedCount,
        pending: pending
      };
    }

    function renderAnalysis(portfolio) {
      const panel = document.getElementById('analysis');
      const title = document.getElementById('analysisTitle');
      const content = document.getElementById('analysisContent');
      const expanded = new Set(Array.from(content.querySelectorAll('details[open]'), el => el.dataset.tag));
      content.replaceChildren();
      panel.hidden = !rows.length || portfolio.totalAssets === null;
      if (panel.hidden) return;
      const { entries, totalAssets, currency } = portfolio;
      const byDay = entries.filter(item => item.day !== null).sort((a, b) => b.day - a.day);
      const sum = (items, key) => items.reduce((total, item) => total + item[key], 0);
      const weight = value => totalAssets > 0 ? formatNumber(value / totalAssets * 100, 2, 2) + '%' : '—';
      const money = value => formatNumber(value, 2, 2) + ' ' + currency;
      const today = items => items.length ? signedNumber(sum(items, 'day')) + ' ' + currency : '—';
      const line = (parent, text, style = '') => {
        const p = document.createElement('p');
        p.textContent = text;
        p.className = style;
        parent.appendChild(p);
      };
      const stale = entries.filter(item => item.row.quoteState === 'stale').length;
      title.textContent = '持仓分析 · 今日估算 ' + today(byDay) + ' · 今日盈亏 ' + byDay.length + '/' + rows.length
        + ' · 市值 ' + entries.length + '/' + rows.length + (stale ? ' · 含过期行情 ' + stale + ' 只' : '');
      if (!entries.length) {
        line(content, '等待有效行情与完整的持仓数量、成本。');
        return;
      }
      const best = byDay[0];
      const worst = byDay[byDay.length - 1];
      const contribution = item => item.row.name + ' ' + signedNumber(item.day) + ' ' + currency;
      line(content, [
        '上涨 ' + byDay.filter(item => item.day > 0).length,
        '下跌 ' + byDay.filter(item => item.day < 0).length,
        '平盘 ' + byDay.filter(item => item.day === 0).length,
        best && best.day > 0 && '最大正贡献 ' + contribution(best),
        worst && worst.day < 0 && '最大负贡献 ' + contribution(worst)
      ].filter(Boolean).join(' · '));
      const ranked = entries.slice().sort((a, b) => b.value - a.value);
      line(content, [1, 3, 5].filter(n => n <= ranked.length)
        .map(n => '前 ' + n + ' 大持仓 ' + weight(sum(ranked.slice(0, n), 'value'))).join(' · '));
      const share = matches => weight(sum(entries.filter(item => matches(item.row)), 'value'));
      line(content, 'A 股 ' + share(row => row.kind === 'stock' && row.market === 'CN')
        + ' · 港股 ' + share(row => row.market === 'HK') + ' · 境内 ETF ' + share(row => row.kind === 'fund')
        + ' · 现金 ' + weight(portfolio.cashValue));
      line(content, '按当前表格估算，占比以可用市值加现金为分母。展开标签可查看每只持仓的今日贡献。', 'muted');
      const tags = new Map();
      for (const item of entries) {
        const tag = String(item.row.tag ?? '').trim() || '未标注';
        if (!tags.has(tag)) tags.set(tag, []);
        tags.get(tag).push(item);
      }
      const names = Array.from(tags.keys()).sort((a, b) => Number(a === '未标注') - Number(b === '未标注'));
      for (const tag of names) {
        const items = tags.get(tag);
        const value = sum(items, 'value');
        const cost = sum(items, 'cost');
        const daily = items.filter(item => item.day !== null);
        const section = document.createElement('details');
        section.dataset.tag = tag;
        section.open = expanded.has(tag);
        const label = document.createElement('summary');
        label.textContent = tag + ' · ' + money(value) + ' · 仓位 ' + weight(value)
          + ' · 浮盈 ' + signedPercent((value - cost) / cost * 100)
          + ' · 今日 ' + today(daily) + ' (' + daily.length + '/' + items.length + ')';
        section.appendChild(label);
        for (const item of items) {
          line(section, item.row.name + ' · ' + money(item.value) + ' · 今日 ' + today(item.day === null ? [] : [item]), 'entry');
        }
        content.appendChild(section);
      }
    }

    function updateWeightCells(summary) {
      rows.forEach(function (row) {
        const tr = rowsElement.querySelector('[data-key="' + CSS.escape(rowKey(row)) + '"]');
        const cell = tr && tr.querySelector('[data-field="weight"]');
        if (!cell) return;
        const quantity = parseQuantity(row.quantity);
        const cost = parseCost(row.averageCost);
        const priced = Number.isFinite(row.currentPrice)
          && row.currentPrice > 0
          && row.quoteState !== 'error'
          && row.quoteState !== 'missing';
        if (
          summary.currency === null
          || summary.totalAssets === null
          || summary.totalAssets <= 0
          || quantity === null
          || cost === null
          || !priced
        ) {
          cell.textContent = '—';
          return;
        }
        const weight = convertAmount(row, quantity * row.currentPrice) / summary.totalAssets * 100;
        cell.textContent = formatNumber(weight, 2, 2) + '%';
      });
    }

    function renderAssetSummary() {
      const summaryValue = portfolioSummary();
      if (summaryValue.currency === null) {
        assetTotal.textContent = '未合并';
        assetHoldings.textContent = '未合并';
        assetInvested.textContent = '—';
        assetCashPercent.textContent = '—';
        assetNote.textContent = '未启用港币折算，混币持仓与现金不合并，无法计算总资产和仓位。';
      } else if (summaryValue.totalAssets === null) {
        assetTotal.textContent = '—';
        assetHoldings.textContent = '—';
        assetInvested.textContent = '—';
        assetCashPercent.textContent = '—';
        assetNote.textContent = '现金金额无效，无法计算总资产和仓位。';
      } else {
        assetTotal.textContent = formatNumber(summaryValue.totalAssets, 2, 2) + ' ' + summaryValue.currency;
        assetHoldings.textContent = formatNumber(summaryValue.holdingsValue, 2, 2) + ' ' + summaryValue.currency;
        assetInvested.textContent = summaryValue.investedPercent === null
          ? '—'
          : formatNumber(summaryValue.investedPercent, 2, 2) + '%';
        assetCashPercent.textContent = summaryValue.cashPercent === null
          ? '—'
          : formatNumber(summaryValue.cashPercent, 2, 2) + '%';
        assetNote.textContent = summaryValue.pending > 0
          ? '部分持仓未填写完整或缺价，总资产按可用市值计算。现金不参与盈亏。'
          : '总资产 = 持仓市值 + 现金；现金不参与浮动盈亏或当日盈亏。';
      }
      updateWeightCells(summaryValue);
      renderAnalysis(summaryValue);
    }

    function renderRows(focus) {
      rowsElement.replaceChildren();
      emptyState.hidden = rows.length > 0;
      const validKeys = new Set(rows.map(rowKey));
      Array.from(selectedRows).forEach(function (key) {
        if (!validKeys.has(key)) selectedRows.delete(key);
      });

      rows.forEach(function (row) {
        const tr = document.createElement('tr');
        tr.dataset.key = rowKey(row);

        const selectCell = document.createElement('td');
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = selectedRows.has(rowKey(row));
        checkbox.setAttribute('aria-label', '选择 ' + row.name);
        checkbox.addEventListener('change', function () {
          if (checkbox.checked) selectedRows.add(rowKey(row));
          else selectedRows.delete(rowKey(row));
          updateControls();
        });
        selectCell.appendChild(checkbox);
        tr.appendChild(selectCell);

        const instrumentCell = document.createElement('td');
        const name = document.createElement('button');
        name.type = 'button';
        name.className = 'instrument';
        name.textContent = row.name;
        name.addEventListener('click', function () {
          vscode.postMessage({ type: 'openQuote', symbol: row.symbol });
        });
        const symbol = document.createElement('div');
        symbol.className = 'symbol';
        symbol.textContent = row.symbol + (row.kind === 'fund' ? ' · ETF' : ' · 股票');
        instrumentCell.append(name, symbol);
        tr.appendChild(instrumentCell);

        tr.appendChild(createCell(row.market === 'HK' ? '港股 / HKD' : 'A 股 / CNY'));

        const tagCell = document.createElement('td');
        const tagInput = document.createElement('input');
        tagInput.type = 'text';
        tagInput.value = String(row.tag ?? '');
        tagInput.placeholder = '可选';
        tagInput.dataset.role = 'tag';
        tagInput.setAttribute('aria-label', row.name + ' 标签');
        tagInput.addEventListener('input', function () {
          row.tag = tagInput.value;
          renderAnalysis(portfolioSummary());
          markDirty();
        });
        tagCell.appendChild(tagInput);
        tr.appendChild(tagCell);

        const quantityCell = document.createElement('td');
        const quantityInput = document.createElement('input');
        quantityInput.type = 'number';
        quantityInput.min = '1';
        quantityInput.step = '1';
        quantityInput.value = String(row.quantity ?? '');
        quantityInput.dataset.role = 'quantity';
        quantityInput.setAttribute('aria-label', row.name + ' 持有数量');
        quantityInput.addEventListener('input', function () {
          row.quantity = quantityInput.value;
          quantityInput.classList.toggle('invalid', parseQuantity(row.quantity) === null);
          quantityInput.title = parseQuantity(row.quantity) === null ? '请输入大于 0 的整数' : '';
          markDirty();
          updateMetrics(row, tr);
          renderTotals();
        });
        quantityCell.appendChild(quantityInput);
        tr.appendChild(quantityCell);

        const costCell = document.createElement('td');
        const costInput = document.createElement('input');
        costInput.type = 'number';
        costInput.min = '0';
        costInput.step = 'any';
        costInput.value = String(row.averageCost ?? '');
        costInput.dataset.role = 'cost';
        costInput.setAttribute('aria-label', row.name + ' 平均成本');
        costInput.addEventListener('input', function () {
          row.averageCost = costInput.value;
          costInput.classList.toggle('invalid', parseCost(row.averageCost) === null);
          costInput.title = parseCost(row.averageCost) === null ? '请输入大于 0 的数字' : '';
          markDirty();
          updateMetrics(row, tr);
          renderTotals();
        });
        costCell.appendChild(costInput);
        tr.appendChild(costCell);

        const currentPriceCell = createCell('—');
        currentPriceCell.dataset.field = 'currentPrice';
        tr.appendChild(currentPriceCell);
        const marketValueCell = createCell('—');
        marketValueCell.dataset.field = 'marketValue';
        tr.appendChild(marketValueCell);
        const weightCell = createCell('—');
        weightCell.dataset.field = 'weight';
        tr.appendChild(weightCell);
        const profitCell = createCell('—');
        profitCell.dataset.field = 'profit';
        tr.appendChild(profitCell);
        const returnCell = createCell('—');
        returnCell.dataset.field = 'return';
        tr.appendChild(returnCell);
        const dayProfitCell = createCell('—');
        dayProfitCell.dataset.field = 'dayProfit';
        tr.appendChild(dayProfitCell);
        const stateCell = document.createElement('td');
        const state = document.createElement('span');
        state.className = 'state ' + row.quoteState;
        state.textContent = row.quoteStateLabel;
        stateCell.appendChild(state);
        tr.appendChild(stateCell);

        const actionCell = document.createElement('td');
        const adjustButton = document.createElement('button');
        adjustButton.type = 'button';
        adjustButton.className = 'secondary row-action';
        adjustButton.textContent = '调仓';
        const rowReady = parseQuantity(row.quantity) !== null && parseCost(row.averageCost) !== null;
        adjustButton.disabled = !rowReady || busy || saving;
        adjustButton.title = rowReady
          ? '记录一次买入或卖出，并重算平均成本'
          : '请先填写有效的数量和平均成本';
        adjustButton.addEventListener('click', function () {
          const alreadyOpen = openAdjustSymbol === row.symbol;
          closeAdjustPanel();
          if (!alreadyOpen) {
            openAdjustSymbol = row.symbol;
            adjustState = { symbol: row.symbol, direction: 'buy', quantity: '', price: '' };
          }
          renderRows();
        });
        actionCell.appendChild(adjustButton);
        tr.appendChild(actionCell);

        rowsElement.appendChild(tr);
        if (openAdjustSymbol === row.symbol && adjustState) {
          rowsElement.appendChild(buildAdjustRow(row));
        }
        quantityInput.classList.toggle('invalid', parseQuantity(row.quantity) === null);
        costInput.classList.toggle('invalid', parseCost(row.averageCost) === null);
        updateQuoteCells(row, tr);
      });

      renderTotals();
      updateControls();
      focusInput(focus);
    }

    function focusInput(focus) {
      if (focus && focus.type === 'search') {
        activatePane('search');
      } else if (focus && focus.type === 'cash') {
        cashAmountInput.focus();
        cashAmountInput.select();
      } else if (focus && focus.type === 'holding') {
        focusRow(rows.find(function (row) { return row.id === focus.holdingId; }), 'quantity');
      }
    }

    function focusRow(row, role) {
      if (!row) return;
      const tr = rowsElement.querySelector('[data-key="' + CSS.escape(rowKey(row)) + '"]');
      const input = tr && tr.querySelector('[data-role="' + role + '"]');
      if (input) {
        input.focus();
        input.select();
        tr.scrollIntoView({ block: 'center' });
      }
    }

    focusInvalidButton.addEventListener('click', function () {
      if (cashValidationError()) {
        cashAmountInput.focus();
        cashAmountInput.select();
        return;
      }
      const firstInvalid = rows.find(function (row) { return validationError(row); });
      if (firstInvalid) focusRow(firstInvalid, parseQuantity(firstInvalid.quantity) === null ? 'quantity' : 'cost');
    });

    function renderSearchResults() {
      searchResultsElement.replaceChildren();
      const existingSymbols = new Set(rows.map(function (row) { return row.symbol; }));
      searchResults.forEach(function (result) {
        const alreadyAdded = existingSymbols.has(result.symbol);
        const label = document.createElement('label');
        label.className = 'search-result' + (alreadyAdded ? ' disabled' : '');
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.disabled = alreadyAdded || saving;
        checkbox.checked = selectedResults.has(result.symbol) && !alreadyAdded;
        checkbox.addEventListener('change', function () {
          if (checkbox.checked) selectedResults.add(result.symbol);
          else selectedResults.delete(result.symbol);
          addSelectedButton.disabled = selectedResults.size === 0 || saving;
        });
        const title = document.createElement('div');
        const strong = document.createElement('strong');
        strong.textContent = result.name;
        const meta = document.createElement('div');
        meta.className = 'result-meta';
        meta.textContent = result.symbol + ' · ' + (result.kind === 'fund' ? 'ETF' : '股票') + (result.abbreviation ? ' · ' + result.abbreviation.toUpperCase() : '');
        title.append(strong, meta);
        const status = document.createElement('span');
        status.className = 'muted';
        status.textContent = alreadyAdded ? '已在表格中' : result.quoteStateLabel;
        label.append(checkbox, title, status);
        searchResultsElement.appendChild(label);
      });
      searchActions.hidden = searchResults.length === 0;
      addSelectedButton.disabled = selectedResults.size === 0 || saving;
    }

    function runSearch() {
      clearSearchResults();
      const query = searchInput.value.trim();
      if (!query) {
        searchStatus.textContent = '请输入名称、简称或代码。';
        return;
      }
      searchStatus.textContent = '正在搜索…';
      vscode.postMessage({ type: 'search', query: query, requestId: latestRequestId });
    }

    function clearSearchResults() {
      clearTimeout(searchTimer);
      latestRequestId = ++requestId;
      searchResults = [];
      selectedResults.clear();
      renderSearchResults();
      vscode.postMessage({ type: 'cancelSearch' });
    }

    searchInput.addEventListener('input', function () {
      clearSearchResults();
      const query = searchInput.value.trim();
      searchStatus.textContent = query ? '等待搜索…' : '请输入名称、简称或代码。';
      if (!query) return;
      searchTimer = setTimeout(runSearch, 350);
    });

    // 汇率改动即时写回配置。0.9 与 package.json 的 default 保持一致。
    function updateHkdRate(value, forceInput) {
      if (value !== null && (typeof value !== 'number' || !Number.isFinite(value))) return;
      hkdRate = value;
      if (value !== null) lastHkdRate = value;
      hkdRateEnabled.checked = value !== null;
      hkdRateInput.disabled = value === null;
      if (forceInput || document.activeElement !== hkdRateInput) {
        hkdRateInput.value = value === null ? '' : String(value);
      }
    }

    function updateCash(value, forceInput) {
      const amount = value && Number.isFinite(Number(value.amount)) && Number(value.amount) >= 0
        ? Number(value.amount)
        : 0;
      const currency = value && value.currency === 'HKD' ? 'HKD' : 'CNY';
      cash = { amount: String(amount), currency: currency };
      if (forceInput || document.activeElement !== cashAmountInput) {
        cashAmountInput.value = String(amount);
      }
      cashCurrencySelect.value = currency;
      cashAmountInput.classList.toggle('invalid', parseCashAmount(cash.amount) === null);
    }

    function submitHkdRate(value) {
      if (value !== null && (typeof value !== 'number' || !isFinite(value) || value < 0.1 || value > 2)) {
        setNotice('港币汇率需填 0.1 到 2 之间的数字。', true);
        updateHkdRate(hkdRate, true);
        return;
      }
      vscode.postMessage({ type: 'setHkdRate', value: value });
    }

    hkdRateEnabled.addEventListener('change', function () {
      submitHkdRate(hkdRateEnabled.checked ? lastHkdRate : null);
    });
    hkdRateInput.addEventListener('change', function () {
      submitHkdRate(Number(hkdRateInput.value));
    });
    hkdRateReset.addEventListener('click', function () {
      submitHkdRate(0.9);
    });
    summaryModeSelect.addEventListener('change', function () {
      vscode.postMessage({ type: 'setSummaryMode', mode: summaryModeSelect.value });
    });
    cashAmountInput.addEventListener('input', function () {
      cash.amount = cashAmountInput.value;
      cashAmountInput.classList.toggle('invalid', parseCashAmount(cash.amount) === null);
      markDirty();
      renderTotals();
    });
    cashCurrencySelect.addEventListener('change', function () {
      cash.currency = cashCurrencySelect.value === 'HKD' ? 'HKD' : 'CNY';
      markDirty();
      renderTotals();
    });
    searchInput.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') {
        event.preventDefault();
        clearTimeout(searchTimer);
        runSearch();
      }
    });
    searchButton.addEventListener('click', runSearch);

    function addInstruments(entries, selected) {
      if (saving) return 0;
      const existingSymbols = new Set(rows.map(function (row) { return row.symbol; }));
      const added = entries.filter(function (entry) {
        return selected.has(entry.symbol) && !existingSymbols.has(entry.symbol);
      });
      added.forEach(function (entry) {
        rows.push(Object.assign({}, entry, {
          tag: '',
          quantity: '',
          averageCost: ''
        }));
      });
      selected.clear();
      if (added.length > 0) {
        markDirty();
        renderRows();
        setNotice('已加入 ' + added.length + ' 项，请填写数量和平均成本后保存。', false);
        const first = rows.find(function (row) { return row.symbol === added[0].symbol; });
        const tr = first && rowsElement.querySelector('[data-key="' + CSS.escape(rowKey(first)) + '"]');
        const input = tr && tr.querySelector('[data-role="quantity"]');
        if (input) input.focus();
      }
      return added.length;
    }

    addSelectedButton.addEventListener('click', function () {
      if (addInstruments(searchResults, selectedResults) > 0) renderSearchResults();
    });

    function watchlistSelectable() {
      const existingSymbols = new Set(rows.map(function (row) { return row.symbol; }));
      return watchlistEntries.filter(function (entry) {
        return !existingSymbols.has(entry.symbol);
      });
    }

    function updateWatchlistControls() {
      const selectable = watchlistSelectable();
      const allSelected = selectable.length > 0 && selectable.every(function (entry) {
        return selectedWatchlist.has(entry.symbol);
      });
      watchlistSelectAllButton.textContent = allSelected ? '全不选' : '全选';
      watchlistSelectAllButton.disabled = selectable.length === 0 || busy || saving;
      addWatchlistButton.disabled = selectedWatchlist.size === 0 || busy || saving;
    }

    function renderWatchlistEntries() {
      watchlistResultsElement.replaceChildren();
      watchlistStatus.textContent = watchlistEntries.length === 0
        ? '股票与 ETF 自选中暂无可入持仓的标的；指数、期货与美股不在持仓范围。'
        : '共 ' + watchlistEntries.length + ' 项可添加，勾选后加入下方表格并填写数量与平均成本。';
      const existingSymbols = new Set(rows.map(function (row) { return row.symbol; }));
      watchlistEntries.forEach(function (entry) {
        const alreadyAdded = existingSymbols.has(entry.symbol);
        const label = document.createElement('label');
        label.className = 'search-result' + (alreadyAdded ? ' disabled' : '');
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.disabled = alreadyAdded || saving;
        checkbox.checked = selectedWatchlist.has(entry.symbol) && !alreadyAdded;
        checkbox.addEventListener('change', function () {
          if (checkbox.checked) selectedWatchlist.add(entry.symbol);
          else selectedWatchlist.delete(entry.symbol);
          updateWatchlistControls();
        });
        const title = document.createElement('div');
        const strong = document.createElement('strong');
        strong.textContent = entry.name;
        const meta = document.createElement('div');
        meta.className = 'result-meta';
        meta.textContent = entry.symbol + ' · ' + (entry.kind === 'fund' ? 'ETF' : '股票') + ' · ' + (entry.market === 'HK' ? '港股' : 'A 股');
        title.append(strong, meta);
        const status = document.createElement('span');
        status.className = 'muted';
        status.textContent = alreadyAdded
          ? '已在表格中'
          : (Number.isFinite(entry.currentPrice) ? formatNumber(entry.currentPrice, 2, 4) + ' ' + entry.currency : entry.quoteStateLabel);
        label.append(checkbox, title, status);
        watchlistResultsElement.appendChild(label);
      });
      watchlistActions.hidden = watchlistEntries.length === 0;
      updateWatchlistControls();
    }

    function activatePane(pane) {
      activePane = pane === 'watchlist' ? 'watchlist' : 'search';
      const isSearch = activePane === 'search';
      tabSearch.classList.toggle('active', isSearch);
      tabWatchlist.classList.toggle('active', !isSearch);
      tabSearch.setAttribute('aria-selected', String(isSearch));
      tabWatchlist.setAttribute('aria-selected', String(!isSearch));
      searchPane.hidden = !isSearch;
      watchlistPane.hidden = isSearch;
      if (isSearch) searchInput.focus();
      else renderWatchlistEntries();
    }

    tabSearch.addEventListener('click', function () { activatePane('search'); });
    tabWatchlist.addEventListener('click', function () {
      activatePane('watchlist');
      vscode.postMessage({ type: 'watchlist' });
    });

    function pruneWatchlistSelection(validSymbols) {
      Array.from(selectedWatchlist).forEach(function (symbol) {
        if (!validSymbols.has(symbol)) selectedWatchlist.delete(symbol);
      });
    }

    watchlistSelectAllButton.addEventListener('click', function () {
      const selectable = watchlistSelectable();
      const allSelected = selectable.length > 0 && selectable.every(function (entry) {
        return selectedWatchlist.has(entry.symbol);
      });
      if (allSelected) {
        selectable.forEach(function (entry) { selectedWatchlist.delete(entry.symbol); });
      } else {
        selectable.forEach(function (entry) { selectedWatchlist.add(entry.symbol); });
      }
      renderWatchlistEntries();
    });

    addWatchlistButton.addEventListener('click', function () {
      if (addInstruments(watchlistEntries, selectedWatchlist) > 0) renderWatchlistEntries();
    });

    selectAll.addEventListener('change', function () {
      selectedRows.clear();
      if (selectAll.checked) rows.forEach(function (row) { selectedRows.add(rowKey(row)); });
      renderRows();
    });

    deleteButton.addEventListener('click', function () {
      if (selectedRows.size === 0) return;
      const deleted = selectedRows.size;
      rows = rows.filter(function (row) { return !selectedRows.has(rowKey(row)); });
      selectedRows.clear();
      closeAdjustPanel();
      markDirty();
      renderRows();
      renderSearchResults();
      setNotice('已从草稿移除 ' + deleted + ' 项，保存后生效。', false);
    });

    discardButton.addEventListener('click', function () {
      vscode.postMessage({ type: 'discard' });
    });
    refreshButton.addEventListener('click', function () {
      vscode.postMessage({ type: 'refresh' });
    });
    function requestSave() {
      if (saveButton.disabled) return;
      saving = true;
      updateControls();
      setNotice('正在保存…', false);
      vscode.postMessage({
        type: 'save',
        rows: serializeRows(),
        cash: serializeCash()
      });
    }
    saveButton.addEventListener('click', requestSave);
    window.addEventListener('keydown', function (event) {
      if (document.body.classList.contains('private')) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        requestSave();
      }
    });

    window.addEventListener('message', function (event) {
      const message = event.data;
      if (!message || typeof message.type !== 'string') return;
      if (message.type === 'privacy') {
        document.body.classList.toggle('private', message.enabled);
        return;
      }
      if (message.type === 'focus') {
        focusInput(message.focus);
        return;
      }
      if (message.type === 'state') {
        document.body.classList.toggle('private', message.privacy);
        closeAdjustPanel();
        rows = Array.isArray(message.rows) ? message.rows : [];
        dirty = Boolean(message.dirty);
        saving = Boolean(message.saving);
        if (message.clearSearch) {
          searchInput.value = '';
          clearSearchResults();
          searchStatus.textContent = '可连续搜索并勾选多个结果，再统一填写数量与平均成本。';
        }
        watchlistEntries = Array.isArray(message.watchlistEntries) ? message.watchlistEntries : [];
        selectedWatchlist.clear();
        colorConvention = message.colorConvention === 'international' ? 'international' : 'china';
        document.body.classList.toggle('international', colorConvention === 'international');
        updateHkdRate(message.hkdRate, true);
        summaryMode = message.summaryMode === 'tag' ? 'tag' : 'group';
        summaryModeSelect.value = summaryMode;
        updateCash(message.cash, true);
        updateDescriptionState(message.descriptionFields, message.descriptionFieldOrder);
        descriptionSaving = false;
        renderDescriptionFields();
        selectedRows.clear();
        renderRows(message.focus);
        renderSearchResults();
        if (activePane === 'watchlist') renderWatchlistEntries();
        setNotice(message.saveError || message.message || '', Boolean(message.saveError));
        return;
      }
      if (message.type === 'descriptionDisplay') {
        updateDescriptionState(message.fields, message.order);
        descriptionSaving = false;
        renderDescriptionFields();
        return;
      }
      if (message.type === 'summaryMode') {
        summaryMode = message.mode === 'tag' ? 'tag' : 'group';
        summaryModeSelect.value = summaryMode;
        return;
      }
      if (message.type === 'adjustPreviewResult') {
        if (!adjustState || message.symbol !== adjustState.symbol) return;
        if (message.requestId !== latestAdjustPreviewId) return;
        const preview = rowsElement.querySelector('[data-role="adjustPreview"]');
        if (!preview) return;
        adjustCanApply = Boolean(message.ok);
        preview.classList.toggle('is-error', !message.ok);
        preview.textContent = adjustPreviewText(message);
        if (message.ok) {
          const projected = portfolioSummary(rows.flatMap(row => row.symbol !== message.symbol
            ? [row] : message.cleared ? [] : [{ ...row, quantity: message.quantity, averageCost: message.averageCost }]));
          const percent = projected.pending ? null : projected.investedPercent;
          preview.textContent += ' · 现金不变时总仓位 ' + (percent === null ? '—' : formatNumber(percent, 2, 2) + '%');
        }
        const applyButton = preview.parentElement.querySelector('.adjust-actions button');
        if (applyButton) applyButton.disabled = !message.ok || busy || saving;
        return;
      }
      if (message.type === 'searchResults' && message.requestId === latestRequestId) {
        searchResults = Array.isArray(message.results) ? message.results : [];
        selectedResults.clear();
        searchStatus.textContent = searchResults.length > 0 ? '找到 ' + searchResults.length + ' 项，可多选添加。' : '未找到匹配的股票或境内 ETF。';
        renderSearchResults();
        return;
      }
      if (message.type === 'watchlistEntries' && Array.isArray(message.entries)) {
        watchlistEntries = message.entries;
        pruneWatchlistSelection(new Set(watchlistEntries.map(function (entry) { return entry.symbol; })));
        if (activePane === 'watchlist') renderWatchlistEntries();
        return;
      }
      if (message.type === 'quoteUpdate' && Array.isArray(message.quotes)) {
        colorConvention = message.colorConvention === 'international' ? 'international' : 'china';
        document.body.classList.toggle('international', colorConvention === 'international');
        updateHkdRate(message.hkdRate, false);
        const quotes = new Map(message.quotes.map(function (quote) { return [quote.symbol, quote]; }));
        rows.forEach(function (row) {
          const quote = quotes.get(row.symbol);
          if (!quote) return;
          row.currentPrice = quote.currentPrice;
          row.currency = quote.currency;
          row.quoteState = quote.quoteState;
          row.quoteStateLabel = quote.quoteStateLabel;
          row.dayChange = quote.dayChange;
          const tr = rowsElement.querySelector('[data-key="' + CSS.escape(rowKey(row)) + '"]');
          if (tr) updateQuoteCells(row, tr);
        });
        renderTotals();
        return;
      }
      if (message.type === 'searchError' && message.requestId === latestRequestId) {
        searchResults = [];
        searchStatus.textContent = '搜索失败：' + message.message;
        renderSearchResults();
        return;
      }
      if (message.type === 'busy') {
        busy = Boolean(message.value);
        updateControls();
        updateWatchlistControls();
        return;
      }
      if (message.type === 'saving') {
        saving = Boolean(message.value);
        updateControls();
        renderSearchResults();
        if (activePane === 'watchlist') renderWatchlistEntries();
        return;
      }
      if (message.type === 'operationNotice') {
        setNotice(message.message || '', false);
        return;
      }
      if (message.type === 'saveError' || message.type === 'operationError') {
        if ('hkdRate' in message) updateHkdRate(message.hkdRate, true);
        if ('descriptionFields' in message) {
          updateDescriptionState(message.descriptionFields, message.descriptionFieldOrder);
          descriptionSaving = false;
          renderDescriptionFields();
        }
        if ('summaryMode' in message) {
          summaryMode = message.summaryMode === 'tag' ? 'tag' : 'group';
          summaryModeSelect.value = summaryMode;
        }
        setNotice(message.message || '操作失败', true);
      }
    });

    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
  }
}
