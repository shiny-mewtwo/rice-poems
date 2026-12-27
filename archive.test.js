const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { marked } = require('marked');
const { decodeHTMLStrict } = require('entities');
const { parseArchive } = require('./build');

const { poems, authors } = require('./dist/poems.json');
const stats = require('./dist/stats.json');
const html = fs.readFileSync('dist/index.html', 'utf8');
const source = fs.readFileSync('rice-poem.md', 'utf8');

function poem(year, author) {
  const entry = poems.find(p => p.year === year && p.author === author);
  assert.ok(entry, `Missing ${author} in ${year}`);
  return entry;
}

function signedEntries(markdown) {
  return markdown.split(/^---[ \t]*$/m).slice(1)
    .map(block => block.trim().split('\n').at(-1))
    .filter(line => line.startsWith('— '));
}

test('verse dashes, names and quoted descriptions survive Markdown rendering', () => {
  const fixture = `# Poems

---

## 1996

![Card reading "Nice & Rice" &amp; &quot;More&quot;](./card.jpg)

— Bracing for winter.
One more line.

— Élodie O'Brien &amp; Ana`;
  const { html, data } = parseArchive(fixture);
  assert.deepEqual(signedEntries(fixture), ["— Élodie O'Brien &amp; Ana"]);
  assert.equal(data.poems[0].author, "Élodie O'Brien & Ana");
  assert.match(data.poems[0].text, /^— Bracing/);
  assert.equal(data.poems[0].image.alt, 'Card reading "Nice & Rice" & "More"');
  assert.ok(html.includes('alt="Card reading &quot;Nice &amp; Rice&quot; &amp; &quot;More&quot;"'));
  assert.ok(html.includes('— Élodie O&#39;Brien'));
  assert.throws(() => parseArchive(fixture.split("— Élodie")[0]), /Missing year or signature/);
});

test('historical entries stay separate even if a divider disappears', () => {
  // Independent of the parser and the number of dividers in the Markdown.
  const counts = {
    1997: 13, 1998: 9, 1999: 11, 2000: 11,
    2004: 13, 2005: 10, 2006: 14, 2007: 6, 2008: 11, 2009: 13,
    2010: 11, 2011: 10, 2012: 11, 2013: 11, 2014: 10, 2015: 10,
    2016: 13, 2017: 12, 2018: 16, 2019: 10, 2020: 6, 2021: 12,
    2022: 9, 2023: 10, 2024: 13, 2025: 9, 2026: 11
  };
  for (const [year, count] of Object.entries(counts)) {
    assert.equal(poems.filter(p => p.year === Number(year)).length, count, year);
  }
});

test('every signed entry has one matching search result and destination', () => {
  const signatures = signedEntries(source);
  assert.deepEqual(poems.map(p => p.author), signatures.map(line =>
    decodeHTMLStrict(line.slice(2).replace(/ \*\(.*\)\*$/, '').replaceAll('\\+', '+'))));
  const anchors = [...html.matchAll(/id="poem-([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(anchors, poems.map(p => p.id));
  assert.equal(new Set(anchors).size, anchors.length);
  for (const [i, entry] of poems.entries()) {
    const section = html.split(`id="poem-${entry.id}"`)[1].split('<hr>')[0];
    assert.ok(section.includes('<p>' + marked.parseInline(signatures[i]) + '</p>'), entry.id);
    if (entry.image) {
      assert.ok(section.includes(entry.image.src), entry.id);
      assert.ok(fs.existsSync('dist/' + entry.image.src));
    }
    assert.doesNotMatch(entry.text, /<img|\\[+-]|\*/);
  }
  assert.equal(stats.summary.totalPoems, signatures.length);
  assert.deepEqual(stats.poems.map(p => p.id), anchors);
  assert.equal(fs.readFileSync('dist/stats/index.html', 'utf8'), fs.readFileSync('dist/stats.html', 'utf8'));
});

test('illustrations are indexed separately from verse and keep their credits', () => {
  const joint = poem(2023, 'Sierra + Bailey');
  assert.match(joint.image.alt, /Rice Influences Everything/);
  assert.equal(joint.text, '');
  assert.ok(authors.includes('Jill & Eliza'));
  assert.match(poem(2024, 'Sierra').text, /^When skies/);
  assert.equal(stats.poems.find(p => p.id === joint.id).wordCount, 0);
  assert.ok(stats.summary.shortestPoem.wordCount > 0);
});

test('only bylines award almonds, including notes with locations', () => {
  assert.deepEqual(poems.filter(p => p.year === 2011 && p.gotAlmond).map(p => p.author), ['Charlie', 'Tomi']);
  assert.deepEqual(poems.filter(p => p.year === 2014 && p.gotAlmond).map(p => p.author), ['Paul', 'Jana']);
  assert.equal(poem(2018, 'Charlie').gotAlmond, false);
  assert.equal(stats.poems.filter(p => p.year <= 2026 && p.gotAlmond).length, 23);
});

test('preserve verse, emphasis, stanza breaks and lines without trailing spaces', () => {
  assert.match(poem(2024, 'Peggy').text, /\n— bracing for the New Year\./);
  assert.match(poem(2004, 'Jana').text, /\nOh What a Night\n/);
  assert.ok(poems.filter(p => p.year === 2004).every(p => p.location === null));
  assert.match(poem(2008, 'Maja').text, /Running \+ Studying/);
  assert.match(html, /<span class="line">The guy who <em>used<\/em> to be a bore\.<\/span>/);
  assert.match(html, /common hue<\/span>\s*<span class="line">And hopefully/);
  assert.match(html, /Silly Tilly,<\/span>\s*<span class="line">Miss Tilly/);
  assert.match(html, /Celebrating 2023<\/span>\s*<span class="line">With my lovely/);
  assert.match(html, /Christmas<\/strong><\/span>\s*<span class="line"><em>With apologies/);
});
