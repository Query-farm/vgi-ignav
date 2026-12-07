/**
 * Fare search: one_way_fares, round_trip_fares, search_fares, cheapest_dates.
 *
 * Each SQL call is one Ignav request (one billed call). Positional arguments
 * are the route and dates; everything else is a named argument with the API's
 * own default, so `ignav.main.one_way_fares('SFO', 'JFK', DATE '2027-02-10')`
 * works and `max_stops := 0` narrows it.
 */

import { bool, dateDay, float64, int64, list, utf8, type VgiDataType } from "@query-farm/vgi";
import { type CheapestDatesResponse, type FareResponse, IgnavError, request } from "./api.ts";
import { column, objectTags } from "./meta.ts";
import {
  fareRows,
  isoDate,
  ONE_WAY_FIELDS,
  ROUND_TRIP_FIELDS,
  SEARCH_FIELDS,
  searchRows,
  toDate,
  toMicros,
  UTC_TS,
} from "./rows.ts";
import { defineIgnavRowFunction, defineIgnavTable } from "./table.ts";

export const CABIN_CLASSES = ["economy", "premium_economy", "business", "first"] as const;

// Route codes are normalised to upper case before the request.
const IATA = { pattern: "^[A-Za-z]{3}$" };
const HOUR = { ge: 0, le: 23 };

// ------------------------------------------------------------ shared arguments

interface PassengerArgs {
  adults: bigint;
  children: bigint;
  infants_in_seat: bigint;
  infants_on_lap: bigint;
  cabin_class: string;
  checked_bags: bigint | null;
  carry_on_bags: bigint | null;
  max_price: bigint | null;
  market: string;
}

interface CarrierArgs {
  airlines_include: string[] | null;
  airlines_exclude: string[] | null;
  allow_mixed_carriers: boolean;
  allow_third_party: boolean;
}

interface TimeArgs {
  departure_earliest_hour: bigint | null;
  departure_latest_hour: bigint | null;
  arrival_earliest_hour: bigint | null;
  arrival_latest_hour: bigint | null;
}

const PASSENGER_TYPES: Record<keyof PassengerArgs, VgiDataType> = {
  adults: int64(),
  children: int64(),
  infants_in_seat: int64(),
  infants_on_lap: int64(),
  cabin_class: utf8(),
  checked_bags: int64(),
  carry_on_bags: int64(),
  max_price: int64(),
  market: utf8(),
};
const PASSENGER_DEFAULTS = {
  adults: 1,
  children: 0,
  infants_in_seat: 0,
  infants_on_lap: 0,
  cabin_class: "economy",
  checked_bags: null,
  carry_on_bags: null,
  max_price: null,
  market: "US",
};
const PASSENGER_DOCS = {
  adults: "Travelers aged 12 and over; at least 1. Party total (all four counts) is at most 9.",
  children: "Travelers aged 2-11.",
  infants_in_seat: "Infants under 2 with their own seat.",
  infants_on_lap: "Infants under 2 on an adult's lap; no more than `adults`.",
  cabin_class: "Cabin: 'economy' (default), 'premium_economy', 'business' or 'first'.",
  checked_bags:
    "Checked bags for the whole party (at most one per seated traveler). Prices then include estimated bag fees. NULL or 0 = no preference.",
  carry_on_bags:
    "Carry-on bags for the whole party (at most one per seated traveler). Prices then include estimated bag fees. NULL or 0 = no preference.",
  max_price: "Drop itineraries above this whole-trip price, in the market's currency. NULL = no limit.",
  market: "Two-letter country code of the point of sale; sets the currency and fares shown. Default 'US'.",
};
const PASSENGER_CONSTRAINTS = {
  adults: { ge: 1, le: 9 },
  children: { ge: 0, le: 8 },
  infants_in_seat: { ge: 0, le: 8 },
  infants_on_lap: { ge: 0, le: 8 },
  cabin_class: { choices: [...CABIN_CLASSES] },
  checked_bags: { ge: 0, le: 9 },
  carry_on_bags: { ge: 0, le: 9 },
  max_price: { ge: 0 },
  market: { pattern: "^[A-Za-z]{2}$" },
};

