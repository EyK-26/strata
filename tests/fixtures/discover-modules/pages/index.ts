import { defineRoutes, get } from '@getstrata/bootstrap/routes';

const pagesModule = {
	name: 'pages',
	order: 10,
	webRoutes: defineRoutes({ home: get('/home', () => new Response('home')) }),
};

export default pagesModule;
