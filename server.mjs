#!/usr/bin/env node
// PubMed / NCBI E-utilities MCP server. Zero dependencies; Node >= 18 (built-in fetch).
//
// Domain type:
//   PubMedArticle = { pmid, title, authors, journal, pubDate, doi, pubmedUrl, abstract, meshTerms }
//
// Endpoints (public, no auth; 3 req/s, or 10 req/s with NCBI_API_KEY):
//   esearch.fcgi  -> PMIDs for a query
//   esummary.fcgi -> citation summaries (title, authors, journal, date, DOI)
//   efetch.fcgi   -> full PubMed XML (structured abstract, DOI, MeSH terms)

import readline from "node:readline";

const SERVER_NAME = "pubmed-ncbi";
const SERVER_VERSION = "0.1.0";
const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const EUTILS = (process.env.NCBI_EUTILS_BASE || "https://eutils.ncbi.nlm.nih.gov/entrez/eutils").replace(/\/+$/, "");
const TOOL = "pubmed-ncbi-plugin";
const MAX_FETCH = 50;

const log = (...a) => process.stderr.write(`[${SERVER_NAME}] ${a.join(" ")}\n`);

class ToolError extends Error {}

// Treat missing values and unexpanded "${VAR}" placeholders as unset.
function envVar(name) {
  const v = process.env[name];
  if (!v || /^\$\{[A-Z0-9_]+\}$/.test(v.trim())) return undefined;
  return v.trim();
}

// ---------- rate limiting: serialize NCBI calls, >= 340 ms apart (no key) or >= 110 ms (key) ----------

let queue = Promise.resolve();
let lastCall = 0;

function throttle(fn) {
  const run = queue.then(async () => {
    const gap = envVar("NCBI_API_KEY") ? 110 : 340;
    const wait = lastCall + gap - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    try {
      return await fn();
    } finally {
      lastCall = Date.now();
    }
  });
  queue = run.catch(() => {});
  return run;
}

async function eutils(endpoint, params) {
  const qs = new URLSearchParams({ db: "pubmed", tool: TOOL, ...params });
  const key = envVar("NCBI_API_KEY");
  if (key) qs.set("api_key", key);
  const email = envVar("NCBI_EMAIL");
  if (email) qs.set("email", email);
  const url = `${EUTILS}/${endpoint}?${qs}`;
  return throttle(async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetch(url, { headers: { "User-Agent": `${TOOL}/${SERVER_VERSION}` } });
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        continue;
      }
      const text = await res.text();
      if (!res.ok) throw new ToolError(`NCBI ${endpoint} failed: HTTP ${res.status} ${text.slice(0, 200)}`);
      return text;
    }
    throw new ToolError(`NCBI ${endpoint} failed after retries`);
  });
}

async function eutilsJson(endpoint, params) {
  const text = await eutils(endpoint, { ...params, retmode: "json" });
  try {
    return JSON.parse(text);
  } catch {
    throw new ToolError(`NCBI ${endpoint} returned non-JSON: ${text.slice(0, 200)}`);
  }
}

// ---------- minimal XML helpers (PubMed efetch output only) ----------

const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e) => {
    if (e[0] === "#") {
      const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(cp); } catch { return m; }
    }
    return NAMED[e] ?? m;
  });
}

// Inline markup (<i>, <sup>, <sub>, <b>, <u>) is dropped; entities decoded; whitespace collapsed.
function textOf(xml) {
  if (xml == null) return null;
  return decodeEntities(xml.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
}

function block(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`));
  return m ? m[1] : null;
}

function elements(xml, tag) {
  const out = [];
  const re = new RegExp(`<${tag}\\b([^>]*)>([\\s\\S]*?)</${tag}>`, "g");
  let m;
  while ((m = re.exec(xml))) out.push({ attrs: m[1], inner: m[2] });
  return out;
}

function attr(attrs, name) {
  const m = attrs.match(new RegExp(`\\b${name}="([^"]*)"`));
  return m ? m[1] : null;
}