const CARRIER_TYPES: Record<keyof CarrierArgs, VgiDataType> = {
  airlines_include: list(utf8()),
  airlines_exclude: list(utf8()),
  allow_mixed_carriers: bool,
  allow_third_party: bool,
};
const CARRIER_DEFAULTS = {
  airlines_include: null,
  airlines_exclude: null,
  allow_mixed_carriers: true,
  allow_third_party: false,
};
const CARRIER_DOCS = {
  airlines_include: "Only these airlines, given as two-letter IATA airline codes. NULL = any airline.",
  airlines_exclude: "Never these airlines, as two-letter IATA codes. Cannot be combined with airlines_include.",
  allow_mixed_carriers: "Allow trips that combine tickets from different airlines. Default true.",
  allow_third_party: "Also return fares sold by online travel agencies, not only airlines. Default false.",
};

function timeTypes(prefix: string): Record<string, VgiDataType> {
  return Object.fromEntries(
    ["departure_earliest_hour", "departure_latest_hour", "arrival_earliest_hour", "arrival_latest_hour"].map((k) => [
      `${prefix}${k}`,
      int64(),
    ]),
  );
}
function timeDefaults(prefix: string): Record<string, null> {
  return Object.fromEntries(Object.keys(timeTypes(prefix)).map((k) => [k, null]));
}
function timeDocs(prefix: string, leg: string): Record<string, string> {
  return {
    [`${prefix}departure_earliest_hour`]: `${leg}: earliest departure hour (0-23, local time at the origin), inclusive.`,
    [`${prefix}departure_latest_hour`]: `${leg}: latest departure hour (0-23, local time at the origin), inclusive.`,
    [`${prefix}arrival_earliest_hour`]: `${leg}: earliest arrival hour (0-23, local time at the destination), inclusive.`,
    [`${prefix}arrival_latest_hour`]: `${leg}: latest arrival hour (0-23, local time at the destination), inclusive.`,
  };
}
function timeConstraints(prefix: string) {
  return Object.fromEntries(Object.keys(timeTypes(prefix)).map((k) => [k, HOUR]));
}

// ------------------------------------------------------------ request building

const num = (v: bigint | number | null | undefined) => (v === null || v === undefined ? null : Number(v));
const code = (v: string) => v.trim().toUpperCase();

/** An airport/metro code from an input column (not checked at bind), upper-cased. */
export function airport(v: unknown, field: string): string {
  const c = String(v).trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(c)) throw new IgnavError(`${field} must be a 3-letter IATA airport or metro code, got '${v}'`);
  return c;
}

function airlines(v: string[] | null | undefined): string[] | null {
  const codes = (v ?? []).filter((c): c is string => typeof c === "string" && c.trim() !== "").map(code);
  return codes.length > 0 ? codes : null;
}

/** Drop keys whose value is null/undefined, so the API applies its defaults. */
function compact<T extends Record<string, unknown>>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== null && v !== undefined)) as Partial<T>;
}

export function passengerBody(a: PassengerArgs) {
  return compact({
    adults: num(a.adults),
    children: num(a.children),
    infants_in_seat: num(a.infants_in_seat),
    infants_on_lap: num(a.infants_on_lap),
    cabin_class: a.cabin_class,
    checked_bags: num(a.checked_bags) || null,
    carry_on_bags: num(a.carry_on_bags) || null,
    max_price: num(a.max_price),
    market: a.market ? code(a.market) : null,
  });
}

export function carrierBody(a: CarrierArgs) {
  return compact({
    airlines_include: airlines(a.airlines_include),
    airlines_exclude: airlines(a.airlines_exclude),
    allow_mixed_carriers: a.allow_mixed_carriers,
    allow_third_party: a.allow_third_party,
  });
}

