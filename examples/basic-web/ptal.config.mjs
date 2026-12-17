export default {
  name: 'basic-web',
  target: {
    // Attach to an already-running API server, or set `cmd` to let PTAL launch it:
    backend: {
      url: 'http://127.0.0.1:8080',
      health: '/healthz',
      // cmd: 'npm run dev:api',
      logFile: 'server.log',
    },
    // Works with either a live dev server (Vite/Next/Expo) OR a static dist folder:
    frontend: {
      mode: 'proxy', // switch to 'static' with dir: './dist' for production bundles
      url: 'http://127.0.0.1:5173',
      // cmd: 'npm run dev',
    },
  },
  proxy: {
    apiPrefixes: ['/api/', '/v1/'],
    healthPaths: ['/healthz', '/health'],
    authPaths: ['/api/auth', '/v1/auth'],
    writeMethods: ['POST', 'PUT', 'PATCH', 'DELETE'],
    errorEnvelope: (status, code, message) => ({ error: { code, message } }),
    bootstrapStorage: {
      // Seed per-slot localStorage keys automatically before the app boots.
      'app.apiBaseUrl': '{{slot.origin}}',
      'app.testSlot': '{{slot.id}}',
    },
  },
  driver: {
    viewport: 'iphone-15', // 'iphone-se' | 'iphone-15' | 'pixel-8' | 'desktop-1440' | 'WxH'
    locale: 'en-US',
    colorScheme: 'light',
    autoAuditOnShot: true,
    dedupThreshold: 0.98,
  },
  // `npx ptal start --quick` switches to the 3-minute quick preset.
  budget: {
    preset: 'deep',
  },
  slots: './.ptal/personas.mjs',
  docs: {
    journeys: './.ptal/journeys.md',
    byDesign: './.ptal/by-design.md',
    brandRubric: './.ptal/brand-rubric.md',
  },
};
