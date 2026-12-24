/** A boot refusal words what to fix itself; the code marks it for the CLI. */
export function bootRefusal(message: string, options?: ErrorOptions): TypeError {
	return Object.assign(new TypeError(message, options), { code: 'STRATA_BOOT_REFUSAL' });
}