/** A TimeRangeInput from four hour arguments under `prefix`, or null when all are NULL. */
export function timeRange(a: Record<string, unknown>, prefix = ""): Record<string, number> | null {
  const range = compact({
    earliest_hour: num(a[`${prefix}departure_earliest_hour`] as bigint | null),
    latest_hour: num(a[`${prefix}departure_latest_hour`] as bigint | null),
    arrival_earliest_hour: num(a[`${prefix}arrival_earliest_hour`] as bigint | null),
    arrival_latest_hour: num(a[`${prefix}arrival_latest_hour`] as bigint | null),
  }) as Record<string, number>;
  return Object.keys(range).length > 0 ? range : null;
}

const NO_FARES = ["route_not_found"] as const;

// ------------------------------------------------------------ one_way_fares

interface OneWayArgs extends PassengerArgs, CarrierArgs, TimeArgs {
  origin: string;
  destination: string;
  departure_date: Date;
  max_stops: bigint | null;
}

const ROUTE_DOCS = {
  origin: "Three-letter IATA airport or metro code to fly from, e.g. 'SFO' or 'NYC' (all New York airports).",
  destination: "Three-letter IATA airport or metro code to fly to, e.g. 'JFK' or 'LON'.",
  departure_date: "Day of departure, local at the origin; today or later.",
  max_stops: "Most connections allowed: 0 = nonstop, 1 or 2. NULL = any.",
};

export function oneWayBody(a: OneWayArgs) {
  return compact({
    origin: airport(a.origin, "origin"),
    destination: airport(a.destination, "destination"),
    departure_date: isoDate(a.departure_date),
    max_stops: num(a.max_stops),
    departure_time_range: timeRange(a as unknown as Record<string, unknown>),
    ...passengerBody(a),
    ...carrierBody(a),
  });
}

export const oneWayFares = defineIgnavRowFunction<OneWayArgs>({
  name: "one_way_fares",
  description: "Live one-way flight fares for a route and date, one row per itinerary",
  inputs: { origin: utf8(), destination: utf8(), departure_date: dateDay() },
  namedArgs: {
    max_stops: int64(),
    ...timeTypes(""),
    ...PASSENGER_TYPES,
    ...CARRIER_TYPES,
  },
  argDefaults: { max_stops: null, ...timeDefaults(""), ...PASSENGER_DEFAULTS, ...CARRIER_DEFAULTS },
  argDocs: { ...ROUTE_DOCS, ...timeDocs("", "Flight"), ...PASSENGER_DOCS, ...CARRIER_DOCS },
  argConstraints: {
    max_stops: { ge: 0, le: 2 },
    ...timeConstraints(""),
    ...PASSENGER_CONSTRAINTS,
  },
  fields: ONE_WAY_FIELDS,
  run: async (a, key) => {
    const body = (await request("POST", "/api/fares/one-way", key, {
      body: oneWayBody(a),
      emptyOn: NO_FARES,
    })) as FareResponse | null;
    return fareRows(body?.itineraries ?? [], body?.observed_at ?? null, {
      origin: code(a.origin),
      destination: code(a.destination),
      departure_date: toDate(isoDate(a.departure_date)) as Date,
    });
  },
  tags: objectTags({
    title: "One-Way Flight Fares",
    category: "fares",
    keywords:
      "flight prices, airfare, one-way flight, cheap flights, flight search, nonstop flights, airline tickets, fare search",
    docLlm:
      "Search live one-way airfares with Ignav and return one row per bookable itinerary. Positional " +
      "arguments: origin and destination (3-letter IATA airport or metro codes such as 'SFO', 'NYC', 'LON') " +
      "and departure_date (`DATE`, today or later). Named arguments narrow the search: max_stops (0 = nonstop), " +
      "adults/children/infants_in_seat/infants_on_lap, cabin_class ('economy', 'premium_economy', 'business', " +
      "'first'), checked_bags/carry_on_bags (party totals; prices then include bag fees), max_price, " +
      "departure_/arrival_ earliest/latest hour windows (0-23 local), airlines_include/airlines_exclude " +
      "(lists of 2-letter codes), allow_mixed_carriers, allow_third_party (include OTA fares) and market " +
      "(2-letter point-of-sale country, sets currency). Key columns: price + currency (whole trip, whole " +
      "party), price_status, outbound_carrier, outbound_departure_time/outbound_arrival_time (local " +
      "`TIMESTAMP`), outbound_duration_minutes, outbound_stops, outbound_flights ('B6816, B6123'), " +
      "outbound_segments (`LIST(STRUCT)`, one per flight; UNNEST it for per-flight detail) and ignav_id (pass to " +
      "booking_links for purchase links). origin, destination and departure_date may be literals or " +
      "columns (LATERAL join over a list of routes); each distinct route is one billed Ignav request, so " +
      "limit the input rows first. A route with no service returns zero rows.",
    docMd:
      "## one_way_fares(origin, destination, departure_date, ...)\n\n" +
      "Live one-way fares for one route and date, one row per itinerary, cheapest options first as " +
      "Ignav ranks them.\n\n" +
      "Named arguments: `max_stops`, passenger counts, `cabin_class`, bag counts, `max_price`, hour " +
      "windows, airline filters, `allow_mixed_carriers`, `allow_third_party`, `market`. Each call is one " +
      "billed Ignav request.",
  }),
  examples: [
    {
      sql:
        "SELECT price, currency, outbound_carrier, outbound_departure_time, outbound_duration_minutes " +
        "FROM ignav.main.one_way_fares('SFO', 'JFK', DATE '2027-02-10', max_stops := 0) ORDER BY price LIMIT 5",
      description: "The five cheapest nonstop flights from San Francisco to New York JFK on one day",
    },
    {
      sql:
        "SELECT outbound_carrier, count(*) AS itineraries, min(price) AS cheapest " +
        "FROM ignav.main.one_way_fares('BOS', 'ORD', DATE '2027-03-05', cabin_class := 'business') " +
        "GROUP BY outbound_carrier ORDER BY cheapest",
      description: "Cheapest business-class fare per airline from Boston to Chicago",
    },
  ],
});

