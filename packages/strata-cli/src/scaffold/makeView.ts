import { join, relative, sep } from 'node:path';

import { appRelativePath, scaffoldNameParts, writeScaffoldFile } from './scaffoldFile';
import { scaffoldChoices, toKebabCase, toPascalCase, webViewsDirectory } from './utils';

async function makeViewCommand(...args: string[]): Promise<void> {
	if (args.includes('--help') || args.includes('-h')) {
		console.log('Usage: bun strata make:view <name|group/name[.tsx]>');
		console.log(
			'Creates a React page in resources/js/Pages. Existing files are never overwritten.',
		);
		console.log(
			'Creates only a server-rendered React page; no routes, controllers, providers or schema changes.',
		);

		return;
	}

	if (args.some((arg) => arg.startsWith('-'))) {
		throw new Error('Unsupported make:view option; use --help. Overwrite is not supported.');
	}

	if (args.length > 1) {
		throw new Error('make:view accepts one view name.');
	}

	const raw = args[0]?.endsWith('.tsx') ? args[0].slice(0, -4) : args[0];

	const parts = scaffoldNameParts(raw, 'make:view', { filename: true }).map(toPascalCase);

	if ((await scaffoldChoices())?.views === false) {
		throw new Error('make:view requires a React page renderer. This app disabled views.');
	}

	const base = relative(process.cwd(), webViewsDirectory('')).split(sep);

	const title = JSON.stringify(parts.join(' / '));

	const starterLayout = await Bun.file(
		join(process.cwd(), 'resources/js/Layouts/App.tsx'),
	).exists();

	const layoutImport = `import { pageText, type PageProps } from "${'../'.repeat(parts.length)}Layouts/App.tsx";\n\n`;

	const content = `${starterLayout ? layoutImport : ''}export default function Page({ data }: ${starterLayout ? 'PageProps' : '{ data: Record<string, unknown> }'}) {
  const title = ${starterLayout ? `pageText(data.title) || ${title}` : `typeof data.title === "string" ? data.title : ${title}`};

  const message = ${starterLayout ? 'pageText(data.message)' : 'typeof data.message === "string" ? data.message : ""'};

  return (
    <section className="section">
      <h1>{title}</h1>
      {message && <p>{message}</p>}
    </section>
  );
}
`;

	const path = await writeScaffoldFile(
		[...base, ...parts.slice(0, -1), `${parts.at(-1)}.tsx`],
		content,
		'View',
	);

	console.log(`Created view: ${appRelativePath(path)}`);
	const page = parts.map(toKebabCase).join('/');

	console.log(
		`In src/routes/web.ts, render with views.withPages<{ "${page}": { title: string; message: string } }>().render("${page}", { title: "Title", message: "Message" }, { request }).`,
	);
}

export { makeViewCommand };
