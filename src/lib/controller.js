import {
  POLL_MS,
  PAINT_MS,
  LIVE_MIN_ZOOM,
  ICAO,
  EMPTY,
  formatAltitude,
  formatSpeed,
  formatHeading,
  formatVerticalRate,
  formatWait,
  parseFlight,
  boundsToBBox,
  aroundFlight,
  matchesQuery,
  airlineFromCallsign,
  matchesAirport,
  rankAirport,
  distanceKm,
  formatDistance,
  airportKindLabel,
  greatCircle,
  splitAntimeridian,
  routeFacts,
  headingAgreesWith,
  approachingAirport,
  airportAsPlace,
  sameAirport,
  interpolatedCoordinates,
  flightStillMoving,
  routePaintKey,
} from "./format.js";
import { locateUser } from "./camera.js";
import { readRecents, rememberRecent, recentsToResults } from "./recents.js";
import { highlightAirport, iconImageExpression, iconSizeExpression, AIRPORT_CLICK_LAYERS } from "./map.js";
import { formatAircraft, iconFromTypecode, lookupAirline } from "./identity.js";
import { formatMetarSummary, isImportantAirport, METAR_MS, metarFacts } from "./weather.js";

const noop = () => {};

/**
 * Owns all imperative flight-tracking behaviour (map, polling, quota timers,
 * search, follow mode). React supplies callbacks so the HUD / sheet / results
 * can re-render from plain data instead of direct DOM writes.
 */
export class MeridianController {
  constructor(map, callbacks = {}) {
    this.map = map;
    this.cb = {
      onStatus: noop,
      onSheet: noop,
      onResults: noop,
      onPaused: noop,
      onTip: noop,
      onSearchValue: noop,
      onLiveTraffic: noop,
      onEngage: noop,
      onLocationNote: noop,
      ...callbacks,
    };

    this.flights = new Map();
    this.trails = new Map();
    this.selectedId = null;
    this.following = false;
    this.airborneOnly = true;
    this.bbox = null;
    this.creditsRemaining = null;
    this.authenticated = false;
    this.retryAt = 0;
    this.quotaTimer = 0;
    this.pollTimer = 0;
    this.rafId = 0;
    this.paintTimer = 0;
    this.lastPaintAt = 0;
    this.lastRouteKey = null;
    this.lastTrailKey = null;
    this.paused = false;
    this.inflight = false;
    this.airports = [];
    this.airlines = {};
    this.runways = new Map();
    this.selectedAirport = null;
    this.programmaticMove = false;
    this.locating = false;
    this.searchValue = "";
    this.worldResults = [];
    this.aircraftCache = new Map();
    this.routeCache = new Map();
    this.approachCache = new Map();
    this.metar = new Map();
    this.metarLoaded = false;
    this.metarInflight = false;
    this.metarTimer = 0;
  }

  // ---- quota + pause -------------------------------------------------------

  remainingWaitSeconds() {
    return Math.max(0, Math.ceil((this.retryAt - Date.now()) / 1000));
  }

  syncPauseButton() {
    const paused = this.paused || this.remainingWaitSeconds() > 0;
    this.cb.onPaused(paused);
  }

  canRequest() {
    return !this.paused && this.remainingWaitSeconds() <= 0;
  }

  setPaused(paused) {
    this.paused = paused;
    this.syncPauseButton();
    if (paused) {
      if (!this.showQuotaWait()) {
        this.setStatus("idle", "Requests paused", "OpenSky calls stopped");
      }
      return;
    }
    if (this.showQuotaWait()) return;
    this.refresh();
  }

  togglePause() {
    if (this.remainingWaitSeconds() > 0) {
      this.showQuotaWait();
      return;
    }
    this.setPaused(!this.paused);
  }

