# Aether SDK for TypeScript

The TypeScript port of the Aether plugin SDK. Kernel functions are exposed as asynchronous
methods and JSON values use native TypeScript types. A host adapter must be installed before
calling SDK functions:

```ts
import { installCommandHost, db, Notification, context, log } from "aethersdk";

installCommandHost(async (command, payload) => {
  // Connect this callback to the Aether/Extism `aether::command` host function.
  return await kernelCommand(command, payload);
});

const who = await context.current();
const message = await db.create("message", { channel: "general", body: "Hello" });
await new Notification("New message").link("/chat").send();
await log.info(`Posted by ${JSON.stringify(who)}`);
```

This package intentionally leaves Extism adapter setup to the plugin runtime. Kernel operations
and capability checks remain enforced by the kernel. `call` is also exported for kernel commands
that do not yet have a convenience method. Writes retry database transaction conflicts up to five
times, matching the Rust SDK behavior.

Build with `pnpm build`; generated JavaScript and declarations are written to `dist/`.
