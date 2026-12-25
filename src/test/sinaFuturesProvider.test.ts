import assert from 'node:assert/strict';
import test from 'node:test';
import type { NormalizedSymbol } from '../domain/models';
import {
  candidateFutureContracts,
  parseSinaFuturesPayload,
  parseSinaFuturesSuggestions,
  SinaFuturesProvider,
} from '../data/sinaFuturesProvider';

const NOW = new Date('2026-07-31T13:20:00.000Z');
const AL_MAIN: NormalizedSymbol = { symbol: 'AL0.CNF', market: 'CNF' };

function futuresRow(
  code: string,
  name: string,
  price: string,
  tradingDate = '2026-07-31',
  venue = '沪',
): string {
  const row = Array<string>(45).fill('');
  row[0] = name;
  row[1] = '211950';
  row[2] = '23600.000';
  row[3] = '23690.000';
  row[4] = '23550.000';
  row[8] = price;
  row[10] = '23665.000';
  row[13] = '250048';
  row[14] = '21604';
  row[15] = venue;
  row[16] = '铝';
  row[17] = tradingDate;
  return `var hq_str_nf_${code}="${row.join(',')}";`;
}

test('parses Sina domestic futures suggestions only', () => {
  const payload =
    'var suggestvalue="铝,87,al0,al0,铝,,铝,99,1,,,;沪深300期货,87,if0,if0,沪深300期货,,沪深300期货,99,1,,,;俄铝,31,00486,00486,俄铝,,俄铝,99,1,,,";';
  assert.deepEqual(parseSinaFuturesSuggestions(payload), [
    { symbol: 'AL0.CNF', market: 'CNF', kind: 'future', name: '沪铝主连' },
  ]);
});

test('generates both four-digit and Zhengzhou-style contract candidates', () => {
  const candidates = candidateFutureContracts('AL0.CNF', NOW).map((item) => item.symbol);
  assert.equal(candidates.includes('AL2607.CNF'), true);
  assert.equal(candidates.includes('AL607.CNF'), true);
  assert.equal(candidates.includes('AL2806.CNF'), true);
});

test('keeps October month names and does not expand them as main contracts', () => {
  const symbols: NormalizedSymbol[] = [
    { symbol: 'RB2610.CNF', market: 'CNF' },
    { symbol: 'TA610.CNF', market: 'CNF' },
  ];
  const quotes = parseSinaFuturesPayload(
    [futuresRow('RB2610', '螺纹钢2610', '3100'), futuresRow('TA610', 'PTA610', '5100')].join('\n'),
    symbols, NOW,
  );
  assert.deepEqual(quotes.map((quote) => quote.name), ['螺纹钢2610', 'PTA610']);
  for (const symbol of symbols) {
    assert.deepEqual(candidateFutureContracts(symbol.symbol, NOW), []);
  }
});

test('searches October month codes without treating them as main or bypassing stale-date filtering', async () => {
  const now = new Date('2026-10-28T13:20:00.000Z');
  const provider = new SinaFuturesProvider({
    now: () => now,
    decode: (bytes) => new TextDecoder().decode(bytes),
    fetcher: async () => new Response([
      futuresRow('RB0', '螺纹钢连续', '3100', '2026-10-28'),
      futuresRow('RB2610', '螺纹钢2610', '3000', '2026-10-15'),
      futuresRow('RB2611', '螺纹钢2611', '3101', '2026-10-28'),
      futuresRow('RB2710', '螺纹钢2710', '3102', '2026-10-28'),
    ].join('\n')),
  });
  assert.deepEqual((await provider.searchFutures('RB0')).map((item) => item.symbol), [
    'RB0.CNF', 'RB2611.CNF', 'RB2710.CNF',
  ]);
  assert.deepEqual(await provider.searchFutures('RB2610'), []);
  for (const code of ['RB2611', 'RB2710']) {
    const results = await provider.searchFutures(code);
    assert.equal(results.length, 1);
    assert.equal(results[0].symbol, `${code}.CNF`);
    assert.equal(results[0].name, `螺纹钢${code.slice(2)}`);
  }
});

test('parses futures price against previous settlement with volume and open interest', () => {
  const quotes = parseSinaFuturesPayload(
    futuresRow('AL0', '铝连续', '23680.000'),
    [AL_MAIN],
    NOW,
  );
  assert.deepEqual(quotes, [
    {
      symbol: 'AL0.CNF',
      market: 'CNF',
      name: '沪铝主连',
      currency: 'CNY',
      price: 23680,
      previousClose: 23665,
      settlementPrice: 23665,
      open: '23600.000',
      high: '23690.000',
      low: '23550.000',
      openInterest: '250048',
      volume: '21604',
      volumeUnit: 'lot',
      venue: '上海期货交易所',
      asOf: Date.parse('2026-07-31T21:19:50+08:00'),
    },
  ]);
});

