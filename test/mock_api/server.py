#!/usr/bin/env python3
"""An offline, dependency-free mock of the Ignav API used by the tests.

Responses come from ``fixtures/`` (real Ignav answers, trimmed, with booking
URLs and ignav_ids replaced). Request bodies are checked against the fields the
real API accepts (it rejects unknown fields with 400 invalid_request_body), so
a request the worker builds wrongly fails here too.

Endpoints: ``GET /api/health``, ``GET /api/airports``, ``POST /api/fares/one-way``,
``/round-trip``, ``/search``, ``/cheapest-dates``, ``/booking-links``, plus
``GET /__requests`` (every JSON body received, for assertions).

Behaviour switches
------------------
* ``MOCK_API_KEY`` (default ``test-key``): every ``/api`` request except health
  must send ``X-Api-Key: <key>`` or it gets 401 ``invalid_api_key``.
* ``MOCK_API_FLAKY=1``: the first request for each distinct body answers
  ``503 server_busy`` with ``Retry-After: 0``, exercising the retry path.
* Origin ``ZZZ`` -> 404 ``route_not_found`` (no fares); origin ``BAD`` -> 400
  ``invalid_airport_code`` with ``field``; origin ``QQQ`` -> 424
  ``unsupported_search``; origin ``LIM`` -> 429 ``monthly_spend_limit_reached``.
* Filters ``max_stops``, ``max_price`` and ``airlines_include`` are applied.

Usage::

    python3 test/mock_api/server.py            # prints PORT:<n> once listening
"""

from __future__ import annotations

import argparse
import contextlib
import datetime as dt
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

FIXTURES = Path(__file__).resolve().parent / "fixtures"
API_KEY = os.environ.get("MOCK_API_KEY", "test-key")
FLAKY = os.environ.get("MOCK_API_FLAKY") == "1"

AIRPORTS = [
    {"code": "LON", "name": "London (all airports)", "city": "London", "country": "GB"},
    {"code": "LHR", "name": "Heathrow Airport", "city": "London", "country": "GB"},
    {"code": "LGW", "name": "Gatwick Airport", "city": "London", "country": "GB"},
    {"code": "LCY", "name": "London City Airport", "city": "London", "country": "GB"},
    {"code": "YXU", "name": "London International Airport", "city": "London", "country": "CA"},
    {"code": "SFO", "name": "San Francisco International Airport", "city": "San Francisco", "country": "US"},
    {"code": "OAK", "name": "Oakland San Francisco Bay Airport", "city": "Oakland", "country": "US"},
    {"code": "SJC", "name": "Mineta San Jose International Airport", "city": "San Jose", "country": "US"},
]

PASSENGER = {
    "adults", "children", "infants_in_seat", "infants_on_lap", "cabin_class", "checked_bags",
    "carry_on_bags", "max_price", "market",
}
CARRIER = {"airlines_include", "airlines_exclude", "allow_mixed_carriers", "allow_third_party"}
TIME_RANGE = {"earliest_hour", "latest_hour", "arrival_earliest_hour", "arrival_latest_hour"}
ALLOWED = {
    "/api/fares/one-way": PASSENGER | CARRIER | {
        "origin", "destination", "departure_date", "max_stops", "departure_time_range"},
    "/api/fares/round-trip": PASSENGER | CARRIER | {
        "origin", "destination", "departure_date", "return_date", "max_stops",
        "departure_time_range", "return_time_range"},
    "/api/fares/search": PASSENGER | CARRIER | {"legs"},
    "/api/fares/cheapest-dates": PASSENGER | {
        "origin", "destination", "departure_date_range", "stay_days", "max_stops",
        "departure_time_range", "return_time_range"},
    "/api/fares/booking-links": {
        "ignav_id", "origin", "destination", "departure_date", "outbound_carrier_code",
        "outbound_flight_number", "return_date", "inbound_carrier_code", "inbound_flight_number",
        "adults", "children", "infants_in_seat", "infants_on_lap", "market", "allow_third_party"},
}
LEG_FIELDS = {"origin", "destination", "departure_date", "max_stops", "departure_time_range"}

_seen: set[str] = set()
_requests: list[dict] = []
_lock = threading.Lock()


def fixture(name: str) -> dict:
    return json.loads((FIXTURES / f"{name}.json").read_text())


