export interface ConnectOptions {
  engine: string;
  authDatabase?: string;
  bridgeUrl: string;
  token: string;
  host: string;
  user: string;
  password: string;
  database: string;
  tls: "disable" | "verify" | "no-verify";
  caPem?: string;
  tlsServerName?: string;
  clientCertPem?: string;
  clientKeyPem?: string;
  readOnly: boolean;
}

export type QueryEvent =
  | { type: "columns"; names: string[] }
  | { type: "rows"; rows: (string | null)[][] }
  | { type: "done"; affected: number | bigint; truncated: boolean };

export type Command =
  | { method: "connect"; options: ConnectOptions }
  | { method: "query"; handle: number; sql: string; limit: number }
  | { method: "schema" | "cancel" | "disconnect"; handle: number };

export type Request = Command & { id: number };

export type Response =
  | { id: number; event: QueryEvent }
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string };
