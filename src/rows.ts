/**
 * Arrow output schemas and the JSON → column conversion shared by every
 * function. Ignav's nested itineraries become one row per itinerary with the
 * headline values flattened into columns and the full flight detail kept as
 * `LIST(STRUCT)` columns, so both quick filters and `UNNEST` work.
 */

import {
  bool,
  dateDay,
  field,
  float64,
  int32,
  list,
  struct,
  TimeUnit,
  timestamp,
  utf8,
  type VgiField,
} from "@query-farm/vgi";
import type { Itinerary, Leg, Price, Segment } from "./api.ts";
import { column } from "./meta.ts";

const doc = (text: string) => new Map([["comment", text]]);

/** Timestamp columns: local wall-clock time (no zone) and UTC instants. */
export const LOCAL_TS = () => timestamp(TimeUnit.MICROSECOND, null);
export const UTC_TS = () => timestamp(TimeUnit.MICROSECOND, "UTC");

export const SEGMENT_TYPE = struct([
  field("marketing_carrier_code", utf8(), true, doc("Two-letter IATA code of the airline selling the flight.")),
  field("flight_number", utf8(), true, doc("Flight number without the carrier code, e.g. '816'.")),
  field("flight", utf8(), true, doc("Carrier code and flight number together, e.g. 'B6816'.")),
  field("operating_carrier_name", utf8(), true, doc("Airline actually operating the flight, when it differs.")),
  field("departure_airport", utf8(), true, doc("Three-letter IATA code of the departure airport.")),
  field("departure_time_local", LOCAL_TS(), true, doc("Departure wall-clock time at the departure airport.")),
  field("departure_timezone", utf8(), true, doc("IANA time zone of the departure airport.")),
  field("departure_time_utc", UTC_TS(), true, doc("Departure instant in UTC.")),
  field("arrival_airport", utf8(), true, doc("Three-letter IATA code of the arrival airport.")),
  field("arrival_time_local", LOCAL_TS(), true, doc("Arrival wall-clock time at the arrival airport.")),
  field("arrival_timezone", utf8(), true, doc("IANA time zone of the arrival airport.")),
  field("arrival_time_utc", UTC_TS(), true, doc("Arrival instant in UTC.")),
  field("duration_minutes", int32, true, doc("Flight time of this segment in minutes.")),
  field("aircraft", utf8(), true, doc("Aircraft type, e.g. 'Airbus A320'.")),
]);

export const LEG_TYPE = struct([
  field("leg_index", int32, true, doc("Zero-based position of the leg in the trip.")),
  field("carrier", utf8(), true, doc("Display name of the leg's airline(s).")),
  field("duration_minutes", int32, true, doc("Elapsed time from first departure to last arrival, layovers included.")),
  field("stops", int32, true, doc("Number of connections: segments minus one.")),
  field("departure_airport", utf8(), true, doc("Airport of the first departure.")),
  field("arrival_airport", utf8(), true, doc("Airport of the last arrival.")),
  field("departure_time_local", LOCAL_TS(), true, doc("First departure, local wall-clock time.")),
  field("arrival_time_local", LOCAL_TS(), true, doc("Last arrival, local wall-clock time.")),
  field("flights", utf8(), true, doc("Flights of the leg in order, e.g. 'FI614, FI450'.")),
  field("segments", list(field("item", SEGMENT_TYPE, true)), true, doc("Every flight segment of the leg.")),
]);

// ------------------------------------------------------------- value parsing

const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?(Z|[+-]\d{2}:?\d{2})?$/;

/**
 * Microseconds since the epoch for an ISO-8601 string. A string without an
 * offset is read as written (wall-clock time), which is what DuckDB's
 * zone-less TIMESTAMP stores. Returns null for null or unparseable input.
 */
export function toMicros(value: string | null | undefined): bigint | null {
  if (!value) return null;
  const m = ISO.exec(value.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, s, frac, tz] = m;
  let ms = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h ?? 0), Number(mi ?? 0), Number(s ?? 0));
  if (tz && tz !== "Z") {
    const sign = tz.startsWith("-") ? -1 : 1;
    const digits = tz.slice(1).replace(":", "");
    ms -= sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4))) * 60_000;
  }
  const micros = frac ? Number(frac.padEnd(6, "0").slice(0, 6)) : 0;
  return BigInt(ms) * 1000n + BigInt(micros);
}

/** A `YYYY-MM-DD` string as a UTC-midnight Date (DuckDB DATE), or null. */
export function toDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  return m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
}

/**
 * A DuckDB DATE argument as `YYYY-MM-DD`. DuckDB hands the worker a Date; other
 * clients may send epoch milliseconds (or days, for small values) or a string.
 */
