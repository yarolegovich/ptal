export function defaultSlots() {
  return [
    {
      id: 'user-primary',
      port: 18101,
      email: 'alice@example.test',
      role: 'standard',
      seeded: false,
      faultInjected: false,
      viewport: 'iphone-15',
      journey: 'Add a mug, capture the stale cart count, then open the lift-cta fix.',
    },
    {
      id: 'chaos-network',
      port: 18102,
      email: 'chaos@example.test',
      role: 'standard',
      seeded: false,
      faultInjected: true,
      viewport: 'iphone-15',
      journey: 'Checkout once under fail-next POST /api/checkout html-502.',
    },
    {
      id: 'iphone-se',
      port: 18103,
      email: 'se@example.test',
      role: 'standard',
      seeded: false,
      faultInjected: false,
      viewport: 'iphone-se',
      journey: 'Compare the catalog with the lift-cta fix on a 375px viewport.',
    },
  ];
}
