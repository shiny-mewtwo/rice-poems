const fs = require('fs');
const path = require('path');
const http = require('http');
const { marked } = require('marked');
const { decodeHTMLStrict } = require('entities');

// Custom renderer to add IDs to headings for anchor links
const renderer = new marked.Renderer();
renderer.heading = function({ tokens, depth }) {
  const text = this.parser.parseInline(tokens);
  // Create slug from text (lowercase, replace spaces with hyphens)
  const slug = text.toLowerCase().replace(/[^\w]+/g, '-').replace(/^-|-$/g, '');
  return `<h${depth} id="${slug}">${text}</h${depth}>\n`;
};

function escapeHtml(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

// Marked 15 inserts the alt text verbatim. Escape the plain description once
// and let its renderer handle the URL and optional title.
renderer.image = function(token) {
  return marked.Renderer.prototype.image.call(this, {
    ...token, tokens: undefined, text: escapeHtml(plainText(token.tokens))
  });
};

marked.use({ renderer });

function plainText(tokens) {
  return tokens.map(token => {
    if (token.tokens) return plainText(token.tokens);
    // Only normal Markdown text resolves character references. Code and
    // backslash escapes already represent literal text.
    return token.type === 'text' ? decodeHTMLStrict(token.text) : token.text;
  }).join('');
}

// Render and index the same signed entry, regardless of whether its first
// paragraph is a title, illustration or verse.
function parseArchive(markdown) {
  const poems = [];
  const years = [];
  const html = [];
  const blocks = markdown.replace(/\r\n/g, '\n').split(/^---[ \t]*$/m);
  html.push(marked.parse(blocks.shift()));
  let year, location, index;
  for (const block of blocks) {
    let entry = block.trim();
    if (!entry) continue;
    if (entry.startsWith('## Almond Winners')) {
      html.push(marked.parse(entry));
      continue;
    }

    let heading = '';
    const header = entry.match(/^## (\d{4})[ \t]*\n(?:\*([^*\n]+)\*[ \t]*\n)?/);
    if (header) {
      year = Number(header[1]);
      years.push(year);
      index = 0;
      location = header[2] || null;
      const note = location ? ' <span class="year-location">' + marked.parseInline(location) + '</span>' : '';
      heading = `<h2 id="${year}">${year}${note}</h2>\n`;
      entry = entry.slice(header[0].length).trim();
    }

    const id = `${year}-${++index}`;
    const lines = entry.split('\n');
    const signature = lines.pop();
    const byline = plainText(marked.Lexer.lexInline(signature)).match(/^— (.+?)(?: \(([^)]+)\))?$/);
    if (!year || !byline) throw new Error(`Missing year or signature for poem ${id}`);
    const [, author, annotation = ''] = byline;
    const gotAlmond = /^got (?:the|an) almond\b/i.test(annotation);

    let title = null;
    let image;
    const verse = [];
    const paragraphs = lines.join('\n').trim().split(/\n(?:[ \t]*\n)+/);
    const body = paragraphs.map((paragraph, i) => {
      // Only the opening paragraph can be a title or a note. Italicized
      // lines within a stanza are part of the verse.
      const rows = paragraph.split('\n').map(line => marked.Lexer.lexInline(line.trim()));
      const intro = i === 0 && rows.every(tokens =>
        tokens.length === 1 && ['strong', 'em'].includes(tokens[0].type));
      const stanza = [];
      const rendered = rows.map(tokens => {
        const first = tokens[0];
        if (tokens.length === 1 && first.type === 'image') {
          image = { src: first.href, alt: plainText(first.tokens) };
          return marked.Parser.parseInline(tokens);
        }
        if (intro && first.type === 'strong') title = plainText(tokens);
        if (!intro) stanza.push(plainText(tokens));
        return `<span class="line">${marked.Parser.parseInline(tokens)}</span>`;
      });
      if (stanza.length) verse.push(stanza.join('\n'));
      return `<p>${rendered.join('\n')}</p>`;
    });
    const text = verse.join('\n\n');
    if (!text && !image) throw new Error(`Empty poem ${id}`);
    poems.push({ id, year, location, author, title, text, image, gotAlmond });
    html.push(heading + `<span id="poem-${id}" class="poem-anchor"></span>\n` +
      body.join('\n') + `\n<p>${marked.parseInline(signature)}</p>`);
  }

  const authors = [...new Set(poems.map(p => p.author))].sort();
  return {
    html: html.join('\n<hr>\n'),
    data: { poems, authors, years: years.sort((a, b) => a - b) }
  };
}

const distDir = path.join(__dirname, 'dist');
const srcDir = __dirname;
const watchMode = process.argv.includes('--watch');
const PORT = 3000;
const LIVERELOAD_PORT = 35729;

// Common stop words to exclude from word frequency
const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of', 'with',
  'is', 'it', 'as', 'be', 'are', 'was', 'were', 'been', 'being', 'have', 'has', 'had',
  'do', 'does', 'did', 'will', 'would', 'could', 'should', 'may', 'might', 'must',
  'i', 'me', 'my', 'we', 'our', 'you', 'your', 'he', 'him', 'his', 'she', 'her',
  'they', 'them', 'their', 'this', 'that', 'these', 'those', 'what', 'which', 'who',
  'all', 'so', 'not', 'no', 'if', 'then', 'than', 'too', 'very', 'just', 'about',
  'up', 'out', 'from', 'by', 'into', 'through', 'during', 'before', 'after', 'above',
  's', 't', 've', 'll', 'd', 'm', 're', 'can', 'now', 'here', 'there', 'when', 'where',
  'how', 'why', 'some', 'any', 'each', 'every', 'one', 'two', 'more', 'other', 'only',
  'get', 'got', 'us', 'am', 'oh', 'its', 'like', 'well', 'also', 'back', 'let', 'yet'
]);

