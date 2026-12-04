/** Aether SDK for TypeScript.
 *
 * Install the kernel command host once when the plugin starts. Every SDK operation is
 * an asynchronous call because the Extism host boundary is asynchronous in JavaScript.
 */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type CommandHost = (command: string, payload: Json) => Promise<Json>;

let host: CommandHost | undefined;
export function installCommandHost(commandHost: CommandHost): () => void {
  host = commandHost;
  return () => { if (host === commandHost) host = undefined; };
}

export class AetherError extends Error {
  constructor(message: string, readonly kind = "kernel") { super(message); this.name = "AetherError"; }
  static fromReply(reply: Json): AetherError | undefined {
    if (reply && typeof reply === "object" && !Array.isArray(reply) && !("ok" in reply)) {
      const r = reply as Record<string, Json>;
      if (typeof r.error === "string" && typeof r.kind === "string") return new AetherError(r.error, r.kind);
    }
    return undefined;
  }
  /** Convert an internal failure into a message intended for the caller. */
  or(fallback: string): AetherError { return this.kind === "message" || this.kind === "denied" || this.kind === "refused" ? this : new AetherError(fallback, "message"); }
  static message(message: string): AetherError { return new AetherError(message, "message"); }
}

const writes = new Set(["db::create", "db::update", "db::delete", "db::increment", "db::upsert", "db::relate", "db::unrelate", "db::mutate", "db::transaction"]);
export async function call<T = Json>(command: string, payload: Json = {}): Promise<T> {
  if (!host) throw new AetherError("No Aether kernel command host has been installed", "host");
  let last: AetherError | undefined;
  for (let attempt = 0; attempt < (writes.has(command) ? 5 : 1); attempt++) {
    const reply = await host(command, payload);
    const failure = AetherError.fromReply(reply);
    if (!failure) return reply as T;
    if (writes.has(command) && failure.kind === "db" && /Transaction conflict|can be retried/.test(failure.message)) { last = failure; continue; }
    throw failure;
  }
  throw last ?? new AetherError("no answer", "host");
}
const data = <T>(reply: any): T => reply?.data as T;
const obj = (x: unknown): Json => x as Json;

