export default {
  name: 'buggy-shop',
  workDir: './.autoqa/runs',
  target: {
    backend: {
      cmd: 'node server.mjs',
      url: 'http://127.0.0.1:18080',
      health: '/healthz',
      env: { PORT: '18080' },
      logFile: 'server.log',
    },
    frontend: {
      mode: 'static',
      dir: './public',
    },
  },
  proxy: {
    controlPort: 18100,
    driverBasePort: 19701,
    apiPrefixes: ['/api/'],
    healthPaths: ['/healthz'],
    authPaths: ['/api/auth'],
    writeMethods: ['POST', 'PUT', 'PATCH', 'DELETE'],
  },
  driver: {
    viewport: 'iphone-15',
    locale: 'en-US',
    colorScheme: 'light',
    autoAuditOnShot: true,
    dedupThreshold: 0.98,
  },
  slots: './.autoqa/personas.mjs',
  docs: {
    journeys: './.autoqa/journeys.md',
    byDesign: './.autoqa/by-design.md',
  },
};
