import { FIELD_COMPONENT } from '#cli/scaffold/fieldComponent';

import type { StarterFeaturePlan } from './featurePlan.ts';
import { passkeyPanel } from './renderPasskeys.ts';

function renderSiteCss(): string {
	return `:root {
  color-scheme: light;
  --bg: #f4f1ea;
  --ink: #1c1917;
  --muted: #57534e;
  --card: #fffdf8;
  --line: #e7e0d4;
  --accent: #1d4e4f;
  --accent-ink: #f8faf8;
  --danger: #9f1239;
  --ok: #166534;
  font-family: "Iowan Old Style", "Palatino Linotype", Palatino, serif;
  line-height: 1.5;
}

* { box-sizing: border-box; }

body {
  margin: 0;
  min-height: 100vh;
  background: var(--bg);
  color: var(--ink);
}

.site-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 1rem 1.5rem;
  border-bottom: 1px solid var(--line);
  background: var(--card);
}

.brand {
  font-weight: 700;
  text-decoration: none;
  color: inherit;
  letter-spacing: 0.02em;
}

.site-header nav {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 0.75rem;
  align-items: center;
  font-size: 0.95rem;
}

.site-header a { color: inherit; }

.site-header form { display: inline; }

main {
  padding: 2rem 1.5rem 3rem;
}

.section, .auth-card {
  max-width: 36rem;
  margin: 0 auto;
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 1rem;
  padding: 1.5rem 1.5rem 1.75rem;
}

.hero {
  max-width: 40rem;
}

.section h1, .auth-card h1, .hero h1 {
  margin: 0 0 0.5rem;
  font-size: 1.8rem;
}

.lede, .muted { color: var(--muted); }

.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem;
  margin-top: 1.25rem;
}

.auth-field {
  margin: 0.85rem 0;
  font-size: 0.95rem;
}

.auth-field label { display: block; }

[data-passkeys] form {
  display: grid;
  gap: 0.75rem;
  justify-items: start;
  margin-top: 1.5rem;
}

[data-passkeys] form > * { margin: 0; }
[data-passkeys] label { display: block; width: 100%; }

input[type="email"],
input[type="password"],
input[type="text"],
select {
  display: block;
  width: 100%;
  margin-top: 0.35rem;
  padding: 0.55rem 0.7rem;
  border: 1px solid var(--line);
  border-radius: 0.5rem;
  background: #fff;
  font: inherit;
}

button, .button {
  display: inline-block;
  border: 0;
  border-radius: 999px;
  padding: 0.55rem 1rem;
  background: var(--accent);
  color: var(--accent-ink);
  font: inherit;
  text-decoration: none;
  cursor: pointer;
}

.button-secondary {
  background: transparent;
  color: var(--ink);
  border: 1px solid var(--line);
}

.error { color: var(--danger); }
.ok, .flash-success { color: var(--ok); }
.flash-error { color: var(--danger); }
.flash {
  margin: 0 0 1rem;
  padding: 0.6rem 0.8rem;
  border-radius: 0.5rem;
  border: 1px solid var(--line);
}

.auth-links {
  margin-top: 1rem;
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem 1rem;
}

code { font-size: 0.9em; }

h2 { margin: 1.75rem 0 0.25rem; font-size: 1.2rem; }

.rows { list-style: none; margin: 0; padding: 0; }
.rows li { padding: 0.85rem 0; border-top: 1px solid var(--line); overflow-wrap: anywhere; }
.rows p { margin: 0; }
.rows .actions { align-items: center; margin-top: 0.5rem; }
.rows select { display: inline-block; width: auto; margin: 0 0.5rem; }
`;
}

const ERROR_PAGE = `interface Props {
  title: string;
  message: string;
  errors: Record<string, string[]>;
}

export default function ErrorPage({ title, message, errors }: Props) {
  return (
    <section className="page-header">
      <h1>{title}</h1>
      <p>{message}</p>
      {Object.entries(errors).map(([field, messages]) => (
        <p key={field}>{field}: {messages.join(" ")}</p>
      ))}
      <p><a href="/">Return home</a></p>
    </section>
  );
}
`;

