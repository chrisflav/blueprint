# Blueprint website

The frontend of the blueprint tool: a static single-page app that renders a
compiled snapshot (`blueprint.json`, see `../docs/snapshot-format.md`) as an
interactive graph, object pages, a linear document, a progress dashboard and a
lint report.

There is **no build step**. The files in this directory are the deployed
artefact: plain HTML, one CSS file, and ES modules loaded directly by the
browser. External libraries come from pinned CDN URLs with subresource
integrity hashes.

## Serving it

Any static file server works. The app needs `index.html` and a
`blueprint.json` in the same directory.

```sh
# the tool assembles this directory plus a fresh snapshot into _site
lake exe blueprint site  --root examples/induction -o _site
lake exe blueprint serve --root examples/induction      # site, then serve it

# or serve this directory directly, with a snapshot next to index.html
lake exe blueprint build --root examples/induction -o web/blueprint.json
nix-shell -p python3 --run "python3 -m http.server 8000 --directory web"
# then open http://localhost:8000/
```

Opening `index.html` straight from the filesystem does **not** work: ES modules
and `fetch` need an `http(s)` origin.

Without a `web/blueprint.json` the site shows a friendly error page offering to
load the bundled sample instead. To go straight there:

```
http://localhost:8000/?data=./sample/blueprint.json
```

## How data is loaded

1. `./blueprint.json`, relative to `index.html`, unless the page URL carries a
   `?data=<url>` query parameter, in which case that URL is used instead.
2. The directory containing that file is the *data base*. The app then tries
   `<base>/data/index.json`:

   ```jsonc
   { "snapshots": [
       { "sha": "…", "date": "2026-06-02", "file": "data/<sha>.json",
         "summary": { "proved": 1, "total": 6, "byStatus": { … } } }
   ] }
   ```

   Each `file` is resolved against the data base. If the index is absent or
   empty the time slider on the progress page is simply hidden.
3. Picking a snapshot in the slider loads that file, switches the whole app to
   it and shows a "viewing snapshot …" banner. "Back to current" reloads (1).

CI publishes `data/<sha>.json` plus `data/index.json` this way: `blueprint
history add` files each snapshot in a history directory and keeps its index
sorted and deduplicated, and `blueprint site --history <dir>` copies that
directory to `<site>/data` and makes sure the current snapshot is in the
index (DESIGN.md §7, `docs/snapshot-format.md`).

### What a page loads

Only what the screen on it needs, and as much of it at once as can be:

* the snapshot is asked for by a few lines of script at the top of
  `index.html`, before any other script has arrived; `app.js` takes that
  request over (`fetchSnapshot`) rather than making its own;
* each page's module (`graph.js`, `contents.js`, `document.js`, `object.js`,
  `progress.js`, `search.js`, `blog.js`) is imported the first time the reader goes to it (`PAGES` in
  `app.js`). The one the URL opens on is preloaded by the same script in
  `index.html`, and `app.js`'s own imports by `modulepreload` tags, so they
  download beside `app.js` instead of after it;
* elkjs is fetched by the graph alone, and only its 9 kB page half plus the
  worker (`prepare` in `graph.js` starts both while the snapshot is still on
  its way); the 1.6 MB bundle only when the layout falls back to the main
  thread (see *How layout runs*). A page opened on the graph starts the
  worker from `index.html` itself, before any module has arrived, and
  `graph.js` takes it over (`earlyWorker`) if it imports the same pinned file;
* a layout ELK has made is remembered in `localStorage` under its exact input
  (`rememberedLayout` / `rememberLayout` in `graph.js`), so a reload, the next
  visit, or collapsing back to a view seen before is drawn without ELK at all.
  ELK is deterministic, and the whole input is the key, so the cache can only
  give what ELK would; it keeps the last 12 layouts of up to 400,000
  characters, and storage that is full or refused just means no cache;
* `data/index.json` is not waited for: the first page is drawn without it, and
  the progress page again once it is in;
* nor is `blog.json`, the blog's posts: it is asked for once the first page
  is drawn (or by the Blog page itself, when that is the first), and the Blog
  tab is shown only once it has posts;
* the snapshot's SHA-256 is worked out when the PDF export first asks for it.

`app.js` itself is loaded `async`, so it starts on the above while KaTeX and
marked are still arriving, and waits for them (`DOMContentLoaded`) only before
it draws.

Then, once the page is drawn, what the reader may open next is fetched while
they read (`prefetch.js`): the other pages' modules, ELK for the graph and the
PDF export's code, most likely first (`prefetchTasks` in `app.js`). It is
built to cost the page on screen nothing:

* it starts only after the page is drawn — the graph laid out — and the
  browser's own `load`, and each file waits for idle time
  (`requestIdleCallback`);
* one file at a time, at the lowest fetch priority: a module as a
  `modulepreload` with `fetchpriority="low"`, ELK's two halves by a
  `priority: 'low'` fetch into the HTTP cache, where the script tag and the
  worker's `importScripts` find them;
* opening a page pauses it at once: ELK's 430 kB, if on its way, is aborted
  and fetched again later, a small module is left to finish, and nothing new
  starts until the page opened is drawn;
* nothing is fetched for a reader with data saving on or a 2G connection
  (`navigator.connection`), and what has already been loaded for real is
  skipped.

## Routes

All state lives in the URL hash, so every view is a shareable link.

| route | page |
|-------|------|
| `#/graph` | the quotient graph |
| `#/object/<id>` | one object (the id is percent-encoded) |
| `#/document` | the contents of the linear document |
| `#/document/<id>` | the page of one entry of the document |
| `#/progress` | dashboard and time slider |
| `#/blog` | the blog's posts, listed |
| `#/blog/<id>` | one post (the id is its file name without the extension) |
| `#/search?query=<keywords>` | the search page; also `radius=all\|statements`, `page=<n>`, `perpage=10\|50\|all` |

There is no page of checks: the site's snapshot carries none (`blueprint
site` empties `derived.checks`, so the reader does not download them), and
`blueprint check` is where they are read. An old `#/checks` link opens the
graph, and a `[slug]` that resolves to nothing is marked as broken but leads
nowhere.

The graph route carries its full view state as query parameters:
`collapse=<kind>`, `expand=<comma separated ids>`, `ekinds=<edge kinds>`,
`status=<derived statuses>`, `q=<search>`, `sel=<selected id>`,
`reduce=0` when *hide implied* is off, `inner=1` when *arcs of contents*
is on, `appendix=0` when *hide appendix* is on, and `hide=<provenance
values>` when the reader hides some (see *Provenance* below).

The graph is drawn from `graphModel` in `model.js`: the snapshot without the
objects of a kind with `graph = "never"` (the built-in `matter`, `hidden` and
`reference`), and, while *hide appendix* is ticked, without those of a kind
with `graph = "optional"` (the built-in `appendix`). Either takes everything
below it in any collapse order, its proofs and every relation touching it
along (`outOfGraph`), so every view, consistency state and reduction is that
of a blueprint in which they were never written. The checkbox is offered only
when the snapshot has an appendix. The document, the object pages and the
progress page read the whole snapshot; there an appendix or matter is a
section and a hidden object is text (see below), and an object the graph
never draws says so instead of offering *Show in graph*.

### Provenance

A project that declares `[site.provenance]` (`docs/cli.md`;
`project.provenance` in the snapshot, `provenanceOf` in `model.js`) names
one attribute whose values say where a statement comes from, each with a
light colour and a dark one (derived from the light one by `darkFill` when
the project gives none). Without it nothing here shows and the graph is
drawn as it always was.

