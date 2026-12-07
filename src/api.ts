/**
 * Ignav REST client: https://ignav.com/docs
 *
 * - **Credentials.** The API key comes from a DuckDB secret
 *   (`CREATE SECRET (TYPE ignav, API_KEY 'ignav_...')`) and otherwise from the
 *   `IGNAV_API_KEY` environment variable. It is read on every call and never
 *   stored in table-function state, because state travels back to DuckDB over
 *   HTTP.
 * - **Politeness.** Every request has a timeout. `503 server_busy` and
 *   `billing_period_unavailable` are retried with backoff that honours
 *   `Retry-After`, as are network failures. `429 monthly_spend_limit_reached` is
 *   never retried: it only clears when the account's spending limit changes.
 * - **Billing.** Ignav bills each successful request. One SQL call makes exactly
 *   one API request; failures are not billed.
 */

import { secretsOfType } from "@query-farm/vgi";
import { log } from "./log.ts";
import { VERSION } from "./meta.ts";

export const API_URL = "https://ignav.com";
export const SECRET_TYPE = "ignav";
export const KEY_ENV_VAR = "IGNAV_API_KEY";
/**
 * Test-only API override. Honoured only for a loopback http(s) URL, so it can
 * point the worker at the offline mock but never send a caller's key elsewhere.
 */
export const API_URL_OVERRIDE_ENV = "IGNAV_API_URL";

export const TIMEOUT_MS = 60_000;
export const MAX_ATTEMPTS = 4;
const MAX_RETRY_DELAY_MS = 30_000;
const USER_AGENT = `vgi-ignav/${VERSION} (+https://github.com/Query-farm/vgi-ignav)`;

/** An error answer from Ignav, or a transport failure (`status` null). */
export class IgnavError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = "IgnavError";
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isLoopback(url: URL): boolean {
  return ["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname);
}

/** The API base URL, honouring the loopback-only test override. */
export function baseUrl(): string {
  const override = globalThis.process?.env?.[API_URL_OVERRIDE_ENV];
  if (override) {
    let parsed: URL | null = null;
    try {
      parsed = new URL(override);
    } catch {
      parsed = null;
    }
    if (parsed && (parsed.protocol === "http:" || parsed.protocol === "https:") && isLoopback(parsed)) {
      return override.replace(/\/+$/, "");
    }
    log.warn(`${API_URL_OVERRIDE_ENV} ignored: only a loopback http(s) URL is allowed`);
  }
  return API_URL;
}

/** The API key: an `ignav` DuckDB secret first, then `IGNAV_API_KEY`. */
export function resolveApiKey(secrets: Record<string, Record<string, unknown>> | undefined): string | undefined {
  for (const secret of secretsOfType(secrets ?? {}, SECRET_TYPE)) {
    const key = secret.api_key;
    if (typeof key === "string" && key.trim()) return key.trim();
  }
  const env = globalThis.process?.env?.[KEY_ENV_VAR];
  return env?.trim() || undefined;
}

export function requireApiKey(secrets: Record<string, Record<string, unknown>> | undefined): string {
  const key = resolveApiKey(secrets);
  if (!key) {
    throw new IgnavError(
      "No Ignav API key. Create one at https://ignav.com/dashboard, then run " +
        "CREATE SECRET (TYPE ignav, API_KEY 'ignav_...') or set the IGNAV_API_KEY environment variable.",
    );
  }
  return key;
}

/** Turn Ignav's `{"error": {type, code, message, field}}` body into one readable line. */
export function formatApiError(method: string, path: string, status: number, body: string): IgnavError {
  let code: string | null = null;
  let detail = body.trim().slice(0, 500);
  try {
    const err = (JSON.parse(body) as { error?: { code?: string; message?: string; field?: string | null } }).error;
    if (err && typeof err === "object") {
      code = err.code ?? null;
      detail = [err.code, err.message].filter(Boolean).join(": ");
      if (err.field) detail += ` (field: ${err.field})`;
    }
  } catch {
    // not JSON: keep the raw text
  }
  let hint = "";
  if (status === 401) hint = " Check the API key in your ignav secret or IGNAV_API_KEY.";
  else if (status === 402) hint = " Add billing at https://ignav.com/dashboard.";
  return new IgnavError(`Ignav ${method} ${path} failed with HTTP ${status}: ${detail}${hint}`, status, code);
}

function retryDelay(response: Response | null, attempt: number): number {
  const retryAfter = response?.headers.get("Retry-After");
  const delay = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : 500 * 2 ** attempt;
  return Math.min(delay, MAX_RETRY_DELAY_MS);
}

/**
 * Send one request and decode the JSON answer. Returns `null` for a 404 whose
 * code is in `emptyOn` (for example `route_not_found`: no fares, not an error).
 */
export async function request(
  method: "GET" | "POST",
  path: string,
  apiKey: string | null,
  opts: { query?: Record<string, string>; body?: unknown; emptyOn?: readonly string[] } = {},
): Promise<unknown> {
  const qs = opts.query ? `?${new URLSearchParams(opts.query)}` : "";
  const url = `${baseUrl()}${path}${qs}`;
  const headers: Record<string, string> = { Accept: "application/json", "User-Agent": USER_AGENT };
  if (apiKey) headers["X-Api-Key"] = apiKey;
  let payload: string | undefined;
  if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(opts.body);
  }
  for (let attempt = 1; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, { method, headers, body: payload, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      if (attempt >= MAX_ATTEMPTS) {
        throw new IgnavError(`Ignav ${method} ${path} failed: ${(err as Error).message}`);
      }
      await sleep(retryDelay(null, attempt));
      continue;
    }
    if (response.ok) return response.json();
    const text = await response.text();
    const error = formatApiError(method, path, response.status, text);
    if (response.status === 404 && error.code && opts.emptyOn?.includes(error.code)) return null;
    // 503 server_busy / billing_period_unavailable and other 5xx are transient.
    // 429 here means the monthly spending limit: retrying cannot help.
    const retryable = response.status >= 500;
    if (!retryable || attempt >= MAX_ATTEMPTS) throw error;
    const delay = retryDelay(response, attempt);
    log.debug(`Ignav ${method} ${path}: HTTP ${response.status}, retrying in ${delay} ms`);
    await sleep(delay);
  }
}

