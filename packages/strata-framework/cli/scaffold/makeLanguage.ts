import { FRAMEWORK_TEXTS } from '#core/language/catalogue';
import { canonicalLanguageTag } from '#core/language/language';

import type { CommandInput, StrataAppConfig } from '../types.ts';

import { appRelativePath, writeScaffoldFile } from './scaffoldFile.ts';

async function run(_app: StrataAppConfig, { args }: CommandInput): Promise<void> {
	const input = args.tag ?? '';

	// The file is named by the canonical spelling; what a start would refuse is refused here.
	const tag = canonicalLanguageTag(input);

	if (tag === undefined) {
		throw new Error(`"${input}" is no language tag, such as de or pt-BR.`);
	}

	// English is the text itself: its file holds only what it words differently.
	const english = tag === 'en';

	const entries = english
		? []
		: FRAMEWORK_TEXTS.map((text) => `  ${JSON.stringify(text)}: ${JSON.stringify(text)},\n`);

	const content = `import type { Messages } from "@getstrata/framework/language";

export default {
${entries.join('')}} satisfies ${english ? 'Partial<Messages>' : 'Messages'};
`;

	const path = await writeScaffoldFile(['src', 'lang', `${tag}.ts`], content, 'Language');

	console.log(`Created language: ${appRelativePath(path)}`);
	console.log(
		english
			? 'Add the texts to word differently: the English on the left, yours on the right.'
			: 'Translate the right side. Add your own texts below, in English on the left.',
	);
}

export { run };
