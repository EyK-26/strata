import type * as AuthContext from '@getstrata/core/auth/authContext';
import type * as Model from '@getstrata/core/database/model';
import type * as Table from '@getstrata/core/database/table';
import type * as TableQuery from '@getstrata/core/database/tableQuery';
import type * as View from '@getstrata/core/view';

type Absent<T, K extends PropertyKey> = Extract<keyof T, K> extends never ? true : never;

/** These checks run in the repository and again against the installed package declarations. */
export const authIsFocused: Absent<typeof AuthContext, 'signJwt' | 'Model' | 'SqlOutbox'> = true;

export const modelIsFocused: Absent<typeof Model, 'signJwt' | 'SqlOutbox'> = true;

export const tableIsFocused: Absent<typeof Table, 'signJwt' | 'SqlOutbox'> = true;

export const queryIsFocused: Absent<typeof TableQuery, 'signJwt' | 'SqlOutbox'> = true;

export const viewIsFocused: Absent<typeof View, 'signJwt' | 'Model' | 'SqlOutbox'> = true;
