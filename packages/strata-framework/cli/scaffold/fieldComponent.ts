/** `resources/js/components/field.tsx`: the one labelled control every generated form uses. */
const FIELD_COMPONENT = `import { type FormHandle, useLanguage } from "@getstrata/framework/react";

/** A labelled control of a form, with the message that refused it. */
export function Field<Fields extends object>({
  form, name, label, type = "text", options = [], blank = true, hint, ...attributes
}: {
  form: FormHandle<Fields>;
  name: keyof Fields & string;
  label: string;
  /** An input type, "textarea" or "select". */
  type?: string;
  /** What a "select" offers. */
  options?: readonly string[];
  /** Whether a "select" also offers no choice. */
  blank?: boolean;
  hint?: string;
  required?: boolean;
  autoComplete?: string;
  step?: string;
}) {
  const { t } = useLanguage();

  const field = form.field(name);

  const error = form.errors[name];

  const shown = hint && hint !== error ? name + "-hint" : undefined;

  const describedBy = [field["aria-describedby"], shown].filter(Boolean).join(" ") || undefined;

  const control = { ...field, ...attributes, "aria-describedby": describedBy };

  const text = <label htmlFor={field.id}>{label}</label>;

  return (
    <div className="auth-field">
      {type !== "checkbox" && text}
      {shown && <div id={shown} className="muted">{hint}</div>}
      {error && <div id={form.errorId(name)} className="error" role="alert">{error}</div>}
      {type === "textarea" ? (
        <textarea {...control} />
      ) : type === "select" ? (
        <select {...control}>
          {blank && <option value="">{t("Choose")}</option>}
          {options.map((option) => <option key={option} value={option}>{t(option)}</option>)}
        </select>
      ) : (
        <input {...control} type={type} />
      )}
      {type === "checkbox" && text}
    </div>
  );
}
`;

export { FIELD_COMPONENT };
