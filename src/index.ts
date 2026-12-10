#!/usr/bin/env node

import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const SERVER_NAME = "sportmicro";
const SERVER_VERSION = "0.2.0";
const DEFAULT_DOCS_BASE_URL = "https://docs.sportmicro.com";

const supportedSports = [
  "american-football",
  "aussie-rules",
  "badminton",
  "bandy",
  "baseball",
  "basketball",
  "beach-volleyball",
  "cricket",
  "darts",
  "esports",
  "floorball",
  "football",
  "futsal",
  "handball",
  "hockey",
  "rugby",
  "snooker",
  "table-tennis",
  "tennis",
  "volleyball",
  "waterpolo",
] as const;

const matchRelatedEndpoints = [
  "matches-statistics",
  "matches-players-statistics",
  "matches-lineups",
  "matches-incidents",
  "matches-highlights",
  "matches-graphs",
  "matches-weather",
  "matches-tv-channels",
  "matches-shotmap",
  "matches-point-by-points",
  "matches-powers",
] as const;

type Sport = (typeof supportedSports)[number];
type MatchRelatedEndpoint = (typeof matchRelatedEndpoints)[number];
type JsonScalar = string | number | boolean;
type JsonObject = Record<string, unknown>;
type QueryValue = JsonScalar | JsonScalar[];
type QueryMap = Record<string, QueryValue | undefined>;

type PromptResponse = {
  description: string;
  messages: Array<{
    role: "user" | "assistant";
    content: { type: "text"; text: string };
  }>;
};

type EndpointCatalogItem = {
  label: string;
  method: string;
  route: string;
  docsUrl: string;
};

type SportCatalogEntry = {
  sport: Sport;
  title: string;
  baseUrl: string;
  endpointCount: number;
  endpoints: EndpointCatalogItem[];
};

const config = {
  apiKey: process.env.SPORTMICRO_API_KEY ?? "",
  docsBaseUrl: process.env.SPORTMICRO_DOCS_BASE_URL ?? DEFAULT_DOCS_BASE_URL,
  apiScheme: process.env.SPORTMICRO_API_SCHEME ?? "https",
  apiDomainSuffix: process.env.SPORTMICRO_API_DOMAIN_SUFFIX ?? "sportmicro.com",
  httpTimeoutMs: Math.max(1, Number.parseInt(process.env.SPORTMICRO_HTTP_TIMEOUT_SECONDS ?? "30", 10)) * 1000,
  debugUrls: /^(1|true)$/i.test(process.env.SPORTMICRO_DEBUG_URLS ?? ""),
};

const server = new McpServer({
  name: SERVER_NAME,
  version: SERVER_VERSION,
});

let endpointCatalogPromise: Promise<SportCatalogEntry[]> | undefined;

type ToolErrorType =
  | "validation_error"
  | "authentication_error"
  | "permission_denied"
  | "not_found"
  | "bad_request"
  | "quota_exceeded"
  | "upstream_error"
  | "timeout"
  | "network_error"
  | "internal_error";

// An error the agent can act on: `how_to_fix` tells it what to change before retrying.
class ToolError extends Error {
  constructor(
    readonly type: ToolErrorType,
    message: string,
    readonly howToFix: string,
    readonly details?: JsonObject,
  ) {
    super(message);
    this.name = "ToolError";
  }
}

function apiErrorMessage(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === "object" && parsed !== null && typeof (parsed as JsonObject).message === "string") {
      return (parsed as JsonObject).message as string;
    }
  } catch {
    // Not JSON: fall through to the raw body.
  }

  return body.slice(0, 300) || "(empty response body)";
}

function httpError(status: number, statusText: string, body: string, url: string): ToolError {
  const message = `HTTP ${status}${statusText ? ` ${statusText}` : ""}: ${apiErrorMessage(body)}`;
  const details = { status, url };

  if (status === 400) {
    return new ToolError(
      "bad_request",
      message,
      "The API rejected the query. Filters use operator syntax such as id=eq.123, name=ilike.*text* or start_time=gte.2026-01-01, and only parameters listed in the endpoint's docs_url are accepted.",
      details,
    );
  }
  if (status === 401) {
    return new ToolError(
      "authentication_error",
      message,
      "Set SPORTMICRO_API_KEY in the MCP client config to a valid key from https://sportmicro.com/dashboard, then restart the server.",
      details,
    );
  }
  if (status === 403) {
    return new ToolError(
      "permission_denied",
      message,
      "The API key's plan does not cover this sport or endpoint (an unknown route also returns 403). Check the route with list_sport_endpoints and the plan at https://sportmicro.com/dashboard; plans are listed at https://sportmicro.com/pricing.",
      details,
    );
  }
  if (status === 404) {
    return new ToolError(
      "not_found",
      message,
      "Check the route and IDs. Use list_sport_endpoints for valid routes and search to find IDs by name.",
      details,
    );
  }
  if (status === 429) {
    return new ToolError(
      "quota_exceeded",
      message,
      "The API key has no requests left for this sport, or requests are arriving too fast. Wait before retrying, and check usage and plan at https://sportmicro.com/dashboard.",
      details,
    );
  }
  if (status >= 500) {
    return new ToolError("upstream_error", message, "Sportmicro returned a server error. Retry shortly.", details);
  }

  return new ToolError("upstream_error", message, "Unexpected response from Sportmicro. Retry, and check the arguments.", details);
}

function toolErrorResult(error: unknown) {
  const toolError =
    error instanceof ToolError
      ? error
      : new ToolError(
          "internal_error",
          error instanceof Error ? error.message : `${error}`,
          "Retry. If it keeps failing, report the tool name and arguments to Sportmicro.",
        );

  return {
    isError: true,
    content: textContent(
      JSON.stringify(
        {
          ok: false,
          error: {
            type: toolError.type,
            message: toolError.message,
            how_to_fix: toolError.howToFix,
            ...(toolError.details ? { details: toolError.details } : {}),
          },
        },
        null,
        2,
      ),
    ),
  };
}

// Every tool handler returns failures as a structured { ok: false, error } result
// instead of a bare message, so the agent can see what went wrong and how to fix it.
const registerToolUnwrapped = server.registerTool.bind(server);
server.registerTool = ((name: string, toolConfig: unknown, handler: (...args: unknown[]) => unknown) =>
  registerToolUnwrapped(
    name,
    toolConfig as never,
    (async (...args: unknown[]) => {
      try {
        return await handler(...args);
      } catch (error) {
        return toolErrorResult(error);
      }
    }) as never,
  )) as typeof server.registerTool;

