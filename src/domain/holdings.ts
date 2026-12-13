import type {
  CashBalance,
  Holding,
  HoldingCurrency,
  Quote,
} from './models';
import { shanghaiDateString } from './tradingCalendar';

export const DEFAULT_HOLDING_HKD_RATE = 0.9;
export const MIN_HOLDING_HKD_RATE = 0.1;
export const MAX_HOLDING_HKD_RATE = 2;
export const EMPTY_CASH_BALANCE: CashBalance = { amount: 0, currency: 'CNY' };

export function cashBalanceOf(state: { cash?: CashBalance }): CashBalance {
  return state.cash ? { ...state.cash } : { ...EMPTY_CASH_BALANCE };
}

export interface HoldingMetrics {
  currency: HoldingCurrency;
  quantity: number;
  averageCost: number;
  currentPrice: number;
  costValue: number;
  marketValue: number;
  previousValue: number | null;
  profit: number;
  returnPercent: number;
  dayProfit: number | null;
  dayProfitPercent: number | null;
}

/** currency 为 null 表示混币未合并，此时全部金额与比例也为 null。 */
export interface HoldingSummary {
  currency: HoldingCurrency | null;
  /** 汇总实际使用的折算汇率；原币总计或未合并时为 null。 */
  hkdRate: number | null;
  itemCount: number;
  pricedItemCount: number;
  costValue: number | null;
  marketValue: number | null;
  profit: number | null;
  returnPercent: number | null;
  dayProfit: number | null;
  dayProfitPercent: number | null;
}

/** 账户级汇总：持仓市值与现金共同构成总资产，盈亏仍只统计持仓。 */
export interface PortfolioSummary extends HoldingSummary {
  dayItemCount: number;
  staleItemCount: number;
  cash: CashBalance;
  cashValue: number | null;
  totalAssets: number | null;
  investedPercent: number | null;
  cashPercent: number | null;
}

export function holdingCurrency(holding: Holding): HoldingCurrency {
  return holding.market === 'HK' ? 'HKD' : 'CNY';
}

function isValidHkdRate(rate: unknown): rate is number {
  return typeof rate === 'number'
    && Number.isFinite(rate)
    && rate >= MIN_HOLDING_HKD_RATE
    && rate <= MAX_HOLDING_HKD_RATE;
}

/** 手动配置不是合法汇率时回到占位默认值；显式 null 仍表示关闭折算。 */
export function normalizeHoldingHkdRate(value: unknown): number | null {
  if (value === null) {
    return null;
  }
  return isValidHkdRate(value) ? value : DEFAULT_HOLDING_HKD_RATE;
}

function hasMixedHoldingCurrencies(holdings: readonly Holding[]): boolean {
  return new Set(holdings.map(holdingCurrency)).size > 1;
}

/**
 * 取可用于计算当日盈亏的涨跌额，不属于当前交易日时返回 null。
 *
 * 当日汇总和单只持仓都需要有效昨收，时间异常或日历未覆盖时不估算。
 * 而当日盈亏关心的是这份数据属于哪个交易日。刷新失败时 state 会是 stale，但
 * 只要 asOf 仍落在本交易日的行情区间内，数据就依然属于当天，照常显示可以避免
 * 刷新抖动时数值在金额与占位符之间反复跳变；反过来，缓存跨了交易日时 asOf 会
 * 早于当日行情起点，此时必须退回 null，否则会把上一交易日的涨跌当成今日盈亏。
 */
export function holdingDayChange(
  quote: Quote | undefined,
  now: Date = new Date(),
): number | null {
  if (!quote || quote.state === 'error' || quote.change === null || !Number.isFinite(quote.change)
    || quote.previousClose === null || !Number.isFinite(quote.previousClose) || quote.previousClose <= 0
    || quote.staleReason === 'future-timestamp' || quote.staleReason === 'calendar-uncovered') {
    return null;
  }
  // 停牌当日没有成交，昨收与最新价相同，算出来的"0"会被误读成"今天不涨不跌"。
  if (quote.suspended === true) {
    return null;
  }
  if (quote.tradingDate !== shanghaiDateString(now)) {
    return null;
  }
  if (quote.quoteValidSince !== undefined && quote.asOf < quote.quoteValidSince) {
    return null;
  }
  return quote.change;
}

