/** Every kind of control a form can hold, for comparing what JavaScript posts with a plain form. */
import { Form, type FormHandle, useForm } from '@getstrata/framework/react';
import { useEffect, useState } from 'react';

export const hydrate = true;

// The route is the test's own, so no registry types it.
const useAnyForm = useForm as unknown as (
	name: string,
	initial: object,
) => FormHandle<Record<string, unknown> & { chips: string[] }>;

export default function Controls() {
	const form = useAnyForm('controls.store', {
		title: 'first',
		price: '',
		quantity: 1,
		due: '2026-01-01',
		body: 'text',
		visible: true,
		tags: ['x', 'unlisted'],
		plan: 'free',
		size: 2,
		kind: 'a',
		unmatched: '',
		colors: ['red'],
		source: 'seed',
		chips: ['p', 'q'],
		cover: null,
		// Names that a form element has properties under.
		action: 'none',
		method: 'post',
		elements: 'all',
		step: 'one',
	});

	const [hydrated, setHydrated] = useState(false);

	useEffect(() => setHydrated(true), []);

	const option = (name: string, value: string, type: string) => (
		<input type={type} data-option={`${name}-${value}`} {...form.field(name, value)} />
	);

	return (
		<Form form={form}>
			<input {...form.field('title')} />
			{/* A button under the name of a field, before its input. */}
			<button type='button' name='step' value='button'>
				Step
			</button>
			<input {...form.field('step')} />
			<input {...form.field('method')} />
			<input {...form.field('elements')} />
			<input type='number' step='any' {...form.field('price')} />
			<input type='number' step='any' {...form.field('quantity')} />
			<input type='date' {...form.field('due')} />
			<textarea {...form.field('body')} />
			<input type='checkbox' {...form.field('visible')} />
			{option('tags', 'x', 'checkbox')}
			{option('tags', 'y', 'checkbox')}
			{option('plan', 'free', 'radio')}
			{option('plan', 'pro', 'radio')}
			{option('size', '1', 'radio')}
			{option('size', '2', 'radio')}
			<select {...form.field('kind')}>
				<option>a</option>
				<option>b</option>
			</select>
			<select {...form.field('unmatched')}>
				<option>a</option>
				<option>b</option>
			</select>
			<select {...form.field('colors')}>
				<option>red</option>
				<option>blue</option>
				<option>green</option>
			</select>
			<input {...form.field('source')} type='hidden' />
			{form.values.chips.map((chip: string) => (
				<input key={chip} type='hidden' name='chips[]' value={chip} />
			))}
			<input type='file' {...form.field('cover')} />
			<output data-hydrated={hydrated}>{JSON.stringify(form.values)}</output>
			<button type='submit' name='action' value='publish' disabled={form.processing}>
				Publish
			</button>
			<button type='submit' name='action' value='draft' disabled={form.processing}>
				Draft
			</button>
		</Form>
	);
}