  showQuotaWait() {
    const wait = this.remainingWaitSeconds();
    if (wait <= 0) {
      this.syncPauseButton();
      return false;
    }
    const until = new Date(this.retryAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    this.setStatus("error", "OpenSky quota reached", `Try again in ${formatWait(wait)} · ${until}`);
    this.syncPauseButton();
    return true;
  }

  armQuotaWait(seconds) {
    const retry = Number(seconds);
    this.retryAt = Date.now() + Math.max(1, Number.isFinite(retry) && retry > 0 ? retry : 60) * 1000;
    this.paused = true;
    this.showQuotaWait();
    if (this.quotaTimer) clearInterval(this.quotaTimer);
    this.quotaTimer = setInterval(() => {
      if (this.showQuotaWait()) return;
      clearInterval(this.quotaTimer);
      this.quotaTimer = 0;
      this.setStatus("idle", "Requests paused", "Click Resume to poll OpenSky");
      this.syncPauseButton();
    }, 1000);
  }

  readRetryAfter(response, payload) {
    const header = Number(
      response.headers.get("X-Rate-Limit-Retry-After-Seconds") || response.headers.get("Retry-After"),
    );
    const body = Number(payload?.retryAfterSeconds);
    if (Number.isFinite(header) && header > 0) return header;
    if (Number.isFinite(body) && body > 0) return body;
    return 60;
  }

  // ---- status --------------------------------------------------------------

  creditsLine() {
    if (this.creditsRemaining == null || !Number.isFinite(this.creditsRemaining)) {
      return this.authenticated ? "OpenSky signed in" : "OpenSky anonymous";
    }
    const who = this.authenticated ? "Signed in" : "Anonymous";
    return `${who} · ${this.creditsRemaining.toLocaleString()} credits`;
  }

  setStatus(kind, label, meta = "") {
    this.cb.onStatus({ kind, label, meta, credits: this.creditsLine() });
  }

  engage() {
    this.cb.onEngage();
  }

  maybeOfferHint() {
    if (this.selectedId || this.selectedAirport) return;
    const empty = this.map.getZoom() < LIVE_MIN_ZOOM || this.visibleFlights().length === 0;
    this.cb.onLiveTraffic(empty);
  }

  // ---- flight collections --------------------------------------------------

  visibleFlights() {
    const rows = [...this.flights.values()];
    if (!this.airborneOnly) return rows;
    return rows.filter((flight) => !flight.onGround || flight.id === this.selectedId);
  }

  rememberTrail(flight) {
    const trail = this.trails.get(flight.id) || [];
    const last = trail[trail.length - 1];
    if (!last || last[0] !== flight.longitude || last[1] !== flight.latitude) {
      trail.push([flight.longitude, flight.latitude]);
      this.trails.set(flight.id, trail.slice(-40));
    }
  }

  ingest(next, { replace = true } = {}) {
    const now = Date.now();
    const nextMap = replace ? new Map() : new Map(this.flights);
    for (const flight of next) {
      const previous = this.flights.get(flight.id);
      nextMap.set(flight.id, {
        ...flight,
        category: flight.category || previous?.category || 0,
        prevLongitude: previous?.longitude ?? flight.longitude,
        prevLatitude: previous?.latitude ?? flight.latitude,
        receivedAt: now,
      });
      this.rememberTrail(flight);
    }
    this.flights = nextMap;
    this.schedulePaint({ force: true });
    return now;
  }

  // ---- selection + sheet ---------------------------------------------------

  syncUrl() {
    const url = new URL(location.href);
    if (this.selectedId) url.searchParams.set("icao", this.selectedId);
    else url.searchParams.delete("icao");
    history.replaceState(null, "", url);
  }

  sheetOffset() {
    return window.matchMedia("(max-width: 820px)").matches ? [0, -70] : [160, 0];
  }

  nearbyForAirport(airport) {
    const groundKm = airport.type === "L" ? 8 : airport.type === "M" ? 5 : 3.5;
    const airKm = airport.type === "L" ? 45 : airport.type === "M" ? 28 : 16;
    const nearby = [];
    for (const flight of this.flights.values()) {
      const km = distanceKm(airport.latitude, airport.longitude, flight.latitude, flight.longitude);
      if (flight.onGround && km <= groundKm) nearby.push({ flight, km, where: "ground" });
      else if (!flight.onGround && km <= airKm) nearby.push({ flight, km, where: "air" });
    }
    nearby.sort((left, right) => left.km - right.km);
    return nearby;
  }

  renderAirportSheet() {
    const airport = this.selectedAirport;
    if (!airport) return;
    const nearby = this.nearbyForAirport(airport);
    const onGround = nearby.filter((item) => item.where === "ground");
    const airborne = nearby.filter((item) => item.where === "air");
    const listed = [...onGround.slice(0, 4), ...airborne.slice(0, 4)];
    const code = airport.iata || airport.ident;
    const pairs = this.runways.get(airport.ident) || [];
    const metar = this.metar.get(airport.ident);
    const facts = [
      ["ICAO", airport.ident],
      ["IATA", airport.iata || "—"],
      ["Type", airportKindLabel(airport.type)],
    ];
    let details = [];
    if (metar || isImportantAirport(airport, this.runways)) {
      const weather = metarFacts(metar, { loaded: this.metarLoaded });
      facts.push(...weather.facts);
      details = weather.details;
    }
    if (pairs.length) facts.push(["Runways", pairs.join(" · ")]);
    facts.push(["Nearby", `${airborne.length} airborne · ${onGround.length} on ground`]);
    this.cb.onSheet({
      kind: "airport",
      eyebrow: "Airport",
      callsign: code,
      airline: airport.name,
      icao: airport.ident,
      facts,
      details,
      nearby: listed.map(({ flight, km, where }) => ({
        id: flight.id,
        callsign: flight.callsign,
        detail: `${where === "ground" ? "On ground" : formatAltitude(flight.altitudeM, false)} · ${formatDistance(km)}`,
      })),
      following: false,
    });
    document.title = `${code} · ${airport.name} · Meridian`;
  }

  renderSheet(flight) {
    if (!flight && !this.selectedId) {
      if (this.selectedAirport) {
        this.renderAirportSheet();
        return;
      }
      this.cb.onSheet(null);
      document.title = "Meridian";
      return;
    }

    const callsign = flight?.callsign || this.selectedId?.toUpperCase() || "Flight";
    const cached = flight ? this.aircraftCache.get(flight.id) : null;
    const lookingUpAircraft = Boolean(flight ? !this.aircraftCache.has(flight.id) : this.selectedId);
    const info = flight
      ? {
          model: cached?.model || flight.model,
          typecode: cached?.typecode || flight.typecode,
          manufacturer: cached?.manufacturer || flight.manufacturer,
          operator: cached?.operator || flight.airlineName,
          registration: cached?.registration || "",
        }
      : undefined;
    const registration = info?.registration || (lookingUpAircraft ? "Looking up…" : "—");
    const airline = flight?.airlineName || this.airlineName(callsign) || info?.operator || "";
    const route = flight ? this.resolvedRoute(flight) : undefined;
    const facts = flight
      ? [
          ["Flight", flight.airlineFlight || flight.callsign],
          ["Aircraft", formatAircraft(info, flight.category)],
          ["Registration", registration],
          ...routeFacts(flight, route),
          ["Altitude", formatAltitude(flight.altitudeM, flight.onGround)],
          ["Speed", formatSpeed(flight.speedMs)],
          ["Heading", formatHeading(flight.heading)],
          ["Vertical", formatVerticalRate(flight.verticalRateMs, flight.onGround)],
          ["Squawk", flight.squawk || "—"],
          ["Country", flight.country],
        ]
      : [
          ["Flight", "—"],
          ["Aircraft", "Locating…"],
          ["Registration", "Looking up…"],
          ...routeFacts(null, undefined),
          ["Altitude", "Locating…"],
          ["Speed", "—"],
          ["Heading", "—"],
          ["Vertical", "—"],
          ["Squawk", "—"],
          ["Country", "—"],
        ];

    const eyebrow = this.following
      ? "Tracking"
      : flight?.onGround
        ? "On the ground"
        : flight
          ? "In flight"
          : "Looking up";

    this.cb.onSheet({
      kind: "flight",
      eyebrow,
      callsign,
      airline,
      icao: (flight?.id || this.selectedId || "").toUpperCase(),
      facts,
      following: this.following,
    });
    document.title = airline ? `${callsign} · ${airline} · Meridian` : `${callsign} · Meridian`;
  }

  selectFlight(id, { fly = false, follow = false } = {}) {
    this.selectedId = id;
    if (id) {
      this.selectedAirport = null;
      highlightAirport(this.map, null);
    }
    if (!id) this.following = false;
    else if (follow) this.following = true;

    const flight = id ? this.flights.get(id) : null;
    if (id) this.lookupAircraft(id);
    if (flight) this.lookupRoute(flight);
    this.renderSheet(flight);
    this.syncUrl();

    if (this.map.getLayer("flights")) {
      this.map.setLayoutProperty("flights", "icon-image", iconImageExpression(id));
      this.map.setLayoutProperty("flights", "icon-size", iconSizeExpression(id));
    }

    if (fly && flight) {
      this.programmaticMove = true;
      this.map.easeTo({
        center: [flight.longitude, flight.latitude],
        zoom: Math.max(this.map.getZoom(), 8.5),
        duration: 900,
        offset: this.sheetOffset(),
      });
    }
    this.schedulePaint({ force: true });
  }

  async lookupAircraft(id) {
    if (!id || this.aircraftCache.has(id)) return;
    try {
      const response = await fetch(`https://api.adsbdb.com/v0/aircraft/${id.toLowerCase()}`);
      const payload = await response.json();
      const ac = payload?.response?.aircraft;
      if (!response.ok || !ac || typeof ac !== "object") {
        this.aircraftCache.set(id, null);
        return;
      }
      this.aircraftCache.set(id, {
        model: (ac.type || ac.icao_type || "").trim(),
        typecode: (ac.icao_type || "").trim(),
        manufacturer: (ac.manufacturer || "").trim(),
        operator: (ac.registered_owner || "").trim(),
        registration: (ac.registration || "").trim(),
      });
    } catch {
      this.aircraftCache.set(id, null);
    }
    if (id === this.selectedId) this.renderSheet(this.flights.get(id) || null);
  }

  routeKey(callsign) {
    return String(callsign || "")
      .trim()
      .toUpperCase()
      .replace(/\s+/g, "");
  }

  routeFor(flight) {
    const key = this.routeKey(flight?.callsign);
    if (!key || this.routeCache.get(key) === "pending") return undefined;
    return this.routeCache.get(key) || null;
  }

  inferredPlace(flight) {
    if (!flight) return null;
    const cached = this.approachCache.get(flight.id);
    if (cached && cached.at === flight.receivedAt) return cached.place;
    const place = airportAsPlace(approachingAirport(flight, this.airports));
    this.approachCache.set(flight.id, { at: flight.receivedAt, place });
    return place;
  }

  resolvedRoute(flight) {
    if (!flight) return undefined;
    const lookedUp = this.routeFor(flight);
    const inferred = this.inferredPlace(flight);
    if (!inferred) return lookedUp;
    if (lookedUp?.origin && sameAirport(lookedUp.origin, inferred)) return lookedUp;
    if (lookedUp?.destination && sameAirport(lookedUp.destination, inferred)) return lookedUp;
    return {
      origin: lookedUp?.origin || null,
      destination: inferred,
    };
  }

  airportByCode(code) {
    const needle = String(code || "")
      .trim()
      .toUpperCase();
    if (!needle) return null;
    return this.airports.find((airport) => airport.ident === needle || airport.iata === needle) || null;
  }

  placeFromRouteAirport(place) {
    if (!place || typeof place !== "object") return null;
    const icao = (place.icao_code || place.icao || "").trim().toUpperCase();
    const iata = (place.iata_code || place.iata || "").trim().toUpperCase();
    const local = this.airportByCode(icao) || this.airportByCode(iata);
    const longitude = Number(place.longitude ?? local?.longitude);
    const latitude = Number(place.latitude ?? local?.latitude);
    if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) return null;
    return {
      code: iata || icao || local?.iata || local?.ident || "",
      name: (place.name || local?.name || "").trim(),
      longitude,
      latitude,
    };
  }

