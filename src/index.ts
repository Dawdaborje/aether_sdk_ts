/** Aether SDK for TypeScript.
 *
 * Install the kernel command host once when the plugin starts. Every SDK operation is
 * an asynchronous call because the Extism host boundary is asynchronous in JavaScript.
 */
export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json };
export type Value = Json;
export type Result<T> = Promise<T>;
export const json = <T extends Json>(value: T): T => value;
export type CommandHost = (command: string, payload: Json) => Promise<Json>;

let host: CommandHost | undefined;
export function installCommandHost(commandHost: CommandHost): () => void {
  host = commandHost;
  return () => {
    if (host === commandHost) host = undefined;
  };
}
/** Install the raw string host function used by Rust's aether::command Extism import. */
export function installRawCommandHost(
  commandHost: (request: string) => string | Promise<string>,
): () => void {
  return installCommandHost(async (command, payload) => {
    const response = await commandHost(JSON.stringify({ command, payload }));
    try {
      return JSON.parse(response) as Json;
    } catch (error) {
      throw new AetherError(
        `kernel returned invalid JSON: ${String(error)}`,
        "json",
      );
    }
  });
}
export interface ExtismMemoryApi {
  fromString(value: string): { offset: number };
  find(offset: number): { readString(): string };
}
/** Adapt the `aether::command` function exported through Extism's Host.getFunctions(). */
export function installExtismCommandHost(
  command: (requestOffset: number) => number,
  memory: ExtismMemoryApi,
): () => void {
  return installRawCommandHost((request) => {
    const requestMemory = memory.fromString(request);
    const responseOffset = command(requestMemory.offset);
    return memory.find(responseOffset).readString();
  });
}
export interface ExtismIo {
  inputString(): string;
  outputString(value: string): void;
}
/** Create a zero-argument Extism export which reads its input and writes the handler result. */
export function extismEntrypoint<I, O>(
  fn: (input: I) => O | Promise<O>,
  io: ExtismIo,
): () => Promise<void> {
  return async () => {
    io.outputString(await runHandler(fn, io.inputString()));
  };
}

export class AetherError extends Error {
  constructor(
    message: string,
    readonly kind = "kernel",
  ) {
    super(message);
    this.name = "AetherError";
  }
  static fromReply(reply: Json): AetherError | undefined {
    if (
      reply &&
      typeof reply === "object" &&
      !Array.isArray(reply) &&
      !("ok" in reply)
    ) {
      const r = reply as Record<string, Json>;
      if (typeof r.error === "string" && typeof r.kind === "string") {
        const known = new Set([
          "capability",
          "model",
          "invalid_payload",
          "not_implemented",
          "unknown_command",
          "db",
          "denied",
          "refused",
        ]);
        return new AetherError(r.error, known.has(r.kind) ? r.kind : "kernel");
      }
    }
    return undefined;
  }
  /** Convert an internal failure into a message intended for the caller. */
  or(fallback: string): AetherError {
    return this.kind === "message" ||
      this.kind === "denied" ||
      this.kind === "refused"
      ? this
      : new AetherError(fallback, "message");
  }
  static message(message: string): AetherError {
    return new AetherError(message, "message");
  }
  static msg(message: string): AetherError {
    return AetherError.message(message);
  }
}

const writes = new Set([
  "db::create",
  "db::update",
  "db::delete",
  "db::increment",
  "db::upsert",
  "db::relate",
  "db::unrelate",
  "db::mutate",
  "db::transaction",
]);
export async function call<T = Json>(
  command: string,
  payload: Json = {},
): Promise<T> {
  if (!host)
    throw new AetherError(
      "No Aether kernel command host has been installed",
      "host",
    );
  let last: AetherError | undefined;
  for (let attempt = 0; attempt < (writes.has(command) ? 5 : 1); attempt++) {
    const reply = await host(command, payload);
    const failure = AetherError.fromReply(reply);
    if (!failure) return reply as T;
    if (
      writes.has(command) &&
      failure.kind === "db" &&
      /Transaction conflict|can be retried/.test(failure.message)
    ) {
      last = failure;
      continue;
    }
    throw failure;
  }
  throw last ?? new AetherError("no answer", "host");
}
const data = <T = Json>(reply: any): T => reply?.data as T;
const obj = (x: unknown): Json => x as Json;

