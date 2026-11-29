#!/usr/bin/env node
/**
 * Release assertion: the SDK must embed BOTH root public keys (`primary` and `backup`) before it is published with the
 * endorsement check meant to be on (docs/design/key-endorsement.md, RUNBOOK.md "Root keys and key endorsement").
 *
 *   node packages/sdk/scripts/assert-roots.mjs            # reads src/roots.ts (no build needed); exit 1 when the list is not complete
 *   node packages/sdk/scripts/assert-roots.mjs --dist     # reads the built dist/index.js instead (what would be published)
 *
 * It never prints anything but key ids and a verdict. Public keys only.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const B64 = /^[A-Za-z0-9_-]{43}$/;

/** `{ ok, problems }` for a list of `{ id, x }` roots. */
export function checkRoots(roots) {
  const problems = [];
  if (!Array.isArray(roots) || roots.length === 0) return { ok: false, problems: ["no root key is embedded (ROOT_PUBLIC_KEYS is empty): the endorsement check is OFF"] };
  for (const id of ["primary", "backup"]) if (!roots.some((r) => r && r.id === id)) problems.push(`the ${id} root is missing`);
  for (const r of roots) if (!r || typeof r.id !== "string" || typeof r.x !== "string" || !B64.test(r.x)) problems.push(`root ${JSON.stringify(r && r.id)} has no valid 43-character base64url public key`);
  const xs = roots.map((r) => r && r.x);
  if (new Set(xs).size !== xs.length) problems.push("two roots have the same public key (the backup must be a different key pair)");
  return { ok: problems.length === 0, problems };
}

function fromSource(dir) {
  const text = readFileSync(join(dir, "src", "roots.ts"), "utf8");
  const body = /ROOT_PUBLIC_KEYS:\s*readonly RootKey\[\]\s*=\s*Object\.freeze\(\[([\s\S]*?)\]\)/.exec(text);
  if (!body) throw new Error("could not find ROOT_PUBLIC_KEYS in src/roots.ts");
  const list = [];
  for (const m of body[1].matchAll(/\{[^{}]*\}/g)) {
    const id = /id:\s*"([^"]*)"/.exec(m[0])?.[1];
    const x = /x:\s*"([^"]*)"/.exec(m[0])?.[1];
    list.push({ id, x });
  }
  return list;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..");
  const roots = process.argv.includes("--dist") ? (await import(pathToFileURL(join(dir, "dist", "index.js")).href)).ROOT_PUBLIC_KEYS : fromSource(dir);
  const { ok, problems } = checkRoots(roots);
  if (!ok) {
    console.error(`NOT READY: ${problems.join("; ")}`);
    process.exit(1);
  }
  console.log(`roots embedded: ${roots.map((r) => r.id).join(", ")}`);
}
