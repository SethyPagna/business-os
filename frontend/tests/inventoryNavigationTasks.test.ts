import assert from 'node:assert/strict'
import * as hubs from '../src/components/shared/hubNavigation.ts'

// The renamed section: an old #hub:inventory:issues link means Tasks (chrome and page agree), and Tasks is offered exactly to someone who may work or issue tasks.
const allowed = ['products', 'sessions', 'tasks']
assert.equal(hubs.resolveChromeSection('inventory', '/inventory', '#hub:inventory:issues', allowed), 'tasks', 'the chrome maps the old anchor')
assert.equal(hubs.resolveHubSection('inventory', '/inventory', '#hub:inventory:issues', allowed, 'products'), 'tasks', 'and so does the page')
assert.equal(hubs.resolveHubSection('inventory', '/inventory', '#hub:inventory:tasks', allowed, 'products'), 'tasks')
assert.equal(hubs.resolveHubSection('inventory', '/inventory', '#hub:inventory:issues', ['products', 'sessions'], 'products'), 'products', 'a viewer without Tasks lands on Inventory')
assert.equal(hubs.resolveChromeSection('branches', '/branches', '#hub:branches:issues', ['overview', 'issues']), 'issues', 'the map is Inventory\'s only: another page keeps its own ids')
const ids = (actions: string[], grants: string[] = []) => hubs.getHubDestinations('inventory', { getPermissionTier: () => 'full', hasPermission: key => grants.includes(key), can: (key, action) => action === 'view' || actions.includes(`${key}:${action}`) }).map(item => item.id)
assert.deepEqual(ids(['inventory_checks:check', 'inventory_checks:tasks']), ['products', 'tasks'], 'work')
assert.deepEqual(ids(['inventory_checks:check'], ['inventory_check_issue']), ['products', 'tasks'], 'issue')
// Owner rule of 4 Dec 2026: the board is seen by everyone who can view the Inventory page; buttons stay behind their grants.
// Owner, 25 Dec 2026: the Tasks page lists the counts too, so the menus carry no separate count list.
assert.deepEqual(ids(['inventory_checks:check']), ['products', 'tasks'], 'a viewer who can neither work nor issue still sees the board')
assert.deepEqual(ids(['inventory_checks:tasks']), ['products', 'tasks'], 'the Tasks action without the count grant')
assert.deepEqual(hubs.getHubDestinations('inventory', { getPermissionTier: () => 'none', hasPermission: () => false, can: () => false }).map((item: { id: string }) => item.id), [], 'an account that cannot view the Inventory page gets nothing')
console.log('inventoryNavigationTasks passed: the old Issues anchor opens Tasks, offered to every viewer of the page')
