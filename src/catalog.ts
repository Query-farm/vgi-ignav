/**
 * Assemble the functions into the catalog DuckDB attaches.
 */

import {
  type CatalogDescriptor,
  field,
  type SecretTypeDescriptor,
  schema,
  utf8,
  type VgiFunction,
} from "@query-farm/vgi";
import { SECRET_TYPE } from "./api.ts";
import { airports, bookingLinks, flightBookingLinks } from "./booking.ts";
import { cheapestDates, oneWayFares, roundTripFares, searchFares } from "./fares.ts";
import { CATALOG_COMMENT, CATALOG_NAME, CATALOG_TAGS, SCHEMA_COMMENT, SCHEMA_TAGS, SOURCE_URL } from "./meta.ts";

export const FUNCTIONS: VgiFunction[] = [
  oneWayFares,
  roundTripFares,
  searchFares,
  cheapestDates,
  bookingLinks,
  flightBookingLinks,
  airports,
];

/** Registered with DuckDB so users can run CREATE SECRET (TYPE ignav, API_KEY '...'). */
export const API_SECRET_TYPE: SecretTypeDescriptor = {
  name: SECRET_TYPE,
  description: "Ignav API key (https://ignav.com/dashboard), sent as the X-Api-Key header.",
  schema: schema(
    [
      field(
        "api_key",
        utf8(),
        true,
        new Map([
          ["redact", "true"],
          ["vgi_doc", "Your Ignav API key, starting with 'ignav_'. Create or rotate it in the Ignav dashboard."],
        ]),
      ),
    ],
    new Map([["vgi_doc_url", `${SOURCE_URL}#credentials`]]),
  ),
};

interface Example {
  description: string;
  sql: string;
}

/** Publish each function's examples as `vgi.example_queries`; returns them all for the schema list. */
function stampExampleQueries(functions: VgiFunction[]): Example[] {
  const byName = new Map<string, Example[]>();
  for (const fn of functions) {
    const bucket = byName.get(fn.meta.name) ?? [];
    byName.set(fn.meta.name, bucket);
    for (const ex of fn.meta.examples ?? []) {
      if (!bucket.some((e) => e.sql === ex.sql)) bucket.push({ description: ex.description, sql: ex.sql });
    }
  }
  for (const fn of functions) {
    fn.meta.tags = { ...fn.meta.tags, "vgi.example_queries": JSON.stringify(byName.get(fn.meta.name)) };
  }
  return [...byName.values()].flat();
}

const ALL_EXAMPLES = stampExampleQueries(FUNCTIONS);

export const CATALOG: CatalogDescriptor = {
  name: CATALOG_NAME,
  comment: CATALOG_COMMENT,
  sourceUrl: SOURCE_URL,
  tags: CATALOG_TAGS,
  secretTypes: [API_SECRET_TYPE],
  schemas: [
    {
      path: ["main"],
      comment: SCHEMA_COMMENT,
      functions: FUNCTIONS,
      tags: { ...SCHEMA_TAGS, "vgi.example_queries": JSON.stringify(ALL_EXAMPLES) },
    },
  ],
};
