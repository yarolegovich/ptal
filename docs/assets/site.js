(() => {
  const root = document.documentElement;
  const STORAGE_KEY = 'ptal.theme';

  // 1. Active nav state
  const raw = (location.pathname.split('/').pop() || 'index.html').trim();
  const page = raw === '' || raw === '/' ? 'index.html' : raw;
  document.querySelectorAll('.nav a[data-nav]').forEach((link) => {
    if (link.getAttribute('data-nav') === page) {
      link.setAttribute('aria-current', 'page');
    }
  });

  // 2. Light / Dark theme toggle (synced with ptal.theme)
  const toggleBtn = document.getElementById('theme-toggle');
  const prefersDark = () =>
    window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;

  function applyTheme(mode, persist) {
    const resolved = mode === 'dark' ? 'dark' : 'light';
    root.setAttribute('data-theme', resolved);
    if (toggleBtn) {
      toggleBtn.textContent = resolved === 'dark' ? 'Light' : 'Dark';
      toggleBtn.setAttribute('aria-pressed', String(resolved === 'dark'));
    }
    if (persist) {
      try { localStorage.setItem(STORAGE_KEY, resolved); } catch {}
    }
  }

  let saved = '';
  try { saved = localStorage.getItem(STORAGE_KEY) || ''; } catch {}
  if (saved === 'light' || saved === 'dark') {
    applyTheme(saved, false);
  } else if (toggleBtn) {
    const initial = prefersDark() ? 'dark' : 'light';
    toggleBtn.textContent = initial === 'dark' ? 'Light' : 'Dark';
    toggleBtn.setAttribute('aria-pressed', String(initial === 'dark'));
  }

  if (toggleBtn) {
    toggleBtn.addEventListener('click', () => {
      const current = root.getAttribute('data-theme') || (prefersDark() ? 'dark' : 'light');
      applyTheme(current === 'dark' ? 'light' : 'dark', true);
    });
  }

  // 3. Copy buttons for all <pre> blocks and [data-copy] triggers
  async function copyText(text, btn) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    const prev = btn.textContent;
    btn.textContent = 'Copied';
    btn.setAttribute('data-copied', 'true');
    setTimeout(() => {
      btn.textContent = prev;
      btn.removeAttribute('data-copied');
    }, 1500);
  }

  document.querySelectorAll('pre').forEach((pre) => {
    if (pre.parentElement && pre.parentElement.classList.contains('code-block')) return;
    const wrap = document.createElement('div');
    wrap.className = 'code-block';
    pre.parentNode.insertBefore(wrap, pre);
    wrap.appendChild(pre);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'copy-btn';
    btn.textContent = 'Copy';
    btn.addEventListener('click', () => copyText(pre.innerText.trim(), btn));
    wrap.appendChild(btn);
  });

  document.querySelectorAll('[data-copy]').forEach((btn) => {
    btn.addEventListener('click', () => copyText(btn.getAttribute('data-copy') || '', btn));
  });

  // 4. Interactive Hero Specimen tabs
  const tabs = document.querySelectorAll('.spec-tab[data-spec]');
  if (tabs.length) {
    tabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        const target = tab.getAttribute('data-spec');
        tabs.forEach((t) => t.setAttribute('aria-selected', String(t === tab)));
        document.querySelectorAll('.specimen-panel').forEach((panel) => {
          panel.hidden = panel.getAttribute('data-panel') !== target;
        });
      });
    });
  }

  // 5. Embedded Monograph Cinema controls (docs/index.html)
  const cinemaFrame = document.getElementById('ptal-cinema');
  if (cinemaFrame) {
    const actBtns = document.querySelectorAll('.cinema-act[data-act]');
    const playBtn = document.getElementById('cinema-play');
    const replayBtn = document.getElementById('cinema-replay');
    let playing = !(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

    const post = (msg) => {
      try { cinemaFrame.contentWindow.postMessage(msg, '*'); } catch {}
    };

    if (playBtn) {
      playBtn.textContent = playing ? 'Pause' : 'Play';
      playBtn.addEventListener('click', () => {
        playing = !playing;
        playBtn.textContent = playing ? 'Pause' : 'Play';
        post({ type: playing ? 'play' : 'pause' });
      });
    }

    if (replayBtn) {
      replayBtn.addEventListener('click', () => {
        playing = true;
        if (playBtn) playBtn.textContent = 'Pause';
        post({ type: 'seek', t: 0, play: true });
      });
    }

    actBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const act = Number(btn.getAttribute('data-act'));
        playing = true;
        if (playBtn) playBtn.textContent = 'Pause';
        actBtns.forEach((b) => b.classList.toggle('is-active', b === btn));
        post({ type: 'act', act });
      });
    });

    window.addEventListener('message', (ev) => {
      if (ev.data && ev.data.type === 'ptal-cinema-act') {
        actBtns.forEach((b) => {
          b.classList.toggle('is-active', Number(b.getAttribute('data-act')) === ev.data.act);
        });
      }
    });
  }
})();
