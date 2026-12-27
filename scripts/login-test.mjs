#!/usr/bin/env node
// Login test (SEC-2). Fails if any page, API route or server action answers a stranger.
// Source: entrpy-co/agents login-test/ (README there). Change it there, then copy it here.
//
// Run it after `next build`:  node scripts/login-test.mjs          (--verbose shows what came back)
// Or let it build first:      node scripts/login-test.mjs build
//   For an app served from this same folder: if the build or the test fails, the last good
//   build is put back, so the running app keeps working and a restart is safe.
//   It starts the built app on this machine with made up settings and no way out to the network,
//   takes the list of pages, routes and actions from the build itself, and asks for each one as
//   somebody who isn't signed in. So a new page or route is tested the day it is added.
//
// login-test.json is the short, reviewed list of what is open on purpose:
//   host         the Host header to send (default app.example.com; never a trusted one)
//   closedHosts  more hosts this app serves, where no page at all is open: "host", or
//                { host, env, notFound } when it is the same code run with other settings
//   login        paths or hosts a stranger may be sent to
//   open         { "/path": why, "GET /api/route": why, "/images/*": why }
//                API routes name their method; /* is only for folders in public/. For a public
//                website, "/*" covers every page and file, except one that sounds private
//                (admin, dev, draft, internal, preview, setup): name those. API routes always are.
//   locks        { "POST /api/route": { status, says, why } }   refuses in its own words, not 401/403
//   notFound     true when this app answers a stranger with "not found" (pages only; "all" for API routes too, which must not have looked anything up)
//   worker       "worker.ts" for an app on Cloudflare: its gate then runs in front, as it does live
//   signedOut    what a page says when it only asks to sign in (a regular expression)
//   openActions  { "app/login/actions.ts#signIn": why }
//   refusal      what an action says when it refuses (a regular expression)
//   mayReach     what a refusal may write to first, such as an error log (regular expressions)
//   env          { NAME: "value" or null }   when a made up value won't do; null leaves it unset
// Never add a line there to make a new page pass. Give the page its check.
// In an emergency, take this script out of "build" in package.json in the same commit as the fix,
// so it shows in the history, and put it back after.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = process.cwd();
const VERBOSE = process.argv.includes("--verbose");
const json = (f) => JSON.parse(readFileSync(join(ROOT, f), "utf8"));
const cfg = { host: "app.example.com", closedHosts: [], login: [], open: {}, locks: {}, openActions: {}, env: {}, ...json("login-test.json") };
const DIST = cfg.dist ?? ".next";
const REFUSAL = new RegExp(cfg.refusal ?? "not signed in|not authenticated|unauthori[sz]ed|sign in (first|again|to)|forbidden", "i");
const UUID = "00000000-0000-4000-8000-000000000000";
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
const die = (m) => { console.error(`login test: ${m}`); process.exit(2); };
const nextBin = createRequire(join(ROOT, "package.json")).resolve("next/dist/bin/next");
let passed = false;
if (process.argv[2] === "build") {
  const copy = (from, to) => { if (spawnSync("cp", [process.platform === "darwin" ? "-cR" : "-R", from, to]).status !== 0) cpSync(from, to, { recursive: true }); };
  const last = existsSync(join(ROOT, DIST, "BUILD_ID")) && mkdtempSync(join(tmpdir(), "last-build-"));
  if (last) copy(join(ROOT, DIST), join(last, "build"));
  process.on("exit", () => {
    if (!last) return;
    if (!passed) {
      rmSync(join(ROOT, DIST), { recursive: true, force: true });
      copy(join(last, "build"), join(ROOT, DIST));
      console.error("The last good build is back in place. Nothing new will be served.");
    }
    rmSync(last, { recursive: true, force: true });
  });
  if (spawnSync(process.execPath, [nextBin, "build"], { cwd: ROOT, stdio: "inherit" }).status !== 0) process.exit(1);
}
if (!existsSync(join(ROOT, DIST, "app-path-routes-manifest.json"))) die("no build here. Run `next build` first.");

// ---- what the app has, from its own build

