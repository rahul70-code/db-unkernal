// Everything the UI needs to know about each database. The drivers themselves are in crates/.
import { isDestructive } from "./format.ts";

export type EngineId = "postgres" | "mysql" | "redis" | "mongodb" | "cassandra" | "qdrant" | "demo";

export interface Engine {
  label: string;
  port: number;
  user: string;
  database: string;
  /** Form labels; a missing label hides the field. */
  userLabel?: string;
  passwordLabel: string;
  databaseLabel?: string;
  userRequired?: boolean;
  databaseRequired?: boolean;
  authDatabase?: boolean;
  /** What the schema cards are. */
  containers: string;
  /** Editor header and highlighting. */
  title: string;
  language: "postgres" | "mysql" | "cassandra" | "javascript" | "plain";
  starter: string;
  hint: string;
  prompt: (database: string) => string;
  canCancel?: boolean;
  /** The query written by the ▶ button on a card. */
  preview: (container: string) => string;
  /** Asks for confirmation first. A best-effort check, not a security boundary. */
  destructive: (text: string) => boolean;
  /** Whether the text may have changed what the cards show. */
  changesSchema: (text: string) => boolean;
}

const dotted = (name: string, quote: string) =>
  name.split(".").map((part) => `${quote}${part.replaceAll(quote, quote + quote)}${quote}`).join(".");

const sql = {
  userLabel: "User",
  passwordLabel: "Password",
  databaseLabel: "Database",
  containers: "Tables",
  title: "SQL",
  hint: "Write some SQL",
  destructive: isDestructive,
  changesSchema: (text: string) => /\b(create|drop|alter|rename)\b/i.test(text),
};

const SERVERS: Record<Exclude<EngineId, "demo">, Engine> = {
  postgres: {
    ...sql,
    label: "PostgreSQL / pgvector",
    port: 5432,
    user: "postgres",
    database: "postgres",
    userRequired: true,
    databaseRequired: true,
    language: "postgres",
    starter: "SELECT version();",
    prompt: (db) => `${db}=#`,
    canCancel: true,
    preview: (t) => `SELECT * FROM ${dotted(t, '"')} LIMIT 100;`,
  },
  mysql: {
    ...sql,
    label: "MySQL / MariaDB",
    port: 3306,
    user: "root",
    database: "",
    userRequired: true,
    language: "mysql",
    starter: "SELECT VERSION();",
    prompt: () => "mysql>",
    canCancel: true,
    preview: (t) => `SELECT * FROM ${dotted(t, "`")} LIMIT 100;`,
  },
  redis: {
    label: "Redis",
    port: 6379,
    user: "",
    database: "0",
    userLabel: "User (ACL)",
    passwordLabel: "Password",
    databaseLabel: "Database number",
    containers: "Key groups",
    title: "Commands",
    language: "plain",
    starter: "PING\nDBSIZE",
    hint: "Type Redis commands, one per line",
    prompt: (db) => `redis[${db || 0}]>`,
    preview: (group) => (group === "(keys)" ? "SCAN 0 COUNT 100" : `SCAN 0 MATCH "${group.replace(/["\\*?[\]]/g, "\\$&")}:*" COUNT 100`),
    destructive: (text) => /^\s*(del|unlink|flushall|flushdb|shutdown|config|rename|swapdb|migrate)\b/im.test(text),
    changesSchema: (text) => /^\s*(?!get|scan|ping|info|ttl|type|dbsize|exists|hget|lrange|smembers|zrange)\S/im.test(text),
  },
  mongodb: {
    label: "MongoDB",
    port: 27017,
    user: "",
    database: "test",
    userLabel: "User",
    passwordLabel: "Password",
    databaseLabel: "Database",
    authDatabase: true,
    containers: "Collections",
    title: "Query",
    language: "javascript",
    starter: '{"ping": 1}',
    hint: 'Try db.name.find({"field": "value"}), with strict JSON',
    prompt: (db) => `${db || "test"}>`,
    preview: (c) => `db.${c}.find({}).limit(50)`,
    destructive: (text) => /\.(drop|deleteMany|deleteOne)\s*\(|^\s*\{\s*"(drop|dropDatabase|delete)"\s*:/.test(text),
    changesSchema: (text) => /\.(insert|create|drop|update)|"(create|drop|insert)/.test(text),
  },
  cassandra: {
    ...sql,
    label: "Cassandra / ScyllaDB",
    port: 9042,
    user: "cassandra",
    database: "",
    databaseLabel: "Keyspace",
    title: "CQL",
    hint: "Write some CQL",
    language: "cassandra",
    starter: "SELECT release_version FROM system.local;",
    prompt: (keyspace) => `cqlsh${keyspace ? `:${keyspace}` : ""}>`,
    preview: (t) => `SELECT * FROM ${dotted(t, '"')} LIMIT 100;`,
  },
  qdrant: {
    label: "Qdrant (vector)",
    port: 6333,
    user: "",
    database: "",
    passwordLabel: "API key",
    containers: "Collections",
    title: "Request",
    language: "javascript",
    starter: "GET /collections",
    hint: "Write METHOD /path, then a JSON body on the next lines",
    prompt: () => "qdrant>",
    preview: (c) => `POST /collections/${encodeURIComponent(c)}/points/scroll\n{"limit": 50, "with_payload": true}`,
    destructive: (text) => /^\s*delete\b|\/delete\b/i.test(text),
    changesSchema: (text) => /^\s*(put|patch|delete|post)\b/i.test(text),
  },
};

export const ENGINES: Record<EngineId, Engine> = {
  ...SERVERS,
  // Not offered in the type list: it has its own button.
  demo: {
    ...SERVERS.postgres,
    label: "Demo (in your browser)",
    canCancel: false,
    starter: `-- A sample Instagram-like database, running entirely in this tab.
SELECT h.name, count(*) AS posts
FROM post_hashtags ph
JOIN hashtags h ON h.id = ph.hashtag_id
GROUP BY h.name
ORDER BY posts DESC
LIMIT 10;`,
},
};

export const engineOf = (id: EngineId | undefined) => ENGINES[id ?? "postgres"] ?? ENGINES.postgres;