export function holdingDayProfit(
  holding: Holding,
  quote: Quote | undefined,
  now: Date = new Date(),
): number | null {
  const change = holdingDayChange(quote, now);
  return change === null ? null : change * holding.quantity;
}

export function calculateHoldingMetrics(
  holding: Holding,
  quote: Quote | undefined,
  now: Date = new Date(),
): HoldingMetrics | undefined {
  if (
    !quote ||
    quote.state === 'error' ||
    quote.symbol !== holding.symbol ||
    quote.market !== holding.market ||
    quote.price === null ||
    !Number.isFinite(quote.price) ||
    quote.price <= 0
  ) {
    return undefined;
  }
  const costValue = holding.quantity * holding.averageCost;
  const marketValue = holding.quantity * quote.price;
  const previousValue =
    quote.previousClose !== null && quote.previousClose > 0
      ? holding.quantity * quote.previousClose
      : null;
  const profit = marketValue - costValue;
  if (
    !Number.isFinite(costValue) ||
    !Number.isFinite(marketValue) ||
    !Number.isFinite(profit) ||
    costValue <= 0
  ) {
    return undefined;
  }
  const dayProfit = holdingDayProfit(holding, quote, now);
  return {
    currency: holdingCurrency(holding),
    quantity: holding.quantity,
    averageCost: holding.averageCost,
    currentPrice: quote.price,
    costValue,
    marketValue,
    previousValue,
    profit,
    returnPercent: (profit / costValue) * 100,
    dayProfit,
    dayProfitPercent:
      dayProfit !== null && previousValue !== null && previousValue > 0
        ? (dayProfit / previousValue) * 100
        : null,
  };
}

/**
 * 账户汇总。现金计入总资产和仓位，但浮动盈亏、当日盈亏仍只来自持仓；
 * 无汇率时只汇总单币种，混币仅返回条目计数。
 */
export function summarizePortfolio(
  holdings: readonly Holding[],
  cash: CashBalance | undefined,
  quoteOf: (holding: Holding) => Quote | undefined,
  now: Date = new Date(),
  hkdRate: number | null = null,
): PortfolioSummary {
  const rate = isValidHkdRate(hkdRate) ? hkdRate : null;
  const normalizedCash = cash ? { ...cash } : { ...EMPTY_CASH_BALANCE };
  const cashAmount = normalizedCash.amount > 0 ? normalizedCash.amount : 0;
  const currencies = new Set<HoldingCurrency>();
  for (const holding of holdings) {
    currencies.add(holdingCurrency(holding));
  }
  if (cashAmount > 0) {
    currencies.add(normalizedCash.currency);
  }
  const currency: HoldingCurrency | null = rate !== null
    ? 'CNY'
    : currencies.size === 0
      ? 'CNY'
      : currencies.size === 1
        ? [...currencies][0]
        : null;
  let pricedItemCount = 0;
  let dayItemCount = 0;
  let staleItemCount = 0;
  let costValue = 0;
  let marketValue = 0;
  let profit = 0;
  let dayProfit: number | null = null;
  let dayProfitBase = 0;
  for (const holding of holdings) {
    const quote = quoteOf(holding);
    const metrics = calculateHoldingMetrics(holding, quote, now);
    if (!metrics) {
      continue;
    }
    pricedItemCount += 1;
    if (quote?.state === 'stale') {
      staleItemCount += 1;
    }
    if (metrics.dayProfit !== null && metrics.previousValue !== null) {
      dayItemCount += 1;
    }
    if (currency === null) {
      continue;
    }
    const convert = (value: number): number =>
      toDisplayAmount(value, metrics.currency, rate);
    costValue += convert(metrics.costValue);
    marketValue += convert(metrics.marketValue);
    profit += convert(metrics.profit);
    // 当日盈亏的百分比只对“有当日行情”的条目求和，分子分母口径保持一致。
    if (metrics.dayProfit !== null && metrics.previousValue !== null) {
      dayProfit = (dayProfit ?? 0) + convert(metrics.dayProfit);
      dayProfitBase += convert(metrics.previousValue);
    }
  }
  const cashValue = currency === null
    ? null
    : toDisplayAmount(cashAmount, normalizedCash.currency, rate);
  const totalAssets = currency === null || cashValue === null
    ? null
    : marketValue + cashValue;
  const investedPercent = totalAssets !== null && totalAssets > 0
    ? (marketValue / totalAssets) * 100
    : null;
  const cashPercent = totalAssets !== null && totalAssets > 0 && cashValue !== null
    ? (cashValue / totalAssets) * 100
    : null;
  const hasHkd = holdings.some((holding) => holdingCurrency(holding) === 'HKD')
    || (cashAmount > 0 && normalizedCash.currency === 'HKD');
  return {
    currency,
    hkdRate: hasHkd ? rate : null,
    itemCount: holdings.length,
    pricedItemCount,
    dayItemCount,
    staleItemCount,
    costValue: currency === null ? null : costValue,
    marketValue: currency === null ? null : marketValue,
    profit: currency === null ? null : profit,
    returnPercent: currency !== null && costValue > 0
      ? (profit / costValue) * 100
      : null,
    dayProfit: currency === null ? null : dayProfit,
    dayProfitPercent:
      currency !== null && dayProfit !== null && dayProfitBase > 0
        ? (dayProfit / dayProfitBase) * 100
        : null,
    cash: normalizedCash,
    cashValue,
    totalAssets,
    investedPercent,
    cashPercent,
  };
}

