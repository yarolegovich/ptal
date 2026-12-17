/** Screen, role, and permission table for the catalog example. `autoqa discover` reads this module. */

export const routes = [
  { path: '/', name: 'Catalog', roles: ['guest'], states: ['empty', 'populated'] },
  { path: '/login', name: 'Sign in', roles: ['guest'], states: ['signed-out', 'invalid'] },
  { path: '/items', name: 'Items', roles: ['member'], states: ['empty', 'list'] },
  { path: '/items/new', name: 'New item', roles: ['member'], states: ['draft', 'invalid'] },
  { path: '/settings', name: 'Settings', roles: ['member'], states: ['saved'] },
  { path: '/admin', name: 'Admin', roles: ['admin'], states: ['forbidden'] },
];

export const roles = ['guest', 'member', 'admin'];

export const entities = ['Item', 'Account'];

export const permissions = [
  {
    role: 'guest',
    allows: ['browse the catalog'],
    denies: ['save items', 'open admin'],
  },
  {
    role: 'member',
    allows: ['create items', 'edit own items', 'change settings'],
    denies: ['open admin'],
  },
  {
    role: 'admin',
    allows: ['delete any item', 'manage members'],
    denies: [],
  },
];