function assertSport(input: string): Sport {
  const normalized = input.trim().toLowerCase();
  if (!supportedSports.includes(normalized as Sport)) {
    throw new ToolError(
      "validation_error",
      `Unsupported sport '${input}'.`,
      `Use one of: ${supportedSports.join(", ")}.`,
    );
  }

  return normalized as Sport;
}

function assertApiKey(): void {
  if (!config.apiKey) {
    throw new ToolError(
      "authentication_error",
      "SPORTMICRO_API_KEY is not set.",
      "Add SPORTMICRO_API_KEY to the MCP server's env in the client config (key from https://sportmicro.com/dashboard), then restart the server.",
    );
  }
}

function apiBaseUrl(sport: Sport): string {
  return `${config.apiScheme}://${sport}.${config.apiDomainSuffix}`;
}

function docsUrl(path: string): string {
  return `${config.docsBaseUrl}${path.startsWith("/") ? path : `/${path}`}`;
}

function normalizeRoute(route: string): string {
  const trimmed = route.trim();
  if (!trimmed) {
    throw new ToolError(
      "validation_error",
      "Endpoint route cannot be empty.",
      "Pass a route such as /matches. Use list_sport_endpoints to see valid routes.",
    );
  }

  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function makeUrl(base: string, path: string, query: Array<[string, string]> = []): string {
  const url = new URL(path.replace(/^\//, ""), `${base.replace(/\/$/, "")}/`);
  for (const [key, value] of query) {
    if (`${value}`.length > 0) {
      url.searchParams.append(key, value);
    }
  }

  return url.toString();
}

function isJsonScalar(value: unknown): value is JsonScalar {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function parseJsonObjectInput(raw: string | undefined, fieldName: string): QueryMap {
  if (!raw || raw.trim().length === 0) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : `${error}`;
    throw new ToolError(
      "validation_error",
      `${fieldName} must be valid JSON. ${message}`,
      `Pass ${fieldName} as a JSON object string, for example {"league_id":"eq.8","limit":25}.`,
    );
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ToolError(
      "validation_error",
      `${fieldName} must be a JSON object.`,
      `Pass ${fieldName} as a JSON object string, for example {"league_id":"eq.8","limit":25}.`,
    );
  }

  const result: QueryMap = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (value === null || value === undefined) {
      continue;
    }

    if (isJsonScalar(value)) {
      result[key] = value;
      continue;
    }

    if (Array.isArray(value) && value.every(isJsonScalar)) {
      result[key] = value;
      continue;
    }

    throw new ToolError(
      "validation_error",
      `${fieldName}.${key} must be a string, number, boolean, or array of scalars.`,
      `Flatten ${fieldName}.${key}: nested objects are not valid query parameters.`,
    );
  }

  return result;
}

function queryMapToPairs(query: QueryMap): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];

  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) {
      continue;
    }

    if (Array.isArray(value)) {
      for (const item of value) {
        pairs.push([key, `${item}`]);
      }
      continue;
    }

    pairs.push([key, `${value}`]);
  }

  return pairs;
}

function textContent(text: string) {
  return [{ type: "text" as const, text }];
}

function jsonToolResult(data: unknown) {
  return {
    content: textContent(JSON.stringify(data, null, 2)),
  };
}

