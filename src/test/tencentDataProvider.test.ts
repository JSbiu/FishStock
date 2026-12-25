import assert from 'node:assert/strict';
import test from 'node:test';
import type { NormalizedSymbol } from '../domain/models';
import type { SupplementalIndexSearch } from '../data/eastmoneyIndexSearch';
import {
  parseTencentFundSearchPayload,
  parseTencentPayload,
  parseTencentSearchPayload,
  parseTencentTimestamp,
  TencentDataProvider,
  toTencentSymbol,
} from '../data/tencentDataProvider';

const A_SHARE: NormalizedSymbol = { symbol: '600519.SH', market: 'CN' };
const HK_SHARE: NormalizedSymbol = { symbol: '00700.HK', market: 'HK' };

function row(name: string, price: string, previousClose: string, asOf: string): string[] {
  const values = Array<string>(60).fill('');
  values[1] = name;
  values[3] = price;
  values[4] = previousClose;
  values[30] = asOf;
  return values;
}

function jsonQuoteResponse(payload: unknown): Response {
  const escaped = [...JSON.stringify(payload)]
    .map((character) =>
      character.charCodeAt(0) > 127
        ? `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`
        : character,
    )
    .join('');
  return new Response(escaped);
}

test('maps normalized A-share and Hong Kong symbols to Tencent codes', () => {
  assert.equal(toTencentSymbol(A_SHARE), 'sh600519');
  assert.equal(toTencentSymbol({ symbol: '000001.SZ', market: 'CN' }), 'sz000001');
  assert.equal(toTencentSymbol({ symbol: '430047.BJ', market: 'CN' }), 'bj430047');
  assert.equal(toTencentSymbol(HK_SHARE), 'r_hk00700');
  assert.equal(toTencentSymbol({ symbol: '000001.SHI', market: 'CN' }), 'sh000001');
  assert.equal(toTencentSymbol({ symbol: '399001.SZI', market: 'CN' }), 'sz399001');
  assert.equal(toTencentSymbol({ symbol: '930955.CSI', market: 'CN' }), 'cs930955');
  assert.equal(toTencentSymbol({ symbol: 'H30269.CSI', market: 'CN' }), 'csH30269');
  assert.equal(toTencentSymbol({ symbol: '899050.BJI', market: 'CN' }), 'bj899050');
  assert.equal(toTencentSymbol({ symbol: 'HSI.HKI', market: 'HK' }), 'r_hkHSI');
});

test('parses Tencent name and abbreviation search results for A-shares and Hong Kong stocks', () => {
  const payload = String.raw`v_hint="sz~000333~\u7f8e\u7684\u96c6\u56e2~mdjt~GP-A^sh~688981~\u4e2d\u82af\u56fd\u9645~zxgj~GP-A-KCB^hk~00300~\u7f8e\u7684\u96c6\u56e2~mdjt~GP^jj~000333~\u957f\u57ce\u7a33\u56fa\u6536\u76ca\u503a\u5238A~ccwgsyzqa~KJ"`;
  assert.deepEqual(parseTencentSearchPayload(payload), [
    {
      symbol: '000333.SZ',
      market: 'CN',
      kind: 'stock',
      name: '美的集团',
      abbreviation: 'mdjt',
    },
    {
      symbol: '688981.SH',
      market: 'CN',
      kind: 'stock',
      name: '中芯国际',
      abbreviation: 'zxgj',
    },
    {
      symbol: '00300.HK',
      market: 'HK',
      kind: 'stock',
      name: '美的集团',
      abbreviation: 'mdjt',
    },
  ]);
});

