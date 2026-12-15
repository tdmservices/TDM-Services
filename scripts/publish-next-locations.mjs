/**
 * Publishes the next batch of location pages that are still drafts.
 *
 *   NODE_USE_ENV_PROXY=1 node scripts/publish-next-locations.mjs            publish the next batch
 *   NODE_USE_ENV_PROXY=1 node scripts/publish-next-locations.mjs --dry-run  show what would be published
 *   ... --size 30    pages per batch (default 30)
 *   ... --gap 4      least number of days since the last batch (default 4)
 *
 * The pages were written all at once but are released a few at a time, so the
 * site does not gain hundreds of pages in one day. Order is top-down: a page is
 * only published once the page above it (its state, or its city) is published,
 * so nothing goes live without a parent that links to it. Shallower pages go
 * first, then by language and address.
 *
 * It refuses to run if the last batch went out fewer than `gap` days ago, so a
 * task that fires twice cannot publish two batches.
 *
 * The database is reached through the Supabase management API. The session's
 * network proxy supplies the real credential; this file never holds one.
 */
const PROJECT = "mfhjilyfbgrugnlvqnwo";
const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? Number(args[i + 1]) : fallback;
};
const dryRun = args.includes("--dry-run");
const size = flag("--size", 30);
const gapDays = flag("--gap", 4);

async function sql(query) {
  const res = await fetch(`https://api.supabase.com/v1/projects/${PROJECT}/database/query`, {
    method: "POST",
    headers: { Authorization: "Bearer placeholder", "Content-Type": "application/json" },
    body: JSON.stringify({ query }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Database request failed (${res.status}): ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
const key = (row) => `${row.locale}/${row.slug}`;

const rows = await sql("select locale, slug, published, updated_at from public.site_pages order by locale, slug");
const published = new Set(rows.filter((r) => r.published).map(key));
const drafts = rows.filter((r) => !r.published);
console.log(`${published.size} published, ${drafts.length} still drafts.`);

if (drafts.length === 0) {
  console.log("NOTHING LEFT: every page is published.");
  process.exit(0);
}

const last = rows.filter((r) => r.published).map((r) => new Date(r.updated_at).getTime()).sort((a, b) => b - a)[0];
const daysSince = last ? (Date.now() - last) / 86_400_000 : Infinity;
if (!dryRun && daysSince < gapDays) {
  console.log(`TOO SOON: the last batch went out ${daysSince.toFixed(1)} days ago (minimum ${gapDays}). Nothing published.`);
  process.exit(0);
}

const depth = (slug) => slug.split("/").length;
const parentOf = (row) => (depth(row.slug) === 1 ? null : `${row.locale}/${row.slug.split("/").slice(0, -1).join("/")}`);
const ready = drafts
  .filter((row) => {
    const parent = parentOf(row);
    return parent === null || published.has(parent);
  })
  .sort((a, b) => depth(a.slug) - depth(b.slug) || a.locale.localeCompare(b.locale) || a.slug.localeCompare(b.slug));
const batch = ready.slice(0, size);

if (batch.length === 0) {
  console.log("BLOCKED: drafts remain but none has a published page above it. Check these by hand:");
  console.log(drafts.slice(0, 20).map(key).join("\n"));
  process.exit(1);
}

console.log(`${dryRun ? "Would publish" : "Publishing"} ${batch.length}:`);
console.log(batch.map(key).join("\n"));
if (dryRun) process.exit(0);

const pairs = batch.map((row) => `(${quote(row.locale)}, ${quote(row.slug)})`).join(", ");
const done = await sql(`update public.site_pages set published = true, updated_at = now() where (locale, slug) in (${pairs}) and published = false returning locale, slug`);
const left = await sql("select count(*)::int as n from public.site_pages where published = false");
console.log(`PUBLISHED ${done.length} pages. ${left[0].n} drafts remain.`);
if (done.length !== batch.length) {
  console.log(`WARNING: expected ${batch.length}, the database changed ${done.length}.`);
  process.exit(1);
}
