// Saved connections, shared by the connect form, the side panel and every tab.
import type { Profile } from "./ConnectForm.tsx";

const KEY = "dbu.profiles";

/** What a password belongs to. The display name is deliberately not part of it. */
// PostgreSQL keeps the original form, so passwords saved before other databases still match.
export const identity = (p: Profile) =>
  `${p.engine && p.engine !== "postgres" ? `${p.engine}://` : ""}${p.user}@${p.host}:${p.port}/${p.database}`;
/** Where a remembered client private key is kept in the vault, apart from the password. */
export const keyIdentity = (p: Profile) => `${identity(p)}#client-key`;
export const label = (p: Profile) => p.name || identity(p);

function load(): Profile[] {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "[]");
  } catch {
    return [];
  }
}

let saved: Profile[] | undefined;
const listeners = new Set<() => void>();
export const getProfiles = () => (saved ??= load());
export const subscribeProfiles = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const emit = () => listeners.forEach((listener) => listener());
/** Also called when a remembered password changes: a new array makes React redraw. */
export const notifyProfiles = () => {
  saved = [...getProfiles()];
  emit();
};

function store(next: Profile[]) {
  saved = next;
  localStorage.setItem(KEY, JSON.stringify(next));
  emit();
}
export function upsertProfile(profile: Profile) {
  const all = getProfiles();
  const index = all.findIndex((p) => label(p) === label(profile));
  store(index < 0 ? [...all, profile] : all.map((p, i) => (i === index ? profile : p)));
}
export const removeProfile = (profile: Profile) => store(getProfiles().filter((p) => p !== profile));