/** The layout alone is given what the request knows; no page is. */
function renderLayout(project: string, auth: boolean): string {
	return `import ${auth ? '{ Form, useForm } from "@getstrata/framework/react";\nimport ' : ''}type { ReactNode } from "react";

interface LayoutProps {
  title?: string;
  description?: string;
  flash: { level: string; message: string } | null;
${
	auth
		? `  currentUser: { email: string; abilities: readonly string[] } | null;
  registrationEnabled: boolean;
`
		: ''
}  children: ReactNode;
}
${
	auth
		? `
function Account({ currentUser, registrationEnabled }: LayoutProps) {
  const logout = useForm("auth.logout", {});

  if (!currentUser) {
    return (
      <>
        <a href="/login">Sign in</a>
        {registrationEnabled && <a href="/register">Create account</a>}
      </>
    );
  }

  return (
    <>
      <span className="muted">{currentUser.email}</span>
      <a href="/account">Account</a>
      {currentUser.abilities.includes("workspace:manage") && <a href="/members">Members</a>}
      <Form form={logout}>
        <button className="button-secondary" type="submit">Sign out</button>
      </Form>
    </>
  );
}
`
		: ''
}
export default function Layout(props: LayoutProps) {
  const { title = "Welcome", description, flash, children } = props;

  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{title + " · ${project}"}</title>
        {description && <meta name="description" content={description} />}
        <link rel="stylesheet" href="/assets/site.css" />
      </head>
      <body>
        <header className="site-header">
          <a className="brand" href="/">${project}</a>
${auth ? '          <nav aria-label="Account">\n            <Account {...props} />\n          </nav>\n' : ''}        </header>
        <main>
          {flash && (
            <p className={"flash flash-" + flash.level} role="status">
              {flash.message}
            </p>
          )}
          <div id="page-content">{children}</div>
        </main>
      </body>
    </html>
  );
}
`;
}

function renderHomePage(plan: StarterFeaturePlan, project: string): string {
	const auth = plan.decisions.htmlAuth;

	const restyle =
		'Edit <code>resources/js/pages/home.tsx</code> and <code>public/assets/site.css</code> to restyle this page.';

	// A signed-in account that is no member of the workspace sees this page too, and the header
	// already offers to sign in.
	const invitation = plan.decisions.rls
		? `          <p className="lede">This workspace is for its members. ${restyle}</p>
          <p><a href="/invitation">Have an invitation?</a></p>`
		: `          <p className="lede">Sign in to continue. ${restyle}</p>
          <div className="actions">
            <a className="button button-secondary" href="/login">Sign in</a>
          </div>`;

	const signedOut = `      {!signedIn ? (
        <>
${invitation}
        </>
      ) : (
        <>
          <p className="lede">You are signed in.</p>
${
	plan.layers.passkeys ? `          ${passkeyPanel(true)}\n` : ''
}          <p>Add routes in <code>src/routes</code>. This homepage is yours to restyle.</p>
        </>
      )}
`;

	const anonymous = `      <p className="lede">${restyle}</p>
      <p className="muted">Auth stack: <code>${plan.layers.auth}</code>.</p>
`;

	const props = auth
		? 'export default function Home({ signedIn }: { signedIn: boolean }) {'
		: 'export default function Home() {';

	return `${props}
  return (
    <section className="section hero">
      <h1>Welcome to ${project}</h1>
      <p><a href="/">Refresh this page</a></p>
${auth ? signedOut : anonymous}      <p>Health check: <a href="/health"><code>/health</code></a>.</p>
${plan.decisions.token && !auth ? `      <p className="muted">API token: <code>POST ${plan.decisions.tokenLoginPath}</code> with email and password.</p>\n` : ''}    </section>
  );
}
`;
}

const AUTH_FORM = `import type { ReactNode } from "react";

/** The card around an account form, with what went wrong with the form as a whole. */
export function AuthCard({ title, error, links, children }: {
  title: string;
  error?: string;
  links?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="auth-card">
      <h1>{title}</h1>
      {error && <p className="error" role="alert">{error}</p>}
      {children}
      {links && <div className="auth-links">{links}</div>}
    </section>
  );
}
`;

const PROVIDER_LINKS = `{providers.map(({ label, href }) => <a key={href} href={href}>{label}</a>)}`;

const PROVIDER_PROP = `providers: readonly { label: string; href: string }[];`;