function textResource(uri: string, text: string, mimeType = "text/plain") {
  return {
    contents: [{ uri, mimeType, text }],
  };
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function addDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function asArray(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.filter((item): item is JsonObject => typeof item === "object" && item !== null) : [];
}

function firstObject(value: unknown): JsonObject | undefined {
  return asArray(value)[0];
}

function compactMatch(match: JsonObject) {
  return {
    id: match.id,
    name: match.name,
    start_time: match.start_time,
    status_type: match.status_type,
    league_id: match.league_id,
    league_name: match.league_name,
    season_id: match.season_id,
    home_team_id: match.home_team_id,
    home_team_name: match.home_team_name,
    away_team_id: match.away_team_id,
    away_team_name: match.away_team_name,
    home_team_score: match.home_team_score,
    away_team_score: match.away_team_score,
  };
}

async function fetchText(url: string, headers?: HeadersInit): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.httpTimeoutMs);

  try {
    if (config.debugUrls) {
      console.error(`[sportmicro-mcp-server] GET ${url}`);
    }

    const response = await fetch(url, {
      headers,
      signal: controller.signal,
    });

    const text = await response.text();
    if (!response.ok) {
      throw httpError(response.status, response.statusText, text, url);
    }

    return text;
  } catch (error) {
    if (error instanceof ToolError) {
      throw error;
    }
    if (controller.signal.aborted) {
      throw new ToolError(
        "timeout",
        `Request timed out after ${config.httpTimeoutMs / 1000}s.`,
        "Retry, narrow the query (smaller limit, more filters), or raise SPORTMICRO_HTTP_TIMEOUT_SECONDS.",
        { url },
      );
    }

    throw new ToolError(
      "network_error",
      `Could not reach ${new URL(url).host}: ${error instanceof Error ? error.message : `${error}`}`,
      "Check the network connection and SPORTMICRO_API_DOMAIN_SUFFIX / SPORTMICRO_DOCS_BASE_URL.",
      { url },
    );
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchJson(url: string, headers?: HeadersInit): Promise<unknown> {
  return JSON.parse(await fetchText(url, headers));
}

async function fetchApiJson(sport: Sport, path: string, query: QueryMap = {}): Promise<unknown> {
  assertApiKey();

  return fetchJson(makeUrl(apiBaseUrl(sport), path, queryMapToPairs(query)), {
    Authorization: `Bearer ${config.apiKey}`,
    Accept: "application/json",
    "User-Agent": `${SERVER_NAME}-mcp-server/${SERVER_VERSION}`,
  });
}

async function loadEndpointCatalog(): Promise<SportCatalogEntry[]> {
  endpointCatalogPromise ??= fetchJson(docsUrl("/ai/sportmicro-endpoints.json"))
    .then((value) => {
      if (!Array.isArray(value)) {
        throw new ToolError(
          "upstream_error",
          "Endpoint catalog did not return an array.",
          "Retry shortly. The docs catalog at /ai/sportmicro-endpoints.json may be mid-deploy.",
        );
      }

      return value as SportCatalogEntry[];
    })
    .catch((error: unknown) => {
      // Drop the failed promise so the next call fetches the catalog again,
      // instead of every catalog-backed tool failing until the server restarts.
      endpointCatalogPromise = undefined;
      throw error;
    });

  return endpointCatalogPromise;
}

async function getSportCatalog(sport: Sport): Promise<SportCatalogEntry> {
  const catalog = await loadEndpointCatalog();
  const entry = catalog.find((item) => item.sport === sport);
  if (!entry) {
    throw new ToolError(
      "not_found",
      `No endpoint catalog entry found for sport '${sport}'.`,
      "The docs catalog does not list this sport yet. Use list_supported_sports, or retry later.",
    );
  }

  return entry;
}

async function resolveEndpoint(sport: Sport, route: string): Promise<EndpointCatalogItem> {
  const normalizedRoute = normalizeRoute(route);
  const catalog = await getSportCatalog(sport);
  const endpoint = catalog.endpoints.find((item) => item.route === normalizedRoute);

  if (!endpoint) {
    throw new ToolError(
      "validation_error",
      `Route '${normalizedRoute}' is not listed for sport '${sport}'.`,
      `Call list_sport_endpoints with sport '${sport}' (optionally contains: a keyword) to find a valid route.`,
    );
  }

  return endpoint;
}

function withDefaultQuery(query: QueryMap, defaults: QueryMap): QueryMap {
  return {
    ...defaults,
    ...query,
  };
}

function limitValue(limit: number | undefined, fallback: number): number {
  const safe = limit ?? fallback;
  return Math.max(1, Math.min(50, safe));
}

function summaryRoutes(catalog: SportCatalogEntry): EndpointCatalogItem[] {
  const preferredRoutes = [
    "/countries",
    "/leagues",
    "/tournaments-by-league",
    "/seasons-by-league",
    "/standings",
    "/teams-by-league",
    "/players-by-team",
    "/matches",
    "/matches-live",
    "/matches-by-date",
    "/matches-statistics",
    "/coverage",
  ];

  const prioritized = preferredRoutes
    .map((route) => catalog.endpoints.find((endpoint) => endpoint.route === route))
    .filter((endpoint): endpoint is EndpointCatalogItem => Boolean(endpoint));

  if (prioritized.length >= 8) {
    return prioritized;
  }

  return catalog.endpoints.slice(0, 8);
}

async function fetchCatalogBackedEndpoint(
  sport: Sport,
  route: string,
  query: QueryMap = {},
  defaultQuery: QueryMap = {},
) {
  const endpoint = await resolveEndpoint(sport, route);
  const mergedQuery = withDefaultQuery(query, defaultQuery);
  const data = await fetchApiJson(sport, endpoint.route, mergedQuery);

  return {
    sport,
    base_url: apiBaseUrl(sport),
    endpoint: endpoint.route,
    label: endpoint.label,
    docs_url: endpoint.docsUrl,
    query: mergedQuery,
    data,
  };
}

async function getMatchById(sport: Sport, matchId: number): Promise<JsonObject | undefined> {
  return firstObject(
    await fetchApiJson(sport, "/matches", {
      id: `eq.${matchId}`,
      lang: "en",
      limit: 1,
    }),
  );
}

server.registerTool(
  "list_supported_sports",
  {
    title: "List supported sports",
    description: "Returns the Sportmicro sport slugs currently supported by this MCP server.",
  },
  async () => jsonToolResult({ count: supportedSports.length, sports: supportedSports }),
);

server.registerTool(
  "get_server_overview",
  {
    title: "Get server overview",
    description: "Returns the main Sportmicro docs links, auth conventions, and supported integration surfaces.",
  },
  async () =>
    jsonToolResult({
      server_name: SERVER_NAME,
      server_version: SERVER_VERSION,
      docs_base_url: config.docsBaseUrl,
      llms_url: docsUrl("/llms.txt"),
      llms_full_url: docsUrl("/llms-full.txt"),
      machine_readable_docs_url: docsUrl("/docs/machine-readable-docs"),
      mcp_docs_url: docsUrl("/docs/mcp-server"),
      cursor_rules_url: docsUrl("/docs/cursor-rules"),
      vibe_coding_url: docsUrl("/docs/vibe-coding"),
      endpoint_summary_url: docsUrl("/ai/sportmicro-endpoint-summary.txt"),
      endpoint_index_url: docsUrl("/ai/sportmicro-all-endpoints.txt"),
      endpoint_index_json_url: docsUrl("/ai/sportmicro-endpoints.json"),
      authentication: "Authorization: Bearer {API-KEY} for REST, ?token={API-KEY} for realtime",
      api_pattern: "https://{sport}.sportmicro.com/{endpoint}",
      realtime_pattern: "wss://{sport}.sportmicro.com/live/{type}?token={API-KEY}",
      recommended_tools: [
        "search",
        "list_sport_endpoints",
        "call_sport_endpoint",
        "get_live_matches",
        "get_matches_by_date",
        "get_match",
        "get_standings",
        "get_teams_by_league",
        "get_players_by_team",
      ],
    }),
);

server.registerTool(
  "get_sport_docs",
  {
    title: "Get sport docs",
    description: "Returns the docs, OpenAPI, and catalog links for a specific Sportmicro sport.",
    inputSchema: z.strictObject({
      sport: z.string().describe("Sport slug, for example football, tennis, or basketball."),
    }),
  },
  async ({ sport }) => {
    const normalizedSport = assertSport(sport);
    const catalog = await getSportCatalog(normalizedSport);

    return jsonToolResult({
      sport: normalizedSport,
      title: catalog.title,
      base_url: catalog.baseUrl,
      intro_docs_url: docsUrl(`/docs/${normalizedSport}/sportmicro`),
      openapi_url: docsUrl(`/openapi/${normalizedSport}.json`),
      endpoint_count: catalog.endpointCount,
      endpoint_summary_url: docsUrl("/ai/sportmicro-endpoint-summary.txt"),
      full_endpoint_index_url: docsUrl("/ai/sportmicro-all-endpoints.txt"),
      endpoint_json_url: docsUrl("/ai/sportmicro-endpoints.json"),
      highlighted_endpoints: summaryRoutes(catalog),
    });
  },
);

server.registerTool(
  "list_sport_endpoints",
  {
    title: "List sport endpoints",
    description: "Lists documented endpoints for a sport, optionally filtered by label or route text.",
    inputSchema: z.strictObject({
      sport: z.string().describe("Sport slug, for example football or tennis."),
      contains: z.string().optional().describe("Optional route or label filter, such as matches, standings, teams, odds, or players."),
      limit: z.number().int().optional().describe("Optional max endpoints to return. Defaults to 100 and is capped at 200."),
    }),
  },
  async ({ sport, contains, limit }) => {
    const normalizedSport = assertSport(sport);
    const catalog = await getSportCatalog(normalizedSport);
    const needle = contains?.trim().toLowerCase();
    const filtered = needle
      ? catalog.endpoints.filter(
          (endpoint) =>
            endpoint.route.toLowerCase().includes(needle) || endpoint.label.toLowerCase().includes(needle),
        )
      : catalog.endpoints;
    const max = Math.max(1, Math.min(200, limit ?? 100));

    return jsonToolResult({
      sport: normalizedSport,
      title: catalog.title,
      base_url: catalog.baseUrl,
      endpoint_count: catalog.endpointCount,
      returned: Math.min(filtered.length, max),
      endpoints: filtered.slice(0, max),
    });
  },
);

const searchEntityRoutes = {
  team: "/teams",
  player: "/players",
  league: "/leagues",
  tournament: "/tournaments",
  coach: "/coaches",
  referee: "/referees",
  arena: "/arenas",
} as const;
type SearchEntity = keyof typeof searchEntityRoutes;
const searchEntities = Object.keys(searchEntityRoutes) as [SearchEntity, ...SearchEntity[]];
const defaultSearchEntities: SearchEntity[] = ["team", "player", "league"];
const searchContextFields = ["country_name", "class_name", "team_name", "player_position", "gender", "nationality"];
// The API returns name matches in id order, so fetch a wide candidate set and rank locally.
const SEARCH_CANDIDATES = 50;

function isWordStart(text: string, index: number): boolean {
  return index === 0 || /[^\p{L}\p{N}]/u.test(text[index - 1]);
}

// Lower is better: exact name, then the query as whole words ("Lionel Messi" for messi),
// then name prefix ("Messias"), then word prefix, then any substring.
// Youth and reserve sides sink below the senior team of the same name.
function searchRank(name: string, query: string): number {
  const n = name.toLowerCase();
  const q = query.toLowerCase();
  if (n === q) {
    return 0;
  }

  let rank = 4;
  for (let i = n.indexOf(q); i !== -1; i = n.indexOf(q, i + 1)) {
    if (!isWordStart(n, i)) {
      continue;
    }

    const end = i + q.length;
    const wholeWord = end === n.length || /[^\p{L}\p{N}]/u.test(n[end]);
    rank = Math.min(rank, wholeWord ? 1 : i === 0 ? 2 : 3);
  }

  if (/\b(u\d{2}|ii|iii|b|reserves?|youth|academy)\b/i.test(name)) {
    rank += 0.5;
  }

  return rank;
}

function compactSearchHit(item: JsonObject) {
  const hit: JsonObject = { id: item.id, name: item.name };
  for (const field of searchContextFields) {
    if (item[field] !== undefined && item[field] !== null && item[field] !== "") {
      hit[field] = item[field];
    }
  }

  return hit;
}

async function searchEntity(sport: Sport, route: string, query: string, limit: number) {
  // Two requests: an exact (case-insensitive) match so the canonical entity is never
  // crowded out, and a substring match for everything else.
  const [exact, partial] = await Promise.all([
    fetchApiJson(sport, route, { name: `ilike.${query}`, limit: 25 }),
    fetchApiJson(sport, route, { name: `ilike.*${query}*`, limit: SEARCH_CANDIDATES }),
  ]);
  const partialItems = asArray(partial);

  const byId = new Map<unknown, JsonObject>();
  for (const item of [...asArray(exact), ...partialItems]) {
    if (typeof item.name === "string" && !byId.has(item.id)) {
      byId.set(item.id, item);
    }
  }

  const ranked = [...byId.values()].sort((a, b) => {
    const nameA = a.name as string;
    const nameB = b.name as string;
    // Ties go to the shorter name, then the lower id: long-established entities have low ids.
    return (
      searchRank(nameA, query) - searchRank(nameB, query) ||
      nameA.length - nameB.length ||
      Number(a.id) - Number(b.id)
    );
  });

  return {
    results: ranked.slice(0, limit).map(compactSearchHit),
    possibly_more: partialItems.length >= SEARCH_CANDIDATES || ranked.length > limit,
  };
}

server.registerTool(
  "search",
  {
    title: "Search by name",
    description:
      "Finds teams, players, leagues, tournaments, coaches, referees or arenas by name and returns their IDs. Start here when the user names an entity instead of giving an ID. In individual sports such as tennis, darts, snooker, table tennis and badminton, athletes are listed as teams: search type team.",
    inputSchema: z.strictObject({
      sport: z.string().describe("Sport slug, for example football or basketball."),
      query: z.string().describe("Name or part of a name, for example Arsenal, Messi or Premier League. At least 2 characters."),
      types: z
        .array(z.enum(searchEntities))
        .optional()
        .describe("Entity types to search. Defaults to team, player and league."),
      limit: z.number().int().optional().describe("Max results per type. Defaults to 10 and is capped at 25."),
    }),
  },
  async ({ sport, query, types, limit }) => {
    const normalizedSport = assertSport(sport);
    // `*`, `,` and parentheses are operators in the API's filter syntax.
    const cleanQuery = query.replace(/[*,()"\\]/g, " ").replace(/\s+/g, " ").trim();
    if (cleanQuery.length < 2) {
      throw new ToolError(
        "validation_error",
        "query must contain at least 2 letters or digits.",
        "Pass a name or part of a name, for example Arsenal.",
      );
    }

    const catalog = await getSportCatalog(normalizedSport);
    const requested = [...new Set(types && types.length > 0 ? types : defaultSearchEntities)];
    const available = requested.filter((type) =>
      catalog.endpoints.some((endpoint) => endpoint.route === searchEntityRoutes[type]),
    );
    const unavailable = requested.filter((type) => !available.includes(type));
    if (available.length === 0) {
      throw new ToolError(
        "validation_error",
        `${normalizedSport} has no searchable ${requested.join(", ")} endpoint.`,
        `Search other types for ${normalizedSport}, or use list_sport_endpoints to see what it offers.`,
      );
    }

    const perType = Math.max(1, Math.min(25, limit ?? 10));
    const settled = await Promise.allSettled(
      available.map((type) => searchEntity(normalizedSport, searchEntityRoutes[type], cleanQuery, perType)),
    );

    const results: JsonObject = {};
    const errors: JsonObject = {};
    settled.forEach((outcome, index) => {
      const type = available[index];
      if (outcome.status === "fulfilled") {
        results[type] = outcome.value;
        return;
      }

      const error = outcome.reason;
      errors[type] =
        error instanceof ToolError
          ? { type: error.type, message: error.message, how_to_fix: error.howToFix }
          : { type: "internal_error", message: error instanceof Error ? error.message : `${error}` };
    });

    // Only fail the call when nothing came back; a partial answer is still useful.
    if (Object.keys(results).length === 0) {
      const firstFailure = settled.find((outcome) => outcome.status === "rejected");
      throw firstFailure?.reason ?? new Error("Search failed.");
    }

    return jsonToolResult({
      sport: normalizedSport,
      query: cleanQuery,
      results,
      ...(Object.keys(errors).length > 0 ? { errors } : {}),
      ...(unavailable.length > 0 ? { not_searchable_for_sport: unavailable } : {}),
      hint: "Results are ranked by name match. If possibly_more is true and the entity is missing, search a more specific name.",
    });
  },
);

server.registerTool(
  "call_sport_endpoint",
  {
    title: "Call any documented Sportmicro endpoint",
    description:
      "Calls a documented GET endpoint for a supported sport. Use list_sport_endpoints first if you need to discover valid routes.",
    inputSchema: z.strictObject({
      sport: z.string().describe("Sport slug, for example football or tennis."),
      route: z.string().describe("Documented endpoint route such as /matches, /standings, /teams-by-league, or /moneyline."),
      query_json: z
        .string()
        .optional()
        .describe(
          'Optional JSON object of query parameters. Example: {"league_id":"eq.8","season_id":"eq.2026","lang":"en","limit":25}',
        ),
    }),
  },
  async ({ sport, route, query_json }) => {
    const normalizedSport = assertSport(sport);
    const query = parseJsonObjectInput(query_json, "query_json");
    const result = await fetchCatalogBackedEndpoint(normalizedSport, route, query);
    return jsonToolResult(result);
  },
);

server.registerTool(
  "get_countries",
  {
    title: "Get countries",
    description: "Fetches the countries list for a supported sport.",
    inputSchema: z.strictObject({
      sport: z.string().describe("Sport slug, for example football."),
      limit: z.number().int().optional().describe("Optional result limit, capped at 50."),
    }),
  },
  async ({ sport, limit }) => {
    const normalizedSport = assertSport(sport);
    return jsonToolResult(
      await fetchCatalogBackedEndpoint(normalizedSport, "/countries", {
        limit: limitValue(limit, 50),
      }),
    );
  },
);

server.registerTool(
  "get_leagues",
  {
    title: "Get leagues",
    description: "Fetches leagues for a supported sport with optional class, country, and date filters.",
    inputSchema: z.strictObject({
      sport: z.string().describe("Sport slug, for example football."),
      class_id: z.number().int().optional().describe("Optional class identifier."),
      country_id: z.number().int().optional().describe("Optional country identifier."),
      date: z.string().optional().describe("Optional date filter in YYYY-MM-DD format."),
      lang: z.string().optional().describe("Optional translation language, default en."),
      limit: z.number().int().optional().describe("Optional result limit, capped at 50."),
    }),
  },
  async ({ sport, class_id, country_id, date, lang, limit }) => {
    const normalizedSport = assertSport(sport);
    return jsonToolResult(
      await fetchCatalogBackedEndpoint(normalizedSport, "/leagues", {
        class_id: class_id !== undefined ? `eq.${class_id}` : undefined,
        country_id: country_id !== undefined ? `eq.${country_id}` : undefined,
        date,
        lang: lang ?? "en",
        limit: limitValue(limit, 50),
      }),
    );
  },
);

server.registerTool(
  "get_tournaments_by_league",
  {
    title: "Get tournaments by league",
    description: "Fetches tournaments for a league in a supported sport.",
    inputSchema: z.strictObject({
      sport: z.string().describe("Sport slug, for example football."),
      league_id: z.number().int().describe("League identifier."),
      lang: z.string().optional().describe("Optional translation language, default en."),
      limit: z.number().int().optional().describe("Optional result limit, capped at 50."),
    }),
  },
  async ({ sport, league_id, lang, limit }) => {
    const normalizedSport = assertSport(sport);
    return jsonToolResult(
      await fetchCatalogBackedEndpoint(normalizedSport, "/tournaments-by-league", {
        league_id: `eq.${league_id}`,
        lang: lang ?? "en",
        limit: limitValue(limit, 50),
      }),
    );
  },
);

server.registerTool(
  "get_seasons_by_league",
  {
    title: "Get seasons by league",
    description: "Fetches seasons for a league in a supported sport.",
    inputSchema: z.strictObject({
      sport: z.string().describe("Sport slug, for example football."),
      league_id: z.number().int().describe("League identifier."),
      lang: z.string().optional().describe("Optional translation language, default en."),
      limit: z.number().int().optional().describe("Optional result limit, capped at 50."),
    }),
  },
  async ({ sport, league_id, lang, limit }) => {
    const normalizedSport = assertSport(sport);
    return jsonToolResult(
      await fetchCatalogBackedEndpoint(normalizedSport, "/seasons-by-league", {
        league_id: `eq.${league_id}`,
        lang: lang ?? "en",
        limit: limitValue(limit, 50),
      }),
    );
  },
);

server.registerTool(
  "get_live_matches",
  {
    title: "Get live matches",
    description: "Fetches live matches for a supported sport.",
    inputSchema: z.strictObject({
      sport: z.string().describe("Sport slug, for example football, tennis, or basketball."),
      lang: z.string().optional().describe("Optional translation language, default en."),
      limit: z.number().int().optional().describe("Optional result limit, capped at 50."),
    }),
  },
  async ({ sport, lang, limit }) => {
    const normalizedSport = assertSport(sport);
    return jsonToolResult(
      await fetchCatalogBackedEndpoint(normalizedSport, "/matches-live", {
        lang: lang ?? "en",
        limit: limitValue(limit, 50),
      }),
    );
  },
);

server.registerTool(
  "get_match",
  {
    title: "Get match by ID",
    description: "Fetches a single match by its Sportmicro match ID.",
    inputSchema: z.strictObject({
      sport: z.string().describe("Sport slug, for example football."),
      match_id: z.number().int().describe("Match identifier."),
      lang: z.string().optional().describe("Optional translation language, default en."),
    }),
  },
  async ({ sport, match_id, lang }) => {
    const normalizedSport = assertSport(sport);
    const data = await fetchCatalogBackedEndpoint(normalizedSport, "/matches", {
      id: `eq.${match_id}`,
      lang: lang ?? "en",
      limit: 1,
    });

    return jsonToolResult({
      ...data,
      match: firstObject(data.data),
    });
  },
);

server.registerTool(
  "get_matches_by_date",
  {
    title: "Get matches by date",
    description: "Fetches matches inside a single UTC date window using the /matches resource.",
    inputSchema: z.strictObject({
      sport: z.string().describe("Sport slug, for example football, tennis, or basketball."),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Date in YYYY-MM-DD format."),
      status_type: z.string().optional().describe("Optional status_type filter."),
      lang: z.string().optional().describe("Optional translation language, default en."),
      limit: z.number().int().optional().describe("Optional result limit, capped at 50."),
    }),
  },
  async ({ sport, date, status_type, lang, limit }) => {
    const normalizedSport = assertSport(sport);
    const nextDay = addDays(date, 1);
    return jsonToolResult(
      await fetchCatalogBackedEndpoint(normalizedSport, "/matches", {
        start_time: [`gte.${date}`, `lt.${nextDay}`],
        status_type,
        lang: lang ?? "en",
        limit: limitValue(limit, 50),
      }),
    );
  },
);

server.registerTool(
  "get_matches_by_date_league",
  {
    title: "Get matches by date and league",
    description: "Fetches matches for a league inside a single UTC date window.",
    inputSchema: z.strictObject({
      sport: z.string().describe("Sport slug, for example football."),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Date in YYYY-MM-DD format."),
      league_id: z.number().int().describe("League identifier."),
      season_id: z.number().int().optional().describe("Optional season identifier."),
      lang: z.string().optional().describe("Optional translation language, default en."),
      limit: z.number().int().optional().describe("Optional result limit, capped at 50."),
    }),
  },
  async ({ sport, date, league_id, season_id, lang, limit }) => {
    const normalizedSport = assertSport(sport);
    const nextDay = addDays(date, 1);
    return jsonToolResult(
      await fetchCatalogBackedEndpoint(normalizedSport, "/matches", {
        league_id: `eq.${league_id}`,
        season_id: season_id !== undefined ? `eq.${season_id}` : undefined,
        start_time: [`gte.${date}`, `lt.${nextDay}`],
        lang: lang ?? "en",
        limit: limitValue(limit, 50),
      }),
    );
  },
);

server.registerTool(
  "get_standings",
  {
    title: "Get standings",
    description: "Fetches standings for a sport, league, and season.",
    inputSchema: z.strictObject({
      sport: z.string().describe("Sport slug, for example football or basketball."),
      league_id: z.number().int().describe("League identifier."),
      season_id: z.number().int().describe("Season identifier."),
      type: z.string().optional().describe("Standings type, such as total, home, or away."),
      lang: z.string().optional().describe("Optional translation language, default en."),
      limit: z.number().int().optional().describe("Optional result limit, capped at 50."),
    }),
  },
  async ({ sport, league_id, season_id, type, lang, limit }) => {
    const normalizedSport = assertSport(sport);
    return jsonToolResult(
      await fetchCatalogBackedEndpoint(normalizedSport, "/standings", {
        league_id: `eq.${league_id}`,
        season_id: `eq.${season_id}`,
        type: type ? `eq.${type.toLowerCase()}` : "eq.total",
        lang: lang ?? "en",
        limit: limitValue(limit, 50),
      }),
    );
  },
);

server.registerTool(
  "get_teams_by_league",
  {
    title: "Get teams by league",
    description: "Fetches teams for a league in a supported sport.",
    inputSchema: z.strictObject({
      sport: z.string().describe("Sport slug, for example football."),
      league_id: z.number().int().describe("League identifier."),
      season_id: z.number().int().optional().describe("Optional season identifier."),
      lang: z.string().optional().describe("Optional translation language, default en."),
      limit: z.number().int().optional().describe("Optional result limit, capped at 50."),
    }),
  },
  async ({ sport, league_id, season_id, lang, limit }) => {
    const normalizedSport = assertSport(sport);
    return jsonToolResult(
      await fetchCatalogBackedEndpoint(normalizedSport, "/teams-by-league", {
        league_id: `eq.${league_id}`,
        season_id: season_id !== undefined ? `eq.${season_id}` : undefined,
        lang: lang ?? "en",
        limit: limitValue(limit, 50),
      }),
    );
  },
);

server.registerTool(
  "get_teams_by_season",
  {
    title: "Get teams by season",
    description: "Fetches teams for a season in a supported sport.",
    inputSchema: z.strictObject({
      sport: z.string().describe("Sport slug, for example football."),
      season_id: z.number().int().describe("Season identifier."),
      lang: z.string().optional().describe("Optional translation language, default en."),
      limit: z.number().int().optional().describe("Optional result limit, capped at 50."),
    }),
  },
  async ({ sport, season_id, lang, limit }) => {
    const normalizedSport = assertSport(sport);
    return jsonToolResult(
      await fetchCatalogBackedEndpoint(normalizedSport, "/teams-by-season", {
        season_id: `eq.${season_id}`,
        lang: lang ?? "en",
        limit: limitValue(limit, 50),
      }),
    );
  },
);

server.registerTool(
  "get_players_by_team",
  {
    title: "Get players by team",
    description: "Fetches players for a team in a supported sport.",
    inputSchema: z.strictObject({
      sport: z.string().describe("Sport slug, for example football."),
      team_id: z.number().int().describe("Team identifier."),
      lang: z.string().optional().describe("Optional translation language, default en."),
      limit: z.number().int().optional().describe("Optional result limit, capped at 50."),
    }),
  },
  async ({ sport, team_id, lang, limit }) => {
    const normalizedSport = assertSport(sport);
    return jsonToolResult(
      await fetchCatalogBackedEndpoint(normalizedSport, "/players-by-team", {
        team_id: `eq.${team_id}`,
        lang: lang ?? "en",
        limit: limitValue(limit, 50),
      }),
    );
  },
);

server.registerTool(
  "get_match_related_data",
  {
    title: "Get match-related data",
    description:
      "Fetches related match detail endpoints such as statistics, lineups, incidents, highlights, graphs, weather, TV channels, and more.",
    inputSchema: z.strictObject({
      sport: z.string().describe("Sport slug, for example football or basketball."),
      route: z
        .enum(matchRelatedEndpoints)
        .describe(
          "Related endpoint route. Supported values include matches-statistics, matches-lineups, matches-incidents, matches-highlights, matches-graphs, and others.",
        ),
      match_id: z.number().int().describe("Match identifier."),
      lang: z.string().optional().describe("Optional translation language, default en."),
      limit: z.number().int().optional().describe("Optional result limit, capped at 50."),
      query_json: z
        .string()
        .optional()
        .describe('Optional JSON object merged into the request. Example: {"select":"*"}'),
    }),
  },
  async ({ sport, route, match_id, lang, limit, query_json }) => {
    const normalizedSport = assertSport(sport);
    const query = parseJsonObjectInput(query_json, "query_json");
    return jsonToolResult(
      await fetchCatalogBackedEndpoint(
        normalizedSport,
        `/${route}` satisfies `/${MatchRelatedEndpoint}`,
        {
          match_id: `eq.${match_id}`,
          lang: lang ?? "en",
          limit: limitValue(limit, 50),
          ...query,
        },
      ),
    );
  },
);

server.registerPrompt(
  "daily_schedule",
  {
    title: "Daily schedule",
    description: "Builds a schedule briefing for a sport and date.",
    argsSchema: {
      sport: z.string(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    },
  },
  async ({ sport, date }): Promise<PromptResponse> => {
    const normalizedSport = assertSport(sport);
    const nextDay = addDays(date, 1);
    const matches = asArray(
      await fetchApiJson(normalizedSport, "/matches", {
        start_time: [`gte.${date}`, `lt.${nextDay}`],
        lang: "en",
        limit: 50,
      }),
    ).map(compactMatch);

    return {
      description: `Daily ${normalizedSport} schedule for ${date}`,
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Create a concise ${normalizedSport} daily schedule briefing for ${date}.`,
              "Use the live Sportmicro data below.",
              JSON.stringify({ sport: normalizedSport, date, matches }, null, 2),
            ].join("\n\n"),
          },
        },
      ],
    };
  },
);

server.registerPrompt(
  "league_overview",
  {
    title: "League overview",
    description: "Builds a league briefing with standings and upcoming fixtures.",
    argsSchema: {
      sport: z.string(),
      league_id: z.number().int(),
      season_id: z.number().int(),
    },
  },
  async ({ sport, league_id, season_id }): Promise<PromptResponse> => {
    const normalizedSport = assertSport(sport);
    const startDate = todayIso();
    const endDate = addDays(startDate, 14);

    const [league, standings, upcoming] = await Promise.all([
      fetchApiJson(normalizedSport, "/leagues", {
        id: `eq.${league_id}`,
        lang: "en",
        limit: 1,
      }),
      fetchApiJson(normalizedSport, "/standings", {
        league_id: `eq.${league_id}`,
        season_id: `eq.${season_id}`,
        type: "eq.total",
        lang: "en",
        limit: 50,
      }),
      fetchApiJson(normalizedSport, "/matches", {
        league_id: `eq.${league_id}`,
        season_id: `eq.${season_id}`,
        start_time: [`gte.${startDate}`, `lt.${endDate}`],
        lang: "en",
        limit: 50,
      }),
    ]);

    return {
      description: `League overview for ${normalizedSport} league ${league_id}`,
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Generate a ${normalizedSport} league overview for league ${league_id} and season ${season_id}.`,
              "Include a short league intro, the current standings table, and upcoming fixtures for the next 14 days.",
              JSON.stringify(
                {
                  sport: normalizedSport,
                  league: firstObject(league),
                  league_id,
                  season_id,
                  standings,
                  upcoming,
                },
                null,
                2,
              ),
            ].join("\n\n"),
          },
        },
      ],
    };
  },
);