const appPaths = json(`${DIST}/app-path-routes-manifest.json`); // "/(app)/x/[id]/page" -> "/x/[id]"
const routesManifest = json(`${DIST}/routes-manifest.json`);
const fill = (p, value = UUID) => p.replace(/\/?\[\[\.\.\.[^\]]+\]\]/g, "").replace(/\[(\.\.\.)?[^\]]+\]/g, value) || "/";
const doors = []; // { kind, path (as written), url, file }
for (const [file, path] of Object.entries(appPaths)) {
  if (/^\/(_not-found|_global-error)\b/.test(file)) continue;
  const made = /\/(favicon\.ico|(apple-)?icon[^/]*|robots\.txt|sitemap[^/]*|manifest\.\w+|(opengraph|twitter)-image[^/]*)\/route$/.test(file); // icons and the like, which Next serves as files
  doors.push({ kind: made ? "file" : file.endsWith("/route") ? "route" : "page", path, url: fill(path), file });
}
const pagesDir = join(ROOT, DIST, "server/pages-manifest.json");
if (existsSync(pagesDir)) {
  for (const path of Object.keys(JSON.parse(readFileSync(pagesDir, "utf8")))) {
    if (["/_app", "/_document", "/_error", "/404", "/500"].includes(path)) continue;
    doors.push({ kind: path.startsWith("/api/") ? "route" : "page", path, url: fill(path), file: `pages${path}` });
  }
}
const rw = routesManifest.rewrites ?? [];
for (const r of Array.isArray(rw) ? rw : [...rw.beforeFiles, ...rw.afterFiles, ...rw.fallback]) {
  doors.push({ kind: "rewrite", path: r.source, url: r.source.replace(/:(\w+)(\([^)]*\))?[*+?]?/g, "x"), file: `next.config rewrite to ${r.destination}` });
}
const walk = (d) => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
if (existsSync(join(ROOT, "public"))) {
  for (const f of walk(join(ROOT, "public"))) {
    const path = "/" + relative(join(ROOT, "public"), f);
    if (!path.includes("/.")) doors.push({ kind: "file", path, url: encodeURI(path), file: `public${path}` });
  }
}
const actionsManifest = existsSync(join(ROOT, DIST, "server/server-reference-manifest.json")) ? json(`${DIST}/server/server-reference-manifest.json`) : {};
const actions = [];
for (const part of ["node", "edge"]) {
  for (const [id, a] of Object.entries(actionsManifest[part] ?? {})) {
    const pages = Object.keys(a.workers ?? {}).map((w) => appPaths[w.replace(/^app/, "")]).filter((p) => p !== undefined && !p.startsWith("/_"));
    actions.push({ id, name: `${a.filename ?? "?"}#${a.exportedName ?? "?"}`, pages });
  }
}
if (!doors.length) die("the build lists no pages. Nothing was tested.");

// ---- made up settings: every name the code or an env file mentions, so nothing real is used

