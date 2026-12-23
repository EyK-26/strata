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

input[type="email"],
input[type="password"],
input[type="text"] {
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
`;
}

function renderReactPages(
	plan: StarterFeaturePlan,
	projectName: string,
): Readonly<Record<string, string>> {
	const files: Record<string, string> = {};

	const auth = plan.decisions.htmlAuth;

	const project = JSON.stringify(projectName);

	const addPage = (name: string, component: string, body: string) => {
		const path =
			name === 'home' ? 'Home' : `${name.startsWith('errors/') ? 'Errors' : 'Auth'}/${component}`;

		files[`resources/js/Pages/${path}.tsx`] = body;
	};

	addPage(
		'errors/error',
		'Error',
		`import { pageRecord, pageText, type PageProps } from "../../Layouts/App";

export default function ErrorPage({ data }: PageProps) {
  return (
    <section className="page-header">
      <h1>{pageText(data.title)}</h1>
      <p>{pageText(data.message)}</p>
      {Object.entries(pageRecord(data.errors)).map(([field, messages]) => (
        <p key={field}>{field}: {pageText(messages)}</p>
      ))}
      {data.membershipRequired !== true && <p><a href="/">Return home</a></p>}
    </section>
  );
}
`,
	);
	addPage('errors/not-found', 'NotFound', 'export { default } from "./Error";\n');
	addPage('errors/forbidden', 'Forbidden', 'export { default } from "./Error";\n');

	files['resources/js/Layouts/App.tsx'] = `import type { ReactNode } from "react";

export interface PageProps {
  readonly data: Record<string, unknown>;
}

export function pageRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function pageText(value: unknown): string {
  if (typeof value === "string" || typeof value === "number") {
    return String(value);
  }

  if (Array.isArray(value)) {
    return value.filter(item => typeof item === "string").join(" ");
  }

  return "";
}

export default function App({ data, children }: PageProps & { children: ReactNode }) {
  const layout = pageRecord(data.layout);

  const flash = pageRecord(data.flash);

${auth ? '  const currentUser = pageRecord(data.currentUser);\n\n' : ''}  const title = pageText(layout.title) || "Welcome";

  const description = pageText(layout.description);

  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{title + " · " + ${project}}</title>
        {description && <meta name="description" content={description} />}
        <link rel="stylesheet" href="/assets/site.css" />
      </head>
      <body>
        <header className="site-header">
          <a className="brand" href="/">{${project}}</a>
${
	auth
		? `          <nav aria-label="Account">
            {data.currentUser ? (
              <>
                <span className="muted">{pageText(currentUser.email)}</span>
${plan.layers.extras.mfa ? '                <a href="/account/mfa">MFA</a>\n' : ''}                <form method="post" action="/logout">
                  <CsrfToken data={data} />
                  <button className="button-secondary" type="submit">Sign out</button>
                </form>
              </>
            ) : (
              <>
                <a href="/login">Sign in</a>
                {Boolean(data.registrationEnabled) && <a href="/register">Create account</a>}
              </>
            )}
          </nav>
`
		: ''
}        </header>
        <main>
          {pageText(flash.message) && (
            <p className={"flash flash-" + pageText(flash.level)} role="status">
              {pageText(flash.message)}
            </p>
          )}
          <div id="page-content">{children}</div>
        </main>
      </body>
    </html>
  );
}
${
	auth
		? `
export function CsrfToken({ data }: PageProps) {
  return <input type="hidden" name="_token" value={pageText(data.csrfToken)} />;
}

export function AuthForm({
  data, title, action, submit, children, links,
}: PageProps & {
  title: string;
  action?: string;
  submit: string;
  children: ReactNode;
  links?: ReactNode;
}) {
  const errors = pageRecord(data.errors);

  return (
    <section className="auth-card">
      <h1>{title}</h1>
      {pageText(data.status) && <p className="ok" role="status">{pageText(data.status)}</p>}
      {pageText(errors.form) && <p className="error" role="alert">{pageText(errors.form)}</p>}
      <form method="post" action={action}>
        <CsrfToken data={data} />
        {children}
        <div className="actions"><button type="submit">{submit}</button></div>
      </form>
      {links && <div className="auth-links">{links}</div>}
    </section>
  );
}

export function Field({
  data, name, label, type = "text", autoComplete, hint,
}: PageProps & {
  name: string;
  label: string;
  type?: "text" | "email" | "password";
  autoComplete?: string;
  hint?: string;
}) {
  const error = pageText(pageRecord(data.errors)[name]);

  const errorId = name + "-error";

  const hintId = name + "-hint";

  const showHint = hint && hint !== error;

  const describedBy = [error ? errorId : "", showHint ? hintId : ""].filter(Boolean).join(" ");

  return (
    <div className="auth-field">
      <label htmlFor={name}>{label}</label>
      {showHint && <span id={hintId} className="muted">{hint}</span>}
      {error && <span id={errorId} className="error" role="alert">{error}</span>}
      <input
        id={name}
        name={name}
        type={type}
        required
        autoComplete={autoComplete}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy || undefined}
        {...(type === "password" ? {} : { defaultValue: pageText(data[name]) })}
      />
    </div>
  );
}
`
		: ''
}`;
	addPage(
		'home',
		'Home',
		`${auth ? 'import { pageRecord, pageText, type PageProps } from "../Layouts/App";\n\n' : ''}export default function Home(${auth ? '{ data }: PageProps' : ''}) {
${auth ? '  const currentUser = pageRecord(data.currentUser);\n\n' : ''}  return (
    <section className="section hero">
      <h1>Welcome to {${project}}</h1>
      <p><a href="/">Refresh this page</a></p>
${
	auth
		? `      {!data.currentUser ? (
        <>
          <p className="lede">Sign in to continue. Edit <code>resources/js/Pages/Home.tsx</code> and <code>public/assets/site.css</code> to restyle this page.</p>
          <div className="actions">
            {Boolean(data.registrationEnabled) && <a className="button" href="/register">Create account</a>}
            <a className="button button-secondary" href="/login">Sign in</a>
          </div>
        </>
      ) : (
        <>
          <p className="lede">You are signed in as <strong>{pageText(currentUser.email)}</strong>.</p>
${plan.layers.passkeys ? passkeyPanel(true) : ''}          <p>Add routes in <code>src/routes</code>. This homepage is yours to restyle.</p>
        </>
      )}
`
		: `      <p className="lede">Edit <code>resources/js/Pages/Home.tsx</code> and <code>public/assets/site.css</code> to restyle this page.</p>
      <p className="muted">Auth stack: <code>{${JSON.stringify(plan.layers.auth)}}</code>.</p>
`
}      <p>Health check: <a href="/health"><code>/health</code></a>.</p>
${plan.decisions.token ? `      <p className="muted">API token: <code>POST ${plan.decisions.tokenLoginPath}</code> with email and password.</p>\n` : ''}    </section>
  );
}
`,
	);

	if (auth) {
		addPage(
			'auth/login',
			'Login',
			`import { AuthForm, Field, ${plan.decisions.oidc || plan.decisions.saml ? 'pageRecord, pageText, ' : ''}type PageProps } from "../../Layouts/App";