export const cache = {
  async get<T = Json>(key: string): Promise<T | null> { const r = await call<any>("cache::get", { key }); return r?.data ?? null; },
  async set(key: string, value: Json, ttl_secs?: number): Promise<void> { await call("cache::set", { key, value, ...(ttl_secs === undefined ? {} : { ttl_secs }) }); },
  async invalidate(key: string): Promise<boolean> { return Number(data<any>(await call("cache::invalidate", { key }))?.removed ?? 0) > 0; },
  async invalidatePrefix(prefix: string): Promise<number> { return Number(data<any>(await call("cache::invalidate", { prefix }))?.removed ?? 0); },
  async clear(): Promise<number> { return Number(data<any>(await call("cache::clear"))?.removed ?? 0); },
};
export const bridge = { call<T = Json>(bridge: string, action: string, params: Json): Promise<T> { return call<T>("bridge::call", { bridge, action, params }); } };
export const events = {
  async emit(event: string, payload: Json): Promise<void> { await call("events::emit", { event, payload }); },
  async subscribe(event: string, fn: string): Promise<void> { await call("events::subscribe", { event, function: fn }); },
  async unsubscribe(event: string): Promise<boolean> { return Boolean(data<any>(await call("events::unsubscribe", { event }))?.removed); },
};
export const storage = {
  async write(key: string, text: string): Promise<void> { await call("storage::write", { key, text }); },
  async writeBytes(key: string, bytes: Uint8Array): Promise<void> { await call("storage::write", { key, base64: toBase64(bytes) }); },
  async read(key: string): Promise<string | null> { const d = data<any>(await call("storage::read", { key })); return d?.text ?? null; },
  async readBytes(key: string): Promise<Uint8Array | null> { const d = data<any>(await call("storage::read", { key, encoding: "base64" })); return d?.base64 == null ? null : fromBase64(d.base64); },
  async delete(key: string): Promise<void> { await call("storage::delete", { key }); },
  async list(prefix?: string): Promise<any[]> { return data<any[]>(await call("storage::list", prefix === undefined ? {} : { prefix })) ?? []; },
};
export const media = {
  async protect(key: string): Promise<void> { await call("media::protect", { key }); },
  async release(key: string): Promise<void> { await call("media::release", { key }); },
  async store(name: string, bytes: Uint8Array): Promise<any> { return data(await call("media::store", { name, base64: toBase64(bytes) })); },
  async read(key: string): Promise<Uint8Array> { const d = data<any>(await call("media::read", { key })); return fromBase64(d.base64); },
};
export const files = {
  async read(path: string): Promise<string | null> { return (await call<any>("fs::read", { path }))?.data?.text ?? null; },
  async readBytes(path: string): Promise<Uint8Array | null> { const b = (await call<any>("fs::read", { path, encoding: "base64" }))?.data?.base64; return b == null ? null : fromBase64(b); },
  async write(path: string, text: string): Promise<void> { await call("fs::write", { path, text }); },
  async writeBytes(path: string, bytes: Uint8Array): Promise<void> { await call("fs::write", { path, base64: toBase64(bytes) }); },
  async list(path = ""): Promise<any[]> { return (await call<any>("fs::list", { path }))?.data ?? []; },
  async stat(path: string): Promise<any | null> { const d = (await call<any>("fs::stat", { path }))?.data; return d == null ? null : { ...d, name: path.split("/").pop(), path }; },
  async rename(from: string, to: string): Promise<void> { await call("fs::rename", { from, to }); },
  async renameOver(from: string, to: string): Promise<void> { await call("fs::rename", { from, to, overwrite: true }); },
  async delete(path: string): Promise<void> { await call("fs::delete", { path }); },
};
export type Audience = "members" | "everyone" | "caller" | { actors: string[] };
export type NotificationLevel = "info" | "success" | "warning" | "error";
export class Notification {
  private fields: Record<string, Json>;
  constructor(title: string) { this.fields = { title, level: "info", audience: "members" }; }
  body(body: string): this { this.fields.body = body; return this; }
  link(link: string): this { this.fields.link = link; return this; }
  level(level: NotificationLevel): this { this.fields.level = level; return this; }
  payload(payload: Json): this { this.fields.payload = payload; return this; }
  to(audience: Audience): this { this.fields.audience = audience; return this; }
  expiresInSecs(seconds: number): this { this.fields.expires_in_secs = seconds; return this; }
  async send(): Promise<string> { const r = await call<any>("notify::send", this.fields); if (typeof r.id !== "string") throw new AetherError("the kernel did not return the notification's id"); return r.id; }
}
export const notify = { send(notification: Notification): Promise<string> { return notification.send(); } };
export const realtime = {
  async publish(topic: string, event: string, payload: Json, except_user?: string): Promise<number> { const r = await call<any>("realtime::publish", { topic, event, payload, ...(except_user ? { except_user } : {}) }); return Number(r?.seq ?? 0); },
  async dropMember(topic: string, user: string): Promise<number> { return Number((await call<any>("realtime::drop", { topic, user }))?.dropped ?? 0); },
  async presence(topic: string): Promise<string[]> { return (await call<any>("realtime::presence", { topic }))?.users ?? []; },
  async presenceState(topic: string): Promise<any> { return call("realtime::presence", { topic }); },
};
export const sfu = {
  async room(room: string): Promise<any[]> { return (await call<any>("sfu::room", { room }))?.participants ?? []; },
  async mute(room: string, user: string, kind: string): Promise<void> { await call("sfu::mute", { room, user, kind }); },
  async remove(room: string, user: string, reason: string): Promise<void> { await call("sfu::remove", { room, user, reason }); },
  async end(room: string, reason: string): Promise<void> { await call("sfu::end", { room, reason }); },
  async lock(room: string, locked: boolean): Promise<void> { await call("sfu::lock", { room, locked }); },
};
export const settings = {
  async getMany(keys: string[]): Promise<Record<string, Json>> { return data(await call("settings::get", { keys })) ?? {}; },
  async get(key: string): Promise<Json | null> { const x = (await this.getMany([key]))[key]; return x ?? null; },
  async getText(key: string): Promise<string | null> { const x = await this.get(key); return typeof x === "string" ? x : null; },
  async set(key: string, value: Json): Promise<void> { await call("settings::set", { key, value }); },
};
export const imports = {
  start(payload: Json): Promise<Json> { return call("import::start", payload).then(data); },
  status(job: string): Promise<Json> { return call("import::status", { job }).then(data); },
  result(job: string, offset = 0, limit = 100, only_errors = false): Promise<Json> { return call("import::result", { job, offset, limit, only_errors }).then(data); },
  undo(job: string): Promise<Json> { return call("import::undo", { job }).then(data); },
  templates(model: string): Promise<Json> { return call("import::templates", { model }).then(data); },
  guess(model: string, headers: string[]): Promise<Json> { return call("import::guess", { model, headers }).then(data); },
};
export const exports = {
  run(payload: Json): Promise<Json> { return call("export::run", payload).then(data); },
  status(job: string): Promise<Json> { return call("export::status", { job }).then(data); },
};
export const report = {
  query(payload: Json): Promise<Json> { return call("report::query", payload).then(data); },
  sources(payload: Json): Promise<Json> { return call("report::sources", payload).then(data); },
  export(payload: Json): Promise<Json> { return call("report::export", payload).then(data); },
};
export const history = {
  list(model: string, id: string, before_seq?: number): Promise<Json[]> { return call<any>("history::list", { model, id, before_seq }).then(r => r.data ?? []); },
  diff(model: string, id: string, from: number, to?: number): Promise<Json | null> { return call<any>("history::diff", { model, id, from, to }).then(r => r.data ?? null); },
  restore(model: string, id: string, seq: number): Promise<Json> { return call("history::restore", { model, id, seq }); },
  undo(model: string, id: string): Promise<Json> { return call("history::undo", { model, id }); },
  redact(model: string, id: string, fields: string[], reason?: string): Promise<Json> { return call("history::redact", { model, id, fields, reason }); },
};
export const mail = { thread(payload: Json): Promise<Json> { return call("mail::thread", payload).then(data); } };
export const ai = {
  complete(payload: Json): Promise<Json> { return call("ai::complete", payload).then(data); }, submit(payload: Json): Promise<Json> { return call("ai::submit", payload).then(data); },
  result(payload: Json): Promise<Json> { return call("ai::result", payload).then(data); }, embed(payload: Json): Promise<Json> { return call("ai::embed", payload).then(data); },
  index(payload: Json): Promise<Json> { return call("ai::index", payload).then(data); }, search(payload: Json): Promise<Json> { return call("ai::search", payload).then(data); },
  forget(payload: Json): Promise<Json> { return call("ai::forget", payload).then(data); }, status(): Promise<Json> { return call("ai::status").then(data); },
};
export const ocr = {
  parse(payload: Json): Promise<Json> { return call("ocr::parse", payload).then(data); }, submit(payload: Json): Promise<Json> { return call("ocr::submit", payload).then(data); },
  result(payload: Json): Promise<Json> { return call("ocr::result", payload).then(data); }, status(): Promise<Json> { return call("ocr::status").then(data); },
};
export const plugins = {
  call<T = Json>(plugin: string, fn: string, input: Json): Promise<T> { return call<T>("plugins::call", { plugin, function: fn, input }).catch(e => { if (e instanceof AetherError && e.kind === "denied") throw e.or("plugin call failed"); throw e; }); },
  async available(plugin: string): Promise<boolean> { return Boolean((await call<any>("plugins::available", { plugin }))?.available); },
};
export const context = {
  async current(): Promise<any> { return call("context::get"); },
  today(value: { now?: string }): string { return value.now?.slice(0, 10) ?? ""; },
  hasRole(value: { actor?: { kind?: string }; roles?: string[] }, role: string): boolean { return value.actor?.kind === "system" || Boolean(value.roles?.some(r => r === role || r === "org_admin")); },
  requireRole(value: { actor?: { kind?: string }; roles?: string[] }, role: string): void { if (!this.hasRole(value, role)) throw AetherError.message(`you need the role \`${role}\` to do this`); },
  isMember(value: { actor?: { kind?: string } }): boolean { return value.actor?.kind === "user"; },
};
export const i18n = {
  t(key: string): Promise<string> { return call<any>("i18n::t", { key }).then(r => r.data); },
  tWith(key: string, params: Json): Promise<string> { return call<any>("i18n::t", { key, params }).then(r => r.data); },
  tIn(key: string, locale: string, params: Json = {}): Promise<string> { return call<any>("i18n::t", { key, locale, params }).then(r => r.data); },
};
export const communication = {
  send(message: Json): Promise<Json> { return call("communication::send", message).then(data); },
  email(to: string[]) { let message: Record<string, Json> = { channel: "email", to }; return { subject(s: string) { message.subject = s; return this; }, text(t: string) { message.text = t; return this; }, html(h: string) { message.html = h; return this; }, send: () => communication.send(message) }; },
  sms(to: string[]) { let message: Record<string, Json> = { channel: "sms", to }; return { text(t: string) { message.text = t; return this; }, send: () => communication.send(message) }; },
};
export const scheduler = {
  enqueue(functionName: string) { const job: Record<string, Json> = { function: functionName }; return { payload(p: Json) { job.payload = p; return this; }, delaySecs(n: number) { job.delay_secs = n; return this; }, uniqueKey(k: string) { job.unique_key = k; return this; }, send: () => call("scheduler::enqueue", job).then(data) }; },
  job<T = Json>(id: string): Promise<T | null> { return call<any>("scheduler::job", { id }).then(r => r.data ?? null); },
  cancelJob(id: string): Promise<boolean> { return call<any>("scheduler::cancel_job", { id }).then(r => Boolean(r.data?.cancelled)); },
  register(name: string, functionName: string) { const task: Record<string, Json> = { name, function: functionName }; return { every(value: string) { task.every = value; return this; }, save: () => call("scheduler::register", task).then(data) }; },
  cancel(name: string): Promise<boolean> { return call<any>("scheduler::cancel", { name }).then(r => Boolean(r.data?.cancelled)); },
};
export const http = {
  request(method: string, url: string) { let payload: Record<string, Json> = { method, url, headers: {} }; return {
    header(name: string, value: string) { (payload.headers as Record<string, Json>)[name] = value; return this; }, json(value: Json) { payload.json = value; return this; }, body(value: string) { payload.body = value; return this; },
    send: async () => { const r = await call<any>("http::request", payload); return { status: r.status, ok: r.status >= 200 && r.status < 300, headers: r.headers ?? {}, text: async () => r.body ?? "", json: async <T = Json>() => JSON.parse(r.body) as T }; },
  }; },
  get(url: string) { return this.request("GET", url); }, post(url: string) { return this.request("POST", url); }, put(url: string) { return this.request("PUT", url); }, patch(url: string) { return this.request("PATCH", url); }, delete(url: string) { return this.request("DELETE", url); },
};
export const log = {
  debug: (message: string) => call("log::debug", { message }).then(() => undefined), info: (message: string) => call("log::info", { message }).then(() => undefined),
  warn: (message: string) => call("log::warn", { message }).then(() => undefined), error: (message: string) => call("log::error", { message }).then(() => undefined),
};

