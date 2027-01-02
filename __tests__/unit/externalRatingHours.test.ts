/**
 * @jest-environment jsdom
 */

import {
  parseRatingMessageFromWebView,
  validateExternalRating,
} from '../../src/services/poi/externalRatings/core';
import { TRIPADVISOR_RATING_JS } from '../../src/services/poi/externalRatings/tripadvisorProvider';
import { YELP_RATING_JS } from '../../src/services/poi/externalRatings/yelpProvider';

function runCollector(script: string, bodyHtml: string, title = ''): Record<string, unknown> {
  document.head.innerHTML = `<title>${title}</title>`;
  document.body.innerHTML = bodyHtml;
  let posted: string | null = null;
  (
    window as unknown as { ReactNativeWebView: { postMessage: (m: string) => void } }
  ).ReactNativeWebView = {
    postMessage: (message: string) => {
      posted = message;
    },
  };
  const realSetTimeout = global.setTimeout;
  (global as unknown as { setTimeout: (fn: () => void) => number }).setTimeout = (
    fn: () => void,
  ) => {
    fn();
    return 0;
  };
  try {
    new Function(script)();
  } finally {
    global.setTimeout = realSetTimeout;
  }
  expect(posted).not.toBeNull();
  return JSON.parse(posted as unknown as string) as Record<string, unknown>;
}

const TA_JSON_LD = `<script type="application/ld+json">${JSON.stringify({
  '@type': 'Restaurant',
  name: 'Caldapizza',
  aggregateRating: { ratingValue: 4.4, reviewCount: 47 },
  openingHoursSpecification: [
    { dayOfWeek: ['Sunday'], opens: '11:00 AM', closes: '9:00 PM' },
    {
      dayOfWeek: ['Monday', 'Tuesday', 'Wednesday', 'Thursday'],
      opens: '10:00 AM',
      closes: '9:00 PM',
    },
    { dayOfWeek: ['Friday'], opens: '10:00 AM', closes: '10:00 PM' },
    { dayOfWeek: ['Saturday'], opens: '10:30 AM', closes: '10:00 PM' },
  ],
})}</script>`;

describe('external rating collectors also extract business hours', () => {
  it('TripAdvisor: reads openingHoursSpecification from JSON-LD', () => {
    const msg = runCollector(TRIPADVISOR_RATING_JS, TA_JSON_LD, 'Caldapizza');
    const raw = parseRatingMessageFromWebView(JSON.stringify(msg), 'tripadvisor');
    expect(raw?.hours).toBe(
      'Su 11:00-21:00; Mo 10:00-21:00; Tu 10:00-21:00; We 10:00-21:00; Th 10:00-21:00; Fr 10:00-22:00; Sa 10:30-22:00',
    );
    const summary = validateExternalRating(
      raw!,
      'https://www.tripadvisor.com/Restaurant_Review-x',
      'tripadvisor',
    );
    expect(summary?.hours).toBe(
      'Mo-Th 10:00-21:00; Fr 10:00-22:00; Sa 10:30-22:00; Su 11:00-21:00',
    );
  });

  it('TripAdvisor: falls back to the visible Opening hours rows', () => {
    const jsonLd = `<script type="application/ld+json">${JSON.stringify({
      '@type': 'Restaurant',
      name: 'Caldapizza',
      aggregateRating: { ratingValue: 4.4, reviewCount: 47 },
    })}</script>`;
    const rows = [
      ['Sunday', '11:00 AM - 9:00 PM'],
      ['Monday', '10:00 AM - 9:00 PM'],
      ['Tuesday', '10:00 AM - 9:00 PM'],
      ['Wednesday', '10:00 AM - 9:00 PM'],
      ['Thursday', '10:00 AM - 9:00 PM'],
      ['Friday', '10:00 AM - 10:00 PM'],
      ['Saturday', '10:30 AM - 10:00 PM'],
    ]
      .map(([day, hours]) => `<div><span>${day}</span><span>${hours}</span></div>`)
      .join('');
    const msg = runCollector(
      TRIPADVISOR_RATING_JS,
      `${jsonLd}<section><div>Opening hours</div>${rows}</section>`,
      'Caldapizza',
    );
    const raw = parseRatingMessageFromWebView(JSON.stringify(msg), 'tripadvisor');
    const summary = validateExternalRating(
      raw!,
      'https://www.tripadvisor.com/Restaurant_Review-x',
      'tripadvisor',
    );
    expect(summary?.hours).toBe(
      'Mo-Th 10:00-21:00; Fr 10:00-22:00; Sa 10:30-22:00; Su 11:00-21:00',
    );
  });

  it('Yelp: reads openingHoursSpecification and handles 12h/24h opens-closes', () => {
    const html = `<script type="application/ld+json">${JSON.stringify({
      '@type': 'Restaurant',
      name: 'Caldapizza',
      address: { streetAddress: '2890 Hempstead Tpke', addressLocality: 'Levittown' },
      aggregateRating: { ratingValue: 4.5, reviewCount: 88 },
      openingHoursSpecification: [
        { dayOfWeek: 'https://schema.org/Monday', opens: '10:00', closes: '21:00' },
        { dayOfWeek: ['Tuesday', 'Wednesday', 'Thursday'], opens: '10:00', closes: '21:00' },
        { dayOfWeek: 'Friday', opens: '10:00', closes: '22:00' },
        { dayOfWeek: 'Saturday', opens: '10:00', closes: '22:00' },
        { dayOfWeek: 'Sunday', opens: '11:00', closes: '21:00' },
      ],
    })}</script>`;
    const msg = runCollector(YELP_RATING_JS, html, 'Caldapizza - Levittown');
    const raw = parseRatingMessageFromWebView(JSON.stringify(msg), 'yelp');
    const summary = validateExternalRating(
      raw!,
      'https://www.yelp.com/biz/caldapizza-levittown',
      'yelp',
    );
    expect(summary?.hours).toBe('Mo-Th 10:00-21:00; Fr-Sa 10:00-22:00; Su 11:00-21:00');
  });
});