* The graph fills a node with its value's colour (`provenanceFill` in
  `graph.js`; style.css takes `--pv` or, under a dark colour scheme,
  `--pv-dark`, set inline on the node). The fill then means the provenance
  alone: the status tints give way to the plain fill, and the status keeps
  its coloured outline, a little heavier, and the dashes of `missing`; the
  key at the foot of the stage calls the statuses *outline*. A collapsed
  section with no value of its own is filled with a band per value as wide
  as its share of what is inside (`provenanceMixOf`: every node of the
  whole subtree counts once, by its own value, the walk going through
  statements, proofs and relations alike), and a band in the plain fill for
  the unmarked ones (headings apart); a statement without a value is never
  banded, and an expanded section is never filled, its contents showing
  their own.
* The toolbar has, beside *Collapse all* and outside the *Filters* fold, a
  chip per value in its colour with its label: the key to the fills and a
  checkbox. Unticked, the objects of that value leave the graph with the
  relations touching them and their proofs (`outOfGraph`'s `hideValues`),
  as a part does, but what is below them or their proofs stays:
  `graphModel` puts what has no parent left under the nearest ancestor
  still drawn (`liftedEdges`), through further hidden ones, and what has
  one keeps that one alone. A section (not a statement) without a value of
  its own left with nothing drawn below it goes too, in one pass from the
  bottom up, so
  hiding what is published leaves the skeleton of the new argument, new
  lemmas refining a published theorem included. `hide=` keeps the choice in
  the URL.
* The document's headings, the object page and the graph's side panel set
  a badge with the value's label on its colour after the kind badge
  (`provenanceBadge` in `app.js`), whether or not the progress is shown.

By default the graph draws, for two nodes A and B (statements and collapsed
sections, at any depth; an expanded section is a box, never an end), an arc
A → B exactly when

1. A, or something inside A, has an arc to B itself, or
2. A itself has an arc to B or to something inside B.

An arc between two things both shut inside other nodes is not drawn, and an
arc stands for every relation between its ends, however many, with no count
on it; its tooltip names them. A test checks the rule against `ownEdges`
over many expanded sets (`model.test.mjs`).

Each visible object draws its own arcs (`ownEdges` in `model.js`): an object
is drawn when every end of it is visible as itself, not lifted to the
collapsed object it is hidden in. So a collapsed section shows the edges
declared on the section and not those of the statements inside it. A
relation with one end visible as itself is drawn too, its other end on the
collapsed section that end is shut in: open a
section, and a statement inside it that uses something in a section still
shut gets an arc to that section (and the other way round), which can be
opened in turn to see where it lands. Between two shut sections nothing of
their contents is drawn. An edge object with contents of its own (one
that can be expanded) stays whatever its ends, as the way into them. The arcs
still carry their consistency state: solid when the contents witness the
section's edge, short dashes when nothing inside does. *Arcs of contents*
(off by default) draws the full quotient of DESIGN.md §3 instead, the hidden
statements' edges lifted onto their sections and in longer dashes where no section edge
declares them; the status line counts the arcs of contents it hid.

Of the two options that change which arcs are drawn, *hide implied* is on
by default and *arcs of contents* off; the *Filters* button carries its dot
while the arcs of contents are on.

*Hide implied* (on by default; untick it for every arc) draws the transitive
reduction of the graph as drawn: an arc is left out when a longer path of the
same kind already joins its ends, so of "A uses B, B uses C, A uses C" only
the first two are drawn.
The reduction (`transitiveReduction` in `model.js`) works

* per kind: a path implies an arc only of its own kind;
* on the quotient after the kind and status filters, so an arc is never hidden
  in favour of a path the reader cannot see, between collapsed sections just
  as between leaves;
* through junctions: src end → junction → tgt end is a path, but a junction
  and its spokes are never hidden themselves, since they carry more than
  reachability;
* in the model's src → tgt direction, which for a kind drawn `arrow =
  "reverse"` gives the same answer;
* on the condensation when there are cycles, where the reduction is not
  unique: arcs inside a cycle are never hidden, an arc between two strongly
  connected components only when a third component lies between them, and
  two arcs joining the same pair of components are both kept.

Hiding everything it says loses no reachability. The status line counts the
arcs it hid.

Every unfolding or folding — a node's + or −, a double click, the side
panel's button, *Collapse all*, *↑ Back to …*, a link that opens a section —
fits the new graph into the stage, as *Fit* does (`draw` in `graph.js`); a
filter, the search or a selection keeps the view where the reader left it.

Expanding a section enters it: the level it was opened from — every node,
title and arc drawn outside it — is faded, as selecting a node fades what is
not its neighbourhood, but stays clickable and reachable with Tab. Arcs with
one end inside the section are not faded, so the arrows across its boundary
still show. The reader goes back up with *↑ Back to …* at the top left of the
stage or the section's own −. Going down another level does the same again,
one level at a time. The section entered is the innermost of the open ones
when they nest one inside the next (`enteredSection` in `graph.js`); with
sections open side by side there is no one level to be in and nothing is
faded.

The top bar has two rows. The first is the title, the tabs and, at its
right, *Show progress* and the progress bar, which wrap under the tabs as a
whole when the row is short of room rather than crowd the title. The second
is the search box and *Export PDF*, at its right, on every page but the
graph; on the graph
it is the graph's toolbar instead, set as that row is: the same padding, the
line above it inset as between the two rows, and its controls the size and
colour of the top bar's (`html[data-view="graph"]` in `style.css`; app.js
sets `data-view`, and index.html already before the page loads, so the
graph never shows the second row while it loads).

The graph opens on the graph alone. Of the toolbar only *Collapse all*, the
highlight search, Fit, `+` and `−` show; the edge, *hide implied* and
status filters fold behind *Filters*, which
carries a dot while anything is filtered out. The side panel is shown beside
it; *Hide sidebar* at the right end of the toolbar hides it, and the stage
takes its column, and *Show sidebar* brings it back. The
statistics at the foot of the stage are hidden (how many nodes and links, what is
hidden, what is expanded): *Show statistics*, beside it, shows them, and
*Hide statistics* hides them again; while a layout runs the line shows
anyway, to say how much is being laid out. The three choices are the
reader's, kept in `localStorage` (`blueprint.graph.tools`,
`blueprint.graph.side` and `blueprint.graph.stats`, `shown` or `hidden`; no
choice is hidden for the filters and the statistics, shown for the side
panel).

The side panel of a selected node heads with its title, a link to the
document's page with the node's level, scrolled to it, where every link to it
in the document leads (in the graph's collapse kind); what the document leaves
out leads to its object page instead. Beside the title is its kind; under it
an *Open in document* link to the same place (*Open object page* when that is
the object page), then its status, but not its id. Its prose comes next, folded like the listings
after it (*Incident objects*, *Hidden inside*): all three start shut. Whether
each is open is kept while the reader clicks from node to node.

The progress route carries the "All countable objects" listing's search and
filters, so a filtered listing is a link too: `q=<search>`, `kind=<kind>`,
`status=<derived status, or none, or unproved>`, `under=<id>` (objects that id
is an ancestor of, at any depth, in the collapse order), next to
`collapse=<kind>`. Typing and picking rewrite these silently and rebuild only
the table, not the page.

## On a phone

Below 900px wide the graph page keeps the whole window for the graph, and
nothing changes on a wider screen:

* the toolbar is one row (*Filters*, *Collapse all*, the highlight search,
  Fit, `+`, `−`), wrapped in two on the narrowest phones; unfolded, what is
  behind *Filters* is a row of its own below;
* the side panel is a sheet over the bottom of the graph, there only while
  something is selected, whatever *Show sidebar* was set to on a wide screen
  (the button is not offered). Its bar minimises it to the title, with
  its kind, and the *Expand/Collapse* button, or closes it, which deselects. A node tapped under
  the sheet is panned up into view;
* two fingers pinch to zoom about their midpoint and pan; one finger pans;
* a double tap on a node expands or collapses it. It is counted by the page
  (`DOUBLE_TAP_MS` in `graph.js`), since a touch browser's own `dblclick` is
  missing (iOS) or unreliable, and is ignored after a touch.

## Search

The search is the Stacks project's (<https://stacks.math.columbia.edu/search>):

* the **box in the top bar**, "search the document", is a form, with no list
  under it: Enter opens the search page with what is in it, or the object
  page when it is exactly an object's id, as a Stacks tag does
  (`quickSearch` in `app.js`). `/` focuses it from anywhere that is not
  taking text, Escape gives the keyboard back. The graph has no such box
  (its top bar is the toolbar): there `/` focuses its highlight search. While the search page is on
  screen the two boxes say the same, whichever is typed in;
* the **search page** (`search.js`, `#/search?query=…`) has the form again,
  "Keywords", a Search button and *Search all objects* or *Search only
  statements*; then "15 results (now showing results 1–10)", the results ten
  to a page (or 50, or ∞, beside them) with pages « 1 2 3 4 5 … 43 », and the
  query syntax in a few lines. The results are read in the document's order,
  along the default collapse order, and set as its tree: each under the
  chapters and sections it is read in, which are repeated as context on every
  page of results, a proof or a step under what it is read with, and what the
  document does not hold at the end. Text between statements is found as the
  chapter or section it is read in, listed once however much of its text
  matches (`headingsForText`). Each line is "Lemma 2.1.3: Title", its number
  a link into the document, as its references are: a chapter or a section to
  the page it heads, under its own title, a proof to the statement it
  proves, anything else to its section's page, scrolled to it; only what the
  document does not hold goes to its object page. A query with an unquoted
  hyphenated word gets the Stacks project's hint under the count: "If the
  keyword pro-etale is not giving you the results you expect, then try
  searching for "pro-etale"" (`model.queryAlternative`). A triangle folds what is under an entry (*Expand all*,
  *Collapse all*), and a statement's magnifier shows the statement itself,
  rendered, in place of its line.

