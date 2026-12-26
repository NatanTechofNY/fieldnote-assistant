// Supply the build-time WebAssembly module instead of compiling downloaded
// bytes at runtime. The decoder and JPEG encoder match the Node deployment.
import initialize from "../.cf-build/libheif.cjs";
import wasm from "../.cf-build/libheif.wasm";
import decoder from "heic-decode/lib.js";
import jpeg from "jpeg-js";
let decode: ReturnType<typeof decoder> | undefined;
export default async function convert({buffer, quality}: {buffer:Buffer; quality:number}) {
  decode ??= decoder(initialize({
    instantiateWasm(imports: WebAssembly.Imports, ready: (instance: WebAssembly.Instance) => void) {
      const instance = new WebAssembly.Instance(wasm, imports);
      ready(instance);
      return instance.exports;
    },
  }));
  const raw = await decode.one({buffer});
  return jpeg.encode(raw,Math.floor(quality * 100)).data;
}
