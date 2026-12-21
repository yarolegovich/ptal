export function defaultSlots() {
  return [
    {
      id: 'alice',
      name: 'Alice',
      port: 18201,
      email: 'alice@example.test',
      role: 'admin',
      seeded: true,
      faultInjected: false,
      journey: 'Add an expense, verify totals/balances update, delete an expense, and invite a member.',
    },
    {
      id: 'bob',
      name: 'Bob',
      port: 18202,
      email: 'bob@example.test',
      role: 'member',
      seeded: true,
      faultInjected: false,
      journey: 'Observe expenses added by Alice, check that Alice-paid expenses cannot be deleted, and test settling up.',
    },
    {
      id: 'chaos',
      name: 'Carol',
      port: 18203,
      email: 'carol@example.test',
      role: 'member',
      seeded: true,
      faultInjected: true,
      journey: 'Exercise add-expense, settle-up, and invite under write-500, html-502, and offline -> off.',
    },
    {
      id: 'iphone-se',
      name: 'Alice',
      port: 18204,
      email: 'alice@example.test',
      role: 'admin',
      seeded: true,
      faultInjected: false,
      journey: 'Inspect header wrapping, FAB overlap at the bottom of the list, tap targets, and modal layout on 375px.',
    },
  ];
}
