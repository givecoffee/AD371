import { fieldErrors, NAME_MAX, ThresholdUpdate, type Device } from "../shared/thresholds.ts";
import { api, ApiError } from "./api.ts";
import { $ } from "./dom.ts";

const FIELDS = ["name", "ph_min", "ph_max", "ec_min", "ec_max", "temp_min", "temp_max"] as const;
type Field = (typeof FIELDS)[number];

const dialog = $<HTMLDialogElement>("edit-dialog");
const form = $<HTMLFormElement>("edit-form");
const save = $<HTMLButtonElement>("edit-save");
const formError = $<HTMLParagraphElement>("form-error");
const input = (f: Field) => $<HTMLInputElement>(`f-${f}`);
const errorEl = (f: Field) => $<HTMLParagraphElement>(`f-${f}-err`);

let current: Device | null = null;
let onSaved: (d: Device) => void = () => {};
let touched = false; // show errors live only after the first submit attempt
let pending = false;

/** Empty stays undefined and letters become NaN, so the shared schema reports
 * "must be a number" for both instead of silently coercing. */
function collect() {
  const num = (f: Field) => {
    const raw = input(f).value.trim();
    return raw === "" ? undefined : Number(raw);
  };
  return {
    name: input("name").value,
    ph_min: num("ph_min"),
    ph_max: num("ph_max"),
    ec_min: num("ec_min"),
    ec_max: num("ec_max"),
    temp_min: num("temp_min"),
    temp_max: num("temp_max"),
  };
}

function showErrors(errors: Record<string, string>) {
  for (const f of FIELDS) {
    const msg = errors[f] ?? "";
    errorEl(f).textContent = msg;
    input(f).toggleAttribute("aria-invalid", Boolean(msg));
  }
}

function validate() {
  const parsed = ThresholdUpdate.safeParse(collect());
  showErrors(parsed.success ? {} : fieldErrors(parsed.error));
  return parsed;
}

function updateCount() {
  const n = input("name").value.trim().length;
  $("f-name-count").textContent = String(n);
  $("f-name-hint").classList.toggle("over", n > NAME_MAX);
}

form.addEventListener("input", (e) => {
  if ((e.target as HTMLElement).id === "f-name") updateCount();
  if (touched) validate();
});

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (pending || !current) return; // double-click guard
  touched = true;
  formError.hidden = true;
  const parsed = validate();
  if (!parsed.success) {
    const first = FIELDS.find((f) => errorEl(f).textContent);
    if (first) input(first).focus();
    return;
  }

  pending = true;
  save.disabled = true;
  save.textContent = "Saving…";
  try {
    // The server runs the same schema again; the client check is only for speed.
    const { device } = await api.update(current.id, parsed.data);
    onSaved(device);
    dialog.close("saved");
  } catch (err) {
    if (err instanceof ApiError && err.status === 422) {
      showErrors((err.body as { errors?: Record<string, string> })?.errors ?? {});
    } else {
      formError.textContent =
        err instanceof ApiError && err.status === 404
          ? "This tank no longer exists. Reload the page."
          : "Couldn't save. Check the connection and try again.";
      formError.hidden = false;
    }
  } finally {
    pending = false;
    save.disabled = false;
    save.textContent = "Save thresholds";
  }
});

$("edit-cancel").addEventListener("click", () => dialog.close("cancel"));

export function openEditor(device: Device, saved: (d: Device) => void, opener: HTMLElement) {
  current = device;
  onSaved = saved;
  touched = false;
  formError.hidden = true;
  $("edit-sub").textContent = `Tank ${device.id}`;
  for (const f of FIELDS) input(f).value = String(device[f]);
  showErrors({});
  updateCount();
  dialog.addEventListener("close", () => opener.focus(), { once: true });
  dialog.showModal();
  input("name").focus();
}
