/** The data `view(Component, data)` takes: what the page declares, and nothing more. Types only. */

/** The keys of every arm of a union. */
type KeysOf<Union> = Union extends unknown ? keyof Union : never;

/** What the arms of a union that have `Key` declare under it. */
type At<Union, Key> = Union extends unknown
	? Key extends keyof Union
		? Union[Key]
		: never
	: never;

type ItemOf<Union> = Union extends readonly (infer Item)[] ? Item : never;

/** A position declared `unknown` or `any` takes anything. */
type Within<Declared, Data> = unknown extends Declared ? Data : NoExtra<Declared, Data>;

/**
 * `Data` with every key the page does not declare turned into an error, at any depth: a database
 * row with a `password_hash` does not compile where the page declares `{ id, name }`.
 */
type NoExtra<Declared, Data> = Data extends Date | Blob | ((...args: never[]) => unknown)
	? Data
	: Data extends readonly (infer Item)[]
		? readonly Within<ItemOf<Declared>, Item>[]
		: Data extends object
			? {
					[Key in keyof Data]: Key extends KeysOf<NonNullable<Declared>>
						? Within<At<NonNullable<Declared>, Key>, Data[Key]>
						: never;
				}
			: Data;

export type { NoExtra };
