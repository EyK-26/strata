/**
 * The values and rules the sync checklist prints for a column the generators cannot create, or
 * one whose modifiers are tighter than theirs: derived from the catalog type, so that a pasted
 * line is accepted by the column.
 */
import type { ColumnDescription } from './databaseInspection.ts';
import type { FieldSpec } from './scaffold/fields.ts';
import { tsString } from './scaffold/literals.ts';

interface ColumnSamples {
	/** For a factory or a seeder. */
	readonly factory?: string;
	readonly create?: string;
	readonly update?: string;
	/** In place of the type's request rules. */
	readonly rules?: readonly string[];
}

/** Two values in the text form PostgreSQL returns. */
const TEXT_FORMS: ReadonlyMap<string, readonly [string, string]> = new Map([
	['time without time zone', ['03:04:05', '05:06:07']],
	['time with time zone', ['03:04:05+00', '05:06:07+00']],
	['interval', ['1 day', '2 days']],
	['inet', ['192.0.2.1', '192.0.2.2']],
	['cidr', ['192.0.2.0/24', '198.51.100.0/24']],
	['macaddr', ['08:00:2b:01:02:03', '08:00:2b:01:02:04']],
]);

const fixed = (first: string, second = first): ColumnSamples => ({
	factory: tsString(first),
	create: tsString(first),
	update: tsString(second),
});

const each = (value: string): ColumnSamples => ({ factory: value, create: value, update: value });

function stringSamples({ base }: ColumnDescription, { length, unique }: FieldSpec): ColumnSamples {
	// `character(n)` pads, so only a value of exactly that length reads back as written.
	const exact = base === 'character' ? (length ?? 1) : undefined;

	if (unique && (exact ?? length ?? 255) < 36) {
		return each(`crypto.randomUUID().replaceAll("-", "").slice(0, ${exact ?? length})`);
	}

	if (unique) {
		return {};
	}

	if (exact !== undefined) {
		return fixed('A'.repeat(exact), 'B'.repeat(exact));
	}

	return length !== undefined && length < 'Example'.length
		? fixed('Example'.slice(0, length), 'Renamed'.slice(0, length))
		: {};
}

function decimalSamples({ precision, scale = 0, unique }: FieldSpec): ColumnSamples {
	if (precision === undefined) {
		return {};
	}

	const whole = precision - scale;

	if (unique && whole > 0) {
		return each(`String(Math.floor(Math.random() * ${10 ** Math.min(whole, 9)}))`);
	}

	if (unique) {
		// Only the places can differ.
		const places = Math.min(scale, 9);

		return each(
			`"0." + String(Math.floor(Math.random() * ${10 ** places})).padStart(${places}, "0")`,
		);
	}

	// As many whole digits and places as the column keeps: more would overflow or be rounded.
	const shaped = (integral: string, fraction: string) => {
		const digits = whole > 0 ? integral.slice(-whole) : '0';

		return scale ? `${digits}.${fraction.padEnd(scale, '0').slice(0, scale)}` : digits;
	};

	return fixed(shaped('19', '5'), shaped('24', '25'));
}

function columnSamples(column: ColumnDescription, spec: FieldSpec): ColumnSamples {
	const [first, second = first] = column.labels ?? [];

	if (first !== undefined && second !== undefined) {
		const labels = column.labels ?? [];

		return {
			...fixed(first, second),
			rules: [`enumRule([${labels.map(tsString).join(', ')}])`],
		};
	}

	if (column.base === 'character varying' || column.base === 'character') {
		return stringSamples(column, spec);
	}

	if (column.base === 'numeric') {
		return decimalSamples(spec);
	}

	if (column.base === 'smallint') {
		return {
			...(spec.unique ? each('Math.floor(Math.random() * 30_000)') : {}),
			rules: ['integerRange(-32_768, 32_767)'],
		};
	}

	const forms = TEXT_FORMS.get(column.base);

	if (forms) {
		return fixed(...forms);
	}

	// Nothing is known to be accepted: a placeholder that says so.
	return spec.type === 'text' && column.base !== 'text'
		? fixed(`TODO: a valid ${column.type} value`)
		: {};
}

export type { ColumnSamples };
export { columnSamples };
