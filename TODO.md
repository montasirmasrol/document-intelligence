# TODO

## Done

- Applied pending database migrations; `/api/health` and `/api/ready` return success.
- Verified the live CSV upload/worker workflow, extraction, progress reporting, correction, finding resolution, reprocessing, and hybrid search.
- Verified PNG and TIFF OCR, including extraction from the configured local English language cache.
- Removed all temporary smoke-test documents and files.
- `npm test`: **PASS** (9 files, 34 tests).
- `npm run typecheck`: **PASS**.
- `npm run lint`: **PASS**.
- `npm run build`: **PASS** (13 routes).
- `npm run eval`: **PASS** (100% field accuracy, valid-document success, and corrupt-input catch rate).

## Your action

- **Revoke and rotate the OpenAI API key that was previously placed in `LLM_PROVIDER`.** A worker diagnostic printed that value during the smoke test. I removed it from local `.env`, set `LLM_PROVIDER=mock`, and left `OPENAI_API_KEY` blank. Add the replacement key only after rotating it.
- Create the initial Git commit; all project files are currently untracked. `.env`, the OCR cache, and generated data are excluded by `.gitignore`.
