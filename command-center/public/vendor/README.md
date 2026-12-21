# Marked

`marked.esm.js` is the unmodified browser ESM file from `marked@18.4.2` (MIT,
see `marked.LICENSE`). It ships with the static site for offline deployment.
Only the lexer is used. The site does not use Marked's HTML output.

To reproduce, run `npm pack marked@18.4.2 --ignore-scripts` in a temporary
directory and extract `package/lib/marked.esm.js` and `package/LICENSE`.
The JavaScript SHA-256 is `04084ba8bdd3c68a4aa98b15159f931efa5177cfc2347e9924eda880c174fe8f`.
