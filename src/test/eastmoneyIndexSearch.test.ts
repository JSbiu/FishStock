import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EastmoneyIndexSearch,
  parseEastmoneyIndexSearchPayload,
} from '../data/eastmoneyIndexSearch';

function payloadOf(data: unknown[]): unknown {
  return { QuotationCodeTable: { Data: data } };
}

test('parses CSI and Beijing index entries from Eastmoney suggestions', () => {
  const payload = payloadOf([
    {
      Code: '930955',
      Name: '红利低波100',
      PinYin: 'HLDB100',
      SecurityTypeName: '指数',
      MktNum: '2',
      JYS: '24',
    },
    {
      Code: 'H30269',
      Name: '红利低波',
      PinYin: 'HLDB',
      SecurityTypeName: '指数',
      MktNum: '2',
      JYS: '24',
    },
    {
      Code: '899050',
      Name: '北证50',
      PinYin: 'BZ50',
      SecurityTypeName: '指数',
      MktNum: '0',
      JYS: '34',
    },
  ]);

  assert.deepEqual(parseEastmoneyIndexSearchPayload(payload), [
    {
      symbol: '930955.CSI',
      market: 'CN',
      kind: 'index',
      name: '红利低波100',
      abbreviation: 'HLDB100',
    },
    {
      symbol: 'H30269.CSI',
      market: 'CN',
      kind: 'index',
      name: '红利低波',
      abbreviation: 'HLDB',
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

test('ignores non-CSI/BJI entries, malformed rows and duplicate symbols', () => {
  const payload = payloadOf([
    { Code: '000001', Name: '上证指数', SecurityTypeName: '指数', MktNum: '1', JYS: '2' },
    { Code: '399001', Name: '深证成指', SecurityTypeName: '指数', MktNum: '0', JYS: '1' },
    { Code: '510300', Name: '沪深300ETF', SecurityTypeName: 'ETF', MktNum: '2', JYS: '24' },
    { Code: '000001', Name: '华夏成长', SecurityTypeName: '开放式基金', MktNum: '2', JYS: '24' },
    { Code: 'HSI', Name: '恒生指数', SecurityTypeName: '指数', MktNum: '100', JYS: '116' },
    { Code: '000001', Name: '道琼斯', SecurityTypeName: '指数', MktNum: '200', JYS: '100' },
    { Code: '930955', Name: '红利低波100', SecurityTypeName: '指数', MktNum: '2', JYS: '24' },
    { Code: '930955', Name: '红利低波100重复', SecurityTypeName: '指数', MktNum: '2', JYS: '24' },
    { Code: 'BAD', Name: '异常代码', SecurityTypeName: '指数', MktNum: '2', JYS: '24' },
    { Code: '899050', Name: ' ', SecurityTypeName: '指数', MktNum: '0', JYS: '34' },
    { Code: 930955, Name: '数字代码', SecurityTypeName: '指数', MktNum: '2', JYS: '24' },
    null,
    'not a record',
  ]);

  assert.deepEqual(parseEastmoneyIndexSearchPayload(payload), [
    {
      symbol: '930955.CSI',
      market: 'CN',
      kind: 'index',
      name: '红利低波100',
    },
  ]);
});

test('returns no results for missing or malformed payloads', () => {
  assert.deepEqual(parseEastmoneyIndexSearchPayload(undefined), []);
  assert.deepEqual(parseEastmoneyIndexSearchPayload('text'), []);
  assert.deepEqual(parseEastmoneyIndexSearchPayload({}), []);
  assert.deepEqual(parseEastmoneyIndexSearchPayload({ QuotationCodeTable: {} }), []);
  assert.deepEqual(parseEastmoneyIndexSearchPayload({ QuotationCodeTable: { Data: 'no' } }), []);
});

test('requests Eastmoney suggestions and parses index results', async () => {
  const requested: string[] = [];
  const search = new EastmoneyIndexSearch({
    fetcher: async (input) => {
      requested.push(String(input));
      return new Response(
        JSON.stringify(payloadOf([
          {
            Code: '899050',
            Name: '北证50',
            PinYin: 'BZ50',
            SecurityTypeName: '指数',
            MktNum: '0',
            JYS: '34',
          },
        ])),
      );
    },
  });

  assert.deepEqual(await search.search(' 北证50 '), [
    {
      symbol: '899050.BJI',
      market: 'CN',
      kind: 'index',
      name: '北证50',
      abbreviation: 'BZ50',
    },
  ]);
  assert.deepEqual(requested, [
    'https://searchapi.eastmoney.com/api/suggest/get'
      + `?input=${encodeURIComponent('北证50')}`
      + '&type=14&token=D43BF722C8E33BDC906FB84D85E326E8&count=10',
  ]);
});

test('returns no results for an empty query without fetching', async () => {
  let called = false;
  const search = new EastmoneyIndexSearch({
    fetcher: async () => {
      called = true;
      return new Response('{}');
    },
  });
  assert.deepEqual(await search.search('   '), []);
  assert.equal(called, false);
});

test('throws on non-ok Eastmoney responses', async () => {
  const search = new EastmoneyIndexSearch({
    fetcher: async () => new Response('', { status: 503 }),
  });
  await assert.rejects(search.search('930955'), /东方财富指数搜索失败：HTTP 503/);
});