/** DB primitives keep model typing explicit; chainable query helpers are added below. */
export const db = {
  async get<T = Json>(model: string, id: string): Promise<T | null> { return call<any>("db::get", { model, id }).then(r => r.data ?? null); },
  async find<T = Json>(model: string, query: Record<string, Json> = {}): Promise<T[]> { return call<any>("db::find", { model, ...query }).then(r => r.data ?? []); },
  async create<T = Json>(model: string, data: Json): Promise<T> { return call<any>("db::create", { model, data }).then(r => r.data); },
  async update<T = Json>(model: string, id: string, changes: Json): Promise<T | null> { return call<any>("db::update", { model, id, data: changes }).then(r => r.data ?? null); },
  async delete<T = Json>(model: string, id: string): Promise<T | null> { return call<any>("db::delete", { model, id }).then(r => r.data ?? null); },
  async count(model: string, filter: Json = {}): Promise<number> { return call<any>("db::count", { model, filter }).then(r => Number(r.data ?? 0)); },
  async increment<T = Json>(model: string, id: string, field: string, by: number): Promise<T | null> { return call<any>("db::increment", { model, id, field, by }).then(r => r.data ?? null); },
  async upsert<T = Json>(model: string, key: Json, data: Json): Promise<{ record: T; created: boolean }> { return call<any>("db::upsert", { model, key, data }).then(r => ({ record: r.data, created: Boolean(r.created) })); },
  async relate<T = Json>(model: string, field: string, id: string, to: string[]): Promise<T | null> { return call<any>("db::relate", { model, field, id, to }).then(r => r.data ?? null); },
  async unrelate<T = Json>(model: string, field: string, id: string, to: string[]): Promise<T | null> { return call<any>("db::unrelate", { model, field, id, to }).then(r => r.data ?? null); },
  async related<T = Json>(model: string, field: string, id: string, reverse = false): Promise<T[]> { return call<any>(reverse ? "db::related_reverse" : "db::related", { model, field, id }).then(r => r.data ?? []); },
  async transaction(operations: Json[]): Promise<Json> { return call("db::transaction", { operations }); },
};