server.registerPrompt(
  "match_preview",
  {
    title: "Match preview",
    description: "Builds a pre-match preview with fixture details and recent head-to-head context.",
    argsSchema: {
      sport: z.string(),
      match_id: z.number().int(),
    },
  },
  async ({ sport, match_id }): Promise<PromptResponse> => {
    const normalizedSport = assertSport(sport);
    const match = await getMatchById(normalizedSport, match_id);
    if (!match) {
      throw new Error(`No match found for id ${match_id}.`);
    }

    const startTime = typeof match.start_time === "string" ? match.start_time : todayIso();
    const homeTeamId = Number(match.home_team_id);
    const awayTeamId = Number(match.away_team_id);
    const candidateMatches = asArray(
      await fetchApiJson(normalizedSport, "/matches", {
        or: `(home_team_id.eq.${homeTeamId},away_team_id.eq.${homeTeamId},home_team_id.eq.${awayTeamId},away_team_id.eq.${awayTeamId})`,
        start_time: `lt.${startTime}`,
        lang: "en",
        limit: 30,
      }),
    );
    const recentMeetings = candidateMatches
      .filter((item) => {
        const ids = [Number(item.home_team_id), Number(item.away_team_id)].sort((a, b) => a - b);
        return ids[0] === Math.min(homeTeamId, awayTeamId) && ids[1] === Math.max(homeTeamId, awayTeamId);
      })
      .sort((a, b) => `${b.start_time ?? ""}`.localeCompare(`${a.start_time ?? ""}`))
      .slice(0, 5)
      .map(compactMatch);

    return {
      description: `Match preview for ${normalizedSport} match ${match_id}`,
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Generate a concise pre-match preview for ${normalizedSport} match ${match_id}.`,
              "Use the match details and recent head-to-head data below.",
              JSON.stringify(
                {
                  sport: normalizedSport,
                  match: compactMatch(match),
                  recent_head_to_head: recentMeetings,
                },
                null,
                2,
              ),
            ].join("\n\n"),
          },
        },
      ],
    };
  },
);

server.registerPrompt(
  "team_overview",
  {
    title: "Team overview",
    description: "Builds a team overview with team details, squad data, and upcoming fixtures.",
    argsSchema: {
      sport: z.string(),
      team_id: z.number().int(),
    },
  },
  async ({ sport, team_id }): Promise<PromptResponse> => {
    const normalizedSport = assertSport(sport);
    const startDate = todayIso();
    const endDate = addDays(startDate, 14);

    const [teamResponse, playersResponse, fixturesResponse] = await Promise.all([
      fetchApiJson(normalizedSport, "/teams", {
        id: `eq.${team_id}`,
        lang: "en",
        limit: 1,
      }),
      fetchApiJson(normalizedSport, "/players-by-team", {
        team_id: `eq.${team_id}`,
        lang: "en",
        limit: 50,
      }),
      fetchApiJson(normalizedSport, "/matches", {
        or: `(home_team_id.eq.${team_id},away_team_id.eq.${team_id})`,
        start_time: [`gte.${startDate}`, `lt.${endDate}`],
        lang: "en",
        limit: 50,
      }),
    ]);

    return {
      description: `Team overview for ${normalizedSport} team ${team_id}`,
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Generate a team overview for ${normalizedSport} team ${team_id}.`,
              "Include a short team profile, key squad information, and upcoming fixtures for the next 14 days.",
              JSON.stringify(
                {
                  sport: normalizedSport,
                  team: firstObject(teamResponse),
                  players: asArray(playersResponse),
                  upcoming_fixtures: asArray(fixturesResponse).map(compactMatch),
                },
                null,
                2,
              ),
            ].join("\n\n"),
          },
        },
      ],
    };
  },
);

