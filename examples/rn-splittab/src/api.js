export function currentUser() {
  try {
    const email = window.localStorage.getItem('splittab.userEmail') || 'alice@example.test';
    const name = window.localStorage.getItem('splittab.userName') || 'Alice';
    return { email, name };
  } catch {
    return { email: 'alice@example.test', name: 'Alice' };
  }
}

function authHeaders() {
  const { email } = currentUser();
  return {
    'Content-Type': 'application/json',
    'X-User-Email': email,
  };
}

export async function fetchState() {
  const res = await fetch('/api/state', { headers: authHeaders() });
  if (!res.ok) {
    throw new Error(`Could not load group (${res.status}).`);
  }
  return res.json();
}

export async function createExpense({ title, amount, category }) {
  const { email } = currentUser();
  const res = await fetch('/api/expenses', {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ title, amount, category, paidBy: email }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error?.message || `Failed to save expense (${res.status}).`);
  }
  return data;
}

export async function removeExpense(id) {
  const res = await fetch(`/api/expenses/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error?.message || `Failed to delete expense (${res.status}).`);
  }
  return data;
}

export async function settleTransfer({ from, to, amount }) {
  const res = await fetch('/api/settle', {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ from, to, amount }),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error?.message || 'Settlement failed.');
  }
  return data;
}

export async function sendInvite({ email, name }) {
  const res = await fetch('/api/invites', {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ email, name }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error?.message || `Invite failed (${res.status}).`);
  }
  return data;
}

export async function acceptInvite(id) {
  const res = await fetch(`/api/invites/${encodeURIComponent(id)}/accept`, {
    method: 'POST',
    headers: authHeaders(),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error?.message || `Could not accept invite (${res.status}).`);
  }
  return data;
}

export async function resetDemoData() {
  const res = await fetch('/api/reset', {
    method: 'POST',
    headers: authHeaders(),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error?.message || `Reset failed (${res.status}).`);
  }
  return data;
}
