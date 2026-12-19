export default {
  name: 'buggy-cli',
  target: {
    kind: 'cli',
    binDir: './bin',
    stubBrowser: true,
  },
  smoke: { cmd: 'buggy-cli --version' },
  slots: [
    {
      id: 'cli-owner',
      role: 'owner',
      faultInjected: false,
      journey: 'Exercise help, set/get/list, unknown commands, and exit codes.',
    },
    {
      id: 'cli-stress',
      role: 'peer',
      faultInjected: false,
      journey: 'Test concurrent set races (`drive race`) and watch SIGINT cleanup (`drive pty`).',
    },
  ],
  docs: {
    journeys: './.ptal/journeys.md',
    byDesign: './.ptal/by-design.md',
  },
};