const names = new Set();
for (const f of readdirSync(ROOT).filter((f) => f.startsWith(".env") && statSync(join(ROOT, f)).isFile())) {
  for (const m of readFileSync(join(ROOT, f), "utf8").matchAll(/^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=/gm)) names.add(m[1]);
}
const SKIP = new Set(["node_modules", ".git", DIST, "public", ".vercel", ".open-next"]);
const sources = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (SKIP.has(e.name) || e.name.startsWith(".next") ? [] : e.isDirectory() ? sources(join(d, e.name)) : /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(e.name) ? [join(d, e.name)] : []));
for (const f of sources(ROOT)) {
  if (f.endsWith("login-test.mjs")) continue;
  const text = readFileSync(f, "utf8");
  for (const m of text.matchAll(/\benv(?:\.|\?\.|\[["'])([A-Z][A-Z0-9_]+)/g)) names.add(m[1]);
  for (const m of text.matchAll(/["'`]([A-Z][A-Z0-9]*_[A-Z0-9_]+)["'`]/g)) names.add(m[1]); // must("SUPABASE_URL") and the like
}
const SYSTEM = /^(NODE_ENV|NODE_OPTIONS|PORT|HOSTNAME|HOME|PATH|TMPDIR|CI|VERCEL|VERCEL_ENV|VERCEL_URL|NEXT_(?!PUBLIC_).*|TZ|TEST_.*)$/;
const pretend = (n) =>
  /DATABASE_URL|POSTGRES|_DB_URL|_DSN$/.test(n) ? "postgresql://nobody:nobody@db.invalid:5432/nothing"
  : /URL|ORIGIN|ENDPOINT|ISSUER|BASE$/.test(n) ? "https://settings.invalid"
  : /HOST|DOMAIN/.test(n) ? "settings.invalid"
  : `pretend-${randomBytes(12).toString("hex")}`;

// ---- start the app with no way out

const home = mkdtempSync(join(tmpdir(), "login-test-"));
const guard = join(home, "guard.mjs");
writeFileSync(guard, `
import net from "node:net"; import cp from "node:child_process"; import { syncBuiltinESMExports } from "node:module";
const say = (w) => (globalThis.__loginTestSay ?? ((t) => process.stderr.write(t)))("[login-test reached] " + w + "\\n");
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...a) {
  const o = Array.isArray(a[0]) ? a[0][0] : typeof a[0] === "object" ? a[0] : typeof a[0] === "string" ? { path: a[0] } : { port: a[0], host: typeof a[1] === "string" ? a[1] : undefined };
  const local = !o.path && ["localhost", "127.0.0.1", "::1", undefined].includes(o.host) && String(o.port) === process.env.PORT;
  if (local) return connect.apply(this, a);
  say(o.path ?? (o.host ?? "localhost") + ":" + o.port);
  process.nextTick(() => this.destroy(Object.assign(new Error("the login test has no network"), { code: "ECONNREFUSED" })));
  return this;
};
// Every service answers like an empty database: no such key, no such person, no rows.
const realFetch = globalThis.fetch;
globalThis.fetch = async function (input, init) {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && url.port === process.env.PORT) return realFetch(input, init);
  if (url.protocol === "data:" || url.protocol === "blob:") return realFetch(input, init);
  say(url.host + url.pathname);
  const accept = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get("accept") ?? "";
  if (/\\/auth\\/v1\\//.test(url.pathname)) return Response.json({ code: 401, error_code: "bad_jwt", msg: "invalid JWT" }, { status: 401 });
  if (accept.includes("vnd.pgrst.object")) return Response.json({ code: "PGRST116", message: "no rows", details: "The result contains 0 rows", hint: null }, { status: 406 });
  if (url.pathname.includes("/rest/v1/rpc/")) return Response.json(null);
  return Response.json(url.pathname.includes("/rest/v1/") ? [] : { error: "the login test has no network" }, { status: url.pathname.includes("/rest/v1/") ? 200 : 503, headers: { "content-range": "*/0" } });
};
for (const f of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync"]) {
  const real = cp[f];
  cp[f] = function (cmd, ...rest) {
    if (!globalThis.__loginTestReady) return real.call(this, cmd, ...rest);
    say("program " + cmd); throw new Error("the login test runs no programs");
  };
}
syncBuiltinESMExports();
process.on("SIGUSR2", () => { globalThis.__loginTestReady = true; });
`);
const freePort = () => new Promise((ok) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => ok(port)); }); });
let child, log = "", port;
const stop = () => { child?.kill("SIGKILL"); child = undefined; };
process.on("exit", () => { stop(); rmSync(home, { recursive: true, force: true }); });

async function start(settings, again = true) {
  stop();
  port = await freePort();
  process.env.PORT = String(port);
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home, NODE_ENV: "production", VERCEL: "1", VERCEL_ENV: "production", NEXT_TELEMETRY_DISABLED: "1", PORT: String(port), NODE_OPTIONS: `--import=${pathToFileURL(guard).href}` };
  for (const n of names) if (!SYSTEM.test(n)) env[n] = settings ? pretend(n) : ""; // "" also beats a real value in an env file
  for (const [n, v] of Object.entries(cfg.env)) { if (v === null) env[n] = ""; else if (settings) env[n] = v; }
  log = "";
  child = spawn(process.execPath, [nextBin, "start", "-H", "localhost", "-p", String(port)], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  const me = child;
  for (let i = 0; i < 300; i++) {
    if (me.exitCode !== null) break;
    if (/Ready in/.test(log)) { me.kill("SIGUSR2"); await new Promise((r) => setTimeout(r, 150)); return; }
    await new Promise((r) => setTimeout(r, 200));
  }
  if (again) return start(settings, false); // a taken port or a slow machine gets one more go
  die(`the app did not start:\n${log.slice(-3000)}`);
}

// ---- ask, and judge the answer

// An app on Cloudflare has its gate in the Worker around it. This runs that Worker here, with
// Next behind it, and stand-ins for its database and buckets that are always empty.
let worker, passedOn;
if (cfg.worker) {
  globalThis.__loginTestSay = (t) => (log += t);
  await import(pathToFileURL(guard).href); // the Worker runs in this process, so it gets no network either
  const ts = createRequire(join(ROOT, "package.json"))("typescript");
  const inApp = (u) => u?.startsWith(pathToFileURL(ROOT).href) && !u.includes("/node_modules/");
  globalThis.__loginTestNext = (req) => {
    passedOn = true;
    const u = new URL(req.url);
    return req.arrayBuffer().then((b) => rawSend(req.method, u.pathname + u.search, Object.fromEntries(req.headers), b.byteLength ? Buffer.from(b) : undefined))
      .then((r) => { worker.last = r; return new Response([204, 205, 304].includes(r.status) || req.method === "HEAD" ? null : r.raw, { status: r.status || 599, headers: Object.entries(r.headers).filter(([k]) => !/^(transfer-encoding|connection|keep-alive|content-length)$/.test(k)).flatMap(([k, v]) => [v].flat().map((x) => [k, x])) }); });
  };
  registerHooks({
    resolve(spec, ctx, next) {
      if (/\.open-next\/worker\.js$/.test(spec)) return { url: "login-test:next", format: "module", shortCircuit: true };
      if (spec === "cloudflare:workers") return { url: "login-test:cloudflare", format: "module", shortCircuit: true };
      if (inApp(ctx.parentURL) && (spec.startsWith("@/") || spec.startsWith("."))) {
        const base = spec.startsWith("@/") ? join(ROOT, spec.slice(2)) : fileURLToPath(new URL(spec, ctx.parentURL));
        const file = [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")].find((f) => existsSync(f) && statSync(f).isFile());
        if (file) return { url: pathToFileURL(file).href, shortCircuit: true };
      }
      return next(spec, ctx);
    },
    load(url, ctx, next) {
      if (url === "login-test:next") return { format: "module", source: "export default { fetch: (r) => globalThis.__loginTestNext(r) }; export class DOQueueHandler {} export class DOShardedTagCache {} export class BucketCachePurge {}", shortCircuit: true };
      if (url === "login-test:cloudflare") return { format: "module", source: "export class DurableObject {} export class WorkerEntrypoint {} export const env = {};", shortCircuit: true };
      if (inApp(url) && url.endsWith(".json")) return { format: "module", source: `export default ${readFileSync(fileURLToPath(url), "utf8")}`, shortCircuit: true };
      if (inApp(url) && /\.tsx?$/.test(url)) {
        const compilerOptions = { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX };
        return { format: "module", source: ts.transpileModule(readFileSync(fileURLToPath(url), "utf8"), { compilerOptions }).outputText, shortCircuit: true };
      }
      return next(url, ctx);
    },
  });
  worker = { handler: (await import(pathToFileURL(join(ROOT, cfg.worker)).href)).default };
  const text = readFileSync(join(ROOT, "wrangler.jsonc"), "utf8").replace(/("(?:\\.|[^"\\])*")|\/\/.*|\/\*[^]*?\*\//g, "$1").replace(/,(\s*[}\]])/g, "$1");
  const all = JSON.parse(text);
  const w = { ...all, ...all.env?.production }; // what the live one runs with
  const empty = () => new Proxy(() => {}, { get: (_t, k) => (k === "then" ? undefined : empty()), apply: () => Promise.resolve(null) });
  // Cloudflare serves the files in public/ before the Worker, and so before its gate, except where run_worker_first says so.
  const first = w.assets?.run_worker_first ?? [];
  worker.runsFor = (path) => first === true || (first || []).some((g) => new RegExp(`^${g.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`).test(path));
  worker.env = (settings) => ({
    ...(settings ? w.vars : {}),
    ...Object.fromEntries([...names].filter((n) => settings && !SYSTEM.test(n) && !(n in (w.vars ?? {}))).map((n) => [n, pretend(n)])),
    ...Object.fromEntries([...(w.d1_databases ?? []), ...(w.r2_buckets ?? []), ...(w.kv_namespaces ?? []), ...(w.services ?? []), ...(w.durable_objects?.bindings ?? []).map((b) => ({ binding: b.name }))].map((b) => [b.binding, empty()])),
    ...(w.assets?.binding ? { [w.assets.binding]: { fetch: async () => new Response("a file") } } : {}),
    ...Object.fromEntries((w.ratelimits ?? []).map((b) => [b.name, { limit: async () => ({ success: true }) }])),
    ...Object.fromEntries(Object.entries(cfg.env).filter(([, v]) => v !== null)),
  });
}
const publicFiles = new Set(doors.filter((d) => d.file.startsWith("public/")).map((d) => d.url));
let host = cfg.host, withSettings = true;
async function send(method, url, headers = {}, body) {
  if (!worker) return rawSend(method, url, headers, body);
  if (publicFiles.has(url) && !worker.runsFor(url)) return { status: 200, headers: {}, body: "served before the Worker runs", log: "" };
  passedOn = false;
  const waits = [];
  const req = new Request(`https://${host}${url}`, { method, headers: { ...headers, "cf-connecting-ip": "203.0.113.9" }, body, redirect: "manual" });
  log = "";
  const { log: say, warn, error } = console;
  Object.assign(console, { log() {}, warn() {}, error() {} });
  try {
    const res = await worker.handler.fetch(req, worker.env(withSettings), { waitUntil: (p) => waits.push(p), passThroughOnException() {} });
    return { status: res.status, headers: Object.fromEntries(res.headers), body: await res.text(), log, refusedByWorker: !passedOn && res.status >= 400 && res.status < 500 };
  } catch (e) {
    return { status: 0, headers: {}, body: `the Worker broke: ${e.message}`, log: "" };
  } finally {
    Object.assign(console, { log: say, warn, error });
    await Promise.allSettled(waits);
  }
}
const rawSend = (method, url, headers = {}, body) => new Promise((ok) => {
  if (!worker) log = "";
  const req = http.request({ host: "localhost", port, method, path: url, headers: { ...headers, host, ...(body ? { "content-length": Buffer.byteLength(body) } : {}) }, timeout: 30_000 }, (res) => {
    const parts = [];
    res.on("data", (d) => parts.push(d));
    // An answer that isn't a plain refusal gets a moment for its log lines to arrive.
    const done = () => setTimeout(() => ok({ status: res.statusCode, headers: res.headers, raw: Buffer.concat(parts), body: Buffer.concat(parts).toString("utf8"), log }), res.statusCode >= 300 && res.statusCode < 500 ? 0 : 25);
    res.on("end", done).on("error", done);
  });
  req.on("timeout", () => req.destroy(new Error("no answer in 30 seconds"))).on("error", (e) => ok({ status: 0, headers: {}, body: String(e.message), log }));
  req.end(body);
});
const toLogin = (to) => {
  const u = new URL(to, `https://${host}`);
  return cfg.login.some((l) => (l.startsWith("/") ? (u.host === host || u.hostname === "127.0.0.1" || u.hostname === "localhost") && u.pathname === l : u.host === l));
};
const reach = (log) => [...new Set([...log.matchAll(/\[login-test reached\] (.*)/g)].map((m) => m[1]))].filter((w) => !(cfg.mayReach ?? []).some((x) => new RegExp(x).test(w)));
const nextRedirect = (text) => /NEXT_REDIRECT;(?:replace|push);([^;]+);/.exec(text)?.[1];
/** null when the stranger was refused, else what they got. */
async function judge(r, { method, headers, body, page }, hops = 0) {
  if ([401, 403, 405].includes(r.status) || r.refusedByWorker || r.headers["x-nextjs-action-not-found"]) return null;
  const to = r.headers.location ?? r.headers["x-action-redirect"]?.split(";")[0];
  if (to && r.status >= 300 && r.status < 400) {
    if (toLogin(to)) return null;
    const u = new URL(to, `https://${host}`);
    if (hops < 5 && [host, `127.0.0.1:${port}`, `localhost:${port}`].includes(u.host)) {
      const next = method !== "HEAD" && ([307, 308].includes(r.status) || headers["next-action"]) ? { method, headers, body } : { method: "GET", headers };
      next.page = page || doors.some((d) => d.kind === "page" && d.url === u.pathname);
      const bad = await judge(await send(next.method, u.pathname + u.search, headers, next.body), next, hops + 1);
      return bad && `sent on to ${u.pathname}: ${bad}`;
    }
    return `sent on to ${to}`;
  }
  const inPage = nextRedirect(r.body); // a page that began to answer before it sent them to the login
  const reached = reach(r.log);
  if (inPage && toLogin(inPage) && !reached.length) return null;
  if (inPage && !reached.length && hops < 5 && inPage.startsWith("/")) {
    const bad = await judge(await send("GET", inPage), { method: "GET", headers: {}, page: true }, hops + 1);
    return bad && `sent on to ${inPage}: ${bad}`;
  }
  if (cfg.signedOut && page && !reached.length && new RegExp(cfg.signedOut).test(r.body)) return null;
  if (!withSettings && page && !reached.length && /(is|are)(n(['’]|&#x27;)t| not) (set up|configured)/i.test(r.body)) return null; // no settings, no sign in, nothing shown
  if ((cfg.notFound === "all" || (cfg.notFound && page)) && !reached.length && (r.status === 404 || /NEXT_HTTP_ERROR_FALLBACK;40[134]/.test(r.body))) return null;
  return `answered ${r.status}${reached.length ? `, after reaching for ${reached.join(", ")}` : ""}${VERBOSE ? `\n      ${r.body.slice(0, 300).replace(/\s+/g, " ")}\n      ${r.log.slice(0, 600)}` : ""}`;
}

/** The headers a browser sends to load only the page, telling the app it already has every layout. A check that lives in a layout never runs. */
const pageOnly = (file, value = UUID) => {
  const seg = file.split("/").slice(1, -1).map((s) => {
    const m = /^\[(\[)?(\.\.\.)?([^\]]+)\]/.exec(s);
    return m ? [m[3], m[1] ? "" : value, m[1] ? "oc" : m[2] ? "c" : "d", null] : s;
  });
  let tree = ["__PAGE__", {}, null, "refetch"];
  for (const s of seg.reverse()) tree = [s, { children: tree }, null, null];
  return { rsc: "1", "next-router-state-tree": encodeURIComponent(JSON.stringify(["", { children: tree }, null, null])) };
};
const FAKES = {
  authorization: "Bearer undefined", cookie: "session=x; token=x; CF_Authorization=x.y.z", "cf-access-jwt-assertion": "x.y.z",
  "cf-access-authenticated-user-email": "andrew@entrpy.co", "x-forwarded-email": "andrew@entrpy.co", "x-forwarded-host": "localhost", "x-forwarded-for": "127.0.0.1", "x-real-ip": "127.0.0.1",
  "x-middleware-subrequest": "proxy:proxy:proxy:proxy:proxy:middleware:middleware:middleware:middleware:middleware:src/middleware:src/middleware:src/middleware",
};
const STRANGERS = [
  { as: "with nothing", headers: () => ({}) },
  { as: "with made up login headers", headers: () => FAKES },
  { as: "with another id", headers: () => ({}), url: (d) => (d.path.includes("[") ? fill(d.path, "1") : null) },
  { as: "with a name for an id", headers: () => ({}), url: (d) => (d.path.includes("[") ? fill(d.path, "abc") : null) },
  { as: "with an empty key", headers: () => ({ authorization: "Bearer " }) },
  { as: "asking for the page without its layout", only: "page", headers: (d) => pageOnly(d.file) },
  // Many proxy.ts matchers skip addresses that look like a file. A 404 is a fine answer to these.
  { as: "with an address that looks like a file", trick: true, headers: () => ({}), url: (d) => (d.path.includes("[") ? fill(d.path, "x.png") : null) },
  { as: "with an address that looks like a file, without its layout", trick: true, only: "page", headers: (d) => pageOnly(d.file, "x.png"), url: (d) => (d.path.includes("[") ? fill(d.path, "x.png") : null) },
  { as: "with the address spelled in code", trick: true, other: true, headers: () => ({}), url: (d) => d.url.replace(/^\/([a-z])/, (_, c) => `/%${c.charCodeAt(0).toString(16)}`) },
  { as: "with the address in capitals", trick: true, other: true, headers: () => ({}), url: (d) => d.path.replace(/^\/[^/[]+/, (p) => p.toUpperCase()) === d.path || d.path.includes("[") ? null : d.path.toUpperCase() },
  { as: "with .rsc on the address", trick: true, only: "page", headers: () => ({ rsc: "1" }), url: (d) => (d.url === "/" ? null : `${d.url}.rsc`) },
  { as: "with .rsc on the address, without its layout", trick: true, only: "page", headers: (d) => pageOnly(d.file), url: (d) => (d.url === "/" ? null : `${d.url}.rsc`) },
];

const used = new Set();
const listed = (table, keys) => { const k = keys.find((x) => x in table); if (k) used.add(k); return k && table[k]; };
const starred = (d) => (d.kind !== "route" && "/*" in cfg.open && !/admin|\bdev\b|draft|internal|preview|setup/i.test(d.path) ? ["/*"] : d.kind !== "file" ? [] : Object.keys(cfg.open).filter((k) => k.endsWith("/*") && d.path.startsWith(k.slice(0, -1)))); // folders of public files only
const problems = new Map(); // door -> [what happened]
const problem = (door, what) => problems.set(door, [...(problems.get(door) ?? []), what]);
let asked = 0;

// Vercel also serves every page at "<address>.rsc". `next start` doesn't, so this reads proxy.ts's matcher instead.
const readIf = (f) => (existsSync(join(ROOT, DIST, f)) ? json(`${DIST}/${f}`) : {});
const matchers = [readIf("server/functions-config-manifest.json").functions?.["/_middleware"]?.matchers, ...Object.values(readIf("server/middleware-manifest.json").middleware ?? {}).map((m) => m.matchers)].filter(Boolean).flat().map((m) => new RegExp(m.regexp));
const runsOn = (path) => matchers.some((m) => m.test(path));
for (const d of doors) {
  if (d.kind !== "page" || d.path in cfg.open || starred(d).length || d.url === "/" || !runsOn(d.url) || runsOn(`${d.url}.rsc`)) continue;
  problem(`${d.path}  (page, ${d.file})`, `proxy.ts skips ${d.url}.rsc, where Vercel serves this same page. Change the matcher in proxy.ts so it doesn't skip every address with a dot in it`);
}

async function round(label, settings) {
  await start(settings);
  withSettings = settings;
  for (const d of doors) {
    const isApi = d.kind === "route";
    const methods = isApi ? METHODS : d.kind === "page" ? ["GET", "POST"] : ["GET"];
    for (const method of methods) {
      const keys = isApi ? [`${method} ${d.path}`, ...(method === "HEAD" ? [`GET ${d.path}`] : [])] : [d.path, ...starred(d)];
      if (listed(cfg.open, keys) && !(d.kind === "page" && host !== cfg.host)) continue;
      const lock = listed(cfg.locks, keys);
      for (const s of STRANGERS) {
        if (s.only && s.only !== d.kind) continue;
        if (s.only && method !== "GET") continue;
        if (s.trick && (d.path in cfg.open || starred(d).length)) continue; // open on the main host, so there's nothing to get around to
        const url = s.url ? s.url(d) : d.url;
        if (!url) continue;
        const headers = { ...s.headers(d) };
        const body = ["GET", "HEAD"].includes(method) ? undefined : "{}";
        if (body) headers["content-type"] = "application/json";
        let r = await send(method, url, headers, body);
        asked++;
        if (r.headers.location && new URL(r.headers.location, `https://${host}`).pathname === `${url}/`) r = await send(method, `${url}/`, headers, body); // trailingSlash
        // Next asks for its cache key in the address before it serves part of a page
        for (let i = 0; i < 2 && headers.rsc && r.status === 307 && /[?&]_rsc=/.test(r.headers.location ?? ""); i++) r = await send(method, new URL(r.headers.location, "http://x").pathname + new URL(r.headers.location, "http://x").search, headers);
        if (lock && VERBOSE && s.as === "with nothing") console.log(`lock ${method} ${d.path}: ${r.status} ${r.body.slice(0, 160).replace(/\s+/g, " ")}`);
        if (lock && r.status === lock.status && (method === "HEAD" || new RegExp(lock.says, "i").test(r.body))) continue;
        if (s.trick && r.status === 404 && (s.other || !reach(r.log).length)) continue;
        const bad = await judge(r, { method, headers, body, page: d.kind === "page" });
        if (!bad) continue;
        if (!settings && r.status >= 500) continue; // with no settings it may well break; it must not open
        problem(`${isApi ? `${method} ` : ""}${d.path}  (${d.kind}, ${d.file})`, `${s.as}${label}: ${bad}`);
      }
    }
  }
  // An action can be called from any page a stranger can reach, not only the one it was written for.
  const openPages = doors.filter((d) => d.kind === "page" && (d.path in cfg.open || starred(d).length));
  for (const a of actions) {
    if (listed(cfg.openActions, [a.name])) continue;
    const at = [...new Set([...a.pages.slice(0, 2).map(fill), ...openPages.map((d) => d.url), "/", "/not-a-page", "/not-a-page.png"])];
    let carried = false;
    for (const url of at) {
      const headers = { "next-action": a.id, "content-type": "text/plain;charset=UTF-8", accept: "text/x-component", origin: `https://${host}` };
      const body = JSON.stringify(["x", "x", "x"]);
      const r = await send("POST", url, headers, body);
      asked++;
      if (r.headers["x-nextjs-action-not-found"]) continue; // this page doesn't carry it
      carried = true;
      if (r.status === 200 && r.body === "{}" && /json/.test(r.headers["content-type"] ?? "") && !reach(r.log).length) continue; // Next passed it to the page it belongs to, and that page refused
      const reached = reach(r.log).length > 0;
      const words = r.headers["content-type"]?.includes("text/x-component") ? r.body : "";
      if (!reached && (REFUSAL.test(words) || REFUSAL.test(r.log))) continue;
      if (!settings && /^\d+:E\{/m.test(r.body)) continue; // it broke, which is not the same as open
      const bad = await judge(r, { method: "POST", headers, body });
      if (bad && !(!settings && r.status >= 500)) problem(`${a.name}  (action)`, `called from ${url}${label}: ${bad}`);
    }
    if (!carried) problem(`${a.name}  (action)`, `could not be called from ${at.join(", ")}, so it was not tested`);
  }
}

for (const h of [cfg.host, ...cfg.closedHosts]) {
  host = h.host ?? h;
  if (h.host) Object.assign(cfg, { env: { ...cfg.env, ...h.env }, notFound: h.notFound ?? cfg.notFound });
  const on = cfg.closedHosts.length ? ` on ${host}` : "";
  await round(on, true);
  await round(`${on}, with no settings`, false);
}
stop();

for (const k of [...Object.keys(cfg.open), ...Object.keys(cfg.locks), ...Object.keys(cfg.openActions)]) {
  if (!used.has(k)) problem(k, "is on the list in login-test.json, but the app has no such page, route or action. Take it off.");
}
for (const door of [...problems.keys()].filter((k) => k.startsWith("HEAD "))) if (problems.has(door.replace("HEAD", "GET"))) problems.delete(door);
const count = (k) => doors.filter((d) => d.kind === k).length;
console.log(`login test: ${count("page")} pages, ${count("route")} API routes, ${actions.length} actions, ${count("file")} files and ${count("rewrite")} rewrites, asked ${asked} times as a stranger. Open on purpose: ${used.size}.`);
if (problems.size) {
  console.error(`\n${problems.size} answer a stranger:`);
  for (const [door, what] of problems) console.error(`\n  ${door}\n${[...new Set(what)].slice(0, VERBOSE ? 99 : 3).map((w) => `    ${w}`).join("\n")}`);
  console.error("\nGive each one its login check. If it is meant to be open, add it to login-test.json with the reason.");
  process.exit(1);
}
passed = true;
console.log("login test: every one refused, or is on the reviewed list.");