test('parses mainland and Hong Kong index search results separately from stocks', () => {
  const payload = String.raw`v_hint="sh~000001~\u4e0a\u8bc1\u6307\u6570~szzs~ZS^sz~399001~\u6df1\u8bc1\u6210\u6307~szcz~ZS^hk~HSI~\u6052\u751f\u6307\u6570~hszs~ZS"`;
  assert.deepEqual(parseTencentSearchPayload(payload), [
    {
      symbol: '000001.SHI',
      market: 'CN',
      kind: 'index',
      name: '上证指数',
      abbreviation: 'szzs',
    },
    {
      symbol: '399001.SZI',
      market: 'CN',
      kind: 'index',
      name: '深证成指',
      abbreviation: 'szcz',
    },
    {
      symbol: 'HSI.HKI',
      market: 'HK',
      kind: 'index',
      name: '恒生指数',
      abbreviation: 'hszs',
    },
  ]);
});

test('keeps an index and stock with the same numeric code as separate search results', () => {
  const payload = String.raw`v_hint="sh~000001~\u4e0a\u8bc1\u6307\u6570~szzs~ZS^sz~000001~\u5e73\u5b89\u94f6\u884c~payh~GP-A"`;
  assert.deepEqual(
    parseTencentSearchPayload(payload).map((result) => [result.symbol, result.kind]),
    [
      ['000001.SHI', 'index'],
      ['000001.SZ', 'stock'],
    ],
  );
});

test('deduplicates equivalent index aliases returned with the same name', () => {
  const payload = String.raw`v_hint="sh~000300~\u6caa\u6df1300~hs300~ZS^sz~399300~\u6caa\u6df1300~hs300~ZS"`;
  assert.deepEqual(parseTencentSearchPayload(payload), [
    {
      symbol: '000300.SHI',
      market: 'CN',
      kind: 'index',
      name: '沪深300',
      abbreviation: 'hs300',
    },
  ]);
});

test('returns no stock matches for an empty Tencent search response', () => {
  assert.deepEqual(parseTencentSearchPayload('v_hint=""'), []);
});

test('parses exchange-traded ETFs separately from stocks and off-exchange funds', () => {
  const payload = String.raw`v_hint="sz~159326~\u7535\u7f51\u8bbe\u5907ETF\u534e\u590f~dwsbetfhx~ETF^sh~561380~\u7535\u7f51\u8bbe\u5907ETF\u56fd\u6cf0~dwsbetfgt~ETF^jj~023639~\u56fd\u6cf0A\u80a1\u7535\u7f51\u8bbe\u5907ETF\u8054\u63a5C~gtagdwsbetfljc~KJ"`;
  assert.deepEqual(parseTencentFundSearchPayload(payload), [
    {
      symbol: '159326.SZ',
      market: 'CN',
      kind: 'fund',
      name: '电网设备ETF华夏',
      abbreviation: 'dwsbetfhx',
    },
    {
      symbol: '561380.SH',
      market: 'CN',
      kind: 'fund',
      name: '电网设备ETF国泰',
      abbreviation: 'dwsbetfgt',
    },
  ]);
  assert.deepEqual(parseTencentSearchPayload(payload), []);
});

test('searches domestic ETFs by name through the fund entry point', async () => {
  const provider = new TencentDataProvider({
    fetcher: async () => new Response(
      String.raw`v_hint="sz~159326~\u7535\u7f51\u8bbe\u5907ETF\u534e\u590f~dwsbetfhx~ETF"`,
    ),
  });
  const results = await provider.searchFunds('电网设备ETF');
  assert.equal(results[0]?.symbol, '159326.SZ');
  assert.equal(results[0]?.kind, 'fund');
});

test('parses domestic ETF quotes through the common Tencent quote fields', () => {
  const etfRow = row('电网设备ETF华夏', '1.643', '1.614', '20260804142415');
  etfRow[5] = '1.626';
  etfRow[33] = '1.651';
  etfRow[34] = '1.610';
  etfRow[36] = '5617807';
  etfRow[37] = '91819';
  etfRow[38] = '4.61';
  const quotes = parseTencentPayload(
    { sz159326: etfRow },
    [{ symbol: '159326.SZ', market: 'CN' }],
  );

  assert.deepEqual(
    quotes.map((quote) => [
      quote.symbol,
      quote.name,
      quote.price,
      quote.previousClose,
    ]),
    [['159326.SZ', '电网设备ETF华夏', 1.643, 1.614]],
  );
});