const ACCOUNT_PAGE = `import { Form, useForm } from "@getstrata/framework/react";
import { Field } from "../../components/field";

interface Props {
  name: string;
  email: string;
  hasPassword: boolean;
  mfa: boolean;
}

export default function Account({ name, email, hasPassword, mfa }: Props) {
  const profile = useForm("auth.changeName", { name });

  const address = useForm("auth.changeEmail", { email: "", current_password: "" });

  const secret = useForm("auth.changePassword", { current_password: "", password: "" });

  return (
    <section className="auth-card">
      <h1>Account</h1>
      <h2>Name</h2>
      {profile.errors.form && <p className="error" role="alert">{profile.errors.form}</p>}
      <Form form={profile}>
        <Field form={profile} name="name" label="Name" autoComplete="name" required />
        <div className="actions"><button type="submit">Save name</button></div>
      </Form>
      <h2>Email</h2>
      <p>Your address is {email}.</p>
      {hasPassword ? (
        <>
          {address.errors.form && <p className="error" role="alert">{address.errors.form}</p>}
          <Form form={address}>
            <Field form={address} name="email" label="New email" type="email" autoComplete="email" required />
            <Field form={address} name="current_password" label="Current password" type="password" autoComplete="current-password" required />
            <div className="actions"><button type="submit">Change email</button></div>
          </Form>
          <h2>Password</h2>
          {secret.errors.form && <p className="error" role="alert">{secret.errors.form}</p>}
          <Form form={secret}>
            <Field form={secret} name="current_password" label="Current password" type="password" autoComplete="current-password" required />
            <Field form={secret} name="password" label="New password" type="password" hint="At least 8 characters" autoComplete="new-password" required />
            <div className="actions"><button type="submit">Change password</button></div>
          </Form>
        </>
      ) : (
        <p>You sign in through a provider, so this account has no password. Its address cannot be changed here.</p>
      )}
      {mfa && (
        <>
          <h2>Two-factor authentication</h2>
          <p><a href="/account/mfa">Manage your authenticator</a></p>
        </>
      )}
    </section>
  );
}
`;

const MEMBERS_PAGE = `import { Form, useForm } from "@getstrata/framework/react";
import { Field } from "../../components/field";

type Role = "owner" | "admin" | "member";

interface Props {
  members: readonly {
    id: number;
    name: string;
    email: string | null;
    role: Role;
    status: "invited" | "active" | "suspended";
    active: boolean;
  }[];
  invitations: readonly { id: string; email: string | null; role: Role; expiresAt: string }[];
  viewerId: number;
  owner: boolean;
}

export default function Members({ members, invitations, viewerId, owner }: Props) {
  // Every form of the page posts to the same route, told apart by its "action".
  const form = useForm("auth.members", { email: "", role: "member" });

  const manages = (role: Role) => role === "member" || (role === "admin" && owner);

  const change = (action: string, label: string, subject: string, name: string, value: string | number) => (
    <Form form={form}>
      <input type="hidden" name="action" value={action} />
      <input type="hidden" name={name} value={value} />
      <button className="button-secondary" type="submit" aria-label={label + " " + subject}>{label}</button>
    </Form>
  );

  return (
    <section className="auth-card">
      <h1>Members</h1>
      {form.errors.form && <p className="error" role="alert">{form.errors.form}</p>}
      <ul className="rows">
        {members.map((member) => (
          <li key={member.id}>
            <p><strong>{member.name}</strong>{member.id === viewerId && " (you)"}</p>
            <p className="muted">
              {member.email ?? "Address unreadable"} · {member.role}
              {member.status !== "active" && " · " + member.status}
              {!member.active && " · deactivated"}
            </p>
            {member.id !== viewerId && manages(member.role) && (
              <div className="actions">
                {owner && member.status === "active" && (
                  <Form form={form}>
                    <input type="hidden" name="action" value="role" />
                    <input type="hidden" name="userId" value={member.id} />
                    <label>
                      Role
                      <select name="role" defaultValue={member.role} aria-label={"Role of " + member.name}>
                        <option value="member">member</option>
                        <option value="admin">admin</option>
                      </select>
                    </label>
                    <button className="button-secondary" type="submit" aria-label={"Change role of " + member.name}>Change role</button>
                  </Form>
                )}
                {member.status === "active" && change("suspend", "Suspend", member.name, "userId", member.id)}
                {member.status === "suspended" && change("resume", "Resume", member.name, "userId", member.id)}
                {change("remove", "Remove", member.name, "userId", member.id)}
              </div>
            )}
          </li>
        ))}
      </ul>
      <h2>Invitations</h2>
      {invitations.length === 0 ? (
        <p className="muted">No open invitations.</p>
      ) : (
        <ul className="rows">
          {invitations.map((invitation) => (
            <li key={invitation.id}>
              <p>{invitation.email ?? "Address unreadable"}</p>
              <p className="muted">{invitation.role} · expires {invitation.expiresAt.slice(0, 10)}</p>
              {manages(invitation.role) && (
                <div className="actions">
                  {change("revoke", "Withdraw", invitation.email ?? "invitation", "invitationId", invitation.id)}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      <h2>Invite someone</h2>
      <Form form={form}>
        <input type="hidden" name="action" value="invite" />
        <Field form={form} name="email" label="Email" type="email" autoComplete="off" required />
        <Field form={form} name="role" label="Role" type="select" options={owner ? ["member", "admin"] : ["member"]} blank={false} required />
        <div className="actions"><button type="submit">Send invitation</button></div>
      </Form>
    </section>
  );
}
`;

