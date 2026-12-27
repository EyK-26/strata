/** Feature tests of an application: `useApplication()` boots it and tests talk HTTP to it. */
export type { ActingAsOptions, RunOptions, TestUser, TestUserOptions } from './testing/accounts';
export type { SendOptions, TestCalls } from './testing/client';
export type { FakeAnswer, RecordedMail } from './testing/fakes';
export { type TestHarness, useApplication } from './testing/harness';
export type { TestResponse } from './testing/response';
export { shareApplication } from './testing/sharing';
export type { UseApplicationOptions } from './testing/start';