The page's matcher is `model.fullTextSearch`, whole words in the syntax of
SQLite's full-text queries, which is what the Stacks project runs on
(`model.parseQuery`): the words are all wanted, `ideal*` matches every word
it begins, `"double quotes"` make a phrase, `-word` leaves out what has it (so
an unquoted `quasi-compact` asks for *quasi* but not *compact*), and `OR`
between two terms wants either. It looks through id, title, the Lean
declaration names in `attrs.lean` and body, split into words once per
snapshot (letters and digits, lowercased, accents dropped, so `Nat.succ_le` is
the phrase `nat succ le` and `cech` finds Čech, and TeX's accents go too, so
`pro-\'etale` is `pro etale`). Unlike SQLite, a hyphenated word is also found
written as one (`model.compoundWords`): `proetale` finds "pro-étale" and
`quasicompact` "quasi-compact", where the Stacks project only suggests the
hyphenated spelling from a fixed list; the phrase `"pro-etale"` finds
"proetale" in turn. Neither uses regular expressions: the Stacks project's
search is SQLite's full-text index. *All objects* leaves out the
bare sugar edges (a `uses/a/b` with no title and no prose of its own repeats
the ids of `a` and `b`); *statements* are the nodes that are neither a
section nor text (`model.isStatement`).

The pages that filter as the reader types keep the substring matcher,
`model.search`, which a word typed halfway still finds: a case-insensitive
substring match over the same fields, ranked in that spirit (exact id or
title, exact Lean name, id, title, part of a Lean name, body; within a tier
statements before edges and shorter ids first), over a lowercase index built
once per snapshot. Two places use it:

* the graph's highlight (`q=`). A node that matches itself is outlined in
  the highlight colour, with a glow; a node with matches hidden inside it (a
  collapsed object's contents, a statement's proof) carries their count in a
  badge on its top left corner (`model.hiddenHits`), so a node that does both
  shows both. Every other node is dimmed. The legend explains the two marks
  while a search is on;
* the progress listing's search box, combined with its kind, status and
  "under" filters (`model.filterListing`).

### The blog

A project with `[site] blog` in `blueprint.toml` has a *Blog* tab after
*Progress* (`blog.js`; `docs/cli.md` says what goes in the directory).
`blueprint site` lists the posts in `blog.json` beside the snapshot,

```jsonc
{ "posts": [ { "id": "02-paper", "title": "Notes on a paper", "author": "A. Author",
               "date": "2026-11-05",
               "body": "Markdown", "pdf": "02-paper.pdf" } ] }
```

