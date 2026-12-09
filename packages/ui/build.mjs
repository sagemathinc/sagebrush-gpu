// Build the web UI into dist/web (production: no mock) or dist/web-mock (--mock: the
// whole API runs in the page with demo data, opened with ?mock=1).

import { build } from "esbuild";
import { copyFile, mkdir, rm, stat } from "node:fs/promises";

const mock = process.argv.includes("--mock");
// The machine domain is deploy configuration (each machine's origin is https://m-<id>.<domain>/).
// A production build must be given it; the mock build uses the test default.
const machineDomain = mock ? "machines.invalid" : process.env.MACHINE_DOMAIN ?? "";
if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(machineDomain)) {
  console.error(`build.mjs: set MACHINE_DOMAIN to the machines' domain (e.g. MACHINE_DOMAIN=machines.example.org); got "${machineDomain}"`);
  process.exit(1);
}
// Sagebrush's own origin (its hosts page, where a GPU machine is approved and opened): optional. Unset, the card says
// where to go in words and links nowhere; the mock build uses the test default. Exactly an https origin when set.
const sagebrushOrigin = mock ? "https://sagebrush.invalid" : process.env.SAGEBRUSH_ORIGIN ?? "";
const keysOrigin = mock ? "https://keys.invalid" : process.env.SAGEBRUSH_KEYS_ORIGIN ?? "";
// (exactly an https origin as URL serializes it, a host name with a letter in its last label (no IP), and the value
//  itself is never echoed: a mistaken one could carry credentials)
const isOrigin = (v) => {
  if (!/^https:\/\/[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(v) || !/[a-z]/.test(v.slice(v.lastIndexOf(".") + 1))) return false;
  try { return new URL(v).origin === v; } catch { return false; }
};
if (sagebrushOrigin !== "" && !isOrigin(sagebrushOrigin)) {
  console.error("build.mjs: SAGEBRUSH_ORIGIN must be an https origin with no path, port or credentials (e.g. https://sagebrush.space)");
  process.exit(1);
}
if (keysOrigin !== "" && !isOrigin(keysOrigin)) {
  console.error("build.mjs: SAGEBRUSH_KEYS_ORIGIN must be an https origin with no path, port or credentials (e.g. https://keys.sagebrush.space)");
  process.exit(1);
}
const here = new URL(".", import.meta.url).pathname;
const outdir = `${here}dist/${mock ? "web-mock" : "web"}`;

await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });
await build({
  entryPoints: { app: `${here}src/app/main.ts` },
  bundle: true,
  format: "esm",
  // (code loaded only on demand, such as the demo build's mock backend, goes in its own chunks)
  splitting: true,
  outdir,
  minify: true,
  sourcemap: true,
  // The production map points at sources without embedding them (the mock's text stays out).
  sourcesContent: mock,
  target: "es2022",
  define: { SBGPU_MOCK: String(mock), SBGPU_MACHINE_DOMAIN: JSON.stringify(machineDomain), SBGPU_SAGEBRUSH_ORIGIN: JSON.stringify(sagebrushOrigin), SBGPU_KEYS_ORIGIN: JSON.stringify(keysOrigin) },
  logLevel: "warning",
});
for (const file of ["index.html", "styles.css"]) await copyFile(`${here}web/${file}`, `${outdir}/${file}`);
const { size } = await stat(`${outdir}/app.js`);
console.log(`${outdir}: app.js ${size} bytes`);
