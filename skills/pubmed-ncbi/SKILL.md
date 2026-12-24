---
name: pubmed-ncbi
description: Find and cite peer-reviewed PubMed literature (anatomy, spine, biomechanics) with exact abstracts, numbers, authors, journals, PMIDs, and DOIs for fact-checking patient-education content.
---

# PubMed / NCBI literature lookup

Use this skill when a claim about anatomy, spine, biomechanics, or clinical outcomes needs a peer-reviewed source, or when asked for papers, citations, abstracts, or DOIs.

## Tools

- `pubmed_search`: `{ query, maxResults?=5, sort?="relevance"|"pub_date", minYear?, maxYear? }`. Returns `{ query, translatedQuery, totalCount, sort, articles }`. Each article is a `PubMedArticle` summary (`abstract` is null, `meshTerms` is empty).
- `pubmed_get_articles`: `{ pmids: string[] }`. Returns `{ articles: PubMedArticle[], notFound: string[] }` with the full `abstract`, `doi`, and `meshTerms`.

`PubMedArticle = { pmid, title, authors, journal, pubDate, doi, pubmedUrl, abstract, meshTerms }`

## Workflow

1. Search with `pubmed_search`. Use PubMed syntax when it helps: `atlas[Title/Abstract] AND biomechanics`, `"cervical vertebrae"[MeSH]`, `review[Publication Type]`.
2. Pick the relevant PMIDs and call `pubmed_get_articles` to read the abstract before citing anything.
3. Cite every claim as: Author(s). Title. Journal. Year. PMID: xxxxxxxx. DOI: 10.xxxx/... (`pubmedUrl`).

## Citation rules (strict)

- Quote numbers, percentages, sample sizes, and conclusions only as they appear in the returned abstract or record. Never round, extrapolate, or fill gaps from memory.
- If the abstract does not state a figure, say the abstract does not report it. Do not invent it.
- Always include the PMID, plus the DOI when the record has one. If `doi` is null, cite the PMID and PubMed URL only.
- If a search returns nothing relevant, say so. Do not substitute an unverified reference.
- Prefer human studies and reviews for patient education; note when evidence comes from cadaver, animal, or finite-element models (check `meshTerms` and the abstract).
