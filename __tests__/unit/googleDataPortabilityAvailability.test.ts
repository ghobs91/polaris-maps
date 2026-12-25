import {
  GOOGLE_DATA_PORTABILITY_COUNTRIES,
  getCountryCodeForTimeZone,
  getLocaleRegionCode,
  isGoogleDataPortabilityAvailable,
  resolveGoogleDataPortabilityAvailability,
} from '../../src/services/googleImport/dataPortabilityAvailability';

describe('Google Data Portability country availability', () => {
  it('lists the supported countries', () => {
    expect(Object.keys(GOOGLE_DATA_PORTABILITY_COUNTRIES).sort()).toEqual(
      [
        'AT',
        'BE',
        'BG',
        'CH',
        'CY',
        'CZ',
        'DE',
        'DK',
        'EE',
        'ES',
        'FI',
        'FR',
        'GB',
        'GR',
        'HR',
        'HU',
        'IE',
        'IT',
        'LT',
        'LU',
        'LV',
        'MT',
        'NL',
        'PL',
        'PT',
        'RO',
        'SE',
        'SI',
        'SK',
      ].sort(),
    );
  });

  it('parses region subtags from locales', () => {
    expect(getLocaleRegionCode('en-GB')).toBe('GB');
    expect(getLocaleRegionCode('de_DE')).toBe('DE');
    expect(getLocaleRegionCode('zh-Hant-TW')).toBe('TW');
    expect(getLocaleRegionCode('en-US-u-ca-gregory')).toBe('US');
    expect(getLocaleRegionCode('fr')).toBeNull();
    expect(getLocaleRegionCode(undefined)).toBeNull();
  });

  it('maps eligible time zones and ignores unsupported ones', () => {
    expect(getCountryCodeForTimeZone('Europe/London')).toBe('GB');
    expect(getCountryCodeForTimeZone('Europe/Berlin')).toBe('DE');
    expect(getCountryCodeForTimeZone('Asia/Nicosia')).toBe('CY');
    expect(getCountryCodeForTimeZone('America/New_York')).toBeNull();
    expect(getCountryCodeForTimeZone('Europe/Moscow')).toBeNull();
  });

  it('prefers a real time zone over the device locale', () => {
    expect(
      resolveGoogleDataPortabilityAvailability({ locale: 'en-US', timeZone: 'Europe/Paris' }),
    ).toMatchObject({
      available: true,
      countryCode: 'FR',
      countryName: 'France',
      source: 'timezone',
    });

    // A user travelling outside the supported region should not see the option
    // merely because their home locale is eligible.
    expect(
      resolveGoogleDataPortabilityAvailability({ locale: 'de-DE', timeZone: 'America/New_York' }),
    ).toMatchObject({ available: false, countryCode: null, source: 'timezone' });
  });

  it('falls back to locale when the device time zone is missing or UTC-like', () => {
    expect(
      resolveGoogleDataPortabilityAvailability({ locale: 'it-IT', timeZone: 'UTC' }),
    ).toMatchObject({ available: true, countryCode: 'IT', source: 'locale' });
    expect(isGoogleDataPortabilityAvailable({ locale: 'en_US', timeZone: '' })).toBe(false);
    expect(isGoogleDataPortabilityAvailable({ locale: 'en-AU' })).toBe(false);
  });
});