  async lookupRoute(flight) {
    const key = this.routeKey(flight?.callsign);
    if (!key || ICAO.test(key) || this.routeCache.has(key)) return;
    this.routeCache.set(key, "pending");
    try {
      const response = await fetch(`https://api.adsbdb.com/v0/callsign/${encodeURIComponent(key)}`);
      const payload = await response.json();
      const route = payload?.response?.flightroute;
      const destination = this.placeFromRouteAirport(route?.destination);
      const origin = this.placeFromRouteAirport(route?.origin);
      this.routeCache.set(key, destination || origin ? { origin, destination } : null);
    } catch {
      this.routeCache.set(key, null);
    }
    if (this.selectedId === flight.id) {
      this.renderSheet(this.flights.get(flight.id) || null);
      this.schedulePaint({ force: true });
    }
  }

  // ---- results dropdown ----------------------------------------------------

  setAirports(airports) {
    this.airports = airports || [];
    if (this.searchValue) this.renderResults(this.searchValue);
  }

  setRunways(runways) {
    this.runways = runways || new Map();
    if (this.selectedAirport) this.renderAirportSheet();
  }

  applyMetar(rows) {
    const next = new Map();
    for (const row of rows || []) {
      if (row?.id) next.set(row.id, row);
    }
    const previous = [...this.metar.keys()];
    this.metar = next;
    this.metarLoaded = true;
    if (!this.map.getSource("airports")) return;
    for (const ident of previous) {
      if (!next.has(ident)) this.map.setFeatureState({ source: "airports", id: ident }, { fltCat: null });
    }
    for (const [ident, metar] of next) {
      this.map.setFeatureState({ source: "airports", id: ident }, { fltCat: metar.cat || null });
    }
    highlightAirport(this.map, this.selectedAirport?.ident || null);
    if (this.selectedAirport) this.renderAirportSheet();
  }

