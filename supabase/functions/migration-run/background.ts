export type Phase = "schema" | "data" | "auth" | "storage" | "finalize";
export type JobState = {
  phase: Phase;
  tables: string[];
  cursor: Record<string, unknown>;
  totals: { tables: number; rows: number; users: number; files: number; missed: number; notes: number };
};

export const newCheckpoint = (): JobState => ({ phase: "schema", tables: [], cursor: {}, totals: { tables: 0, rows: 0, users: 0, files: 0, missed: 0, notes: 0 } });

export function advance(checkpoint: JobState, result: Record<string, unknown>, schemaOnly: boolean, hasStorage: boolean) {
  const state: JobState = { ...checkpoint, totals: { ...checkpoint.totals } };
  const count = (key: string) => Array.isArray(result[key]) ? result[key].length : Number(result[key]) || 0;
  state.totals.notes += count("warnings");
  const phase = checkpoint.phase;
  if (phase === "schema") {
    state.tables = Array.isArray(result.tableNames) ? result.tableNames.map(String) : [];
    state.totals.tables = state.tables.length;
  }
  if (phase === "data") state.totals.rows += count("inserted");
  if (phase === "auth") state.totals.users += count("inserted");
  if (phase === "storage") { state.totals.files += count("uploaded"); state.totals.missed += count("failedFiles"); }
  if (result.done !== true) {
    state.cursor = (result.cursor || {}) as Record<string, unknown>;
    return { state, terminal: false };
  }
  state.cursor = {};
  if (phase === "finalize") return { state, terminal: true };
  state.phase = { schema: schemaOnly ? "finalize" : "data", data: "auth", auth: hasStorage ? "storage" : "finalize", storage: "finalize" }[phase] as Phase;
  return { state, terminal: false };
}

function decode(value: string) { return Uint8Array.from(atob(value), (c) => c.charCodeAt(0)); }
function encode(value: ArrayBuffer | Uint8Array) { return btoa(String.fromCharCode(...new Uint8Array(value))); }

async function importKey(encodedKey: string) {
  const key = decode(encodedKey);
  if (key.length !== 32) throw new Error("Invalid background encryption key.");
  return crypto.subtle.importKey("raw", key, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function sealCredentials(value: object, encodedKey: string, project: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(project) }, await importKey(encodedKey), new TextEncoder().encode(JSON.stringify(value)));
  return `${encode(iv)}.${encode(ciphertext)}`;
}

export async function openCredentials<T>(sealed: string, encodedKey: string, project: string): Promise<T> {
  const [iv, ciphertext] = sealed.split(".");
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: decode(iv), additionalData: new TextEncoder().encode(project) }, await importKey(encodedKey), decode(ciphertext));
  return JSON.parse(new TextDecoder().decode(plain));
}
