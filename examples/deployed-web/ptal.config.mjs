// Direct mode: targets a deployed URL with no local fault-injection proxy.
// Drive each slot directly in Playwright with its own BrowserContext (and
// optional storageState for auth). This sample points at a public read-only
// page.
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
      // storageState: './.ptal/auth/user-a.json',
      journey: 'Open the deployed site as account A.',
    },
    {
      id: 'user-b',
      // storageState: './.ptal/auth/user-b.json',
      journey: 'Open the deployed site as account B.',
    },
  ],
};