each field but `id` and `title` left out when the post has none, and copies
the directory into the site as `blog/`. The page is set as the document's:
the posts in the sidebar on the left (`.doc-layout`, `nav.toc` and
`ul.toc-levels`, set as the document's), one row
each, the one open marked `current`. `#/blog` lists them with their authors
and dates and a *PDF* tag on those that hold one. `#/blog/<id>` is the post: its title,
author, date and, with `[site] visits`, its number of visits, its words rendered as an object's prose is (`renderBody`), every
address in them read in `blog/` (`resolveUrls` in `intro.js`), then its PDF
in an `<iframe>`, the browser's own viewer, with *Open the PDF* and
*Download* links above it for a browser that shows none, and at the foot the
previous and next posts and *All posts*. Without `blog.json`, or with no
posts in it, the tab stays hidden (`index.html` has it `hidden`) and the
page, opened all the same, says there is no blog.

### Edit mode

The graph can be reorganised in the browser and written out as LaTeX
(`../docs/graph-edit.md`).  It is opt-in: *Edit graph* behind the graph's
Filters, or `?edit=1` in the page's address (before the `#`); no bare key
enters it.  Until then nothing of it is fetched, and the pages
call into it only through `app.editor`, which is `null`: the graph, its side
panel and the object pages draw exactly what they draw without it.  While it
is on, `app.snapshot` and `app.model` are the edited blueprint (the snapshot
with the edit log replayed), so every page shows the edits; leaving it puts
the snapshot back.  It stays on across reloads of the tab
(`sessionStorage`, `blueprint.editing`), and the log is kept in
`localStorage` (`blueprint.edits:<project>:<snapshot address>`).

### Comments

Every object page ends with a comment section, after the Stacks project's: a
name, a comment in Markdown with LaTeX maths and `[label]` references, a
preview, and the comments so far (`comments.js`). Every page of the document
ends with the same section, under its bottom pager: a chapter's or a section's
page has the thread of its own entry, the one its object page shows, and the
top page, `#/document`, a thread of its own, `:document` (a colon is no slug
character, so no object is expected to be named so). They are kept by `comments-server.py`, which
`blueprint serve` runs instead of a plain static server when `python3` is at
hand: it serves the site and answers `GET`/`POST api/comments/<id>`, keeping
one JSON file per object under `--comments` (default `<root>/comments`), and
`%3Adocument.json` for the top page of the document. A comment is public or
private, as the reader chooses: the server keeps both and answers with the
public ones alone, numbered among themselves. With `[site.comments]` it keeps
them on Zulip instead, posting as a bot of its own environment, so the page
never sees the bot (`docs/cli.md`). The page names neither Zulip nor its
channel and links to neither: it says only that every comment is posted to
the background, and a comment's title is plain text. A site served elsewhere finds its comment
server in `comments-config.json` (`server`). Comment
HTML is parsed in an inert document and cut down to the tags markdown produces
before it is shown. Served without that server, the section says comments are
unavailable. `blueprint site` leaves the script out of the published site. The same
server makes PDFs on demand for the Export PDF dialog (`POST api/export`,
`../docs/pdf-export.md`).

With `[site] visits` (`"visits": true` in `comments-config.json`) the same
server counts the visits: `countVisit` in `comments.js`, called once at boot,
posts to `api/comments/:visits` unless the tab's `sessionStorage` says its
visit is counted already (`blueprint.visitCounted`, set when the server took
it), so one tab is one visit, reloads included; the Progress page asks
`GET api/comments/:visits` (`visitCount`) and shows the number as a
`.stat.visits` in a row of its own under the status bar, hidden on a site
that does not count.  A post of the blog counts its own visits the same way,
once per tab (`postVisits`, `{"post": id}` and `?post=<id>`), and shows them
as `.blog-visits` under its date.

### The document's pages

The document is the reading order of DESIGN.md §6, numbered as a paper is,
in two series: the headings by their place among the headings alone ("Section
4.1.2"), every statement as "n.m", n its chapter and m its place among all the
statements of that chapter, whatever sections lie between ("Definition 4.14";
`documentOutline` in `model.js`). The document is split into pages along the
collapse order.
`#/document` is the top level written out — usually the chapters — with the
text between them. `#/document/<id>` writes out one entry and the levels
below it. An entry whose children are not on the page links on to its own
page by a *Show details 1.2 →* link beside its title. Each page has breadcrumbs up
its chain, back to the top, its previous and next siblings, and the contents
in a sidebar. The siblings are those of its own layer, as its number counts
them: a heading's are the headings beside it, a statement's the statements,
so section 4.1 has no previous section even when a statement of chapter 4
stands before it, and the last section of a chapter no next one. A top-level
entry with nothing under it (an introduction, say) has its own page too.

`hide_content = true` (or `"yes"`) in an entry's front matter leaves it off
its parent's page: its heading and its prose, and a repeat of it, are not
written out there, while on a page that writes out more than one level its
children still are. It is read on its own page, which is unchanged, so every
link to it — a contents row, the sidebar, a reference, an old `?focus=` —
leads there (`isHiddenEntry` and `documentLevelOf` in `model.js`). Its number
and its place in the contents and the sidebar stay. Only an entry with
entries under it has a page to be read on: elsewhere `blueprint check`
reports the attribute (`hide-content-without-page`) and the site ignores it.
The PDF export leaves the same prose out (below), but keeps the heading line
of a heading, which a PDF read straight through needs.

`serial` in an entry's front matter sets its number (`serialOf` in
`model.js`): `serial = "A"` (or a whole number) numbers it `A` and what is
inside it under `A` — sections `A.1`, statements `A.1`, …, the nearest
entry with a `serial` heading the series of what lies in it — and `serial =
false` leaves it unnumbered, its heading, its contents row, its breadcrumb
and the pager showing its title alone, and what is inside it numbered `1`,
`2`, … on its own. It takes no place among its siblings. A reference to an
unnumbered entry reads its title (`referenceOf`, `referenceText`), here and
in the PDF.

The table of contents is a page of its own, `#/contents` (`contents.js`), the
*Contents* tab of the top bar: the headings of the document as a tree, along
the same order and under the same numbers, a row per chapter, section and
subsection (an appendix too) with its number, title and progress, each a link
to the page its entry heads (below). Statements, proofs, relations and the
text between them have no row: they are read on the pages the headings lead
to (`isContentsEntry` in `model.js`). Beside a row with headings below it is a
small triangle that unfolds them, and folds them again; the tree opens on the
top level, and what the reader unfolded is kept while the site is open. A
row's entries are built when it is first unfolded.

A row of the contents, of the contents page or of the sidebar, leads to the
page its entry heads (`documentPageOf` in `model.js`, `documentPageHref` in
`app.js`): chapter 2 to the page of 2, with 2.1, 2.2, … written out, at its
top. A section with nothing under it, which heads no page, leads to the page
it is read on, scrolled to it (`?focus=`). A heading is one link, the kind, the number and
the title together, and it stays where it is: clicked, it is scrolled to the
top of the page it is on, whatever page and whatever entry, the page's own
title and a repeated entry's included, and the link says so (`?focus=`).
*Show details 1.2 →* beside it leads on to its own page, and the object page is a
step aside, on the small *object* link.

Every other link to an entry — a cross reference in prose, *In the document →*
on an object page, the title in the graph's side panel — leads to
its *level* (`documentLevelOf` in `model.js`): the page of its parent, which
writes out the entry and its siblings, scrolled to it (`?focus=`) — for a
chapter, the top of the document (`#/document?focus=<id>`); a reference whose
level is the page open only scrolls. The sidebar (`levelSidebar` in
`document.js`) lists, as the contents page does, only the headings, as an
outline (`nav.toc.toc-outline`): the contents unfolded down to the level the
page writes out, every level along the chain to it listed whole. So on
2.1's page the sidebar is 1, 2, 3, … with 2 unfolded on 2.1, 2.2, …, and 2.1
on 2.1.1, 2.1.2, …. Reached by such a link, it shows the entry gone to
opened on its own sections, and a statement gone to opens the section it is
under. A section of the page on screen is only scrolled to and opened, and
the link updated, without rebuilding the page; the page's own entry scrolls
to the top, and folds its entries away (another click unfolds them). A page
reached otherwise — by a *Read* line, the breadcrumbs, a number — has its
own sections unfolded under its chain, and a section with no section under
it is shown opened among its siblings. Query parameters, which a link may
carry (the page itself has no controls for them):

* `collapse=<kind>`: the collapse order to read along (default: the
  snapshot's `defaultCollapse`). The outline, the numbers and the pages are
  all of that order;
* `depth=<n>|all`: how many levels below the page are written out on it
  (default 1). On the top page `depth=1` writes out the chapters, `depth=2`
  the chapters with their sections, and `depth=all` is the whole document on
  one page;
* `focus=<id>`: scroll to that entry. If the page does not show it, the route
  is replaced by its level: its parent's page, or the top level written out
  for a chapter, a step's being its source's (`documentLevelOf` in
  `model.js`). That is what keeps every link written before the split,
  `#/document?focus=<id>`, working.

What is in the document, the numbers and the pages are pure functions of the
snapshot (`documentOutline`, `documentLevelOf`, `documentPageShows`,
`documentPageEntries` in `model.js`), tested in `test/model.test.mjs`. An
object with several parents in the order is written out under its first parent
and repeated under the others as a pointer back to it; the repetition carries
the first occurrence's number and takes none of its own, so every object has
exactly one number.

A `hidden` object with nothing under it is *text*, as the Stacks project has
it: the lines that open a section, or a paragraph between two lemmas, that
belong to no statement. It is set where its `order` puts it, as bare prose with
no heading, no kind word and no number, and takes no number from its
siblings, so the lemma after the lines that open section 2 is still 2.1.
Text at the top level — an abstract, an introduction — is read at the top of
the document, between the chapters, and a link to it goes there. It is not
in the contents, the pager or the sidebar, and a `[slug]` link to
it keeps its title rather than reading "Section 2.1".

### Proofs

A proof (`DESIGN.md` §2.5) is set right after the statement it proves, as
"*Proof.* … ∎", with the steps filed under it, and has no number of its own:
a reference to it, its `?focus=` and its page are its statement's. The
statement's object page shows its proofs the same way. The "Proof." line is
not a link: a click on it folds or unfolds the proof.

A proof whose file is moved, to another section's directory or given an
`order` of its own, is read there instead, as any node is (`proofPlacement`
in `model.js`): an entry of that section, set as "*Proof of Theorem 2.1.* … ∎"
(or "*Proof.*" when it still follows its statement), folded like every proof,
with no number and taking none from its siblings, and in neither the contents
nor the sidebar. Its `?focus=` and its page are then its own place's. Only the
reading moves: the collapse order, and so the graph, are as before.

A proof that lemmas refine has details of its own, and so is an entry of the
document, numbered and with a page, its details below it. The collapse order
puts it nowhere (a proof is below no statement), so it is read right after
its statement, as the statement's first entry (`detailedProofs` in
`model.js`), rather than at the top of the document. A step filed under a
step — a relation between relations — is set inside the step it starts
from.

Every proof is a `<details class="proof">` (`proofDisclosure` in `app.js`)
whose summary is its "Proof." line, so one click folds or unfolds one proof,
and *Fold proofs* / *Unfold proofs* (on object pages with a proof) does all
of them. Proofs start folded; the choice is kept in `localStorage`
(`blueprint.proofs`). A blueprint not yet migrated to proof objects gets the
same: `renderBody` turns a body's `## Proof` heading and what follows it, up
to the next heading of the same level, into that disclosure.

In the graph a proof
is never drawn: it stands for its statement (`view.anchor` in `model.js`), so
the `uses` written on it are arcs of the statement — declared while the
statement is visible, derived for whatever it is collapsed into otherwise —
and it is listed under the statement's "Hidden inside". A lemma that refines
a proof is a detail of the proof's statement (`collapseOrder` lifts it there):
expanding the statement shows it, and the document sets it under the
statement.

### The look

The site has one style, `style.css`. Its last section, *the look*, sets it
after Kiran Kedlaya's notes on prismatic cohomology, a PreTeXt book: Open
Sans and Roboto Serif (from Google Fonts, `@import`ed at the top of the
sheet), one deep blue, square corners. It overrides the rules above it where
the two differ, and was once the *Outline* entry of a *Style* menu that also
offered a default, Drafting, Article, Textbook and PreTeXt; the menu, those
styles, `?theme=` and `[site] theme` are gone. The document's sidebar
(`toc-outline`) is drawn as an outline: each entry under a hairline, each
level indented, a blue bar beside the chain and the entry opened, this page
shaded. The page keeps the wide margins (the sidebar at the left, the text
across the rest), not PreTeXt's narrow column in the middle.

### Hiding the progress

The site opens with everything that says how far the formalization has got
hidden from the graph and the document, so a reader sees the mathematics
alone: the status badges (and whether a Lean declaration exists), the
progress bars, the top bar's percentage, and in the graph the status colours
of the nodes, the status filter and the fills of the key. Object pages and
preview cards follow the same choice. *Show progress* in the top bar brings it
all back, and *Hide progress* takes it away again. The Progress tab and its
page are not affected: the page shows its counts, chart, time slider and
tables, with their bars and badges, whichever the reader chose. A status
filter in a graph link waits until the progress is shown. The choice is the
reader's, kept in `localStorage` (`blueprint.progress`, `shown` or `hidden`;
no choice is hidden); while it is hidden `<html>` carries
`data-progress="hidden"`, and `app.showProgress` is false for the pages.

