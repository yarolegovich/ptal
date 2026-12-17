(() => {
  const path = (location.pathname.split('/').pop() || 'index.html').replace(/^\s+|\s+$/g, '');
  const page = path === '' || path === '/' ? 'index.html' : path;
  document.querySelectorAll('.nav a[data-nav]').forEach((link) => {
    if (link.getAttribute('data-nav') === page) {
      link.setAttribute('aria-current', 'page');
    }
  });
})();
