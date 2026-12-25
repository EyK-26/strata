import type { FormState } from '../http/formState';

/** A page component, or the file name of a page the framework shows. */
type PageReference = string | ((props: never) => unknown);

interface ViewEngineOptions {
	/** What the layout is given, or `false` for the page alone. */
	layout?: false | Readonly<Record<string, unknown>>;
	request?: Request;
	/** What a refused form post from this page left, beside the data and never in it. */
	form?: FormState;
}

interface ViewEngine {
	render(page: PageReference, data?: object, options?: ViewEngineOptions): Promise<string>;
}

export type { PageReference, ViewEngine, ViewEngineOptions };
