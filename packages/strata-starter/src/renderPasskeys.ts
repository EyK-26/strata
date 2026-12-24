/** The passkey panel of the account pages; the framework serves the script and the routes. */
export function passkeyPanel(manage: boolean) {
	return `<form hidden method="post" data-passkeys="${manage ? 'manage' : 'login'}">
<h2>${manage ? 'Manage passkeys' : 'Use a passkey'}</h2>
${
	manage
		? `<label>Saved passkeys<select name="device"></select></label>
<label>Device name<input name="name" maxLength={80}/></label>
<label>Current password, if configured<input name="password" type="password" autoComplete="current-password"/></label>`
		: `<label>Passkey email<input name="email" type="email" required autoComplete="username"/></label>`
}
<label>Authenticator or recovery code if enrolled<input name="mfa_code" autoComplete="one-time-code"/></label>
${
	manage
		? `<button value="register">Add passkey</button><button value="rename">Rename passkey</button><button value="remove">Remove passkey</button>
<p>To replace a device, add the new passkey before removing the old one.</p>`
		: '<button value="login">Sign in with passkey</button>'
}
<p role="status"></p>
</form>
<script defer src="/_strata/passkeys.js"></script>`;
}