test('normalizes a night quote stamped with its next trading date', () => {
  const quote = parseSinaFuturesPayload(
    futuresRow('AL0', '铝连续', '23680.000', '2026-08-03'),
    [AL_MAIN],
    NOW,
  )[0];

  assert.equal(quote.asOf, Date.parse('2026-07-31T21:19:50+08:00'));
});

test('normalizes Saturday early hours stamped with the Monday trading date', () => {
  const saturdayNow = new Date('2026-08-14T16:30:00.000Z');
  const payload = futuresRow('AL0', '铝连续', '23680.000', '2026-08-17')
    .replace('211950', '002950');
  const quote = parseSinaFuturesPayload(payload, [AL_MAIN], saturdayNow)[0];

  assert.equal(quote.asOf, Date.parse('2026-08-15T00:29:50+08:00'));
});

test('searches a Chinese alias and previews only contracts returned by the quote endpoint', async () => {
  const requestedUrls: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url.includes('suggest3.sinajs.cn')) {
      return new Response('var suggestvalue="铝,87,al0,al0,铝,,铝,99,1,,,";');
    }
    return new Response(
      [
        futuresRow('AL0', '铝连续', '23680.000'),
        futuresRow('AL2607', '铝2607', '23500.000', '2026-07-15'),
        futuresRow('AL2608', '铝2608', '23655.000'),
        futuresRow('AL2609', '铝2609', '23620.000'),
      ].join('\n'),
    );
  };
  const provider = new SinaFuturesProvider({
    fetcher,
    now: () => NOW,
    decode: (bytes) => new TextDecoder().decode(bytes),
  });

  const results = await provider.searchFutures('电解铝主连');
  assert.deepEqual(
    results.map((item) => [item.symbol, item.name]),
    [
      ['AL0.CNF', '沪铝主连'],
      ['AL2608.CNF', '铝2608'],
      ['AL2609.CNF', '铝2609'],
    ],
  );
  assert.equal(requestedUrls[0].includes(encodeURIComponent('沪铝')), true);
});

test('accepts an active month code and rejects an expired contract with stale trading date', async () => {
  const fetcher: typeof fetch = async () =>
    new Response(
      [
        futuresRow('AL0', '铝连续', '23680.000'),
        futuresRow('AL2607', '铝2607', '23500.000', '2026-07-15'),
        futuresRow('AL2608', '铝2608', '23655.000'),
      ].join('\n'),
    );
  const provider = new SinaFuturesProvider({
    fetcher,
    now: () => NOW,
    decode: (bytes) => new TextDecoder().decode(bytes),
  });

  assert.deepEqual(
    (await provider.searchFutures('AL2608')).map((item) => item.symbol),
    ['AL2608.CNF'],
  );
  assert.deepEqual(await provider.searchFutures('AL2607'), []);
});

test('parses and searches newly listed commodity futures products', async () => {
  const suggestions = parseSinaFuturesSuggestions(
    'var suggestvalue="纯苯,87,bz0,bz0,纯苯,,纯苯,99,1,,,;氢氧化锂,87,li0,li0,氢氧化锂,,氢氧化锂,99,1,,,";',
  );
  assert.deepEqual(suggestions, [
    { symbol: 'BZ0.CNF', market: 'CNF', kind: 'future', name: '纯苯主连' },
    { symbol: 'LI0.CNF', market: 'CNF', kind: 'future', name: '氢氧化锂主连' },
  ]);

  const liQuotes = parseSinaFuturesPayload(
    futuresRow('LI0', '氢氧化锂连续', '85000.000', '2026-07-31', ''),
    [{ symbol: 'LI0.CNF', market: 'CNF' }],
    NOW,
  );
  assert.equal(liQuotes.length, 1);
  assert.equal(liQuotes[0].venue, '广州期货交易所');

  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('suggest3.sinajs.cn')) {
      return new Response('var suggestvalue="纯苯,87,bz0,bz0,纯苯,,纯苯,99,1,,,";');
    }
    return new Response(futuresRow('BZ0', '纯苯连续', '7000.000', '2026-07-31', '连'));
  };
  const provider = new SinaFuturesProvider({
    fetcher,
    now: () => NOW,
    decode: (bytes) => new TextDecoder().decode(bytes),
  });

  const bzResults = await provider.searchFutures('纯苯');
  assert.equal(bzResults[0].symbol, 'BZ0.CNF');
  assert.equal(bzResults[0].name, '纯苯主连');
  assert.equal(bzResults[0].venue, '大连商品交易所');

  const liProvider = new SinaFuturesProvider({
    fetcher: async () => new Response(
      futuresRow('LI0', '氢氧化锂连续', '85000.000', '2026-07-31', ''),
    ),
    now: () => NOW,
    decode: (bytes) => new TextDecoder().decode(bytes),
  });
  const liResults = await liProvider.searchFutures('LI0');
  assert.equal(liResults.length, 1);
  assert.equal(liResults[0].symbol, 'LI0.CNF');
  assert.equal(liResults[0].venue, '广州期货交易所');
});