  async refreshMetar() {
    if (this.metarInflight || document.hidden) return;
    this.metarInflight = true;
    try {
      const response = await fetch("/api/metar");
      if (!response.ok) throw new Error(`METAR failed (${response.status})`);
      const rows = await response.json();
      if (Array.isArray(rows)) this.applyMetar(rows);
    } catch {
      this.metarLoaded = true;
      if (this.selectedAirport) this.renderAirportSheet();
    } finally {
      this.metarInflight = false;
    }
  }

  setAirlines(airlines) {
    this.airlines = airlines || {};
    for (const [id, flight] of this.flights) {
      const airline = lookupAirline(flight.callsign, this.airlines);
      this.flights.set(id, {
        ...flight,
        airlineName: airline?.name || "",
        airlineFlight: airline?.flight || "",
      });
    }
    if (this.searchValue) this.renderResults(this.searchValue);
    if (this.selectedAirport) this.renderAirportSheet();
    else if (this.selectedId) this.renderSheet(this.flights.get(this.selectedId) || null);
  }

  airlineName(callsign) {
    return airlineFromCallsign(callsign, this.airlines);
  }

  matchingAirports(needle) {
    if (needle.length < 2) return [];
    return this.airports
      .filter((airport) => matchesAirport(airport, needle))
      .sort((left, right) => rankAirport(left, needle) - rankAirport(right, needle))
      .slice(0, 8);
  }

  setSearchValue(value) {
    this.searchValue = value;
    if (this.worldResults.length) this.worldResults = [];
    if (!value.trim()) {
      if (document.activeElement?.id === "search") this.showRecents();
      else this.cb.onResults({ items: [], visible: false });
      return;
    }
    this.renderResults(value);
  }

  showRecents() {
    if (this.searchValue.trim()) return;
    const items = recentsToResults(readRecents());
    this.cb.onResults({ items, visible: items.length > 0 });
  }

  hideRecents() {
    if (this.searchValue.trim()) return;
    this.cb.onResults({ items: [], visible: false });
  }

  rememberFlight(flight) {
    if (!flight) return;
    rememberRecent({
      kind: "flight",
      id: flight.id,
      callsign: flight.callsign,
      airline: flight.airlineName || this.airlineName(flight.callsign) || "",
      country: flight.country || "",
    });
  }

  rememberAirport(airport) {
    if (!airport) return;
    rememberRecent({
      kind: "airport",
      id: airport.ident,
      code: airport.iata || airport.ident,
      name: airport.name || "",
    });
  }