class ApiError(Exception):
    def __init__(self, status: int, type_: str, code: str, message: str, field: str | None = None):
        super().__init__(message)
        self.status, self.type, self.code, self.message, self.field = status, type_, code, message, field


def check_fields(body: dict, allowed: set[str], where: str) -> None:
    extra = set(body) - allowed
    if extra:
        raise ApiError(400, "invalid_request", "invalid_request_body",
                       f"Unknown field(s) in {where}: {sorted(extra)}", sorted(extra)[0])
    for key in ("departure_time_range", "return_time_range"):
        rng = body.get(key)
        if rng is not None:
            if set(rng) - TIME_RANGE:
                raise ApiError(400, "invalid_request", "invalid_request_body", f"bad {key}", key)
            lo, hi = rng.get("earliest_hour"), rng.get("latest_hour")
            if lo is not None and hi is not None and lo > hi:
                raise ApiError(400, "invalid_request", "invalid_time_range",
                               "earliest_hour must not exceed latest_hour.", key)


def route_errors(origin: str | None) -> None:
    if origin == "ZZZ":
        raise ApiError(404, "not_found", "route_not_found", "No flights found for this route.")
    if origin == "BAD":
        raise ApiError(400, "invalid_request", "invalid_airport_code",
                       "origin must be a supported 3-letter airport or metro IATA code.", "origin")
    if origin == "QQQ":
        raise ApiError(424, "upstream_error", "unsupported_search",
                       "Dates are outside the supported search range.")
    if origin == "LIM":
        raise ApiError(429, "billing_error", "monthly_spend_limit_reached",
                       "Monthly spending limit reached.")


def stops_of(it: dict) -> int:
    legs = it.get("legs") or [leg for leg in (it.get("outbound"), it.get("inbound")) if leg]
    return max(len(leg["segments"]) - 1 for leg in legs)


def carriers_of(it: dict) -> set[str]:
    legs = it.get("legs") or [leg for leg in (it.get("outbound"), it.get("inbound")) if leg]
    return {s["marketing_carrier_code"] for leg in legs for s in leg["segments"]}


def filter_fares(resp: dict, body: dict, max_stops: int | None) -> dict:
    its = resp["itineraries"]
    if max_stops is not None:
        its = [it for it in its if stops_of(it) <= max_stops]
    if body.get("max_price") is not None:
        its = [it for it in its if it["price"]["amount"] <= body["max_price"]]
    if body.get("airlines_include"):
        allowed = set(body["airlines_include"])
        its = [it for it in its if carriers_of(it) <= allowed]
    resp["itineraries"] = its
    return resp


