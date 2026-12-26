import { Form, useForm } from '@getstrata/framework/react';

export const hydrate = true;

export default function Edit({ project }: { project: { id: number; name: string } }) {
	const form = useForm(
		'projects.update',
		{ name: project.name, cover: null },
		{ params: { project: project.id } },
	);

	return (
		<Form form={form}>
			<h1>Edit project</h1>
			<label htmlFor={form.field('name').id}>Name</label>
			<input {...form.field('name')} />
			{form.errors.name && (
				<p id={form.errorId('name')} role='alert'>
					{form.errors.name}
				</p>
			)}
			<label htmlFor={form.field('cover').id}>Cover</label>
			<input type='file' {...form.field('cover')} />
			{form.errors.cover && (
				<p id={form.errorId('cover')} role='alert'>
					{form.errors.cover}
				</p>
			)}
			{form.progress !== null && <progress value={form.progress} max={1} />}
			<button type='submit' disabled={form.processing}>
				Save
			</button>
		</Form>
	);
}
