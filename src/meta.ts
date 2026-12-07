/**
 * Discovery metadata: the one file to edit when you rename or extend the worker.
 *
 * DuckDB, coding agents and the `vgi-lint` metadata checker all read these
 * tags. Keep every object documented and `make lint-explain` stays at 100.
 *
 * - Catalog-level tags (title, license, author, links, long description) live in
 *   `CATALOG_TAGS` below.
 * - Every function carries `objectTags(...)`: a title, a category from
 *   `SCHEMA_CATEGORIES`, search keywords, and LLM- and human-facing docs.
 */

import { field, type VgiDataType, type VgiField } from "@query-farm/vgi";

export const CATALOG_NAME = "ignav";
export const VERSION = "0.2.0";

export const SOURCE_URL = "https://github.com/Query-farm/vgi-ignav";

/**
 * Categories group functions in docs and agent tools. Every object's
 * `vgi.category` must name one of these.
 */
export const SCHEMA_CATEGORIES = [
  {
    name: "fares",
    title: "Fare Search",
    description: "Live flight prices for one-way, round-trip and open-jaw trips.",
  },
  { name: "booking", title: "Booking Links", description: "Where to buy an itinerary: airline and agency links." },
  { name: "airports", title: "Airports", description: "Look up the IATA codes fare searches take." },
] as const;

export type Category = (typeof SCHEMA_CATEGORIES)[number]["name"];

/** Turn `"a, b, c"` into the JSON array string `vgi.keywords` requires. */
export function keywordsArray(keywords: string): string {
  return JSON.stringify(
    keywords
      .split(",")
      .map((k) => k.trim())
      .filter(Boolean),
  );
}

/** Build the standard per-object discovery tags. */
export function objectTags(opts: {
  title: string;
  category: Category;
  keywords: string;
  docLlm: string;
  docMd: string;
}): Record<string, string> {
  return {
    "vgi.title": opts.title,
    "vgi.category": opts.category,
    "vgi.keywords": keywordsArray(opts.keywords),
    "vgi.doc_llm": opts.docLlm,
    "vgi.doc_md": opts.docMd,
  };
}

/** Build an Arrow field whose `comment` shows up in DuckDB's `DESCRIBE` and agent tools. */
export function column(name: string, type: VgiDataType, comment: string, nullable = true): VgiField {
  return field(name, type, nullable, new Map([["comment", comment]]));
}

export const CATALOG_DOC_LLM =
  "Live flight prices from Ignav (https://ignav.com) as DuckDB table functions, for questions like " +
  "'what is the cheapest nonstop to New York next month', 'which day is cheapest to fly', 'compare " +
  "airlines on a route' or 'where can I book this flight'. Every call makes exactly one billed request " +
  "to the Ignav API with the caller's own API key, read from an `ignav` DuckDB secret " +
  "(CREATE SECRET (TYPE ignav, API_KEY 'ignav_...')) or the IGNAV_API_KEY environment variable. Key " +
  "concepts: places are 3-letter IATA airport or metro codes ('SFO', 'NYC' for every New York airport, " +
  "'LON'), and an airport lookup resolves city names to codes; dates must be today or later; a fare " +
  "search returns one row per itinerary whose price covers the whole trip and the whole party in the " +
  "market's currency, with `price_status` saying whether it is verified; each itinerary carries an " +
  "`ignav_id` handle for fetching its booking links with the same key; the fare calendar gives one " +
  "estimated lowest price per departure day for a window of up to 31 days. Results are live and " +
  "billed, so narrow searches with named arguments (max_stops, cabin_class, airlines_include, " +
  "max_price, hour windows) instead of re-running them. Route and date arguments accept columns, so a " +
  "LATERAL join prices a list of destinations in one query (one request per distinct row).";

export const CATALOG_DOC_MD =
  "# Ignav flight fares for DuckDB\n\n" +
  "**Search live airfares from SQL.** This [VGI](https://query.farm/vgi) worker wraps the " +
  "[Ignav](https://ignav.com) flight-price API: one-way, round-trip and open-jaw fare search, a " +
  "cheapest-dates calendar, booking links and airport lookup, each returned as typed rows you can " +
  "filter, join and aggregate.\n\n" +
  "You need an Ignav API key ([sign up](https://ignav.com); the first 1,000 requests are free, then " +
  "Ignav bills per request). Each function call is one request. Fares are live: `observed_at` records " +
  "when they were retrieved, and a price is not a guarantee until booked.\n\n" +
  "This worker is not affiliated with Ignav.";

