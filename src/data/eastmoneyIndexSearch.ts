import type { StockSearchResult } from '../domain/models';
import { normalizeSymbol } from '../domain/symbol';

const EASTMONEY_INDEX_SEARCH_URL = 'https://searchapi.eastmoney.com/api/suggest/get';
const EASTMONEY_INDEX_SEARCH_TOKEN = 'D43BF722C8E33BDC906FB84D85E326E8';
const REQUEST_TIMEOUT_MS = 4_000;

export interface SupplementalIndexSearch {
  search(query: string, signal?: AbortSignal): Promise<StockSearchResult[]>;
}

export interface EastmoneyIndexSearchOptions {
  fetcher?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function indexSuffixFor(item: Record<string, unknown>): 'CSI' | 'BJI' | undefined {
  if (item.SecurityTypeName !== '指数') {
    return undefined;
  }
  if (item.MktNum === '2' && item.JYS === '24') {
    return 'CSI';
  }
  if (item.MktNum === '0' && item.JYS === '34') {
    return 'BJI';
  }
  return undefined;
}

export function parseEastmoneyIndexSearchPayload(payload: unknown): StockSearchResult[] {
  if (!isRecord(payload)) {
    return [];
  }
  const table = payload.QuotationCodeTable;
  if (!isRecord(table) || !Array.isArray(table.Data)) {
    return [];
  }

  const results: StockSearchResult[] = [];
  const seen = new Set<string>();
  for (const entry of table.Data) {
    if (!isRecord(entry)) {
      continue;
    }
    const suffix = indexSuffixFor(entry);
    if (!suffix) {
      continue;
    }
    if (typeof entry.Code !== 'string' || typeof entry.Name !== 'string') {
      continue;
    }
    const code = entry.Code.trim();
    const cleanName = entry.Name.trim();
    if (!code || !cleanName) {
      continue;
    }

    let normalized;
    try {
      normalized = normalizeSymbol(`${code}.${suffix}`);
    } catch {
      continue;
    }
    if (seen.has(normalized.symbol)) {
      continue;
    }
    seen.add(normalized.symbol);
    const pinYin = typeof entry.PinYin === 'string' ? entry.PinYin.trim() : '';
    results.push({
      ...normalized,
      kind: 'index',
      name: cleanName,
      ...(pinYin ? { abbreviation: pinYin } : {}),
    });
  }
  return results;
}

export class EastmoneyIndexSearch implements SupplementalIndexSearch {
  private readonly fetcher: typeof fetch;

  public constructor(options: EastmoneyIndexSearchOptions = {}) {
    this.fetcher = options.fetcher ?? fetch;
  }

  public async search(query: string, signal?: AbortSignal): Promise<StockSearchResult[]> {
    const keyword = query.trim();
    if (!keyword) {
      return [];
    }

    const controller = new AbortController();
    const abort = (): void => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(abort, REQUEST_TIMEOUT_MS);
    try {
      const url =
        `${EASTMONEY_INDEX_SEARCH_URL}?input=${encodeURIComponent(keyword)}`
        + `&type=14&token=${EASTMONEY_INDEX_SEARCH_TOKEN}&count=10`;
      const response = await this.fetcher(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) FishStock',
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`东方财富指数搜索失败：HTTP ${response.status}`);
      }
      const payload: unknown = JSON.parse(await response.text());
      return parseEastmoneyIndexSearchPayload(payload);
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
    }
  }
}