/**
 * 有汇率时折算为 CNY；无汇率时只汇总单币种，混币仅返回条目计数。
 * 币种按全部持仓判断，避免缺价时误把混币列表当作单币种总计。
 */
export function summarizeHoldings(
  holdings: readonly Holding[],
  quoteOf: (holding: Holding) => Quote | undefined,
  now: Date = new Date(),
  hkdRate: number | null = null,
): HoldingSummary {
  const summary = summarizePortfolio(
    holdings,
    EMPTY_CASH_BALANCE,
    quoteOf,
    now,
    hkdRate,
  );
  return {
    currency: summary.currency,
    hkdRate: summary.hkdRate,
    itemCount: summary.itemCount,
    pricedItemCount: summary.pricedItemCount,
    costValue: summary.costValue,
    marketValue: summary.marketValue,
    profit: summary.profit,
    returnPercent: summary.returnPercent,
    dayProfit: summary.dayProfit,
    dayProfitPercent: summary.dayProfitPercent,
  };
}

export function portfolioCoverage(summary: PortfolioSummary): string {
  const { pricedItemCount, dayItemCount, itemCount, staleItemCount } = summary;
  return `市值 ${pricedItemCount}/${itemCount} · 今日盈亏 ${dayItemCount}/${itemCount}`
    + (staleItemCount ? ` · 含过期行情 ${staleItemCount} 只` : '');
}

export function holdingWeightPercent(
  holding: Holding,
  quote: Quote | undefined,
  summary: Pick<PortfolioSummary, 'currency' | 'totalAssets'>,
  hkdRate: number | null = null,
  now: Date = new Date(),
): number | null {
  if (summary.currency === null || summary.totalAssets === null || summary.totalAssets <= 0) {
    return null;
  }
  const metrics = calculateHoldingMetrics(holding, quote, now);
  if (!metrics) {
    return null;
  }
  const marketValue = toDisplayAmount(metrics.marketValue, metrics.currency, hkdRate);
  return Number.isFinite(marketValue)
    ? (marketValue / summary.totalAssets) * 100
    : null;
}

/**
 * Holdings Tree View 描述行的字段开关。详情始终在悬浮面板与编辑器管理器里，
 * Tree View 只挑用户关心的几项——避免一行塞五个数据点。
 */
export interface HoldingDescriptionFields {
  quantity: boolean;
  marketValue: boolean;
  /** 单只持仓市值占总资产的比例（含现金）。 */
  weight: boolean;
  /** 浮动盈亏金额（百分比合并在括号里，不需要单独勾选收益率）。 */
  profit: boolean;
  /** 当日盈亏金额（百分比合并在括号里）。 */
  dayProfit: boolean;
}

export const DEFAULT_HOLDING_DESCRIPTION_FIELDS: HoldingDescriptionFields = {
  quantity: true,
  marketValue: true,
  weight: true,
  profit: true,
  dayProfit: true,
};

export type HoldingDescriptionField = keyof HoldingDescriptionFields;

export const HOLDING_DESCRIPTION_FIELD_KEYS: readonly HoldingDescriptionField[] = [
  'quantity',
  'marketValue',
  'weight',
  'profit',
  'dayProfit',
];

