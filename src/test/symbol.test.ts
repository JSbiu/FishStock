import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isIndexSymbol,
  isMainFuturesSymbol,
  normalizeSymbol,
  SymbolFormatError,
} from '../domain/symbol';

test('normalizes common A-share formats', () => {
  assert.deepEqual(normalizeSymbol('600519'), { symbol: '600519.SH', market: 'CN' });
  assert.deepEqual(normalizeSymbol('sz000001'), { symbol: '000001.SZ', market: 'CN' });
  assert.deepEqual(normalizeSymbol('000001.SZ'), { symbol: '000001.SZ', market: 'CN' });
  assert.deepEqual(normalizeSymbol('430047'), { symbol: '430047.BJ', market: 'CN' });
  assert.deepEqual(normalizeSymbol('920189'), { symbol: '920189.BJ', market: 'CN' });
});
test('normalizes Hong Kong symbols to five digits', () => {
  assert.deepEqual(normalizeSymbol('700.hk'), { symbol: '00700.HK', market: 'HK' });
  assert.deepEqual(normalizeSymbol('hk:9988'), { symbol: '09988.HK', market: 'HK' });
});

test('normalizes A-share and Hong Kong index symbols without colliding with stocks', () => {
  assert.deepEqual(normalizeSymbol('000001.shi'), { symbol: '000001.SHI', market: 'CN' });
  assert.deepEqual(normalizeSymbol('szi399001'), { symbol: '399001.SZI', market: 'CN' });
  assert.deepEqual(normalizeSymbol('hsi.hki'), { symbol: 'HSI.HKI', market: 'HK' });
  assert.deepEqual(normalizeSymbol('hkihstech'), { symbol: 'HSTECH.HKI', market: 'HK' });
});

test('normalizes CSI and Beijing Stock Exchange index symbols', () => {
  assert.deepEqual(normalizeSymbol('930955.CSI'), { symbol: '930955.CSI', market: 'CN' });
  assert.deepEqual(normalizeSymbol('csi930955'), { symbol: '930955.CSI', market: 'CN' });
  assert.deepEqual(normalizeSymbol('H30269.CSI'), { symbol: 'H30269.CSI', market: 'CN' });
  assert.deepEqual(normalizeSymbol('csi:h30269'), { symbol: 'H30269.CSI', market: 'CN' });
  assert.deepEqual(normalizeSymbol('899050.BJI'), { symbol: '899050.BJI', market: 'CN' });
  assert.deepEqual(normalizeSymbol('bji899050'), { symbol: '899050.BJI', market: 'CN' });
  assert.equal(isIndexSymbol('930955.CSI'), true);
  assert.equal(isIndexSymbol('h30269.csi'), true);
  assert.equal(isIndexSymbol('899050.BJI'), true);
  assert.equal(isIndexSymbol('920189.BJ'), false);
});

test('normalizes domestic futures main and month contracts', () => {
  assert.deepEqual(normalizeSymbol('AL0'), { symbol: 'AL0.CNF', market: 'CNF' });
  assert.deepEqual(normalizeSymbol('nf_AU2608'), { symbol: 'AU2608.CNF', market: 'CNF' });
  assert.deepEqual(normalizeSymbol('SA609.CNF'), { symbol: 'SA609.CNF', market: 'CNF' });
});

test('distinguishes main futures from October month codes', () => {
  assert.equal(isMainFuturesSymbol(normalizeSymbol('RB0').symbol), true);
  for (const code of ['RB2610', 'RB2710', 'TA610']) {
    const normalized = normalizeSymbol(code);
    assert.equal(normalized.market, 'CNF');
    assert.equal(isMainFuturesSymbol(normalized.symbol), false);
  }
});

test('keeps a future US extension point without enabling a provider', () => {
  assert.deepEqual(normalizeSymbol('AAPL.US'), { symbol: 'AAPL.US', market: 'US' });
});

test('rejects ambiguous or malformed symbols', () => {
  assert.throws(() => normalizeSymbol('ABC'), SymbolFormatError);
  assert.throws(() => normalizeSymbol(''), SymbolFormatError);
});
