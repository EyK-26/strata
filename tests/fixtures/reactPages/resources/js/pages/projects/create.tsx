import { Form, useForm } from '@getstrata/framework/react';

export const hydrate = true;

export default function Create() {
	const form = useForm('projects.store', { name: '' });

	return (
		<Form form={form}>
			<h1>New project</h1>
			<label htmlFor={form.field('name').id}>Name</label>
			<input {...form.field('name')} />
			{form.errors.name && (
				<p id={form.errorId('name')} role='alert'>
					{form.errors.name}
				</p>
			)}
			{form.errors.form && <p role='alert'>{form.errors.form}</p>}
			<button type='submit' disabled={form.processing}>
				Create
			</button>
		</Form>
	);
}