export const DEFAULT_HOLDING_DESCRIPTION_FIELD_ORDER:
  readonly HoldingDescriptionField[] = HOLDING_DESCRIPTION_FIELD_KEYS;

const HOLDING_DESCRIPTION_FIELD_KEY_SET: ReadonlySet<string> =
  new Set(HOLDING_DESCRIPTION_FIELD_KEYS);

function isHoldingDescriptionField(value: unknown): value is HoldingDescriptionField {
  return typeof value === 'string' && HOLDING_DESCRIPTION_FIELD_KEY_SET.has(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Settings JSON 可以绕过编辑器类型约束。缺失或非 boolean 的字段回退默认值，
 * 而不是用真值转换把字符串 "false" 误当成开启。
 */
export function normalizeHoldingDescriptionFields(
  value: unknown,
): HoldingDescriptionFields {
  const source = isRecord(value) ? value : {};
  const field = (key: keyof HoldingDescriptionFields): boolean => {
    const candidate = source[key];
    return typeof candidate === 'boolean'
      ? candidate
      : DEFAULT_HOLDING_DESCRIPTION_FIELDS[key];
  };
  return ensureAtLeastOneField({
    quantity: field('quantity'),
    marketValue: field('marketValue'),
    weight: field('weight'),
    profit: field('profit'),
    dayProfit: field('dayProfit'),
  });
}

/**
 * Settings JSON 可以替换数组、重复字段或写入未知字段。读取时去重、过滤未知项，
 * 再把缺失字段按默认顺序补齐，保证展示逻辑始终拿到完整且确定的五项顺序。
 */
export function normalizeHoldingDescriptionFieldOrder(
  value: unknown,
): HoldingDescriptionField[] {
  const seen = new Set<HoldingDescriptionField>();
  const order: HoldingDescriptionField[] = [];
  const add = (field: HoldingDescriptionField): void => {
    if (!seen.has(field)) {
      seen.add(field);
      order.push(field);
    }
  };
  if (Array.isArray(value)) {
    for (const field of value) {
      if (isHoldingDescriptionField(field)) {
        add(field);
      }
    }
  }
  for (const field of DEFAULT_HOLDING_DESCRIPTION_FIELD_ORDER) {
    add(field);
  }
  return order;
}

/**
 * 至少保留一个字段——否则 Tree View 的描述会是空的，不如强制保留市值作为兜底。
 * （调用方需要在写入配置前用此函数校验。）
 */
export function ensureAtLeastOneField(
  fields: HoldingDescriptionFields,
): HoldingDescriptionFields {
  if (
    fields.marketValue
    || fields.weight
    || fields.profit
    || fields.dayProfit
    || fields.quantity
  ) {
    return fields;
  }
  return { ...fields, marketValue: true };
}

/**
 * Tree View 的展示规则放在领域层，UI 层只负责读配置和触发刷新——
 * 字段选择、字段顺序、缺值 fallback 都是展示的契约，独立于 VS Code Tree API，
 * 也能在单元测试里完整覆盖。
 *
 * 函数式拆分而不是拼成大字符串：每一段都是独立可测、可独立呈现的语义单元，
 * UI 层拿到数组后 `join(' · ')` 即可。
 */
/**
 * 港币折算人民币**只用于展示**：领域数据始终按标的原币种存储，汇率变动不会污染
 * 持久化数据，也不会让历史快照对不上。
 *
 * 百分比一律不折算——它是相对值（盈亏 / 成本、当日 / 昨收），汇率在分子分母里
 * 约掉了，折算只是白白引入误差。
 */
export function toDisplayAmount(
  value: number,
  currency: HoldingCurrency,
  rate: number | null,
): number {
  return currency === 'HKD' && isValidHkdRate(rate) ? value * rate : value;
}

export interface HoldingDescriptionOptions {
  fields: HoldingDescriptionFields;
  /** 描述行的字段顺序；省略时使用默认顺序。 */
  fieldOrder?: readonly HoldingDescriptionField[];
  /** 港币折算人民币的汇率；null 或省略表示不折算。 */
  hkdRate?: number | null;
  /** 单只持仓占总资产的比例；省略表示当前上下文不展示。 */
  weightPercent?: number | null;
  /** 停牌：当日无成交，用「停牌」替代「今日—」。 */
  suspended?: boolean;
}

export function buildHoldingDescriptionSegments(
  holding: Holding,
  metrics: HoldingMetrics,
  options: HoldingDescriptionOptions,
): string[] {
  const { fields, hkdRate = null, suspended = false } = options;
  const display = (value: number): number =>
    toDisplayAmount(value, metrics.currency, hkdRate);
  const segments: string[] = [];
  const segmentOf = (field: HoldingDescriptionField): string | null => {
    switch (field) {
      case 'quantity':
        return `${holding.quantity.toLocaleString('zh-CN')} ${
          holding.kind === 'fund' ? '份' : '股'
        }`;
      case 'marketValue':
        return formatCompactMarketValue(display(metrics.marketValue));
      case 'weight':
        return options.weightPercent === undefined
          ? null
          : `占比 ${formatWeightPercent(options.weightPercent)}`;
      case 'profit':
        return formatProfitCell(display(metrics.profit), metrics.returnPercent);
      case 'dayProfit':
        return suspended
          ? '停牌'
          : formatDayCell(
            metrics.dayProfit === null ? null : display(metrics.dayProfit),
            metrics.dayProfitPercent,
          );
    }
  };
  for (const field of options.fieldOrder ?? DEFAULT_HOLDING_DESCRIPTION_FIELD_ORDER) {
    if (!fields[field]) {
      continue;
    }
    const segment = segmentOf(field);
    if (segment !== null) {
      segments.push(segment);
    }
  }
  return segments;
}

/**
 * 汇总行使用已确定币种的金额，不重复折算；混币未合并时始终显示原因。
 */
export function buildSummarySegments(
  summary: HoldingSummary,
  options: HoldingDescriptionOptions,
): string[] {
  if (summary.currency === null) {
    return ['未合并：未启用港币折算'];
  }
  const { fields, suspended = false } = options;
  const segments: string[] = [];
  if (fields.marketValue && summary.marketValue !== null) {
    segments.push(formatCompactMarketValue(summary.marketValue));
  }
  if (fields.profit && summary.profit !== null) {
    segments.push(formatProfitCell(summary.profit, summary.returnPercent));
  }
  if (fields.dayProfit) {
    segments.push(
      suspended
        ? '停牌'
        : formatDayCell(summary.dayProfit, summary.dayProfitPercent),
    );
  }
  return segments;
}

/** 总资产口径的汇总行：现金只影响资产与仓位，不影响盈亏。 */
export function buildPortfolioSummarySegments(
  summary: PortfolioSummary,
  options: HoldingDescriptionOptions,
): string[] {
  if (summary.currency === null) {
    return ['未合并：未启用港币折算'];
  }
  const { fields, suspended = false } = options;
  const segments: string[] = [];
  if (fields.marketValue && summary.totalAssets !== null) {
    segments.push(formatCompactMarketValue(summary.totalAssets));
  }
  if (fields.weight && summary.investedPercent !== null) {
    segments.push(`仓位 ${formatWeightPercent(summary.investedPercent)}`);
  }
  if (fields.profit && summary.profit !== null) {
    segments.push(formatProfitCell(summary.profit, summary.returnPercent));
  }
  if (fields.dayProfit) {
    segments.push(
      suspended
        ? '停牌'
        : formatDayCell(summary.dayProfit, summary.dayProfitPercent)
          + (summary.dayItemCount > 0 && summary.dayItemCount < summary.itemCount
            ? ` [${summary.dayItemCount}/${summary.itemCount}]` : ''),
    );
  }
  return segments;
}

export function formatWeightPercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return '—';
  }
  return `${value.toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}%`;
}

