import { foreignKeyFromTable, pivotTableName, singularize } from '/home/user/strata/src/core/database/inflection.ts';
for (const t of ['users', 'categories', 'statuses', 'addresses', 'people', 'boxes', 'buses', 'news', 'analyses', 'media', 'children', 'quizzes', 'movies', 'leaves', 'order_items', 'user_roles', 'aliases', 'indices', 'data', 'series'])
	console.log(t.padEnd(12), '->', foreignKeyFromTable(t), '|', singularize(t));
console.log(pivotTableName('posts', 'tags'), pivotTableName('users', 'roles'));