test('falls back to a direct quote lookup for a BSE code missing from Tencent search', async () => {
  const quoteRow = row('康美特', '21.24', '20.85', '20260731153759');
  const payload = [...JSON.stringify({ bj920189: quoteRow })]
    .map((character) =>
      character.charCodeAt(0) > 127
        ? `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`
        : character,
    )
    .join('');
  const requested: string[] = [];
  const provider = new TencentDataProvider({
    fetcher: async (input) => {
      const url = String(input);
      requested.push(url);
      return url.includes('smartbox.gtimg.cn')
        ? new Response('v_hint="N";')
        : new Response(payload);
    },
  });

  assert.deepEqual(await provider.searchStocks('920189'), [
    { symbol: '920189.BJ', market: 'CN', kind: 'stock', name: '康美特' },
  ]);
  assert.equal(requested.some((url) => url.includes('q=bj920189')), true);
});

test('backs off quote refreshes after HTTP 403 and recovers on success', async () => {
  let now = new Date('2026-08-03T07:00:00.000Z');
  let responseStatus = 403;
  const quoteRow = row('贵州茅台', '1350.60', '1361.76', '20260803150000');
  const provider = new TencentDataProvider({
    fetcher: async () => responseStatus === 200
      ? new Response(JSON.stringify({ sh600519: quoteRow }))
      : new Response('', { status: responseStatus }),
    now: () => now,
  });

  await assert.rejects(
    provider.fetchQuotes([A_SHARE]),
    /自动刷新将在 2026-08-03T07:15:00\.000Z 后重试/,
  );
  assert.equal(provider.canAutomaticallyRefresh(), false);
  assert.equal(
    provider.getNextAutomaticRetryAt()?.toISOString(),
    '2026-08-03T07:15:00.000Z',
  );

  now = new Date('2026-08-03T07:15:00.000Z');
  await assert.rejects(
    provider.fetchQuotes([A_SHARE]),
    /自动刷新将在 2026-08-03T07:45:00\.000Z 后重试/,
  );

  responseStatus = 200;
  assert.equal((await provider.fetchQuotes([A_SHARE])).length, 1);
  assert.equal(provider.canAutomaticallyRefresh(), true);
  assert.equal(provider.getNextAutomaticRetryAt(), undefined);
});

test('parses Tencent A-share and Hong Kong timestamps as China Standard Time', () => {
  assert.equal(
    parseTencentTimestamp('20260731100530'),
    Date.parse('2026-07-31T10:05:30+08:00'),
  );
  assert.equal(
    parseTencentTimestamp('2026/07/31 10:05:30'),
    Date.parse('2026-07-31T10:05:30+08:00'),
  );
});

test('rejects Tencent timestamps with impossible calendar dates instead of rolling over', () => {
  assert.throws(() => parseTencentTimestamp('20260230093000'), /腾讯行情时间无效/);
  assert.throws(() => parseTencentTimestamp('20260229103000'), /腾讯行情时间无效/);
  assert.throws(() => parseTencentTimestamp('20260431093000'), /腾讯行情时间无效/);
  assert.equal(
    parseTencentTimestamp('20240229103000'),
    Date.parse('2024-02-29T10:30:00+08:00'),
  );
});

test('parses batch quotes without assigning a final market state', () => {
  const payload = {
    sh600519: row('贵州茅台', '1350.60', '1361.76', '20260731100530'),
    r_hk00700: row('腾讯控股', '475.200', '471.800', '2026/07/31 10:05:31'),
  };
  const quotes = parseTencentPayload(
    payload,
    [A_SHARE, HK_SHARE],
  );
  assert.deepEqual(
    quotes.map((quote) => [quote.symbol, quote.name, quote.price, quote.previousClose]),
    [
      ['600519.SH', '贵州茅台', 1350.6, 1361.76],
      ['00700.HK', '腾讯控股', 475.2, 471.8],
    ],
  );
});

