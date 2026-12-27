# Languages

Each file in `src/lang`, such as `de.ts` or `pt-BR.ts`, is a language. The English text is the key.

```sh
bun strata make:language de
```

```ts fragment
// src/lang/de.ts
import type { Messages } from '@getstrata/framework/language';

export default {
	'":field" is required.': '":field" ist erforderlich.',
	// ... every framework text; tsc names a missing one
	quantity: 'Menge',
} satisfies Messages;
```

A placeholder holds only a to z, digits and `_`: `:daysTage` is not `:days`, and the
application does not start. Without plural forms, avoid agreement: `Files: :count.` `en.ts`
rewords the English, with `satisfies Partial<Messages>`.

## Choose the language

`Accept-Language` decides, else English. A one-language site sets `language: 'de'`, or search
engines and others without a usable header read English. A switch needs a function:

```ts
import { defineApplication } from '@getstrata/framework/application';

export default defineApplication({
	name: 'shop',
	language: ({ cookies }) => cookies.get('language', { signed: false }),
});
```

`undefined` leaves the choice to the header; `?? 'de'` starts everybody in German.

```ts
// src/routes/web.ts
import { type Context, defineRoutes, post, redirect } from '@getstrata/framework/routes';

export default defineRoutes({
	setLanguage: post('/language/:tag', ({ cookies, params }: Context) => {
		const tag = String(params.tag).slice(0, 35); // no tag is longer, and a cookie has a limit
		cookies.set('language', tag, { signed: false, maxAge: 31_536_000 });
		return redirect('/');
	}),
});
```

Call it with `<Form>` and `useForm('setLanguage', {}, { params: { tag: 'cs' } })`. It leads home; to
stay on a page, pick the path in the handler from a list of your own, never from the request.

The function also gets `request` and runs before the database, so write a user's stored language into
the cookie when saved and in the `/` handler, where sign-in usually leads: where the cookie differs,
set it and return `redirect('/')`, so that the page is shown in it. A
language in the URL does not reach `/login` or form posts, so set the cookie too. Add `Vary` for
other headers it reads, and to a cached answer that is no text, such as a PDF.

## Your texts

Pages and the layout use `useLanguage`, the server `t`:

```tsx
// resources/js/pages/shipped.tsx
import { useLanguage } from '@getstrata/framework/react';

export default function Shipped({ number }: { number: number }) {
	const { t } = useLanguage();

	return <p>{t('Order :number is on its way.', { number })}</p>;
}
```

The generated pages call `t()` around their texts and layout titles, so add those texts to your
files, with the words that come from a value: roles, member states (`active`, `suspended`) and the
options of a select. `tsc` names only missing framework texts. For your own texts in a second
language, `import type de from './de'` in `cs.ts` and end it with `satisfies Messages & typeof de`.
Where a language needs two words, as for a page title and a button, give your button another English
key.

Plain strings in `rule.message`, custom rules, [labels](validation.md), `flash` and HTTP errors are
looked up by themselves; a `layout.title` given to `view()` needs `t()`. `withLanguage` around
`view()`, `redirect()` or `flash` does nothing, as they finish after the handler: translate such a
passage in the handler and pass it on. The switch route answers in the old language, so flash
nothing there. Read texts before returning a stream.

Mails use the request's language (invitations: the administrator's), jobs none. A tag without a file
gives the language of `language: 'de'`, else English:

```ts
// src/jobs/ShippedMailJob.ts
import { t, withLanguage } from '@getstrata/framework/language';
import { defineJob } from '@getstrata/framework/queue';

export default defineJob({
	name: 'shipped-mail',
	async handle(order: { email: string; language: string }, _context, { mail }) {
		await withLanguage(order.language, () =>
			mail.send({ to: order.email, subject: t('Shipped'), body: t('Your order is on its way.') }),
		);
	},
});
```

Put `language()` into cache keys and `Intl`. Each hydrated page carries the whole file, some 25 KB
or more: compress in the proxy, and keep secrets out. Clients decide by `code`, not `error`. Logs,
the command line, SCIM, webhook refusals, refusals of API clients and their tokens, malformed JSON
and multipart details, and start-up and development errors stay English.
