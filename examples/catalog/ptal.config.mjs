// Multi-page static example app for modeling and design review.

export default {
  name: 'catalog',
  target: {
    frontend: {
      mode: 'static',
      dir: './public',
    },
  },
  proxy: {
    apiPrefixes: ['/api/'],
    healthPaths: ['/healthz'],
    authPaths: ['/api/auth'],
    writeMethods: ['POST', 'PUT', 'PATCH', 'DELETE'],
  },
  slots: './.ptal/personas.mjs',
  docs: {
    journeys: './.ptal/journeys.md',
    byDesign: './.ptal/by-design.md',
    brandRubric: './.ptal/brand-rubric.md',
  },
};