  renderResults(query = this.searchValue, extra = []) {
    const needle = query.trim().toLowerCase();
    if (needle.length < 2 && extra.length === 0) {
      this.cb.onResults({ items: [], visible: false });
      return;
    }

    const localFlights =
      needle.length < 2
        ? []
        : this.visibleFlights().filter((flight) => matchesQuery(flight, needle, this.airlines));
    const worldFlights =
      needle.length < 2
        ? []
        : this.worldResults.filter((flight) => matchesQuery(flight, needle, this.airlines));
    const flights = [];
    const seen = new Set();
    const worldIds = new Set(worldFlights.map((flight) => flight.id));
    for (const flight of [...worldFlights, ...localFlights]) {
      if (seen.has(flight.id)) continue;
      seen.add(flight.id);
      flights.push(flight);
      if (flights.length >= 8) break;
    }
    const airports = this.matchingAirports(needle);
    const items = [
      ...flights.map((flight) => ({
        kind: "flight",
        id: flight.id,
        callsign: flight.callsign,
        airline: flight.airlineName || this.airlineName(flight.callsign),
        country: flight.country || "",
        fromWorld: worldIds.has(flight.id),
      })),
      ...airports.map((airport) => ({
        kind: "airport",
        id: airport.ident,
        code: airport.iata || airport.ident,
        name: airport.name,
      })),
      ...extra,
    ];

    if (needle.length >= 3) {
      items.push({ kind: "worldwide", query: query.trim() });
    }

    this.cb.onResults({ items, visible: items.length > 0 });
  }

  // ---- network -------------------------------------------------------------

  async fetchFlights({ bbox, icao24, worldwide } = {}) {
    if (!this.canRequest()) {
      const error = new Error("paused");
      error.code = "paused";
      throw error;
    }
    const params = new URLSearchParams();
    params.set("extended", "1");
    if (icao24) params.set("icao24", icao24.toLowerCase());
    else if (worldwide) {
      // Explicit world scan only — never used by the live poll.
    } else if (bbox && [bbox.south, bbox.west, bbox.north, bbox.east].every(Number.isFinite)) {
      params.set("lamin", String(bbox.south));
      params.set("lomin", String(bbox.west));
      params.set("lamax", String(bbox.north));
      params.set("lomax", String(bbox.east));
    } else {
      throw new Error("OpenSky request needs a view");
    }

    const query = params.toString();
    const response = await fetch(`/api/opensky/states/all${query ? `?${query}` : ""}`);
    const remaining = response.headers.get("X-Rate-Limit-Remaining");
    if (remaining != null && remaining !== "") this.creditsRemaining = Number(remaining);

    const raw = await response.text();
    let payload = null;
    try {
      payload = raw ? JSON.parse(raw) : null;
    } catch {
      payload = null;
    }

    if (response.status === 429) {
      this.armQuotaWait(this.readRetryAfter(response, payload));
      throw new Error("quota");
    }
    if (!response.ok) throw new Error(`OpenSky returned ${response.status}`);
    const extras = payload?.aircraft || {};
    return (payload?.states || [])
      .map((row) => parseFlight(row, this.airlines))
      .filter(Boolean)
      .map((flight) => {
        const extra = extras[flight.id] || extras[flight.id?.toLowerCase()];
        if (!extra) return flight;
        const typecode = extra.typecode || "";
        return {
          ...flight,
          typecode,
          model: extra.model || "",
          manufacturer: extra.manufacturer || "",
          icon: iconFromTypecode(typecode) || flight.icon,
        };
      });
  }

  followCamera(flight) {
    if (!this.following || !flight) return;
    this.programmaticMove = true;
    this.map.easeTo({
      center: [flight.longitude, flight.latitude],
      duration: Math.min(POLL_MS, 8000),
      easing: (t) => t,
      offset: this.sheetOffset(),
      essential: true,
    });
  }

  async refresh({ silent = false } = {}) {
    if (this.inflight || !this.bbox) return;
    if (document.hidden) return;
    if (this.showQuotaWait()) return;
    if (this.paused) {
      this.setStatus("idle", "Requests paused", "OpenSky calls stopped");
      this.syncPauseButton();
      return;
    }

    const selected = this.selectedId ? this.flights.get(this.selectedId) : null;
    const zoomedOut = this.map.getZoom() < LIVE_MIN_ZOOM;
    if (zoomedOut && !this.following && !this.selectedId) {
      if (this.flights.size) this.ingest([]);
      if (!silent) {
        this.setStatus("idle", "Zoom in for live traffic", "Live traffic needs a closer view");
      }
      if (this.selectedAirport) this.renderAirportSheet();
      else this.renderSheet(null);
      this.renderResults(this.searchValue);
      this.maybeOfferHint();
      return;
    }

    if (!silent && this.flights.size === 0) {
      this.setStatus(
        "loading",
        this.selectedId ? `Locating ${this.selectedId.toUpperCase()}` : "Listening for traffic",
      );
    }

    this.inflight = true;
    try {
      let next;
      if (this.following && selected) next = await this.fetchFlights({ bbox: aroundFlight(selected) });
      else if (this.selectedId && (!selected || zoomedOut)) next = await this.fetchFlights({ icao24: this.selectedId });
      else next = await this.fetchFlights({ bbox: this.bbox });

      if (this.following && this.selectedId && !next.some((flight) => flight.id === this.selectedId)) {
        const exact = await this.fetchFlights({ icao24: this.selectedId });
        if (exact.length) next = [...exact, ...next.filter((flight) => flight.id !== this.selectedId)];
      }

      const now = this.ingest(next);
      const tracked = this.selectedId ? this.flights.get(this.selectedId) : null;
      const airborne = next.filter((flight) => !flight.onGround).length;

      if (this.selectedId && !tracked) {
        this.setStatus("error", "Not transmitting");
      } else if (this.following && tracked) {
        const airline = tracked.airlineName || this.airlineName(tracked.callsign);
        this.setStatus("live", `Tracking ${tracked.callsign}`, airline || "");
        this.followCamera(tracked);
      } else if (this.selectedAirport) {
        this.setStatus("live", this.selectedAirport.iata || this.selectedAirport.ident, this.selectedAirport.name);
      } else {
        this.setStatus(
          "live",
          `${airborne.toLocaleString()} airborne in view`,
          `Updated ${new Date(now).toLocaleTimeString([], {
            hour: "numeric",
            minute: "2-digit",
          })}`,
        );
      }

      if (tracked) this.lookupRoute(tracked);
      this.renderSheet(tracked || null);
      this.renderResults(this.searchValue);
      this.maybeOfferHint();
    } catch (error) {
      if (error.code === "paused" || this.showQuotaWait() || this.paused) return;
      this.setStatus("error", "Signal lost", error.message);
    } finally {
      this.inflight = false;
    }
  }