export default function Login({ data }: PageProps) {
${
	plan.decisions.oidc || plan.decisions.saml
		? `  if (data.enterpriseSsoRequired) {
    const error = pageText(pageRecord(data.errors).form);

    return (
      <section className="auth-card">
        <h1>Sign in</h1>
        {error && <p className="error" role="alert">{error}</p>}
${plan.decisions.oidc ? '        {Boolean(data.oidcLogin) && <p><a href="/auth/oidc">Sign in with OIDC</a></p>}\n' : ''}${plan.decisions.saml ? '        {Boolean(data.samlLogin) && <p><a href="/auth/saml">Sign in with SAML</a></p>}\n' : ''}      </section>
    );
  }

`
		: ''
}  return (
${plan.layers.passkeys ? '<>' : ''}    <AuthForm data={data} title="Sign in" submit="Sign in" links={
      <>
        {Boolean(data.registrationEnabled) && <a href="/register">Create account</a>}
        <a href="/forgot-password">Forgot password</a>
${plan.decisions.github ? '        {Boolean(data.githubLogin) && <a href="/auth/github">Sign in with GitHub</a>}\n' : ''}${plan.decisions.oidc ? '        {Boolean(data.oidcLogin) && <a href="/auth/oidc">Sign in with OIDC</a>}\n' : ''}${plan.decisions.saml ? '        {Boolean(data.samlLogin) && <a href="/auth/saml">Sign in with SAML</a>}\n' : ''}      </>
    }>
      <Field data={data} name="email" label="Email" type="email" autoComplete="username" />
      <Field data={data} name="password" label="Password" type="password" autoComplete="current-password" />
    </AuthForm>${plan.layers.passkeys ? passkeyPanel(false) + '</>' : ''}
  );
}
`,
		);
		addPage(
			'auth/register',
			'Register',
			`import { AuthForm, Field, pageText, type PageProps } from "../../Layouts/App";