// ------------------------------------------------------------ round_trip_fares

interface RoundTripArgs extends OneWayArgs {
  return_date: Date;
}

export function roundTripBody(a: RoundTripArgs) {
  return compact({
    ...oneWayBody(a),
    return_date: isoDate(a.return_date),
    return_time_range: timeRange(a as unknown as Record<string, unknown>, "return_"),
  });
}

export const roundTripFares = defineIgnavRowFunction<RoundTripArgs>({
  name: "round_trip_fares",
  description: "Live round-trip flight fares for a route and pair of dates, one row per itinerary",
  inputs: { origin: utf8(), destination: utf8(), departure_date: dateDay(), return_date: dateDay() },
  namedArgs: {
    max_stops: int64(),
    ...timeTypes(""),
    ...timeTypes("return_"),
    ...PASSENGER_TYPES,
    ...CARRIER_TYPES,
  },
  argDefaults: {
    max_stops: null,
    ...timeDefaults(""),
    ...timeDefaults("return_"),
    ...PASSENGER_DEFAULTS,
    ...CARRIER_DEFAULTS,
  },
  argDocs: {
    ...ROUTE_DOCS,
    return_date: "Day of the return flight from destination back to origin; on or after departure_date.",
    max_stops: "Most connections allowed on each direction: 0 = nonstop, 1 or 2. NULL = any.",
    ...timeDocs("", "Outbound flight"),
    ...timeDocs("return_", "Return flight"),
    ...PASSENGER_DOCS,
    ...CARRIER_DOCS,
  },
  argConstraints: {
    max_stops: { ge: 0, le: 2 },
    ...timeConstraints(""),
    ...timeConstraints("return_"),
    ...PASSENGER_CONSTRAINTS,
  },
  fields: ROUND_TRIP_FIELDS,
  run: async (a, key) => {
    const body = (await request("POST", "/api/fares/round-trip", key, {
      body: roundTripBody(a),
      emptyOn: NO_FARES,
    })) as FareResponse | null;
    return fareRows(body?.itineraries ?? [], body?.observed_at ?? null, {
      origin: code(a.origin),
      destination: code(a.destination),
      departure_date: toDate(isoDate(a.departure_date)) as Date,
      return_date: toDate(isoDate(a.return_date)) as Date,
    });
  },
  tags: objectTags({
    title: "Round-Trip Flight Fares",
    category: "fares",
    keywords:
      "round trip flights, return flight prices, airfare, flight search, cheap flights, vacation flights, airline tickets",
    docLlm:
      "Search live round-trip airfares with Ignav: origin to destination on departure_date and back on " +
      "return_date, one row per itinerary. Positional arguments: origin, destination (3-letter IATA " +
      "airport or metro codes), departure_date, return_date (`DATE`). Named arguments are the same as " +
      "one_way_fares (max_stops applies to each direction; passengers, cabin_class, bags, max_price, " +
      "airline filters, allow_mixed_carriers, allow_third_party, market) plus return_departure_/" +
      "return_arrival_ earliest/latest hour windows for the return flight. price is the whole round trip " +
      "for the whole party. Outbound and return legs are flattened into outbound_* and inbound_* columns " +
      "(carrier, departure_time, arrival_time, duration_minutes, stops, flights, segments). Pass ignav_id " +
      "to booking_links for purchase links. The four positional arguments may be literals or columns " +
      "(LATERAL joins); each distinct input row is one billed request.",
    docMd:
      "## round_trip_fares(origin, destination, departure_date, return_date, ...)\n\n" +
      "Live round-trip fares, one row per itinerary, with the outbound and return legs as `outbound_*` " +
      "and `inbound_*` columns.",
  }),
  examples: [
    {
      sql:
        "SELECT price, outbound_carrier, outbound_flights, inbound_flights, " +
        "outbound_duration_minutes + inbound_duration_minutes AS total_minutes " +
        "FROM ignav.main.round_trip_fares('BOS', 'LHR', DATE '2027-03-03', DATE '2027-03-10') " +
        "ORDER BY price LIMIT 5",
      description: "Five cheapest Boston-London round trips for a week in March",
    },
    {
      sql:
        "SELECT outbound_stops + inbound_stops AS stops, count(*) AS itineraries, min(price) AS cheapest " +
        "FROM ignav.main.round_trip_fares('LAX', 'HNL', DATE '2027-04-10', DATE '2027-04-17', adults := 2, children := 1) " +
        "GROUP BY stops ORDER BY stops",
      description: "How much a family of three saves by accepting connections, LA to Honolulu",
    },
  ],
});

