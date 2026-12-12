export type TableInfo = { name: string; rls: boolean; policies: number; partitioned?: boolean; has_pk?: boolean };
export type BucketInfo = { id: string; public: boolean; objects: number };
export type ObjectInfo = { name: string; size: string | null };

export function compareTable(source: TableInfo, target: TableInfo | undefined, sourceCount: string | null, targetCount: string | null) {
  const issues = [];
  if (!target) issues.push("Destination table is missing");
  else {
    if (sourceCount !== targetCount) issues.push("Row counts differ");
    if (source.rls !== target.rls) issues.push("Row-level security differs");
    if (source.policies !== target.policies) issues.push("Policy counts differ");
  }
  return { kind: "table", name: source.name, source: sourceCount, target: targetCount, issues };
}

export function compareObjects(source: ObjectInfo[], target: ObjectInfo[]) {
  const byName = new Map(target.map((object) => [object.name, object]));
  return source.flatMap((object) => {
    const other = byName.get(object.name);
    if (!other) return [{ name: object.name, issue: "Missing at destination" }];
    if (object.size == null || other.size == null) return [{ name: object.name, issue: "File size unavailable" }];
    return object.size !== other.size ? [{ name: object.name, issue: "Size differs" }] : [];
  });
}

export function compareBucket(source: BucketInfo, target?: BucketInfo) {
  const issues = [];
  if (!target) issues.push("Destination bucket is missing");
  else {
    if (source.public !== target.public) issues.push("Bucket visibility differs");
    if (source.objects !== target.objects) issues.push("Object counts differ");
  }
  return { kind: "bucket", name: source.id, source: source.objects, target: target?.objects ?? null, issues };
}

export function dependencyOrder(tables: string[], edges: { child: string; parent: string }[]) {
  const parents = new Map(Array.from(new Set(tables), (table) => [table, new Set<string>()]));
  for (const { child, parent } of edges) if (child !== parent && parents.has(parent)) parents.get(child)?.add(parent);
  const sorted: string[] = [];
  while (parents.size) {
    const ready = [...parents].filter(([, dependencies]) => !dependencies.size).map(([table]) => table).sort();
    if (!ready.length) break;
    for (const table of ready) { sorted.push(table); parents.delete(table); }
    for (const dependencies of parents.values()) for (const table of ready) dependencies.delete(table);
  }
  return { sorted, deferred: [...parents.keys()].sort() };
}
