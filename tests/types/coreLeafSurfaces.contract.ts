import type * as AuthContext from '#core/auth/authContext';
import type * as Model from '#core/database/model';
import type * as Table from '#core/database/table';
import type * as TableQuery from '#core/database/tableQuery';
import type * as View from '#core/view/webErrorView';

type Absent<T, K extends PropertyKey> = Extract<keyof T, K> extends never ? true : never;

/** These checks run in the repository and again against the installed package declarations. */
export const authIsFocused: Absent<typeof AuthContext, 'Model' | 'SqlOutbox'> = true;

export const modelIsFocused: Absent<typeof Model, 'SqlOutbox'> = true;

export const tableIsFocused: Absent<typeof Table, 'SqlOutbox'> = true;

export const queryIsFocused: Absent<typeof TableQuery, 'SqlOutbox'> = true;

export const viewIsFocused: Absent<typeof View, 'Model' | 'SqlOutbox'> = true;
