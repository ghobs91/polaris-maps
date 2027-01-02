import {
  describeOpeningStatus,
  formatClockTime,
  formatOpeningHoursRows,
  formatTime12,
  needsOpeningHoursUpdate,
  openingHoursToOsm,
} from '../../src/utils/openingStatus';

// 2026-10-07 is a Wednesday; 2026-10-10 a Saturday.
const wednesday = (h: number, m = 0) => new Date(2026, 9, 7, h, m);
const saturday = (h: number, m = 0) => new Date(2026, 9, 10, h, m);

describe('formatClockTime', () => {
  it('formats on-the-hour and half-hour times', () => {
    expect(formatClockTime(8 * 60)).toBe('8 AM');
    expect(formatClockTime(8 * 60 + 30)).toBe('8:30 AM');
    expect(formatClockTime(12 * 60)).toBe('12 PM');
    expect(formatClockTime(17 * 60)).toBe('5 PM');
    expect(formatClockTime(0)).toBe('12 AM');
  });
});

describe('describeOpeningStatus', () => {
  it('treats 24/7 as always open', () => {
    expect(describeOpeningStatus('24/7', wednesday(3))).toEqual({
      open: true,
      text: 'Open 24 hours',
    });
  });

  it('reports open with the closing time', () => {
    expect(describeOpeningStatus('Mo-Fr 09:00-17:00', wednesday(10))).toEqual({
      open: true,
      text: 'Open · Closes 5 PM',
    });
  });

  it('reports closed with the next opening later the same day', () => {
    expect(describeOpeningStatus('Mo-Fr 09:00-17:00', wednesday(7))).toEqual({
      open: false,
      text: 'Closed · Opens 9 AM',
    });
  });

  it('names the weekday when the next opening is not tomorrow', () => {
    expect(describeOpeningStatus('Mo-Fr 09:00-17:00', saturday(12))).toEqual({
      open: false,
      text: 'Closed · Opens Mon 9 AM',
    });
  });

  it('omits the weekday when the next opening is tomorrow', () => {
    expect(describeOpeningStatus('Mo-Su 08:00-22:00', wednesday(23))).toEqual({
      open: false,
      text: 'Closed · Opens 8 AM',
    });
  });

  it('handles multiple ranges in a day', () => {
    const hours = 'Mo-Fr 09:00-12:00,13:00-17:00';
    expect(describeOpeningStatus(hours, wednesday(12, 30))).toEqual({
      open: false,
      text: 'Closed · Opens 1 PM',
    });
    expect(describeOpeningStatus(hours, wednesday(14))).toEqual({
      open: true,
      text: 'Open · Closes 5 PM',
    });
  });

  it('handles overnight ranges that wrap past midnight', () => {
    expect(describeOpeningStatus('Fr 20:00-02:00', saturday(1))).toEqual({
      open: true,
      text: 'Open · Closes 2 AM',
    });
  });

  it('returns unknown for missing or unparseable hours', () => {
    expect(describeOpeningStatus(null, wednesday(10))).toEqual({ open: null, text: null });
    expect(describeOpeningStatus('by appointment', wednesday(10))).toEqual({
      open: null,
      text: null,
    });
  });
});

describe('formatTime12', () => {
  it('always includes minutes and 12-hour meridiem', () => {
    expect(formatTime12(11 * 60)).toBe('11:00 AM');
    expect(formatTime12(21 * 60)).toBe('9:00 PM');
    expect(formatTime12(0)).toBe('12:00 AM');
    expect(formatTime12(12 * 60)).toBe('12:00 PM');
    expect(formatTime12(22 * 60 + 30)).toBe('10:30 PM');
  });
});

describe('formatOpeningHoursRows', () => {
  it('formats a full week Sunday→Saturday like the business-hours card', () => {
    const rows = formatOpeningHoursRows(
      'Su 11:00-21:00; Mo-Th 10:00-21:00; Fr 10:00-22:00; Sa 10:30-22:00',
      saturday(12),
    );
    expect(rows).toEqual([
      { day: 'Sunday', hours: '11:00 AM - 9:00 PM', isToday: false },
      { day: 'Monday', hours: '10:00 AM - 9:00 PM', isToday: false },
      { day: 'Tuesday', hours: '10:00 AM - 9:00 PM', isToday: false },
      { day: 'Wednesday', hours: '10:00 AM - 9:00 PM', isToday: false },
      { day: 'Thursday', hours: '10:00 AM - 9:00 PM', isToday: false },
      { day: 'Friday', hours: '10:00 AM - 10:00 PM', isToday: false },
      { day: 'Saturday', hours: '10:30 AM - 10:00 PM', isToday: true },
    ]);
  });

  it('marks unlisted days as Closed and handles 24/7', () => {
    const rows = formatOpeningHoursRows('Mo-Fr 09:00-17:00', wednesday(10));
    expect(rows?.find((r) => r.day === 'Sunday')?.hours).toBe('Closed');
    expect(rows?.find((r) => r.day === 'Saturday')?.hours).toBe('Closed');
    expect(rows?.find((r) => r.day === 'Wednesday')?.hours).toBe('9:00 AM - 5:00 PM');
    expect(formatOpeningHoursRows('24/7')?.every((r) => r.hours === 'Open 24 hours')).toBe(true);
  });

  it('returns null for missing or unparseable hours', () => {
    expect(formatOpeningHoursRows(null)).toBeNull();
    expect(formatOpeningHoursRows('by appointment')).toBeNull();
  });
});

describe('openingHoursToOsm + needsOpeningHoursUpdate', () => {
  it('normalizes arbitrary day order into canonical grouped OSM syntax', () => {
    expect(
      openingHoursToOsm('Su 11:00-21:00; Mo-Th 10:00-21:00; Fr 10:00-22:00; Sa 10:30-22:00'),
    ).toBe('Mo-Th 10:00-21:00; Fr 10:00-22:00; Sa 10:30-22:00; Su 11:00-21:00');
    expect(openingHoursToOsm('Mo-Su 00:00-24:00')).toBe('24/7');
    expect(openingHoursToOsm('24/7')).toBe('24/7');
    expect(openingHoursToOsm('nonsense')).toBeNull();
  });

  it('flags missing or mismatched OSM hours, but not equivalent syntax', () => {
    expect(needsOpeningHoursUpdate(null, 'Mo-Fr 09:00-17:00')).toBe(true);
    expect(needsOpeningHoursUpdate('', 'Mo-Fr 09:00-17:00')).toBe(true);
    expect(needsOpeningHoursUpdate('by appointment', 'Mo-Fr 09:00-17:00')).toBe(true);
    expect(needsOpeningHoursUpdate('Mo-Fr 09:00-17:00', 'Mo-Fr 09:00-17:00')).toBe(false);
    expect(
      needsOpeningHoursUpdate('Mo-Tu 09:00-17:00; We-Fr 09:00-17:00', 'Mo-Fr 09:00-17:00'),
    ).toBe(false);
    expect(needsOpeningHoursUpdate('Mo-Fr 09:00-17:00', 'Mo-Fr 10:00-18:00')).toBe(true);
    expect(needsOpeningHoursUpdate('Mo-Fr 09:00-17:00', 'not parseable')).toBe(false);
  });
});
