# Changelog

## 0.2.1

Documentation, metadata and example queries only; no change to function signatures,
output columns or API calls.

- `booking_links` fetches checkout links and never reserves a seat. Links sharing an
  `option_index` are alternatives: choose one per group, and check `covers` for the legs.
- An `ignav_id` works with any API key on the Ignav account that ran the search, not only
  the same key.
- Clarified how a `LATERAL` join can make several requests, and that mixed carriers means
  several marketing carriers within one leg.

## 0.2.0

- `one_way_fares`, `round_trip_fares` and `cheapest_dates` take their route and date
  arguments as columns as well as literals, so a `LATERAL` join prices a list of
  destinations in one query (e.g. best price per destination). Each distinct input row
  is one billed request; up to four run at once. NULL rows are skipped.
- Airport codes passed as columns are validated per row with a clear error.

## 0.1.0

Initial release: the Ignav flight-price API as DuckDB table functions.

- `airports`, `one_way_fares`, `round_trip_fares`, `search_fares` (one or two legs,
  open jaw), `cheapest_dates`, `booking_links`, `flight_booking_links`.
- `booking_links` accepts a column, so a `LATERAL` join books search results in one query.
- API key from an `ignav` DuckDB secret, falling back to `IGNAV_API_KEY`.
- Retries `503 server_busy` honouring `Retry-After`; never retries the monthly
  spending limit. A route with no service returns zero rows.
- Offline test suite against a mock that checks request bodies against the API's
  accepted fields.

Targets: @query-farm/vgi 0.52 · VGI protocol 3.4 · Haybarn 2.0.1rc3 · vgi-lint-check 2.x (unpinned)