export const cache = {
  async get<T = Json>(key: string): Promise<T | null> {
    const r = await call<any>("cache::get", { key });
    return r?.data ?? null;
  },
  async set(key: string, value: Json, ttl_secs?: number): Promise<void> {
    await call("cache::set", {
      key,
      value,
      ...(ttl_secs === undefined ? {} : { ttl_secs }),
    });
  },
  async invalidate(key: string): Promise<boolean> {
    return (
      Number(
        data<any>(await call("cache::invalidate", { key }))?.removed ?? 0,
      ) > 0
    );
  },
  async invalidatePrefix(prefix: string): Promise<number> {
    return Number(
      data<any>(await call("cache::invalidate", { prefix }))?.removed ?? 0,
    );
  },
  async clear(): Promise<number> {
    return Number(data<any>(await call("cache::clear"))?.removed ?? 0);
  },
};
export const bridge = {
  call<T = Json>(bridge: string, action: string, params: Json): Promise<T> {
    return call<T>("bridge::call", { bridge, action, params });
  },
};
export const events = {
  async emit(event: string, payload: Json): Promise<void> {
    await call("events::emit", { event, payload });
  },
  async subscribe(event: string, fn: string): Promise<void> {
    await call("events::subscribe", { event, function: fn });
  },
  async unsubscribe(event: string): Promise<boolean> {
    return Boolean(
      data<any>(await call("events::unsubscribe", { event }))?.removed,
    );
  },
};
export const storage = {
  async write(key: string, text: string): Promise<void> {
    await call("storage::write", { key, text });
  },
  async writeBytes(key: string, bytes: Uint8Array): Promise<void> {
    await call("storage::write", { key, base64: toBase64(bytes) });
  },
  async read(key: string): Promise<string | null> {
    const d = data<any>(await call("storage::read", { key }));
    return d?.text ?? null;
  },
  async readBytes(key: string): Promise<Uint8Array | null> {
    const d = data<any>(
      await call("storage::read", { key, encoding: "base64" }),
    );
    return d?.base64 == null ? null : fromBase64(d.base64);
  },
  async delete(key: string): Promise<void> {
    await call("storage::delete", { key });
  },
  async list(prefix?: string): Promise<any[]> {
    return (
      data<any[]>(
        await call("storage::list", prefix === undefined ? {} : { prefix }),
      ) ?? []
    );
  },
};
export const media = {
  async protect(key: string): Promise<void> {
    await call("media::protect", { key });
  },
  async release(key: string): Promise<void> {
    await call("media::release", { key });
  },
  async store(name: string, bytes: Uint8Array): Promise<any> {
    return data(await call("media::store", { name, base64: toBase64(bytes) }));
  },
  async read(key: string): Promise<Uint8Array> {
    const d = data<any>(await call("media::read", { key }));
    return fromBase64(d.base64);
  },
};
export const files = {
  /** The last part of a changed file's path: `inbox/a.csv` gives `a.csv`. */
  fileName(change: { path: string }): string {
    return change.path.split("/").pop() ?? change.path;
  },
  isDeleted(change: { event: string }): boolean {
    return change.event === "deleted";
  },
  async read(path: string): Promise<string | null> {
    return (await call<any>("fs::read", { path }))?.data?.text ?? null;
  },
  async readBytes(path: string): Promise<Uint8Array | null> {
    const b = (await call<any>("fs::read", { path, encoding: "base64" }))?.data
      ?.base64;
    return b == null ? null : fromBase64(b);
  },
  async write(path: string, text: string): Promise<void> {
    await call("fs::write", { path, text });
  },
  async writeBytes(path: string, bytes: Uint8Array): Promise<void> {
    await call("fs::write", { path, base64: toBase64(bytes) });
  },
  async list(path = ""): Promise<any[]> {
    return (await call<any>("fs::list", { path }))?.data ?? [];
  },
  async stat(path: string): Promise<any | null> {
    const d = (await call<any>("fs::stat", { path }))?.data;
    return d == null ? null : { ...d, name: path.split("/").pop(), path };
  },
  async rename(from: string, to: string): Promise<void> {
    await call("fs::rename", { from, to });
  },
  async renameOver(from: string, to: string): Promise<void> {
    await call("fs::rename", { from, to, overwrite: true });
  },
  async delete(path: string): Promise<void> {
    await call("fs::delete", { path });
  },
};
export interface Changed {
  watch: string;
  path: string;
  event: "created" | "modified" | "deleted";
  size: number | null;
  modified_ns: string | null;
}
export interface FileEntry {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  modified_ns: string | null;
}
export interface StoredMedia {
  key: string;
  name: string;
  mime: string;
  size: number;
}
export interface Sent {
  jobs: string[];
}
export interface Enqueued {
  id: string;
  created: boolean;
}
export type Audience = "members" | "everyone" | "caller" | { actors: string[] };
export const Audience = {
  Members: "members" as Audience,
  Everyone: "everyone" as Audience,
  Caller: "caller" as Audience,
  actors: (actors: string[]): Audience => ({ actors }),
};
export type NotificationLevel = "info" | "success" | "warning" | "error";
export const Level = {
  Info: "info" as NotificationLevel,
  Success: "success" as NotificationLevel,
  Warning: "warning" as NotificationLevel,
  Error: "error" as NotificationLevel,
};
export class Notification {
  private fields: Record<string, Json>;
  constructor(title: string) {
    this.fields = { title, level: "info", audience: "members" };
  }
  body(body: string): this {
    this.fields.body = body;
    return this;
  }
  link(link: string): this {
    this.fields.link = link;
    return this;
  }
  level(level: NotificationLevel): this {
    this.fields.level = level;
    return this;
  }
  payload(payload: Json): this {
    this.fields.payload = payload;
    return this;
  }
  to(audience: Audience): this {
    this.fields.audience = audience;
    return this;
  }
  expiresInSecs(seconds: number): this {
    this.fields.expires_in_secs = seconds;
    return this;
  }
  async send(): Promise<string> {
    const r = await call<any>("notify::send", this.fields);
    if (typeof r.id !== "string")
      throw new AetherError("the kernel did not return the notification's id");
    return r.id;
  }
}
export const notify = {
  send(notification: Notification): Promise<string> {
    return notification.send();
  },
};
export const realtime = {
  async publish(
    topic: string,
    event: string,
    payload: Json,
    except_user?: string,
  ): Promise<number> {
    const r = await call<any>("realtime::publish", {
      topic,
      event,
      payload,
      ...(except_user ? { except_user } : {}),
    });
    return Number(r?.seq ?? 0);
  },
  async dropMember(topic: string, user: string): Promise<number> {
    return Number(
      (await call<any>("realtime::drop", { topic, user }))?.dropped ?? 0,
    );
  },
  async presence(topic: string): Promise<string[]> {
    return (await call<any>("realtime::presence", { topic }))?.users ?? [];
  },
  async presenceState(
    topic: string,
  ): Promise<{ users: string[]; idle: string[]; active(): string[] }> {
    const r = await call<any>("realtime::presence", { topic });
    const users = r.users ?? [],
      idle = r.idle ?? [];
    return {
      users,
      idle,
      active: () => users.filter((u: string) => !idle.includes(u)),
    };
  },
};
export const sfu = {
  async room(room: string): Promise<any[]> {
    return (await call<any>("sfu::room", { room }))?.participants ?? [];
  },
  async mute(room: string, user: string, kind: string): Promise<void> {
    await call("sfu::mute", { room, user, kind });
  },
  async remove(room: string, user: string, reason: string): Promise<void> {
    await call("sfu::remove", { room, user, reason });
  },
  async end(room: string, reason: string): Promise<void> {
    await call("sfu::end", { room, reason });
  },
  async lock(room: string, locked: boolean): Promise<void> {
    await call("sfu::lock", { room, locked });
  },
};
export const settings = {
  async getMany(keys: string[]): Promise<Record<string, Json>> {
    return (
      data<Record<string, Json>>(await call("settings::get", { keys })) ?? {}
    );
  },
  async get(key: string): Promise<Json | null> {
    const x = (await this.getMany([key]))[key];
    return x ?? null;
  },
  async getText(key: string): Promise<string | null> {
    const x = await this.get(key);
    return typeof x === "string" && x.trim() ? x.trim() : null;
  },
  async set(key: string, value: Json): Promise<void> {
    await call("settings::set", { key, value });
  },
};
export const imports = {
  start(payload: Json): Promise<Json> {
    return call("import::start", payload).then(data);
  },
  status(job: string): Promise<Json> {
    return call("import::status", { job }).then(data);
  },
  result(
    job: string,
    offset = 0,
    limit = 100,
    only_errors = false,
  ): Promise<Json> {
    return call("import::result", { job, offset, limit, only_errors }).then(
      data,
    );
  },
  undo(job: string): Promise<Json> {
    return call("import::undo", { job }).then(data);
  },
  templates(model: string): Promise<Json> {
    return call("import::templates", { model }).then(data);
  },
  guess(model: string, headers: string[]): Promise<Json> {
    return call("import::guess", { model, headers }).then(data);
  },
};
export const exports = {
  run(payload: Json): Promise<Json> {
    return call("export::run", payload).then(data);
  },
  status(job: string): Promise<Json> {
    return call("export::status", { job }).then(data);
  },
};
export const report = {
  query(payload: Json): Promise<Json> {
    return call("report::query", payload).then(data);
  },
  sources(payload: Json): Promise<Json> {
    return call("report::sources", payload).then(data);
  },
  export(payload: Json): Promise<Json> {
    return call("report::export", payload).then(data);
  },
};
export const history = {
  list(model: string, id: string, before_seq?: number): Promise<Json[]> {
    return call<any>("history::list", {
      model,
      id,
      before_seq: before_seq ?? null,
    }).then((r) => r.data ?? []);
  },
  diff(
    model: string,
    id: string,
    from: number,
    to?: number,
  ): Promise<Json | null> {
    return call<any>("history::diff", { model, id, from, to: to ?? null }).then(
      (r) => r.data ?? null,
    );
  },
  restore(model: string, id: string, seq: number): Promise<Json> {
    return call("history::restore", { model, id, seq });
  },
  undo(model: string, id: string): Promise<Json> {
    return call("history::undo", { model, id });
  },
  redact(
    model: string,
    id: string,
    fields: string[],
    reason?: string,
  ): Promise<Json> {
    return call("history::redact", {
      model,
      id,
      fields,
      reason: reason ?? null,
    });
  },
};
export const mail = {
  thread(payload: Json): Promise<Json> {
    return call("mail::thread", payload).then(data);
  },
};
export const ai = {
  complete(payload: Json): Promise<Json> {
    return call("ai::complete", payload).then(data);
  },
  submit(payload: Json): Promise<Json> {
    return call("ai::submit", payload).then(data);
  },
  result(payload: Json): Promise<Json> {
    return call("ai::result", payload).then(data);
  },
  embed(payload: Json): Promise<Json> {
    return call("ai::embed", payload).then(data);
  },
  index(payload: Json): Promise<Json> {
    return call("ai::index", payload).then(data);
  },
  search(payload: Json): Promise<Json> {
    return call("ai::search", payload).then(data);
  },
  forget(payload: Json): Promise<Json> {
    return call("ai::forget", payload).then(data);
  },
  status(): Promise<Json> {
    return call("ai::status").then(data);
  },
};
export const ocr = {
  parse(payload: Json): Promise<Json> {
    return call("ocr::parse", payload).then(data);
  },
  submit(payload: Json): Promise<Json> {
    return call("ocr::submit", payload).then(data);
  },
  result(payload: Json): Promise<Json> {
    return call("ocr::result", payload).then(data);
  },
  status(): Promise<Json> {
    return call("ocr::status").then(data);
  },
};
export const plugins = {
  call<T = Json>(plugin: string, fn: string, input: Json): Promise<T> {
    return call<T>("plugins::call", { plugin, function: fn, input }).catch(
      (e) => {
        if (
          e instanceof AetherError &&
          ["kernel", "invalid_payload"].includes(e.kind)
        )
          throw AetherError.message(
            e.message.replace("aether:user-error:", ""),
          );
        throw e;
      },
    );
  },
  async available(plugin: string): Promise<boolean> {
    const r = await call<any>("plugins::available", { plugin });
    return Boolean(r?.data);
  },
};
export type ActorKind = "user" | "visitor" | "anonymous" | "system";
export interface Actor {
  kind: ActorKind;
  id: string | null;
}
export class Context {
  constructor(
    readonly plugin: string,
    readonly functionName: string,
    readonly organization: string,
    readonly request_id: string,
    readonly actor: Actor,
    readonly now = "",
    readonly roles: string[] = [],
  ) { }
  today(): string {
    return this.now.slice(0, 10);
  }
  hasRole(role: string): boolean {
    return (
      this.actor.kind === "system" ||
      this.roles.some((r) => r === role || r === "org_admin")
    );
  }
  requireRole(role: string): void {
    if (!this.hasRole(role))
      throw AetherError.message(`you need the role \`${role}\` to do this`);
  }
  isMember(): boolean {
    return this.actor.kind === "user";
  }
}
export const context = {
  async current(): Promise<Context> {
    const r = await call<any>("context::get");
    return new Context(
      r.plugin,
      r.function,
      r.organization,
      r.request_id,
      r.actor,
      r.now ?? "",
      r.roles ?? [],
    );
  },
};
export const i18n = {
  t(key: string): Promise<string> {
    return call<any>("i18n::t", { key }).then((r) => r.data);
  },
  tWith(key: string, params: Json): Promise<string> {
    return call<any>("i18n::t", { key, params }).then((r) => r.data);
  },
  tIn(key: string, locale: string, params: Json = {}): Promise<string> {
    return call<any>("i18n::t", { key, locale, params }).then((r) => r.data);
  },
};
export const communication = {
  async send(message: Json): Promise<Sent> {
    const r = await call<any>("communication::send", message);
    return { jobs: r.data?.jobs ?? [] };
  },
  email(to: string[]) {
    const message: Record<string, Json> = { type: "email", to, subject: "" };
    return {
      subject(s: string) {
        message.subject = s;
        return this;
      },
      text(t: string) {
        message.text = t;
        return this;
      },
      html(h: string) {
        message.html = h;
        return this;
      },
      replyTo(address: string) {
        message.reply_to = address;
        return this;
      },
      send: () => communication.send(message),
    };
  },
  sms(to: string[]) {
    const message: Record<string, Json> = { type: "sms", to, text: "" };
    return {
      text(t: string) {
        message.text = t;
        return this;
      },
      send: () => communication.send(message),
    };
  },
};
export const scheduler = {
  enqueue(functionName: string) {
    const job: Record<string, Json> = { function: functionName };
    return {
      payload(p: Json) {
        job.payload = p;
        return this;
      },
      delaySecs(n: number) {
        job.delay_secs = n;
        return this;
      },
      queue(q: string) {
        job.queue = q;
        return this;
      },
      maxAttempts(n: number) {
        job.max_attempts = n;
        return this;
      },
      uniqueKey(k: string) {
        job.unique_key = k;
        return this;
      },
      runAs(user: string) {
        job.run_as = user;
        return this;
      },
      async send(): Promise<Enqueued> {
        const r = await call<any>("scheduler::enqueue", job);
        return r.data;
      },
    };
  },
  job<T = Json>(id: string): Promise<T | null> {
    return call<any>("scheduler::job", { id }).then((r) => r.data ?? null);
  },
  cancelJob(id: string): Promise<boolean> {
    return call<any>("scheduler::cancel_job", { id }).then((r) =>
      Boolean(r.data?.cancelled),
    );
  },
  register(name: string, functionName: string) {
    const task: Record<string, Json> = { name, function: functionName };
    return {
      every(value: string) {
        task.every = value;
        return this;
      },
      cron(value: string) {
        task.cron = value;
        return this;
      },
      timezone(value: string) {
        task.timezone = value;
        return this;
      },
      payload(value: Json) {
        task.payload = value;
        return this;
      },
      queue(value: string) {
        task.queue = value;
        return this;
      },
      skipMissed() {
        task.catch_up = "skip";
        return this;
      },
      async save() {
        const r = await call<any>("scheduler::register", task);
        return r.data;
      },
    };
  },
  cancel(name: string): Promise<boolean> {
    return call<any>("scheduler::cancel", { name }).then((r) =>
      Boolean(r.data?.removed),
    );
  },
};
export const http = {
  request(method: string, url: string) {
    const payload: Record<string, Json> = { method, url, headers: {} };
    return {
      header(name: string, value: string) {
        (payload.headers as Record<string, Json>)[name] = value;
        return this;
      },
      json(value: Json) {
        payload.json = value;
        return this;
      },
      body(value: string) {
        payload.body = value;
        return this;
      },
      bytes(value: Uint8Array) {
        payload.base64 = toBase64(value);
        return this;
      },
      timeoutSecs(value: number) {
        payload.timeout_secs = value;
        return this;
      },
      send: async () => {
        const r = (await call<any>("http::request", payload)).data;
        return {
          status: r.status,
          ok: r.ok,
          headers: r.headers ?? {},
          text: () => r.body ?? null,
          json: <T = Json>() => {
            if (r.body == null)
              throw new AetherError("the answer has no text body");
            return JSON.parse(r.body) as T;
          },
          bytes: () =>
            r.body != null
              ? new TextEncoder().encode(r.body)
              : r.body_base64 != null
                ? fromBase64(r.body_base64)
                : new Uint8Array(),
        };
      },
    };
  },
  get(url: string) {
    return this.request("GET", url);
  },
  post(url: string) {
    return this.request("POST", url);
  },
  put(url: string) {
    return this.request("PUT", url);
  },
  patch(url: string) {
    return this.request("PATCH", url);
  },
  delete(url: string) {
    return this.request("DELETE", url);
  },
};
export const log = {
  debug: (message: string) => console.debug(`[debug] ${message}`),
  info: (message: string) => console.info(`[info] ${message}`),
  warn: (message: string) => console.warn(`[warn] ${message}`),
  error: (message: string) => console.error(`[error] ${message}`),
};

