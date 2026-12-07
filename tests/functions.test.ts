// Unit tests. The SQL-level tests live in test/sql and run through DuckDB.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Arguments, VgiClient } from "@query-farm/vgi";
import { subprocessConnect } from "@query-farm/vgi-rpc";
import { baseUrl, formatApiError, request, resolveApiKey } from "../src/api.ts";
import { absoluteUrl, bookingRows } from "../src/booking.ts";
import { CATALOG } from "../src/catalog.ts";
import { cheapestBody, oneWayBody, searchLegs, timeRange } from "../src/fares.ts";
import { fareRows, legValue, toMicros } from "../src/rows.ts";
import { duckdbType } from "../src/table.ts";

const ROOT = join(import.meta.dir, "..");
const FIXTURES = join(ROOT, "test", "mock_api", "fixtures");
const fixture = async (name: string) => JSON.parse(await Bun.file(join(FIXTURES, `${name}.json`)).text());

function withEnv(vars: Record<string, string | undefined>, fn: () => void) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const BASE_ARGS = {
  origin: "sfo",
  destination: " jfk",
  departure_date: new Date(Date.UTC(2027, 1, 10)),
  max_stops: null,
  departure_earliest_hour: null,
  departure_latest_hour: null,
  arrival_earliest_hour: null,
  arrival_latest_hour: null,
  adults: 1n,
  children: 0n,
  infants_in_seat: 0n,
  infants_on_lap: 0n,
  cabin_class: "economy",
  checked_bags: null,
  carry_on_bags: null,
  max_price: null,
  market: "us",
  airlines_include: null,
  airlines_exclude: null,
  allow_mixed_carriers: true,
  allow_third_party: false,
};

describe("credentials", () => {
  test("the secret wins over the environment, which is the fallback", () => {
    withEnv({ IGNAV_API_KEY: "from-env" }, () => {
      expect(resolveApiKey({ s: { type: "ignav", api_key: " from-secret " } })).toBe("from-secret");
      expect(resolveApiKey({ s: { type: "other", api_key: "nope" } })).toBe("from-env");
      expect(resolveApiKey({})).toBe("from-env");
    });
    withEnv({ IGNAV_API_KEY: undefined }, () => expect(resolveApiKey(undefined)).toBeUndefined());
  });

  test("the URL override is honoured for loopback only", () => {
    withEnv({ IGNAV_API_URL: "http://127.0.0.1:9/" }, () => expect(baseUrl()).toBe("http://127.0.0.1:9"));
    withEnv({ IGNAV_API_URL: "https://evil.example.com" }, () => expect(baseUrl()).toBe("https://ignav.com"));
    withEnv({ IGNAV_API_URL: undefined }, () => expect(baseUrl()).toBe("https://ignav.com"));
  });
});

describe("request building", () => {
  test("one-way body: codes upper-cased, defaults and NULLs left to the API", () => {
    expect(oneWayBody(BASE_ARGS)).toEqual({
      origin: "SFO",
      destination: "JFK",
      departure_date: "2027-02-10",
      adults: 1,
      children: 0,
      infants_in_seat: 0,
      infants_on_lap: 0,
      cabin_class: "economy",
      market: "US",
      allow_mixed_carriers: true,
      allow_third_party: false,
    });
  });

  test("bag count 0 means no preference; airline lists are cleaned", () => {
    const body = oneWayBody({
      ...BASE_ARGS,
      checked_bags: 0n,
      carry_on_bags: 2n,
      airlines_include: ["ua", " ", "dl"],
      airlines_exclude: [],
    });
    expect(body.checked_bags).toBeUndefined();
    expect(body.carry_on_bags).toBe(2);
    expect(body.airlines_include).toEqual(["UA", "DL"]);
    expect(body.airlines_exclude).toBeUndefined();
  });

  test("time ranges map to the API's field names", () => {
    expect(timeRange({ departure_earliest_hour: 6n, arrival_latest_hour: 22n })).toEqual({
      earliest_hour: 6,
      arrival_latest_hour: 22,
    });
    expect(timeRange({ return_departure_latest_hour: 9n }, "return_")).toEqual({ latest_hour: 9 });
    expect(timeRange({})).toBeNull();
  });

  test("search legs: second leg defaults to the reverse route", () => {
    const args = {
      ...BASE_ARGS,
      second_origin: null,
      second_destination: null,
      second_departure_date: new Date(Date.UTC(2027, 1, 17)),
      second_departure_earliest_hour: 10n,
      second_departure_latest_hour: null,
      second_arrival_earliest_hour: null,
      second_arrival_latest_hour: null,
      max_stops: 1n,
    };
    expect(searchLegs(args)).toEqual([
      { origin: "SFO", destination: "JFK", departure_date: "2027-02-10", max_stops: 1 },
      {
        origin: "JFK",
        destination: "SFO",
        departure_date: "2027-02-17",
        max_stops: 1,
        departure_time_range: { earliest_hour: 10 },
      },
    ]);
    expect(() => searchLegs({ ...args, second_departure_date: null, second_origin: "CDG" })).toThrow(
      /second_departure_date/,
    );
  });

  test("cheapest-dates body", () => {
    const { departure_date: _d, airlines_include: _a, airlines_exclude: _e, ...rest } = BASE_ARGS;
    const body = cheapestBody({
      ...rest,
      start_date: new Date(Date.UTC(2027, 1, 1)),
      end_date: new Date(Date.UTC(2027, 1, 7)),
      stay_days: 3n,
      return_departure_earliest_hour: null,
      return_departure_latest_hour: null,
      return_arrival_earliest_hour: null,
      return_arrival_latest_hour: null,
    } as Parameters<typeof cheapestBody>[0]);
    expect(body.departure_date_range).toEqual({ start: "2027-02-01", end: "2027-02-07" });
    expect(body.stay_days).toBe(3);
    expect("allow_third_party" in body).toBe(false);
  });
});