  async searchWorldwide(query = this.searchValue) {
    const needle = query.trim().toLowerCase();
    if (needle.length < 2 || this.inflight) return;
    if (this.showQuotaWait() || this.paused) return;
    this.engage();

    const hex = ICAO.test(needle);
    this.setStatus(
      "loading",
      hex ? "Looking up this aircraft" : `Scanning the world for ${query.trim()}`,
      hex ? "" : "Uses extra OpenSky credits",
    );
    this.cb.onResults({ items: [], visible: false });
    this.inflight = true;
    let foundOne = false;

    try {
      const next = hex ? await this.fetchFlights({ icao24: needle }) : await this.fetchFlights({ worldwide: true });
      const matches = next.filter((flight) => matchesQuery(flight, needle, this.airlines));
      this.worldResults = matches;

      if (matches.length === 1) {
        this.ingest(matches, { replace: false });
        this.rememberFlight(matches[0]);
        this.selectFlight(matches[0].id, { fly: true, follow: true });
        this.worldResults = [];
        this.searchValue = "";
        this.cb.onSearchValue("");
        this.renderResults("");
        foundOne = true;
      } else if (matches.length > 0) {
        this.renderResults(query);
        this.setStatus("live", `${matches.length} worldwide matches`, "Pick one to follow · live traffic stays in view");
      } else {
        this.renderResults(query, [{ kind: "empty", text: `No live match for ${query.trim()}` }]);
        this.setStatus("error", "Not transmitting");
      }
    } catch (error) {
      if (error.code === "paused" || this.showQuotaWait() || this.paused) return;
      this.setStatus("error", "Search failed", error.message);
    } finally {
      this.inflight = false;
    }

    if (foundOne) await this.refresh({ silent: true });
  }

  // ---- animation frame -----------------------------------------------------

  schedulePaint({ force = false } = {}) {
    if (force) {
      if (this.paintTimer) {
        clearTimeout(this.paintTimer);
        this.paintTimer = 0;
      }
      this.lastPaintAt = 0;
    }
    if (this.rafId || this.paintTimer) return;
    this.rafId = requestAnimationFrame(() => this.tickPaint());
  }

  tickPaint() {
    this.rafId = 0;
    if (typeof document !== "undefined" && document.hidden) return;
    const now = Date.now();
    const wait = this.lastPaintAt ? PAINT_MS - (now - this.lastPaintAt) : 0;
    if (wait > 0) {
      this.paintTimer = setTimeout(() => {
        this.paintTimer = 0;
        this.schedulePaint();
      }, wait);
      return;
    }
    this.lastPaintAt = now;
    if (this.paintFlights(now)) this.schedulePaint();
  }

  onVisibilityChange() {
    if (typeof document !== "undefined" && document.hidden) return;
    this.schedulePaint();
  }

  paintFlights(now = Date.now()) {
    const source = this.map.getSource("flights");
    const trailSource = this.map.getSource("trails");
    if (!source) return false;

    const flights = this.visibleFlights();
    const features = flights.map((flight) => ({
      type: "Feature",
      properties: {
        id: flight.id,
        callsign: flight.callsign,
        heading: flight.heading,
        onGround: flight.onGround,
        icon: flight.icon || "jet",
      },
      geometry: {
        type: "Point",
        coordinates: interpolatedCoordinates(flight, now),
      },
    }));
    source.setData({ type: "FeatureCollection", features });

    const trail = this.selectedId ? this.trails.get(this.selectedId) || [] : [];
    const last = trail[trail.length - 1];
    const trailKey = this.selectedId && trail.length > 1 ? `${this.selectedId}:${trail.length}:${last?.[0]},${last?.[1]}` : "";
    if (trailSource && trailKey !== this.lastTrailKey) {
      this.lastTrailKey = trailKey;
      trailSource.setData({
        type: "FeatureCollection",
        features:
          trail.length > 1
            ? [
                {
                  type: "Feature",
                  properties: {},
                  geometry: { type: "LineString", coordinates: trail },
                },
              ]
            : [],
      });
    }

    const routeSource = this.map.getSource("route");
    const stillMoving = flights.some((flight) => flightStillMoving(flight, now));
    if (!routeSource) return stillMoving;

    const selected = this.selectedId ? this.flights.get(this.selectedId) : null;
    const route = selected ? this.resolvedRoute(selected) : null;
    const origin = route?.origin;
    const dest = route?.destination;
    const selectedFeature = selected ? features.find((feature) => feature.properties.id === selected.id) : null;
    const here = selectedFeature?.geometry.coordinates || (selected ? [selected.longitude, selected.latitude] : null);
    const towardDest = Boolean(dest && headingAgreesWith(selected, dest));
    const nextRouteKey = !selected || (!origin && !dest) ? "" : routePaintKey(selected.id, origin, dest, towardDest, here);
    if (nextRouteKey === this.lastRouteKey) return stillMoving;
    this.lastRouteKey = nextRouteKey;
    if (!nextRouteKey) {
      routeSource.setData(EMPTY);
      return stillMoving;
    }
    routeSource.setData({
      type: "FeatureCollection",
      features: [
        ...(origin ? this.routeLineFeatures("origin", [origin.longitude, origin.latitude], here) : []),
        ...(towardDest ? this.routeLineFeatures("dest", here, [dest.longitude, dest.latitude]) : []),
      ],
    });
    return stillMoving;
  }

