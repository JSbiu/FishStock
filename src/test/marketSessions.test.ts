import assert from 'node:assert/strict';
import test from 'node:test';
import type { NormalizedSymbol } from '../domain/models';
import {
  marketSessionFor,
  shouldAutoRefreshSymbol,
} from '../domain/marketSessions';

const A_SHARE: NormalizedSymbol = { symbol: '600519.SH', market: 'CN' };
const HK_SHARE: NormalizedSymbol = { symbol: '00700.HK', market: 'HK' };
const AU: NormalizedSymbol = { symbol: 'AU0.CNF', market: 'CNF' };
const AL: NormalizedSymbol = { symbol: 'AL0.CNF', market: 'CNF' };
const RB: NormalizedSymbol = { symbol: 'RB0.CNF', market: 'CNF' };

function at(value: string): Date {
  return new Date(`${value}+08:00`);
}

test('models A-share auctions, breaks, lunch and close', () => {
  assert.deepEqual(
    [
      '2026-08-12T09:20:00',
      '2026-08-12T09:27:00',
      '2026-08-12T10:00:00',
      '2026-08-12T11:45:00',
      '2026-08-12T14:56:00',
      '2026-08-12T14:59:00',
      '2026-08-12T15:00:00',
    ].map((value) => {
      const session = marketSessionFor(A_SHARE, at(value));
      return [session.phase, session.label];
    }),
    [
      ['trading', '开盘集合竞价'],
      ['break', '开盘间歇'],
      ['trading', '上午交易'],
      ['break', '午休'],
      ['trading', '下午交易'],
      ['trading', '收盘集合竞价'],
      ['closed', '已收盘'],
    ],
  );
});

test('accepts any quote from the current A-share trading day across sections', () => {
  const expected = at('2026-08-12T09:15:00').getTime();
  assert.deepEqual(
    [
      '2026-08-12T11:45:00',
      '2026-08-12T14:00:00',
      '2026-08-12T15:00:00',
    ].map((value) => marketSessionFor(A_SHARE, at(value)).quoteValidSince),
    [expected, expected, expected],
  );
});

test('models Hong Kong full-day and closing-auction sessions', () => {
  assert.deepEqual(
    [
      '2026-08-12T09:10:00',
      '2026-08-12T11:59:00',
      '2026-08-12T12:30:00',
      '2026-08-12T16:05:00',
      '2026-08-12T16:10:00',
    ].map((value) => {
      const session = marketSessionFor(HK_SHARE, at(value));
      return [session.phase, session.label];
    }),
    [
      ['trading', '开市前时段'],
      ['trading', '早市'],
      ['break', '午休'],
      ['trading', '收市竞价'],
      ['closed', '已收盘'],
    ],
  );
});

test('closes Hong Kong half days after the noon auction', () => {
  assert.deepEqual(
    [
      '2026-12-24T11:59:00',
      '2026-12-24T12:05:00',
      '2026-12-24T12:10:00',
      '2026-12-24T13:00:00',
    ].map((value) => {
      const session = marketSessionFor(HK_SHARE, at(value));
      return [session.phase, session.label];
    }),
    [
      ['trading', '早市'],
      ['trading', '半日市收市竞价'],
      ['closed', '已收盘'],
      ['closed', '已收盘'],
    ],
  );
});

test('keeps exchange holidays independent', () => {
  assert.equal(marketSessionFor(A_SHARE, at('2026-05-25T10:00:00')).phase, 'trading');
  assert.equal(marketSessionFor(HK_SHARE, at('2026-05-25T10:00:00')).phase, 'closed');
  assert.equal(marketSessionFor(A_SHARE, at('2026-10-01T10:00:00')).label, '节假日休市');
});

test('models common futures day sections and breaks', () => {
  assert.deepEqual(
    [
      '2026-08-12T10:14:00',
      '2026-08-12T10:20:00',
      '2026-08-12T11:45:00',
      '2026-08-12T14:59:00',
      '2026-08-12T15:00:00',
    ].map((value) => {
      const session = marketSessionFor(AU, at(value));
      return [session.phase, session.label];
    }),
    [
      ['trading', '日盘第一节'],
      ['break', '盘间休息'],
      ['break', '午间休息'],
      ['trading', '日盘第三节'],
      ['closed', '已收盘'],
    ],
  );
});