/** Database filters use the same JSON expression shape as Rust's db::Filter. */
export class Filter {
  constructor(readonly value: Record<string, Json> = {}) { }
  private static op(field: string, op: string, value: Json): Filter {
    return new Filter({ [field]: { [op]: value } });
  }
  static all(): Filter {
    return new Filter();
  }
  static fromJson(value: Json): Filter {
    return value && typeof value === "object" && !Array.isArray(value)
      ? new Filter(value as Record<string, Json>)
      : Filter.all();
  }
  static eq(field: string, value: Json): Filter {
    return Filter.op(field, "eq", value);
  }
  static ne(field: string, value: Json): Filter {
    return Filter.op(field, "ne", value);
  }
  static gt(field: string, value: Json): Filter {
    return Filter.op(field, "gt", value);
  }
  static gte(field: string, value: Json): Filter {
    return Filter.op(field, "gte", value);
  }
  static lt(field: string, value: Json): Filter {
    return Filter.op(field, "lt", value);
  }
  static lte(field: string, value: Json): Filter {
    return Filter.op(field, "lte", value);
  }
  static oneOf(field: string, values: Json[]): Filter {
    return Filter.op(field, "in", values);
  }
  static noneOf(field: string, values: Json[]): Filter {
    return Filter.op(field, "nin", values);
  }
  static like(field: string, text: string): Filter {
    return Filter.op(field, "like", text);
  }
  static isEmpty(field: string): Filter {
    return Filter.op(field, "null", true);
  }
  static isSet(field: string): Filter {
    return Filter.op(field, "null", false);
  }
  and(other: Filter): Filter {
    return Filter.every([this, other]);
  }
  or(other: Filter): Filter {
    return Filter.any([this, other]);
  }
  not(): Filter {
    return new Filter({ not: this.value });
  }
  static any(filters: Filter[]): Filter {
    return new Filter({ or: filters.map((f) => f.value) });
  }
  static every(filters: Filter[]): Filter {
    return new Filter({ and: filters.map((f) => f.value) });
  }
  toJSON(): Json {
    return this.value;
  }
  matchesAll(): boolean {
    return Object.keys(this.value).length === 0;
  }
}
export type Figure =
  | "count"
  | { sum: string }
  | { avg: string }
  | { min: string }
  | { max: string };
