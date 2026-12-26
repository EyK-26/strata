import { Form, useForm } from '@getstrata/framework/react';

export const hydrate = true;

export default function Preferences({ project }: { project: { id: number; name: string } }) {
	const form = useForm(
		'projects.preferences',
		{ name: project.name, visible: true, colour: 'red', cover: null },
		{ params: { project: project.id } },
	);

	return (
		<Form form={form}>
			<label htmlFor={form.field('name').id}>Name</label>
			<input {...form.field('name')} />
			<label htmlFor={form.field('visible').id}>Visible</label>
			<input type='checkbox' {...form.field('visible')} />
			<label htmlFor={form.field('colour').id}>Colour</label>
			<select {...form.field('colour')}>
				<option value='red'>red</option>
				<option value='blue'>blue</option>
			</select>
			<label htmlFor={form.field('cover').id}>Cover</label>
			<input type='file' {...form.field('cover')} />
			<button type='submit'>Save</button>
		</Form>
	);
}
