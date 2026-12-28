<p align="center">
  <a href="https://query.farm">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://query.farm/media-kit/logo/wordmark-dark.svg">
      <img src="https://query.farm/media-kit/logo/wordmark-light.svg" alt="Query.Farm" width="300">
    </picture>
  </a>
</p>

<h1 align="center">Search Live Flight Fares in DuckDB with Ignav</h1>

<p align="center">
  <a href="https://github.com/Query-farm/vgi-ignav/actions/workflows/ci.yml"><img src="https://github.com/Query-farm/vgi-ignav/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://github.com/Query-farm/vgi-ignav/releases/latest"><img src="https://img.shields.io/github/v/release/Query-farm/vgi-ignav?sort=semver&color=45632F" alt="Latest release"></a>
  <a href="https://query.farm/products/orchard/connectors/ignav/"><img src="https://img.shields.io/badge/docs-Orchard-D9A441" alt="Documentation on Orchard"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-0BSD-blue" alt="License: 0BSD"></a>
  <a href="https://query.farm/vgi/"><img src="https://query.farm/media-kit/shields/vgi-worker.svg" alt="vgi worker: query.farm" height="20"></a>
</p>

<p align="center"><b>vgi-ignav</b> · a <a href="https://query.farm/vgi/">VGI</a> worker by <a href="https://query.farm">Query.Farm</a></p>