export const Figure = {
  Count: "count" as Figure,
  sum: (field: string): Figure => ({ sum: field }),
  avg: (field: string): Figure => ({ avg: field }),
  min: (field: string): Figure => ({ min: field }),
  max: (field: string): Figure => ({ max: field }),
};
export type WalkDirection = "down" | "up";
export const Walk = {
  Down: "down" as WalkDirection,
  Up: "up" as WalkDirection,
};
export class FindQuery<T = Json> {
  private query: Record<string, Json>;
  constructor(private readonly model: string) {
    this.query = { model, filter: {} };
  }
  filter(field: string, value: Json): this {
    (this.query.filter as Record<string, Json>)[field] = value;
    return this;
  }
  matching(filter: Filter): this {
    const cur = this.query.filter as Record<string, Json>;
    this.query.filter = Object.keys(cur).length
      ? { and: [cur, filter.value] }
      : filter.value;
    return this;
  }
  orderBy(field: string): this {
    this.query.order = field;
    return this;
  }
  expand(field: string): this {
    this.query.expand = [...((this.query.expand as string[]) ?? []), field];
    return this;
  }
  omit(fields: string[]): this {
    this.query.omit = [...((this.query.omit as string[]) ?? []), ...fields];
    return this;
  }
  limit(n: number): this {
    this.query.limit = n;
    return this;
  }
  offset(n: number): this {
    this.query.offset = n;
    return this;
  }
  asOf(time: string): this {
    this.query.as_of = time;
    return this;
  }
  async all(): Promise<T[]> {
    return (await call<any>("db::find", this.query)).data ?? [];
  }
  async first(): Promise<T | null> {
    const r = await call<any>("db::find", { ...this.query, limit: 1 });
    return r.data?.[0] ?? null;
  }
  async count(): Promise<number> {
    if (this.query.as_of !== undefined)
      throw new AetherError("the past cannot be counted; use asOf(..).all()");
    return Number(
      (
        await call<any>("db::count", {
          model: this.model,
          filter: this.query.filter,
        })
      ).data ?? 0,
    );
  }
  async aggregate(
    group_by: string[],
    figures: Record<string, Figure>,
  ): Promise<Json[]> {
    if (this.query.as_of !== undefined)
      throw new AetherError("the past cannot be grouped; use asOf(..).all()");
    return (
      (
        await call<any>("db::aggregate", {
          model: this.model,
          filter: this.query.filter,
          group_by,
          aggs: figures,
        })
      ).data ?? []
    );
  }
}
export class Transaction {
  private ops: Json[] = [];
  create(model: string, data: Json): this {
    this.ops.push({ op: "create", model, data: cleanRecord(data) });
    return this;
  }
  update(model: string, id: string, data: Json): this {
    this.ops.push({ op: "update", model, id, data: cleanRecord(data) });
    return this;
  }
  delete(model: string, id: string): this {
    this.ops.push({ op: "delete", model, id });
    return this;
  }
  increment(model: string, id: string, field: string, by: number): this {
    this.ops.push({ op: "increment", model, id, field, by });
    return this;
  }
  intoOps(): Json[] {
    return [...this.ops];
  }
  async run(): Promise<Json[]> {
    validateOps(this.ops);
    return (await call<any>("db::transaction", { ops: this.ops })).data ?? [];
  }
  async runQuiet(): Promise<void> {
    validateOps(this.ops);
    await call("db::transaction", { ops: this.ops, quiet: true });
  }
}
function cleanRecord(value: Json): Json {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new AetherError(
      "a record must serialize to a JSON object",
      "invalid_payload",
    );
  const result = { ...value };
  if (result.id === null) delete result.id;
  return result;
}
function validateOps(ops: Json[]): void {
  if (ops.length > 500)
    throw AetherError.message("a transaction may contain at most 500 writes");
}
export class TreeQuery {
  private direction: "down" | "up" = "down";
  private maxDepth?: number;
  private includeSelfFlag = false;
  constructor(
    private model: string,
    private field: string,
    private id: string,
  ) { }
  walk(direction: "down" | "up"): this {
    this.direction = direction;
    return this;
  }
  depth(depth: number): this {
    this.maxDepth = depth;
    return this;
  }
  includeSelf(): this {
    this.includeSelfFlag = true;
    return this;
  }
  async all<T = Json>(): Promise<T[]> {
    const p: Record<string, Json> = {
      model: this.model,
      field: this.field,
      id: this.id,
      direction: this.direction,
      include_self: this.includeSelfFlag,
    };
    if (this.maxDepth !== undefined) p.depth = this.maxDepth;
    return (await call<any>("db::tree", p)).data ?? [];
  }
}

