import { expect, test } from 'bun:test';

import { Blueprint } from '#core/database/schema/blueprint';
import { compileBlueprint } from '#core/database/schema/grammars/compileStatements';

test('json columns are required by default and compile to PostgreSQL JSON storage', () => {
	const table = new Blueprint('posts', 'create');

	const meta = table.json('meta');

	expect(meta.kind).toBe('json');
	expect(meta.isNullable).toBe(false);
	expect(compileBlueprint(table)[0]).toContain('"meta" JSONB NOT NULL');
});

test('constrained foreign ids infer the referenced table from the _id suffix', () => {
	const table = new Blueprint('posts', 'create');

	table.foreignId('author_id').constrained().cascadeOnDelete();
	table.foreignId('editor_id').nullable().constrained('users').nullOnDelete();

	const [statement] = compileBlueprint(table);

	expect(statement).toContain(
		'"author_id" INTEGER NOT NULL REFERENCES "author"("id") ON DELETE CASCADE',
	);
	expect(statement).toContain(
		'"editor_id" INTEGER NULL REFERENCES "users"("id") ON DELETE SET NULL',
	);
});

test('constrained foreign ids without an _id suffix require an explicit table', () => {
	const table = new Blueprint('posts', 'create');

	expect(() => table.foreignId('author').constrained()).toThrow(
		'Cannot infer referenced table from column author',
	);
	expect(table.foreignId('owner').constrained('users').foreignKey).toEqual({
		referencesTable: 'users',
		referencesColumn: 'id',
	});
});

test('delete actions require a foreign key reference first', () => {
	const table = new Blueprint('posts', 'create');

	expect(() => table.foreignId('author_id').cascadeOnDelete()).toThrow(
		'Foreign key is not defined for column author_id',
	);
	expect(() => table.foreignId('editor_id').nullOnDelete()).toThrow(
		'Foreign key is not defined for column editor_id',
	);
});

test('workspace-scoped foreign ids compile to a composite key on the workspace column', () => {
	const table = new Blueprint('comments', 'create');

	table.integer('workspace_id');
	table.foreignId('task_id').constrainedToWorkspace().cascadeOnDelete();
	table.foreignId('reply_to_id').nullable().constrainedToWorkspace('comments').nullOnDelete();

	const [statement] = compileBlueprint(table);

	// The columns themselves carry no single-column reference.
	expect(statement).toContain('"task_id" INTEGER NOT NULL,');
	expect(statement).toContain('"reply_to_id" INTEGER NULL,');
	expect(statement).not.toContain('REFERENCES "task"("id")');
	expect(statement).toContain(
		'FOREIGN KEY ("workspace_id", "task_id") REFERENCES "task"("workspace_id", "id") ON DELETE CASCADE',
	);
	// SET NULL clears only the reference: the row keeps its workspace.
	expect(statement).toContain(
		'FOREIGN KEY ("workspace_id", "reply_to_id") REFERENCES "comments"("workspace_id", "id") ON DELETE SET NULL ("reply_to_id")',
	);

	const alter = new Blueprint('comments', 'alter');

	alter.foreignId('task_id').constrainedToWorkspace('tasks');
	expect(compileBlueprint(alter)).toEqual([
		'ALTER TABLE "comments"\nADD COLUMN "task_id" INTEGER NOT NULL',
		'ALTER TABLE "comments" ADD FOREIGN KEY ("workspace_id", "task_id") REFERENCES "tasks"("workspace_id", "id")',
	]);
	expect(() => alter.foreignId('workspace_id').constrainedToWorkspace('tasks')).toThrow(
		'A workspace-scoped foreign key needs a column besides workspace_id.',
	);
	expect(() => alter.foreignId('task').constrainedToWorkspace()).toThrow(
		'Cannot infer referenced table from column task',
	);
});
