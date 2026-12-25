/** `resources/js/components/field.tsx`: the one labelled control every generated form uses. */
const FIELD_COMPONENT = `import type { FormHandle } from "@getstrata/bootstrap/react";

/** A labelled control of a form, with the message that refused it. */
export function Field<Fields extends object>({
  form, name, label, type = "text", hint, ...attributes
}: {
  form: FormHandle<Fields>;
  name: keyof Fields & string;
  label: string;
  /** An input type, or "textarea". */
  type?: string;
  hint?: string;
  required?: boolean;
  autoComplete?: string;
  step?: string;
}) {
  const field = form.field(name);

  const error = form.errors[name];

  const shown = hint && hint !== error ? name + "-hint" : undefined;

  const describedBy = [field["aria-describedby"], shown].filter(Boolean).join(" ") || undefined;

  const control = { ...field, ...attributes, "aria-describedby": describedBy };

  const text = <label htmlFor={field.id}>{label}</label>;

  return (
    <div className="auth-field">
      {type !== "checkbox" && text}
      {shown && <span id={shown} className="muted">{hint}</span>}
      {error && <span id={form.errorId(name)} className="error" role="alert">{error}</span>}
      {type === "textarea" ? <textarea {...control} /> : <input {...control} type={type} />}
      {type === "checkbox" && text}
    </div>
  );
}
`;

export { FIELD_COMPONENT };
