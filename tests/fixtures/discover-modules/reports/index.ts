import { defineRoutes, get } from '@getstrata/bootstrap/routes';

const reportsModule = {
	name: 'reports',
	order: 20,
	tableName: 'audit_log',
	cacheTags: [] as string[],
	routes: defineRoutes({ summary: get('/reports/summary', () => ({ ok: true })) }),
};

export default reportsModule;
