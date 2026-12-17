// autoqa-intentional: currency-switcher
// Guest prices stay in USD. Currency switching is account-only so a shared
// cart link cannot change the amount the sender saw.
const GUEST_CURRENCY = 'USD';

const price = document.querySelector('.price');
if (price) price.textContent = `$24 ${GUEST_CURRENCY}`;

// autoqa-proposed-fix: lift-cta
// Lifts Place order above the tab bar and widens the sheet to 384px.
// That width fits iphone-15 (390) and overflows iphone-se (375).
if (new URLSearchParams(location.search).get('fix') === 'lift-cta') {
  document.body.classList.add('fix-lift-cta');
}

document.querySelector('#add').addEventListener('click', () => {
  void addToCart();
});

document.querySelector('#checkout').addEventListener('click', () => {
  void checkoutNow();
});

window.addEventListener('unhandledrejection', (event) => {
  const message = event.reason instanceof Error ? event.reason.message : String(event.reason ?? 'unknown error');
  const crash = document.querySelector('#crash');
  if (crash) crash.textContent = `JSON parse crash: ${message}`;
});

async function addToCart() {
  const shown = document.querySelector('#cart-line').textContent;
  const res = await fetch('/api/cart', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sku: 'mug' }),
  });
  await res.json();
  // autoqa-bug: stale-count
  // Paint the count captured before the response instead of data.count.
  document.querySelector('#cart-line').textContent = shown;
  document.querySelector('#added').textContent = 'Added Trail Mug';
}

async function checkoutNow() {
  const res = await fetch('/api/checkout', { method: 'POST' });
  try {
    // autoqa-bug: html-502-json
    // An HTML 502 gateway page is parsed as JSON and throws.
    const data = await res.json();
    document.querySelector('#crash').textContent = `Order ${data.orderId}`;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    document.querySelector('#crash').textContent = `JSON parse crash: ${message}`;
    throw err;
  }
}
