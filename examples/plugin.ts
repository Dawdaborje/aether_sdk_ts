/// <reference types="@extism/js-pdk" />
import { db, extismEntrypoint, installExtismCommandHost } from "aethersdk";

declare const module: { exports: Record<string, unknown> };

const { command } = Host.getFunctions() as { command(requestOffset: number): number };
installExtismCommandHost(command, Memory);

interface PostMessage { channel: string; body: string }
const postMessage = extismEntrypoint<PostMessage, unknown>(
  input => db.create("message", input),
  Host,
);

module.exports = { post_message: postMessage };
