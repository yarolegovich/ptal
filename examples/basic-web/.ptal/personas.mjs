export function defaultSlots() {
  return [
    {
      id: 'user-primary',
      port: 8101,
      email: 'alice@example.test',
      role: 'standard',
      seeded: false,
      faultInjected: false,
      journey: 'Sign up / first-run onboarding, create and edit core items, verify persistence.',
    },
    {
      id: 'user-power',
      port: 8102,
      email: 'bob@example.test',
      role: 'admin',
      seeded: true,
      faultInjected: false,
      journey: 'Search, filtering, pagination, edge-case inputs, settings, and deletion.',
    },
    {
      id: 'chaos-network',
      port: 8199,
      email: 'chaos@example.test',
      role: 'standard',
      seeded: true,
      faultInjected: true,
      journey: 'Multi-phase fault resilience (flaky -> write-500 -> html-502 -> offline -> off).',
    },
  ];
}
