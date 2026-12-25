# Next Release Notes

## Changes

- Support Windows: search, the daemon, native commands, saves, installation, and updates.
- Breaking: install as an npm package. `install.sh`, `uninstall.sh`, checksum-only verification, and managed install metadata are gone, and versions before 0.3.0 must be reinstalled once.
- Add `optsidian-mcp register` and `optsidian-mcp unregister`.
- Honour `vault=<name>` in every position for native commands. It used to be ignored after the command, which then ran on the active vault.
- Refuse to save over a note that changed while it was being edited, replace copied files atomically, and refuse to copy a folder that holds links, which could bring in files from outside the vault.
- Never run scripts, native modules, or programs such as `gh` and `git` found in the working directory.
- Turn vector search off by default: its engine is not publicly available, yet indexing still downloaded a 2 GB model. The package now has no dependencies. `OPTSIDIAN_SEARCH_EMBEDDING_PROVIDER=local-onnx` turns it on.
- Use DirectML for embeddings on Windows, and update the vector engine to coral-needle v0.3.0, which fixes wrong similarities on Windows.
- Refuse to edit notes that are not UTF-8 instead of corrupting them, and apply patches and multi-line replacements to CRLF notes.
- Check a whole patch before writing: a patch that cannot apply no longer leaves its earlier changes behind.
- Start the search daemon from the home directory, so Windows can rename or delete the folder it was started in.
- Stop waiting on an unreachable GitHub: the update check time limit now covers connecting.
- Add repeat-run summaries and JSON failure reports to `search:eval` for search tuning.
- Add schema v2 failure classifications to `search:eval --failure-report`, including report/run summaries by failure kind and task.
- Improve ranking by keeping weak ngram-only metadata coverage in the base bucket, ignoring weak English function words for metadata coverage, and using a gated body evidence signal for long Latin queries.
- Document no-ngram as the standard search-quality regression target for new qrels-based search evaluation.
- Replace the old KLUE/SciFact eval generators with a `search:eval:ir-vault` generator backed by `uv run --with ir_datasets`, support full-corpus Obsidian vault regeneration, document qrels-based dataset replacement rules, and extend `search:eval` summaries with qrels Precision@k, MAP, and nDCG@10.
- Preserve source dataset id directory hierarchy under `IR/`, add balanced `smoke`, stratified `dev`, and `full` IR fixture presets, make quality eval default to fast multicore score-only runs unless `--measure-speed` is requested, and always render warmup/query progress unless `--no-progress` is passed.
- Add a single `search:eval --workers=<n>` control that aligns eval concurrency with daemon search-execution workers while leaving analyzer worker pools at 1 by default.
- Make `search:eval` pin the warm snapshot from `LoadVault` directly so eval startup no longer depends on a short post-warmup daemon `Status` deadline.
- Add dynamic body/snippet index budgets for long notes, including opt-in long-document stress tests, Hangul retrieval fallback, and bytes-aware lifecycle deadlines.
- Split `search:eval` into quality and index benchmark modes while keeping a single script entrypoint and opt-in slow tests.

<!--
This file is not the release archive. GitHub Releases are the archive.
During release, read this file, verify it against the git history since the
previous tag, write the GitHub Release body manually, and clear this file in a
follow-up commit after the release is published and verified.
-->
