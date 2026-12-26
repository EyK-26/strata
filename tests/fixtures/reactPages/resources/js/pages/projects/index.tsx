import { Form, route, useForm } from '@getstrata/framework/react';

export const hydrate = true;

interface Project {
	id: number;
	name: string;
}

function Row({ id, name }: Project) {
	const form = useForm('projects.destroy', {}, { params: { project: id } });

	return (
		<li>
			<a href={route('projects.edit', { project: id })}>{name}</a>
			<Form form={form} aria-label={`Delete ${name}`}>
				<button type='submit' disabled={form.processing}>
					Delete {name}
				</button>
				{form.errors.form && (
					<p id={form.errorId('form')} role='alert'>
						{form.errors.form}
					</p>
				)}
			</Form>
		</li>
	);
}

export default function Index({ projects }: { projects: Project[] }) {
	return (
		<>
			<h1>Projects</h1>
			<ul>
				{projects.map((project) => (
					<Row key={project.id} {...project} />
				))}
			</ul>
		</>
	);
}
