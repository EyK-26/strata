/** The passkey panel of the account pages; the framework serves the script and the routes. */
export function passkeyPanel(manage: boolean) {
	// The script builds the form here. `data-*` attributes such as `data-title` replace its words,
	// and the empty `__html` leaves what it builds to the script.
	return `<div data-passkeys="${manage ? 'manage' : 'login'}" dangerouslySetInnerHTML={{ __html: "" }} />
<script defer src="/_strata/passkeys.js"></script>`;
}
