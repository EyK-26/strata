/** A page that does not hydrate: its form posts as plain HTML. */
import { Form, useForm } from '@getstrata/bootstrap/react';

export default function Settings({ project }: { project: { id: number; name: string } }) {
	const form = useForm(
		'projects.update',
		{ name: project.name, cover: null },
		{ params: { project: project.id } },
	);

	return (
		<Form form={form}>
			<label htmlFor={form.field('name').id}>Name</label>
			<input {...form.field('name')} />
			{form.errors.name && (
				<p id={form.errorId('name')} role='alert'>
					{form.errors.name}
				</p>
			)}
			<button type='submit'>Rename</button>
		</Form>
	);
}