export function formatCashAmount(cash: CashBalance): string {
  return `${cash.amount.toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${cash.currency}`;
}

/** 市值用万 / 亿压缩，避免 Tree View 一行里出现一长串数字。 */
export function formatCompactMarketValue(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 100_000_000) {
    return `${(value / 100_000_000).toLocaleString('zh-CN', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}亿`;
  }
  if (abs >= 10_000) {
    return `${(value / 10_000).toLocaleString('zh-CN', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}万`;
  }
  return value.toLocaleString('zh-CN', { maximumFractionDigits: 0 });
}

/** 盈亏是要核对的金额，保持完整数字带千分位，压缩成“5万”会丢精度。 */
export function formatSignedAmount(value: number): string {
  return `${value >= 0 ? '+' : '-'}${Math.abs(value).toLocaleString('zh-CN', {
    maximumFractionDigits: 0,
  })}`;
}

/**
 * 百分比**必须带正负号**。收益率本身有方向（赚 / 亏），抹掉符号后排序出来的
 * 顺序虽然正确，读者却看不出谁赚谁亏，只能回头去数金额的正负——等于把排序
 * 的意义又赔回去了。
 */
export function formatSignedPercent(value: number): string {
  return `${value >= 0 ? '+' : '-'}${Math.abs(value).toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}%`;
}

