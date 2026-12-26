import { createRequire } from "node:module";
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
const require = createRequire(import.meta.url);
const path = dirname(createRequire(require.resolve("heic-decode")).resolve("libheif-js/wasm-bundle"));
mkdirSync(".cf-build", {recursive:true});
for (const ext of ["js","wasm"]) copyFileSync(join(path,"libheif-wasm","libheif."+ext),".cf-build/libheif."+(ext === "js" ? "cjs" : ext));