// ------------------------------------------------------------ search_fares

interface SearchArgs extends PassengerArgs, CarrierArgs, TimeArgs {
  origin: string;
  destination: string;
  departure_date: Date;
  second_origin: string | null;
  second_destination: string | null;
  second_departure_date: Date | null;
  max_stops: bigint | null;
  second_departure_earliest_hour: bigint | null;
  second_departure_latest_hour: bigint | null;
  second_arrival_earliest_hour: bigint | null;
  second_arrival_latest_hour: bigint | null;
}

/** The API's `legs` array: one leg, or two when any second_* argument is given. */
export function searchLegs(a: SearchArgs): Record<string, unknown>[] {
  const stops = num(a.max_stops);
  const legs: Record<string, unknown>[] = [
    compact({
      origin: code(a.origin),
      destination: code(a.destination),
      departure_date: isoDate(a.departure_date),
      max_stops: stops,
      departure_time_range: timeRange(a as unknown as Record<string, unknown>),
    }),
  ];
  const anySecond = a.second_origin || a.second_destination || a.second_departure_date;
  if (anySecond) {
    if (!a.second_departure_date) {
      throw new Error("search_fares: second_departure_date is required for a two-leg search");
    }
    legs.push(
      compact({
        // An omitted second origin/destination defaults to an ordinary return trip.
        origin: code(a.second_origin || a.destination),
        destination: code(a.second_destination || a.origin),
        departure_date: isoDate(a.second_departure_date),
        max_stops: stops,
        departure_time_range: timeRange(a as unknown as Record<string, unknown>, "second_"),
      }),
    );
  }
  return legs;
}

export function routeLabel(legs: Record<string, unknown>[]): string {
  return legs.map((l) => `${l.origin}-${l.destination} ${l.departure_date}`).join(", ");
}

