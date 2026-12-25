import { appRelativePath, scaffoldNameParts, writeScaffoldFile } from './scaffoldFile';
import { scaffoldChoices, toKebabCase, toPascalCase } from './utils';

async function makeViewCommand(...args: string[]): Promise<void> {
	if (args.some((arg) => arg.startsWith('-'))) {
		throw new Error('Unsupported make:view option. Overwrite is not supported.');
	}

	if (args.length > 1) {
		throw new Error('make:view accepts one view name.');
	}

	const raw = args[0]?.endsWith('.tsx') ? args[0].slice(0, -4) : args[0];

	const parts = scaffoldNameParts(raw, 'make:view', { filename: true }).map(toPascalCase);

	if ((await scaffoldChoices())?.views === false) {
		throw new Error('make:view requires a React page renderer. This app disabled views.');
	}

	const file = parts.map(toKebabCase);

	const component = parts.at(-1) ?? '';

	if (/^\d/.test(component)) {
		throw new Error(
			'make:view names the component after the file: start the name with a letter. The framework shows errors/not-found, errors/forbidden and errors/error.',
		);
	}

	const content = `export default function ${component}({ title }: { title: string }) {
  return (
    <section className="section">
      <h1>{title}</h1>
    </section>
  );
}
`;

	const path = await writeScaffoldFile(
		['resources', 'js', 'pages', ...file.slice(0, -1), `${file.at(-1)}.tsx`],
		content,
		'View',
	);

	console.log(`Created view: ${appRelativePath(path)}`);
	console.log(
		`Import it in src/routes/web.ts and return view(${component}, { title: "Title" }) from a route.`,
	);
}

export { makeViewCommand };