test('parses mainland and Hong Kong index quotes with canonical index symbols', () => {
  const mainlandRow = row('上证指数', '3832.26', '3804.69', '20260731140000');
  const hongKongRow = row('恒生指数', '25884.430', '25858.880', '2026/07/31 15:30:00');
  const quotes = parseTencentPayload(
    { sh000001: mainlandRow, r_hkHSI: hongKongRow },
    [
      { symbol: '000001.SHI', market: 'CN' },
      { symbol: 'HSI.HKI', market: 'HK' },
    ],
  );
  assert.deepEqual(
    quotes.map((quote) => [quote.symbol, quote.name, quote.price]),
    [
      ['000001.SHI', '上证指数', 3832.26],
      ['HSI.HKI', '恒生指数', 25884.43],
    ],
  );
});

test('normalizes A-share and Hong Kong trading metrics into common units', () => {
  const aShareRow = row('贵州茅台', '1350.60', '1361.76', '20260731100530');
  aShareRow[5] = '1355.00';
  aShareRow[33] = '1370.00';
  aShareRow[34] = '1340.00';
  aShareRow[36] = '123456';
  aShareRow[37] = '789012.34';
  aShareRow[38] = '1.23';
  aShareRow[39] = '18.50';
  aShareRow[45] = '2000.50';

  const hkShareRow = row('腾讯控股', '475.200', '471.800', '2026/07/31 10:05:31');
  hkShareRow[5] = '472.000';
  hkShareRow[33] = '480.000';
  hkShareRow[34] = '470.000';
  hkShareRow[36] = '31000000';
  hkShareRow[37] = '14690000000';
  hkShareRow[39] = '17.36';
  hkShareRow[45] = '43207.6374';
  hkShareRow[59] = '0.34';

  const quotes = parseTencentPayload(
    { sh600519: aShareRow, r_hk00700: hkShareRow },
    [A_SHARE, HK_SHARE],
  );

  assert.deepEqual(
    quotes.map((quote) => [
      quote.open,
      quote.high,
      quote.low,
      quote.volume,
      quote.volumeUnit,
      quote.turnoverAmount,
      quote.turnoverRate,
      quote.peTtm,
      quote.totalMarketCap,
    ]),
    [
      [
        '1355.00',
        '1370.00',
        '1340.00',
        '123456',
        'lot',
        7890123400,
        '1.23',
        '18.50',
        200050000000,
      ],
      [
        '472.000',
        '480.000',
        '470.000',
        '31000000',
        'share',
        '14690000000',
        '0.34',
        '17.36',
        4320763740000,
      ],
    ],
  );
});

test('parses old source timestamps and skips unusable rows', () => {
  const payload = {
    sh600519: row('贵州茅台', '1350.60', '1361.76', '20260731150000'),
    r_hk00700: row('腾讯控股', '0', '471.800', '2026/07/31 16:00:00'),
  };
  const quotes = parseTencentPayload(
    payload,
    [A_SHARE, HK_SHARE],
  );
  assert.equal(quotes.length, 1);
  assert.equal(quotes[0].asOf, Date.parse('2026-07-31T15:00:00+08:00'));
});

test('maps Tencent index search entries with cs and bj exchanges', () => {
  const payload = String.raw`v_hint="cs~930955~\u7ea2\u5229\u4f4e\u6ce2~HLDB100~ZS^bj~899050~\u5317\u8bc150~BZ50~ZS"`;
  assert.deepEqual(parseTencentSearchPayload(payload), [
    {
      symbol: '930955.CSI',
      market: 'CN',
      kind: 'index',
      name: '红利低波',
      abbreviation: 'HLDB100',
    },
    {
      symbol: '899050.BJI',
      market: 'CN',
      kind: 'index',
      name: '北证50',
      abbreviation: 'BZ50',
    },
  ]);
});

