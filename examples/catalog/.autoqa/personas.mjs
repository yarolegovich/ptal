export function defaultSlots() {
  return [
    {
      id: 'guest',
      port: 8101,
      email: 'guest@example.test',
      role: 'guest',
      seeded: false,
      faultInjected: false,
      journey: 'Browse the catalog without saving.',
    },
    {
      id: 'member',
      port: 8102,
      email: 'member@example.test',
      role: 'member',
      seeded: true,
      faultInjected: false,
      journey: 'Sign in, create an item, and edit it.',
    },
    {
      id: 'admin',
      port: 8103,
      email: 'admin@example.test',
      role: 'admin',
      seeded: true,
      faultInjected: false,
      journey: 'Remove items and review members.',
    },
  ];
}