describe("response conversion", () => {
  test("timestamps: wall-clock, UTC, offsets and microseconds", () => {
    expect(toMicros("2027-02-10T06:00:00")).toBe(BigInt(Date.UTC(2027, 1, 10, 6)) * 1000n);
    expect(toMicros("2027-02-10T14:00:00Z")).toBe(BigInt(Date.UTC(2027, 1, 10, 14)) * 1000n);
    expect(toMicros("2027-02-10T09:00:00-05:00")).toBe(BigInt(Date.UTC(2027, 1, 10, 14)) * 1000n);
    expect(toMicros("2026-12-07T20:42:02.749068Z")).toBe(BigInt(Date.UTC(2026, 11, 7, 20, 42, 2)) * 1000n + 749068n);
    expect(toMicros(null)).toBeNull();
    expect(toMicros("garbage")).toBeNull();
  });

  test("legs summarise their segments", async () => {
    const rt = await fixture("round_trip");
    const leg = legValue(rt.itineraries[0].inbound, 1);
    expect(leg?.stops).toBe(1);
    expect(leg?.flights).toBe("FI455, FI631");
    expect(leg?.departure_airport).toBe("LHR");
    expect(leg?.arrival_airport).toBe("BOS");
    expect(legValue(null, 0)).toBeNull();
    expect(legValue({ segments: [] }, 0)?.stops).toBeNull();
  });

  test("fare rows rank itineraries and flatten the outbound leg", async () => {
    const ow = await fixture("one_way");
    const rows = fareRows(ow.itineraries, ow.observed_at, {
      origin: "SFO",
      destination: "JFK",
      departure_date: new Date(Date.UTC(2027, 1, 10)),
    });
    expect(rows.map((r) => r.itinerary_rank)).toEqual([1, 2, 3, 4, 5]);
    expect(rows[0]).toMatchObject({ price: 159, currency: "USD", outbound_flights: "B6816", outbound_stops: 0 });
    expect("inbound_carrier" in (rows[0] as object)).toBe(false);
  });

  test("booking rows: legs named and indexed, bare URLs made absolute", async () => {
    const rows = bookingRows(await fixture("booking"));
    expect(rows.map((r) => r.leg_indexes)).toEqual([[0], [0], [0], [0]]);
    expect(rows.at(-1)?.url).toBe("https://example.com/flights/SFO-JFK");
    const search = bookingRows(await fixture("booking_search"));
    expect(search[0]).toMatchObject({ leg_indexes: [0, 1], covers: ["leg_0", "leg_1"] });
    expect(bookingRows(null)).toEqual([]);
    expect(absoluteUrl("aa.com/x")).toBe("https://aa.com/x");
    expect(absoluteUrl("https://aa.com/x")).toBe("https://aa.com/x");
  });

  test("API errors keep the status, code and field", () => {
    const err = formatApiError(
      "POST",
      "/api/fares/one-way",
      400,
      '{"error":{"type":"invalid_request","code":"invalid_market","message":"bad market","field":"market"}}',
    );
    expect(err.status).toBe(400);
    expect(err.code).toBe("invalid_market");
    expect(err.message).toContain("HTTP 400: invalid_market: bad market (field: market)");
    expect(formatApiError("GET", "/x", 502, "<html>").message).toContain("HTTP 502: <html>");
  });

  test("result column types are spelled the DuckDB way", () => {
    const fn = CATALOG.schemas[0]?.functions?.find((f) => f.meta.name === "search_fares");
    const cols = JSON.parse(fn?.meta.tags?.["vgi.result_columns_schema"] ?? "[]") as { name: string; type: string }[];
    const legs = cols.find((c) => c.name === "legs")?.type ?? "";
    expect(legs.startsWith("STRUCT(leg_index INTEGER")).toBe(true);
    expect(legs).toContain("segments STRUCT(marketing_carrier_code VARCHAR");
    expect(legs.endsWith("[]")).toBe(true);
    expect(cols.find((c) => c.name === "observed_at")?.type).toBe("TIMESTAMP WITH TIME ZONE");
    expect(typeof duckdbType).toBe("function");
  });
});