function renderAccountPages(plan: StarterFeaturePlan): Record<string, string> {
	const files: Record<string, string> = {
		'resources/js/components/auth-form.tsx': AUTH_FORM,
		'resources/js/components/field.tsx': FIELD_COMPONENT,
		'resources/js/pages/auth/login.tsx': `import { Form, useForm } from "@getstrata/framework/react";
import { AuthCard } from "../../components/auth-form";
import { Field } from "../../components/field";

interface Props {
  enterpriseSsoRequired: boolean;
  registrationEnabled: boolean;
  passkeys: boolean;
  ${PROVIDER_PROP}
}

export default function Login({ enterpriseSsoRequired, registrationEnabled, passkeys, providers }: Props) {
  const form = useForm("auth.login", { email: "", password: "" });

  if (enterpriseSsoRequired) {
    return (
      <AuthCard title="Sign in" error={form.errors.form}>
        <div className="auth-links">${PROVIDER_LINKS}</div>
      </AuthCard>
    );
  }

  return (
    <>
      <AuthCard title="Sign in" error={form.errors.form} links={
        <>
          {registrationEnabled && <a href="/register">Create account</a>}
          <a href="/forgot-password">Forgot password</a>
          ${PROVIDER_LINKS}
        </>
      }>
        <Form form={form}>
          <Field form={form} name="email" label="Email" type="email" autoComplete="username" required />
          <Field form={form} name="password" label="Password" type="password" autoComplete="current-password" required />
          <div className="actions"><button type="submit">Sign in</button></div>
        </Form>
      </AuthCard>
      {passkeys && (
        <>
          ${passkeyPanel(false)}
        </>
      )}
    </>
  );
}
`,
		'resources/js/pages/auth/register.tsx': `import { Form, useForm } from "@getstrata/framework/react";
import { AuthCard } from "../../components/auth-form";
import { Field } from "../../components/field";

export default function Register({ email }: { email?: string }) {
  const form = useForm("auth.register", { name: "", email: email ?? "", password: "" });

  return (
    <AuthCard title="Create account" error={form.errors.form} links={<a href="/login">Already have an account</a>}>
      <Form form={form}>
        <Field form={form} name="name" label="Name" autoComplete="name" required />
        {email === undefined ? (
          <Field form={form} name="email" label="Email" type="email" autoComplete="email" required />
        ) : (
          <p>Email: {email}</p>
        )}
        <Field form={form} name="password" label="Password" type="password" hint="At least 8 characters" autoComplete="new-password" required />
        <div className="actions"><button type="submit">Create account</button></div>
      </Form>
    </AuthCard>
  );
}
`,
		'resources/js/pages/auth/forgot-password.tsx': `import { Form, useForm } from "@getstrata/framework/react";
import { AuthCard } from "../../components/auth-form";
import { Field } from "../../components/field";

export default function ForgotPassword() {
  const form = useForm("auth.forgotPassword", { email: "" });

  return (
    <AuthCard title="Forgot password" error={form.errors.form} links={<a href="/login">Back to sign in</a>}>
      <Form form={form}>
        <Field form={form} name="email" label="Email" type="email" autoComplete="email" required />
        <div className="actions"><button type="submit">Send reset link</button></div>
      </Form>
    </AuthCard>
  );
}
`,
		'resources/js/pages/auth/reset-password.tsx': `import { Form, useForm } from "@getstrata/framework/react";
import { AuthCard } from "../../components/auth-form";
import { Field } from "../../components/field";

export default function ResetPassword() {
  const form = useForm("auth.resetPassword", { password: "" });

  return (
    <AuthCard title="Set a new password" error={form.errors.form} links={<a href="/login">Back to sign in</a>}>
      <Form form={form}>
        <Field form={form} name="password" label="New password" type="password" hint="At least 8 characters" autoComplete="new-password" required />
        <div className="actions"><button type="submit">Update password</button></div>
      </Form>
    </AuthCard>
  );
}
`,
	};

	files['resources/js/pages/auth/account.tsx'] = ACCOUNT_PAGE;

	if (plan.decisions.cookie) {
		files['resources/js/pages/auth/mfa-challenge.tsx'] =
			`import { Form, useForm } from "@getstrata/framework/react";
import { AuthCard } from "../../components/auth-form";
import { Field } from "../../components/field";

export default function MfaChallenge() {
  const form = useForm("auth.mfaChallenge", { code: "" });

  return (
    <AuthCard title="Two-factor code" error={form.errors.form} links={<a href="/login">Cancel</a>}>
      <Form form={form}>
        <Field form={form} name="code" label="Authenticator or recovery code" autoComplete="one-time-code" required />
        <div className="actions"><button type="submit">Continue</button></div>
      </Form>
    </AuthCard>
  );
}
`;
		files['resources/js/pages/auth/confirm-password.tsx'] =
			`import { Form, useForm } from "@getstrata/framework/react";
import { AuthCard } from "../../components/auth-form";
import { Field } from "../../components/field";

interface Props {
  passwordless?: boolean;
  providers?: readonly { label: string; href: string }[];
}

export default function ConfirmPassword({ passwordless, providers = [] }: Props) {
  const form = useForm("auth.confirmPassword", { password: "" });

  const logout = useForm("auth.logout", {});

  if (passwordless) {
    return (
      <AuthCard title="Confirm it is you">
        <p>This account has no password. Sign out, then sign in again with your identity provider.</p>
        <Form form={logout}>
          <button type="submit">Sign out</button>
        </Form>
        ${PROVIDER_LINKS}
      </AuthCard>
    );
  }

  return (
    <AuthCard title="Confirm your password" error={form.errors.form} links={<a href="/">Cancel</a>}>
      <Form form={form}>
        <Field form={form} name="password" label="Current password" type="password" autoComplete="current-password" required />
        <div className="actions"><button type="submit">Confirm</button></div>
      </Form>
    </AuthCard>
  );
}
`;
		files['resources/js/pages/auth/mfa-setup.tsx'] =
			`import { Form, useForm } from "@getstrata/framework/react";
import { QRCodeSVG } from "qrcode.react";
import { AuthCard } from "../../components/auth-form";
import { Field } from "../../components/field";

interface Props {
  mfaEnabled?: boolean;
  recoveryCodesRemaining?: number;
  recoveryCodes?: readonly string[];
  secret?: string;
  otpauth?: string;
  setupToken?: string;
}

export default function MfaSetup({ mfaEnabled, recoveryCodesRemaining, recoveryCodes = [], secret, otpauth = "", setupToken = "" }: Props) {
  const form = useForm("auth.mfa", { setupToken, code: "", cancel: "" });

  // The setup URI is ASCII. Level L can encode up to 2,953 bytes.
  const canScan = otpauth.length > 0 && otpauth.length <= 2953;

  return (
    <>
      {mfaEnabled ? (
        <section className="section">
          <h2>Authenticator enabled</h2>
          <p>Recovery codes remaining: {recoveryCodesRemaining}</p>
        </section>
      ) : (
        <>
          <AuthCard title="Authenticator app" error={form.errors.form}>
            <p className="muted">{canScan ? "Scan this code with your authenticator app, open the setup link, or enter the setup key manually." : "Open the setup link in your authenticator or enter the setup key manually."}</p>
            {canScan && (
              <p><QRCodeSVG value={otpauth} title="Authenticator setup QR code" size={224} level="L" marginSize={4} /></p>
            )}
            <p><a href={otpauth}>Open authenticator</a></p>
            <p>Setup key: <code>{secret}</code></p>
            <Form form={form}>
              <input type="hidden" name="setupToken" value={setupToken} />
              <Field form={form} name="code" label="Confirmation code" autoComplete="one-time-code" required />
              <div className="actions"><button type="submit">Enable MFA</button></div>
            </Form>
          </AuthCard>
          <Form form={form} className="actions">
            <input type="hidden" name="cancel" value="1" />
            <button className="button-secondary" type="submit">Cancel setup</button>
          </Form>
        </>
      )}
      {recoveryCodes.length > 0 && (
        <section className="section">
          <h2>Recovery codes</h2>
          <p>Store these once. They will not be shown again.</p>
          <ul>{recoveryCodes.map((code) => <li key={code}><code>{code}</code></li>)}</ul>
        </section>
      )}
    </>
  );
}
`;
	}

	if (plan.decisions.rls) {
		files['resources/js/pages/auth/members.tsx'] = MEMBERS_PAGE;
		files['resources/js/pages/auth/invitation.tsx'] =
			`import { Form, useForm } from "@getstrata/framework/react";
import { AuthCard } from "../../components/auth-form";

interface Props {
  state: "signed-out" | "unverified" | "invited" | "member" | "none";
  workspace: string;
  email?: string;
  emailVerification?: boolean;
  registered?: boolean;
  create?: string;
}

export default function Invitation({ state, workspace, email, emailVerification, registered, create }: Props) {
  const accept = useForm("auth.acceptInvitation", {});

  const logout = useForm("auth.logout", {});

  const title = "Invitation to " + workspace;

  if (state === "signed-out") {
    return (
      <AuthCard title={title}>
        {registered ? (
          <p>There is already an account for {email}. Sign in{create && <>, or <a href="/forgot-password">reset its password</a></>}.</p>
        ) : create ? (
          <p>Create an account for {email} to join {workspace}.</p>
        ) : email ? (
          <p>Sign in as {email} to join {workspace}.</p>
        ) : (
          <p>No open invitation was found. If you have an account, sign in; otherwise ask for a new invitation.</p>
        )}
        <div className="actions">
          {!registered && create && <a className="button" href={create}>Create account</a>}
          <a className={!registered && create ? "button button-secondary" : "button"} href="/login">Sign in</a>
        </div>
      </AuthCard>
    );
  }

  if (state === "member") {
    return (
      <AuthCard title={title}>
        <p>You are a member of this workspace.</p>
        <div className="actions"><a className="button" href="/">Open the app</a></div>
      </AuthCard>
    );
  }

  if (state === "invited") {
    return (
      <AuthCard title={title} error={accept.errors.form}>
        <p>You are signed in as {email}.</p>
        <Form form={accept}>
          <div className="actions"><button type="submit">Join {workspace}</button></div>
        </Form>
      </AuthCard>
    );
  }

  return (
    <AuthCard title={title}>
      {state === "unverified" ? (
        <p>
          {email} is not verified. To join, open the link in your invitation mail
          {emailVerification ? <>, or <a href="/email/verify">verify the address</a></> : null}.
          {" "}If you came from that link, it is over or was sent to another address: ask for a new invitation, or sign out and open it again.
        </p>
      ) : (
        <p>You are signed in as {email}. If the invitation mail went to another address, sign out and open its link again. An invitation may have expired or been withdrawn: ask for a new one.</p>
      )}
      <Form form={logout}>
        <button className="button-secondary" type="submit">Sign out</button>
      </Form>
    </AuthCard>
  );
}
`;
	}

	files['resources/js/pages/auth/verify-email.tsx'] =
		`import { Form, useForm } from "@getstrata/framework/react";
import { AuthCard } from "../../components/auth-form";

export default function VerifyEmail({ otherAccount }: { otherAccount?: boolean }) {
  const form = useForm("auth.verification", {});

  const logout = useForm("auth.logout", {});

  if (otherAccount) {
    return (
      <AuthCard title="Verify your email">
        <p>This verification link is for another account. Sign out, then sign in to that one.</p>
        <Form form={logout}>
          <button type="submit">Sign out</button>
        </Form>
      </AuthCard>
    );
  }

  return (
    <AuthCard title="Verify your email" error={form.errors.form}>
      <p>Check your inbox for a verification link. If you need a new link, request one below.</p>
      <Form form={form}>
        <div className="actions"><button type="submit">Resend link</button></div>
      </Form>
    </AuthCard>
  );
}
`;

	return files;
}

function renderReactPages(
	plan: StarterFeaturePlan,
	projectName: string,
): Readonly<Record<string, string>> {
	const auth = plan.decisions.htmlAuth;

	return Object.freeze({
		'resources/js/layout.tsx': renderLayout(projectName, auth),
		'resources/js/pages/home.tsx': renderHomePage(plan, projectName),
		'resources/js/pages/errors/error.tsx': ERROR_PAGE,
		...(auth ? renderAccountPages(plan) : {}),
	});
}

export { renderReactPages, renderSiteCss };
