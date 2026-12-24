/** A boot refusal words what to fix itself; the code marks it for the CLI. */
export function bootRefusal(message: string): TypeError {
	return Object.assign(new TypeError(message), { code: 'STRATA_BOOT_REFUSAL' });
}