describe("against the worker and the mock API", () => {
  let client: VgiClient;
  let mock: ReturnType<typeof Bun.spawn>;
  let mockUrl: string;

  beforeAll(async () => {
    // The mock prints PORT:<n> once it is listening; it rate-limits every new body once.
    mock = Bun.spawn([process.env.PYTHON ?? "python3", join(ROOT, "test", "mock_api", "server.py")], {
      stdout: "pipe",
      stderr: "inherit",
      env: { ...process.env, MOCK_API_FLAKY: "1" },
    });
    const reader = (mock.stdout as ReadableStream<Uint8Array>).getReader();
    let text = "";
    while (!text.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    reader.releaseLock();
    const port = text.match(/^PORT:(\d+)/)?.[1];
    if (!port) throw new Error(`mock API did not report a port: ${text}`);
    mockUrl = `http://127.0.0.1:${port}`;
    // The worker gets the key from the env fallback and talks to the mock.
    process.env.IGNAV_API_URL = mockUrl;
    client = new VgiClient(
      subprocessConnect([process.execPath, "run", join(ROOT, "src", "worker.ts")], {
        env: { IGNAV_API_URL: mockUrl, IGNAV_API_KEY: "test-key" },
      }),
    );
  });

  afterAll(() => {
    client?.close();
    mock?.kill();
    delete process.env.IGNAV_API_URL;
  });

  async function table(name: string, positional: unknown[], named: Record<string, unknown> = {}) {
    const rows: Record<string, unknown>[] = [];
    for await (const page of client.tableFunctionRows({
      functionName: name,
      arguments: new Arguments(positional, new Map(Object.entries(named))),
      int64: "bigint",
    })) {
      rows.push(...page);
    }
    return rows;
  }

  test("airports through the worker (retried past a 503)", async () => {
    const rows = await table("airports", ["london"], { max_results: 3n });
    expect(rows.map((r) => r.code)).toEqual(["LON", "LHR", "LGW"]);
  });

  test("one_way_fares sends a request the API accepts", async () => {
    const rows = await table("one_way_fares", ["sfo", "jfk", new Date(Date.UTC(2027, 1, 10))], { max_stops: 0n });
    expect(rows.length).toBe(5);
    const sent = (await (await fetch(`${mockUrl}/__requests`)).json()) as { path: string; body: unknown }[];
    expect(sent.at(-1)).toEqual({
      path: "/api/fares/one-way",
      body: expect.objectContaining({ origin: "SFO", destination: "JFK", departure_date: "2027-02-10", max_stops: 0 }),
    });
  });

  test("bind rejects a bad airport code", async () => {
    await expect(table("one_way_fares", ["SFOX", "JFK", new Date(Date.UTC(2027, 1, 10))])).rejects.toThrow();
  });

  test("request: 401 is not retried and names the status", async () => {
    await expect(request("GET", "/api/airports", "wrong", { query: { q: "lo" } })).rejects.toThrow(
      /HTTP 401: invalid_api_key/,
    );
  });
});
