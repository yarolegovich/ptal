#!/usr/bin/env node
/**
 * Shared in-memory API server for the SplitTab React Native example.
 * Listens on 127.0.0.1:18090 (or PORT) and shares state across all PTAL slots.
 */

import http from 'node:http';

const PORT = Number(process.env.PORT || 18090);

function initialState() {
  return {
    group: {
      name: 'Lisbon Weekend Trip',
      currency: 'USD',
    },
    members: [
      { email: 'alice@example.test', name: 'Alice', role: 'admin' },
      { email: 'bob@example.test', name: 'Bob', role: 'member' },
      { email: 'carol@example.test', name: 'Carol', role: 'member' },
    ],
    invites: [],
    expenses: [
      {
        id: 'exp-1',
        title: 'Airport taxi',
        amount: 42,
        paidBy: 'alice@example.test',
        paidByName: 'Alice',
        category: 'Transport',
        createdAt: '2026-12-15T10:15:00Z',
      },
      {
        id: 'exp-2',
        title: 'Pastéis de Belém & coffee',
        amount: 18.6,
        paidBy: 'bob@example.test',
        paidByName: 'Bob',
        category: 'Food',
        createdAt: '2026-12-15T11:40:00Z',
      },
      {
        id: 'exp-3',
        title: 'Airbnb two nights',
        amount: 360,
        paidBy: 'alice@example.test',
        paidByName: 'Alice',
        category: 'Stay',
        createdAt: '2026-12-15T14:00:00Z',
      },
      {
        id: 'exp-4',
        title: 'Tram 28 day passes',
        amount: 33,
        paidBy: 'carol@example.test',
        paidByName: 'Carol',
        category: 'Transport',
        createdAt: '2026-12-16T09:10:00Z',
      },
      {
        id: 'exp-5',
        title: 'Time Out Market dinner',
        amount: 96.3,
        paidBy: 'bob@example.test',
        paidByName: 'Bob',
        category: 'Food',
        createdAt: '2026-12-16T20:25:00Z',
      },
    ],
    settlements: [],
    nextId: 6,
    nextInviteId: 1,
  };
}

let state = initialState();

function round2(n) {
  return Math.round(n * 100) / 100;
}