### The intro

A project may open its site on an introduction (`[site.intro]` in
`blueprint.toml`, `project.intro` in the snapshot, see `docs/cli.md`): one
node in the middle of an empty screen, drawn as the graph draws its nodes,
with the project's Markdown in it — maths, `[slug]` references, pictures and
HTML of its own (`intro.js`). The graph is laid out behind it meanwhile. A bar
along its foot runs down its duration (default 3 s), then it shrinks and fades
into the graph; a click, Escape, Enter or Space ends it at once, and a link in
it is still followed. With `prefers-reduced-motion` it only fades.

* It is shown on the way in only: when the site is opened at its landing
  page, the bare graph (`/`, `#/graph`). A link to anything else, a graph
  with parameters included, opens straight on it, and `?intro=0` in the
  page's URL leaves it out anywhere.
* The top bar's icon, the website's mark or the project's logo, plays it
  again, on the landing page where it ends (`watchBrand` in `app.js`); the
  title beside it is still the link to the graph, as the icon of a project
  with no intro is.
* A relative address in it (`![](assets/logo.png)`, a `<video src>`) is
  resolved against the directory holding `blueprint.json`, which is where
  `blueprint site` copies the project's `[site] assets` directory, as
  `assets/`.

With `zoom` pictures it is a short zoom instead (`playZoom` in `intro.js`).
The body is a title over the faded background; after its hold it flies into
the top bar, where `#project-title` is, and the top bar, the graph's tools
and the legend fade in (`intro-playing`, `intro-chrome` and `intro-landed`
on `<html>`). Meanwhile every layer, the background, each picture and last
the graph's own `<svg>`, grows by `ZOOM` per step out of and into the middle
of the graph's stage, each step quick at first and settling slowly
(`zoomProgress`, `SETTLE`; `zoomLayers`; steps of lengths of their own grow
by `zoomFactors`, less for a shorter one). A layer
fades out, and the next in, within the first `CROSSFADE` of a step, and a
picture at rest takes at most `PICTURE_FIT` of the stage, so that it is gone
before it fills the screen. A title `<svg>` with SMIL animations is paused at
time 0 and played as the intro opens, without the title growing in (`.film`).
While it plays, the page only downloads the snapshot: reading it and drawing
the graph, which keep the page busy for a second or more, wait for the title
to have played (`held`, `before` of `loadInto`), so the title never stops in
mid-stroke; it stays at its end until the graph is drawn. The title, and the
zoom, run on clocks of their own that go on frame by frame, at most
`MAX_FRAME_MS` a frame (`filmFrame`), so a busy moment or a hidden tab holds
them rather than letting them skip ahead.
A title element marked `data-intro-logo` lands on the top bar's logo
instead of the title on its title (`intro-logo` on `<html>`: the logo shows
from `intro-landed` on, the title with the bar). The
pictures are drawn by `sketch` in `graph.js`, with the graph's ELK options,
shapes and classes. The zoom starts only once the graph is drawn (the
`graphdrawn` event of `graph.js`): `blueprint site` writes the intro to
`intro.json`, which `index.html` asks for beside the snapshot, so the title
is up at once and a large snapshot is waited for under it, with a bar under
the title once the wait is long; without `intro.json` it starts once the
snapshot is in. On the landing page `index.html` asks for the snapshot only
once the intro has started, or is known to be none (`blueprintSnapshotGo`),
so that on a narrow line its bytes do not come before the intro's few small
files. Until `intro.json` has answered, `index.html` keeps the page
blank (`intro-pending`), and with an intro it stays blank, rather than
showing "Loading blueprint…", until the intro starts, and `showIntro` lifts that only once the zoom has
hidden the top bar, which would otherwise be drawn for a frame. With `prefers-reduced-motion` the layers only fade.

### Cross references

A `[slug]` in prose reads the way a paper's cross reference does: the lead
word the document sets the object under and its number, "Definition 1.2.1",
"Section 2.3" (`referenceOf` in `model.js`; the word is the kind's name,
capitalised, for every kind alike). The numbers are those of the active
collapse order: the document's `collapse=`, the graph's `collapse=`, and the
default order on the object page. The slug stays the link's tooltip.

* A click jumps to the level of what it names. In the document, and from
  object pages, the intro and preview cards, that is the document's page with
  it and its siblings, scrolled to it, as its heading leads: "Section 2" to
  the page with sections 1, 2, 3, …, "Lemma 2.1" to the one with 2.1, 2.2, ….
  When that is the page already open, a click scrolls. The object page is one
  click further, on the *object* link beside the entry's heading.
* In the graph's side panel and its cards it is the level of the graph the
  object is drawn at: the sections above it opened, the object itself too
  when it has contents (so the reader is in it), and the object selected; the
  rest of the view (filters, collapse order) is kept.
* When the prose already says the word, "by Lemma [lem-x]" or "Chapter
  [sec-x]", only the number is added, so it does not read "Lemma Lemma 2.3",
  and the prose's word goes into the link: "Lemma 2.3" and "Chapter 3" are
  each one link, as they are where the prose wrote only `[lem-x]`
  (`referenceNaming` in `model.js`).
* An object the document gives no number keeps its slug as the text: one
  that is not in the flow (a sugar edge with no prose, an object with neither
  prose nor children), or a step, which is read as part of its source. An
  object with several parents is referred to by its one number. A slug that
  resolves nowhere is a broken link exactly as before, and explicit link text,
  `[text](…)`, is markdown's and untouched.
* A reference (kind `reference`) is cited as a paper cites it: `[id]` reads
  "[Del74]", `[a, b]` "[Del74, Del80]", `[a, Exp. X]` "[SGA4, Exp. X]" (the
  `.cite` span, `citationNode` in `app.js`), each label a link to its entry
  with a preview on hover. The document sets the entries as a bibliography:
  unnumbered, under their alphabetic labels, sorted by them
  (`referenceLabels`, `referenceMarkdown` and `parseCitation` in `model.js`).
