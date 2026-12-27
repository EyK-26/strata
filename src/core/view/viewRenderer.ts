import type { FormState } from '../http/formState';

/** A page component, or the file name of a page the framework shows. */
type PageReference = string | ((props: never) => unknown);

interface ViewResponseOptions {
	/** The request the page is shown to; the one being served when left out. */
	request?: Request;
	/** What the layout is given, or `false` for the page alone. */
	layout?: false | Readonly<Record<string, unknown>>;
	/** What a refused form post from this page left, beside the data and never in it. */
	form?: FormState;
	status?: number;
	headers?: ConstructorParameters<typeof Headers>[0];
}

/** Renders the pages of one application as HTML responses. */
interface ViewRenderer {
	render(page: PageReference, data?: object, options?: ViewResponseOptions): Promise<Response>;
}

export type { PageReference, ViewRenderer, ViewResponseOptions };
