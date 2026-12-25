/** Small English naming rules shared by ORM relation keys and CLI scaffolding. */
const irregular = [
	['person', 'people'],
	['man', 'men'],
	['woman', 'women'],
	['child', 'children'],
	['mouse', 'mice'],
	['goose', 'geese'],
	['tooth', 'teeth'],
	['foot', 'feet'],
	['ox', 'oxen'],
	['analysis', 'analyses'],
	['basis', 'bases'],
	['crisis', 'crises'],
	['diagnosis', 'diagnoses'],
	['datum', 'data'],
	['thesis', 'theses'],
	['axis', 'axes'],
	['index', 'indices'],
	['matrix', 'matrices'],
	['vertex', 'vertices'],
	['status', 'statuses'],
	['alias', 'aliases'],
	['bus', 'buses'],
	['gas', 'gases'],
	['bias', 'biases'],
	['virus', 'viruses'],
	['octopus', 'octopuses'],
	['quiz', 'quizzes'],
	['leaf', 'leaves'],
	['life', 'lives'],
	['wife', 'wives'],
	['knife', 'knives'],
	['wolf', 'wolves'],
	['shelf', 'shelves'],
	['half', 'halves'],
	['self', 'selves'],
	['movie', 'movies'],
	['cookie', 'cookies'],
	['pie', 'pies'],
	['tie', 'ties'],
] as const;

const plurals = new Map<string, string>(irregular);

const singulars = new Map<string, string>(irregular.map(([one, many]) => [many, one] as const));

const uncountable = new Set([
	'aircraft',
	'deer',
	'equipment',
	'fish',
	'information',
	'metadata',
	'data',
	'media',
	'money',
	'rice',
	'software',
	'staff',
	'news',
	'series',
	'sheep',
	'species',
]);

function preserveCase(source: string, value: string): string {
	if (source === source.toUpperCase()) {
		return value.toUpperCase();
	}

	return /^[A-Z]/.test(source) ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

/** Only the last snake, kebab, spaced or camel component describes the collection. */
function inflectLast(word: string, transform: (value: string) => string): string {
	const component = /[^_\s-]+$/.exec(word);

	if (!component) {
		return word;
	}

	const camel = /[A-Z][a-z]+$/.exec(component[0]);

	const offset = component.index + (camel?.index ?? 0);

	const tail = word.slice(offset);

	return word.slice(0, offset) + preserveCase(tail, transform(tail.toLowerCase()));
}

function singularize(word: string): string {
	return inflectLast(word, (value) => {
		if (uncountable.has(value) || plurals.has(value)) {
			return value;
		}

		const irregular = singulars.get(value);

		if (irregular) {
			return irregular;
		}

		if (/[^aeiou]ies$/.test(value)) {
			return `${value.slice(0, -3)}y`;
		}

		if (/(ches|shes|xes|zzes|sses)$/.test(value)) {
			return value.slice(0, -2);
		}

		return /s$/.test(value) && !/(ss|us|is)$/.test(value) ? value.slice(0, -1) : value;
	});
}

function pluralize(word: string): string {
	return inflectLast(word, (value) => {
		if (uncountable.has(value) || singulars.has(value)) {
			return value;
		}

		const irregular = plurals.get(value);

		if (irregular) {
			return irregular;
		}

		if (/[^aeiou]y$/.test(value)) {
			return `${value.slice(0, -1)}ies`;
		}

		if (/(ss|x|z|ch|sh)$/.test(value)) {
			return `${value}es`;
		}

		return value.endsWith('s') ? value : `${value}s`;
	});
}

function foreignKeyFromTable(tableName: string): string {
	return `${singularize(tableName)}_id`;
}

function pivotTableName(leftTable: string, rightTable: string): string {
	return [singularize(leftTable), singularize(rightTable)].sort().join('_');
}

/** `OrderLine`, `order_line` and `order line` as `order-line`. */
function kebabCase(value: string): string {
	return value
		.trim()
		.replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
		.replace(/([a-z0-9])([A-Z])/g, '$1-$2')
		.replace(/[\s_]+/g, '-')
		.replace(/[^a-zA-Z0-9-]/g, '-')
		.replace(/-+/g, '-')
		.replace(/^-|-$/g, '')
		.toLowerCase();
}

export { foreignKeyFromTable, kebabCase, pivotTableName, pluralize, singularize };
