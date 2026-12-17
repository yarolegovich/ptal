// Example app for `autoqa discover`. The frontend is a static site.
// Discover crawls it with GET only and does not submit the write forms.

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
  slots: './.autoqa/personas.mjs',
  docs: {
    journeys: './.autoqa/journeys.md',
    byDesign: './.autoqa/by-design.md',
    brandRubric: './.autoqa/brand-rubric.md',
  },
};