/** DB primitives and typed query builders for plugin models. */
export const db = {
  async get<T = Json>(model: string, id: string): Promise<T | null> {
    return call<any>("db::get", { model, id }).then((r) => r.data ?? null);
  },
  getOmitting<T = Json>(
    model: string,
    id: string,
    omit: string[],
  ): Promise<T | null> {
    return call<any>("db::get", { model, id, omit }).then(
      (r) => r.data ?? null,
    );
  },
  getExpanded<T = Json>(
    model: string,
    id: string,
    expand: string[],
  ): Promise<T | null> {
    return call<any>("db::get", { model, id, expand }).then(
      (r) => r.data ?? null,
    );
  },
  getAsOf<T = Json>(model: string, id: string, as_of: Json): Promise<T | null> {
    return call<any>("db::get", { model, id, as_of }).then(
      (r) => r.data ?? null,
    );
  },
  transitions(model: string, id: string): Promise<Json[]> {
    return call<any>("db::transitions", { model, id }).then(
      (r) => r.data ?? [],
    );
  },
  find<T = Json>(model: string): FindQuery<T> {
    return new FindQuery<T>(model);
  },
  findAll<T = Json>(
    model: string,
    query: Record<string, Json> = {},
  ): Promise<T[]> {
    return call<any>("db::find", { model, filter: {}, ...query }).then(
      (r) => r.data ?? [],
    );
  },
  async create<T = Json>(model: string, data: Json): Promise<T> {
    return call<any>("db::create", { model, data: cleanRecord(data) }).then(
      (r) => r.data,
    );
  },
  async update<T = Json>(
    model: string,
    id: string,
    changes: Json,
  ): Promise<T | null> {
    return call<any>("db::update", {
      model,
      id,
      data: cleanRecord(changes),
    }).then((r) => r.data ?? null);
  },
  async delete<T = Json>(model: string, id: string): Promise<T | null> {
    return call<any>("db::delete", { model, id }).then((r) => r.data ?? null);
  },
  async count(model: string, filter: Filter = Filter.all()): Promise<number> {
    return call<any>("db::count", { model, filter: filter.value }).then((r) =>
      Number(r.data ?? 0),
    );
  },
  async search(
    model: string,
    q: string | null,
    fields: string[],
    filter: Filter = Filter.all(),
    order?: string,
    limit?: number,
    offset?: number,
  ): Promise<Json> {
    const payload: Record<string, Json> = {
      model,
      filter: filter.value,
      fields,
    };
    if (q?.trim()) payload.q = q.trim();
    if (order?.trim()) payload.order = order.trim();
    if (limit !== undefined) payload.limit = limit;
    if (offset !== undefined) payload.offset = offset;
    return call<any>("db::search", payload).then((r) => r.data);
  },
  async aggregate(
    model: string,
    filter: Filter,
    group_by: string[],
    aggs: Record<string, Figure>,
  ): Promise<Json[]> {
    return call<any>("db::aggregate", {
      model,
      filter: filter.value,
      group_by,
      aggs,
    }).then((r) => r.data ?? []);
  },
  async increment<T = Json>(
    model: string,
    id: string,
    field: string,
    by: number,
  ): Promise<T | null> {
    return call<any>("db::increment", { model, id, field, by }).then(
      (r) => r.data ?? null,
    );
  },
  async upsert<T = Json>(
    model: string,
    key: Json,
    data: Json,
  ): Promise<{ record: T; created: boolean }> {
    const r = await call<any>("db::upsert", { model, key, data });
    return { record: r.data, created: Boolean(r.created) };
  },
  incrementDecimal<T = Json>(
    model: string,
    id: string,
    field: string,
    by: string,
  ): Promise<T | null> {
    return call<any>("db::increment", { model, id, field, by }).then(
      (r) => r.data ?? null,
    );
  },
  async relate<T = Json>(
    model: string,
    field: string,
    id: string,
    to: string[],
  ): Promise<T | null> {
    return call<any>("db::relate", { model, field, id, to }).then(
      (r) => r.data ?? null,
    );
  },
  async unrelate<T = Json>(
    model: string,
    field: string,
    id: string,
    to: string[],
  ): Promise<T | null> {
    return call<any>("db::unrelate", { model, field, id, to }).then(
      (r) => r.data ?? null,
    );
  },
  async related<T = Json>(
    model: string,
    field: string,
    id: string,
    reverse = false,
  ): Promise<T[]> {
    return call<any>("db::related", {
      model,
      field,
      id,
      ...(reverse ? { reverse: true } : {}),
    }).then((r) => r.data ?? []);
  },
  tree(model: string, field: string, id: string) {
    return new TreeQuery(model, field, id);
  },
  transaction(): Transaction {
    return new Transaction();
  },
};
/** A typed model handle mirroring Rust's db::Model trait. */
export class Model<T = Json> {
  constructor(readonly name: string) { }
  get(id: string): Promise<T | null> {
    return db.get<T>(this.name, id);
  }
  find(): FindQuery<T> {
    return db.find<T>(this.name);
  }
  create(value: T): Promise<T> {
    return db.create<T>(this.name, value as unknown as Json);
  }
  update(id: string, changes: Partial<T>): Promise<T | null> {
    return db.update<T>(this.name, id, changes as unknown as Json);
  }
  delete(id: string): Promise<T | null> {
    return db.delete<T>(this.name, id);
  }
  increment(id: string, field: string, by: number): Promise<T | null> {
    return db.increment<T>(this.name, id, field, by);
  }
}
export function model<T = Json>(name: string): Model<T> {
  return new Model<T>(name);
}

