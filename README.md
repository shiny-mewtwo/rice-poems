# Rice Poems

A collection of family rice poems, with search and statistics.

Published at https://rice.michaelsparre.com with GitHub Pages.

```sh
npm ci
npm run build
node --test archive.test.js
npm run dev
```

The build converts `rice-poem.md` and the accompanying images into `dist/`.
Both `/stats/` and `/stats.html` serve the statistics page.

Use one line per verse and a blank line between stanzas. The site preserves
line breaks even without Markdown's two trailing spaces. Separate entries with
`---` and end each with a signature like `— Author *(got the almond)*`.
Put a year’s italic location directly below its heading. Reserve a standalone
opening paragraph in bold or italics for a title or note. For an illustration,
use a separate Markdown image paragraph with descriptive alt text.