// Compute comprehensive statistics from poems data
function computeStats(poemsData) {
  const { poems, authors, years } = poemsData;

  // Summary stats
  const totalPoems = poems.length;
  const totalAuthors = authors.length;
  const totalYears = years.length;
  const almondWinners = poems.filter(p => p.gotAlmond);
  const totalAlmonds = almondWinners.length;

  // Word counts for each poem
  const poemsWithWordCount = poems.map(p => ({
    ...p,
    wordCount: p.text.split(/\s+/).filter(w => w.length > 0).length
  }));

  const totalWords = poemsWithWordCount.reduce((sum, p) => sum + p.wordCount, 0);
  const avgWordsPerPoem = Math.round(totalWords / totalPoems);
  const avgPoemsPerYear = (totalPoems / totalYears).toFixed(1);

  // Longest and shortest poems
  const sortedByLength = poemsWithWordCount.filter(p => p.text).sort((a, b) => b.wordCount - a.wordCount);
  const longestPoem = sortedByLength[0];
  const shortestPoem = sortedByLength[sortedByLength.length - 1];

  // Timeline data
  const poemsByYear = {};
  years.forEach(y => poemsByYear[y] = []);
  poems.forEach(p => poemsByYear[p.year].push(p));

  let cumulative = 0;
  const byYear = years.map(year => {
    const yearPoems = poemsByYear[year];
    cumulative += yearPoems.length;
    const yearAuthors = [...new Set(yearPoems.map(p => p.author))];
    return {
      year,
      count: yearPoems.length,
      cumulative,
      authors: yearAuthors.length
    };
  });

  // Gap years
  const allYearsRange = [];
  for (let y = years[0]; y <= years[years.length - 1]; y++) {
    if (!years.includes(y)) allYearsRange.push(y);
  }

  // Author stats
  const authorStats = {};
  authors.forEach(a => {
    authorStats[a] = { poems: [], totalWords: 0, years: new Set(), almonds: 0 };
  });

  poemsWithWordCount.forEach(p => {
    authorStats[p.author].poems.push(p);
    authorStats[p.author].totalWords += p.wordCount;
    authorStats[p.author].years.add(p.year);
    if (p.gotAlmond) authorStats[p.author].almonds++;
  });

  const leaderboard = Object.entries(authorStats)
    .map(([author, stats]) => ({
      author,
      poemCount: stats.poems.length,
      totalWords: stats.totalWords,
      avgWords: Math.round(stats.totalWords / stats.poems.length),
      firstYear: Math.min(...stats.years),
      lastYear: Math.max(...stats.years),
      almonds: stats.almonds
    }))
    .sort((a, b) => b.poemCount - a.poemCount);

  // Participation matrix
  const participationMatrix = {};
  authors.forEach(a => {
    participationMatrix[a] = [...authorStats[a].years].sort((x, y) => x - y);
  });

  // Almond stats
  const almondWinnerStats = leaderboard
    .filter(a => a.almonds > 0)
    .map(a => ({
      author: a.author,
      wins: a.almonds,
      poems: a.poemCount,
      winRate: ((a.almonds / a.poemCount) * 100).toFixed(1)
    }))
    .sort((a, b) => b.wins - a.wins);

  // Drought calculations - find authors with most poems without winning
  const neverWonDroughts = leaderboard
    .filter(({ author }) => authorStats[author].almonds === 0)
    .map(({ author }) => {
      const authorPoems = authorStats[author].poems;
      const firstYear = Math.min(...authorPoems.map(p => p.year));
      const lastYear = Math.max(...authorPoems.map(p => p.year));
      return {
        author,
        poems: authorPoems.length,
        firstYear,
        lastYear
      };
    })
    .sort((a, b) => b.poems - a.poems);

  const longestDrought = neverWonDroughts[0] || null;

  // Content analysis - word frequency
  const wordCounts = {};
  poems.forEach(p => {
    const words = p.text.toLowerCase()
      .replace(/[^a-z\s']/g, '')
      .split(/\s+/)
      .filter(w => w.length > 2 && !STOP_WORDS.has(w));

    words.forEach(w => {
      wordCounts[w] = (wordCounts[w] || 0) + 1;
    });
  });

  const wordFrequency = Object.entries(wordCounts)
    .map(([word, count]) => ({ word, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 100);

  // Average length by year
  const avgLengthByYear = years.map(year => {
    const yearPoems = poemsWithWordCount.filter(p => p.year === year);
    const avgWords = Math.round(
      yearPoems.reduce((sum, p) => sum + p.wordCount, 0) / yearPoems.length
    );
    return { year, avgWords };
  });

  // Rhyme analysis (simple suffix matching on line endings)
  const lineEndings = {};
  poems.forEach(p => {
    const lines = p.text.split('\n').filter(l => l.trim().length > 0);
    lines.forEach(line => {
      const words = line.trim().split(/\s+/);
      if (words.length > 0) {
        const lastWord = words[words.length - 1].toLowerCase().replace(/[^a-z]/g, '');
        if (lastWord.length >= 3) {
          const ending = lastWord.slice(-3);
          if (!lineEndings[ending]) lineEndings[ending] = [];
          if (!lineEndings[ending].includes(lastWord)) {
            lineEndings[ending].push(lastWord);
          }
        }
      }
    });
  });

  const rhymes = Object.entries(lineEndings)
    .filter(([_, examples]) => examples.length >= 3)
    .map(([ending, examples]) => ({
      ending,
      examples: examples.slice(0, 5),
      count: examples.length
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 20);

  return {
    summary: {
      totalPoems,
      totalAuthors,
      totalYears,
      totalAlmonds,
      avgPoemsPerYear: parseFloat(avgPoemsPerYear),
      avgWordsPerPoem,
      longestPoem: {
        id: longestPoem.id,
        author: longestPoem.author,
        year: longestPoem.year,
        title: longestPoem.title,
        wordCount: longestPoem.wordCount
      },
      shortestPoem: {
        id: shortestPoem.id,
        author: shortestPoem.author,
        year: shortestPoem.year,
        title: shortestPoem.title,
        wordCount: shortestPoem.wordCount
      }
    },
    timeline: {
      byYear,
      yearRange: {
        first: years[0],
        last: years[years.length - 1],
        gap: allYearsRange
      }
    },
    authors: {
      leaderboard,
      participation: { matrix: participationMatrix }
    },
    almonds: {
      winners: almondWinnerStats,
      droughts: {
        longest: longestDrought
      }
    },
    content: {
      wordFrequency,
      avgLengthByYear,
      rhymes
    },
    // Include full poems for interactive features
    poems: poemsWithWordCount,
    years
  };
}

// Generate stats page HTML
function generateStatsPage(stats, watchMode) {
  const { summary, timeline, authors, almonds, content, poems, years } = stats;

  // Generate SVG bar chart for poems per year
  const barChartWidth = 700;
  const barChartHeight = 250;
  const barPadding = 2;
  const maxCount = Math.max(...timeline.byYear.map(y => y.count));
  const barWidth = Math.floor((barChartWidth - 80) / timeline.byYear.length) - barPadding;
  const chartStartX = 40;

  const barChartBars = timeline.byYear.map((y, i) => {
    const barHeight = (y.count / maxCount) * (barChartHeight - 60);
    const x = chartStartX + i * (barWidth + barPadding);
    const yPos = barChartHeight - 30 - barHeight;
    const yearLabel = String(y.year).slice(-2);
    return `
      <g class="bar-group" data-year="${y.year}" data-count="${y.count}">
        <rect x="${x}" y="${yPos}" width="${barWidth}" height="${barHeight}" class="bar"/>
        <text x="${x + barWidth / 2}" y="${barChartHeight - 10}" class="bar-label">${yearLabel}</text>
      </g>`;
  }).join('');

  // Y-axis labels for bar chart
  const yAxisLabels = [0, Math.round(maxCount / 2), maxCount].map((val, i) => {
    const y = barChartHeight - 30 - (val / maxCount) * (barChartHeight - 60);
    return `<text x="35" y="${y + 4}" class="y-label">${val}</text>`;
  }).join('');

  const barChartSvg = `
    <svg viewBox="0 0 ${barChartWidth} ${barChartHeight}" class="chart-bar">
      <g class="y-axis">${yAxisLabels}</g>
      <g class="bars">${barChartBars}</g>
    </svg>`;

  // Generate SVG line chart for cumulative poems
  const lineChartWidth = 700;
  const lineChartHeight = 200;
  const maxCumulative = timeline.byYear[timeline.byYear.length - 1].cumulative;
  const linePoints = timeline.byYear.map((y, i) => {
    const x = chartStartX + i * (barWidth + barPadding) + barWidth / 2;
    const yPos = lineChartHeight - 30 - (y.cumulative / maxCumulative) * (lineChartHeight - 50);
    return `${x},${yPos}`;
  }).join(' ');

  // Y-axis labels for line chart
  const lineYAxisLabels = [0, Math.round(maxCumulative / 2), maxCumulative].map((val, i) => {
    const y = lineChartHeight - 30 - (val / maxCumulative) * (lineChartHeight - 50);
    return `<text x="35" y="${y + 4}" class="y-label">${val}</text>`;
  }).join('');

  const lineChartSvg = `
    <svg viewBox="0 0 ${lineChartWidth} ${lineChartHeight}" class="chart-line">
      <g class="y-axis">${lineYAxisLabels}</g>
      <polyline points="${linePoints}" class="line"/>
      ${timeline.byYear.map((y, i) => {
        const x = chartStartX + i * (barWidth + barPadding) + barWidth / 2;
        const yPos = lineChartHeight - 30 - (y.cumulative / maxCumulative) * (lineChartHeight - 50);
        return `<circle cx="${x}" cy="${yPos}" r="3" class="dot" data-year="${y.year}" data-total="${y.cumulative}"/>`;
      }).join('')}
    </svg>`;

  // Generate author leaderboard horizontal bar chart
  const topAuthors = authors.leaderboard.slice(0, 15);
  const maxPoemCount = topAuthors[0].poemCount;
  const leaderboardHeight = topAuthors.length * 28 + 20;

  const leaderboardBars = topAuthors.map((a, i) => {
    const barWidth = (a.poemCount / maxPoemCount) * 400;
    const y = i * 28 + 10;
    return `
      <g class="leader-row" data-author="${escapeHtml(a.author)}">
        <text x="95" y="${y + 18}" class="leader-name">${escapeHtml(a.author)}</text>
        <rect x="100" y="${y + 5}" width="${barWidth}" height="20" class="leader-bar"/>
        <text x="${105 + barWidth}" y="${y + 18}" class="leader-count">${a.poemCount}</text>
      </g>`;
  }).join('');

  const leaderboardSvg = `
    <svg viewBox="0 0 600 ${leaderboardHeight}" class="chart-leaderboard">
      ${leaderboardBars}
    </svg>`;

  // Generate participation heatmap
  const sortedAuthors = [...authors.leaderboard].sort((a, b) => b.poemCount - a.poemCount).slice(0, 25);
  const heatmapCellSize = 16;
  const heatmapWidth = 120 + years.length * (heatmapCellSize + 2);
  const heatmapHeight = sortedAuthors.length * (heatmapCellSize + 4) + 40;

  const heatmapCells = sortedAuthors.map((author, rowIdx) => {
    const authorYears = new Set(authors.participation.matrix[author.author]);
    const cells = years.map((year, colIdx) => {
      const x = 120 + colIdx * (heatmapCellSize + 2);
      const y = 30 + rowIdx * (heatmapCellSize + 4);
      const active = authorYears.has(year);
      return `<rect x="${x}" y="${y}" width="${heatmapCellSize}" height="${heatmapCellSize}"
        class="heatmap-cell ${active ? 'active' : ''}"
        data-author="${escapeHtml(author.author)}" data-year="${year}"/>`;
    }).join('');

    return `
      <g class="heatmap-row">
        <text x="115" y="${38 + rowIdx * (heatmapCellSize + 4)}" class="heatmap-name">${escapeHtml(author.author)}</text>
        ${cells}
      </g>`;
  }).join('');

  // Year labels for heatmap (every year)
  const heatmapYearLabels = years
    .map((year, colIdx) => {
      const x = 120 + colIdx * (heatmapCellSize + 2) + heatmapCellSize / 2;
      return `<text x="${x}" y="20" class="heatmap-year">${String(year).slice(-2)}</text>`;
    }).join('');

  const heatmapSvg = `
    <svg viewBox="0 0 ${heatmapWidth} ${heatmapHeight}" class="chart-heatmap">
      <g class="year-labels">${heatmapYearLabels}</g>
      ${heatmapCells}
    </svg>`;

  // Generate word cloud as flowing tags (CSS-based, no overlap)
  const maxWordCount = content.wordFrequency[0].count;
  const words = content.wordFrequency.slice(0, 40);

  function getWordSize(count) {
    const ratio = count / maxWordCount;
    if (ratio > 0.7) return 'xl';
    if (ratio > 0.4) return 'lg';
    if (ratio > 0.2) return 'md';
    return 'sm';
  }

  const wordCloudHtml = `
    <div class="word-cloud">
      ${words.map(w => `<span class="cloud-tag cloud-tag--${getWordSize(w.count)}">${w.word}</span>`).join('')}
    </div>`;

  // Generate almond leaderboard
  const almondIcon = `<svg class="almond-icon" viewBox="0 0 16 16" width="14" height="14"><ellipse cx="8" cy="8" rx="4" ry="7" fill="#c4a574" stroke="#a08050" stroke-width="0.8"/><path d="M8 2 Q6 8 8 14" fill="none" stroke="#a08050" stroke-width="0.5" opacity="0.6"/></svg>`;
  const almondTableRows = almonds.winners.map((a, i) => {
    const almondIcons = Array(a.wins).fill(almondIcon).join('');
    return `
      <tr>
        <td class="rank">${i + 1}</td>
        <td class="author-cell">${escapeHtml(a.author)}</td>
        <td class="wins"><span class="almond-icons">${almondIcons}</span></td>
        <td class="rate">${a.winRate}%</td>
      </tr>`;
  }).join('');

  // Generate rhymes table
  const rhymesTableRows = content.rhymes.slice(0, 10).map(r => `
    <tr>
      <td class="ending">-${r.ending}</td>
      <td class="examples">${r.examples.join(', ')}</td>
      <td class="count">${r.count}</td>
    </tr>
  `).join('');

  // Author options for dropdowns
  const authorOptions = authors.leaderboard
    .map(a => `<option value="${escapeHtml(a.author)}">${escapeHtml(a.author)}</option>`)
    .join('');

  const liveReloadScript = watchMode ? `
    <script>
      (function() {
        const ws = new WebSocket('ws://localhost:35729');
        ws.onmessage = () => location.reload();
        ws.onclose = () => setTimeout(() => location.reload(), 1000);
      })();
    </script>` : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Rice Poems - Stats</title>
  <link rel="icon" href="/favicon.ico" sizes="32x32">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html { scroll-behavior: smooth; }

    body {
      font-family: Georgia, 'Times New Roman', serif;
      line-height: 1.6;
      color: #333;
      background: #fafafa;
      padding: 2rem 1rem;
    }

    .container {
      max-width: 800px;
      margin: 0 auto;
      background: #fff;
      padding: 2rem;
      box-shadow: 0 1px 3px rgba(0,0,0,0.1);
    }

    header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 2rem;
      padding-bottom: 1rem;
      border-bottom: 1px solid #eee;
    }

    header h1 {
      font-size: 2rem;
      font-weight: normal;
      color: #222;
    }

    .back-link {
      color: #666;
      text-decoration: none;
      font-size: 0.9rem;
    }

    .back-link:hover {
      color: #333;
      text-decoration: underline;
    }

    /* Hero stats */
    .hero-stats {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 1rem;
      margin-bottom: 2rem;
    }

    .stat-card {
      text-align: center;
      padding: 1.5rem 1rem;
      background: #f8f8f8;
      border-radius: 8px;
    }

    .stat-number {
      font-size: 2.5rem;
      font-weight: bold;
      color: #333;
      line-height: 1;
    }

    .stat-label {
      font-size: 0.85rem;
      color: #666;
      margin-top: 0.5rem;
    }

    /* Jump nav */
    .jump-nav {
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem;
      margin-bottom: 2rem;
      padding: 1rem;
      background: #f5f5f5;
      border-radius: 8px;
    }

    .jump-nav a {
      padding: 0.4rem 0.8rem;
      background: #fff;
      border: 1px solid #ddd;
      border-radius: 4px;
      text-decoration: none;
      color: #555;
      font-size: 0.85rem;
    }

    .jump-nav a:hover {
      background: #333;
      color: #fff;
      border-color: #333;
    }

    /* Section styling */
    section {
      margin-bottom: 3rem;
    }

    section h2 {
      font-size: 1.5rem;
      font-weight: normal;
      margin-bottom: 1.5rem;
      padding-bottom: 0.5rem;
      border-bottom: 1px solid #ddd;
      color: #444;
    }

    .subsection {
      margin-bottom: 2rem;
    }

    .subsection h3 {
      font-size: 1.1rem;
      font-weight: 500;
      margin-bottom: 1rem;
      color: #555;
    }

    /* Charts */
    .chart-container {
      overflow-x: auto;
      margin-bottom: 1.5rem;
    }

    .chart-bar, .chart-line, .chart-leaderboard, .chart-heatmap {
      width: 100%;
      max-width: 700px;
    }

    .chart-bar .bar {
      fill: #333;
      transition: fill 0.2s;
    }

    .chart-bar .bar:hover {
      fill: #555;
    }

    .chart-bar .bar-label {
      font-size: 9px;
      fill: #666;
      text-anchor: middle;
    }

    .chart-bar .y-label, .chart-line .y-label {
      font-size: 10px;
      fill: #888;
      text-anchor: end;
    }

    .chart-line .line {
      fill: none;
      stroke: #333;
      stroke-width: 2;
    }

    .chart-line .dot {
      fill: #333;
    }

    .chart-leaderboard .leader-name {
      font-size: 12px;
      fill: #333;
      text-anchor: end;
    }

    .chart-leaderboard .leader-bar {
      fill: #333;
    }

    .chart-leaderboard .leader-count {
      font-size: 11px;
      fill: #666;
    }

    .chart-heatmap .heatmap-name {
      font-size: 11px;
      fill: #333;
      text-anchor: end;
    }

    .chart-heatmap .heatmap-year {
      font-size: 9px;
      fill: #888;
      text-anchor: middle;
    }

    .chart-heatmap .heatmap-cell {
      fill: #eee;
      stroke: #fff;
      stroke-width: 1;
    }

    .chart-heatmap .heatmap-cell.active {
      fill: #333;
    }

    /* Word cloud tags */
    .word-cloud {
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem;
      justify-content: center;
      align-items: baseline;
      padding: 1rem;
    }

    .cloud-tag {
      color: #444;
      line-height: 1.2;
    }

    .cloud-tag--xl {
      font-size: 2rem;
      font-weight: 500;
      color: #222;
    }

    .cloud-tag--lg {
      font-size: 1.4rem;
      color: #333;
    }

    .cloud-tag--md {
      font-size: 1.1rem;
      color: #555;
    }

    .cloud-tag--sm {
      font-size: 0.9rem;
      color: #777;
    }

    /* Tables */
    table {
      width: 100%;
      border-collapse: collapse;
      margin-bottom: 1rem;
    }

    th, td {
      padding: 0.6rem 0.8rem;
      text-align: left;
      border-bottom: 1px solid #eee;
    }

    th {
      background: #f5f5f5;
      font-weight: 500;
      color: #555;
      font-size: 0.85rem;
    }

    td.rank {
      width: 40px;
      color: #888;
    }

    td.author-cell {
      font-weight: 500;
    }

    td.wins {
      white-space: nowrap;
    }

    .almond-icons {
      display: inline-flex;
      gap: 2px;
      margin-right: 0.4rem;
      vertical-align: middle;
    }

    .almond-icon {
      vertical-align: middle;
    }

    td.rate {
      color: #666;
    }

    td.ending {
      font-family: monospace;
      color: #666;
    }

    td.examples {
      font-size: 0.9rem;
      color: #555;
    }

    /* Interactive section */
    .interactive-buttons {
      display: flex;
      flex-wrap: wrap;
      gap: 1rem;
      margin-bottom: 1.5rem;
    }

    .action-btn {
      padding: 0.8rem 1.5rem;
      background: #333;
      color: #fff;
      border: none;
      border-radius: 6px;
      cursor: pointer;
      font-family: inherit;
      font-size: 0.95rem;
      transition: background 0.2s;
    }

    .action-btn:hover {
      background: #222;
    }

    .action-btn:active {
      background: #111;
    }

    /* Compare section */
    .compare-container {
      display: flex;
      gap: 0.75rem;
      margin-bottom: 1rem;
      flex-wrap: wrap;
    }

    .compare-pill {
      position: relative;
      display: flex;
      align-items: center;
      height: 40px;
      background: #fafafa;
      border: 1px solid #e0e0e0;
      border-radius: 9999px;
      padding-left: 0.875rem;
      flex: 1;
      min-width: 180px;
      transition: border-color 0.2s ease, background-color 0.2s ease;
    }

    .compare-pill:hover {
      border-color: #ccc;
      background: #f5f5f5;
    }

    .compare-pill:focus-within {
      border-color: #aaa;
      background: #fff;
    }

    .compare-pill .filter-icon {
      color: #999;
      flex-shrink: 0;
      margin-right: 0.5rem;
    }

    .compare-pill select {
      appearance: none;
      -webkit-appearance: none;
      -moz-appearance: none;
      border: none;
      background: transparent;
      padding: 0 2rem 0 0;
      font-size: 0.875rem;
      font-family: inherit;
      color: #555;
      cursor: pointer;
      height: 100%;
      flex: 1;
      min-width: 0;
    }

    .compare-pill select:focus {
      outline: none;
    }

    .compare-pill::after {
      content: '';
      position: absolute;
      right: 1rem;
      top: 50%;
      transform: translateY(-50%);
      width: 0;
      height: 0;
      border-left: 3.5px solid transparent;
      border-right: 3.5px solid transparent;
      border-top: 3.5px solid #999;
      pointer-events: none;
    }

    .compare-select {
      padding: 0.6rem;
      border: 1px solid #ddd;
      border-radius: 4px;
      font-family: inherit;
      font-size: 0.9rem;
    }

    .compare-results {
      display: none;
      margin-top: 1rem;
    }

    .compare-results.visible {
      display: block;
    }

    .compare-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 1rem;
    }

    .compare-card {
      padding: 1rem;
      background: #f8f8f8;
      border-radius: 8px;
    }

    .compare-card h4 {
      margin-bottom: 0.5rem;
      font-size: 1.1rem;
    }

    .compare-stat {
      display: flex;
      justify-content: space-between;
      padding: 0.3rem 0;
      border-bottom: 1px solid #eee;
    }

    .compare-stat:last-child {
      border-bottom: none;
    }

    /* Modal */
    .modal-overlay {
      display: none;
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      bottom: 0;
      background: rgba(0,0,0,0.5);
      z-index: 1000;
      justify-content: center;
      align-items: center;
      padding: 1rem;
    }

    .modal-overlay.visible {
      display: flex;
    }

    .modal-content {
      background: #fff;
      padding: 2rem;
      border-radius: 8px;
      max-width: 600px;
      width: 100%;
      max-height: 90vh;
      overflow-y: auto;
      position: relative;
    }

    .modal-close {
      position: absolute;
      top: 1rem;
      right: 1rem;
      background: none;
      border: none;
      font-size: 1.5rem;
      cursor: pointer;
      color: #666;
      line-height: 1;
    }

    .modal-close:hover {
      color: #333;
    }

    .modal-header {
      margin-bottom: 1rem;
      padding-bottom: 0.5rem;
      border-bottom: 1px solid #eee;
    }

    .modal-header h3 {
      font-size: 1.3rem;
      font-weight: normal;
    }

    .modal-meta {
      color: #666;
      font-size: 0.9rem;
    }

    .modal-poem {
      white-space: pre-line;
      line-height: 1.8;
    }

    .modal-poem img {
      display: block;
      max-width: 100%;
      max-height: 400px;
      margin: 0 auto 1rem;
    }

    /* Quiz */
    .quiz-container {
      display: none;
      padding: 1.5rem;
      background: #f8f8f8;
      border-radius: 8px;
    }

    .quiz-container.visible {
      display: block;
    }

    .quiz-poem {
      white-space: pre-line;
      line-height: 1.8;
      margin-bottom: 1rem;
      padding: 1rem;
      background: #fff;
      border-radius: 4px;
    }

    .quiz-options {
      display: grid;
      grid-template-columns: repeat(2, 1fr);
      gap: 0.5rem;
      margin-bottom: 1rem;
    }

    .quiz-option {
      padding: 0.6rem 1rem;
      background: #fff;
      border: 1px solid #ddd;
      border-radius: 4px;
      cursor: pointer;
      text-align: left;
      font-family: inherit;
      transition: all 0.2s;
    }

    .quiz-option:hover {
      border-color: #333;
    }

    .quiz-option.correct {
      background: #d4edda;
      border-color: #28a745;
    }

    .quiz-option.incorrect {
      background: #f8d7da;
      border-color: #dc3545;
    }

    .quiz-feedback {
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 1rem;
      margin-top: 1rem;
    }

    .quiz-feedback.visible {
      display: flex;
    }

    .quiz-result {
      padding: 0.6rem 1rem;
      border-radius: 4px;
      flex: 1;
    }

    .quiz-result.correct {
      background: #d4edda;
      color: #155724;
    }

    .quiz-result.incorrect {
      background: #f8d7da;
      color: #721c24;
    }

    .quiz-score {
      font-weight: 500;
      margin-bottom: 0.5rem;
    }

    .quiz-next {
      flex-shrink: 0;
    }

    /* Extremes */
    .extremes-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 1rem;
      margin-top: 1rem;
    }

    .extreme-card {
      padding: 1rem;
      background: #f8f8f8;
      border-radius: 8px;
    }

    .extreme-card h4 {
      font-size: 0.9rem;
      color: #666;
      font-weight: normal;
      margin-bottom: 0.5rem;
    }

    .extreme-value {
      font-size: 1.1rem;
      font-weight: 500;
    }

    .extreme-meta {
      font-size: 0.85rem;
      color: #888;
    }

    /* Responsive */
    @media (max-width: 700px) {
      body {
        padding: 1rem 0.5rem;
      }

      .container {
        padding: 1.5rem 1rem;
      }

      header h1 {
        font-size: 1.5rem;
      }

      .hero-stats {
        grid-template-columns: repeat(2, 1fr);
      }

      .stat-number {
        font-size: 2rem;
      }

      .jump-nav {
        justify-content: center;
      }

      .chart-heatmap {
        min-width: 600px;
      }

      .compare-container {
        flex-direction: column;
      }

      .compare-pill {
        width: 100%;
      }

      .compare-grid, .extremes-grid {
        grid-template-columns: 1fr;
      }

      .quiz-options {
        grid-template-columns: 1fr;
      }
    }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <h1>Stats</h1>
      <a href="/" class="back-link">Back to Poems &rarr;</a>
    </header>

    <!-- Hero Stats -->
    <div class="hero-stats">
      <div class="stat-card">
        <div class="stat-number">${summary.totalPoems}</div>
        <div class="stat-label">Total Poems</div>
      </div>
      <div class="stat-card">
        <div class="stat-number">${summary.totalAuthors}</div>
        <div class="stat-label">Poets</div>
      </div>
      <div class="stat-card">
        <div class="stat-number">${summary.totalYears}</div>
        <div class="stat-label">Years</div>
      </div>
      <div class="stat-card">
        <div class="stat-number">${summary.totalAlmonds}</div>
        <div class="stat-label">Almonds Won</div>
      </div>
    </div>

    <!-- Jump Navigation -->
    <nav class="jump-nav">
      <a href="#timeline">Timeline</a>
      <a href="#authors">Authors</a>
      <a href="#almonds">Almonds</a>
      <a href="#content">Content</a>
      <a href="#interactive">Interactive</a>
    </nav>

    <!-- Timeline Section -->
    <section id="timeline">
      <h2>Timeline</h2>

      <div class="subsection">
        <h3>Poems Per Year</h3>
        <div class="chart-container">
          ${barChartSvg}
        </div>
        <p style="color:#666; font-size:0.9rem;">
          Average: ${summary.avgPoemsPerYear} poems/year
          ${timeline.yearRange.gap.length > 0 ? ` &middot; Gap years: ${timeline.yearRange.gap.join(', ')}` : ''}
        </p>
      </div>

    </section>

    <!-- Authors Section -->
    <section id="authors">
      <h2>Authors</h2>

      <div class="subsection">
        <h3>Most Prolific Poets</h3>
        <div class="chart-container">
          ${leaderboardSvg}
        </div>
      </div>

      <div class="subsection">
        <h3>Participation by Year</h3>
        <div class="chart-container" style="overflow-x:auto;">
          ${heatmapSvg}
        </div>
      </div>

    </section>

    <!-- Almonds Section -->
    <section id="almonds">
      <h2>Almonds</h2>

      <div class="subsection">
        <h3>Almond Leaderboard</h3>
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>Author</th>
              <th>Wins</th>
              <th>Win Rate</th>
            </tr>
          </thead>
          <tbody>
            ${almondTableRows}
          </tbody>
        </table>
      </div>

      ${almonds.droughts.longest ? `
      <div class="subsection">
        <h3>Longest Drought</h3>
        <div class="extreme-card">
          <h4>Most Poems Without Winning</h4>
          <div class="extreme-value">${almonds.droughts.longest.poems} poems</div>
          <div class="extreme-meta">${escapeHtml(almonds.droughts.longest.author)} (${almonds.droughts.longest.firstYear} - ${almonds.droughts.longest.lastYear})</div>
        </div>
      </div>` : ''}
    </section>

    <!-- Content Section -->
    <section id="content">
      <h2>Content Analysis</h2>

      <div class="subsection">
        <h3>Common Words</h3>
        ${wordCloudHtml}
      </div>

      <div class="subsection">
        <h3>Common Rhyme Endings</h3>
        <table>
          <thead>
            <tr>
              <th>Ending</th>
              <th>Examples</th>
              <th>Count</th>
            </tr>
          </thead>
          <tbody>
            ${rhymesTableRows}
          </tbody>
        </table>
      </div>
    </section>

    <!-- Interactive Section -->
    <section id="interactive">
      <h2>Interactive</h2>

      <div class="interactive-buttons">
        <button class="action-btn" id="randomPoemBtn">Random Poem</button>
        <button class="action-btn" id="startQuizBtn">Start Quiz</button>
      </div>

      <div class="quiz-container" id="quizContainer">
        <div class="quiz-score" id="quizScore">Score: 0/0</div>
        <p style="margin-bottom:1rem;">Guess the author from this excerpt:</p>
        <div class="quiz-poem" id="quizPoem"></div>
        <div class="quiz-options" id="quizOptions"></div>
        <div class="quiz-feedback" id="quizFeedback">
          <div class="quiz-result" id="quizResult"></div>
          <button class="action-btn quiz-next" id="nextQuizBtn">Next Question</button>
        </div>
      </div>

      <div class="subsection">
        <h3>Compare Authors</h3>
        <div class="compare-container">
          <div class="compare-pill">
            <svg class="filter-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
              <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path>
              <circle cx="12" cy="7" r="4"></circle>
            </svg>
            <select id="compareAuthor1">
              <option value="">Select first author...</option>
              ${authorOptions}
            </select>
          </div>
          <div class="compare-pill">
            <svg class="filter-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
              <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path>
              <circle cx="12" cy="7" r="4"></circle>
            </svg>
            <select id="compareAuthor2">
              <option value="">Select second author...</option>
              ${authorOptions}
            </select>
          </div>
        </div>
        <div class="compare-results" id="compareResults">
          <div class="compare-grid">
            <div class="compare-card" id="compareCard1"></div>
            <div class="compare-card" id="compareCard2"></div>
          </div>
        </div>
      </div>
    </section>
  </div>

  <!-- Random Poem Modal -->
  <div class="modal-overlay" id="poemModal">
    <div class="modal-content">
      <button class="modal-close" id="modalClose">&times;</button>
      <div class="modal-header">
        <h3 id="modalTitle"></h3>
        <div class="modal-meta" id="modalMeta"></div>
      </div>
      <div class="modal-poem" id="modalPoem"></div>
    </div>
  </div>

  <script>
    (function() {
      // Stats data - pre-computed at build time, safe to embed
      const stats = ${JSON.stringify({ poems, authors: authors.leaderboard, years }).replaceAll('<', '\\u003c')};
      const poems = stats.poems;
      const quizPoems = poems.filter(poem => poem.text);
      const authorData = stats.authors;

      // Random Poem - uses textContent for safe DOM updates
      const randomBtn = document.getElementById('randomPoemBtn');
      const modal = document.getElementById('poemModal');
      const modalClose = document.getElementById('modalClose');
      const modalTitle = document.getElementById('modalTitle');
      const modalMeta = document.getElementById('modalMeta');
      const modalPoem = document.getElementById('modalPoem');

      function showRandomPoem() {
        const poem = poems[Math.floor(Math.random() * poems.length)];
        modalTitle.textContent = poem.title || '';
        modalTitle.style.display = poem.title ? 'block' : 'none';
        modalMeta.textContent = poem.author + ' (' + poem.year + ')' + (poem.gotAlmond ? ' · got the almond' : '');
        modalPoem.textContent = poem.text;
        if (poem.image) {
          const image = document.createElement('img');
          image.src = new URL(poem.image.src, window.location.origin + '/').href;
          image.alt = poem.image.alt;
          modalPoem.prepend(image);
        }
        modal.classList.add('visible');
      }

      randomBtn.addEventListener('click', showRandomPoem);
      modalClose.addEventListener('click', function() { modal.classList.remove('visible'); });
      modal.addEventListener('click', function(e) {
        if (e.target === modal) modal.classList.remove('visible');
      });

      // Compare Authors - builds DOM safely using createElement
      const compareSelect1 = document.getElementById('compareAuthor1');
      const compareSelect2 = document.getElementById('compareAuthor2');
      const compareResults = document.getElementById('compareResults');
      const compareCard1 = document.getElementById('compareCard1');
      const compareCard2 = document.getElementById('compareCard2');

      function renderCompareCard(container, data) {
        container.textContent = '';
        var h4 = document.createElement('h4');
        h4.textContent = data.author;
        container.appendChild(h4);

        var stats = [
          ['Poems', data.poemCount],
          ['Total Words', data.totalWords],
          ['Avg Words/Poem', data.avgWords],
          ['First Year', data.firstYear],
          ['Last Year', data.lastYear],
          ['Almonds', data.almonds]
        ];

        stats.forEach(function(s) {
          var div = document.createElement('div');
          div.className = 'compare-stat';
          var label = document.createElement('span');
          label.textContent = s[0];
          var value = document.createElement('span');
          value.textContent = s[1];
          div.appendChild(label);
          div.appendChild(value);
          container.appendChild(div);
        });
      }

      function updateComparison() {
        var author1 = compareSelect1.value;
        var author2 = compareSelect2.value;

        if (!author1 || !author2) {
          compareResults.classList.remove('visible');
          return;
        }

        var data1 = authorData.find(function(a) { return a.author === author1; });
        var data2 = authorData.find(function(a) { return a.author === author2; });

        renderCompareCard(compareCard1, data1);
        renderCompareCard(compareCard2, data2);
        compareResults.classList.add('visible');
      }

      compareSelect1.addEventListener('change', updateComparison);
      compareSelect2.addEventListener('change', updateComparison);

      // Quiz - builds DOM safely using createElement
      const startQuizBtn = document.getElementById('startQuizBtn');
      const quizContainer = document.getElementById('quizContainer');
      const quizPoem = document.getElementById('quizPoem');
      const quizOptions = document.getElementById('quizOptions');
      const quizResult = document.getElementById('quizResult');
      const quizFeedback = document.getElementById('quizFeedback');
      const quizScore = document.getElementById('quizScore');
      const nextQuizBtn = document.getElementById('nextQuizBtn');

      var quizCorrect = 0;
      var quizTotal = 0;
      var currentQuizPoem = null;
      var quizAnswered = false;

      function getRandomAuthors(correct, count) {
        var others = authorData
          .filter(function(a) { return a.author !== correct; })
          .sort(function() { return Math.random() - 0.5; })
          .slice(0, count - 1)
          .map(function(a) { return a.author; });
        return others.concat([correct]).sort(function() { return Math.random() - 0.5; });
      }

      function startQuiz() {
        quizContainer.classList.add('visible');
        quizCorrect = 0;
        quizTotal = 0;
        updateQuizScore();
        nextQuestion();
        quizContainer.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }

      function nextQuestion() {
        quizAnswered = false;
        quizFeedback.classList.remove('visible');
        quizResult.classList.remove('correct', 'incorrect');

        currentQuizPoem = quizPoems[Math.floor(Math.random() * quizPoems.length)];
        var lines = currentQuizPoem.text.split('\\n');
        var snippet = lines.slice(0, 4).join('\\n');
        quizPoem.textContent = snippet + (lines.length > 4 ? '\\n...' : '');

        var options = getRandomAuthors(currentQuizPoem.author, 4);
        quizOptions.textContent = '';
        options.forEach(function(opt) {
          var btn = document.createElement('button');
          btn.className = 'quiz-option';
          btn.textContent = opt;
          btn.addEventListener('click', function() { checkAnswer(opt, btn); });
          quizOptions.appendChild(btn);
        });
      }

      function checkAnswer(answer, btn) {
        if (quizAnswered) return;
        quizAnswered = true;
        quizTotal++;

        var correct = answer === currentQuizPoem.author;
        if (correct) {
          quizCorrect++;
          quizResult.textContent = 'Correct! It was ' + currentQuizPoem.author + ' in ' + currentQuizPoem.year + '.';
          quizResult.classList.add('correct');
          btn.classList.add('correct');
        } else {
          quizResult.textContent = 'Incorrect. It was ' + currentQuizPoem.author + ' in ' + currentQuizPoem.year + '.';
          quizResult.classList.add('incorrect');
          btn.classList.add('incorrect');
          // Highlight correct answer
          Array.from(quizOptions.children).forEach(function(b) {
            if (b.textContent === currentQuizPoem.author) b.classList.add('correct');
          });
        }

        quizFeedback.classList.add('visible');
        updateQuizScore();
      }

      function updateQuizScore() {
        quizScore.textContent = 'Score: ' + quizCorrect + '/' + quizTotal;
      }

      startQuizBtn.addEventListener('click', startQuiz);
      nextQuizBtn.addEventListener('click', nextQuestion);

      // Escape to close modal
      document.addEventListener('keydown', function(e) {
        if (e.key === 'Escape') {
          modal.classList.remove('visible');
        }
      });
    })();
  </script>
  ${liveReloadScript}
</body>
</html>`;
}

// Live reload script injected in dev mode
const liveReloadScript = `
<script>
  (function() {
    const ws = new WebSocket('ws://localhost:${LIVERELOAD_PORT}');
    ws.onmessage = () => location.reload();
    ws.onclose = () => setTimeout(() => location.reload(), 1000);
  })();
</script>`;

function build() {
  const start = Date.now();
  fs.mkdirSync(distDir, { recursive: true });

  // Read and convert markdown
  const markdown = fs.readFileSync(path.join(srcDir, 'rice-poem.md'), 'utf-8');

  // Parse poems and generate JSON for search
  const { html: archive, data: poemsData } = parseArchive(markdown);
  fs.writeFileSync(
    path.join(distDir, 'poems.json'),
    JSON.stringify(poemsData, null, 2)
  );
  const buildTime = Date.now();
  // Add cache-busting query param to image src attributes
  const htmlContent = archive.replace(
    /(<img[^>]+src=["'])([^"']+)(["'])/g,
    `$1$2?v=${buildTime}$3`
  );

  const years = [...poemsData.years].reverse();

  // Generate sidebar HTML
  const sidebarLinks = years.map(year =>
    `<a href="#${year}" data-year="${year}">${year}</a>`
  ).join('\n        ');

  const sidebarHtml = `
    <nav class="sidebar" id="sidebar">
      <div class="sidebar-content">
        <a href="#table-of-contents" data-year="table-of-contents">Table of Contents</a>
        ${sidebarLinks}
        <a href="#almond-winners" data-year="almond-winners" class="sidebar-special">Almond Winners</a>
      </div>
    </nav>`;

  // Generate search filter options
  const authorOptions = poemsData.authors.map(a => `<option value="${escapeHtml(a)}">${escapeHtml(a)}</option>`).join('\n              ');
  const yearOptions = years.map(y => `<option value="${y}">${y}</option>`).join('\n              ');

  const searchHtml = `
      <div class="search-container">
        <p class="filter-hint">Filter poems by text, author, or year</p>
        <div class="filter-bar">
          <div class="filter-pill filter-pill--text">
            <svg class="filter-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="11" cy="11" r="7"></circle>
              <path d="m21 21-4.35-4.35"></path>
            </svg>
            <input type="text" id="searchInput" placeholder="Keywords...">
          </div>
          <div class="filter-pill filter-pill--select">
            <svg class="filter-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
              <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path>
              <circle cx="12" cy="7" r="4"></circle>
            </svg>
            <select id="authorFilter">
              <option value="">Any Author</option>
              ${authorOptions}
            </select>
          </div>
          <div class="filter-pill filter-pill--select">
            <svg class="filter-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
              <rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect>
              <line x1="16" y1="2" x2="16" y2="6"></line>
              <line x1="8" y1="2" x2="8" y2="6"></line>
              <line x1="3" y1="10" x2="21" y2="10"></line>
            </svg>
            <select id="yearFilter">
              <option value="">Any Year</option>
              ${yearOptions}
            </select>
          </div>
          <button class="filter-btn" id="searchBtn" aria-label="Search">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="11" cy="11" r="7"></circle>
              <path d="m21 21-4.35-4.35"></path>
            </svg>
          </button>
        </div>
      </div>`;

  const searchOverlayHtml = `
  <div class="search-overlay" id="searchOverlay">
    <div class="search-results">
      <div class="search-results-header">
        <span class="search-results-count" id="resultsCount"></span>
        <button class="search-clear-btn" id="clearSearch">Clear</button>
      </div>
      <div id="searchResultsList"></div>
    </div>
  </div>`;

  // HTML template with clean styling
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Rice Poems</title>
  <link rel="icon" href="/favicon.ico" sizes="32x32">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <link rel="manifest" href="/site.webmanifest">
  <style>
    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }

    html {
      scroll-behavior: smooth;
    }

    body {
      font-family: Georgia, 'Times New Roman', serif;
      line-height: 1.8;
      color: #333;
      background: #fafafa;
      padding: 2rem 1rem;
    }

    /* Layout wrapper for sidebar + content */
    .layout {
      display: flex;
      justify-content: center;
      gap: 2rem;
    }

    /* Sidebar styles */
    .sidebar {
      position: sticky;
      top: 2rem;
      height: fit-content;
      max-height: calc(100vh - 4rem);
      overflow-y: auto;
    }

    .sidebar-content {
      display: flex;
      flex-direction: column;
      gap: 0.25rem;
      padding: 1rem 0;
    }

    .sidebar a {
      color: #888;
      text-decoration: none;
      font-size: 0.85rem;
      padding: 0.25rem 0.75rem;
      border-left: 2px solid transparent;
      transition: color 0.2s, border-color 0.2s;
    }

    .sidebar a:hover {
      color: #333;
    }

    .sidebar a.active {
      color: #333;
      border-left-color: #333;
      font-weight: 500;
    }

    .sidebar-special {
      margin-top: 0.5rem;
      padding-top: 0.5rem;
      border-top: 1px solid #ddd;
    }

    .container {
      max-width: 700px;
      width: 100%;
      background: #fff;
      padding: 3rem 2rem;
      box-shadow: 0 1px 3px rgba(0,0,0,0.1);
    }

    h1 {
      font-size: 2.5rem;
      text-align: center;
      margin-bottom: 2rem;
      color: #222;
      font-weight: normal;
    }

    h2 {
      font-size: 1.75rem;
      margin: 3rem 0 1.5rem;
      padding-bottom: 0.5rem;
      border-bottom: 1px solid #ddd;
      color: #444;
      font-weight: normal;
      display: flex;
      align-items: baseline;
      justify-content: space-between;
    }

    .year-location {
      margin-left: 0.75rem;
      font-size: 1rem;
      font-style: italic;
      color: #888;
    }

    p {
      margin-bottom: 1rem;
    }

    .line {
      display: block;
      padding-left: 1.5em;
      text-indent: -1.5em;
    }

    em {
      font-style: italic;
      color: #666;
    }

    hr {
      border: none;
      border-top: 1px solid #eee;
      margin: 2rem 0;
    }

    .poem-anchor {
      display: block;
      position: relative;
      top: -1rem;
      visibility: hidden;
    }

    ul {
      list-style: none;
      margin-bottom: 2rem;
      padding: 1rem;
      background: #f5f5f5;
      border-radius: 4px;
    }

    ul li {
      padding: 0.25rem 0;
    }

    ul li a {
      color: #555;
      text-decoration: none;
    }

    ul li a:hover {
      color: #000;
      text-decoration: underline;
    }

    img {
      max-width: min(100%, 400px);
      max-height: 400px;
      height: auto;
      display: block;
      margin: 1.5rem auto;
      border-radius: 4px;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      margin: 1.5rem 0;
    }

    th, td {
      padding: 0.75rem;
      text-align: left;
      border-bottom: 1px solid #ddd;
    }

    th {
      background: #f5f5f5;
      font-weight: normal;
      color: #666;
    }

    /* Stats banner */
    .stats-banner {
      margin-bottom: 2rem;
      text-align: center;
    }

    .stats-link {
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      padding: 0.5rem 0;
      color: #666;
      text-decoration: none;
      font-size: 0.9rem;
      letter-spacing: 0.02em;
      border-bottom: 1px solid transparent;
      transition: color 0.2s, border-color 0.2s;
    }

    .stats-link:hover {
      color: #333;
      border-bottom-color: #333;
    }

    .stats-arrow {
      font-size: 0.85em;
      transition: transform 0.2s;
    }

    .stats-link:hover .stats-arrow {
      transform: translateX(2px);
    }

    /* Back to top button */
    .back-to-top {
      position: fixed;
      bottom: 1.5rem;
      bottom: calc(1.5rem + env(safe-area-inset-bottom, 0px));
      right: 1.5rem;
      right: calc(1.5rem + env(safe-area-inset-right, 0px));
      width: 44px;
      height: 44px;
      background: #fff;
      color: #666;
      border: 1px solid #e0e0e0;
      border-radius: 12px;
      cursor: pointer;
      font-size: 1.25rem;
      line-height: 1;
      box-shadow: 0 2px 12px rgba(0,0,0,0.08), 0 1px 3px rgba(0,0,0,0.06);
      z-index: 100;
      opacity: 0;
      visibility: hidden;
      transform: translateY(10px);
      transition: opacity 0.25s ease, transform 0.25s ease, visibility 0.25s,
                  box-shadow 0.2s ease, color 0.2s ease, border-color 0.2s ease;
      display: flex;
      align-items: center;
      justify-content: center;
    }

    .back-to-top:hover {
      color: #333;
      border-color: #ccc;
      box-shadow: 0 4px 16px rgba(0,0,0,0.12), 0 2px 4px rgba(0,0,0,0.08);
      transform: translateY(-2px);
    }

    .back-to-top:active {
      transform: translateY(0);
      box-shadow: 0 2px 8px rgba(0,0,0,0.1);
    }

    .back-to-top.visible {
      opacity: 1;
      visibility: visible;
      transform: translateY(0);
    }

    .back-to-top.visible:hover {
      transform: translateY(-2px);
    }

    /* Desktop: show sidebar */
    @media (min-width: 900px) {
      .sidebar {
        display: block;
        min-width: 100px;
      }
    }

    /* Mobile/tablet: hide sidebar, show back-to-top */
    @media (max-width: 899px) {
      html, body {
        overflow-x: hidden;
        max-width: 100vw;
      }

      .sidebar {
        display: none;
      }

      .layout {
        display: block;
      }

      body {
        padding: 1rem 0.5rem;
      }

      .container {
        padding: 1.5rem 1rem;
        margin: 0 auto;
      }

      h1 {
        font-size: 2rem;
      }

      h2 {
        font-size: 1.5rem;
      }

      .year-location {
        font-size: 0.85rem;
      }
    }

    /* Filter bar styles - unified pill design */
    .search-container {
      margin-bottom: 2rem;
      padding: 0.5rem 0;
    }

    .filter-hint {
      font-size: 0.8rem;
      color: #999;
      margin-bottom: 0.75rem;
      text-align: center;
      letter-spacing: 0.01em;
    }

    .filter-bar {
      display: flex;
      align-items: center;
      gap: 0.625rem;
      justify-content: center;
    }

    .filter-pill {
      display: flex;
      align-items: center;
      height: 40px;
      background: #fafafa;
      border: 1px solid #e0e0e0;
      border-radius: 9999px;
      padding-left: 0.875rem;
      transition: border-color 0.2s ease, background-color 0.2s ease;
      flex: 1;
      max-width: 180px;
      min-width: 140px;
    }

    .filter-pill:hover {
      border-color: #ccc;
      background: #f5f5f5;
    }

    .filter-pill:focus-within {
      border-color: #aaa;
      background: #fff;
    }

    .filter-icon {
      color: #999;
      flex-shrink: 0;
      margin-right: 0.5rem;
    }

    /* Text search pill */
    .filter-pill--text input {
      flex: 1;
      border: none;
      background: transparent;
      padding: 0 0.875rem 0 0;
      font-size: 0.875rem;
      font-family: inherit;
      color: #333;
      height: 100%;
      min-width: 0;
    }

    .filter-pill--text input:focus {
      outline: none;
    }

    .filter-pill--text input::placeholder {
      color: #aaa;
    }

    /* Select pills */
    .filter-pill--select {
      position: relative;
    }

    .filter-pill--select select {
      appearance: none;
      -webkit-appearance: none;
      -moz-appearance: none;
      border: none;
      background: transparent;
      padding: 0 1.75rem 0 0;
      font-size: 0.875rem;
      font-family: inherit;
      color: #555;
      cursor: pointer;
      height: 100%;
      flex: 1;
      min-width: 0;
    }

    .filter-pill--select select:focus {
      outline: none;
    }

    .filter-pill--select::after {
      content: '';
      position: absolute;
      right: 0.875rem;
      top: 50%;
      transform: translateY(-50%);
      width: 0;
      height: 0;
      border-left: 3.5px solid transparent;
      border-right: 3.5px solid transparent;
      border-top: 3.5px solid #999;
      pointer-events: none;
    }

    .filter-btn {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 40px;
      height: 40px;
      border-radius: 50%;
      border: 1px solid #e0e0e0;
      background: #fafafa;
      color: #666;
      cursor: pointer;
      flex-shrink: 0;
      transition: background-color 0.2s ease, border-color 0.2s ease, color 0.2s ease;
    }

    .filter-btn:hover {
      background: #444;
      border-color: #444;
      color: #fff;
    }

    .filter-btn:active {
      background: #333;
      border-color: #333;
    }

    /* Responsive: stack on mobile */
    @media (max-width: 560px) {
      .filter-bar {
        flex-direction: column;
        gap: 0.5rem;
      }

      .filter-pill {
        max-width: 100%;
        width: 100%;
        height: 48px;
        min-height: 48px;
      }

      .filter-pill--text input {
        height: 48px;
        min-height: 48px;
        font-size: 16px; /* Prevents iOS zoom on focus */
      }

      .filter-pill--select select {
        height: 48px;
        min-height: 48px;
        font-size: 16px;
      }

      .filter-btn {
        width: 100%;
        border-radius: 9999px;
        height: 48px;
      }
    }

    /* Search results overlay */
    .search-overlay {
      display: none;
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      bottom: 0;
      background: rgba(250, 250, 250, 0.98);
      z-index: 200;
      overflow-y: auto;
      padding: 2rem 1rem;
    }

    .search-overlay.active {
      display: block;
    }

    .search-results {
      max-width: 700px;
      margin: 0 auto;
      background: #fff;
      padding: 2rem;
      box-shadow: 0 1px 3px rgba(0,0,0,0.1);
      border-radius: 4px;
    }

    .search-results-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 1.5rem;
      padding-bottom: 1rem;
      border-bottom: 1px solid #eee;
    }

    .search-results-count {
      color: #666;
      font-size: 0.95rem;
    }

    .search-clear-btn {
      background: none;
      border: 1px solid #ddd;
      padding: 0.4rem 0.75rem;
      font-size: 0.85rem;
      font-family: inherit;
      border-radius: 4px;
      cursor: pointer;
      color: #666;
    }

    .search-clear-btn:hover {
      background: #f5f5f5;
      color: #333;
    }

    .search-result-card {
      padding: 1rem 0;
      border-bottom: 1px solid #eee;
      cursor: pointer;
      transition: background 0.15s;
    }

    .search-result-card:hover {
      background: #fafafa;
      margin: 0 -1rem;
      padding: 1rem;
    }

    .search-result-card:last-child {
      border-bottom: none;
    }

    .search-result-meta {
      display: flex;
      gap: 0.5rem;
      align-items: center;
      margin-bottom: 0.5rem;
    }

    .search-result-year {
      background: #333;
      color: #fff;
      padding: 0.15rem 0.5rem;
      border-radius: 3px;
      font-size: 0.8rem;
    }

    .search-result-author {
      font-weight: 500;
      color: #444;
    }

    .search-result-almond {
      color: #b8860b;
      font-size: 0.85rem;
    }

    .search-result-title {
      font-weight: 600;
      font-style: italic;
      color: #333;
      margin-bottom: 0.35rem;
    }

    .search-result-snippet {
      color: #555;
      font-size: 0.95rem;
      line-height: 1.6;
      white-space: pre-line;
    }

    .search-result-card mark {
      background: #fff3cd;
      padding: 0 2px;
      border-radius: 2px;
    }

    .search-empty {
      text-align: center;
      padding: 3rem 1rem;
      color: #888;
    }

    .search-empty p {
      margin-bottom: 0.5rem;
    }

    @media (max-width: 899px) {
      .filter-bar {
        flex-direction: column;
        align-items: stretch;
        gap: 0.5rem;
      }

      .filter-pill--text {
        max-width: none;
      }

      .filter-pill--select {
        width: 100%;
      }

      .filter-pill--select select {
        width: 100%;
      }

      .filter-btn {
        width: 100%;
      }

      .search-overlay {
        padding: 1rem 0.5rem;
      }

      .search-results {
        padding: 1.5rem 1rem;
      }
    }
  </style>
</head>
<body>
  <div class="layout">
    ${sidebarHtml}
    <div class="container">
      <div class="stats-banner">
        <a href="/stats" class="stats-link">
          View Stats &amp; Leaderboards <span class="stats-arrow">&rarr;</span>
        </a>
      </div>
      ${searchHtml}
      ${htmlContent}
    </div>
  </div>

  ${searchOverlayHtml}

  <button class="back-to-top" id="backToTop" aria-label="Back to top">
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M18 15l-6-6-6 6"/>
    </svg>
  </button>

  <script>
    (function() {
      // Scroll spy for sidebar
      const sidebar = document.getElementById('sidebar');
      const headings = document.querySelectorAll('h2[id]');
      const sidebarLinks = sidebar ? sidebar.querySelectorAll('a[data-year]') : [];

      function updateActiveLink() {
        if (!sidebar || sidebarLinks.length === 0) return;

        let current = '';
        const scrollPos = window.scrollY + 100;

        headings.forEach(heading => {
          if (heading.offsetTop <= scrollPos) {
            current = heading.id;
          }
        });

        sidebarLinks.forEach(link => {
          link.classList.remove('active');
          if (link.dataset.year === current) {
            link.classList.add('active');
          }
        });
      }

      // Back to top button
      const backToTop = document.getElementById('backToTop');

      function updateBackToTop() {
        if (!backToTop) return;
        if (window.scrollY > 300) {
          backToTop.classList.add('visible');
        } else {
          backToTop.classList.remove('visible');
        }
      }

      backToTop.addEventListener('click', () => {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });

      // Throttled scroll handler
      let ticking = false;
      window.addEventListener('scroll', () => {
        if (!ticking) {
          requestAnimationFrame(() => {
            updateActiveLink();
            updateBackToTop();
            ticking = false;
          });
          ticking = true;
        }
      });

      // Initial state
      updateActiveLink();
      updateBackToTop();
    })();
  </script>

  <!-- Search functionality -->
  <script>
    (function() {
      let poems = [];
      let isInitialized = false;

      // DOM elements
      const searchInput = document.getElementById('searchInput');
      const authorFilter = document.getElementById('authorFilter');
      const yearFilter = document.getElementById('yearFilter');
      const searchOverlay = document.getElementById('searchOverlay');
      const resultsCount = document.getElementById('resultsCount');
      const resultsList = document.getElementById('searchResultsList');
      const clearBtn = document.getElementById('clearSearch');
      const searchBtn = document.getElementById('searchBtn');

      // URL state management
      function getSearchParamsFromURL() {
        const params = new URLSearchParams(window.location.search);
        return {
          q: params.get('q') || '',
          author: params.get('author') || '',
          year: params.get('year') || ''
        };
      }

      function updateURL(q, author, year, replace = false) {
        const params = new URLSearchParams();
        if (q) params.set('q', q);
        if (author) params.set('author', author);
        if (year) params.set('year', year);

        const search = params.toString();
        const newUrl = search ? '?' + search : window.location.pathname;

        if (replace) {
          history.replaceState({ q, author, year }, '', newUrl);
        } else {
          history.pushState({ q, author, year }, '', newUrl);
        }
      }

      function restoreFromURL() {
        const { q, author, year } = getSearchParamsFromURL();
        searchInput.value = q;
        authorFilter.value = author;
        yearFilter.value = year;

        // If there's a hash (poem link), scroll to the poem instead of showing search
        if (window.location.hash) {
          const el = document.getElementById(window.location.hash.slice(1));
          if (el) {
            setTimeout(() => el.scrollIntoView({ behavior: 'smooth' }), 100);
          }
          return;
        }

        if (q || author || year) {
          performSearch(true); // true = don't update URL, just display
        }
      }

      // Load poems data
      fetch('/poems.json')
        .then(res => res.json())
        .then(data => {
          poems = data.poems;
          isInitialized = true;
          // Restore search state from URL after data loads
          restoreFromURL();
        })
        .catch(err => console.error('Failed to load poems:', err));

      // Escape HTML to prevent XSS
      function escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
      }

      // Perform search
      function performSearch(skipUrlUpdate = false) {
        const query = searchInput.value.trim();
        const author = authorFilter.value;
        const year = yearFilter.value;

        // If no filters active, close overlay and clear URL
        if (!query && !author && !year) {
          closeOverlay();
          if (!skipUrlUpdate) {
            updateURL('', '', '');
          }
          return;
        }

        // Update URL with search params (unless restoring from URL)
        if (!skipUrlUpdate) {
          updateURL(query, author, year);
        }

        let results = poems;

        // Text search - simple case-insensitive substring match
        if (query) {
          const lowerQuery = query.toLowerCase();
          results = poems.filter(p => {
            const searchable = [p.text, p.image?.alt, p.author, p.title].filter(Boolean).join(' ').toLowerCase();
            return searchable.includes(lowerQuery);
          });
        }

        // Filter by author
        if (author) {
          results = results.filter(p => p.author === author);
        }

        // Filter by year
        if (year) {
          results = results.filter(p => p.year === parseInt(year, 10));
        }

        displayResults(results, query);
      }

      // Create a result card element safely
      function createResultCard(poem, query) {
        const card = document.createElement('div');
        card.className = 'search-result-card';
        card.dataset.poemId = poem.id;

        const meta = document.createElement('div');
        meta.className = 'search-result-meta';

        const yearBadge = document.createElement('span');
        yearBadge.className = 'search-result-year';
        yearBadge.textContent = poem.year;
        meta.appendChild(yearBadge);

        const authorSpan = document.createElement('span');
        authorSpan.className = 'search-result-author';

        // Highlight author if it matches query
        if (query) {
          const lowerAuthor = poem.author.toLowerCase();
          const lowerQuery = query.toLowerCase();
          const authorMatchStart = lowerAuthor.indexOf(lowerQuery);

          if (authorMatchStart >= 0) {
            authorSpan.appendChild(document.createTextNode(poem.author.substring(0, authorMatchStart)));
            const mark = document.createElement('mark');
            mark.textContent = poem.author.substring(authorMatchStart, authorMatchStart + query.length);
            authorSpan.appendChild(mark);
            authorSpan.appendChild(document.createTextNode(poem.author.substring(authorMatchStart + query.length)));
          } else {
            authorSpan.textContent = poem.author;
          }
        } else {
          authorSpan.textContent = poem.author;
        }

        meta.appendChild(authorSpan);

        if (poem.gotAlmond) {
          const almondSpan = document.createElement('span');
          almondSpan.className = 'search-result-almond';
          almondSpan.textContent = '(got the almond)';
          meta.appendChild(almondSpan);
        }

        card.appendChild(meta);

        // Show title if present, with highlighting
        if (poem.title) {
          const titleDiv = document.createElement('div');
          titleDiv.className = 'search-result-title';

          // Check if query matches in title
          if (query) {
            const lowerTitle = poem.title.toLowerCase();
            const lowerQuery = query.toLowerCase();
            const titleMatchStart = lowerTitle.indexOf(lowerQuery);

            if (titleMatchStart >= 0) {
              titleDiv.appendChild(document.createTextNode(poem.title.substring(0, titleMatchStart)));
              const mark = document.createElement('mark');
              mark.textContent = poem.title.substring(titleMatchStart, titleMatchStart + query.length);
              titleDiv.appendChild(mark);
              titleDiv.appendChild(document.createTextNode(poem.title.substring(titleMatchStart + query.length)));
            } else {
              titleDiv.textContent = poem.title;
            }
          } else {
            titleDiv.textContent = poem.title;
          }

          card.appendChild(titleDiv);
        }

        const snippetDiv = document.createElement('div');
        snippetDiv.className = 'search-result-snippet';

        // Create snippet with safe highlighting (preserve newlines)
        const description = poem.image?.alt || '';
        const showDescription = !poem.text || (query && !poem.text.toLowerCase().includes(query.toLowerCase())
          && description.toLowerCase().includes(query.toLowerCase()));
        const text = showDescription ? description : poem.text;
        let snippetStart = 0;
        let snippetEnd = Math.min(150, text.length);
        let matchStart = -1;
        let matchEnd = -1;

        // Find match position for highlighting (case-insensitive)
        if (query) {
          const lowerText = text.toLowerCase();
          const lowerQuery = query.toLowerCase();
          matchStart = lowerText.indexOf(lowerQuery);
          if (matchStart >= 0) {
            matchEnd = matchStart + query.length - 1;
            snippetStart = Math.max(0, matchStart - 50);
            snippetEnd = Math.min(text.length, matchEnd + 100);
          }
        }

        // Build snippet with highlighting using DOM methods
        if (snippetStart > 0) {
          snippetDiv.appendChild(document.createTextNode('...'));
        }

        if (matchStart >= 0 && matchStart >= snippetStart && matchEnd < snippetEnd) {
          snippetDiv.appendChild(document.createTextNode(text.substring(snippetStart, matchStart)));
          const mark = document.createElement('mark');
          mark.textContent = text.substring(matchStart, matchEnd + 1);
          snippetDiv.appendChild(mark);
          snippetDiv.appendChild(document.createTextNode(text.substring(matchEnd + 1, snippetEnd)));
        } else {
          snippetDiv.appendChild(document.createTextNode(text.substring(snippetStart, snippetEnd)));
        }

        if (snippetEnd < text.length) {
          snippetDiv.appendChild(document.createTextNode('...'));
        }

        card.appendChild(snippetDiv);

        // Click handler - navigate to specific poem
        card.addEventListener('click', () => {
          closeOverlay();
          const poemAnchor = 'poem-' + poem.id;
          const poemEl = document.getElementById(poemAnchor);
          if (poemEl) {
            // Update URL with just the hash (cleaner, more shareable)
            history.pushState(null, '', window.location.pathname + '#' + poemAnchor);
            poemEl.scrollIntoView({ behavior: 'smooth' });
          } else {
            // Fallback to year if poem anchor not found
            const [year] = poem.id.split('-');
            history.pushState(null, '', window.location.pathname + '#' + year);
            const yearEl = document.getElementById(year);
            if (yearEl) {
              yearEl.scrollIntoView({ behavior: 'smooth' });
            }
          }
        });

        return card;
      }

      // Display results
      function displayResults(results, query) {
        searchOverlay.classList.add('active');
        document.body.style.overflow = 'hidden';

        // Clear previous results
        resultsList.textContent = '';

        if (results.length === 0) {
          resultsCount.textContent = 'No poems found';
          const emptyDiv = document.createElement('div');
          emptyDiv.className = 'search-empty';
          const p1 = document.createElement('p');
          p1.textContent = 'No matching poems.';
          const p2 = document.createElement('p');
          p2.textContent = 'Try different search terms or filters.';
          emptyDiv.appendChild(p1);
          emptyDiv.appendChild(p2);
          resultsList.appendChild(emptyDiv);
          return;
        }

        const term = query ? ' matching "' + query + '"' : '';
        resultsCount.textContent = 'Found ' + results.length + ' poem' + (results.length !== 1 ? 's' : '') + term;

        results.forEach(poem => {
          resultsList.appendChild(createResultCard(poem, query));
        });
      }

      // Close overlay
      function closeOverlay() {
        searchOverlay.classList.remove('active');
        document.body.style.overflow = '';
      }

      // Clear search
      function clearSearch() {
        searchInput.value = '';
        authorFilter.value = '';
        yearFilter.value = '';
        closeOverlay();
        // Clear URL params
        updateURL('', '', '');
      }

      // Handle browser back/forward buttons
      window.addEventListener('popstate', (e) => {
        if (!isInitialized) return;

        // Check if we have a hash (poem link) - if so, close overlay and scroll
        if (window.location.hash) {
          closeOverlay();
          const el = document.getElementById(window.location.hash.slice(1));
          if (el) {
            setTimeout(() => el.scrollIntoView({ behavior: 'smooth' }), 50);
          }
          return;
        }

        // Check if we have search params in URL
        const { q, author, year } = getSearchParamsFromURL();

        if (q || author || year) {
          // Restore search state
          searchInput.value = q;
          authorFilter.value = author;
          yearFilter.value = year;
          performSearch(true);
        } else {
          // No search params - close overlay
          searchInput.value = '';
          authorFilter.value = '';
          yearFilter.value = '';
          closeOverlay();
        }
      });

      // Event listeners
      // Search on Enter key in search input
      searchInput.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          performSearch();
        }
      });

      // Search button click
      searchBtn.addEventListener('click', () => performSearch());

      clearBtn.addEventListener('click', clearSearch);

      // Close on Escape
      document.addEventListener('keydown', e => {
        if (e.key === 'Escape' && searchOverlay.classList.contains('active')) {
          closeOverlay();
        }
      });
    })();
  </script>
  ${watchMode ? liveReloadScript : ''}
</body>
</html>`;

  // Write HTML file
  fs.writeFileSync(path.join(distDir, 'index.html'), html);

  // Generate stats page
  const statsData = computeStats(poemsData);
  fs.writeFileSync(
    path.join(distDir, 'stats.json'),
    JSON.stringify(statsData, null, 2)
  );
  const statsHtml = generateStatsPage(statsData, watchMode);
  fs.writeFileSync(path.join(distDir, 'stats.html'), statsHtml);
  fs.mkdirSync(path.join(distDir, 'stats'), { recursive: true });
  fs.writeFileSync(path.join(distDir, 'stats', 'index.html'), statsHtml);
  fs.writeFileSync(path.join(distDir, '.nojekyll'), '');
  console.log('Generated: stats.html, stats.json');

  // Copy images
  const imageExtensions = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];
  fs.readdirSync(srcDir).forEach(file => {
    const ext = path.extname(file).toLowerCase();
    if (imageExtensions.includes(ext)) {
      const srcPath = path.join(srcDir, file);
      const destPath = path.join(distDir, file);
      // Only copy if source is newer or dest doesn't exist
      if (!fs.existsSync(destPath) ||
          fs.statSync(srcPath).mtime > fs.statSync(destPath).mtime) {
        fs.copyFileSync(srcPath, destPath);
        console.log(`Copied: ${file}`);
      }
    }
  });

  // Copy favicon files
  const faviconDir = path.join(srcDir, 'favicon');
  if (fs.existsSync(faviconDir)) {
    fs.readdirSync(faviconDir).forEach(file => {
      const srcPath = path.join(faviconDir, file);
      const destPath = path.join(distDir, file);
      // Only copy if source is newer or dest doesn't exist
      if (!fs.existsSync(destPath) ||
          fs.statSync(srcPath).mtime > fs.statSync(destPath).mtime) {
        fs.copyFileSync(srcPath, destPath);
        console.log(`Copied favicon: ${file}`);
      }
    });
  }

  console.log(`Build complete in ${Date.now() - start}ms`);
}

module.exports = { parseArchive };

if (require.main === module && !watchMode) build();

if (require.main === module && watchMode) {
  const chokidar = require('chokidar');
  const WebSocket = require('ws');

  // WebSocket server for live reload
  const wss = new WebSocket.Server({ port: LIVERELOAD_PORT });
  const clients = new Set();

  wss.on('connection', (ws) => {
    clients.add(ws);
    ws.on('close', () => clients.delete(ws));
  });

  function notifyClients() {
    clients.forEach(client => {
      if (client.readyState === WebSocket.OPEN) {
        client.send('reload');
      }
    });
  }

  // Static file server
  const mimeTypes = {
    '.html': 'text/html',
    '.css': 'text/css',
    '.js': 'application/javascript',
    '.json': 'application/json',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
  };

  const server = http.createServer((req, res) => {
    // Strip query string for file lookup (cache-busting params like ?v=123)
    const urlPath = req.url.split('?')[0];
    // Handle /stats route
    let filePath;
    if (urlPath === '/') {
      filePath = path.join(distDir, 'index.html');
    } else if (urlPath === '/stats' || urlPath === '/stats/') {
      filePath = path.join(distDir, 'stats.html');
    } else {
      filePath = path.join(distDir, urlPath);
    }
    const ext = path.extname(filePath);

    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'text/plain' });
      res.end(data);
    });
  });

  // Watch for changes
  const watcher = chokidar.watch([
    path.join(srcDir, 'rice-poem.md'),
    path.join(srcDir, '*.png'),
    path.join(srcDir, '*.jpg'),
    path.join(srcDir, '*.jpeg'),
    path.join(srcDir, '*.gif'),
    path.join(srcDir, '*.webp'),
  ], {
    ignoreInitial: true,
  });

  let started = false;
  function rebuild() {
    try {
      build();
      if (started) {
        notifyClients();
        return;
      }
      started = true;
      server.listen(PORT, () => {
        console.log(`\nDev server running at http://localhost:${PORT}`);
        console.log('Watching for changes...\n');
      });
    } catch (error) {
      // A save can reach the watcher before the author finishes the entry.
      console.error('Could not rebuild Rice Poems:', error.message);
    }
  }

  watcher.on('ready', rebuild);
  watcher.on('change', rebuild);
  watcher.on('add', rebuild);
}
