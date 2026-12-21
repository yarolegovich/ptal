export default {
  name: 'buggy-cli',
  target: {
    kind: 'cli',
  },
  slots: [
    {
      id: 'cli-owner',
      role: 'owner',
      faultInjected: false,
      journey: 'Exercise help, set/get/list, unknown commands, and exit codes in an isolated temp HOME.',
    },
    {
      id: 'cli-stress',
      role: 'peer',
      faultInjected: false,
      journey: 'Test concurrent set races and watch SIGINT cleanup in an isolated temp HOME.',
    },
  ],
  docs: {
    journeys: './.ptal/journeys.md',
    byDesign: './.ptal/by-design.md',
  },
};
