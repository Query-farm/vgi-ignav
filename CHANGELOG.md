# Changelog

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