/** Strict ISO date helpers, independent of the kernel. Dates are represented as YYYY-MM-DD. */
export const dates = {
  parseDate(text: string): string {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text))
      throw AetherError.message(`\`${text}\` is not a date like 2026-10-03`);
    const d = new Date(`${text}T00:00:00Z`);
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== text)
      throw AetherError.message(`\`${text}\` is not a date like 2026-10-03`);
    return text;
  },
  formatDate(date: Date): string {
    return date.toISOString().slice(0, 10);
  },
  parseOptional(text?: string | null): string | null {
    return text == null || text.trim() === "" ? null : this.parseDate(text);
  },
  checkOrder(
    start: string,
    end: string | null | undefined,
    what: string,
  ): void {
    if (end && this.parseDate(end) < this.parseDate(start))
      throw AetherError.message(
        `${what}: the end (${end}) is before the start (${start})`,
      );
  },
  overlaps(
    aStart: string,
    aEnd: string | null | undefined,
    bStart: string,
    bEnd: string | null | undefined,
  ): boolean {
    return !(
      (aEnd != null && aEnd < bStart) ||
      (bEnd != null && bEnd < aStart)
    );
  },
  addMonths(text: string, months: number): string {
    const [y, m, day] = this.parseDate(text).split("-").map(Number);
    const target = new Date(Date.UTC(y, m - 1 + months, 1));
    const last = new Date(
      Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
    ).getUTCDate();
    target.setUTCDate(Math.min(day, last));
    return this.formatDate(target);
  },
  parseDateTime(text: string): Date {
    const d = new Date(text.trim());
    if (
      !/[Tt].*(?:Z|[+-]\d\d:\d\d)$/.test(text.trim()) ||
      Number.isNaN(d.getTime())
    )
      throw AetherError.message(
        `\`${text}\` is not a timestamp like 2026-10-05T08:03:00Z`,
      );
    return d;
  },
  formatDateTime(value: Date): string {
    return value.toISOString().replace(/\.\d{3}Z$/, "Z");
  },
  parseTime(text: string): string {
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(text.trim()))
      throw AetherError.message(`\`${text}\` is not a time like 08:30`);
    return text.trim();
  },
  weekdays(names: string[]): number[] {
    const days: Record<string, number> = {
      mon: 1,
      monday: 1,
      tue: 2,
      tues: 2,
      tuesday: 2,
      wed: 3,
      wednesday: 3,
      thu: 4,
      thur: 4,
      thurs: 4,
      thursday: 4,
      fri: 5,
      friday: 5,
      sat: 6,
      saturday: 6,
      sun: 0,
      sunday: 0,
    };
    return names.map((name) => {
      const day = days[name.toLowerCase()];
      if (day === undefined)
        throw AetherError.message(
          `\`${name}\` is not a weekday like mon or sunday`,
        );
      return day;
    });
  },
  holidayDates(
    rows: { date: string; recurring: boolean }[],
    firstYear: number,
    lastYear: number,
  ): string[] {
    const out = new Set<string>();
    for (const row of rows) {
      const date = this.parseDate(row.date);
      const [, month, day] = date.split("-").map(Number);
      if (row.recurring) {
        for (let year = firstYear; year <= lastYear; year++) {
          const d = new Date(Date.UTC(year, month - 1, day));
          if (d.getUTCMonth() === month - 1) out.add(this.formatDate(d));
        }
      } else {
        const year = Number(date.slice(0, 4));
        if (year >= firstYear && year <= lastYear) out.add(date);
      }
    }
    return [...out].sort();
  },
  ageOn(born: string, on: string): number {
    const [y, m, d] = this.parseDate(born).split("-").map(Number);
    const [oy, om, od] = this.parseDate(on).split("-").map(Number);
    return Math.max(0, oy - y - (om < m || (om === m && od < d) ? 1 : 0));
  },
  monthsBetween(start: string, on: string): number {
    const [y, m, d] = this.parseDate(start).split("-").map(Number);
    const [oy, om, od] = this.parseDate(on).split("-").map(Number);
    return Math.max(0, (oy - y) * 12 + om - m - (od < d ? 1 : 0));
  },
  numbered(prefix: string, number: number, width: number): string {
    return prefix + String(number).padStart(width, "0");
  },
};
export class Calendar {
  static default(): Calendar {
    return new Calendar();
  }
  constructor(
    public weekend: number[] = [6, 0],
    public holidays: string[] = [],
  ) { }
  isWorkingDay(text: string): boolean {
    const date = new Date(`${dates.parseDate(text)}T00:00:00Z`);
    return (
      !this.weekend.includes(date.getUTCDay()) && !this.holidays.includes(text)
    );
  }
  workingDays(start: string, end: string): number {
    let n = 0;
    for (
      let day = dates.parseDate(start);
      day <= dates.parseDate(end);
      day = dates.formatDate(
        new Date(Date.parse(`${day}T00:00:00Z`) + 86400000),
      )
    )
      if (this.isWorkingDay(day)) n++;
    return n;
  }
  nextWorkingDay(start: string): string {
    let day = dates.parseDate(start);
    for (let i = 0; i < 366; i++) {
      if (this.isWorkingDay(day)) return day;
      day = dates.formatDate(
        new Date(Date.parse(`${day}T00:00:00Z`) + 86400000),
      );
    }
    return day;
  }
}