* A statement's `source`, its attribution to the literature, follows its
  title in its heading in parentheses, "Theorem 4.2. Kato's Euler system
  (Kato [Kat04, Thm. 12.5])", in the document and on its object page, and
  stands alone where it has no title, "Theorem 4.2. (Kato [Kat04, Thm.
  12.5])" (`sourceOf` in `model.js`, `headingSource` and `renderInline`
  in `app.js`). It is inline Markdown outside the heading's link, so its
  citations and references read, link and preview as in a body. The graph's
  labels keep the title alone.

A *quiet link*, `[text](@slug)` in prose, links words of the prose rather
than a number: "every [compact Hausdorff space](@def-ch) is normal" reads
exactly as the prose around it, in its colour and weight, with no underline
(`quietLinks` in `app.js`, `a.quietlink` in `style.css`).

* Under the pointer it is underlined, and its tooltip says what it leads to
  and how: "Definition 1.2 (Ctrl+click to open)". It opens no preview card.
* A click on it does nothing. A click with Ctrl held, ⌘ on a Mac, follows
  it in this tab, to where `[slug]` would lead (`watchQuietLinks`); in the
  document, to an entry of the page on screen, it scrolls there as a
  reference does. While Ctrl or ⌘ is down, the pointer over it is a hand
  (`quiet-follow` on `<html>`).
* Its address is kept in `data-href`, not `href`, so the browser treats its
  words as text: a press and a drag select them rather than drag a link, no
  address shows under the pointer, a middle click opens no tab, and Tab
  passes it by. A touch has no Ctrl: on a phone it is text.
* A slug that resolves nowhere leaves the words plain, with no underline;
  `blueprint check` reports it as `bad-link`. The PDF sets the words alone.
  Comments have no quiet links: their sanitiser drops the `@` address, as
  it drops every address it does not keep.
* Inside a formula, `\href{@slug}{…}` links part of it the same way:
  `$$\href{@def-norm}{\|x\|} = \sqrt{\langle x, x\rangle}$$` links the
  left-hand side alone, with no need to cut the formula in two. It is the
  one `\href` KaTeX is trusted with, and only in prose, a body or a
  statement's `source`, edited or not (`trustQuietHref`,
  `renderMath(…, {prose})`); in a title, often a link itself, and in a
  comment, `\href` stays unsupported as before. KaTeX sets the part linked
  in an `<a>` that `quietLinks` takes as it takes the words' one. A text
  underline would reach only the glyphs on the baseline, in pieces, so there
  the part linked is one box (`.katex a.quietlink`), whose foot, below its
  sub- and superscripts and limits, is the underline; no glyph of the
  formula moves for it. The PDF sets the formula alone (`mathToLatex`).

A *Stacks link*, `[text](stacks:00DV)` in prose or `\href{stacks:00DV}{…}`
in a formula, cites a statement of the Stacks project in words of the prose
(`stacksLinks` in `app.js`). It is set exactly as a quiet link: the same
`quietlink` class, no address (the tag is in `data-stacks`), underlined only
under the pointer, a plain click doing nothing.

* A click with Ctrl held, ⌘ on a Mac, shows the statement in a card against
  the link (`watchQuietLinks`, `showStacksCard` and `stacksCard` in
  `preview.js`): what the Stacks project calls it and its name, "Lemma
  10.20.1" and "Nakayama's lemma", the statement with its maths set, and
  "On the Stacks project ↗" to the tag's page, in a tab of its own. Its
  tooltip says it: "Lemma 10.20.1, Stacks project (Ctrl+click to show)".
* Asked for by a click, the card is *sticky*: it stays when the pointer
  moves off it, and a link the pointer passes over opens no card in its
  place, until Escape, a click elsewhere, a scroll or a change of route. A
  Stacks link inside a hover card opens its card beside it, and both stay.
* The statement is the snapshot's `stacks`, which `blueprint stacks`
  fetched: the website cannot ask the Stacks project itself, whose API
  sends no CORS header. It is the article as the Stacks project hands it
  out, parsed in an inert document (`stacksStatement`); the card copies its
  text into new elements of a short list (paragraphs, lists, emphasis),
  with no attribute but a link's address, made absolute on the Stacks
  project. Its maths is raw TeX that KaTeX sets, but a commutative diagram,
  `\xymatrix`, which KaTeX lacks, becomes a link to the tag's page, where
  the Stacks project draws it.
* An item's tag, `00DW` in Nakayama's lemma, stands for the whole
  statement: its entry in `stacks` has the statement's article and says
  the statement's tag as `in`. The card and the tooltip name the item's
  number after the statement's, "Lemma 10.20.1 (1)"; the item, the element
  of the article with its tag as id, is marked (`li.stacks-item`), and
  when it lies below what the card shows, the card scrolls to it.
* A tag whose statement the snapshot lacks still gets a card, which says so,
  with the link; an address that is no tag leaves the words plain, as a
  broken quiet link (`blueprint check` reports both). Comments have no Stacks
  links, as they have no quiet links; edited prose keeps them. The PDF sets
  the words, or the formula, alone.

### Export PDF

The top bar's **Export PDF** button (also on every document page, next to
its controls; not on the graph, whose top bar is its toolbar) opens a dialog that says what will be exported before anything
is made (`pdf.js`): *this part* — the document page's entry, or the part an
object page's object (or the graph's selection) is read in — or *the whole
blueprint*, which is the default at the top of the document, or *another
part* picked by its number and title; and whether to include appendices,
when the part has any. A PDF is always read along the default hierarchy with
every level below its part, so the dialog asks neither (the command line's
`blueprint export` still takes `--collapse` and `--depth`). It shows how many
entries and proofs that is, and which snapshot it comes from, a historical
one included. *Export PDF* then finds the PDF prepared for exactly that
snapshot and choice (`data/exports/<hash of the snapshot's bytes>/`, made by
`blueprint site --pdf`), or has the local server of `blueprint serve` make
it, checks that what came back is a PDF, and downloads it, with *Open in a
new tab* and the TeX source next to it. Failing that it says why — nothing
prepared, the server has no TeX, TeX failed in a named object, with its log
— and still hands out the TeX source, which the page writes itself. A second
click while one export runs does nothing; Escape closes the dialog and gives
the focus back. What is in the PDF and in what order is the document's
(`export/latex.js` reads `documentOutline`); `../docs/pdf-export.md` is the
reference.

### Previews

Resting the pointer on a link to an object — a `[slug]` reference in prose, a
title in a listing, anywhere on the site — opens a card with that object's
statement, the way a hover preview works on a wiki (`preview.js`):

* the reference as it reads here ("Theorem 2.2") and the title, the status,
  what an edge joins, the prose with its maths and its own references (a proof
  in it starts folded), the slug, and *Open →* to the object page. Not the
  Lean names: a statement formalised by many declarations would leave its
  prose no room in a card of a fixed size, so they have a card of their own
  (below);
* it opens after the pointer has rested 300 ms, so a link passed over on the
  way elsewhere opens nothing, and closes 250 ms after the pointer has left
  both the link and the card, so the pointer can cross into the card to scroll
  it or follow a link in it;
* a reference inside a card opens a card of its own, so a chain of
  references can be followed without leaving the page; moving back into an
  outer card closes the ones opened from it;
* the card goes below the link, or above it when there is more room there, and
  is never taller than that room; Escape, a click outside the cards, a scroll
  of the page and a change of route close every card, and so does following a
  link in one, once it has been followed;
* a link focused with the keyboard opens its card too. A touch has no hover,
  so on a phone a tap follows the link, as before;