test('allows unlisted commodity futures from Sina while still blocking financial futures', async () => {
  const suggestedUrls: string[] = [];
  const provider = new SinaFuturesProvider({
    fetcher: async (input) => {
      const url = String(input);
      suggestedUrls.push(url);
      if (url.includes('suggest3.sinajs.cn')) {
        return new Response('var suggestvalue="未知主连,87,xx0,xx0,未知主连,,未知主连,99,1,,,";');
      }
      return new Response(futuresRow('XX0', '未知主连', '100.000'));
    },
    now: () => NOW,
    decode: (bytes) => new TextDecoder().decode(bytes),
  });

  assert.deepEqual(
    (await provider.searchFutures('未知')).map((item) => item.symbol),
    ['XX0.CNF'],
  );
  assert.deepEqual(
    (await provider.searchFutures('XX0')).map((item) => item.symbol),
    ['XX0.CNF'],
  );

  const requestCountBeforeFinancial = suggestedUrls.length;
  assert.deepEqual(await provider.searchFutures('IF0'), []);
  assert.deepEqual(await provider.searchFutures('IF2608'), []);
  assert.equal(suggestedUrls.length, requestCountBeforeFinancial);

  const emptyProvider = new SinaFuturesProvider({
    fetcher: async (input) => {
      const url = String(input);
      if (url.includes('suggest3.sinajs.cn')) {
        return new Response('var suggestvalue="退市品种,87,xx0,xx0,退市品种,,退市品种,99,1,,,";');
      }
      return new Response('');
    },
    now: () => NOW,
    decode: (bytes) => new TextDecoder().decode(bytes),
  });
  assert.deepEqual(await emptyProvider.searchFutures('XX0'), []);
  assert.deepEqual(await emptyProvider.searchFutures('退市品种'), []);

  const partialSuggestProvider = new SinaFuturesProvider({
    fetcher: async (input) => {
      const url = String(input);
      if (url.includes('suggest3.sinajs.cn')) {
        return new Response(
          'var suggestvalue="退市品种,87,xx0,xx0,退市品种,,退市品种,99,1,,,;纯苯,87,bz0,bz0,纯苯,,纯苯,99,1,,,";',
        );
      }
      return new Response(futuresRow('BZ0', '纯苯连续', '7000.000', '2026-07-31', '连'));
    },
    now: () => NOW,
    decode: (bytes) => new TextDecoder().decode(bytes),
  });
  assert.deepEqual(
    (await partialSuggestProvider.searchFutures('苯')).map((item) => item.symbol),
    ['BZ0.CNF'],
  );
});

test('backs off repeated automatic refreshes after HTTP 403 and recovers on success', async () => {
  let now = new Date('2026-08-03T07:00:00.000Z');
  let responseStatus = 403;
  let requestCount = 0;
  const provider = new SinaFuturesProvider({
    fetcher: async () => {
      requestCount += 1;
      return responseStatus === 200
        ? new Response(futuresRow('AL0', '铝连续', '23680.000'))
        : new Response('', { status: responseStatus });
    },
    now: () => now,
    decode: (bytes) => new TextDecoder().decode(bytes),
  });

  await assert.rejects(
    provider.fetchQuotes([AL_MAIN]),
    /自动刷新将在 2026-08-03T07:15:00\.000Z 后重试/,
  );
  assert.equal(requestCount, 1);
  assert.equal(provider.canAutomaticallyRefresh(), false);
  assert.equal(
    provider.getNextAutomaticRetryAt()?.toISOString(),
    '2026-08-03T07:15:00.000Z',
  );

  now = new Date('2026-08-03T07:15:00.000Z');
  assert.equal(provider.canAutomaticallyRefresh(), true);
  await assert.rejects(
    provider.fetchQuotes([AL_MAIN]),
    /自动刷新将在 2026-08-03T07:45:00\.000Z 后重试/,
  );

  responseStatus = 200;
  const quotes = await provider.fetchQuotes([AL_MAIN]);
  assert.equal(quotes.length, 1);
  assert.equal(provider.canAutomaticallyRefresh(), true);
  assert.equal(provider.getNextAutomaticRetryAt(), undefined);
});

test('caps the HTTP 403 backoff at six hours', async () => {
  let now = new Date('2026-08-03T00:00:00.000Z');
  const provider = new SinaFuturesProvider({
    fetcher: async () => new Response('', { status: 403 }),
    now: () => now,
  });
  const delaysInMinutes = [15, 30, 60, 120, 360, 360];

  for (const delay of delaysInMinutes) {
    await assert.rejects(provider.fetchQuotes([AL_MAIN]), /HTTP 403/);
    const expected = now.getTime() + delay * 60 * 1_000;
    assert.equal(provider.getNextAutomaticRetryAt()?.getTime(), expected);
    now = new Date(expected);
  }
});
