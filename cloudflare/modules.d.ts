declare module "*.txt" {
  const text: string;
  export default text;
}
declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}
declare module "*libheif.cjs" {
  export default function initialize(options: unknown): unknown;
}
declare module "heic-decode/lib.js" {
  export default function decoder(module: unknown): {
    one(input: {buffer: Buffer}): Promise<{width:number; height:number; data:Buffer}>
  };
}