export function isoDate(date: Date | number | bigint | string): string {
  if (date instanceof Date) return date.toISOString().slice(0, 10);
  if (typeof date === "string") {
    if (/^\d{4}-\d{2}-\d{2}/.test(date)) return date.slice(0, 10);
    const parsed = Date.parse(date);
    if (Number.isNaN(parsed)) throw new Error(`not a date: ${date}`);
    return new Date(parsed).toISOString().slice(0, 10);
  }
  const n = Number(date);
  return new Date(Math.abs(n) < 1e8 ? n * 86_400_000 : n).toISOString().slice(0, 10);
}

const intOrNull = (v: number | null | undefined) =>
  typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : null;

export function flightCode(seg: Segment): string | null {
  if (!seg.flight_number) return null;
  return `${seg.marketing_carrier_code ?? ""}${seg.flight_number}`;
}

export function segmentValue(seg: Segment): Record<string, unknown> {
  return {
    marketing_carrier_code: seg.marketing_carrier_code ?? null,
    flight_number: seg.flight_number ?? null,
    flight: flightCode(seg),
    operating_carrier_name: seg.operating_carrier_name ?? null,
    departure_airport: seg.departure_airport ?? null,
    departure_time_local: toMicros(seg.departure_time_local),
    departure_timezone: seg.departure_timezone ?? null,
    departure_time_utc: toMicros(seg.departure_time_utc),
    arrival_airport: seg.arrival_airport ?? null,
    arrival_time_local: toMicros(seg.arrival_time_local),
    arrival_timezone: seg.arrival_timezone ?? null,
    arrival_time_utc: toMicros(seg.arrival_time_utc),
    duration_minutes: intOrNull(seg.duration_minutes),
    aircraft: seg.aircraft ?? null,
  };
}

/** Summary values of one leg; every field null when the leg is missing. */
export function legValue(leg: Leg | null | undefined, index: number): Record<string, unknown> | null {
  if (!leg) return null;
  const segs = leg.segments ?? [];
  const first = segs[0];
  const last = segs[segs.length - 1];
  const flights = segs.map(flightCode).filter((f): f is string => f !== null);
  return {
    leg_index: index,
    carrier: leg.carrier ?? null,
    duration_minutes: intOrNull(leg.duration_minutes),
    stops: segs.length > 0 ? segs.length - 1 : null,
    departure_airport: first?.departure_airport ?? null,
    arrival_airport: last?.arrival_airport ?? null,
    departure_time_local: toMicros(first?.departure_time_local),
    arrival_time_local: toMicros(last?.arrival_time_local),
    flights: flights.length > 0 ? flights.join(", ") : null,
    segments: segs.map(segmentValue),
  };
}

// ------------------------------------------------------------- itinerary rows

/** Leg-summary columns, prefixed `outbound_` / `inbound_`. */
function legColumns(prefix: string, label: string): VgiField[] {
  return [
    column(`${prefix}_carrier`, utf8(), `Display name of the ${label} airline(s).`),
    column(`${prefix}_departure_time`, LOCAL_TS(), `${label} first departure, local time at the origin.`),
    column(`${prefix}_arrival_time`, LOCAL_TS(), `${label} last arrival, local time at the destination.`),
    column(`${prefix}_duration_minutes`, int32, `${label} elapsed minutes, layovers included.`),
    column(`${prefix}_stops`, int32, `${label} connections (0 = nonstop).`),
    column(`${prefix}_flights`, utf8(), `${label} flights in order, e.g. 'AA100, AA2451'.`),
    column(`${prefix}_segments`, list(field("item", SEGMENT_TYPE, true)), `Every ${label} flight segment.`),
  ];
}

const PRICE_COLUMNS: VgiField[] = [
  column("price", float64(), "Whole-trip price for the whole party, in `currency`."),
  column("currency", utf8(), "ISO 4217 currency of `price`, set by the market."),
  column(
    "price_status",
    utf8(),
    "'verified' (from a displayed fare or booking-price check) or 'unverified' (an estimate).",
  ),
];

const TAIL_COLUMNS: VgiField[] = [
  column("cabin_class", utf8(), "Cabin of the fare: economy, premium_economy, business or first."),
  column("has_mixed_carriers", bool, "True when a single leg has multiple reported marketing carriers."),
  column("included_checked_bags", int32, "Checked bags included per adult, when known."),
  column("included_carry_on_bags", int32, "Carry-on bags included per adult, when known."),
  column("baggage_pricing_status", utf8(), "How requested bags are priced: estimated, reported_included or unknown."),
  column("ignav_id", utf8(), "Handle for booking_links() on the same Ignav account."),
  column("observed_at", UTC_TS(), "When Ignav retrieved the fares. Not a price guarantee."),
];

export const ONE_WAY_FIELDS: VgiField[] = [
  column("itinerary_rank", int32, "Position in Ignav's result list, 1 = first returned.", false),
  column("origin", utf8(), "Requested origin airport or metro code."),
  column("destination", utf8(), "Requested destination airport or metro code."),
  column("departure_date", dateDay(), "Requested departure date."),
  ...PRICE_COLUMNS,
  ...legColumns("outbound", "Outbound"),
  ...TAIL_COLUMNS,
];

