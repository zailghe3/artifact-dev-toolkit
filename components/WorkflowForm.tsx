"use client";

import { useId } from "react";
import { type FormField, type FormValues } from "../adt-runtime/src/workflow-form-contract";

const display = (value: FormValues[string]) => Array.isArray(value) ? value.join(", ") : String(value);

export function WorkflowForm({ fields, values, setValues }: {
  fields: FormField[]; values: FormValues; setValues?: (values: FormValues) => void;
}) {
  const prefix = useId();
  function update(key: string, value?: FormValues[string]) {
    const next = { ...values };
    if (value === undefined) delete next[key];
    else Object.defineProperty(next, key, { value, enumerable: true, writable: true, configurable: true });
    setValues?.(next);
  }
  if (!setValues) return <dl className="space-y-2 text-sm">{fields.filter(field => Object.hasOwn(values, field.id)).map(field => (
    <div key={field.id}><dt className="font-medium">{field.label}</dt>
      <dd className="whitespace-pre-wrap wrap-anywhere">{display(values[field.id]) || <em>Empty</em>}</dd></div>
  ))}</dl>;

  return <div className="grid gap-3">{fields.map(field => {
    const present = Object.hasOwn(values, field.id);
    const value = present ? values[field.id] : undefined;
    const id = prefix + "-" + field.id;
    const props = { id, className: "adt-field", "aria-describedby": field.description ? id + "-help" : undefined };
    return <div key={field.id} className="space-y-1 text-sm">
      <label className="font-medium" htmlFor={id}>{field.label}{field.required ? " (required)" : ""}</label>
      {field.description && <p id={id + "-help"} className="text-muted-foreground">{field.description}</p>}
      {field.type === "text" && <input {...props} value={String(value ?? "")}
        maxLength={field.maxLength ?? 4096} onChange={event => update(field.id, event.target.value)} />}
      {field.type === "multiline" && <textarea {...props} rows={3} value={String(value ?? "")}
        maxLength={field.maxLength ?? 4096} onChange={event => update(field.id, event.target.value)} />}
      {field.type === "number" && <input {...props} type="number" step="any" required={field.required}
        min={field.minimum} max={field.maximum} value={String(value ?? "")}
        onChange={event => update(field.id, Number.isNaN(event.currentTarget.valueAsNumber) ? undefined : event.currentTarget.valueAsNumber)} />}
      {field.type === "date" && <input {...props} type="date" required={field.required}
        min={field.minimum} max={field.maximum} value={String(value ?? "")}
        onChange={event => update(field.id, event.target.value || undefined)} />}
      {field.type === "boolean" && <select {...props} required={field.required} value={String(value ?? "")}
        onChange={event => update(field.id, event.target.value === "" ? undefined : event.target.value === "true")}>
        <option value="">Choose</option><option value="true">Yes</option><option value="false">No</option>
      </select>}
      {field.type === "select" && <select {...props} required={field.required} value={String(value ?? "")}
        onChange={event => update(field.id, event.target.value || undefined)}>
        <option value="">Choose</option>{field.options.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
      </select>}
      {field.type === "multi-select" && <select {...props} multiple value={Array.isArray(value) ? value : []}
        onChange={event => update(field.id, Array.from(event.currentTarget.selectedOptions, option => option.value))}>
        {field.options.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
      </select>}
      {(field.type === "text" || field.type === "multiline" || field.type === "multi-select") &&
        <label className="flex items-center gap-2 text-muted-foreground"><input type="checkbox" checked={present}
          onChange={event => update(field.id, event.target.checked ? field.type === "multi-select" ? [] : "" : undefined)} />
          Include this field
        </label>}
    </div>;
  })}</div>;
}
