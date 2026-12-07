/**
 * Booking links and airport lookup: booking_links, flight_booking_links, airports.
 */

import {
  batchFromColumns,
  bool,
  dateDay,
  defineRowTransformFunction,
  float64,
  int32,
  int64,
  list,
  parentRowsMetadata,
  schema,
  utf8,
} from "@query-farm/vgi";
import { type Airport, type BookingResponse, IgnavError, request, requireApiKey, SECRET_TYPE } from "./api.ts";
import { column, objectTags } from "./meta.ts";
import { isoDate, legValue, toColumns } from "./rows.ts";
import { defineIgnavTable, resultColumnsSchema } from "./table.ts";

const code = (v: string) => v.trim().toUpperCase();
const num = (v: bigint | null | undefined) => (v === null || v === undefined ? null : Number(v));

// ------------------------------------------------------------ booking links

export const BOOKING_FIELDS = [
  column("option_index", int32, "Zero-based booking option; one option may cover several legs.", false),
  column(
    "leg_indexes",
    list(int32),
    "Zero-based legs this link books: [0] outbound, [1] return, [0, 1] the whole trip.",
  ),
  column("covers", list(utf8()), "The same legs by name: 'outbound', 'inbound', or 'leg_<n>' for flexible searches."),
  column("provider_name", utf8(), "Who sells the ticket: an airline or an online travel agency.", false),
  column("provider_type", utf8(), "'airline' or 'third_party' (an online travel agency)."),
  column("specificity", utf8(), "'exact_flight' (deep link to these flights) or 'search_results' (a results page)."),
  column("fare_name", utf8(), "The provider's fare brand, e.g. 'Main Basic'."),
  column("price", float64(), "This provider's price for the legs it covers, in `currency`."),
  column("currency", utf8(), "ISO 4217 currency of `price`."),
  column("price_status", utf8(), "'verified' or 'unverified'. A link does not guarantee price or availability."),
  column("url", utf8(), "Booking URL. https:// is added when the API returns a bare host.", false),
  column("itinerary_price", float64(), "Whole-trip price of the itinerary these links book."),
  column("itinerary_flights", utf8(), "Flights of the itinerary in order, legs separated by ' | '."),
];

export const BOOKING_SCHEMA = schema([...BOOKING_FIELDS]);
const IGNAV_ID = /^[A-Za-z0-9_-]{8,128}$/;

