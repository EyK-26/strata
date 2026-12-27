import { defineModel, field } from '#core/database/modelAuthoring';

/** The model of the useApplication tests, and what their observer file saw of it. */
export class Project extends defineModel({
	table: 'projects',
	fields: { id: field.number(), name: field.string(), note: field.nullable(field.string()) },
}) {
	static $fillable = ['name', 'note'] as const;
	static $timestamps = false;
}

/** A table every workspace shares, with relations to rows of one workspace. */
export class Plan extends defineModel({
	table: 'plans',
	fields: { id: field.number(), name: field.string(), label: field.nullable(field.string()) },
	// Its relations join on the name.
	primaryKey: 'name',
}) {
	static $fillable = ['name', 'label'] as const;
	static $timestamps = false;

	projects() {
		return this.hasMany(Project, 'name', 'name');
	}

	variants() {
		return this.hasMany(Plan, 'name', 'name');
	}
}

export const observed: string[] = [];
