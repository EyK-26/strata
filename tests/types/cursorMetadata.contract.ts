/** Compiled against source and packed public exports; never executed. */
import type { CursorPaginationMeta, KeysetCursor } from '@getstrata/core/pagination';

export function cursorMetadataContracts(
	scalar: CursorPaginationMeta<number>,
	compound: CursorPaginationMeta<KeysetCursor>,
): void {
	const current: number | null = scalar.current_cursor;

	const keyset: KeysetCursor | null = compound.current_cursor;

	const next: number | null = scalar.next_cursor;

	const more: boolean = scalar.has_more;

	// @ts-expect-error The supplied boundary is not a reverse-navigation cursor.
	scalar.prev_cursor;
	// @ts-expect-error Compound pages use the same current_cursor contract.
	compound.prev_cursor;
	void [current, keyset, next, more];
}
