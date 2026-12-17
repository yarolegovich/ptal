// Direct mode: one Playwright context per slot, no fault-injection proxy.
// Auth for a real app is a Playwright storageState file on the slot
// (cookies + localStorage). This sample points at a public read-only page and
// uses anonymous contexts.
//
// A slot with faultInjected: true applies presets and fail-next in the browser,
// including cross-origin APIs such as https://api.example. The proxy is not used.
//
// Do not run writes against production. Point target.url at staging unless you
// intend to modify real data, and prefer read-only journeys.

export default {
  name: 'deployed-web',
  target: {
    url: 'https://example.com',
  },
  slots: [
    {
      id: 'user-a',
      // storageState: './.autoqa/auth/user-a.json',
      journey: 'Open the deployed site as account A.',
    },
    {
      id: 'user-b',
      // storageState: './.autoqa/auth/user-b.json',
      journey: 'Open the deployed site as account B.',
    },
  ],
  driver: {
    viewport: 'desktop-1440',
    locale: 'en-US',
    colorScheme: 'light',
  },
};
