export default {
  name: 'rn-splittab',
  workDir: './.ptal/runs',
  target: {
    backend: {
      cmd: 'node server.mjs',
      url: 'http://127.0.0.1:18090',
      health: '/healthz',
      env: { PORT: '18090' },
      logFile: 'server.log',
    },
    frontend: {
      mode: 'proxy',
      cmd: 'npm run dev',
      url: 'http://127.0.0.1:5174',
      health: '/',
      logFile: 'frontend.log',
    },
  },
  proxy: {
    controlPort: 18200,
    apiPrefixes: ['/api/'],
    healthPaths: ['/healthz'],
    writeMethods: ['POST', 'PUT', 'PATCH', 'DELETE'],
    bootstrapStorage: (slot) => ({
      'splittab.userEmail': slot.email || 'alice@example.test',
      'splittab.userName': slot.name || 'Alice',
    }),
  },
  slots: './.ptal/personas.mjs',
  docs: {
    journeys: './.ptal/journeys.md',
    byDesign: './.ptal/by-design.md',
    brandRubric: './.ptal/brand-rubric.md',
  },
};