function parseAuthors(articleXml) {
  const list = block(articleXml, "AuthorList");
  if (!list) return [];
  return elements(list, "Author").map(({ inner }) => {
    const collective = block(inner, "CollectiveName");
    if (collective) return textOf(collective);
    const last = textOf(block(inner, "LastName"));
    const initials = textOf(block(inner, "Initials"));
    return [last, initials].filter(Boolean).join(" ") || null;
  }).filter(Boolean);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthName = (m) => (/^\d{1,2}$/.test(m ?? "") && MONTHS[Number(m) - 1]) || m;

function parsePubDate(articleXml) {
  const container = block(articleXml, "Journal") ?? block(articleXml, "Book") ?? "";
  const pd = block(container, "PubDate");
  if (pd) {
    const medline = block(pd, "MedlineDate");
    if (medline) return textOf(medline);
    const parts = ["Year", "Month", "Day"].map((t) => textOf(block(pd, t))).filter(Boolean).map((v, i) => (i === 1 ? monthName(v) : v));
    if (parts.length) return parts.join(" ");
  }
  const ad = elements(articleXml, "ArticleDate")[0];
  if (ad) return ["Year", "Month", "Day"].map((t) => textOf(block(ad.inner, t))).filter(Boolean).join(" ") || null;
  return null;
}

function parseDoi(articleXml) {
  // Article-level DOI in ELocationID, else the article's own PubmedData/ArticleIdList
  // (NOT ReferenceList DOIs, which belong to cited papers).
  for (const el of elements(articleXml, "ELocationID")) {
    if (attr(el.attrs, "EIdType") === "doi") return textOf(el.inner);
  }
  // Drop ReferenceList so cited papers' DOIs are never mistaken for this article's DOI.
  const own = articleXml.replace(/<ReferenceList\b[\s\S]*?<\/ReferenceList>/g, "");
  const ids = elements(own, "ArticleIdList").map((e) => e.inner).join("");
    for (const el of elements(ids, "ArticleId")) {
      if (attr(el.attrs, "IdType") === "doi") return textOf(el.inner);
  }
  return null;
}

function parseAbstract(articleXml) {
  const abs = block(articleXml, "Abstract");
  if (!abs) return null;
  const parts = elements(abs, "AbstractText").map(({ attrs, inner }) => {
    const label = attr(attrs, "Label");
    const t = textOf(inner);
    return label ? `${decodeEntities(label)}: ${t}` : t;
  }).filter(Boolean);
  return parts.length ? parts.join("\n\n") : null;
}

function parseMesh(articleXml) {
  const list = block(articleXml, "MeshHeadingList");
  if (!list) return [];
  return elements(list, "DescriptorName").map((d) => textOf(d.inner)).filter(Boolean);
}

function parsePubmedXml(xml) {
  const articles = [];
  const re = /<PubmedArticle\b[^>]*>([\s\S]*?)<\/PubmedArticle>|<PubmedBookArticle\b[^>]*>([\s\S]*?)<\/PubmedBookArticle>/g;
  let m;
  while ((m = re.exec(xml))) {
    const a = m[1] ?? m[2];
    const citation = block(a, "MedlineCitation") ?? a;
    const pmid = textOf(block(citation, "PMID"));
    if (!pmid) continue;
    const isBook = block(a, "Journal") == null && block(a, "Book") != null;
    const journalBlock = block(a, "Journal") ?? block(a, "Book") ?? "";
    articles.push({
      pmid,
      title: textOf(block(a, "ArticleTitle") ?? block(a, "BookTitle")),
      authors: parseAuthors(a),
      journal: isBook ? textOf(block(journalBlock, "BookTitle")) ?? textOf(block(a, "PublisherName")) : textOf(block(journalBlock, "Title")),
      pubDate: parsePubDate(a),
      doi: parseDoi(a),
      pubmedUrl: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
      abstract: parseAbstract(a),
      meshTerms: parseMesh(a),
    });
  }
  return articles;
}

function summaryToArticle(s) {
  const doi = (s.articleids || []).find((x) => x.idtype === "doi")?.value
    ?? (typeof s.elocationid === "string" ? s.elocationid.match(/doi:\s*(\S+)/i)?.[1] : undefined)
    ?? null;
  return {
    pmid: String(s.uid),
    title: textOf(s.title ?? null)?.replace(/\.$/, "") ?? null,
    authors: (s.authors || []).filter((x) => !x.authtype || x.authtype === "Author").map((x) => x.name),
    journal: s.fulljournalname || s.source || (s.booktitle === "statpearls" ? "StatPearls" : s.booktitle) || s.publishername || null,
    pubDate: s.pubdate || s.epubdate || null,
    doi,
    pubmedUrl: `https://pubmed.ncbi.nlm.nih.gov/${s.uid}/`,
    abstract: null,
    meshTerms: [],
  };
}

// ---------- tools ----------

function intOrNull(v, name) {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  if (!Number.isInteger(n)) throw new ToolError(`${name} must be an integer year`);
  return n;
}

async function pubmedSearch(args) {
  const query = typeof args.query === "string" ? args.query.trim() : "";
  if (!query) throw new ToolError("query is required");
  const maxResults = Math.min(Math.max(intOrNull(args.maxResults, "maxResults") ?? 5, 1), MAX_FETCH);
  const sort = args.sort ?? "relevance";
  if (!["relevance", "pub_date"].includes(sort)) throw new ToolError('sort must be "relevance" or "pub_date"');
  const minYear = intOrNull(args.minYear, "minYear");
  const maxYear = intOrNull(args.maxYear, "maxYear");

  const params = { term: query, retmax: String(maxResults), sort };
  if (minYear !== null || maxYear !== null) {
    params.datetype = "pdat";
    params.mindate = String(minYear ?? 1800);
    params.maxdate = String(maxYear ?? new Date().getFullYear() + 1);
  }
  const search = await eutilsJson("esearch.fcgi", params);
  const r = search.esearchresult ?? {};
  if (r.ERROR) throw new ToolError(`PubMed search error: ${r.ERROR}`);
  const ids = r.idlist ?? [];
  let articles = [];
  if (ids.length) {
    const sum = await eutilsJson("esummary.fcgi", { id: ids.join(","), version: "2.0" });
    const result = sum.result ?? {};
    articles = (result.uids ?? ids).map((id) => result[id]).filter((s) => s && !s.error).map(summaryToArticle);
  }
  return {
    query,
    translatedQuery: r.querytranslation ?? null,
    totalCount: Number(r.count ?? 0),
    sort,
    articles,
  };
}

async function pubmedGetArticles(args) {
  const raw = Array.isArray(args.pmids) ? args.pmids : typeof args.pmids === "string" ? args.pmids.split(/[,\s]+/) : [];
  const pmids = [...new Set(raw.map((p) => String(p).trim()).filter(Boolean))];
  if (!pmids.length) throw new ToolError("pmids must be a non-empty array of PubMed IDs");
  if (pmids.length > MAX_FETCH) throw new ToolError(`at most ${MAX_FETCH} PMIDs per call`);
  const bad = pmids.filter((p) => !/^\d+$/.test(p));
  if (bad.length) throw new ToolError(`invalid PMID(s): ${bad.join(", ")}`);

  const xml = await eutils("efetch.fcgi", { id: pmids.join(","), retmode: "xml" });
  if (/^s*{/.test(xml)) throw new ToolError(`NCBI efetch error: ${xml.slice(0, 200)}`);
  const found = parsePubmedXml(xml);
  const byId = new Map(found.map((a) => [a.pmid, a]));
  return {
    articles: pmids.map((p) => byId.get(p)).filter(Boolean),
    notFound: pmids.filter((p) => !byId.has(p)),
  };
}

const ARTICLE_PROPS = {
  pmid: { type: "string" },
  title: { type: ["string", "null"] },
  authors: { type: "array", items: { type: "string" } },
  journal: { type: ["string", "null"] },
  pubDate: { type: ["string", "null"] },
  doi: { type: ["string", "null"] },
  pubmedUrl: { type: "string" },
  abstract: { type: ["string", "null"], description: "Full abstract text (structured sections prefixed with their label). null in search summaries." },
  meshTerms: { type: "array", items: { type: "string" }, description: "MeSH descriptor names. Empty in search summaries." },
};

const TOOLS = [
  {
    name: "pubmed_search",
    description: "Search PubMed (NCBI E-utilities esearch + esummary). Returns total hit count and normalized PubMedArticle summaries (pmid, title, authors, journal, pubDate, doi, pubmedUrl). Abstracts are not included; call pubmed_get_articles for abstracts and MeSH terms.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: 'PubMed query, e.g. "atlas C1 vertebra biomechanics" or "cervical spine[MeSH] AND manipulation".' },
        maxResults: { type: "integer", minimum: 1, maximum: MAX_FETCH, default: 5 },
        sort: { type: "string", enum: ["relevance", "pub_date"], default: "relevance" },
        minYear: { type: "integer", description: "Earliest publication year (inclusive)." },
        maxYear: { type: "integer", description: "Latest publication year (inclusive)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        translatedQuery: { type: ["string", "null"] },
        totalCount: { type: "integer" },
        sort: { type: "string" },
        articles: { type: "array", items: { type: "object", properties: ARTICLE_PROPS } },
      },
    },
    handler: pubmedSearch,
  },
  {
    name: "pubmed_get_articles",
    description: "Fetch full PubMed records by PMID (NCBI efetch XML): exact abstract text, DOI, MeSH terms, authors, journal, publication date, and PubMed URL. Use to verify claims and cite sources.",
    inputSchema: {
      type: "object",
      properties: {
        pmids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_FETCH, description: 'PubMed IDs, e.g. ["43235329"].' },
      },
      required: ["pmids"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        articles: { type: "array", items: { type: "object", properties: ARTICLE_PROPS } },
        notFound: { type: "array", items: { type: "string" } },
      },
    },
    handler: pubmedGetArticles,
  },
];

