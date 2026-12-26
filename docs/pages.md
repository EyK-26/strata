# Pages

A page is a React component in `resources/js/pages`. A route returns it with its data. Pages
need `frontend: 'react'`.

## A page with a form

```tsx
// resources/js/pages/contact.tsx
import { Form, useForm } from '@getstrata/framework/react';

export default function Contact() {
	const form = useForm('contact.send', { message: '' });

	return (
		<Form form={form}>
			<label htmlFor={form.field('message').id}>Message</label>
			<textarea {...form.field('message')} />
			{form.errors.message && <p id={form.errorId('message')}>{form.errors.message}</p>}
			<button type='submit' disabled={form.processing}>
				Send
			</button>
		</Form>
	);
}
```

```ts
// src/http/requests/ContactRequest.ts
import { rule, WebFormRequest } from '@getstrata/framework/validation';

export default class ContactRequest extends WebFormRequest.rules({
	message: [rule.required(), rule.string(), rule.maxLength(500)],
}) {}
```

```ts
// src/routes/web.ts
import {
	type Context,
	defineRoutes,
	get,
	group,
	post,
	redirect,
	view,
} from '@getstrata/framework/routes';

import Contact from '../../resources/js/pages/contact.tsx';
import ContactRequest from '../http/requests/ContactRequest.ts';

export default defineRoutes({
	contact: group(
		{},
		{
			show: get('/contact', () => view(Contact, {}, { layout: { title: 'Contact' } })),
			send: post(
				'/contact',
				({ input }: Context<{ input: typeof ContactRequest }>) => {
					console.log(input.message);
					return redirect('/contact', { flash: 'Thank you.' });
				},
				{ input: ContactRequest },
			),
		},
	),
});
```

A route's name is its key, after the keys of its groups: `contact.send`. `src/app.ts` lists your route files, which is how `useForm` checks
the name.

## Views

`view(Page, data, options)` renders the page. The page receives exactly `data`, and TypeScript
checks it against the component's props. Options: `layout: { title }` (or `false`), `status` and
`headers`.

`bun strata make:view orders/index` writes a page.

## The layout

`resources/js/layout.tsx` wraps every page. It receives `children`, the `layout` options, and
`currentUser`, `flash`, `csrfToken`, `cspNonce` and `appName`. Pages receive none of these: pass
a page what it shows.

## Forms

`useForm(name, fields, { params })` names a route that writes. `<Form form={form}>` adds the CSRF
token and sends `PUT`, `PATCH` and `DELETE` routes as `?_method=`.

| Member                    | Use                                                  |
| ------------------------- | ---------------------------------------------------- |
| `field(name, option)`     | Props of an input; `option` for a checkbox or radio. |
| `errors`, `errorId(name)` | First message per field; `errors.form` for the form. |
| `values`, `set`, `reset`  | Read and change the values.                          |
| `processing`, `progress`  | While a hydrated page sends the form.                |

A field that starts as `null` or a `File` is sent as multipart. After a refused post the page
shows the errors and what was typed, except files and secrets. To refuse from a handler, throw
`ValidationError` from `@getstrata/framework/errors` with messages by field.

`redirect(path, { flash })` shows the message once on the next page. Use
`{ level: 'error', message }` for another level.

## Links

`route(name, params)` from `@getstrata/framework/react` gives a URL.

## Running in the browser

Pages render on the server. `useState` and event handlers need the page to hydrate:

```tsx
// resources/js/pages/counter.tsx
import { useState } from 'react';

export const hydrate = true;

export default function Counter({ start }: { start: number }) {
	const [count, setCount] = useState(start);

	return (
		<button type='button' onClick={() => setCount(count + 1)}>
			{count}
		</button>
	);
}
```

A hydrated page's props must be plain JSON data, and it gets no layout data. The layout never
hydrates. `bun strata build` writes the browser scripts to `dist/pages`; a production server needs
an up-to-date build, which the generated `Dockerfile` does.

## Styles and scripts

Files in `public/assets/` are served under `/assets/`. The content security policy allows your own
files, and a `<script nonce={cspNonce}>` or `<style nonce={cspNonce}>` in the layout.
`style={{ ... }}` attributes are blocked, so use stylesheet classes.

## Error pages

`resources/js/pages/errors/error.tsx` shows every error. Add `errors/not-found.tsx` or
`errors/forbidden.tsx` for 404 and 403. They receive `status`, `title`, `message`, `errors` and
`membershipRequired`.

## When something fails

| Symptom                                   | What to do                                                              |
| ----------------------------------------- | ----------------------------------------------------------------------- |
| A button does nothing                     | Add `export const hydrate = true` to the page.                          |
| Type error on the route name in `useForm` | Register the routes in `src/app.ts`, see [application](application.md). |
| `strata build` is required in production  | Run `bun strata build` in the image build.                              |
| A form answers 403                        | Keep `<Form>`, or send `_token` yourself.                               |
| A style is ignored                        | Move it from `style={}` into a stylesheet.                              |
