import { route } from '@getstrata/framework/react';
import type { ReactNode } from 'react';

export default function Layout({
	title = 'Projects',
	children,
}: {
	title?: string;
	children: ReactNode;
}) {
	return (
		<html lang='en'>
			<head>
				<meta charSet='utf-8' />
				<title>{title}</title>
			</head>
			<body>
				<nav>
					<a href={route('projects.create')}>New project</a>
				</nav>
				<main>{children}</main>
			</body>
		</html>
	);
}