// ---------- JSON-RPC 2.0 over newline-delimited stdio ----------

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const replyError = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

async function handle(msg) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  switch (method) {
    case "initialize": {
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
      return reply(id, { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: { name: SERVER_NAME, version: SERVER_VERSION } });
    }
    case "notifications/initialized":
    case "notifications/cancelled":
      return;
    case "ping":
      return isNotification ? undefined : reply(id, {});
    case "tools/list":
      return reply(id, { tools: TOOLS.map(({ name, description, inputSchema, outputSchema }) => ({ name, description, inputSchema, outputSchema })) });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === params?.name);
      if (!tool) return replyError(id, -32602, `Unknown tool: ${params?.name}`);
      try {
        const result = await tool.handler(params?.arguments || {});
        return reply(id, { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: result, isError: false });
      } catch (e) {
        const text = e instanceof ToolError ? e.message : `${params?.name} error: ${e?.message || e}`;
        log(text);
        return reply(id, { content: [{ type: "text", text }], isError: true });
      }
    }
    default:
      if (isNotification) return;
      return replyError(id, -32601, `Method not found: ${method}`);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return replyError(null, -32700, "Parse error"); }
  Promise.resolve(handle(msg)).catch((e) => { if (msg.id != null) replyError(msg.id, -32603, String(e?.message || e)); });
});
rl.on("close", () => process.exit(0));

export { parsePubmedXml };
