import { appRelativePath, scaffoldArguments, writeScaffoldFile } from './scaffoldFile';
import { toKebabCase, toPascalCase } from './utils';

async function makeJobCommand(...args: string[]): Promise<void> {
	const parsed = scaffoldArguments('make:job', args);

	if (!parsed) {
		return;
	}

	const [name] = parsed;

	const parts = name.split('/').map(toPascalCase);

	const baseName = parts.pop()?.replace(/Job$/, '');

	if (!baseName) {
		throw new Error('make:job requires a specific job name, such as SendInvoiceJob.');
	}

	const jobSlug = toKebabCase([...parts, baseName].join('-'));

	const jobClass = `${baseName}Job`;

	const payloadType = `${baseName}Payload`;

	const content = `import { defineJob } from "@getstrata/core/queue";

interface ${payloadType} {
  readonly id: number;
}

const ${jobClass} = defineJob({
  name: "${jobSlug}",
  dependencies: {},
  async handle(payload: ${payloadType}, { signal }) {
    signal.throwIfAborted();

    // Replace this example with retry-safe work for payload.id.
    console.log("Processing record", payload.id);
  },
});

export default ${jobClass};
export type { ${payloadType} };
`;

	const jobPath = await writeScaffoldFile(
		['src', 'jobs', ...parts, `${jobClass}.ts`],
		content,
		'Job',
	);

	console.log(`Created job in: ${appRelativePath(jobPath)}`);
	console.log(
		`Dispatch it via queue.dispatch(new ${jobClass}(), payload) with services.queue from route factories or app.queue from application commands.`,
	);
	console.log(`Application startup discovers it from src/jobs/ as "${jobSlug}".`);
}

export { makeJobCommand };
