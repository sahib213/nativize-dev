import { advance, newCheckpoint, openCredentials, sealCredentials } from "./background.ts";
import { compareBucket, compareObjects, compareTable, dependencyOrder } from "./inspection.ts";

function equal(a: unknown, b: unknown) {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`Expected ${JSON.stringify(b)} but received ${JSON.stringify(a)}`);
}

Deno.test("verify detects mismatched counts, policies and object metadata", () => {
  const table = { name: "items", rls: true, policies: 2 };
  equal(compareTable(table, { ...table, rls: false, policies: 1 }, "400", "399").issues, ["Row counts differ", "Row-level security differs", "Policy counts differ"]);
  equal(compareTable(table, undefined, null, null).issues, ["Destination table is missing"]);
  equal(compareBucket({ id: "private", public: false, objects: 3 }, { id: "private", public: true, objects: 4 }).issues, ["Bucket visibility differs", "Object counts differ"]);
  equal(compareObjects([{ name: "a", size: "1" }, { name: "b", size: null }, { name: "c", size: "2" }], [{ name: "b", size: "3" }, { name: "c", size: "3" }]), [
    { name: "a", issue: "Missing at destination" }, { name: "b", issue: "File size unavailable" }, { name: "c", issue: "Size differs" },
  ]);
});

Deno.test("background checkpoints preserve cursors and sandbox skips all production data stages", () => {
  const start = newCheckpoint();
  const schema = { done: true, tableNames: ["items"] };
  equal(advance(start, schema, true, true).state.phase, "finalize");
  const data = advance(start, schema, false, true).state;
  const partial = advance(data, { done: false, inserted: 13, cursor: { i: 0, offset: 13 } }, false, true);
  equal(partial.state.cursor, { i: 0, offset: 13 });
  equal(partial.state.totals.rows, 13);
  const auth = advance(partial.state, { done: true, inserted: 2 }, false, true).state;
  equal(auth.totals.rows, 15);
  equal(advance(auth, { done: true, inserted: 2 }, false, false).state.phase, "finalize");
  const storage = advance(auth, { done: true, inserted: 2 }, false, true).state;
  equal(advance(storage, { done: true, uploaded: 2, failedFiles: [{}] }, false, true).state.totals.missed, 1);
});

Deno.test("credentials are encrypted and bound to the job", async () => {
  const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
  const secret = { password: "test-only-password" };
  const sealed = await sealCredentials(secret, key, "job-a");
  equal(sealed.includes(secret.password), false);
  equal(await openCredentials(sealed, key, "job-a"), secret);
  let rejected = false;
  try { await openCredentials(sealed, key, "job-b"); } catch { rejected = true; }
  equal(rejected, true);
  equal(await sealCredentials(secret, key, "job-a") === sealed, false);
});

Deno.test("final sync orders related tables and defers cycles instead of disabling constraints", () => {
  equal(dependencyOrder(["posts", "profiles", "a", "b", "comments"], [
    { child: "posts", parent: "profiles" }, { child: "a", parent: "b" }, { child: "b", parent: "a" }, { child: "comments", parent: "posts" },
  ]), { sorted: ["profiles", "posts", "comments"], deferred: ["a", "b"] });
});
