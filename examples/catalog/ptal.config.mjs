// Example app for `ptal discover`. The frontend is a static site.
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
  slots: './.ptal/personas.mjs',
  docs: {
    journeys: './.ptal/journeys.md',
    byDesign: './.ptal/by-design.md',
    brandRubric: './.ptal/brand-rubric.md',
  },
};