/** Strict ISO date helpers, independent of the kernel. Dates are represented as YYYY-MM-DD. */
export const dates = {
  parseDate(text: string): string {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw AetherError.message(`\`${text}\` is not a date like 2026-10-03`);
    const d = new Date(`${text}T00:00:00Z`);
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== text) throw AetherError.message(`\`${text}\` is not a date like 2026-10-03`);
    return text;
  },
  formatDate(date: Date): string { return date.toISOString().slice(0, 10); },
  parseOptional(text?: string | null): string | null { return text == null || text.trim() === "" ? null : this.parseDate(text); },
  checkOrder(start: string, end: string | null, what: string): void { if (end && this.parseDate(end) < this.parseDate(start)) throw AetherError.message(`${what}: the end (${end}) is before the start (${start})`); },
  overlaps(aStart: string, aEnd: string | null, bStart: string, bEnd: string | null): boolean { return !(aEnd !== null && aEnd < bStart || bEnd !== null && bEnd < aStart); },
  addMonths(text: string, months: number): string { const [y, m, day] = this.parseDate(text).split("-").map(Number); const target = new Date(Date.UTC(y, m - 1 + months, 1)); const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate(); target.setUTCDate(Math.min(day, last)); return this.formatDate(target); },
  ageOn(born: string, on: string): number { const [y, m, d] = this.parseDate(born).split("-").map(Number); const [oy, om, od] = this.parseDate(on).split("-").map(Number); return Math.max(0, oy - y - (om < m || (om === m && od < d) ? 1 : 0)); },
  monthsBetween(start: string, on: string): number { const [y, m, d] = this.parseDate(start).split("-").map(Number); const [oy, om, od] = this.parseDate(on).split("-").map(Number); return Math.max(0, (oy - y) * 12 + om - m - (od < d ? 1 : 0)); },
  numbered(prefix: string, number: number, width: number): string { return prefix + String(number).padStart(width, "0"); },
};

