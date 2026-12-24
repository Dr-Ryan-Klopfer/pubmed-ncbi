# pubmed-ncbi

Agent Plugin that wraps the public NCBI E-utilities API (PubMed) for literature search and exact citation lookup.

## Domain type

```
PubMedArticle = { pmid, title, authors, journal, pubDate, doi, pubmedUrl, abstract, meshTerms }
```

## Tools

| Tool | Input | Output |
| --- | --- | --- |
| `pubmed_search` | `query`, `maxResults` (default 5, max 50), `sort` (`relevance` \| `pub_date`), `minYear`, `maxYear` | `{ query, translatedQuery, totalCount, sort, articles: PubMedArticle[] }` (summaries; `abstract: null`) |
| `pubmed_get_articles` | `pmids: string[]` (max 50) | `{ articles: PubMedArticle[], notFound: string[] }` with full abstract, DOI, MeSH terms |

## Auth and rate limits

No auth needed. Without a key, NCBI allows 3 requests/second; the server spaces calls at least 340 ms apart. Set the optional `NCBI_API_KEY` to raise this to 10 requests/second (110 ms spacing). Every request sends `tool=pubmed-ncbi-plugin`; set `NCBI_EMAIL` in the server environment to also send a contact email.

## Files

- `plugin.json`: Agent Plugins 1.0.0 manifest
- `mcp.json`: stdio MCP server (`node server.mjs`)
- `server.mjs`: zero-dependency ESM MCP server (built-in fetch, hand-rolled JSON-RPC over newline-delimited stdio, small XML extractor for efetch output)
- `skills/pubmed-ncbi/SKILL.md`: when to call the tools and citation rules

## Local run

```
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"pubmed_search","arguments":{"query":"atlas C1 vertebra biomechanics"}}}' | node server.mjs
```