// ------------------------------------------------------------- response shapes

export interface Price {
  amount: number;
  currency: string;
  status: string;
}

export interface Segment {
  marketing_carrier_code: string | null;
  flight_number: string | null;
  operating_carrier_name: string | null;
  departure_airport: string;
  departure_time_local: string;
  departure_timezone: string | null;
  departure_time_utc: string | null;
  arrival_airport: string;
  arrival_time_local: string;
  arrival_timezone: string | null;
  arrival_time_utc: string | null;
  duration_minutes: number;
  aircraft: string | null;
}

export interface Leg {
  carrier?: string | null;
  duration_minutes?: number | null;
  segments: Segment[];
}

export interface Bags {
  checked?: number | null;
  carry_on?: number | null;
}

export interface BaggagePricing {
  carry_on_bags: number;
  checked_bags: number;
  status: string;
}

export interface Itinerary {
  price: Price;
  outbound?: Leg;
  inbound?: Leg | null;
  legs?: Leg[];
  cabin_class?: string | null;
  bags?: Bags | null;
  baggage_pricing?: BaggagePricing | null;
  has_mixed_carriers?: boolean | null;
  ignav_id?: string | null;
}

export interface FareResponse {
  itineraries: Itinerary[];
  observed_at: string | null;
}

export interface Airport {
  code: string;
  name: string;
  city: string;
  country: string;
}

export interface CheapestDate {
  departure_date: string;
  return_date?: string | null;
  price: Price | null;
  status: string;
}

export interface CheapestDatesResponse {
  dates: CheapestDate[];
  observed_at: string | null;
}

export interface BookingLink {
  provider_name: string;
  provider_type?: string | null;
  specificity?: string | null;
  fare_name?: string | null;
  price?: Price | null;
  baggage_pricing?: BaggagePricing | null;
  url: string;
}

export interface BookingOption {
  legs?: string[];
  leg_indexes?: number[];
  links: BookingLink[];
}

export interface BookingResponse {
  itinerary: Itinerary;
  booking_options: BookingOption[];
}