export function formatProfitCell(value: number, percent: number | null): string {
  return percent === null
    ? formatSignedAmount(value)
    : `${formatSignedAmount(value)}(${formatSignedPercent(percent)})`;
}

export function formatDayCell(value: number | null, percent: number | null): string {
  return value === null ? '今日—' : `今日${formatProfitCell(value, percent)}`;
}

export type HoldingIconKind =
  /** 无行情或行情错误。 */
  | 'warning'
  /** 停牌：无成交，价格沿用停牌前值。 */
  | 'suspended'
  /** 刷新超时，行情可能已过期。 */
  | 'stale'
  /** 行情有效但不属于当日，无从判断当日方向。 */
  | 'unavailable'
  /** 当日持平。 */
  | 'flat'
  | 'up'
  | 'down';

/**
 * 箭头方向跟随**当日盈亏**而不是浮动盈亏：Tree View 的图标回答的是"今天怎么样"，
 * 而"总共赚了多少"已经由描述行里的浮动盈亏表达了。
 *
 * 数据不可靠时不给方向——`stale` 与 `error` 状态下当日盈亏可能来自过期行情，
 * 画一个向上箭头会误导读数。注意休市（`closed`）不受此限：收盘价是确定事实，
 * 收盘后的当日盈亏仍然可信，此时照常显示方向。
 */
export function holdingIconKindOf(
  dayProfit: number | null | undefined,
  quote: Quote | undefined,
): HoldingIconKind {
  if (!quote || quote.state === 'error') {
    return 'warning';
  }
  // 停牌优先于 stale：停牌是确定的事实，比"数据可能过期"更值得说出来。
  if (quote.suspended === true) {
    return 'suspended';
  }
  if (quote.state === 'stale') {
    return 'stale';
  }
  if (dayProfit === null || dayProfit === undefined) {
    return 'unavailable';
  }
  if (dayProfit === 0) {
    return 'flat';
  }
  return dayProfit > 0 ? 'up' : 'down';
}

export type HoldingSortKey =
  /** 用户在 Tree View 里手动排的顺序；从未调整过即等于添加顺序。 */
  | 'manual'
  /** 单只持仓市值占总资产（含现金）的比例。 */
  | 'weight'
  /** 浮动盈亏收益率（相对成本）。 */
  | 'profitPercent'
  /** 浮动盈亏金额。 */
  | 'profitAmount'
  /** 当日盈亏百分比（相对昨收）。 */
  | 'dayPercent'
  /** 当日盈亏金额。 */
  | 'dayAmount';

export interface HoldingSortState {
  key: HoldingSortKey;
  desc: boolean;
}

export const DEFAULT_HOLDING_SORT: HoldingSortState = { key: 'manual', desc: true };

/** 非默认排序只隐藏上移 / 下移；编辑和删除仍使用匹配两种值的菜单条件。 */
export function holdingTreeContextValue(sort: HoldingSortState): string {
  return sort.key === 'manual' ? 'fishStock.holding' : 'fishStock.holdingSorted';
}

/** 排序维度的中文名，命令面板与诊断报告共用，避免两处各写一份。 */
export const HOLDING_SORT_LABELS: Readonly<Record<HoldingSortKey, string>> = {
  manual: '默认顺序',
  weight: '仓位',
  profitPercent: '浮动盈亏收益率',
  profitAmount: '浮动盈亏金额',
  dayPercent: '今日盈亏收益率',
  dayAmount: '今日盈亏金额',
};

export function holdingSortLabel(sort: HoldingSortState): string {
  return sort.key === 'manual'
    ? HOLDING_SORT_LABELS.manual
    : `${HOLDING_SORT_LABELS[sort.key]}${sort.desc ? '（从高到低）' : '（从低到高）'}`;
}

