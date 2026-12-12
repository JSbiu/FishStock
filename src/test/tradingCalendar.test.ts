import assert from 'node:assert/strict';
import test from 'node:test';
import {
  calendarCoverageEnd,
  hasCalendarCoverage,
  isHalfTradingDay,
  isTradingDay,
  shouldAutoRefresh,
} from '../domain/tradingCalendar';

function at(date: string): Date {
  return new Date(`${date}T12:00:00Z`);
}

test('treats weekends as closed for every market', () => {
  assert.equal(isTradingDay('CN', at('2026-08-01')), false);
  assert.equal(isTradingDay('HK', at('2026-08-01')), false);
  assert.equal(isTradingDay('US', at('2026-08-01')), false);
  assert.equal(isTradingDay('CNF', at('2026-08-01')), false);
});

test('marks mainland exchange holidays as closed', () => {
  assert.equal(isTradingDay('CN', at('2024-10-07')), false);
  assert.equal(isTradingDay('CN', at('2026-10-01')), false);
  assert.equal(isTradingDay('CN', at('2026-02-16')), false);
  assert.equal(isTradingDay('CN', at('2026-04-06')), false);
  assert.equal(isTradingDay('CN', at('2025-10-08')), false);
});

test('marks Hong Kong exchange holidays as closed', () => {
  assert.equal(isTradingDay('HK', at('2025-10-07')), false);
  assert.equal(isTradingDay('HK', at('2026-02-17')), false);
  assert.equal(isTradingDay('HK', at('2026-12-25')), false);
  assert.equal(isTradingDay('HK', at('2026-10-19')), false);
  assert.equal(isTradingDay('HK', at('2027-01-01')), false);
});

test('keeps Hong Kong open on mainland-only observed holidays', () => {
  assert.equal(isTradingDay('HK', at('2025-06-02')), true);
  assert.equal(isTradingDay('HK', at('2025-10-06')), true);
});

test('keeps mainland trading days open on Hong Kong-only holidays', () => {
  assert.equal(isTradingDay('CN', at('2026-05-25')), true);
  assert.equal(isTradingDay('HK', at('2026-05-25')), false);
});

test('keeps Hong Kong trading days open on mainland-only holidays', () => {
  assert.equal(isTradingDay('CN', at('2025-10-08')), false);
  assert.equal(isTradingDay('HK', at('2025-10-08')), true);
});

test('maps futures to the mainland calendar', () => {
  assert.equal(isTradingDay('CNF', at('2026-10-01')), false);
  assert.equal(isTradingDay('CNF', at('2026-05-25')), true);
});

test('treats uncovered US dates as weekdays outside the calendar', () => {
  assert.equal(isTradingDay('US', at('2026-10-01')), true);
});

test('keeps Hong Kong 2027 trading days open after the official calendar extension', () => {
  assert.equal(isTradingDay('HK', at('2027-01-04')), true);
  assert.equal(isTradingDay('HK', at('2027-01-02')), false);
  assert.equal(isHalfTradingDay('HK', '2027-02-05'), true);
  assert.equal(isHalfTradingDay('HK', '2027-12-31'), true);
});

test('applies the 2027 mainland calendar derived from the State Council schedule', () => {
  assert.equal(isTradingDay('CN', at('2027-01-04')), true);
  assert.equal(isTradingDay('CNF', at('2027-01-04')), true);
  assert.equal(isTradingDay('CN', at('2027-02-09')), false);
  assert.equal(isTradingDay('CN', at('2027-02-12')), false);
  assert.equal(isTradingDay('CN', at('2027-06-09')), false);
  assert.equal(isTradingDay('CN', at('2027-09-15')), false);
  assert.equal(isTradingDay('CN', at('2027-10-04')), false);
  assert.equal(isTradingDay('CN', at('2027-01-02')), false);
});

test('keeps 2027 makeup weekends closed for mainland stocks and futures', () => {
  for (const day of ['01-31', '02-14', '05-08', '09-26', '10-09']) {
    for (const market of ['CN', 'CNF'] as const) {
      assert.equal(isTradingDay(market, at('2027-' + day)), false);
    }
  }
});

test('does not guess mainland trading days after the verified calendar ends', () => {
  assert.equal(isTradingDay('CN', at('2028-01-03')), false);
  assert.equal(isTradingDay('CNF', at('2028-01-03')), false);
  assert.equal(isTradingDay('CN', at('2028-02-14')), false);
});

test('reports explicit calendar coverage independently from the last holiday', () => {
  assert.equal(hasCalendarCoverage('CN', '2026-12-31'), true);
  assert.equal(hasCalendarCoverage('HK', '2026-12-31'), true);
  assert.equal(hasCalendarCoverage('CN', '2027-01-01'), true);
  assert.equal(hasCalendarCoverage('CN', '2027-12-31'), true);
  assert.equal(hasCalendarCoverage('CN', '2028-01-01'), false);
  assert.equal(hasCalendarCoverage('HK', '2027-01-01'), true);
  assert.equal(hasCalendarCoverage('HK', '2027-12-31'), true);
  assert.equal(hasCalendarCoverage('HK', '2028-01-03'), false);
  assert.equal(hasCalendarCoverage('US', '2026-08-12'), false);
  assert.equal(calendarCoverageEnd('CNF'), '2027-12-31');
  assert.equal(calendarCoverageEnd('HK'), '2027-12-31');
});

test('recognizes Hong Kong half trading days', () => {
  assert.equal(isHalfTradingDay('HK', '2026-02-16'), true);
  assert.equal(isHalfTradingDay('HK', '2026-12-24'), true);
  assert.equal(isHalfTradingDay('CN', '2026-02-16'), false);
});

test('evaluates the trading date in Shanghai time', () => {
  const lateUtc = new Date('2026-09-30T18:00:00Z');
  assert.equal(isTradingDay('CN', lateUtc), false);
});

test('auto refresh runs when at least one watched market is trading', () => {
  assert.equal(shouldAutoRefresh(['HK'], at('2025-10-08')), true);
  assert.equal(shouldAutoRefresh(['CN'], at('2025-10-08')), false);
  assert.equal(shouldAutoRefresh(['CN', 'HK'], at('2026-05-25')), true);
  assert.equal(shouldAutoRefresh(['HK'], at('2026-05-25')), false);
  assert.equal(shouldAutoRefresh(['CNF'], at('2026-10-01')), false);
  assert.equal(shouldAutoRefresh(['CN'], at('2027-01-04')), true);
  assert.equal(shouldAutoRefresh(['CN'], at('2027-02-09')), false);
  assert.equal(shouldAutoRefresh(['CN'], at('2028-01-03')), false);
  assert.equal(shouldAutoRefresh(['HK'], at('2027-01-04')), true);
  assert.equal(shouldAutoRefresh([], at('2026-05-25')), false);
});