function computeSummary() {
  const memberCount = state.members.length || 1;
  const total = round2(state.expenses.reduce((sum, e) => sum + Number(e.amount || 0), 0));
  const share = total / memberCount;

  const net = new Map();
  for (const m of state.members) net.set(m.email, -share);
  for (const e of state.expenses) {
    net.set(e.paidBy, (net.get(e.paidBy) || 0) + Number(e.amount || 0));
  }
  for (const s of state.settlements) {
    net.set(s.from, (net.get(s.from) || 0) + Number(s.amount || 0));
    net.set(s.to, (net.get(s.to) || 0) - Number(s.amount || 0));
  }

  const balances = state.members.map((m) => ({
    email: m.email,
    name: m.name,
    net: round2(net.get(m.email) || 0),
  }));

  const debtors = balances.filter((b) => b.net < -0.01).map((b) => ({ ...b, amt: -b.net }));
  const creditors = balances.filter((b) => b.net > 0.01).map((b) => ({ ...b, amt: b.net }));
  const transfers = [];
  let i = 0;
  let j = 0;
  while (i < debtors.length && j < creditors.length) {
    const pay = round2(Math.min(debtors[i].amt, creditors[j].amt));
    if (pay > 0) {
      transfers.push({
        from: debtors[i].email,
        fromName: debtors[i].name,
        to: creditors[j].email,
        toName: creditors[j].name,
        amount: pay,
      });
    }
    debtors[i].amt = round2(debtors[i].amt - pay);
    creditors[j].amt = round2(creditors[j].amt - pay);
    if (debtors[i].amt <= 0.01) i += 1;
    if (creditors[j].amt <= 0.01) j += 1;
  }

  return {
    group: state.group,
    members: state.members,
    invites: state.invites,
    expenses: state.expenses,
    settlements: state.settlements,
    total,
    perPerson: round2(share),
    balances,
    transfers,
  };
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  const { pathname } = url;
  const method = (req.method || 'GET').toUpperCase();

  try {
    if (method === 'GET' && (pathname === '/healthz' || pathname === '/health')) {
      return sendJson(res, 200, { ok: true, service: 'rn-splittab' });
    }

    if (method === 'GET' && pathname === '/api/state') {
      return sendJson(res, 200, computeSummary());
    }

    if (method === 'POST' && pathname === '/api/expenses') {
      const body = await readJsonBody(req);
      const title = String(body.title || '').trim();
      const amount = Number(body.amount);
      if (!title) return sendJson(res, 400, { error: { code: 'INVALID_TITLE', message: 'Title is required.' } });
      if (!Number.isFinite(amount) || amount <= 0) {
        return sendJson(res, 400, { error: { code: 'INVALID_AMOUNT', message: 'Amount must be greater than zero.' } });
      }
      const actor = String(body.paidBy || req.headers['x-user-email'] || 'alice@example.test').trim();
      const member = state.members.find((m) => m.email === actor) || state.members[0];
      const expense = {
        id: `exp-${state.nextId++}`,
        title,
        amount: round2(amount),
        paidBy: member.email,
        paidByName: member.name,
        category: String(body.category || 'General').trim() || 'General',
        createdAt: new Date().toISOString(),
      };
      state.expenses.unshift(expense);
      return sendJson(res, 201, { expense, summary: computeSummary() });
    }

    const deleteMatch = method === 'DELETE' && pathname.match(/^\/api\/expenses\/([a-z0-9-]+)$/i);
    if (deleteMatch) {
      const id = deleteMatch[1];
      const actor = String(req.headers['x-user-email'] || '').trim();
      const idx = state.expenses.findIndex((e) => e.id === id);
      if (idx === -1) return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Expense not found.' } });
      const expense = state.expenses[idx];
      const member = state.members.find((m) => m.email === actor);
      if (actor && expense.paidBy !== actor && member?.role !== 'admin') {
        return sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Only the payer or an admin can delete this expense.' } });
      }
      state.expenses.splice(idx, 1);
      return sendJson(res, 200, { ok: true, summary: computeSummary() });
    }

    if (method === 'POST' && pathname === '/api/settle') {
      const body = await readJsonBody(req);
      const from = String(body.from || '').trim();
      const to = String(body.to || '').trim();
      const amount = Number(body.amount);
      if (!from || !to || !Number.isFinite(amount) || amount <= 0) {
        return sendJson(res, 400, { error: { code: 'INVALID_SETTLEMENT', message: 'Valid from, to, and amount are required.' } });
      }
      const settlement = {
        id: `set-${Date.now()}`,
        from,
        to,
        amount: round2(amount),
        createdAt: new Date().toISOString(),
      };
      state.settlements.push(settlement);
      return sendJson(res, 201, { settlement, summary: computeSummary() });
    }

    if (method === 'POST' && pathname === '/api/invites') {
      const body = await readJsonBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const name = String(body.name || email.split('@')[0] || 'Guest').trim();
      if (!email || !email.includes('@')) {
        return sendJson(res, 400, { error: { code: 'INVALID_EMAIL', message: 'Enter a valid email address.' } });
      }
      if (state.members.some((m) => m.email === email)) {
        return sendJson(res, 409, { error: { code: 'ALREADY_MEMBER', message: 'That person is already in the group.' } });
      }
      const invite = {
        id: `inv-${state.nextInviteId++}`,
        email,
        name,
        invitedBy: String(req.headers['x-user-email'] || 'alice@example.test'),
        createdAt: new Date().toISOString(),
      };
      state.invites.push(invite);
      return sendJson(res, 201, { invite, summary: computeSummary() });
    }

    const acceptMatch = method === 'POST' && pathname.match(/^\/api\/invites\/([a-z0-9-]+)\/accept$/i);
    if (acceptMatch) {
      const id = acceptMatch[1];
      const idx = state.invites.findIndex((inv) => inv.id === id);
      if (idx === -1) return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Invite not found.' } });
      const [invite] = state.invites.splice(idx, 1);
      if (!state.members.some((m) => m.email === invite.email)) {
        state.members.push({ email: invite.email, name: invite.name, role: 'member' });
      }
      return sendJson(res, 200, { ok: true, summary: computeSummary() });
    }

    if (method === 'POST' && pathname === '/api/reset') {
      state = initialState();
      return sendJson(res, 200, { ok: true, summary: computeSummary() });
    }

    return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `No route for ${method} ${pathname}` } });
  } catch (err) {
    console.error(`[rn-splittab-api] ${method} ${pathname}:`, err);
    return sendJson(res, 400, { error: { code: 'BAD_REQUEST', message: err.message } });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[rn-splittab-api] listening on http://127.0.0.1:${PORT}`);
});