/** 混币金额排序需先折算；暂停期间保留用户选择，只临时使用默认顺序。 */
export function holdingAmountSortPaused(
  holdings: readonly Holding[],
  sort: HoldingSortState,
  hkdRate: number | null,
): boolean {
  return (sort.key === 'profitAmount' || sort.key === 'dayAmount')
    && !isValidHkdRate(hkdRate)
    && hasMixedHoldingCurrencies(holdings);
}

/**
 * 金额排序依赖港币折算，仓位排序依赖包含现金的总资产。
 * 前置条件不成立时保留用户选择，但临时按手动顺序展示。
 */
export function holdingSortPaused(
  holdings: readonly Holding[],
  sort: HoldingSortState,
  hkdRate: number | null,
  totalAssets: number | null = null,
): boolean {
  return holdingAmountSortPaused(holdings, sort, hkdRate)
    || (sort.key === 'weight' && totalAssets === null);
}

function sortValueOf(
  metrics: HoldingMetrics,
  key: Exclude<HoldingSortKey, 'manual' | 'weight'>,
): number | null {
  switch (key) {
    case 'profitPercent':
      return metrics.returnPercent;
    case 'profitAmount':
      return metrics.profit;
    case 'dayPercent':
      return metrics.dayProfitPercent;
    case 'dayAmount':
      return metrics.dayProfit;
  }
}

/**
 * 无有效数值的条目一律排末尾，与升降序无关——把"算不出来"混进"亏得最多"里会
 * 误导排序结果。
 *
 * `Array.prototype.sort` 自 ES2019 起保证稳定，因此同值的条目保持手动顺序：
 * 手动排序在排序模式下依然生效，作为同值时的 tie-break。
 */
export function sortHoldings(
  holdings: readonly Holding[],
  sort: HoldingSortState,
  quoteOf: (holding: Holding) => Quote | undefined,
  now: Date = new Date(),
  hkdRate: number | null = null,
  totalAssets: number | null = null,
): Holding[] {
  if (sort.key === 'manual' || holdingSortPaused(holdings, sort, hkdRate, totalAssets)) {
    return [...holdings];
  }
  const key = sort.key;
  // 金额维度必须先折算，否则港币条目的金额会和人民币条目按同一尺度比较；
  // 百分比是相对值（盈亏 / 成本、当日 / 昨收），折算没有意义。
  const isAmount = key === 'profitAmount' || key === 'dayAmount';
  const withValue = holdings.map((holding) => {
    const metrics = calculateHoldingMetrics(holding, quoteOf(holding), now);
    if (!metrics) {
      return { holding, value: null };
    }
    if (key === 'weight') {
      return {
        holding,
        value: totalAssets !== null && totalAssets > 0
          ? (toDisplayAmount(metrics.marketValue, metrics.currency, hkdRate)
            / totalAssets) * 100
          : null,
      };
    }
    const raw = sortValueOf(metrics, key);
    return {
      holding,
      value: raw !== null && isAmount
        ? toDisplayAmount(raw, metrics.currency, hkdRate)
        : raw,
    };
  });
  const direction = sort.desc ? -1 : 1;
  return withValue
    .sort((left, right) => {
      if (left.value === null && right.value === null) {
        return 0;
      }
      if (left.value === null) {
        return 1;
      }
      if (right.value === null) {
        return -1;
      }
      return direction * (left.value - right.value);
    })
    .map((item) => item.holding);
}

/**
 * 在列表内上移 / 下移一条持仓。
 *
 * 合并展示后不再有币种分组，移动就是相邻交换。此前那个"只在同币种内交换"的
 * 限制是分组时代的产物——跨币种移动会打乱分组，所以当时必须挡掉；分组没了，
 * 限制也随之移除。
 */
export function moveHolding(
  holdings: readonly Holding[],
  holdingId: string,
  delta: -1 | 1,
): Holding[] {
  const index = holdings.findIndex((item) => item.id === holdingId);
  const next = index + delta;
  if (index < 0 || next < 0 || next >= holdings.length) {
    return [...holdings];
  }
  const result = [...holdings];
  const moved = result[index];
  result[index] = result[next];
  result[next] = moved;
  return result;
}
