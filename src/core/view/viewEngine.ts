/** Controller props plus the layout data resolved for this request. */
type PageRenderer = (
	name: string,
	data: Record<string, unknown>,
) => string | Promise<string>;

interface ViewEngine {
	render(
		name: string,
		data?: Record<string, unknown>,
		options?: { layout?: string | false; request?: Request },
	): Promise<string>;
}

export type { PageRenderer, ViewEngine };
