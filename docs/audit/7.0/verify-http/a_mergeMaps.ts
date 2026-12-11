import { mergeRouteMaps } from '/home/user/strata/src/core/http/route';
import { composeRouteMaps, getRouteInventory } from '/home/user/strata/src/bootstrap/routePlan';
import { prefixRouteMap } from '/home/user/strata/src/bootstrap/prefixRouteMap';
const a = { '/tasks': { GET: () => new Response('list') } };
const b = { '/tasks': { POST: () => new Response('create') } };
try { mergeRouteMaps(a, b); console.log('mergeRouteMaps: ok'); } catch (e) { console.log(`core mergeRouteMaps(a, b): throws "${(e as Error).message}"`); }
const c = composeRouteMaps(a, b);
console.log(`bootstrap composeRouteMaps(a, b): methods ${Object.keys(c['/tasks'] as object).join(',')}`);
const merged = mergeRouteMaps({ '/x': { GET: () => new Response('x') } }, { '/y': () => new Response('y') });
try { getRouteInventory(merged as never); } catch (e) { console.log(`getRouteInventory(mergeRouteMaps(...)): throws "${(e as Error).message}"`); }
const prefixed = prefixRouteMap('/api/', composeRouteMaps(a));
try { getRouteInventory(prefixed as never); console.log('prefix keeps inventory'); } catch (e) { console.log(`getRouteInventory(prefixRouteMap('/api/', compiled)): throws "${(e as Error).message}"`); }
console.log('prefixRouteMap("/api", {"tasks": h}) keys:', Object.keys(prefixRouteMap('/api', { tasks: 1, '': 2 })));
