# Chat fonts

Copied unchanged from these npm packages:

| File | Package | Path in the package |
|---|---|---|
| `ibm-plex-sans-*-wght-{normal,italic}.woff2` | @fontsource-variable/ibm-plex-sans 6.0.2 | `files/` |
| `ibm-plex-mono-latin-{400,500,600}-normal.woff2`, `ibm-plex-mono-latin-400-italic.woff2` | @fontsource/ibm-plex-mono 5.3.2 | `files/` |

`chat/src/styles/fonts.css` declares them, with the character ranges of the package's `wght.css` and `wght-italic.css`.

Licenses: `ibm-plex-sans-OFL.txt` (@fontsource-variable/ibm-plex-sans `LICENSE`), `ibm-plex-mono-OFL.txt`
(@fontsource/ibm-plex-mono `LICENSE`), both SIL Open Font License 1.1. The main site's `/fonts/` files hold fewer characters and
styles of these faces (IBM Plex Sans in Latin without italic, IBM Plex Mono's Latin1 split without 600 or italic), so they are
not reused.
