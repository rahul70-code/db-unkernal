// Remembered passwords. Encrypted with an AES key that the browser will not export,
// kept in IndexedDB. This keeps them from being readable in storage; it does not protect
// against someone who can use this browser profile or run script on this page.
const KEY = "dbu.secrets";

type Secrets = Record<string, { iv: string; data: string }>;

const read = (): Secrets => {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}");
  } catch {
    return {};
  }
};
const write = (secrets: Secrets) => localStorage.setItem(KEY, JSON.stringify(secrets));
const toText = (bytes: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const toBytes = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function openKey(): Promise<CryptoKey> {
  const opening = indexedDB.open("dbu", 1);
  opening.onupgradeneeded = () => opening.result.createObjectStore("keys");
  const db = await request(opening);
  const keys = () => db.transaction("keys", "readwrite").objectStore("keys");
  try {
    const existing = await request<CryptoKey | undefined>(keys().get("vault"));
    if (existing) return existing;
    const created = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    try {
      await request(keys().add(created, "vault"));
      return created;
    } catch {
      // Another window added one first.
      return await request<CryptoKey>(keys().get("vault"));
    }
  } finally {
    db.close();
  }
}

let key: Promise<CryptoKey> | undefined;
const vaultKey = () => (key ??= openKey().catch((e) => ((key = undefined), Promise.reject(e))));

// The connection is authenticated with the ciphertext, so a secret moved to another
// host or user in storage will not decrypt.
const params = (id: string, iv: Uint8Array<ArrayBuffer>) => ({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(id) });

export const hasPassword = (id: string) => id in read();

export async function savePassword(id: string, password: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(params(id, iv), await vaultKey(), new TextEncoder().encode(password));
  write({ ...read(), [id]: { iv: toText(iv), data: toText(data) } });
}

export async function loadPassword(id: string): Promise<string | undefined> {
  const secret = read()[id];
  if (!secret) return;
  try {
    const plain = await crypto.subtle.decrypt(params(id, toBytes(secret.iv)), await vaultKey(), toBytes(secret.data));
    return new TextDecoder().decode(plain);
  } catch {
    return;
  }
}

export function forgetPassword(id: string) {
  const secrets = read();
  delete secrets[id];
  write(secrets);
}
