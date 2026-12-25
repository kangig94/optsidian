# Next Release Notes

Write source material for the next GitHub Release here.

- Build indexes in about 40% less CPU time than 0.3.1, with identical contents.
- Search an indexed vault several times faster: the index manifest is no longer read and hashed again for every search, and the ranking bounds after a daemon start or a saved note are computed in one pass.

<!--
This file is not the release archive. GitHub Releases are the archive.
During release, read this file, verify it against the git history since the
previous tag, write the GitHub Release body manually, and clear this file in a
follow-up commit after the release is published and verified.
-->