/** Ignav may return `aa.com/booking/...`: make every URL absolute. */
export function absoluteUrl(url: string): string {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url.replace(/^\/+/, "")}`;
}

export function bookingRows(body: BookingResponse | null): Record<string, unknown>[] {
  if (!body) return [];
  const it = body.itinerary ?? ({} as BookingResponse["itinerary"]);
  const legs = it.legs ?? [it.outbound, it.inbound].filter((l) => l);
  const flights =
    legs
      .map((l, i) => legValue(l, i)?.flights ?? "")
      .filter((f) => f !== "")
      .join(" | ") || null;
  const rows: Record<string, unknown>[] = [];
  (body.booking_options ?? []).forEach((option, optionIndex) => {
    let indexes: number[];
    let covers: string[];
    if (option.leg_indexes) {
      indexes = option.leg_indexes;
      covers = indexes.map((i) => `leg_${i}`);
    } else {
      covers = option.legs ?? [];
      indexes = covers.map((name) => (name === "inbound" ? 1 : 0));
    }
    for (const link of option.links ?? []) {
      rows.push({
        option_index: optionIndex,
        leg_indexes: indexes,
        covers,
        provider_name: link.provider_name,
        provider_type: link.provider_type ?? null,
        specificity: link.specificity ?? null,
        fare_name: link.fare_name ?? null,
        price: typeof link.price?.amount === "number" ? link.price.amount : null,
        currency: link.price?.currency ?? null,
        price_status: link.price?.status ?? null,
        url: absoluteUrl(link.url),
        itinerary_price: typeof it.price?.amount === "number" ? it.price.amount : null,
        itinerary_flights: flights,
      });
    }
  });
  return rows;
}

const NOT_FOUND = ["ignav_id_not_found", "itinerary_not_found"] as const;

const BOOKING_COLUMNS_LLM =
  "One row per link: option_index, leg_indexes/covers (which legs the link books; an airline may " +
  "sell the outbound and return separately), provider_name, provider_type ('airline' or " +
  "'third_party'), specificity ('exact_flight' deep link or 'search_results' page), fare_name, price, " +
  "currency, price_status, url, itinerary_price, itinerary_flights. A link does not guarantee price or " +
  "availability.";

/** The most ignav_ids one worker call receives: bounds each call's latency (one request per id). */
export const BOOKING_IDS_PER_CALL = 10;

/**
 * booking_links is a row-transform function: its `ignav_id` may be a literal or
 * a column, so `FROM (search) f, LATERAL booking_links(f.ignav_id)` books search
 * results in one query. Each distinct id in a batch is one billed request.
 */
export const bookingLinks = defineRowTransformFunction({
  name: "booking_links",
  description: "Where to buy an itinerary found by a fare search: airline and agency booking links",
  args: { ignav_id: utf8() },
  argDocs: {
    ignav_id:
      "The ignav_id from a fare search result, as a literal or a column. Valid only for the API key " +
      "that ran the search; NULL rows are skipped.",
  },
  requiredSecrets: [SECRET_TYPE],
  onBind: () => ({ outputSchema: BOOKING_SCHEMA }),
  inputRowsPerCall: BOOKING_IDS_PER_CALL,
  process: async (params, batch, out) => {
    const key = requireApiKey(params.secrets);
    const column = batch.getChild("ignav_id") ?? batch.getChildAt(0);
    const rows: Record<string, unknown>[] = [];
    const parents: number[] = [];
    const memo = new Map<string, Record<string, unknown>[]>();
    for (let i = 0; i < batch.numRows; i++) {
      const raw = column?.get(i);
      if (raw === null || raw === undefined) continue;
      const id = String(raw).trim();
      if (!IGNAV_ID.test(id)) throw new IgnavError(`booking_links: '${id}' is not an ignav_id`);
      let result = memo.get(id);
      if (!result) {
        result = bookingRows(
          (await request("POST", "/api/fares/booking-links", key, {
            body: { ignav_id: id },
            emptyOn: NOT_FOUND,
          })) as BookingResponse | null,
        );
        memo.set(id, result);
      }
      for (const row of result) {
        rows.push(row);
        parents.push(i);
      }
    }
    out.emit(
      batchFromColumns(toColumns(rows, BOOKING_FIELDS), params.outputSchema),
      parentRowsMetadata(parents, rows.length),
    );
  },
  tags: {
    ...objectTags({
      title: "Booking Links for an Itinerary",
      category: "booking",
      keywords: "book flight, booking link, buy ticket, airline website, purchase flight, where to book, deep link",
      docLlm:
        "Return the places to buy one itinerary found by one_way_fares, round_trip_fares or search_fares. " +
        "Argument: ignav_id (`VARCHAR`), a literal or a column, from that search's ignav_id column; it is " +
        "valid only for the same API key, and an unknown or expired id returns zero rows. Use it in a " +
        "LATERAL join over a narrowed search (e.g. ORDER BY price LIMIT 1) to book results in one query: " +
        "each distinct ignav_id is one billed request, so limit the rows first. " +
        BOOKING_COLUMNS_LLM,
      docMd:
        "## booking_links(ignav_id)\n\n" +
        "Booking links for an itinerary returned by a fare search, by its `ignav_id`. Pass a literal, or " +
        "a column in a `LATERAL` join over a search to book its results in one query.\n\n" +
        "The id is tied to the API key that ran the search. Each distinct id is one billed request.",
    }),
    "vgi.result_columns_schema": resultColumnsSchema(BOOKING_FIELDS),
  },
  examples: [
    {
      sql:
        "SELECT provider_name, provider_type, fare_name, price, url " +
        "FROM ignav.main.booking_links('4af86319be9e1057b49020842e88015b') ORDER BY price",
      description: "Every way to buy one itinerary, cheapest first (use an ignav_id from your own search)",
    },
    {
      sql:
        "SELECT f.price AS fare, b.provider_name, b.fare_name, b.price, b.url " +
        "FROM (SELECT ignav_id, price FROM ignav.main.one_way_fares('SFO', 'JFK', DATE '2027-02-10') " +
        "ORDER BY price LIMIT 1) AS f, LATERAL ignav.main.booking_links(f.ignav_id) AS b ORDER BY b.price",
      description: "Search, then fetch booking links for the cheapest result, in one query",
    },
  ],
});

interface FlightBookingArgs {
  origin: string;
  destination: string;
  departure_date: Date;
  carrier_code: string;
  flight_number: string;
  return_date: Date | null;
  return_carrier_code: string | null;
  return_flight_number: string | null;
  adults: bigint;
  children: bigint;
  infants_in_seat: bigint;
  infants_on_lap: bigint;
  market: string;
  allow_third_party: boolean;
}

export function flightBookingBody(a: FlightBookingArgs): Record<string, unknown> {
  const body: Record<string, unknown> = {
    origin: code(a.origin),
    destination: code(a.destination),
    departure_date: isoDate(a.departure_date),
    outbound_carrier_code: code(a.carrier_code),
    outbound_flight_number: a.flight_number.trim(),
    adults: num(a.adults),
    children: num(a.children),
    infants_in_seat: num(a.infants_in_seat),
    infants_on_lap: num(a.infants_on_lap),
    market: code(a.market),
    allow_third_party: a.allow_third_party,
  };
  if (a.return_date) {
    if (!a.return_carrier_code || !a.return_flight_number) {
      throw new Error("flight_booking_links: return_date needs return_carrier_code and return_flight_number");
    }
    body.return_date = isoDate(a.return_date);
    body.inbound_carrier_code = code(a.return_carrier_code);
    body.inbound_flight_number = a.return_flight_number.trim();
  } else if (a.return_carrier_code || a.return_flight_number) {
    throw new Error("flight_booking_links: return_carrier_code and return_flight_number need return_date");
  }
  return body;
}

export const flightBookingLinks = defineIgnavTable<FlightBookingArgs>({
  name: "flight_booking_links",
  description: "Booking links for a specific flight you already know, by carrier code and flight number",
  args: {
    origin: utf8(),
    destination: utf8(),
    departure_date: dateDay(),
    carrier_code: utf8(),
    flight_number: utf8(),
    return_date: dateDay(),
    return_carrier_code: utf8(),
    return_flight_number: utf8(),
    adults: int64(),
    children: int64(),
    infants_in_seat: int64(),
    infants_on_lap: int64(),
    market: utf8(),
    allow_third_party: bool,
  },
  argDefaults: {
    return_date: null,
    return_carrier_code: null,
    return_flight_number: null,
    adults: 1,
    children: 0,
    infants_in_seat: 0,
    infants_on_lap: 0,
    market: "US",
    allow_third_party: false,
  },
  argDocs: {
    origin: "Three-letter IATA code of the departure airport.",
    destination: "Three-letter IATA code of the arrival airport.",
    departure_date: "Day the outbound flight departs.",
    carrier_code: "Two-letter IATA code of the outbound marketing airline, e.g. 'UA'.",
    flight_number: "Outbound flight number without the carrier code, e.g. '101'.",
    return_date: "Day the return flight departs; set it with return_carrier_code and return_flight_number.",
    return_carrier_code: "Two-letter IATA code of the return flight's airline.",
    return_flight_number: "Return flight number without the carrier code.",
    adults: "Travelers aged 12 and over.",
    children: "Travelers aged 2-11.",
    infants_in_seat: "Infants under 2 with their own seat.",
    infants_on_lap: "Infants under 2 on an adult's lap.",
    market: "Two-letter point-of-sale country code. Default 'US'.",
    allow_third_party: "Also return online travel agency links. Default false.",
  },
  argConstraints: {
    origin: { pattern: "^[A-Za-z]{3}$" },
    destination: { pattern: "^[A-Za-z]{3}$" },
    carrier_code: { pattern: "^[A-Za-z0-9]{2}$" },
    flight_number: { pattern: "^[0-9]{1,4}[A-Za-z]?$" },
    return_carrier_code: { pattern: "^[A-Za-z0-9]{2}$" },
    return_flight_number: { pattern: "^[0-9]{1,4}[A-Za-z]?$" },
    adults: { ge: 1, le: 9 },
    children: { ge: 0, le: 8 },
    infants_in_seat: { ge: 0, le: 8 },
    infants_on_lap: { ge: 0, le: 8 },
    market: { pattern: "^[A-Za-z]{2}$" },
  },
  fields: BOOKING_FIELDS,
  run: async (a, key) =>
    bookingRows(
      (await request("POST", "/api/fares/booking-links", key, {
        body: flightBookingBody(a),
        emptyOn: NOT_FOUND,
      })) as BookingResponse | null,
    ),
  tags: objectTags({
    title: "Booking Links for a Known Flight",
    category: "booking",
    keywords: "book specific flight, flight number, booking link, buy ticket, airline deep link, purchase flight",
    docLlm:
      "Booking links for flights you already know by number, without running a fare search first. " +
      "Positional arguments: origin, destination (3-letter IATA airport codes), departure_date, " +
      "carrier_code (2-letter airline code, e.g. 'UA') and flight_number (e.g. '101'). For a round trip add " +
      "named return_date, return_carrier_code and return_flight_number together. Other named arguments: " +
      "adults, children, infants_in_seat, infants_on_lap, market, allow_third_party. An itinerary Ignav " +
      "cannot find returns zero rows. " +
      BOOKING_COLUMNS_LLM +
      " Prefer booking_links(ignav_id) when you have a search result. One billed request per call.",
    docMd:
      "## flight_booking_links(origin, destination, departure_date, carrier_code, flight_number, ...)\n\n" +
      "Booking links for a known flight (and optionally a known return flight).",
  }),
  examples: [
    {
      sql:
        "SELECT provider_name, fare_name, price, url " +
        "FROM ignav.main.flight_booking_links('SFO', 'JFK', DATE '2027-02-10', 'B6', '816') ORDER BY price",
      description: "Fare brands and booking links for JetBlue 816 on one date",
    },
    {
      sql:
        "SELECT covers, provider_name, price " +
        "FROM ignav.main.flight_booking_links('SFO', 'JFK', DATE '2027-02-10', 'B6', '816', " +
        "return_date := DATE '2027-02-17', return_carrier_code := 'B6', return_flight_number := '15') " +
        "ORDER BY option_index, price",
      description: "Links for a known round trip, showing which legs each link books",
    },
  ],
});

// ------------------------------------------------------------ airports

export const AIRPORT_FIELDS = [
  column(
    "code",
    utf8(),
    "Three-letter IATA airport or metro code; use it as a fare search origin or destination.",
    false,
  ),
  column("name", utf8(), "Airport or metro-area name."),
  column("city", utf8(), "City served."),
  column("country", utf8(), "Two-letter ISO country code."),
  column("match_rank", int32, "Ignav's relevance order, 1 = best match.", false),
];

export const airports = defineIgnavTable<{ query: string; max_results: bigint }>({
  name: "airports",
  description: "Look up airport and metro-area IATA codes by city, name or code",
  args: { query: utf8(), max_results: int64() },
  argDefaults: { max_results: 10 },
  argDocs: {
    query: "Text to match: a city ('san francisco'), airport name ('heathrow') or code ('LHR'); at least 2 characters.",
    max_results: "Most matches to return, 1-20. Default 10.",
  },
  argConstraints: { query: { pattern: "\\S.*\\S" }, max_results: { ge: 1, le: 20 } },
  fields: AIRPORT_FIELDS,
  run: async (a, key) => {
    const body = (await request("GET", "/api/airports", key, {
      query: { q: a.query.trim(), limit: String(Number(a.max_results)) },
    })) as Airport[] | null;
    return (body ?? []).map((ap, i) => ({ ...ap, match_rank: i + 1 }));
  },
  tags: objectTags({
    title: "Airport Code Lookup",
    category: "airports",
    keywords: "airport code, iata code, find airport, airport search, metro code, city airports, airport lookup",
    docLlm:
      "Find the IATA codes the fare functions need. Arguments: query (`VARCHAR`, at least 2 characters: a " +
      "city, airport name or code) and named max_results (1-20, default 10). Returns code (3-letter IATA " +
      "airport or metro code such as 'NYC' for all New York airports), name, city, country (2-letter) and " +
      "match_rank (1 = best). Use it before one_way_fares/round_trip_fares/cheapest_dates when you only " +
      "know a city name. One billed request per call.",
    docMd:
      "## airports(query, max_results := 10)\n\n" + "Airport and metro-area IATA codes matching a city, name or code.",
  }),
  examples: [
    {
      sql: "SELECT code, name, city, country FROM ignav.main.airports('london') ORDER BY match_rank",
      description: "Airports and the metro code serving London",
    },
    {
      sql:
        "SELECT country, count(*) AS airports FROM ignav.main.airports('san', max_results := 20) " +
        "GROUP BY country ORDER BY airports DESC, country",
      description: "Which countries the top 20 matches for 'san' are in",
    },
  ],
});