/** Fixed point decimal arithmetic. Values never pass through JavaScript floating point. */
export class Decimal {
  private constructor(readonly units: bigint, readonly scale: number) {}
  static readonly MAX_SCALE = 9;
  static zero(scale = 0): Decimal { return new Decimal(0n, Math.min(Decimal.MAX_SCALE, scale)); }
  static fromUnits(units: bigint | number, scale: number): Decimal {
    if (!Number.isInteger(scale) || scale < 0 || scale > Decimal.MAX_SCALE) throw AetherError.message("at most 9 digits after the point");
    return new Decimal(BigInt(units), scale);
  }
  static whole(value: bigint | number, scale = 0): Decimal { const s = Math.min(Decimal.MAX_SCALE, scale); return new Decimal(BigInt(value) * 10n ** BigInt(s), s); }
  static parse(text: string): Decimal {
    const t = text.trim(); const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(t); const fraction = m?.[3] ?? "";
    if (!m || (!m[2] && !fraction) || fraction.length > Decimal.MAX_SCALE) throw AetherError.message(`\`${text}\` is not a decimal number like 12.34`);
    const digits = `${m[2]}${fraction}`.replace(/^0+/, "") || "0";
    if (digits.length > 17) throw AetherError.message("the number is too large");
    const amount = BigInt(digits) * (m[1] === "-" ? -1n : 1n); return new Decimal(amount, fraction.length);
  }
  withScale(scale: number): Decimal {
    if (!Number.isInteger(scale) || scale < 0 || scale > Decimal.MAX_SCALE) throw AetherError.message("at most 9 digits after the point");
    if (scale >= this.scale) return new Decimal(this.units * 10n ** BigInt(scale - this.scale), scale);
    const divisor = 10n ** BigInt(this.scale - scale);
    if (this.units % divisor !== 0n) throw AetherError.message("changing scale would lose decimal digits");
    return new Decimal(this.units / divisor, scale);
  }
  add(other: Decimal): Decimal { const scale = Math.max(this.scale, other.scale); return new Decimal(this.withScale(scale).units + other.withScale(scale).units, scale); }
  sub(other: Decimal): Decimal { const scale = Math.max(this.scale, other.scale); return new Decimal(this.withScale(scale).units - other.withScale(scale).units, scale); }
  neg(): Decimal { return new Decimal(-this.units, this.scale); }
  compare(other: Decimal): number { const scale = Math.max(this.scale, other.scale); const a = this.withScale(scale).units, b = other.withScale(scale).units; return a < b ? -1 : a > b ? 1 : 0; }
  toString(): string { const neg = this.units < 0n, digits = (neg ? -this.units : this.units).toString().padStart(this.scale + 1, "0"); const value = this.scale ? `${digits.slice(0, -this.scale)}.${digits.slice(-this.scale)}` : digits; return `${neg ? "-" : ""}${value}`; }
  toJSON(): string { return this.toString(); }
}
export const records = {
  text(record: Record<string, Json>, field: string): string | null { const value = record[field]; return typeof value === "string" ? value : null; },
  idOf(record: Record<string, Json>): string { if (typeof record.id !== "string") throw AetherError.message("record has no id"); return record.id; },
  async require(model: string, id: string, what = model): Promise<Json> { const value = await db.get(model, id); if (value === null) throw AetherError.message(`${what} was not found`); return value; },
  pick(input: Record<string, Json>, names: string[]): Record<string, Json> { return Object.fromEntries(names.filter(n => Object.hasOwn(input, n)).map(n => [n, input[n]])); },
  async today(): Promise<string> { const current = await context.current() as any; return dates.parseDate(current.today); },
  async nextNumber(series: string, prefix: string, width: number): Promise<string> {
    let counter = (await db.find<any>("counter", { filter: { key: series }, limit: 1 }))[0];
    if (!counter) {
      try { counter = await db.create<any>("counter", { key: series, next: 0 }); }
      catch { counter = (await db.find<any>("counter", { filter: { key: series }, limit: 1 }))[0]; }
    }
    if (!counter?.id) throw AetherError.message("could not start the number series");
    const updated = await db.increment<any>("counter", counter.id, "next", 1);
    if (!updated) throw AetherError.message("could not count");
    return dates.numbered(prefix, Number(updated.next ?? 1), width);
  },
  isOff(record: Record<string, Json>, field: string): boolean { return record[field] === false; },
};