A [VGI](https://query.farm/vgi) worker that brings the [Ignav](https://ignav.com)
flight-price API to DuckDB SQL: one-way, round-trip and open-jaw fare search, a
cheapest-dates calendar, airline and travel-agency booking links, and airport code
lookup, each returned as typed rows you can filter, join and aggregate.

<p align="center">
  <a href="https://query.farm/products/orchard/connectors/ignav/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://query.farm/media-kit/products/orchard/orchard-banner-dark.png">
      <img src="https://query.farm/media-kit/products/orchard/orchard-banner-light.png" alt="Documentation and hosting on Orchard: every function and table with runnable examples; run it yourself or let Query.Farm host it" width="640">
    </picture>
  </a>
</p>

## Quick start

```sql
SET allow_extension_repositories = 'allowed';

CREATE EXTENSION REPOSITORY IF NOT EXISTS query_farm
    WITH PREFIX 'https://duckdb-extensions.query.farm';

INSTALL vgi FROM query_farm;
LOAD vgi FROM query_farm;

ATTACH 'ignav' AS ignav (
  TYPE vgi,
  LOCATION 'github-auto://Query-farm/vgi-ignav'
);

CREATE SECRET (TYPE ignav, API_KEY 'ignav_...');

-- The five cheapest nonstop flights from San Francisco to New York JFK on one day
SELECT price, currency, outbound_carrier, outbound_departure_time,
       outbound_duration_minutes
FROM ignav.main.one_way_fares('SFO', 'JFK', DATE '2027-02-10', max_stops := 0)
ORDER BY price
LIMIT 5;

-- The three cheapest days in February to fly San Francisco to Los Angeles
SELECT departure_date, dayname(departure_date) AS weekday, price
FROM ignav.main.cheapest_dates('SFO', 'LAX', DATE '2027-02-01', DATE '2027-02-28')
WHERE status = 'priced'
ORDER BY price, departure_date
LIMIT 3;

-- Open-jaw trip: New York to London, home from Paris a week later
SELECT price, flights, total_stops, total_duration_minutes
FROM ignav.main.search_fares('JFK', 'LHR', DATE '2027-03-03',
                             second_origin := 'CDG',
                             second_departure_date := DATE '2027-03-10')
ORDER BY price
LIMIT 5;
```

| Function | What it returns |
|---|---|
| `airports(query, max_results := 10)` | IATA airport and metro codes matching a city, name or code |
| `one_way_fares(origin, destination, departure_date, ...)` | one row per one-way itinerary |
| `round_trip_fares(origin, destination, departure_date, return_date, ...)` | one row per round trip, outbound and return legs flattened |
| `search_fares(origin, destination, departure_date, ...)` | one- or two-leg trips, including open jaw |
| `cheapest_dates(origin, destination, start_date, end_date, stay_days := NULL, ...)` | the lowest fare for each departure day, up to 31 days |
| `booking_links(ignav_id)` | where to buy an itinerary from a fare search |
| `flight_booking_links(origin, destination, departure_date, carrier_code, flight_number, ...)` | where to buy a flight you know by number |

Route and date arguments of `one_way_fares`, `round_trip_fares` and `cheapest_dates`
accept columns, so one query can price a whole list of destinations:

```sql
-- Best one-way price and day per destination over two weeks (one request per destination)
SELECT d.dest, min(c.price) AS best_price, arg_min(c.departure_date, c.price) AS best_day
FROM (VALUES ('LAX'), ('SEA'), ('LAS')) AS d(dest),
     LATERAL ignav.main.cheapest_dates('SFO', d.dest, DATE '2027-02-01', DATE '2027-02-14') AS c
WHERE c.status = 'priced'
GROUP BY d.dest
ORDER BY best_price;
```

Fare searches take named filters: `max_stops`, `adults`, `children`, `infants_in_seat`,
`infants_on_lap`, `cabin_class`, `checked_bags`, `carry_on_bags`, `max_price`,
departure and arrival hour windows, `airlines_include`, `airlines_exclude`,
`allow_mixed_carriers`, `allow_third_party` and `market`. Prices cover the whole trip
for the whole party in the market's currency; `price_status` says whether a price is
verified, and `observed_at` when it was retrieved.

## Credentials

Every function calls the Ignav API with **your own API key**. Create one at
[ignav.com](https://ignav.com) (the first 1,000 requests are free; after that Ignav
bills per successful request), then give it to DuckDB as a secret, **after** attaching
the worker, because the worker registers the `ignav` secret type:

```sql
CREATE SECRET ignav (TYPE ignav, API_KEY 'ignav_...');
```

When no secret exists, the worker falls back to the `IGNAV_API_KEY` environment
variable of the worker process. The key is sent only to `https://ignav.com` as the
`X-Api-Key` header, is redacted in `SHOW SECRETS`, and is never logged or stored in
query state.

**Billing.** Ignav counts successful requests, including searches with no
matches. Binding and `EXPLAIN` make no requests. In a `LATERAL` join each
distinct input in a batch requires a lookup. Limit the input first and use
named filters to narrow a search. A request past your account's monthly
spending limit fails with `429 monthly_spend_limit_reached`.

**Booking links.** Use the same Ignav account that ran the search. A `LATERAL`
join can fetch links for the cheapest itinerary in one query. Put
`ORDER BY price LIMIT 1` in the search subquery to look up just one `ignav_id`.

The query never reserves a seat. Links with the same `option_index` for an
itinerary are alternatives. Choose one link per group and check `covers` for the
legs in each purchase. Confirm price and availability on the seller's site.

A route with no service returns zero rows. This worker is not affiliated with
Ignav. See the [Ignav terms](https://ignav.com/terms).

## Documentation

- **[Orchard: Search Live Flight Fares with Ignav](https://query.farm/products/orchard/connectors/ignav/)**: every function, with examples you can run, and setup for each way to run the worker (release binary, signed Docker image, or your own server).
- [Catalog reference](https://query.farm/products/orchard/connectors/ignav/#catalog): the full list of functions with their arguments and columns.
- [Ignav API documentation](https://ignav.com/docs): the API this worker wraps.
- [What is VGI?](https://query.farm/vgi/): the protocol that connects workers like this one to DuckDB.

<p align="center">
  <a href="https://query.farm/vgi/"><img src="https://query.farm/media-kit/products/vgi/vgi-logo.png" alt="VGI: Vector Gateway Interface" width="160"></a>
</p>

## Development

```bash
make check   # lint, unit tests, SQL tests over stdio/launch/http against an offline Ignav mock, vgi-lint
```

The tests never call Ignav: `test/mock_api/server.py` replays recorded responses and
checks every request body against the fields the real API accepts.

## Support

Open an issue at [github.com/Query-farm/vgi-ignav/issues](https://github.com/Query-farm/vgi-ignav/issues).

## License

0BSD, see [LICENSE](LICENSE). Written by [Query.Farm](https://query.farm).

Copyright 2026 Query Farm LLC - https://query.farm
