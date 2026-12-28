import { defineAccountModel } from '#core/database/accountModel';

/** The users model of an application that adds no account columns. */
export class User extends defineAccountModel() {}