export const ROUND_TRIP_FIELDS: VgiField[] = [
  ...ONE_WAY_FIELDS.slice(0, 4),
  column("return_date", dateDay(), "Requested return date."),
  ...PRICE_COLUMNS,
  ...legColumns("outbound", "Outbound"),
  ...legColumns("inbound", "Return"),
  ...TAIL_COLUMNS,
];

export const SEARCH_FIELDS: VgiField[] = [
  ONE_WAY_FIELDS[0] as VgiField,
  column("route", utf8(), "The requested legs as text, e.g. 'JFK-LHR 2027-03-03, CDG-JFK 2027-03-10'."),
  ...PRICE_COLUMNS,
  column("leg_count", int32, "Number of legs in the itinerary (1 or 2)."),
  column("total_duration_minutes", int32, "Sum of every leg's elapsed minutes."),
  column("total_stops", int32, "Sum of every leg's connections."),
  column("flights", utf8(), "Every flight of the trip in order, legs separated by ' | '."),
  column("legs", list(field("item", LEG_TYPE, true)), "Every leg with its summary and segments."),
  ...TAIL_COLUMNS,
];

function priceValues(price: Price | null | undefined) {
  return {
    price: typeof price?.amount === "number" ? price.amount : null,
    currency: price?.currency ?? null,
    price_status: price?.status ?? null,
  };
}

function tailValues(it: Itinerary, observedAt: bigint | null) {
  return {
    cabin_class: it.cabin_class ?? null,
    has_mixed_carriers: typeof it.has_mixed_carriers === "boolean" ? it.has_mixed_carriers : null,
    included_checked_bags: intOrNull(it.bags?.checked),
    included_carry_on_bags: intOrNull(it.bags?.carry_on),
    baggage_pricing_status: it.baggage_pricing?.status ?? null,
    ignav_id: it.ignav_id ?? null,
    observed_at: observedAt,
  };
}

function flatLeg(prefix: string, leg: Leg | null | undefined, index: number): Record<string, unknown> {
  const v = legValue(leg, index);
  return {
    [`${prefix}_carrier`]: v?.carrier ?? null,
    [`${prefix}_departure_time`]: v?.departure_time_local ?? null,
    [`${prefix}_arrival_time`]: v?.arrival_time_local ?? null,
    [`${prefix}_duration_minutes`]: v?.duration_minutes ?? null,
    [`${prefix}_stops`]: v?.stops ?? null,
    [`${prefix}_flights`]: v?.flights ?? null,
    [`${prefix}_segments`]: v?.segments ?? null,
  };
}

export interface RouteEcho {
  origin: string;
  destination: string;
  departure_date: Date;
  return_date?: Date;
}

/** One row per itinerary for one_way_fares / round_trip_fares. */
export function fareRows(
  itineraries: Itinerary[],
  observedAt: string | null,
  echo: RouteEcho,
): Record<string, unknown>[] {
  const observed = toMicros(observedAt);
  return itineraries.map((it, i) => ({
    itinerary_rank: i + 1,
    origin: echo.origin,
    destination: echo.destination,
    departure_date: echo.departure_date,
    ...(echo.return_date ? { return_date: echo.return_date } : {}),
    ...priceValues(it.price),
    ...flatLeg("outbound", it.outbound, 0),
    ...(echo.return_date ? flatLeg("inbound", it.inbound, 1) : {}),
    ...tailValues(it, observed),
  }));
}

/** One row per itinerary for search_fares. */
export function searchRows(itineraries: Itinerary[], observedAt: string | null, route: string) {
  const observed = toMicros(observedAt);
  return itineraries.map((it, i) => {
    const legs = (it.legs ?? []).map((leg, j) => legValue(leg, j) as Record<string, unknown>);
    const sum = (key: string) => {
      const values = legs.map((l) => l[key]).filter((v): v is number => typeof v === "number");
      return values.length === legs.length && legs.length > 0 ? values.reduce((a, b) => a + b, 0) : null;
    };
    return {
      itinerary_rank: i + 1,
      route,
      ...priceValues(it.price),
      leg_count: legs.length,
      total_duration_minutes: sum("duration_minutes"),
      total_stops: sum("stops"),
      flights: legs.map((l) => l.flights ?? "").join(" | ") || null,
      legs,
      ...tailValues(it, observed),
    };
  });
}

/** Turn a list of row objects into the column-major map batchFromColumns takes. */
export function toColumns(rows: Record<string, unknown>[], fields: readonly VgiField[]): Record<string, unknown[]> {
  const columns: Record<string, unknown[]> = {};
  for (const f of fields) columns[f.name] = rows.map((r) => r[f.name] ?? null);
  return columns;
}
