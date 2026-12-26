# Next Release Notes

Write source material for the next GitHub Release here.

<!--
This file is not the release archive. GitHub Releases are the archive.
During release, read this file, verify it against the git history since the
previous tag, write the GitHub Release body manually, and clear this file in a
follow-up commit after the release is published and verified.
-->

- Searching a vault with Korean notes is much faster, and the first search after a note is saved no longer rebuilds the ranking statistics of the whole vault.
- A note that changed is analysed again alone; the rest of the index is reused.
- An interrupted first index continues where it stopped, and searches keep answering from the previous index while a new one is built.
- The index has a new, smaller format. It is built again once after the update.