test('uses product-specific futures night closing times', () => {
  assert.equal(marketSessionFor(AU, at('2026-08-13T02:29:00')).phase, 'trading');
  assert.equal(marketSessionFor(AU, at('2026-08-13T02:30:00')).phase, 'closed');
  assert.equal(marketSessionFor(AL, at('2026-08-13T00:59:00')).phase, 'trading');
  assert.equal(marketSessionFor(AL, at('2026-08-13T01:00:00')).phase, 'closed');
  assert.equal(marketSessionFor(RB, at('2026-08-12T22:59:00')).phase, 'trading');
  assert.equal(marketSessionFor(RB, at('2026-08-12T23:00:00')).phase, 'closed');
});

test('assigns Friday night and Saturday early hours to Monday trading', () => {
  const friday = marketSessionFor(AU, at('2026-08-14T21:30:00'));
  const saturday = marketSessionFor(AU, at('2026-08-15T00:30:00'));
  assert.deepEqual([friday.phase, friday.tradingDate], ['trading', '2026-08-17']);
  assert.deepEqual([saturday.phase, saturday.tradingDate], ['trading', '2026-08-17']);
  assert.equal(marketSessionFor(AU, at('2026-08-16T21:30:00')).phase, 'closed');
});

test('uses the prior natural-day night session as the futures trading-day quote floor', () => {
  const expected = at('2026-08-12T21:00:00').getTime();
  assert.deepEqual(
    [
      '2026-08-13T03:00:00',
      '2026-08-13T10:00:00',
      '2026-08-13T15:00:00',
    ].map((value) => marketSessionFor(AU, at(value)).quoteValidSince),
    [expected, expected, expected],
  );
});

test('suppresses futures night trading before a public holiday', () => {
  assert.equal(marketSessionFor(AU, at('2026-09-30T21:30:00')).phase, 'closed');
  assert.equal(marketSessionFor(AU, at('2026-10-01T00:30:00')).phase, 'closed');
});

test('treats unknown futures night sessions conservatively', () => {
  const unknown: NormalizedSymbol = { symbol: 'XX0.CNF', market: 'CNF' };
  const day = marketSessionFor(unknown, at('2026-08-14T10:00:00'));
  const night = marketSessionFor(unknown, at('2026-08-14T21:30:00'));
  assert.deepEqual([day.phase, day.exact], ['trading', true]);
  assert.deepEqual([night.phase, night.label, night.exact], [
    'unknown',
    '交易时段未收录',
    false,
  ]);
});

test('auto refresh is limited to the symbol current session', () => {
  assert.equal(shouldAutoRefreshSymbol(A_SHARE, at('2026-08-12T11:45:00')), false);
  assert.equal(shouldAutoRefreshSymbol(HK_SHARE, at('2026-08-12T11:45:00')), true);
  assert.equal(shouldAutoRefreshSymbol(AU, at('2026-08-13T02:00:00')), true);
  assert.equal(shouldAutoRefreshSymbol(AL, at('2026-08-13T02:00:00')), false);
});

test('keeps refreshing briefly after a window ends so the closing price can settle', () => {
  // 收盘竞价 15:00:00 结束后，最终收盘价还要几十秒才发布；
  // 一到 15:00 就停刷会把 14:59:5x 的盘中价当成收盘价。
  assert.equal(shouldAutoRefreshSymbol(A_SHARE, at('2026-08-12T15:00:30')), true);
  // 宽限期只有 60 秒，之后照常停止，不会把休市时段变成持续轮询。
  assert.equal(shouldAutoRefreshSymbol(A_SHARE, at('2026-08-12T15:01:30')), false);
  // 宽限同样覆盖午休与开盘间歇的起点，让上午/开盘的收尾价格落定。
  assert.equal(shouldAutoRefreshSymbol(A_SHARE, at('2026-08-12T11:30:20')), true);
  assert.equal(shouldAutoRefreshSymbol(A_SHARE, at('2026-08-12T09:25:20')), true);
});

