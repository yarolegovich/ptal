export default {
  name: 'buggy-api',
  target: {
    kind: 'api',
    backend: {
      url: 'http://127.0.0.1:18190',
      health: '/healthz',
      cmd: 'node server.mjs',
      logFile: 'server.log',
    },
  },
  smoke: { cmd: 'curl -sf http://127.0.0.1:18190/healthz' },
  proxy: {
    apiPrefixes: ['/'],
    healthPaths: ['/healthz'],
    writeMethods: ['POST', 'PUT', 'PATCH', 'DELETE'],
  },
  slots: [
    {
      id: 'buyer-a',
      port: 8111,
      role: 'buyer',
      faultInjected: false,
      journey: 'Create and list orders, test malformed payloads and concurrent POST races.',
    },
    {
      id: 'buyer-b',
      port: 8112,
      role: 'buyer',
      faultInjected: false,
      journey: 'Verify cross-user isolation against buyer-a orders.',
    },
    {
      id: 'chaos-api',
      port: 8198,
      role: 'buyer',
      faultInjected: true,
      journey: 'Exercise retries under flaky, write-500, and seeded backend restarts.',
    },
  ],
  docs: {
    journeys: './.ptal/journeys.md',
    byDesign: './.ptal/by-design.md',
  },
};
