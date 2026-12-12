import type { Quote, Stock } from './models';

export type QuoteDisplayKind =
  | 'unavailable'
  | 'suspended'
  | 'stale'
  | 'closed'
  | 'live';

/**
 * 停牌时行情源仍可能返回有效价格和 live 状态，因此展示状态不能直接取 state。
 * 停牌是比实时、休市、过期更具体的事实，所有界面共用这一优先级。
 */
export function quoteDisplayKind(quote: Quote | undefined): QuoteDisplayKind {
  if (!quote || quote.state === 'error') {
    return 'unavailable';
  }
  if (quote.suspended === true) {
    return 'suspended';
  }
  return quote.state;
}

export function quoteOverview(entries: readonly { stock: Stock; quote?: Quote }[]): {
  text: string;
  detail: string;
} {
  let up = 0;
  let down = 0;
  let flat = 0;
  let suspended = 0;
  let stale = 0;
  let closed = 0;
  let best: { name: string; change: number } | undefined;
  let worst: typeof best;
  for (const { stock, quote } of entries) {
    const kind = quoteDisplayKind(quote);
    if (kind === 'suspended') {
      suspended++;
    } else if (kind === 'stale') {
      stale++;
    } else if (quote && kind !== 'unavailable' && quote.price !== null
      && quote.changePercent !== null && Number.isFinite(quote.changePercent)) {
      const change = quote.changePercent;
      const name = stock.name ?? quote.name ?? stock.symbol;
      if (kind === 'closed') {
        closed++;
      }
      if (change > 0) {
        up++;
        if (!best || change > best.change) {
          best = { name, change };
        }
      } else if (change < 0) {
        down++;
        if (!worst || change < worst.change) {
          worst = { name, change };
        }
      } else {
        flat++;
      }
    }
  }
  const missing = entries.length - up - down - flat - suspended - stale;
  const text = [`↑${up} ↓${down} 平${flat}`, suspended && `停${suspended}`,
    stale && `过期${stale}`, missing && `缺${missing}`, closed && `休${closed}`]
    .filter(Boolean).join(' ');
  const detail = [
    `共 ${entries.length} 只 · 上涨 ${up} · 下跌 ${down} · 平盘 ${flat}`,
    `含休市行情 ${closed} 只，按最近涨跌统计`,
    `未计入涨跌：停牌 ${suspended} · 过期 ${stale} · 暂不可用 ${missing}`,
    best && `领涨 ${best.name} +${best.change.toFixed(2)}%`,
    worst && `领跌 ${worst.name} ${worst.change.toFixed(2)}%`,
  ].filter(Boolean).join('\n');
  return { text, detail };
}
