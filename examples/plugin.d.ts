declare module "main" {
  export function post_message(): I32;
}

declare module "extism:host" {
  interface aether {
    command(requestOffset: I64): I64;
  }
}