test('parses CSI and Beijing index quotes and leaves blank valuation fields undefined', () => {
  const csiRow = row('红利低波100', '1234.56', '1220.00', '20261225150000');
  csiRow[37] = '';
  csiRow[38] = '';
  csiRow[39] = '';
  csiRow[45] = '';
  const bjiRow = row('北证50', '1500.20', '1490.10', '20261225150000');
  bjiRow[37] = '100000';
  bjiRow[45] = '';

  const quotes = parseTencentPayload(
    { cs930955: csiRow, bj899050: bjiRow },
    [
      { symbol: '930955.CSI', market: 'CN' },
      { symbol: '899050.BJI', market: 'CN' },
    ],
  );

  assert.deepEqual(
    quotes.map((quote) => [
      quote.symbol,
      quote.name,
      quote.price,
      quote.turnoverAmount,
      quote.totalMarketCap,
    ]),
    [
      ['930955.CSI', '红利低波100', 1234.56, undefined, undefined],
      ['899050.BJI', '北证50', 1500.2, 1000000000, undefined],
    ],
  );
});

test('merges supplemental Eastmoney index results verified against Tencent quotes', async () => {
  const requested: string[] = [];
  const indexSearch: SupplementalIndexSearch = {
    search: async () => [
      {
        symbol: '930955.CSI',
        market: 'CN',
        kind: 'index',
        name: '红利低波100',
        abbreviation: 'HLDB100',
      },
      {
        symbol: '930955.CSI',
        market: 'CN',
        kind: 'index',
        name: '重复红利低波100',
        abbreviation: 'CF',
      },
      {
        symbol: 'H30269.CSI',
        market: 'CN',
        kind: 'index',
        name: '红利低波100',
        abbreviation: 'HLDB',
      },
      {
        symbol: '899050.BJI',
        market: 'CN',
        kind: 'index',
        name: '东方财富北证50',
        abbreviation: 'BZ50',
      },
      {
        symbol: '932000.CSI',
        market: 'CN',
        kind: 'index',
        name: '中证2000',
        abbreviation: 'ZZ2000',
      },
    ],
  };
  const quotePayload = {
    cs930955: row('红利低波100', '1234.56', '1220.00', '20261225150000'),
    csH30269: row('红利低波100', '2345.67', '2320.00', '20261225150000'),
    bj899050: row('北证50', '1500.20', '1490.10', '20261225150000'),
  };
  const provider = new TencentDataProvider({
    fetcher: async (input) => {
      const url = String(input);
      requested.push(url);
      if (url.includes('smartbox.gtimg.cn')) {
        return new Response(
          String.raw`v_hint="sz~000333~\u7f8e\u7684\u96c6\u56e2~mdjt~GP-A"`,
        );
      }
      return jsonQuoteResponse(quotePayload);
    },
    indexSearch,
  });

  assert.deepEqual(await provider.searchStocks('红利低波'), [
    {
      symbol: '000333.SZ',
      market: 'CN',
      kind: 'stock',
      name: '美的集团',
      abbreviation: 'mdjt',
    },
    {
      symbol: '930955.CSI',
      market: 'CN',
      kind: 'index',
      name: '红利低波100',
      abbreviation: 'HLDB100',
    },
    {
      symbol: '899050.BJI',
      market: 'CN',
      kind: 'index',
      name: '北证50',
      abbreviation: 'BZ50',
    },
  ]);
  const quoteRequest = requested.find((url) => url.includes('qt.gtimg.cn'));
  assert.equal(quoteRequest?.includes('cs930955'), true);
  assert.equal(quoteRequest?.includes('csH30269'), true);
  assert.equal(quoteRequest?.includes('bj899050'), true);
  assert.equal(quoteRequest?.includes('cs932000'), true);
});