  routeLineFeatures(kind, from, to) {
    return splitAntimeridian(greatCircle(from[0], from[1], to[0], to[1])).map((coordinates) => ({
      type: "Feature",
      properties: { kind },
      geometry: { type: "LineString", coordinates },
    }));
  }

  // ---- tip -----------------------------------------------------------------

  showTip(event) {
    const callsign = event.features?.[0]?.properties?.callsign;
    if (!callsign) return this.hideTip();
    const flight = this.flights.get(event.features[0].properties.id);
    const airline = flight?.airlineName || this.airlineName(callsign);
    this.cb.onTip({
      visible: true,
      text: airline ? `${callsign} · ${airline}` : callsign,
      x: event.point.x,
      y: event.point.y,
    });
  }

  showAirportTip(event) {
    const props = event.features?.[0]?.properties;
    if (!props) return this.hideTip();
    const airport = props.ident ? this.airports.find((item) => item.ident === props.ident) : null;
    const code = props.iata || airport?.iata || props.ident;
    const name = props.name || airport?.name;
    const base = code && name ? `${code} · ${name}` : name || code;
    const summary = formatMetarSummary(airport ? this.metar.get(airport.ident) : null);
    const text = [base, summary].filter(Boolean).join(" · ");
    if (!text) return this.hideTip();
    this.cb.onTip({ visible: true, text, x: event.point.x, y: event.point.y });
  }

  hideTip() {
    this.cb.onTip({ visible: false, text: "", x: 0, y: 0 });
  }

  // ---- user actions from React --------------------------------------------

  setAirborneOnly(value) {
    this.airborneOnly = value;
    this.renderResults(this.searchValue);
    this.schedulePaint({ force: true });
  }

  async locateMe() {
    if (this.locating) return;
    this.locating = true;
    this.following = false;
    if (this.selectedAirport) {
      this.selectedAirport = null;
      highlightAirport(this.map, null);
    }
    this.renderSheet(this.selectedId ? this.flights.get(this.selectedId) || null : null);
    this.setStatus("loading", "Showing traffic near you", "The browser may ask for location");
    try {
      const located = await locateUser({ timeout: 8000, maximumAge: 15_000 });
      if (!located.ok) {
        this.cb.onLocationNote("off");
        this.setStatus(
          located.reason === "denied" ? "idle" : "error",
          located.reason === "denied" ? "Location is off" : "Could not find you",
          "The map stays here · use Near me anytime",
        );
        return;
      }
      this.cb.onLocationNote(null);
      this.programmaticMove = true;
      this.map.easeTo({
        center: located.center,
        zoom: located.zoom,
        duration: 900,
        offset: this.selectedId ? this.sheetOffset() : [0, 0],
      });
      this.map.once("moveend", () => {
        this.bbox = boundsToBBox(this.map);
        this.refresh();
      });
    } finally {
      this.locating = false;
    }
  }

  toggleFollow() {
    if (!this.selectedId) return;
    this.following = !this.following;
    const flight = this.flights.get(this.selectedId);
    this.renderSheet(flight || null);
    if (this.following && flight) {
      this.selectFlight(this.selectedId, { fly: true, follow: true });
      this.refresh({ silent: true });
    }
  }

  closeSheet() {
    this.selectedAirport = null;
    highlightAirport(this.map, null);
    this.selectFlight(null);
    this.bbox = boundsToBBox(this.map);
    this.refresh();
  }

  submitSearch() {
    const needle = this.searchValue.trim().toLowerCase();
    if (needle.length < 2) return;
    this.engage();

    if (ICAO.test(needle)) {
      this.searchWorldwide(this.searchValue);
      return;
    }

    const exactAirports = this.airports.filter(
      (airport) => airport.iata.toLowerCase() === needle || airport.ident.toLowerCase() === needle,
    );
    if (exactAirports.length === 1) {
      this.pickAirport(exactAirports[0].ident);
      return;
    }

    const flights = this.visibleFlights().filter((flight) => matchesQuery(flight, needle, this.airlines));
    if (flights.length === 1) {
      this.rememberFlight(flights[0]);
      this.selectFlight(flights[0].id, { fly: true, follow: true });
      this.searchValue = "";
      this.cb.onSearchValue("");
      this.renderResults("");
      return;
    }

    const airports = this.matchingAirports(needle);
    if (airports.length === 1 && flights.length === 0) {
      this.pickAirport(airports[0].ident);
      return;
    }

    this.renderResults(this.searchValue);
  }