test('marks mainland calendar gaps unknown without windows or automatic refresh', () => {
  const cn = marketSessionFor(A_SHARE, at('2028-01-03T10:00:00'));
  const cnf = marketSessionFor(AU, at('2028-01-03T10:00:00'));
  assert.deepEqual(
    [cn.phase, cn.label, cn.exact, cn.staleReason, cn.nextOpenAt, cn.lastWindowEnd],
    ['unknown', '交易日历未覆盖', false, 'calendar-uncovered', undefined, undefined],
  );
  assert.deepEqual(
    [cnf.phase, cnf.label, cnf.staleReason, cnf.nextOpenAt, cnf.lastWindowEnd],
    ['unknown', '交易日历未覆盖', 'calendar-uncovered', undefined, undefined],
  );
  assert.equal(shouldAutoRefreshSymbol(A_SHARE, at('2028-01-03T10:00:00')), false);
  assert.equal(shouldAutoRefreshSymbol(AU, at('2028-01-03T10:00:00')), false);
});

test('applies the 2027 mainland calendar to sessions and night trading', () => {
  const trading = marketSessionFor(A_SHARE, at('2027-01-04T10:00:00'));
  assert.deepEqual([trading.phase, trading.label], ['trading', '上午交易']);
  const springFestival = marketSessionFor(A_SHARE, at('2027-02-09T10:00:00'));
  assert.deepEqual([springFestival.phase, springFestival.label], ['closed', '节假日休市']);
  // 春节前最后一个交易日 2/4 的夜盘关闭，不因 2/5 已登记为休市而误开。
  const beforeFestival = marketSessionFor(AU, at('2027-02-04T21:30:00'));
  assert.deepEqual([beforeFestival.phase, beforeFestival.label], ['closed', '已收盘']);
  assert.equal(shouldAutoRefreshSymbol(A_SHARE, at('2027-01-04T10:00:00')), true);
  assert.equal(shouldAutoRefreshSymbol(A_SHARE, at('2027-02-09T10:00:00')), false);
});

test('keeps known 2027 Hong Kong sessions and weekend labels intact', () => {
  const weekend = marketSessionFor(HK_SHARE, at('2027-01-02T10:00:00'));
  assert.deepEqual([weekend.phase, weekend.label], ['closed', '周末休市']);
  const halfDay = marketSessionFor(HK_SHARE, at('2027-02-05T12:05:00'));
  assert.deepEqual([halfDay.phase, halfDay.label], ['trading', '半日市收市竞价']);
  assert.equal(marketSessionFor(HK_SHARE, at('2027-01-01T10:00:00')).label, '节假日休市');
  assert.equal(marketSessionFor(HK_SHARE, at('2027-01-04T10:00:00')).phase, 'trading');
});

test('does not borrow an uncovered 2027 trading day for the last covered night', () => {
  // 2027-12-31 周五夜盘指向 2028-01-04，而 2028 年日历未覆盖。
  const session = marketSessionFor(AU, at('2027-12-31T21:30:00'));
  assert.equal(session.phase, 'closed');
  assert.equal(session.label, '已收盘');
  assert.equal(session.nextOpenAt, undefined);
  assert.equal(shouldAutoRefreshSymbol(AU, at('2027-12-31T21:30:00')), false);
});

test('keeps window cache isolated between futures products with different night ends', () => {
  // AU 夜盘到 02:30，RB 夜盘到 23:00；同一时刻两者必须落在不同的窗口缓存键上。
  const auLate = marketSessionFor(AU, at('2026-12-04T23:30:00'));
  const rbLate = marketSessionFor(RB, at('2026-12-04T23:30:00'));
  assert.deepEqual([auLate.phase, auLate.label], ['trading', '夜盘']);
  assert.deepEqual([rbLate.phase, rbLate.label], ['closed', '已收盘']);

  const rbBefore = marketSessionFor(RB, at('2026-12-04T22:59:00'));
  assert.deepEqual([rbBefore.phase, rbBefore.label], ['trading', '夜盘']);
});