// The catalog comment is the one-line description directories show: one plain
// paragraph, no Markdown, no function list. The long overview is CATALOG_DOC_MD.
export const CATALOG_COMMENT =
  "Live flight fares from the Ignav API in DuckDB SQL: search one-way, round-trip and open-jaw " +
  "trips, find the cheapest dates to fly, look up airport codes and get airline booking links.";

export const SCHEMA_COMMENT =
  "Ignav flight search: fare search, the cheapest-dates calendar, booking links and airport lookup.";

export const SCHEMA_DOC_LLM =
  "The `main` schema holds every Ignav function. Each is a table function that makes one billed API " +
  "request with the caller's `ignav` secret and returns typed rows. A typical session resolves a city " +
  "to an IATA code, scans the fare calendar for a cheap departure day, searches itineraries on that " +
  "day (one-way, round-trip or open-jaw), then fetches booking links for the chosen itinerary's " +
  "`ignav_id`. Route and date arguments are positional; filters are named (`max_stops := 0`).";

export const SCHEMA_DOC_MD =
  "## main\n\n" +
  "Flight search in four steps: find airport codes, find a cheap day, search itineraries, get booking " +
  "links.\n\n" +
  "Each call is one billed Ignav request made with your own API key, so filter with named arguments " +
  "rather than re-running a search.";

export const AGENT_TEST_TASKS = [
  {
    name: "london_airport_codes",
    prompt: "Using the ignav worker, list the IATA codes of airports matching 'london'.",
  },
  {
    name: "cheapest_nonstop_sfo_jfk",
    prompt:
      "Using the ignav worker, find the cheapest nonstop one-way fare from SFO to JFK departing 60 days " +
      "from today. Return the price and the airline.",
  },
  {
    name: "cheapest_day_in_window",
    prompt:
      "Using the ignav worker, which departure date in the 7 days starting 45 days from today has the " +
      "lowest one-way fare from SFO to LAX?",
  },
  {
    name: "round_trip_boston_london",
    prompt:
      "Using the ignav worker, what is the cheapest round trip from BOS to LHR leaving 90 days from today " +
      "and returning a week later? Give the price and both directions' flight numbers.",
  },
  {
    name: "open_jaw_new_york_london_paris",
    prompt:
      "Using the ignav worker, price an open-jaw trip: JFK to LHR 90 days from today, then CDG back to " +
      "JFK 97 days from today. List the three cheapest itineraries with their flights.",
  },
  {
    name: "known_flight_booking_links",
    prompt:
      "Using the ignav worker, where can I buy JetBlue (B6) flight 816 from SFO to JFK 60 days from " +
      "today? List the providers and their prices.",
  },
  {
    name: "book_cheapest_result",
    prompt:
      "Using the ignav worker, find the cheapest one-way fare from SFO to JFK 60 days from today and " +
      "list the booking links for that exact itinerary.",
  },
];

export const CATALOG_TAGS: Record<string, string> = {
  "vgi.title": "Ignav Flight Fares",
  "vgi.subtitle": "Live airfare search, cheapest dates, booking links and airport codes from the Ignav API.",
  "vgi.doc_llm": CATALOG_DOC_LLM,
  "vgi.doc_md": CATALOG_DOC_MD,
  "vgi.source_url": SOURCE_URL,
  "vgi.icon_url": "https://query.farm/media-kit/products/vgi/vgi-logo.png",
  "vgi.license": "0BSD",
  "vgi.author": "Query.Farm",
  "vgi.copyright": "Copyright 2026 Query.Farm LLC",
  "vgi.keywords": keywordsArray(
    "flights, airfare, flight prices, ignav, travel, airline tickets, cheap flights, booking, airports",
  ),
  "vgi.support_contact": `${SOURCE_URL}/issues`,
  "vgi.support_policy_url": `${SOURCE_URL}#support`,
  "vgi.agent_test_tasks": JSON.stringify(AGENT_TEST_TASKS),
};

export const SCHEMA_TAGS: Record<string, string> = {
  "vgi.title": "Ignav Flight Search",
  domain: "travel",
  "vgi.keywords": keywordsArray("flight search, airfare, fare calendar, booking links, iata codes"),
  "vgi.doc_llm": SCHEMA_DOC_LLM,
  "vgi.doc_md": SCHEMA_DOC_MD,
  "vgi.categories": JSON.stringify(SCHEMA_CATEGORIES),
};