test('keeps Tencent results when supplemental index search throws', async () => {
  let quoteRequested = false;
  const provider = new TencentDataProvider({
    fetcher: async (input) => {
      const url = String(input);
      if (url.includes('smartbox.gtimg.cn')) {
        return new Response(
          String.raw`v_hint="sz~000333~\u7f8e\u7684\u96c6\u56e2~mdjt~GP-A"`,
        );
      }
      quoteRequested = true;
      return new Response('{}');
    },
    indexSearch: {
      search: async () => {
        throw new Error('东方财富搜索失败');
      },
    },
  });

  assert.deepEqual(await provider.searchStocks('美的'), [
    {
      symbol: '000333.SZ',
      market: 'CN',
      kind: 'stock',
      name: '美的集团',
      abbreviation: 'mdjt',
    },
  ]);
  assert.equal(quoteRequested, false);
});

test('keeps Tencent results when supplemental index quote verification fails', async () => {
  const provider = new TencentDataProvider({
    fetcher: async (input) => {
      const url = String(input);
      if (url.includes('smartbox.gtimg.cn')) {
        return new Response(
          String.raw`v_hint="sz~000333~\u7f8e\u7684\u96c6\u56e2~mdjt~GP-A"`,
        );
      }
      return new Response('', { status: 500 });
    },
    indexSearch: {
      search: async () => [
        {
          symbol: '930955.CSI',
          market: 'CN',
          kind: 'index',
          name: '红利低波100',
          abbreviation: 'HLDB100',
        },
      ],
    },
  });

  assert.deepEqual(await provider.searchStocks('红利'), [
    {
      symbol: '000333.SZ',
      market: 'CN',
      kind: 'stock',
      name: '美的集团',
      abbreviation: 'mdjt',
    },
  ]);
});

test('falls back to direct quote lookup for CSI and BJI index codes without supplemental search', async () => {
  const payload = {
    cs930955: row('红利低波100', '1234.56', '1220.00', '20261225150000'),
    csH30269: row('红利低波', '2345.67', '2320.00', '20261225150000'),
    bj899050: row('北证50', '1500.20', '1490.10', '20261225150000'),
  };
  const requested: string[] = [];
  const provider = new TencentDataProvider({
    fetcher: async (input) => {
      const url = String(input);
      requested.push(url);
      return url.includes('smartbox.gtimg.cn')
        ? new Response('v_hint="N";')
        : jsonQuoteResponse(payload);
    },
  });

  assert.deepEqual(await provider.searchStocks('930955'), [
    { symbol: '930955.CSI', market: 'CN', kind: 'index', name: '红利低波100' },
  ]);
  assert.deepEqual(await provider.searchStocks('H30269'), [
    { symbol: 'H30269.CSI', market: 'CN', kind: 'index', name: '红利低波' },
  ]);
  assert.deepEqual(await provider.searchStocks('899050'), [
    { symbol: '899050.BJI', market: 'CN', kind: 'index', name: '北证50' },
  ]);
  assert.equal(requested.some((url) => url.includes('cs930955')), true);
  assert.equal(requested.some((url) => url.includes('csH30269')), true);
  assert.equal(requested.some((url) => url.includes('bj899050')), true);
});

test('does not mutate quote 403 backoff state during supplemental index verification', async () => {
  const provider = new TencentDataProvider({
    fetcher: async (input) => {
      const url = String(input);
      if (url.includes('smartbox.gtimg.cn')) {
        return new Response(
          String.raw`v_hint="sz~000333~\u7f8e\u7684\u96c6\u56e2~mdjt~GP-A"`,
        );
      }
      return new Response('', { status: 403 });
    },
    indexSearch: {
      search: async () => [
        {
          symbol: '930955.CSI',
          market: 'CN',
          kind: 'index',
          name: '红利低波100',
          abbreviation: 'HLDB100',
        },
      ],
    },
  });

  const results = await provider.searchStocks('红利低波');
  assert.deepEqual(results, [
    {
      symbol: '000333.SZ',
      market: 'CN',
      kind: 'stock',
      name: '美的集团',
      abbreviation: 'mdjt',
    },
  ]);
  assert.equal(provider.canAutomaticallyRefresh(), true);
  assert.equal(provider.getNextAutomaticRetryAt(), undefined);
});
