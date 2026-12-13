import type * as AuthContext from '@getstrata/core/auth/authContext';
import type * as BaseRepository from '@getstrata/core/database/baseRepository';
import type * as Model from '@getstrata/core/database/model';
import type * as RepositoryQuery from '@getstrata/core/database/repositoryQuery';
import type * as View from '@getstrata/core/view';

type Absent<T, K extends PropertyKey> = Extract<keyof T, K> extends never ? true : never;

/** These checks run in the repository and again against the installed package declarations. */
export const authIsFocused: Absent<typeof AuthContext, 'signJwt' | 'Model' | 'SqlOutbox'> = true;
export const modelIsFocused: Absent<
	typeof Model,
	'signJwt' | 'SqlOutbox'
> = true;
export const repositoryIsFocused: Absent<
	typeof BaseRepository,
	'signJwt' | 'SqlOutbox'
> = true;
export const queryIsFocused: Absent<
	typeof RepositoryQuery,
	'signJwt' | 'SqlOutbox'
> = true;
export const viewIsFocused: Absent<typeof View, 'signJwt' | 'Model' | 'SqlOutbox'> = true;
