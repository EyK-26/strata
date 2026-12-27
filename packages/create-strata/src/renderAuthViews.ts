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

const ERROR_PAGE = `import { useLanguage } from "@getstrata/framework/react";

interface Props {
  title: string;
  message: string;
  errors: Record<string, string[]>;
}

export default function ErrorPage({ title, message, errors }: Props) {
  const { t } = useLanguage();

  return (
    <section className="page-header">
      <h1>{title}</h1>
      {message !== title && <p>{message}</p>}
      {Object.entries(errors).map(([field, messages]) => (
        <p key={field}>{t(field)}: {messages.join(" ")}</p>
      ))}
      <p><a href="/">{t("Return home")}</a></p>
    </section>
  );
}
`;

/** The layout alone is given what the request knows; no page is. */
function renderLayout(project: string, auth: boolean): string {
	return `import { ${auth ? 'Form, useForm, ' : ''}useLanguage } from "@getstrata/framework/react";
import type { ReactNode } from "react";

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

  const { t } = useLanguage();

  if (!currentUser) {
    return (
      <>
        <a href="/login">{t("Sign in")}</a>
        {registrationEnabled && <a href="/register">{t("Create account")}</a>}
      </>
    );
  }

  return (
    <>
      <span className="muted">{currentUser.email}</span>
      <a href="/account">{t("Account")}</a>
      {currentUser.abilities.includes("workspace:manage") && <a href="/members">{t("Members")}</a>}
      <Form form={logout}>
        <button className="button-secondary" type="submit">{t("Sign out")}</button>
      </Form>
    </>
  );
}
`
		: ''
}
export default function Layout(props: LayoutProps) {
  const { language, t } = useLanguage();

  const { title = t("Welcome"), description, flash, children } = props;

  return (
    <html lang={language}>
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
${auth ? '          <nav aria-label={t("Account")}>\n            <Account {...props} />\n          </nav>\n' : ''}        </header>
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
		? `          <p className="lede">{t("This workspace is for its members.")} ${restyle}</p>
          <p><a href="/invitation">{t("Have an invitation?")}</a></p>`
		: `          <p className="lede">{t("Sign in to continue.")} ${restyle}</p>
          <div className="actions">
            <a className="button button-secondary" href="/login">{t("Sign in")}</a>
          </div>`;

	const signedOut = `      {!signedIn ? (
        <>
${invitation}
        </>
      ) : (
        <>
          <p className="lede">{t("You are signed in.")}</p>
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

	return `import { useLanguage } from "@getstrata/framework/react";

${props}
  const { t } = useLanguage();

  return (
    <section className="section hero">
      <h1>{t("Welcome to :app", { app: "${project}" })}</h1>
      <p><a href="/">{t("Refresh this page")}</a></p>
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

const ACCOUNT_PAGE = `import { Form, useForm, useLanguage } from "@getstrata/framework/react";
import { Field } from "../../components/field";

interface Props {
  name: string;
  email: string;
  hasPassword: boolean;
  mfa: boolean;
}

export default function Account({ name, email, hasPassword, mfa }: Props) {
  const { t } = useLanguage();

  const profile = useForm("auth.changeName", { name });

  const address = useForm("auth.changeEmail", { email: "", current_password: "" });

  const secret = useForm("auth.changePassword", { current_password: "", password: "" });

  return (
    <section className="auth-card">
      <h1>{t("Account")}</h1>
      <h2>{t("Name")}</h2>
      {profile.errors.form && <p className="error" role="alert">{profile.errors.form}</p>}
      <Form form={profile}>
        <Field form={profile} name="name" label={t("Name")} autoComplete="name" required />
        <div className="actions"><button type="submit">{t("Save name")}</button></div>
      </Form>
      <h2>{t("Email")}</h2>
      <p>{t("Your address is :email.", { email })}</p>
      {hasPassword ? (
        <>
          {address.errors.form && <p className="error" role="alert">{address.errors.form}</p>}
          <Form form={address}>
            <Field form={address} name="email" label={t("New email")} type="email" autoComplete="email" required />
            <Field form={address} name="current_password" label={t("Current password")} type="password" autoComplete="current-password" required />
            <div className="actions"><button type="submit">{t("Change email")}</button></div>
          </Form>
          <h2>{t("Password")}</h2>
          {secret.errors.form && <p className="error" role="alert">{secret.errors.form}</p>}
          <Form form={secret}>
            <Field form={secret} name="current_password" label={t("Current password")} type="password" autoComplete="current-password" required />
            <Field form={secret} name="password" label={t("New password")} type="password" hint={t("At least 8 characters")} autoComplete="new-password" required />
            <div className="actions"><button type="submit">{t("Change password")}</button></div>
          </Form>
        </>
      ) : (
        <p>{t("You sign in through a provider, so this account has no password. Its address cannot be changed here.")}</p>
      )}
      {mfa && (
        <>
          <h2>{t("Two-factor authentication")}</h2>
          <p><a href="/account/mfa">{t("Manage your authenticator")}</a></p>
        </>
      )}
    </section>
  );
}
`;

const MEMBERS_PAGE = `import { Form, useForm, useLanguage } from "@getstrata/framework/react";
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
  const { t } = useLanguage();

  // Every form of the page posts to the same route, told apart by its "action".
  const form = useForm("auth.members", { email: "", role: "member" });

  const manages = (role: Role) => role === "member" || (role === "admin" && owner);

  const change = (action: string, label: string, description: string, name: string, value: string | number) => (
    <Form form={form}>
      <input type="hidden" name="action" value={action} />
      <input type="hidden" name={name} value={value} />
      <button className="button-secondary" type="submit" aria-label={description}>{label}</button>
    </Form>
  );

  return (
    <section className="auth-card">
      <h1>{t("Members")}</h1>
      {form.errors.form && <p className="error" role="alert">{form.errors.form}</p>}
      <ul className="rows">
        {members.map((member) => (
          <li key={member.id}>
            <p><strong>{member.name}</strong>{member.id === viewerId && " " + t("(you)")}</p>
            <p className="muted">
              {member.email ?? t("Address unreadable")} · {t(member.role)}
              {member.status !== "active" && " · " + t(member.status)}
              {!member.active && " · " + t("deactivated")}
            </p>
            {member.id !== viewerId && manages(member.role) && (
              <div className="actions">
                {owner && member.status === "active" && (
                  <Form form={form}>
                    <input type="hidden" name="action" value="role" />
                    <input type="hidden" name="userId" value={member.id} />
                    <label>
                      {t("Role")}
                      <select name="role" defaultValue={member.role} aria-label={t("Role of :name", { name: member.name })}>
                        <option value="member">{t("member")}</option>
                        <option value="admin">{t("admin")}</option>
                      </select>
                    </label>
                    <button className="button-secondary" type="submit" aria-label={t("Change role of :name", { name: member.name })}>{t("Change role")}</button>
                  </Form>
                )}
                {member.status === "active" && change("suspend", t("Suspend"), t("Suspend :name", { name: member.name }), "userId", member.id)}
                {member.status === "suspended" && change("resume", t("Resume"), t("Resume :name", { name: member.name }), "userId", member.id)}
                {change("remove", t("Remove"), t("Remove :name", { name: member.name }), "userId", member.id)}
              </div>
            )}
          </li>
        ))}
      </ul>
      <h2>{t("Invitations")}</h2>
      {invitations.length === 0 ? (
        <p className="muted">{t("No open invitations.")}</p>
      ) : (
        <ul className="rows">
          {invitations.map((invitation) => (
            <li key={invitation.id}>
              <p>{invitation.email ?? t("Address unreadable")}</p>
              <p className="muted">{t(invitation.role)} · {t("expires :date", { date: invitation.expiresAt.slice(0, 10) })}</p>
              {manages(invitation.role) && (
                <div className="actions">
                  {change("revoke", t("Withdraw"), t("Withdraw :name", { name: invitation.email ?? t("invitation") }), "invitationId", invitation.id)}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      <h2>{t("Invite someone")}</h2>
      <Form form={form}>
        <input type="hidden" name="action" value="invite" />
        <Field form={form} name="email" label={t("Email")} type="email" autoComplete="off" required />
        <Field form={form} name="role" label={t("Role")} type="select" options={owner ? ["member", "admin"] : ["member"]} blank={false} required />
        <div className="actions"><button type="submit">{t("Send invitation")}</button></div>
      </Form>
    </section>
  );
}
`;

function renderAccountPages(plan: StarterFeaturePlan): Record<string, string> {
	const files: Record<string, string> = {
		'resources/js/components/auth-form.tsx': AUTH_FORM,
		'resources/js/components/field.tsx': FIELD_COMPONENT,
		'resources/js/pages/auth/login.tsx': `import { Form, useForm, useLanguage } from "@getstrata/framework/react";
import { AuthCard } from "../../components/auth-form";
import { Field } from "../../components/field";

interface Props {
  enterpriseSsoRequired: boolean;
  registrationEnabled: boolean;
  passkeys: boolean;
  ${PROVIDER_PROP}
}

export default function Login({ enterpriseSsoRequired, registrationEnabled, passkeys, providers }: Props) {
  const { t } = useLanguage();

  const form = useForm("auth.login", { email: "", password: "" });

  if (enterpriseSsoRequired) {
    return (
      <AuthCard title={t("Sign in")} error={form.errors.form}>
        <div className="auth-links">${PROVIDER_LINKS}</div>
      </AuthCard>
    );
  }

  return (
    <>
      <AuthCard title={t("Sign in")} error={form.errors.form} links={
        <>
          {registrationEnabled && <a href="/register">{t("Create account")}</a>}
          <a href="/forgot-password">{t("Forgot password")}</a>
          ${PROVIDER_LINKS}
        </>
      }>
        <Form form={form}>
          <Field form={form} name="email" label={t("Email")} type="email" autoComplete="username" required />
          <Field form={form} name="password" label={t("Password")} type="password" autoComplete="current-password" required />
          <div className="actions"><button type="submit">{t("Sign in")}</button></div>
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
		'resources/js/pages/auth/register.tsx': `import { Form, useForm, useLanguage } from "@getstrata/framework/react";
import { AuthCard } from "../../components/auth-form";
import { Field } from "../../components/field";

export default function Register({ email }: { email?: string }) {
  const { t } = useLanguage();

  const form = useForm("auth.register", { name: "", email: email ?? "", password: "" });

  return (
    <AuthCard title={t("Create account")} error={form.errors.form} links={<a href="/login">{t("Already have an account")}</a>}>
      <Form form={form}>
        <Field form={form} name="name" label={t("Name")} autoComplete="name" required />
        {email === undefined ? (
          <Field form={form} name="email" label={t("Email")} type="email" autoComplete="email" required />
        ) : (
          <p>{t("Email: :email", { email })}</p>
        )}
        <Field form={form} name="password" label={t("Password")} type="password" hint={t("At least 8 characters")} autoComplete="new-password" required />
        <div className="actions"><button type="submit">{t("Create account")}</button></div>
      </Form>
    </AuthCard>
  );
}
`,
		'resources/js/pages/auth/forgot-password.tsx': `import { Form, useForm, useLanguage } from "@getstrata/framework/react";
import { AuthCard } from "../../components/auth-form";
import { Field } from "../../components/field";

export default function ForgotPassword() {
  const { t } = useLanguage();

  const form = useForm("auth.forgotPassword", { email: "" });

  return (
    <AuthCard title={t("Forgot password")} error={form.errors.form} links={<a href="/login">{t("Back to sign in")}</a>}>
      <Form form={form}>
        <Field form={form} name="email" label={t("Email")} type="email" autoComplete="email" required />
        <div className="actions"><button type="submit">{t("Send reset link")}</button></div>
      </Form>
    </AuthCard>
  );
}
`,
		'resources/js/pages/auth/reset-password.tsx': `import { Form, useForm, useLanguage } from "@getstrata/framework/react";
import { AuthCard } from "../../components/auth-form";
import { Field } from "../../components/field";

export default function ResetPassword() {
  const { t } = useLanguage();

  const form = useForm("auth.resetPassword", { password: "" });

  return (
    <AuthCard title={t("Set a new password")} error={form.errors.form} links={<a href="/login">{t("Back to sign in")}</a>}>
      <Form form={form}>
        <Field form={form} name="password" label={t("New password")} type="password" hint={t("At least 8 characters")} autoComplete="new-password" required />
        <div className="actions"><button type="submit">{t("Update password")}</button></div>
      </Form>
    </AuthCard>
  );
}
`,
	};

	files['resources/js/pages/auth/account.tsx'] = ACCOUNT_PAGE;

	if (plan.decisions.cookie) {
		files['resources/js/pages/auth/mfa-challenge.tsx'] =
			`import { Form, useForm, useLanguage } from "@getstrata/framework/react";
import { AuthCard } from "../../components/auth-form";
import { Field } from "../../components/field";

export default function MfaChallenge() {
  const { t } = useLanguage();

  const form = useForm("auth.mfaChallenge", { code: "" });

  return (
    <AuthCard title={t("Two-factor code")} error={form.errors.form} links={<a href="/login">{t("Cancel")}</a>}>
      <Form form={form}>
        <Field form={form} name="code" label={t("Authenticator or recovery code")} autoComplete="one-time-code" required />
        <div className="actions"><button type="submit">{t("Continue")}</button></div>
      </Form>
    </AuthCard>
  );
}
`;
		files['resources/js/pages/auth/confirm-password.tsx'] =
			`import { Form, useForm, useLanguage } from "@getstrata/framework/react";
import { AuthCard } from "../../components/auth-form";
import { Field } from "../../components/field";

interface Props {
  passwordless?: boolean;
  providers?: readonly { label: string; href: string }[];
}

export default function ConfirmPassword({ passwordless, providers = [] }: Props) {
  const { t } = useLanguage();

  const form = useForm("auth.confirmPassword", { password: "" });

  const logout = useForm("auth.logout", {});

  if (passwordless) {
    return (
      <AuthCard title={t("Confirm it is you")}>
        <p>{t("This account has no password. Sign out, then sign in again with your identity provider.")}</p>
        <Form form={logout}>
          <button type="submit">{t("Sign out")}</button>
        </Form>
        ${PROVIDER_LINKS}
      </AuthCard>
    );
  }

  return (
    <AuthCard title={t("Confirm your password")} error={form.errors.form} links={<a href="/">{t("Cancel")}</a>}>
      <Form form={form}>
        <Field form={form} name="password" label={t("Current password")} type="password" autoComplete="current-password" required />
        <div className="actions"><button type="submit">{t("Confirm")}</button></div>
      </Form>
    </AuthCard>
  );
}
`;
		files['resources/js/pages/auth/mfa-setup.tsx'] =
			`import { Form, useForm, useLanguage } from "@getstrata/framework/react";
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
  const { t } = useLanguage();

  const form = useForm("auth.mfa", { setupToken, code: "", cancel: "" });

  // The setup URI is ASCII. Level L can encode up to 2,953 bytes.
  const canScan = otpauth.length > 0 && otpauth.length <= 2953;

  return (
    <>
      {mfaEnabled ? (
        <section className="section">
          <h2>{t("Authenticator enabled")}</h2>
          <p>{t("Recovery codes remaining: :count", { count: recoveryCodesRemaining ?? 0 })}</p>
        </section>
      ) : (
        <>
          <AuthCard title={t("Authenticator app")} error={form.errors.form}>
            <p className="muted">{canScan ? t("Scan this code with your authenticator app, open the setup link, or enter the setup key manually.") : t("Open the setup link in your authenticator or enter the setup key manually.")}</p>
            {canScan && (
              <p><QRCodeSVG value={otpauth} title={t("Authenticator setup QR code")} size={224} level="L" marginSize={4} /></p>
            )}
            <p><a href={otpauth}>{t("Open authenticator")}</a></p>
            <p>{t("Setup key:")} <code>{secret}</code></p>
            <Form form={form}>
              <input type="hidden" name="setupToken" value={setupToken} />
              <Field form={form} name="code" label={t("Confirmation code")} autoComplete="one-time-code" required />
              <div className="actions"><button type="submit">{t("Enable MFA")}</button></div>
            </Form>
          </AuthCard>
          <Form form={form} className="actions">
            <input type="hidden" name="cancel" value="1" />
            <button className="button-secondary" type="submit">{t("Cancel setup")}</button>
          </Form>
        </>
      )}
      {recoveryCodes.length > 0 && (
        <section className="section">
          <h2>{t("Recovery codes")}</h2>
          <p>{t("Store these once. They will not be shown again.")}</p>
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
			`import { Form, useForm, useLanguage } from "@getstrata/framework/react";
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
  const { t } = useLanguage();

  const accept = useForm("auth.acceptInvitation", {});

  const logout = useForm("auth.logout", {});

  const title = t("Invitation to :workspace", { workspace });

  if (state === "signed-out") {
    return (
      <AuthCard title={title}>
        {registered ? (
          <p>
            {t("There is already an account for :email. Sign in.", { email: email ?? "" })}
            {create && <>{" "}<a href="/forgot-password">{t("You can also reset its password.")}</a></>}
          </p>
        ) : create ? (
          <p>{t("Create an account for :email to join :workspace.", { email: email ?? "", workspace })}</p>
        ) : email ? (
          <p>{t("Sign in as :email to join :workspace.", { email, workspace })}</p>
        ) : (
          <p>{t("No open invitation was found. If you have an account, sign in; otherwise ask for a new invitation.")}</p>
        )}
        <div className="actions">
          {!registered && create && <a className="button" href={create}>{t("Create account")}</a>}
          <a className={!registered && create ? "button button-secondary" : "button"} href="/login">{t("Sign in")}</a>
        </div>
      </AuthCard>
    );
  }

  if (state === "member") {
    return (
      <AuthCard title={title}>
        <p>{t("You are a member of this workspace.")}</p>
        <div className="actions"><a className="button" href="/">{t("Open the app")}</a></div>
      </AuthCard>
    );
  }

  if (state === "invited") {
    return (
      <AuthCard title={title} error={accept.errors.form}>
        <p>{t("You are signed in as :email.", { email: email ?? "" })}</p>
        <Form form={accept}>
          <div className="actions"><button type="submit">{t("Join :workspace", { workspace })}</button></div>
        </Form>
      </AuthCard>
    );
  }

  return (
    <AuthCard title={title}>
      {state === "unverified" ? (
        <p>
          {t(":email is not verified. To join, open the link in your invitation mail.", { email: email ?? "" })}
          {emailVerification && <>{" "}<a href="/email/verify">{t("You can also verify the address.")}</a></>}
          {" "}{t("If you came from that link, it is over or was sent to another address: ask for a new invitation, or sign out and open it again.")}
        </p>
      ) : (
        <p>{t("You are signed in as :email. If the invitation mail went to another address, sign out and open its link again. An invitation may have expired or been withdrawn: ask for a new one.", { email: email ?? "" })}</p>
      )}
      <Form form={logout}>
        <button className="button-secondary" type="submit">{t("Sign out")}</button>
      </Form>
    </AuthCard>
  );
}
`;
	}

	files['resources/js/pages/auth/verify-email.tsx'] =
		`import { Form, useForm, useLanguage } from "@getstrata/framework/react";
import { AuthCard } from "../../components/auth-form";

export default function VerifyEmail({ otherAccount }: { otherAccount?: boolean }) {
  const { t } = useLanguage();

  const form = useForm("auth.verification", {});

  const logout = useForm("auth.logout", {});

  if (otherAccount) {
    return (
      <AuthCard title={t("Verify your email")}>
        <p>{t("This verification link is for another account. Sign out, then sign in to that one.")}</p>
        <Form form={logout}>
          <button type="submit">{t("Sign out")}</button>
        </Form>
      </AuthCard>
    );
  }

  return (
    <AuthCard title={t("Verify your email")} error={form.errors.form}>
      <p>{t("Check your inbox for a verification link. If you need a new link, request one below.")}</p>
      <Form form={form}>
        <div className="actions"><button type="submit">{t("Resend link")}</button></div>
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