export default function Register({ data }: PageProps) {
  return (
    <AuthForm data={data} title="Create account" action="/register" submit="Create account"
      links={<a href="/login">Already have an account</a>}>
      <Field data={data} name="name" label="Name" autoComplete="name" />
      <Field data={data} name="email" label="Email" type="email" autoComplete="email" />
      <Field data={data} name="password" label="Password" type="password" hint={pageText(data.passwordHelp)} autoComplete="new-password" />
    </AuthForm>
  );
}
`,
		);
		addPage(
			'auth/forgot-password',
			'ForgotPassword',
			`import { AuthForm, Field, type PageProps } from "../../Layouts/App";

export default function ForgotPassword({ data }: PageProps) {
  return (
    <AuthForm data={data} title="Forgot password" action="/forgot-password" submit="Send reset link"
      links={<a href="/login">Back to sign in</a>}>
      <Field data={data} name="email" label="Email" type="email" autoComplete="email" />
    </AuthForm>
  );
}
`,
		);
		addPage(
			'auth/reset-password',
			'ResetPassword',
			`import { AuthForm, Field, pageText, type PageProps } from "../../Layouts/App";

export default function ResetPassword({ data }: PageProps) {
  return (
    <AuthForm data={data} title="Set a new password" action={pageText(data.action)} submit="Update password"
      links={<a href="/login">Back to sign in</a>}>
      <Field data={data} name="password" label="New password" type="password" hint={pageText(data.passwordHelp)} autoComplete="new-password" />
      <input type="hidden" name="email" value={pageText(data.email)} />
    </AuthForm>
  );
}
`,
		);

		if (plan.layers.extras.emailVerification) {
			addPage(
				'auth/verify-email',
				'VerifyEmail',
				`import { AuthForm, type PageProps } from "../../Layouts/App";

export default function VerifyEmail({ data }: PageProps) {
  return (
    <AuthForm data={data} title="Verify your email" action="/email/verification-notification" submit="Resend link">
      <p>Check your inbox for a verification link. If you need a new link, request one below.</p>
    </AuthForm>
  );
}
`,
			);
		}

		if (plan.layers.extras.mfa) {
			addPage(
				'auth/mfa-challenge',
				'MfaChallenge',
				`import { AuthForm, Field, type PageProps } from "../../Layouts/App";

export default function MfaChallenge({ data }: PageProps) {
  return (
    <AuthForm data={data} title="Two-factor code" submit="Continue"
      links={<a href="/login">Cancel</a>}>
      <Field data={data} name="code" label="Authenticator or recovery code" autoComplete="one-time-code" />
    </AuthForm>
  );
}
`,
			);
			addPage(
				'auth/confirm-password',
				'ConfirmPassword',
				`import { AuthForm, ${plan.decisions.github || plan.decisions.oidc || plan.decisions.saml ? 'CsrfToken, ' : ''}Field, type PageProps } from "../../Layouts/App";