/** Fixed point decimal arithmetic. Values never pass through JavaScript floating point. */
export class Decimal {
  private constructor(
    readonly units: bigint,
    readonly scale: number,
  ) { }
  static readonly MAX_SCALE = 9;
  private static readonly MIN_UNITS = -(1n << 63n);
  private static readonly MAX_UNITS = (1n << 63n) - 1n;
  private static checkedUnits(units: bigint): bigint {
    if (units < this.MIN_UNITS || units > this.MAX_UNITS)
      throw AetherError.message("the number is too large");
    return units;
  }
  static zero(scale = 0): Decimal {
    if (scale < 0)
      throw AetherError.message("at most 9 digits after the point");
    return new Decimal(0n, Math.min(Decimal.MAX_SCALE, scale));
  }
  static fromUnits(units: bigint | number, scale: number): Decimal {
    if (!Number.isInteger(scale) || scale < 0 || scale > Decimal.MAX_SCALE)
      throw AetherError.message("at most 9 digits after the point");
    return new Decimal(Decimal.checkedUnits(BigInt(units)), scale);
  }
  static whole(value: bigint | number, scale = 0): Decimal {
    if (scale < 0)
      throw AetherError.message("at most 9 digits after the point");
    const s = Math.min(Decimal.MAX_SCALE, scale);
    return new Decimal(
      Decimal.checkedUnits(BigInt(value) * 10n ** BigInt(s)),
      s,
    );
  }
  static parse(text: string): Decimal {
    const t = text.trim();
    const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(t);
    const fraction = m?.[3] ?? "";
    if (!m || (!m[2] && !fraction) || fraction.length > Decimal.MAX_SCALE)
      throw AetherError.message(
        `\`${text}\` is not a decimal number like 12.34`,
      );
    const digits = `${m[2]}${fraction}`.replace(/^0+/, "") || "0";
    if (digits.length > 17)
      throw AetherError.message("the number is too large");
    const amount = BigInt(digits) * (m[1] === "-" ? -1n : 1n);
    return new Decimal(Decimal.checkedUnits(amount), fraction.length);
  }
  withScale(scale: number): Decimal {
    scale = Math.min(Decimal.MAX_SCALE, scale);
    if (!Number.isInteger(scale) || scale < 0)
      throw AetherError.message("at most 9 digits after the point");
    if (scale >= this.scale)
      return new Decimal(
        Decimal.checkedUnits(this.units * 10n ** BigInt(scale - this.scale)),
        scale,
      );
    const divisor = 10n ** BigInt(this.scale - scale);
    if (this.units % divisor !== 0n)
      throw AetherError.message("the number has more digits after the point than allowed");
    return new Decimal(this.units / divisor, scale);
  }
  add(other: Decimal): Decimal {
    try {
      return this.checkedAdd(other);
    } catch {
      return this;
    }
  }
  sub(other: Decimal): Decimal {
    try {
      return this.checkedSub(other);
    } catch {
      return this;
    }
  }
  checkedAdd(other: Decimal): Decimal {
    const scale = Math.max(this.scale, other.scale);
    return new Decimal(
      Decimal.checkedUnits(
        this.withScale(scale).units + other.withScale(scale).units,
      ),
      scale,
    );
  }
  checkedSub(other: Decimal): Decimal {
    const scale = Math.max(this.scale, other.scale);
    return new Decimal(
      Decimal.checkedUnits(
        this.withScale(scale).units - other.withScale(scale).units,
      ),
      scale,
    );
  }
  neg(): Decimal {
    return new Decimal(-this.units, this.scale);
  }
  isZero(): boolean {
    return this.units === 0n;
  }
  isNegative(): boolean {
    return this.units < 0n;
  }
  roundTo(scale: number): Decimal {
    if (scale < 0)
      throw AetherError.message("at most 9 digits after the point");
    scale = Math.min(Decimal.MAX_SCALE, scale);
    if (scale >= this.scale) {
      try {
        return this.withScale(scale);
      } catch {
        return this;
      }
    }
    const divisor = 10n ** BigInt(this.scale - scale);
    const half = divisor / 2n;
    const adjusted = this.units >= 0n ? this.units + half : this.units - half;
    return new Decimal(adjusted / divisor, scale);
  }
  timesRatio(
    numerator: bigint | number,
    denominator: bigint | number,
  ): Decimal {
    const n = this.units * BigInt(numerator),
      d = BigInt(denominator);
    if (!d) throw AetherError.message("cannot divide by zero");
    return new Decimal(Decimal.checkedUnits(roundQuotient(n, d)), this.scale);
  }
  times(other: Decimal, scale: number): Decimal {
    if (scale < 0)
      throw AetherError.message("at most 9 digits after the point");
    scale = Math.min(scale, Decimal.MAX_SCALE);
    const product = this.units * other.units;
    const digits = this.scale + other.scale;
    const units =
      digits > scale
        ? roundQuotient(product, 10n ** BigInt(digits - scale))
        : product * 10n ** BigInt(scale - digits);
    return new Decimal(Decimal.checkedUnits(units), scale);
  }
  div(other: Decimal, scale: number): Decimal {
    if (!other.units) throw AetherError.message("cannot divide by zero");
    if (scale < 0)
      throw AetherError.message("at most 9 digits after the point");
    scale = Math.min(scale, Decimal.MAX_SCALE);
    const numerator = this.units * 10n ** BigInt(other.scale + scale),
      denominator = other.units * 10n ** BigInt(this.scale);
    return new Decimal(
      Decimal.checkedUnits(roundQuotient(numerator, denominator)),
      scale,
    );
  }
  roundToHalf(): Decimal {
    return this.timesRatio(2, 1)
      .roundTo(0)
      .withScale(this.scale)
      .timesRatio(1, 2);
  }
  compare(other: Decimal): number {
    const scale = Math.max(this.scale, other.scale);
    const a = this.withScale(scale).units,
      b = other.withScale(scale).units;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  toString(): string {
    const neg = this.units < 0n,
      digits = (neg ? -this.units : this.units)
        .toString()
        .padStart(this.scale + 1, "0");
    const value = this.scale
      ? `${digits.slice(0, -this.scale)}.${digits.slice(-this.scale)}`
      : digits;
    return `${neg ? "-" : ""}${value}`;
  }
  toJSON(): string {
    return this.toString();
  }
}
function roundQuotient(numerator: bigint, denominator: bigint): bigint {
  const half = (denominator < 0n ? -denominator : denominator) / 2n;
  const adjusted =
    numerator >= 0n === denominator > 0n ? numerator + half : numerator - half;
  return adjusted / denominator;
}
export const records = {
  text(record: Record<string, Json>, field: string): string | null {
    const value = record[field];
    return typeof value === "string" && value !== "" ? value : null;
  },
  idOf(record: Record<string, Json>): string {
    if (typeof record.id !== "string")
      throw AetherError.message("the record has no id");
    return record.id;
  },
  async require(model: string, id: string, what = model): Promise<Json> {
    const value = await db.get(model, id);
    if (value === null)
      throw AetherError.message(`there is no ${what} \`${id}\``);
    return value;
  },
  pick(input: Record<string, Json>, names: string[]): Record<string, Json> {
    return Object.fromEntries(
      names
        .filter((n) => Object.prototype.hasOwnProperty.call(input, n))
        .map((n) => [n, input[n]]),
    );
  },
  async today(): Promise<string> {
    const current = await context.current();
    const today = current.today();
    if (!today)
      throw AetherError.message("the kernel did not say what day it is");
    return today;
  },
  async nextNumber(
    series: string,
    prefix: string,
    width: number,
  ): Promise<string> {
    let counter = await db.find<any>("counter").filter("key", series).first();
    if (!counter) {
      try {
        counter = await db.create<any>("counter", { key: series, next: 0 });
      } catch {
        counter = await db.find<any>("counter").filter("key", series).first();
      }
    }
    if (!counter?.id)
      throw AetherError.message("could not start the number series");
    const updated = await db.increment<any>("counter", counter.id, "next", 1);
    if (!updated) throw AetherError.message("could not count");
    return dates.numbered(prefix, Number(updated.next ?? 1), width);
  },
  isOff(record: Record<string, Json>, field: string): boolean {
    return record[field] === false;
  },
};

/** Wrap a plugin function as a JSON-in/JSON-out handler for an Extism entry point. */
export async function runHandler<I, O>(
  fn: (input: I) => O | Promise<O>,
  rawInput: string | null | undefined,
): Promise<string> {
  let input: I;
  try {
    input = (
      rawInput == null || rawInput.trim() === "" ? null : JSON.parse(rawInput)
    ) as I;
  } catch (error) {
    throw new AetherError(
      `aether:user-error:invalid input: ${String(error)}`,
      "message",
    );
  }
  try {
    const output = JSON.stringify(await fn(input));
    if (output === undefined)
      throw new AetherError("handler output is not JSON serializable", "json");
    return output;
  } catch (error) {
    if (error instanceof AetherError) {
      if (["message", "denied", "refused"].includes(error.kind))
        throw new AetherError(`aether:user-error:${error.message}`, error.kind);
      throw error;
    }
    throw error;
  }
}

/** Split a serializable batch into chunks, accounting for JSON envelope overhead. */
export function planChunks<T>(
  items: T[],
  maxItems: number,
  maxBytes: number,
  overhead = 0,
): number[] {
  if (maxItems < 1)
    throw AetherError.message("a chunk holds at least one item");
  const budget = Math.max(0, maxBytes - overhead);
  const ends: number[] = [];
  let count = 0,
    bytes = 0,
    end = 0;
  if (overhead > maxBytes && items.length)
    throw AetherError.message("an item is larger than the chunk size limit");
  for (const item of items) {
    const size = new TextEncoder().encode(JSON.stringify(item)).length + 1;
    if (size > budget)
      throw AetherError.message("an item is larger than the chunk size limit");
    if (count && (count >= maxItems || bytes + size > budget)) {
      ends.push(end);
      count = 0;
      bytes = 0;
    }
    bytes += size;
    count++;
    end++;
  }
  if (count) ends.push(end);
  return ends;
}

export interface ParallelJobRef {
  index: number;
  id: string;
}
export interface Launched {
  group: string;
  jobs: ParallelJobRef[];
  newly_queued: number;
}
export interface Chunk<T = Json> {
  group: string;
  index: number;
  count: number;
  items: T[];
  shared: Json;
}
export interface Progress {
  total: number;
  queued: number;
  running: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  missing: number;
  errors: { index: number; error: string }[];
}
export class FanOut {
  private options: Record<string, Json> = {};
  constructor(
    private readonly fn: string,
    private groupName?: string,
    private maxItems = 200,
    private maxByteSize = 48_000,
    private sharedValue: Json = null,
  ) { }
  group(value: string): this {
    this.groupName = value;
    return this;
  }
  queue(value: string): this {
    this.options.queue = value;
    return this;
  }
  shared(value: Json): this {
    this.sharedValue = value;
    return this;
  }
  chunkSize(value: number): this {
    this.maxItems = value;
    return this;
  }
  maxBytes(value: number): this {
    this.maxByteSize = Math.min(value, 60_000);
    return this;
  }
  delaySecs(value: number): this {
    this.options.delay_secs = value;
    return this;
  }
  maxAttempts(value: number): this {
    this.options.max_attempts = value;
    return this;
  }
  async send<T extends Json>(items: T[]): Promise<Launched> {
    const group = this.groupName;
    if (!group)
      throw AetherError.message('name the group: fanOut(..).group("...")');
    if (!items.length) throw AetherError.message("there is nothing to fan out");
    const overhead = new TextEncoder().encode(
      JSON.stringify({
        group,
        index: 0,
        count: 10_000,
        items: [],
        shared: this.sharedValue,
      }),
    ).length;
    const ends = planChunks(items, this.maxItems, this.maxByteSize, overhead);
    if (ends.length > 10_000)
      throw AetherError.message("too many chunks; use a larger chunk size");
    const requests: Json[] = [];
    let start = 0;
    for (let index = 0; index < ends.length; index++) {
      const end = ends[index];
      const chunk: Chunk<T> = {
        group,
        index,
        count: ends.length,
        items: items.slice(start, end),
        shared: this.sharedValue,
      };
      start = end;
      requests.push({
        function: this.fn,
        payload: chunk as unknown as Json,
        unique_key: `${group}:${index}`,
        ...this.options,
      });
    }
    const jobs: ParallelJobRef[] = [];
    let newly_queued = 0;
    try {
      const reply = await call<any>("scheduler::enqueue_many", {
        jobs: requests,
      });
      for (const [index, job] of (reply.data?.jobs ?? []).entries()) {
        if (job.created !== false) newly_queued++;
        jobs.push({ index, id: job.id ?? "" });
      }
      if (jobs.length !== requests.length)
        throw AetherError.message(
          `the kernel queued ${jobs.length} of ${requests.length} chunks`,
        );
    } catch (error) {
      if (!(error instanceof AetherError) || error.kind !== "unknown_command")
        throw error;
      for (const [index, request] of requests.entries()) {
        try {
          const r = await call<any>("scheduler::enqueue", request);
          if (r.data?.created !== false) newly_queued++;
          jobs.push({ index, id: r.data?.id ?? "" });
        } catch (e) {
          throw AetherError.message(
            `chunk ${index} of ${requests.length} could not be queued (${newly_queued} were): ${String(e)}`,
          );
        }
      }
    }
    return { group, jobs, newly_queued };
  }
}
export const parallel = {
  plan: planChunks,
  fanOut(fn: string): FanOut {
    return new FanOut(fn);
  },
  async progress(jobs: ParallelJobRef[]): Promise<Progress> {
    const p: Progress = {
      total: jobs.length,
      queued: 0,
      running: 0,
      succeeded: 0,
      failed: 0,
      cancelled: 0,
      missing: 0,
      errors: [],
    };
    for (const job of jobs) {
      const status = await scheduler.job<any>(job.id);
      if (!status) {
        p.missing++;
        continue;
      }
      if (status.state === "queued") p.queued++;
      else if (status.state === "running") p.running++;
      else if (status.state === "succeeded") p.succeeded++;
      else if (status.state === "cancelled") p.cancelled++;
      else {
        p.failed++;
        p.errors.push({
          index: job.index,
          error: status.last_error ?? "failed",
        });
      }
    }
    return p;
  },
  isFinished(p: Progress): boolean {
    return p.queued === 0 && p.running === 0;
  },
  allSucceeded(p: Progress): boolean {
    return (
      this.isFinished(p) &&
      p.failed === 0 &&
      p.cancelled === 0 &&
      p.missing === 0
    );
  },
  failedIndexes(p: Progress): number[] {
    return p.errors.map((e) => e.index);
  },
  join(fn: string, launched: Launched): JoinBuilder {
    return new JoinBuilder(fn, launched);
  },
};
export class JoinBuilder {
  private every = 10;
  private giveUp = 8640;
  private thenValue: Json = null;
  private queueName?: string;
  constructor(
    private fn: string,
    private launched: Launched,
  ) { }
  everySecs(seconds: number): this {
    this.every = Math.max(5, seconds);
    return this;
  }
  giveUpAfter(checks: number): this {
    this.giveUp = Math.max(1, checks);
    return this;
  }
  payload(value: Json): this {
    this.thenValue = value;
    return this;
  }
  queue(value: string): this {
    this.queueName = value;
    return this;
  }
  async send(): Promise<void> {
    const join = {
      function: this.fn,
      group: this.launched.group,
      jobs: this.launched.jobs,
      every_secs: this.every,
      checks_left: this.giveUp,
      then: this.thenValue,
      queue: this.queueName ?? null,
    } as unknown as Json;
    const job = scheduler
      .enqueue(this.fn)
      .payload(join)
      .delaySecs(this.every)
      .uniqueKey(`${this.launched.group}:join:${this.giveUp}`);
    if (this.queueName) job.queue(this.queueName);
    await job.send();
  }
}
export type JoinInput = {
  function: string;
  group: string;
  jobs: ParallelJobRef[];
  every_secs: number;
  checks_left: number;
  then?: Json;
  queue?: string | null;
};
export class Join {
  constructor(readonly value: JoinInput) { }
  get function(): string {
    return this.value.function;
  }
  get group(): string {
    return this.value.group;
  }
  get jobs(): ParallelJobRef[] {
    return this.value.jobs;
  }
  get every_secs(): number {
    return this.value.every_secs;
  }
  get checks_left(): number {
    return this.value.checks_left;
  }
  get thenValue(): Json {
    return this.value.then ?? null;
  }
  result<T = Json>(): T {
    return this.thenValue as T;
  }
  poll(): ReturnType<typeof pollJoin> {
    return pollJoin(this.value);
  }
}
export async function pollJoin(
  join: JoinInput,
): Promise<
  { kind: "waiting" } | { kind: "finished" | "gave_up"; progress: Progress }
> {
  const p = await parallel.progress(join.jobs);
  if (parallel.isFinished(p)) return { kind: "finished", progress: p };
  if (join.checks_left <= 1) return { kind: "gave_up", progress: p };
  const next = { ...join, checks_left: join.checks_left - 1 };
  const job = scheduler
    .enqueue(join.function)
    .payload(next as unknown as Json)
    .delaySecs(join.every_secs)
    .uniqueKey(`${join.group}:join:${next.checks_left}`);
  if (join.queue) job.queue(join.queue);
  await job.send();
  return { kind: "waiting" };
}

export class MockKernel {
  private handlers = new Map<string, (payload: Json) => Json | Promise<Json>>();
  private callsMade: [string, Json][] = [];
  reply(
    command: string,
    handler: (payload: Json) => Json | Promise<Json>,
  ): this {
    this.handlers.set(command, handler);
    return this;
  }
  fail(command: string, kind: string, message: string): this {
    this.handlers.set(command, () => ({ error: message, kind }));
    return this;
  }
  calls(): [string, Json][] {
    return this.callsMade.map(([c, p]) => [c, structuredClone(p)]);
  }
  install(): () => void {
    return installCommandHost(async (command, payload) => {
      this.callsMade.push([command, structuredClone(payload)]);
      const handler = this.handlers.get(command);
      if (!handler)
        return {
          error: `unknown kernel command: ${command}`,
          kind: "unknown_command",
        };
      return handler(structuredClone(payload));
    });
  }
  clearCalls(): void {
    this.callsMade = [];
  }
}

export class Empty { }
export const handler = { run: runHandler };
export { AetherError as Error };

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  if (typeof btoa !== "undefined") return btoa(binary);
  return (globalThis as any).Buffer.from(bytes).toString("base64");
}
function fromBase64(encoded: string): Uint8Array {
  if (typeof atob !== "undefined")
    return Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
  return new Uint8Array((globalThis as any).Buffer.from(encoded, "base64"));
}

export { obj };