server.registerPrompt(
  "integration_brief",
  {
    title: "Integration brief",
    description: "Creates a developer-oriented Sportmicro integration briefing for a specific sport and use case.",
    argsSchema: {
      sport: z.string(),
      use_case: z.string(),
    },
  },
  async ({ sport, use_case }): Promise<PromptResponse> => {
    const normalizedSport = assertSport(sport);
    const catalog = await getSportCatalog(normalizedSport);

    return {
      description: `Integration brief for ${normalizedSport}`,
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Create a developer integration brief for the Sportmicro ${normalizedSport} API.`,
              `Use case: ${use_case}`,
              "Summarize the best starting endpoints, likely filters, and implementation cautions from the material below.",
              JSON.stringify(
                {
                  sport: normalizedSport,
                  docs: {
                    overview: docsUrl(`/docs/${normalizedSport}/sportmicro`),
                    openapi: docsUrl(`/openapi/${normalizedSport}.json`),
                    llms: docsUrl("/llms.txt"),
                    endpoint_index: docsUrl("/ai/sportmicro-all-endpoints.txt"),
                  },
                  base_url: catalog.baseUrl,
                  recommended_endpoints: summaryRoutes(catalog),
                },
                null,
                2,
              ),
            ].join("\n\n"),
          },
        },
      ],
    };
  },
);

server.registerResource(
  "documentation",
  "sportmicro://documentation",
  {
    title: "Sportmicro MCP server documentation",
    description: "Server overview, auth setup, available tools, prompts, and resources.",
    mimeType: "text/plain",
  },
  async (uri) =>
    textResource(
      uri.toString(),
      [
        "Sportmicro MCP Server",
        "",
        `Name: ${SERVER_NAME}`,
        `Version: ${SERVER_VERSION}`,
        "",
        "Auth:",
        "- REST: Authorization: Bearer {API_KEY}",
        "- Realtime: ?token={API_KEY}",
        "",
        "Docs:",
        `- ${docsUrl("/llms.txt")}`,
        `- ${docsUrl("/llms-full.txt")}`,
        `- ${docsUrl("/docs/machine-readable-docs")}`,
        `- ${docsUrl("/docs/mcp-server")}`,
        "",
        "Available tools:",
        "- list_supported_sports",
        "- get_server_overview",
        "- get_sport_docs",
        "- list_sport_endpoints",
        "- search",
        "- call_sport_endpoint",
        "- get_countries",
        "- get_leagues",
        "- get_tournaments_by_league",
        "- get_seasons_by_league",
        "- get_live_matches",
        "- get_match",
        "- get_matches_by_date",
        "- get_matches_by_date_league",
        "- get_standings",
        "- get_teams_by_league",
        "- get_teams_by_season",
        "- get_players_by_team",
        "- get_match_related_data",
        "",
        "Available prompts:",
        "- daily_schedule",
        "- league_overview",
        "- match_preview",
        "- team_overview",
        "- integration_brief",
        "",
        "Available resources:",
        "- sportmicro://documentation",
        "- sportmicro://llms",
        "- sportmicro://llms-full",
        "- sportmicro://endpoint-summary",
        "- sportmicro://endpoint-index",
        "- sportmicro://endpoint-index-json",
        "- sportmicro://sport/{sport}/endpoints",
        "- sportmicro://openapi/{sport}",
      ].join("\n"),
    ),
);

server.registerResource(
  "llms",
  "sportmicro://llms",
  {
    title: "Sportmicro llms.txt",
    description: "Contents of the public llms.txt index.",
    mimeType: "text/plain",
  },
  async (uri) => textResource(uri.toString(), await fetchText(docsUrl("/llms.txt"))),
);

server.registerResource(
  "llms-full",
  "sportmicro://llms-full",
  {
    title: "Sportmicro llms-full.txt",
    description: "Broader machine-readable catalog of Sportmicro docs entry points.",
    mimeType: "text/plain",
  },
  async (uri) => textResource(uri.toString(), await fetchText(docsUrl("/llms-full.txt"))),
);

server.registerResource(
  "endpoint-summary",
  "sportmicro://endpoint-summary",
  {
    title: "Sportmicro endpoint summary",
    description: "Machine-readable endpoint summary across supported sports.",
    mimeType: "text/plain",
  },
  async (uri) => textResource(uri.toString(), await fetchText(docsUrl("/ai/sportmicro-endpoint-summary.txt"))),
);

server.registerResource(
  "endpoint-index",
  "sportmicro://endpoint-index",
  {
    title: "Sportmicro full endpoint index",
    description: "Exhaustive human-readable endpoint inventory across supported sports.",
    mimeType: "text/plain",
  },
  async (uri) => textResource(uri.toString(), await fetchText(docsUrl("/ai/sportmicro-all-endpoints.txt"))),
);

server.registerResource(
  "endpoint-index-json",
  "sportmicro://endpoint-index-json",
  {
    title: "Sportmicro endpoint index JSON",
    description: "Structured endpoint inventory across supported sports.",
    mimeType: "application/json",
  },
  async (uri) => textResource(uri.toString(), await fetchText(docsUrl("/ai/sportmicro-endpoints.json")), "application/json"),
);

server.registerResource(
  "sport-endpoints",
  new ResourceTemplate("sportmicro://sport/{sport}/endpoints", { list: undefined }),
  {
    title: "Sport endpoint catalog",
    description: "Structured endpoint list for one supported sport.",
    mimeType: "application/json",
  },
  async (uri, variables) => {
    const sport = assertSport(`${variables.sport ?? ""}`);
    return textResource(uri.toString(), JSON.stringify(await getSportCatalog(sport), null, 2), "application/json");
  },
);

server.registerResource(
  "openapi",
  new ResourceTemplate("sportmicro://openapi/{sport}", { list: undefined }),
  {
    title: "Sportmicro OpenAPI spec",
    description: "Sport-specific OpenAPI JSON fetched from the public docs site.",
    mimeType: "application/json",
  },
  async (uri, variables) => {
    const sport = assertSport(`${variables.sport ?? ""}`);
    return textResource(uri.toString(), await fetchText(docsUrl(`/openapi/${sport}.json`)), "application/json");
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
