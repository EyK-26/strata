/** The pages, web controller and field component `make:resource --web` writes. */
import type { FieldSpec } from './fields.ts';
import { tsString } from './literals.ts';
import { toCamelCase } from './utils.ts';

/** `due_on` and `dueOn` both read "Due on". */
function label(name: string): string {
	const words = name
		.replace(/_id$/, '')
		.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
		.replaceAll('_', ' ')
		.toLowerCase();

	return words.charAt(0).toUpperCase() + words.slice(1);
}

type Kind = 'checkbox' | 'number' | 'textarea' | 'date' | 'select' | 'text';

function kind({ type }: FieldSpec): Kind {
	if (type === 'boolean') {
		return 'checkbox';
	}

	if (type === 'integer' || type === 'float') {
		return 'number';
	}

	if (type === 'text' || type === 'json') {
		return 'textarea';
	}

	if (type === 'enum') {
		return 'select';
	}

	return type === 'date' ? 'date' : 'text';
}

/** A form holds no bytes; a JSON document is typed as text. */
function formFields(fields: readonly FieldSpec[]): readonly FieldSpec[] {
	return fields.filter(({ type }) => type !== 'binary');
}

/** What the create form starts with. */
function startValue(spec: FieldSpec): string {
	const { type, default: value } = spec;

	if (type === 'boolean') {
		return String(value ?? false);
	}

	if (typeof value === 'number' && kind(spec) === 'number') {
		return String(value);
	}

	return value === undefined ? '""' : tsString(String(value));
}

/** What the edit form starts with, from the record the page is given. */
function recordValue(record: string, spec: FieldSpec): string {
	const value = `${record}.${spec.name}`;

	if (spec.type === 'json') {
		const text = `JSON.stringify(${value}, null, 2)`;

		return spec.nullable ? `${value} === null ? "" : ${text}` : text;
	}

	if (!spec.nullable) {
		return value;
	}

	return `${value} ?? ${spec.type === 'boolean' ? 'false' : '""'}`;
}

function fieldBlock(spec: FieldSpec): string {
	const { name } = spec;

	const type = kind(spec);

	const attributes = [
		type === 'text' ? '' : ` type="${type}"`,
		spec.type === 'float' ? ' step="any"' : '',
		spec.values ? ` options={[${spec.values.map(tsString).join(', ')}]}` : '',
		// The column always holds one of the values, and the form starts with its default.
		spec.values && !spec.nullable && spec.default !== undefined ? ' blank={false}' : '',
		type === 'checkbox' || spec.nullable || spec.default !== undefined ? '' : ' required',
	].join('');

	return `      <Field form={form} name="${name}" label={t("${label(name)}")}${attributes} />`;
}

/** What was refused without a field to show it by, such as a record others depend on. */
const FORM_ERROR = '{form.errors.form && <p className="error" role="alert">{form.errors.form}</p>}';

/** What no page can call its record: a name it already uses, or a word JavaScript keeps. */
const TAKEN = new Set(
	(
		'form route t arguments await break case catch class const continue debugger default delete do ' +
		'else enum eval export extends false finally for function if implements import in instanceof ' +
		'interface let new null package private protected public return static super switch this ' +
		'throw true try typeof var void while with yield'
	).split(' '),
);

/** The prop and variable the pages hold one record in: `project`. */
function recordName(leaf: string): string {
	const name = toCamelCase(leaf);

	return TAKEN.has(name) ? 'record' : name;
}

interface WebNames {
	/** The model and class prefix, such as `Project`. */
	readonly leaf: string;
	/** The path segment, such as `line-items`. */
	readonly path: string;
	/** The name of the routes, such as `lineItems`. */
	readonly route: string;
	/** The prop the pages are given: `project`. */
	readonly record: string;
	/** `toProjectResource`. */
	readonly presenter: string;
	/** Imports from each page and component to the presenter. */
	readonly presenterFrom: { readonly page: string; readonly component: string };
	/** The component file, from a page. */
	readonly componentFrom: string;
}

function renderFieldsComponent(names: WebNames, fields: readonly FieldSpec[]): string {
	return `import { type FormFields, type FormHandle, useLanguage } from "@getstrata/framework/react";
import { Field } from "./field";

/** The inputs the create and edit pages of ${names.route} share. */
export function ${names.leaf}Fields({ form }: { form: FormHandle<FormFields<"${names.route}.store">> }) {
  const { t } = useLanguage();

  return (
    <>
${fields.map(fieldBlock).join('\n')}
    </>
  );
}
`;
}

function renderCreatePage(names: WebNames, fields: readonly FieldSpec[]): string {
	const { leaf, route } = names;

	return `import { Form, route, useForm, useLanguage } from "@getstrata/framework/react";
import { ${leaf}Fields } from "${names.componentFrom}";

// Runs in the browser, so that nothing typed is lost when a post is refused.
export const hydrate = true;

export default function Create${leaf}() {
  const { t } = useLanguage();

  const form = useForm("${route}.store", {
${fields.map((spec) => `    ${spec.name}: ${startValue(spec)},`).join('\n')}
  });

  return (
    <section className="section">
      <h1>{t("New ${label(leaf).toLowerCase()}")}</h1>
      <Form form={form}>
        ${FORM_ERROR}
        <${leaf}Fields form={form} />
        <button type="submit">{t("Create")}</button>
      </Form>
      <p><a href={route("${route}.index")}>{t("Back")}</a></p>
    </section>
  );
}
`;
}