export default function ConfirmPassword({ data }: PageProps) {
${
	plan.decisions.github || plan.decisions.oidc || plan.decisions.saml
		? `  if (data.passwordless) {
    return (
      <section className="auth-card">
        <h1>Confirm it is you</h1>
        <p>This account has no password. Sign out, then sign in again with your identity provider.</p>
        <form method="post" action="/logout">
          <CsrfToken data={data} />
          <button type="submit">Sign out</button>
        </form>
${plan.decisions.github ? '        {Boolean(data.githubLogin) && <p><a href="/auth/github">Sign in with GitHub</a></p>}\n' : ''}${plan.decisions.oidc ? '        {Boolean(data.oidcLogin) && <p><a href="/auth/oidc">Sign in with OIDC</a></p>}\n' : ''}${plan.decisions.saml ? '        {Boolean(data.samlLogin) && <p><a href="/auth/saml">Sign in with SAML</a></p>}\n' : ''}      </section>
    );
  }

`
		: ''
}  return (
    <AuthForm data={data} title="Confirm your password" action="" submit="Confirm"
      links={<a href="/">Cancel</a>}>
      <Field data={data} name="password" label="Current password" type="password" autoComplete="current-password" />
    </AuthForm>
  );
}
`,
			);
			addPage(
				'auth/mfa-setup',
				'MfaSetup',
				`import { QRCodeSVG } from "qrcode.react";
import { AuthForm, CsrfToken, Field, pageText, type PageProps } from "../../Layouts/App";

export default function MfaSetup({ data }: PageProps) {
  const otpauth = pageText(data.otpauth);

  const secret = pageText(data.secret);

  // The setup URI is ASCII. Level L can encode up to 2,953 bytes.
  const canScan = otpauth.length > 0 && otpauth.length <= 2953;

  const recoveryCodes = Array.isArray(data.recoveryCodes)
    ? data.recoveryCodes.filter((code): code is string => typeof code === "string")
    : [];

  return (
    <>
      {data.mfaEnabled === true ? (
        <section className="section">
          <h2>Authenticator enabled</h2>
          <p>Recovery codes remaining: {pageText(data.recoveryCodesRemaining)}</p>
        </section>
      ) : (
        <AuthForm data={data} title="Authenticator app" action="/account/mfa" submit="Enable MFA">
          <p className="muted">{canScan ? "Scan this code with your authenticator app, open the setup link, or enter the setup key manually." : "Open the setup link in your authenticator or enter the setup key manually."}</p>
          {canScan && (
            <p><QRCodeSVG value={otpauth} title="Authenticator setup QR code" size={224} level="L" marginSize={4} /></p>
          )}
          <p><a href={otpauth}>Open authenticator</a></p>
          <p>Setup key: <code>{secret}</code></p>
          <input type="hidden" name="setupToken" value={pageText(data.setupToken)} />
          <Field data={data} name="code" label="Confirmation code" autoComplete="one-time-code" />
        </AuthForm>
      )}
      {data.mfaEnabled !== true && (
        <form className="actions" method="post" action="/account/mfa">
          <CsrfToken data={data} />
          <input type="hidden" name="cancel" value="1" />
          <button className="button-secondary" type="submit">Cancel setup</button>
        </form>
      )}
      {recoveryCodes.length > 0 && (
        <section className="section">
          <h2>Recovery codes</h2>
          <p>Store these once. They will not be shown again.</p>
          <ul>{recoveryCodes.map((code, index) => <li key={index}><code>{code}</code></li>)}</ul>
        </section>
      )}
    </>
  );
}
`,
			);
		}
	}

	files['resources/js/render.tsx'] = `import type { ComponentType } from "react";
import { renderToString } from "react-dom/server";
import App, { type PageProps } from "./Layouts/App";

// Load each page once. Controllers use names like "orders/show" for Pages/Orders/Show.tsx.
const pages = new Map<string, ComponentType<PageProps>>();

const files = new Bun.Glob("Pages/**/*.tsx").scanSync({ cwd: import.meta.dir, onlyFiles: true });

for (const path of files) {
  const name = path.slice("Pages/".length, -4)
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase();

  if (pages.has(name)) {
    throw new Error("Duplicate page: " + name);
  }

  const page = await import("./" + path);

  pages.set(name, page.default);
}

export function renderPage(name: string, data: Record<string, unknown>): string {
  const Page = pages.get(name);

  if (!Page) {
    throw new Error("Unknown page: " + name);
  }

  return "<!DOCTYPE html>" + renderToString(
    <App data={data}><Page data={data} /></App>,
  );
}
`;

	return Object.freeze(files);
}

export { renderReactPages, renderSiteCss };