export const searchFares = defineIgnavTable<SearchArgs>({
  name: "search_fares",
  description: "Live fares for a one- or two-leg trip, including open-jaw routes, one row per itinerary",
  args: {
    origin: utf8(),
    destination: utf8(),
    departure_date: dateDay(),
    second_origin: utf8(),
    second_destination: utf8(),
    second_departure_date: dateDay(),
    max_stops: int64(),
    ...timeTypes(""),
    ...timeTypes("second_"),
    ...PASSENGER_TYPES,
    ...CARRIER_TYPES,
  },
  argDefaults: {
    second_origin: null,
    second_destination: null,
    second_departure_date: null,
    max_stops: null,
    ...timeDefaults(""),
    ...timeDefaults("second_"),
    ...PASSENGER_DEFAULTS,
    ...CARRIER_DEFAULTS,
  },
  argDocs: {
    origin: "First leg: IATA airport or metro code to fly from.",
    destination: "First leg: IATA airport or metro code to fly to.",
    departure_date: "First leg: day of departure.",
    second_origin: "Second leg: where it starts. Defaults to the first leg's destination; set it for an open-jaw trip.",
    second_destination: "Second leg: where it ends. Defaults to the first leg's origin.",
    second_departure_date: "Second leg: day of departure. Setting it makes the search two legs.",
    max_stops: "Most connections allowed on each leg: 0 = nonstop, 1 or 2. NULL = any.",
    ...timeDocs("", "First leg"),
    ...timeDocs("second_", "Second leg"),
    ...PASSENGER_DOCS,
    ...CARRIER_DOCS,
  },
  argConstraints: {
    origin: IATA,
    destination: IATA,
    second_origin: IATA,
    second_destination: IATA,
    max_stops: { ge: 0, le: 2 },
    ...timeConstraints(""),
    ...timeConstraints("second_"),
    ...PASSENGER_CONSTRAINTS,
  },
  fields: SEARCH_FIELDS,
  run: async (a, key) => {
    const legs = searchLegs(a);
    const body = (await request("POST", "/api/fares/search", key, {
      body: { legs, ...passengerBody(a), ...carrierBody(a) },
      emptyOn: NO_FARES,
    })) as FareResponse | null;
    return searchRows(body?.itineraries ?? [], body?.observed_at ?? null, routeLabel(legs));
  },
  tags: objectTags({
    title: "Multi-Leg Flight Search",
    category: "fares",
    keywords:
      "open jaw flights, multi city flights, flexible flight search, multi-leg trip, airfare, flight prices, two leg itinerary",
    docLlm:
      "Flexible Ignav fare search for a trip of one or two ordered legs, including open-jaw trips (fly " +
      "into one city, home from another). Positional arguments describe the first leg: origin, " +
      "destination, departure_date. Named second_departure_date adds a second leg, which by default " +
      "returns from destination to origin; set second_origin and/or second_destination for open jaw (e.g. " +
      "JFK-LHR out, CDG-JFK back). Other named arguments match one_way_fares; max_stops applies per leg, " +
      "and second_* hour windows apply to the second leg. One row per itinerary: price (whole trip), " +
      "currency, price_status, leg_count, total_duration_minutes, total_stops, flights (legs separated by " +
      "' | '), legs (`LIST(STRUCT)` with leg_index, carrier, times, stops, flights and segments; UNNEST " +
      "it), and ignav_id for booking_links. For a plain one-way or round trip prefer one_way_fares or " +
      "round_trip_fares, whose columns are flatter. One billed request per call.",
    docMd:
      "## search_fares(origin, destination, departure_date, ...)\n\n" +
      "One- or two-leg fare search. Add `second_departure_date` for a second leg, and " +
      "`second_origin`/`second_destination` for an open-jaw trip.",
  }),
  examples: [
    {
      sql:
        "SELECT price, flights, total_stops, total_duration_minutes " +
        "FROM ignav.main.search_fares('JFK', 'LHR', DATE '2027-03-03', second_origin := 'CDG', " +
        "second_departure_date := DATE '2027-03-10') ORDER BY price LIMIT 5",
      description: "Open-jaw trip: New York to London, home from Paris a week later",
    },
    {
      sql:
        "SELECT f.price, l.leg_index, l.carrier, l.departure_time_local, l.stops " +
        "FROM ignav.main.search_fares('SEA', 'NRT', DATE '2027-05-01', second_origin := 'KIX', " +
        "second_departure_date := DATE '2027-05-15') AS f, UNNEST(f.legs) AS u(l) " +
        "WHERE f.itinerary_rank <= 3 ORDER BY f.price, l.leg_index",
      description: "Leg-by-leg detail of the top three Seattle-Tokyo-Osaka itineraries",
    },
  ],
});