def handle_post(path: str, body: dict) -> object:
    if path not in ALLOWED:
        raise ApiError(404, "not_found", "not_found", f"No route {path}")
    check_fields(body, ALLOWED[path], "request")
    if path == "/api/fares/one-way":
        route_errors(body.get("origin"))
        resp = fixture("one_way")
        resp.update(origin=body["origin"], destination=body["destination"],
                    departure_date=body["departure_date"])
        return filter_fares(resp, body, body.get("max_stops"))
    if path == "/api/fares/round-trip":
        route_errors(body.get("origin"))
        if "return_date" not in body:
            raise ApiError(400, "invalid_request", "missing_return_date", "return_date is required.",
                           "return_date")
        resp = fixture("round_trip")
        return filter_fares(resp, body, body.get("max_stops"))
    if path == "/api/fares/search":
        legs = body.get("legs") or []
        if not 1 <= len(legs) <= 2:
            raise ApiError(400, "invalid_request", "invalid_request_body", "legs needs 1 or 2 entries.", "legs")
        for leg in legs:
            check_fields(leg, LEG_FIELDS, "leg")
        route_errors(legs[0].get("origin"))
        resp = fixture("search")
        resp["legs"] = [{k: leg[k] for k in ("origin", "destination", "departure_date")} for leg in legs]
        if len(legs) == 1:
            for it in resp["itineraries"]:
                it["legs"] = it["legs"][:1]
        return filter_fares(resp, body, legs[0].get("max_stops"))
    if path == "/api/fares/cheapest-dates":
        route_errors(body.get("origin"))
        rng = body["departure_date_range"]
        start, end = dt.date.fromisoformat(rng["start"]), dt.date.fromisoformat(rng["end"])
        days = (end - start).days + 1
        if not 1 <= days <= 31:
            raise ApiError(400, "invalid_request", "invalid_date_range", "1 to 31 dates.", "departure_date_range")
        stay = body.get("stay_days")
        dates = []
        for i in range(days):
            d = start + dt.timedelta(days=i)
            entry: dict = {"departure_date": d.isoformat()}
            if stay is not None:
                entry["return_date"] = (d + dt.timedelta(days=stay)).isoformat()
            if i == 3:
                entry.update(price=None, status="no_price")
            else:
                amount = 40.0 + (i * 17) % 50 + (60 if stay is not None else 0)
                entry.update(price={"amount": amount, "currency": "USD", "status": "unverified"}, status="priced")
            dates.append(entry)
        return {"origin": body["origin"], "destination": body["destination"], "dates": dates,
                "observed_at": "2026-12-07T20:42:20.301106Z"}
    # booking-links
    if body.get("ignav_id"):
        if len(body) > 1:
            raise ApiError(400, "invalid_request", "conflicting_booking_lookup_mode",
                           "ignav_id cannot be combined with manual fields.")
        iid = body["ignav_id"]
        if iid.startswith("se"):
            return fixture("booking_search")
        if iid.startswith(("ow", "rt")):
            return fixture("booking")
        raise ApiError(404, "not_found", "ignav_id_not_found", "ignav_id was not found.", "ignav_id")
    for req in ("origin", "destination", "departure_date", "outbound_carrier_code", "outbound_flight_number"):
        if not body.get(req):
            raise ApiError(400, "invalid_request", "missing_booking_fields", f"{req} is required.", req)
    if body["outbound_flight_number"] == "9999":
        raise ApiError(404, "not_found", "itinerary_not_found", "Itinerary not found.")
    return fixture("booking")


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: object) -> None:  # noqa: A002 - stdlib signature
        pass

    def _send(self, status: int, payload: object, headers: dict[str, str] | None = None) -> None:
        data = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def _error(self, e: ApiError) -> None:
        self._send(e.status, {"error": {"type": e.type, "code": e.code, "message": e.message, "field": e.field}})

    def _authorized(self) -> bool:
        key = self.headers.get("X-Api-Key")
        if not key:
            self._error(ApiError(401, "auth_error", "api_key_required", "X-Api-Key header is required."))
            return False
        if key != API_KEY:
            self._error(ApiError(401, "auth_error", "invalid_api_key", "API key is invalid."))
            return False
        return True

    def _flaky(self, signature: str) -> bool:
        if not FLAKY:
            return False
        with _lock:
            if signature in _seen:
                return False
            _seen.add(signature)
        self._send(503, {"error": {"type": "upstream_error", "code": "server_busy", "message": "Busy.",
                                   "field": None}}, {"Retry-After": "0"})
        return True

    def do_GET(self) -> None:  # noqa: N802 - stdlib signature
        url = urlparse(self.path)
        if url.path == "/api/health":
            self._send(200, {"ok": True, "release": "mock"})
            return
        if url.path == "/__requests":
            with _lock:
                self._send(200, list(_requests))
            return
        if url.path != "/api/airports":
            self._error(ApiError(404, "not_found", "not_found", f"No route {url.path}"))
            return
        if not self._authorized() or self._flaky(self.path):
            return
        qs = parse_qs(url.query)
        q = (qs.get("q") or [""])[0].strip().lower()
        limit = int((qs.get("limit") or ["10"])[0])
        if len(q) < 2:
            self._error(ApiError(400, "invalid_request", "invalid_airport_query", "q needs 2+ characters.", "q"))
            return
        hits = [a for a in AIRPORTS if q in a["city"].lower() or q in a["name"].lower() or q == a["code"].lower()]
        self._send(200, hits[:limit])

    def do_POST(self) -> None:  # noqa: N802 - stdlib signature
        path = urlparse(self.path).path
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if not self._authorized():
            return
        try:
            body = json.loads(raw or b"{}")
        except json.JSONDecodeError:
            self._error(ApiError(400, "invalid_request", "invalid_request_body", "Malformed JSON."))
            return
        if self._flaky(path + raw.decode()):
            return
        with _lock:
            _requests.append({"path": path, "body": body})
        try:
            self._send(200, handle_post(path, body))
        except ApiError as e:
            self._error(e)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--port", type=int, default=0)
    args = parser.parse_args()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"PORT:{server.server_address[1]}", flush=True)
    with contextlib.suppress(KeyboardInterrupt):
        server.serve_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main())
