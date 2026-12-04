# Aether SDK for TypeScript

The TypeScript port of the Aether plugin SDK. Kernel operations are asynchronous and use native
TypeScript JSON values. The SDK includes an Extism host adapter and handler wrapper. For a plugin
entry point, see [`examples/plugin.ts`](examples/plugin.ts):

```ts
import { db, extismEntrypoint, installExtismCommandHost } from "aethersdk";

const { command } = Host.getFunctions();
installExtismCommandHost(command, Memory);

const postMessage = extismEntrypoint(async (input: { channel: string; body: string }) => {
  return db.create("message", input);
}, Host);
module.exports = { post_message: postMessage };
```

Declare the plugin export and host import in `plugin.d.ts` as shown in the example. The Aether
runtime provides the `aether::command` host function; the adapter handles Extism memory pointers
and the JSON `{ command, payload }` envelope.

Kernel operations and capability checks remain enforced by the kernel. `call` is also exported for
kernel commands that do not yet have a convenience method. Writes retry database transaction
conflicts up to five times, matching the Rust SDK behavior.

The package exports the Rust SDK's main module surfaces: `db` and `Model` query/mutation builders,
`Decimal`, `dates` and `Calendar`, `parallel` fan-out/join helpers, `scheduler`, `cache`, `storage`,
`files`, `media`, `http`, `communication`, `notify`, `context`, `events`, `realtime`, `sfu`,
`bridge`, `plugins`, `ai`, `ocr`, `history`, `imports`, `exports`, `report`, `settings`, `i18n`,
`mail`, `records`, and `log`. `MockKernel` installs an in-process command host for plugin logic
that needs to run outside the Aether runtime.

Because JavaScript plugin functions are asynchronous, kernel-backed methods return promises;
calendar helpers, filters and decimal arithmetic are synchronous. Handler entry points can use
`handler.run(fn, rawInput)` to decode JSON input and serialize the output.

Build the SDK with `pnpm build`; generated JavaScript and declarations go to `dist/`. Build the
example WebAssembly plugin with `pnpm build:wasm` after installing the Extism JavaScript compiler
(`extism-js`) and its Binaryen dependency. Extism's JavaScript PDK compiles bundled CommonJS
targeting ES2020 and exposes `Host` and `Memory` for exports and host-function calls. See the
[Extism JavaScript PDK guide](https://github.com/extism/js-pdk) for compiler setup.

Run the SDK tests with `pnpm test`.