// ------------------------------------------------------------ cheapest_dates

interface CheapestArgs extends PassengerArgs, TimeArgs {
  origin: string;
  destination: string;
  start_date: Date;
  end_date: Date;
  stay_days: bigint | null;
  max_stops: bigint | null;
  return_departure_earliest_hour: bigint | null;
  return_departure_latest_hour: bigint | null;
  return_arrival_earliest_hour: bigint | null;
  return_arrival_latest_hour: bigint | null;
}

export const CHEAPEST_FIELDS = [
  column("origin", utf8(), "Requested origin airport or metro code."),
  column("destination", utf8(), "Requested destination airport or metro code."),
  column("departure_date", dateDay(), "Departure date this price is for.", false),
  column("return_date", dateDay(), "Return date (departure_date + stay_days); NULL for one-way."),
  column("price", float64(), "Lowest whole-trip fare found for the date, in `currency`; NULL when none."),
  column("currency", utf8(), "ISO 4217 currency of `price`."),
  column("price_status", utf8(), "'verified' or 'unverified'. Calendar prices are usually unverified estimates."),
  column("status", utf8(), "'priced' when a qualifying fare exists, 'no_price' otherwise."),
  column("observed_at", UTC_TS(), "When Ignav retrieved the prices."),
];

export function cheapestBody(a: CheapestArgs) {
  return compact({
    origin: airport(a.origin, "origin"),
    destination: airport(a.destination, "destination"),
    departure_date_range: { start: isoDate(a.start_date), end: isoDate(a.end_date) },
    stay_days: num(a.stay_days),
    max_stops: num(a.max_stops),
    departure_time_range: timeRange(a as unknown as Record<string, unknown>),
    return_time_range: timeRange(a as unknown as Record<string, unknown>, "return_"),
    ...passengerBody(a),
  });
}