/** Wrap a plugin function as a JSON-in/JSON-out handler for an Extism entry point. */
export async function runHandler<I, O>(fn: (input: I) => O | Promise<O>, rawInput: string | null | undefined): Promise<string> {
  let input: I;
  try { input = (rawInput == null || rawInput.trim() === "" ? null : JSON.parse(rawInput)) as I; }
  catch (error) { throw AetherError.message(`invalid input: ${String(error)}`); }
  try { return JSON.stringify(await fn(input)); }
  catch (error) {
    if (error instanceof AetherError) {
      if (["message", "denied", "refused"].includes(error.kind)) throw new AetherError(`aether:user-error:${error.message}`, error.kind);
      throw error;
    }
    throw error;
  }
}

/** Split a serializable batch into chunks, accounting for JSON envelope overhead. */
export function planChunks<T>(items: T[], maxItems: number, maxBytes: number, overhead = 0): number[] {
  if (maxItems < 1 || maxBytes < 1) throw AetherError.message("chunk limits must be positive");
  const sizes = items.map(item => new TextEncoder().encode(JSON.stringify(item)).length);
  const chunks: number[] = []; let count = 0, bytes = overhead;
  for (const size of sizes) {
    if (size + overhead > maxBytes) throw AetherError.message("an item is larger than the chunk size limit");
    if (count && (count >= maxItems || bytes + size > maxBytes)) { chunks.push(count); count = 0; bytes = overhead; }
    bytes += size; count++;
  }
  if (count) chunks.push(count); return chunks;
}

function toBase64(bytes: Uint8Array): string {
  let binary = ""; for (const byte of bytes) binary += String.fromCharCode(byte);
  if (typeof btoa !== "undefined") return btoa(binary);
  return (globalThis as any).Buffer.from(bytes).toString("base64");
}
function fromBase64(encoded: string): Uint8Array {
  if (typeof atob !== "undefined") return Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
  return new Uint8Array((globalThis as any).Buffer.from(encoded, "base64"));
}

export { obj };
