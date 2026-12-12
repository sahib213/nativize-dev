type Column = { name: string; type: string; required: boolean; generated: boolean; defaulted: boolean; max_length: number | null };
export type FixtureTable = { name: string; external_constraints: boolean; columns: Column[] };
const identifier = (value: string) => '"' + value.replaceAll('"', '""') + '"';

function fixtureValue(column: Column, table: string, row: number) {
  const index = 1000 + row;
  if (column.type === "uuid") return `md5(${"'nativize-fixture:" + table.replaceAll("'", "''") + ":" + row + "'"})::uuid`;
  if (["smallint", "integer", "bigint", "numeric", "real", "double precision"].includes(column.type)) return String(index);
  if (column.type === "boolean") return row % 2 === 0 ? "true" : "false";
  if (column.type === "date") return `date '2020-01-01' + ${row}`;
  if (/^timestamp/.test(column.type)) return `timestamp '2020-01-01 00:00:00' + interval '${row} day'`;
  if (column.type === "json" || column.type === "jsonb") return `'{}'::${column.type}`;
  if (["text", "character varying", "character"].includes(column.type)) {
    if (column.max_length && column.max_length < 2) return null;
    const value = /email/i.test(column.name) ? `fixture-${row}@example.invalid` : `Fixture ${row}`;
    return "'" + (column.max_length && value.length > column.max_length ? index.toString(36).slice(-column.max_length) : value) + "'";
  }
  return null;
}

export function buildFixtureSql(tables: FixtureTable[], requested: unknown) {
  const count = Math.max(1, Math.min(20, Math.trunc(Number(requested) || 5)));
  const skipped: string[] = [];
  const inserts: string[] = [];
  for (const table of tables) {
    const columns = table.columns.filter((col) => !col.generated && !col.defaulted);
    const supported = columns.filter((col) => fixtureValue(col, table.name, 1) != null);
    // Keep the starter fixture deliberately conservative. Related rows and
    // application-specific checks need product-specific synthetic recipes.
    if (table.external_constraints || columns.some((col) => col.required && !supported.includes(col)) || !supported.length) {
      skipped.push(table.name);
      continue;
    }
    const values = Array.from({ length: count }, (_, i) => "(" + supported.map((col) => fixtureValue(col, table.name, i + 1)).join(", ") + ")").join(",\n  ");
    inserts.push(`insert into public.${identifier(table.name)} (${supported.map((col) => identifier(col.name)).join(", ")})\nselect generated.* from (values\n  ${values}) as generated\nwhere not exists (select 1 from public.${identifier(table.name)})\non conflict do nothing;`);
  }
  const sql = ["-- Nativize sandbox fixtures. Review and use only on the empty staging project.", "-- Select and execute this whole script in your STAGING SQL editor.", "begin;", "set local statement_timeout = '15s';", "set local lock_timeout = '5s';",
    "-- The synthetic values contain no records or values from the source project.", ...inserts, "commit;", ""].join("\n\n");
  return { sql, skipped, seeded: inserts.length, rowsPerTable: count };
}
