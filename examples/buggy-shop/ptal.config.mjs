export default {
  name: 'buggy-shop',
  workDir: './.ptal/runs',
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
    apiPrefixes: ['/api/'],
    healthPaths: ['/healthz'],
    authPaths: ['/api/auth'],
    writeMethods: ['POST', 'PUT', 'PATCH', 'DELETE'],
  },
  slots: './.ptal/personas.mjs',
  docs: {
    journeys: './.ptal/journeys.md',
    byDesign: './.ptal/by-design.md',
  },
};