* not previewed: a broken reference and an object title in a heading (the
  document writes the object out right under it). A proof's "Proof." line is
  not a link at all.
  The link's tooltip (its slug) is held back while the pointer is on it, since
  the card says the same and the tooltip would cover it.

In the document, the heading of every object with Lean declarations carries a
small **Lean** mark after its title, with their number when there are
several ("Lean 2"). It is a link to the object page, where the declarations
are set out with their signatures; a click or a tap goes there. Resting on
it or focusing it opens a card of the same kind listing the declarations:
each name, a link to the object page too, with its kind and status from the
Lean facts and, when the snapshot has a `project.docgen`, *docs ↗* to its
doc-gen4 page.

It is one set of listeners on the document, so it covers every page without
the pages knowing about it.

## Files

| file | contents |
|------|----------|
| `index.html` | the shell: the early request for the snapshot, CDN tags, module preloads, top bar (with the quick search form), banner, `#app` mount point |
| `style.css` | everything visual, light and dark via `prefers-color-scheme` |
| `model.js` | **pure** logic: indexing, collapse orders, views, the quotient, consistency states, the document outline and its pages, progress, search (the substring matcher and the search page's full-text one), the progress listing's filters. No DOM, no fetch |
| `app.js` | data loading, hash router, the top bar's search box, and the DOM helpers handed to the pages in the `app` context object |
| `highlight.js` | **pure**: syntax highlighting for fenced code (Lean), the runs `app.highlightCode` colours; the site's own, no library |
| `graph.js` | ELK compound layout plus hand-written SVG rendering, pan/zoom, filters, side panel |
| `object.js` | the object page |
| `comments.js` | the comment section, at the foot of an object page and of every page of the document |
| `contents.js` | the table of contents: the document as a tree that unfolds, each row a link into the document |
| `document.js` | the linear document, one page per entry of the collapse order |
| `progress.js` | the dashboard, the hand-drawn SVG line chart, the time slider, and the searchable, filterable listing of every countable object |
| `search.js` | the search page, after the Stacks project's: the form, the results as the document's tree, the pages, results per page and the query tips |
| `intro.js` | the project's intro, shown over the landing page while the graph is laid out under it |
| `prefetch.js` | fetching what the reader may open next, one file at a time, while the browser is idle |
| `preview.js` | the card a link to an object opens while the pointer rests on it, the card of Lean names the document's "object" link opens, and the card of a Stacks project statement a Stacks link shows on Ctrl+click |
| `pdf.js` | the Export PDF button and dialog: the part, the detail, finding or making the PDF, the TeX source |
| `edit.js`, `edit.css` | edit mode (`../docs/graph-edit.md`): loaded only when the reader enters it (*Edit graph* behind the graph's Filters, `?edit=1`); the bar, the menus, the dialogs, the side panel's editor, the log in `localStorage` |
| `edit-model.js` | **pure**: the editor's operations as a log of changes over the snapshot, replayed by `applyOps`; the summary, the checks, the edit file |
| `export/latex.js` | **pure**: a part of the document as a LaTeX document — the request, the plan (order, shared objects, depth), the TeX. Imported by the dialog and by the command line |
| `export/blueprint-tex.js` | **pure**: the whole (edited) blueprint as a `leanblueprint` LaTeX document that `blueprint import-latex` reads back: the editor's *Export TeX* |
| `export/markdown-tex.js`, `export/unicode.js` | **pure**: a body's Markdown and maths as LaTeX; the characters pdfLaTeX is told about |
| `export/sha256.js` | SHA-256, where the browser has no `crypto.subtle`; the name of a snapshot's export directory |
| `export/cli.mjs`, `export/store.mjs`, `export/compile.mjs`, `export/zip.mjs` | node only: the command line, the `data/exports` store, TeX in a sandbox, the source archive |
| `comments-server.py` | the local server `blueprint serve` runs: the site plus the comments API (not copied into the site) |
| `sample/blueprint.json` | a hand-written snapshot exercising every feature |
| `sample/data/` | four fake historical snapshots and their index |
| `sample/paper/blueprint.json` | the snapshot of `examples/paper`, the PDF export's fixture, regenerated with `lake exe blueprint build --root examples/paper -o web/sample/paper/blueprint.json` and checked by `./test.sh` |
| `test/dom-shim.mjs` | a minimal DOM, so the page modules can run under node |
| `test/gen-large.mjs` | generates a synthetic snapshot the size of a real project |
| `test/bench.mjs` | the performance harness (indexing, quotient, ELK, pages) |
| `sample/real/blueprint.json` | a snapshot produced by the Lean tool itself, kept as a second fixture, regenerated with `lake exe blueprint build --root examples/induction --facts examples/induction/lean-facts.json -o web/sample/real/blueprint.json` and checked by `./test.sh` |
| `test/browser/` | the pre-deploy sweep: the whole site driven in real headless Firefox and Chromium (`test/browser/README.md`) |
| `test/model.test.mjs` | unit tests for `model.js` and `highlight.js` |
| `test/app.test.mjs` | tests for the parts that need a DOM: KaTeX options, the document pages and their lazy rendering, the ELK worker and its fallbacks, the progress filters, the top bar's search and the search page, the link previews, the Export PDF dialog and the intro |
| `test/export.test.mjs` | the PDF export without TeX: selection, order, numbers, depth, shared objects, proofs, text, appendices, references, maths, escaping, images, the store and the command line's errors |
| `test/export-compile.test.mjs` | the PDF export with TeX (skipped without pdflatex): real PDFs read back, TeX errors, the sandbox, the time limit |
| `test/edit.test.mjs` | the editor's operations, undo, the edit file and the TeX export; with `BLUEPRINT_BIN`, the round trip through `import-latex` and `build`, and with pdflatex, that the TeX compiles |
| `test/browser/edit-sweep.mjs` | edit mode in headless Chromium with real input, reading mode compared with a site built without it (`test/browser/README.md`) |

Both samples can be opened directly:

```
http://localhost:8000/?data=./sample/blueprint.json    # with history slider
http://localhost:8000/?data=./sample/real/blueprint.json
```

Page modules never import each other; they import `model.js` for logic and
receive everything DOM-shaped through the `app` object, so the dependency graph
stays a tree.

## Pinned dependencies

| library | version | source |
|---------|---------|--------|
| KaTeX (css, js, auto-render) | 0.16.11 | cdnjs |
| marked | 12.0.2 | cdnjs |
| elkjs (`elk-api.js` on the page, `elk-worker.min.js` in the worker, `elk.bundled.js` only for the fallback) | 0.9.3 | jsDelivr — elkjs is not published on cdnjs |

KaTeX and marked are tags in `index.html`; elkjs is not, since only the graph
needs it: `graph.js` adds its tags itself when the graph is first shown (the
pin and the hashes are `ELK_CDN`, `ELK_API` and `ELK_BUNDLE` there). Each tag
carries an `integrity` hash. The worker half is not a tag: it is fetched by
`importScripts` from the same pinned directory (see below), so it carries no
SRI hash.

### How layout runs

elkjs ships as two halves that talk to each other over one fixed protocol
(`{id, cmd: 'register' | 'layout', …}` out, `{id, data}` or `{id, error}`
back): `elk-api`, the `ELK` class on the page, and `elk-worker.min.js`, the
layouter itself, which claims `self.onmessage` for that protocol as soon as it
is loaded in a worker. `elk-api.js` is the page half alone, 9 kB, and is
what the page loads; `elk.bundled.js` is both halves in one file, 1.6 MB, and
is fetched only when the layout has to run on the main thread.

`graph.js` pairs them the way elkjs intends:

* the worker's whole program is `importScripts("…/elk-worker.min.js")`, from
  the same pinned directory as the page half, built into a `Blob`, so the
  deployment stays a directory of static files: no worker script to serve,
  still no build step;
* the page lays out with
  `new ELK({ workerFactory: () => new Worker(blobUrl) })`, so elkjs's own
  protocol runs on both sides.

Layout of a few thousand nodes therefore happens *beside* the page rather than
freezing it. The site is served plainly (nginx, GitHub Pages: no
`Content-Security-Policy` anywhere in this repository or added by those
servers), so `blob:` workers and a cross-origin `importScripts` are both
allowed.

What must **not** be done — and was, until it hung a real browser — is to load
`elk.bundled.js` inside the worker and run a protocol of one's own on top of
it. In a worker context (no `document`, a `self`) the bundle's worker half
takes `self.onmessage` for elkjs's protocol and exports no in-thread worker, so
`new ELK()` *inside* the worker throws and every message in any other protocol
is dropped without an answer: the page waits for ever.

Every way this can still go wrong ends on the main thread, in
`elk.bundled.js`'s in-thread mode (`new ELK()` with no worker at all), fetched
then, with a yield to the event loop around it so the status line is painted
first:

* `Worker`, `Blob` or `URL.createObjectURL` missing, or construction refused by
  a CSP that forbids `blob:` workers or the cross-origin `importScripts`;
* the worker raising an `error` event;
* the layout promise rejecting;
* a watchdog: no answer within 4 s plus 2 ms per node and edge, after which the
  worker is terminated and never used again. The fixed part can be overridden
  with `window.BLUEPRINT_LAYOUT_DEADLINE_MS`, which is how the tests avoid
  waiting for it.

A failure anywhere on that path — in the layouter, or in the drawing that
follows a successful layout — replaces "laying out N nodes…" with a red line in
the graph pane saying what happened, and leaves the page able to try again.

## Maths

Bodies are rendered with KaTeX auto-render, with `$…$`/`$$…$$` *and*
`\(…\)`/`\[…\]` as delimiters. Project-wide macros come from the snapshot:

```jsonc
"project": { "katexMacros": { "\\Fbar": "\\overline{\\mathbf F}_q",
                              "\\cover": "\\mathcal{#1}" } }
```

They are passed to every auto-render call on the site — object pages, the
document, the graph's side panel — by `app.katexOptions()`, which is the single
place those options are built. `throwOnError` is off, so a formula KaTeX cannot
parse is left as red source text and the rest of the page renders normally.

If a CDN is unreachable the app degrades rather than dies: without marked the
prose is shown as preformatted text, without KaTeX the maths is left as source,
and without elkjs the graph page explains that it needs it while the other
pages keep working.

## Code

A body's fenced block is code (`../docs/cli.md`, *Code*): marked writes it as
`<pre><code class="language-lean">`, maths and `[slug]` links are never looked
for in it, and `renderBody` hands it to `highlightCode`, which cuts the code
of a language `highlight.js` knows into `span.hl-<type>` runs (`keyword`,
`comment`, `string`, `number`, `sorry`, `attribute`, `symbol`).  `style.css`
colours them with the `--hl-*` tokens, set for light and dark mode.  The
tokenizer is some 150 lines of the site's own rather than a highlighting
library: the site stays static files with nothing new to pin, and it only
needs the snippets a blueprint shows.  Any other language is left plain
monospace.  A comment keeps its code block's `language-…` class through the
sanitiser, so code in a comment is highlighted too.

## Tests

```sh
nix-shell -p nodejs_22 --run "node test/model.test.mjs"   # pure logic
nix-shell -p nodejs_22 --run "node test/app.test.mjs"     # the pages, in a DOM shim
nix-shell -p nodejs_22 --run "node test/export.test.mjs"  # the PDF export's TeX
nix-shell -p nodejs_22 texliveMedium poppler-utils --run "node test/export-compile.test.mjs"
```

`model.js` is deliberately free of DOM references so the whole of DESIGN.md §3
— collapse orders, upward-closed views, `rep`, the display rule, junctions and
the declared/derived/both table — is testable in node without a browser. It
also covers the caches: views and quotients are memoised, and the tests check
that expanding and collapsing never hands back an answer computed for a
different expanded set.

`app.test.mjs` runs the real page modules against `test/dom-shim.mjs`, with
marked, KaTeX and ELK replaced by stand-ins that record what they were asked to
do. It is what checks the KaTeX options, that the document view renders lazily,
and that the graph really drives a Blob worker that loads elk-worker.min.js —
with a `bp`-free graph, over elkjs's protocol — and that every way that can
fail (workers blocked, the worker silent, the layout rejected, the drawing
throwing) ends in a drawn graph or a visible error rather than a page stuck on
"laying out…".

Given a copy of elkjs it also runs the real `elk-worker.min.js` in a node
worker thread behind a small `self`/`importScripts` shim and drives it with the
real `ELK` class from `elk.bundled.js`, which is the check that the two halves
are paired correctly — the stand-ins cannot show that:

```sh
curl -sLo /tmp/elk.bundled.js    https://cdn.jsdelivr.net/npm/elkjs@0.9.3/lib/elk.bundled.js
curl -sLo /tmp/elk-worker.min.js https://cdn.jsdelivr.net/npm/elkjs@0.9.3/lib/elk-worker.min.js
nix-shell -p nodejs_22 --run "node test/app.test.mjs --elk=/tmp/elk.bundled.js"
```

Without `--elk` (or `BLUEPRINT_ELK`) that one check is skipped and says so.

### In real browsers

Neither of those can fail on a legend that has covered the graph, a `hidden`
element that still takes 15px, or a click that pointer capture swallowed: a DOM
shim has no layout, no cascade and no input. `test/browser/sweep.mjs` drives the
deployed site in headless Firefox (geckodriver) and Chromium (DevTools
protocol) with real pointer, keyboard and wheel events and asserts against the
DOM the browser built, one `PASS`/`FAIL` line with its evidence per check.
**Run it before every deploy**; see `test/browser/README.md`.

```sh
nix-shell -p python3 --run "python3 -m http.server 8765 --directory _site" &
nix-shell -p firefox geckodriver chromium nodejs_22 \
  --run "node test/browser/sweep.mjs --browser=firefox,chromium"
```

## Performance

A real blueprint is a few thousand objects. `test/gen-large.mjs` generates a
deterministic snapshot of that shape (~3,300 nodes in a three-level hierarchy,
~3,300 `refines` edges, ~1,500 `uses` edges) and `test/bench.mjs` measures the
whole pipeline against it:

```sh
curl -sLo /tmp/elk.bundled.js https://cdn.jsdelivr.net/npm/elkjs@0.9.3/lib/elk.bundled.js
nix-shell -p nodejs_22 --run "node test/bench.mjs --elk=/tmp/elk.bundled.js"
```

Without `--elk` (or `BLUEPRINT_ELK`) the layout rows are skipped and the rest
still runs; `BLUEPRINT_BENCH_FULL=1` adds the fully expanded layout, which
takes a couple of seconds.

The shape the pages are built for:

* the graph's default view is the fully collapsed one — the top of the
  hierarchy, tens of nodes. Everything below it arrives as the reader expands
  into it, a section at a time; there is no *Expand all*, and only a link
  whose `expand=` names every section puts thousands of nodes on screen;
* the document is split into pages, so a page is one level of the hierarchy
  rather than the whole project; and a page that is still large (a section
  with hundreds of statements, or `depth=all`) appends its headings a chunk
  per frame and renders a section's prose when it scrolls into view, so
  opening it costs a screenful;
* `quotient`, `rep` and the incidence lookups are linear, with the ancestor
  chains precomputed once per collapse kind and views and quotients memoised;
* search works off an index built once per snapshot (lowercase text for the
  substring matcher, the words of each field for the search page), so a
  query is one pass over it (a few milliseconds on a real blueprint, edges
  included), and every box that filters as the reader types waits for a pause
  in the typing before it asks; the search page renders a statement only when
  its magnifier is clicked;
* the progress listing sorts the countable objects once per snapshot, and a
  filter change rebuilds only its table, at most 300 rows of it until "Show
  all" is pressed.