function renderEditPage(names: WebNames, fields: readonly FieldSpec[]): string {
	const { leaf, route, record, presenter } = names;

	return `import { Form, route, useForm, useLanguage } from "@getstrata/framework/react";
import type { ${presenter} } from "${names.presenterFrom.page}";
import { ${leaf}Fields } from "${names.componentFrom}";

// Runs in the browser, so that nothing typed is lost when a post is refused.
export const hydrate = true;

export default function Edit${leaf}({ ${record} }: { ${record}: ReturnType<typeof ${presenter}> }) {
  const { t } = useLanguage();

  const form = useForm(
    "${route}.update",
    {
${fields.map((spec) => `      ${spec.name}: ${recordValue(record, spec)},`).join('\n')}
    },
    { params: { id: ${record}.id } },
  );

  return (
    <section className="section">
      <h1>{t("Edit ${label(leaf).toLowerCase()}")}</h1>
      <Form form={form}>
        ${FORM_ERROR}
        <${leaf}Fields form={form} />
        <button type="submit">{t("Save")}</button>
      </Form>
      <p><a href={route("${route}.index")}>{t("Back")}</a></p>
    </section>
  );
}
`;
}

function renderIndexPage(names: WebNames, fields: readonly FieldSpec[]): string {
	const { leaf, route, record, presenter } = names;

	const shown = fields.find(({ type }) => type !== 'json')?.name ?? 'id';

	return `import { Form, type PageLinks, Pagination, route, useForm, useLanguage } from "@getstrata/framework/react";
import type { ${presenter} } from "${names.presenterFrom.page}";

function Delete({ id }: { id: number }) {
  const form = useForm("${route}.destroy", {}, { params: { id } });

  const { t } = useLanguage();

  return (
    <Form form={form}>
      ${FORM_ERROR}
      <button type="submit">{t("Delete")}</button>
    </Form>
  );
}

export default function ${leaf}Index({ records, links }: {
  records: readonly ReturnType<typeof ${presenter}>[];
  links: PageLinks;
}) {
  const { t } = useLanguage();

  return (
    <section className="section">
      <h1>{t("${label(route)}")}</h1>
      <p><a href={route("${route}.create")}>{t("New ${label(leaf).toLowerCase()}")}</a></p>
      <ul>
        {records.map((${record}) => (
          <li key={${record}.id}>
            <a href={route("${route}.edit", { id: ${record}.id })}>{String(${record}.${shown})}</a>
            <Delete id={${record}.id} />
          </li>
        ))}
      </ul>
      {records.length === 0 && !links.last && <p>{t("Nothing yet.")}</p>}
      <Pagination page={links} />
    </section>
  );
}
`;
}

interface ControllerImports {
	/** `import` lines the controller starts with. */
	readonly lines: readonly string[];
	readonly controller: string;
	/** The model's name in the controller. */
	readonly model: string;
	readonly store: string;
	/** What `store` sets beside the input. */
	readonly owner?: string;
	/** With an owner policy, the column by which the list holds the user's own records. */
	readonly ownerColumn?: string | undefined;
}

function renderWebController(
	{ leaf, path, route, record, presenter }: WebNames,
	{ lines, controller, model, store, owner, ownerColumn }: ControllerImports,
): string {
	return `import { t } from "@getstrata/framework/language";
import { type Context, redirect, view } from "@getstrata/framework/routes";
${lines.join('\n')}

export class ${controller} {
  async index({ request, page${ownerColumn ? ', user' : ''} }: Context) {
    const result = await ${model}.query()${ownerColumn ? `.where({ ${ownerColumn}: user.id })` : ''}.orderBy({ id: "asc" }).paginate(page);

    return view(
      Index,
      { records: result.data.map(${presenter}), links: result.links(request.url) },
      { layout: { title: t("${label(route)}") } },
    );
  }

  create() {
    return view(Create, {}, { layout: { title: t("New ${label(leaf).toLowerCase()}") } });
  }

  async store({ input${owner ? ', user' : ''} }: Context<{ input: typeof ${store} }>) {
    await ${model}.create(input${owner ? `, { ${owner} }` : ''});

    return redirect("/${path}", { flash: "${label(leaf)} created." });
  }

  edit({ record }: Context<{ record: ${model} }>) {
    return view(Edit, { ${record}: ${presenter}(record) }, { layout: { title: t("Edit ${label(leaf).toLowerCase()}") } });
  }

  async update({ record, input }: Context<{ record: ${model}; input: typeof ${store} }>) {
    await record.update(input);

    return redirect("/${path}", { flash: "${label(leaf)} updated." });
  }

  async destroy({ record }: Context<{ record: ${model} }>) {
    await record.delete();

    return redirect("/${path}", { flash: "${label(leaf)} deleted." });
  }
}
`;
}

export {
	formFields,
	renderCreatePage,
	renderEditPage,
	renderFieldsComponent,
	recordName,
	renderIndexPage,
	renderWebController,
};