  pickResult(id) {
    this.engage();
    const pinned = this.worldResults.find((flight) => flight.id === id);
    if (pinned && !this.flights.has(id)) this.ingest([pinned], { replace: false });
    this.worldResults = [];
    const flight = this.flights.get(id);
    this.rememberFlight(flight);
    this.selectFlight(id, { fly: true, follow: true });
    this.searchValue = "";
    this.cb.onSearchValue("");
    this.renderResults("");
    if (!flight && ICAO.test(id)) this.searchWorldwide(id);
  }

  pickAirport(ident) {
    const airport = this.airports.find((item) => item.ident === ident);
    if (!airport) return;

    this.rememberAirport(airport);
    this.selectedAirport = airport;
    this.engage();
    this.worldResults = [];
    highlightAirport(this.map, airport.ident);
    this.selectFlight(null);
    this.programmaticMove = true;
    const zoom = this.runways.has(airport.ident)
      ? 12.6
      : airport.type === "L"
        ? 10
        : airport.type === "M"
          ? 11.2
          : 12.4;
    this.map.easeTo({
      center: [airport.longitude, airport.latitude],
      zoom: Math.max(this.map.getZoom(), zoom),
      duration: 900,
      offset: this.sheetOffset(),
    });
    this.searchValue = "";
    this.cb.onSearchValue("");
    this.renderResults("");
    this.setStatus("live", airport.iata || airport.ident, airport.name);
  }

  // ---- map event handlers --------------------------------------------------

  handleMoveEnd() {
    if (this.programmaticMove) {
      this.programmaticMove = false;
      if (this.selectedAirport) {
        this.bbox = boundsToBBox(this.map);
        this.refresh();
      }
      return;
    }
    if (this.following) return;
    clearTimeout(this.moveTimer);
    this.moveTimer = setTimeout(() => {
      this.bbox = boundsToBBox(this.map);
      this.refresh();
    }, 1600);
  }

  handleDragStart() {
    if (!this.following) return;
    this.following = false;
    const flight = this.selectedId ? this.flights.get(this.selectedId) : null;
    this.renderSheet(flight || null);
  }

  handleMapClick(event) {
    const { x, y } = event.point;
    const flightHits = this.map.queryRenderedFeatures(event.point, { layers: ["flights"] });
    const airportLayers = AIRPORT_CLICK_LAYERS.filter((id) => this.map.getLayer(id));
    const pad = 14;
    const airportHits = airportLayers.length
      ? this.map.queryRenderedFeatures(
          [
            [x - pad, y - pad],
            [x + pad, y + pad],
          ],
          { layers: airportLayers },
        )
      : [];

    const distance = (feature) => {
      const coords = feature.geometry?.coordinates;
      if (!Array.isArray(coords) || coords.length < 2) return Number.POSITIVE_INFINITY;
      const points = Array.isArray(coords[0]) ? coords : [coords];
      let best = Number.POSITIVE_INFINITY;
      for (const pair of points) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        const point = this.map.project(pair);
        best = Math.min(best, Math.hypot(point.x - x, point.y - y));
      }
      return best;
    };

    const flight = flightHits[0];
    const airport = airportHits[0];
    if (flight && airport) {
      if (distance(airport) <= distance(flight) + 8) {
        const ident = airport.properties?.ident;
        if (ident) this.pickAirport(ident);
        return;
      }
      this.engage();
      this.selectFlight(flight.properties.id, { follow: true, fly: true });
      return;
    }
    if (airport?.properties?.ident) {
      this.pickAirport(airport.properties.ident);
      return;
    }
    if (flight?.properties?.id) {
      this.engage();
      this.selectFlight(flight.properties.id, { follow: true, fly: true });
      return;
    }

    const wasTracking = Boolean(this.selectedId);
    this.selectedAirport = null;
    highlightAirport(this.map, null);
    this.selectFlight(null);
    if (wasTracking) {
      this.bbox = boundsToBBox(this.map);
      this.refresh();
    }
  }

  // ---- lifecycle -----------------------------------------------------------

  async boot() {
    try {
      const status = await fetch("/api/status").then((response) => response.json());
      this.authenticated = Boolean(status.authenticated);
    } catch {
      this.authenticated = false;
    }

    this.bbox = boundsToBBox(this.map);
    const bootIcao = new URLSearchParams(location.search).get("icao");
    if (bootIcao) {
      this.selectFlight(bootIcao.toLowerCase(), { follow: true });
      this.renderSheet(null);
    }
    this.refresh();
    this.refreshMetar();
    this.pollTimer = setInterval(() => this.refresh(), POLL_MS);
    this.metarTimer = setInterval(() => this.refreshMetar(), METAR_MS);
    this.visibilityHandler = () => this.onVisibilityChange();
    document.addEventListener("visibilitychange", this.visibilityHandler);
    this.schedulePaint();
  }

  destroy() {
    if (this.quotaTimer) clearInterval(this.quotaTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.metarTimer) clearInterval(this.metarTimer);
    if (this.moveTimer) clearTimeout(this.moveTimer);
    if (this.paintTimer) clearTimeout(this.paintTimer);
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = 0;
    this.paintTimer = 0;
    if (this.visibilityHandler) {
      document.removeEventListener("visibilitychange", this.visibilityHandler);
      this.visibilityHandler = null;
    }
  }
}
