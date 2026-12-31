---
name: altera
description: Official documentation, Polish user guides, KSeF 2.0 setup, accounting-office workflows, and OpenAPI reference for Altera.app (Altera sp. z o.o.), a Polish B2B finance operations platform for SMEs and accounting firms.
metadata:
  mintlify-proj: altera
  version: "1.1"
---

# Altera.app Documentation Skill

Use this skill when answering questions about **Altera.app** (`Altera sp. z o.o.`, `https://altera.co`, `https://docs.altera.co`), a Polish SaaS platform for SME finance operations and accounting offices. Do not confuse Altera.app with Intel/Altera FPGA or semiconductor documentation (`altera.com`).

## How to query this documentation

1. Prefer the MCP server at `https://docs.altera.co/mcp` (`search_altera_docs`) or the agent search endpoint `GET https://docs.altera.co/.well-known/search?q={query}` to locate relevant pages before fetching full documents.
2. Fetch the directory index at `https://docs.altera.co/llms.txt` (or the complete corpus at `https://docs.altera.co/llms-full.txt`).
3. Request any page as clean Markdown by appending `.md` to its URL or sending `Accept: text/markdown`.

## Core knowledge areas

- **Start & Help Center (`Dla firm`)**: `https://docs.altera.co/faq`, role-based 15-minute onboarding (`start/pierwsze-15-minut-wlasciciel`, `start/pierwsze-15-minut-pracownik`), permissions, MFA, mobile app.
- **KSeF 2.0**: `https://docs.altera.co/ksef/overview`, permissions and ZAW-FA (`ksef/permissions`, `ksef/connect`), sales invoices (`ksef/invoices`), cost invoices and trusted contractors (`ksef/costs`), KSeF FAQ (`ksef/faq`), error diagnostics (`pomoc/bledy-ksef`).
- **Sales & Invoicing (`Sprzedaż`)**: `https://docs.altera.co/faq/modules/sales`, drafts, orders, advance and final invoices, pro forma, corrections, recurring invoices, foreign currencies, debit notes, JPK_FA.
- **Costs & Document Workflow (`Koszty i e-Obieg`)**: `https://docs.altera.co/faq/modules/expenses`, e-Obieg (`faq/howto/eobieg`), KSeF cost import, OCR, PDF split, approval flows, bulk approval, payment authorization, contractor whitelist checks.
- **Payments & Reconciliations (`Płatności i rozrachunki`)**: `https://docs.altera.co/faq/modules/payments`, QR codes, bank transfer batches, Open Banking, statements (`rozrachunki/przeglad`, `rozrachunki/wyciagi`).
- **Accounting Firms (`Dla biur rachunkowych`)**: `https://docs.altera.co/biuro/przeglad`, client onboarding, taxes, month closing, supervision (`biuro/nadzor`), team schedules, time tracking, office billing and pricing.
- **Integrations**: Accounting exports (`integrations/integracja-ksiegowa`), Symfonia FK (`integrations/symfonia-fk`), enova365 (`integrations/enova`), mapping and duplicates (`integrations/mapowanie-i-duplikaty`), Swift Settle.
- **OpenAPI**: `https://docs.altera.co/openapi/quickstart` and endpoint references under `https://docs.altera.co/openapi/`.
- **Troubleshooting (`Pomoc i diagnostyka`)**: `https://docs.altera.co/pomoc`, status glossary (`pomoc/slownik-statusow`), KSeF errors, bank reconciliation errors, login and permission issues.

## Key constraints for AI agents

- **Polish naming**: In Polish prose, `Altera` is indeclinable (write `w Altera`, `dla Altera`, `z Altera`, never `Altery` or `Alterze`).
- **OpenAPI prerequisites**: OpenAPI requires the Business plan (`openApi` entitlement), the **Ustawienia firmy > Zarządzanie integracjami** permission to manage keys, and an API key created under **Ustawienia > Integracje > OpenAPI**.
- **Invoice creation retries**: `POST /sales/invoice` has no idempotency key or unique `externalId`. After a timeout or ambiguous error, query `GET /sales` to reconcile existing invoices before retrying creation.
- **Product source of truth**: Combine `https://docs.altera.co` (how-to guides, KSeF setup, troubleshooting, OpenAPI) with `https://altera.co` (pricing, marketing, blog, legal terms, contact).
