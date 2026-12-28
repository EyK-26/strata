/** Compiled by the type check; never executed. */
import type { CursorPaginationMeta, KeysetCursor } from '#core/pagination/index';

export function cursorMetadataContracts(
	scalar: CursorPaginationMeta<number>,
	compound: CursorPaginationMeta<KeysetCursor>,
): void {
	const current: number | null = scalar.current_cursor;

	const keyset: KeysetCursor | null = compound.current_cursor;

	const next: number | null = scalar.next_cursor;

	const more: boolean = scalar.has_more;

	void [current, keyset, next, more];
}