export const cheapestDates = defineIgnavRowFunction<CheapestArgs>({
  name: "cheapest_dates",
  description: "Lowest fare for each departure date in a window of up to 31 days",
  inputs: { origin: utf8(), destination: utf8(), start_date: dateDay(), end_date: dateDay() },
  namedArgs: {
    stay_days: int64(),
    max_stops: int64(),
    ...timeTypes(""),
    ...timeTypes("return_"),
    ...PASSENGER_TYPES,
  },
  argDefaults: {
    stay_days: null,
    max_stops: null,
    ...timeDefaults(""),
    ...timeDefaults("return_"),
    ...PASSENGER_DEFAULTS,
  },
  argDocs: {
    origin: ROUTE_DOCS.origin,
    destination: ROUTE_DOCS.destination,
    start_date: "First departure day to price (inclusive).",
    end_date: "Last departure day to price (inclusive); keep the window to about a month.",
    stay_days: "For round trips: return this many days after each departure (0-365). NULL (default) = one-way prices.",
    max_stops: "Most connections allowed: 0 = nonstop, 1 or 2. NULL = any.",
    ...timeDocs("", "Outbound flight"),
    ...timeDocs("return_", "Return flight (needs stay_days)"),
    ...PASSENGER_DOCS,
  },
  argConstraints: {
    stay_days: { ge: 0, le: 365 },
    max_stops: { ge: 0, le: 2 },
    ...timeConstraints(""),
    ...timeConstraints("return_"),
    ...PASSENGER_CONSTRAINTS,
  },
  fields: CHEAPEST_FIELDS,
  run: async (a, key) => {
    const days = Math.round((Date.parse(isoDate(a.end_date)) - Date.parse(isoDate(a.start_date))) / 86_400_000) + 1;
    if (days < 1 || days > 31) {
      throw new Error(`cheapest_dates: the window must cover 1 to 31 departure dates, got ${days}`);
    }
    const body = (await request("POST", "/api/fares/cheapest-dates", key, {
      body: cheapestBody(a),
      emptyOn: NO_FARES,
    })) as CheapestDatesResponse | null;
    const observed = toMicros(body?.observed_at);
    return (body?.dates ?? []).map((d) => ({
      origin: code(a.origin),
      destination: code(a.destination),
      departure_date: toDate(d.departure_date),
      return_date: toDate(d.return_date),
      price: typeof d.price?.amount === "number" ? d.price.amount : null,
      currency: d.price?.currency ?? null,
      price_status: d.price?.status ?? null,
      status: d.status ?? null,
      observed_at: observed,
    }));
  },
  tags: objectTags({
    title: "Cheapest Travel Dates",
    category: "fares",
    keywords:
      "cheapest day to fly, fare calendar, flexible dates, low fare calendar, best time to fly, price calendar, cheap flight dates",
    docLlm:
      "Find the cheapest day to fly with Ignav's fare calendar: the lowest fare for every departure date " +
      "between start_date and end_date inclusive (1 to 31 dates), one row per date, in one billed request. " +
      "Positional arguments: origin, destination (3-letter IATA airport or metro codes), start_date, " +
      "end_date. Named stay_days turns it into round-trip pricing (return that many days after each " +
      "departure; return_date column filled); omit it for one-way. Other named arguments: max_stops, " +
      "passenger counts, cabin_class, checked_bags/carry_on_bags, max_price, hour windows (return_* need " +
      "stay_days), market. Columns: departure_date, return_date, price, currency, price_status (usually " +
      "'unverified' estimates; confirm with one_way_fares or round_trip_fares), status ('priced' or " +
      "'no_price'). No airline filters here. origin, destination, start_date and end_date may be " +
      "literals or columns: a LATERAL join over a list of destinations gives the best price per " +
      "destination, one billed request per distinct row.",
    docMd:
      "## cheapest_dates(origin, destination, start_date, end_date, stay_days := NULL, ...)\n\n" +
      "The lowest fare for each departure date in a window of up to 31 days. Add `stay_days` for " +
      "round-trip prices. Calendar prices are estimates; confirm a date with `one_way_fares` or " +
      "`round_trip_fares`.",
  }),
  examples: [
    {
      sql:
        "SELECT departure_date, dayname(departure_date) AS weekday, price " +
        "FROM ignav.main.cheapest_dates('SFO', 'LAX', DATE '2027-02-01', DATE '2027-02-28') " +
        "WHERE status = 'priced' ORDER BY price, departure_date LIMIT 3",
      description: "The three cheapest days in February to fly San Francisco to Los Angeles",
    },
    {
      sql:
        "SELECT d.dest, min(c.price) AS best_price, arg_min(c.departure_date, c.price) AS best_day " +
        "FROM (VALUES ('LAX'), ('SEA'), ('LAS')) AS d(dest), " +
        "LATERAL ignav.main.cheapest_dates('SFO', d.dest, DATE '2027-02-01', DATE '2027-02-14') AS c " +
        "WHERE c.status = 'priced' GROUP BY d.dest ORDER BY best_price",
      description: "Best one-way price and day per destination over two weeks, one request per destination",
    },
    {
      sql:
        "SELECT dayname(departure_date) AS weekday, round(avg(price), 2) AS avg_price " +
        "FROM ignav.main.cheapest_dates('JFK', 'MIA', DATE '2027-03-01', DATE '2027-03-28', stay_days := 4) " +
        "GROUP BY weekday ORDER BY avg_price",
      description: "Average four-night New York-Miami round-trip price by departure weekday",
    },
  ],
});
