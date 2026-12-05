import Std.Data.HashSet

/-!
# Core data model

One sort of thing: the `Object`.  Nodes, edges, hyperedges and edges between
edges are all objects, distinguished only by their `boundary`.

See `DESIGN.md` §2.
-/

namespace Blueprint

/-! ## Small utilities -/

/-- Replace every occurrence of `pat` in `s` by `repl`. -/
def replaceAll (s pat repl : String) : String :=
  if pat.isEmpty then s else String.intercalate repl (s.splitOn pat)

/-- Sort an array of strings, dropping duplicates.  The duplicates go first,
because `Array.qsort` is quadratic in a run of equal elements. -/
def sortDedup (xs : Array String) : Array String := Id.run do
  let mut seen : Std.HashSet String := {}
  let mut uniq : Array String := #[]
  for x in xs do
    unless seen.contains x do
      seen := seen.insert x
      uniq := uniq.push x
  return uniq.qsort (fun a b => a < b)

/-! ## Attribute values -/

/-- A value of an object attribute: string, number, boolean or array of strings. -/
inductive AttrValue where
  /-- A string. -/
  | str   (s : String)
  /-- An integer. -/
  | int   (n : Int)
  /-- A floating point number. -/
  | float (f : Float)
  /-- A boolean. -/
  | bool  (b : Bool)
  /-- An array of strings. -/
  | strs  (xs : Array String)
  deriving Inhabited, BEq

namespace AttrValue

/-- View an attribute value as a list of strings. -/
def asStrings : AttrValue → Array String
  | .str s  => #[s]
  | .strs xs => xs
  | _ => #[]

/-- View an attribute value as a single string, if it is one. -/
def asString? : AttrValue → Option String
  | .str s => some s
  | _ => none

/-- Human readable rendering, used in CLI output and error messages. -/
def toString : AttrValue → String
  | .str s   => s
  | .int n   => ToString.toString n
  | .float f => ToString.toString f
  | .bool b  => if b then "true" else "false"
  | .strs xs => "[" ++ String.intercalate ", " xs.toList ++ "]"

instance : ToString AttrValue := ⟨AttrValue.toString⟩

end AttrValue

/-! ## Objects -/

/-- One entry of an object's boundary: a role name and the id of an object. -/
structure BoundaryEntry where
  /-- The role this boundary entry fills. -/
  role : String
  /-- The id of the object sitting in that role. -/
  id : String
  deriving Inhabited, BEq

/-- Where an object came from. -/
structure Source where
  /-- Path of the file, relative to the project root. -/
  file : String
  /-- `true` for objects created by sugar rather than written out. -/
  anonymous : Bool := false
  deriving Inhabited, BEq

/-- An object: a node, an edge, a hyperedge, or an edge between edges. -/
structure Object where
  /-- Stable human readable identifier. -/
  id : String
  /-- Name of a kind declared in the schema. -/
  kind : String
  /-- Ordered list of (role, object id) pairs; empty for a node. -/
  boundary : Array BoundaryEntry := #[]
  /-- Attributes permitted by the kind, sorted by key. -/
  attrs : Array (String × AttrValue) := #[]
  /-- Informal prose, Markdown with LaTeX. -/
  body : String := ""
  /-- Provenance. -/
  source : Source
  /-- `0` for a node, else `1 + max` of the depths of the boundary. -/
  depth : Nat := 0
  deriving Inhabited, BEq

namespace Object

/-- Look up an attribute. -/
def attr? (o : Object) (k : String) : Option AttrValue :=
  (o.attrs.find? (fun p => p.1 == k)).map (·.2)

/-- An attribute as an array of strings (`[]` if absent). -/
def attrStrings (o : Object) (k : String) : Array String :=
  match o.attr? k with
  | some v => v.asStrings
  | none => #[]

/-- Set (or replace) an attribute, keeping `attrs` sorted by key. -/
def setAttr (o : Object) (k : String) (v : AttrValue) : Object :=
  let attrs := (o.attrs.filter (fun p => p.1 != k)).push (k, v)
  { o with attrs := attrs.qsort (fun a b => a.1 < b.1) }

/-- The ids appearing in a given role. -/
def role (o : Object) (r : String) : Array String :=
  (o.boundary.filter (fun e => e.role == r)).map (·.id)

/-- The single id in role `r`, if there is exactly one. -/
def role1? (o : Object) (r : String) : Option String :=
  match o.role r with
  | #[x] => some x
  | _ => none

/-- Source of a binary edge. -/
def src? (o : Object) : Option String := o.role1? "src"

/-- Target of a binary edge. -/
def tgt? (o : Object) : Option String := o.role1? "tgt"

/-- The object this one is *attached* to, when its boundary is exactly one
object (a proof and its statement, `DESIGN.md` §2.5). -/
def attachedTo? (o : Object) : Option String :=
  match o.boundary with
  | #[e] => some e.id
  | _ => none

end Object

/-! ## Schema -/

/-- A role cardinality such as `1`, `0..1`, `1..`, `2..`. -/
structure Cardinality where
  /-- Minimum number of boundary entries in this role. -/
  min : Nat := 0
  /-- Maximum number of entries, `none` for unbounded. -/
  max : Option Nat := none
  deriving Inhabited, BEq

namespace Cardinality

/-- Render a cardinality the way it is written in `blueprint.toml`. -/
def toString (c : Cardinality) : String :=
  match c.max with
  | some m => if m == c.min then ToString.toString c.min
              else s!"{c.min}..{m}"
  | none => s!"{c.min}.."

instance : ToString Cardinality := ⟨Cardinality.toString⟩

/-- Does `n` satisfy the cardinality? -/
def admits (c : Cardinality) (n : Nat) : Bool :=
  c.min ≤ n && (match c.max with | some m => n ≤ m | none => true)

end Cardinality

/-- A role declared by a kind. -/
structure RoleSpec where
  /-- The role name, e.g. `src`. -/
  name : String
  /-- How many objects may sit in this role. -/
  card : Cardinality := {}
  /-- Kinds allowed in this role; empty means any kind. -/
  kinds : Array String := #[]
  deriving Inhabited, BEq

/-- The declaration of a kind: roles, attributes, constraints, display hints. -/
structure KindSpec where
  /-- The kind's name. -/
  name : String
  /-- Declared roles, in the order used for deriving ids. -/
  roles : Array RoleSpec := #[]
  /-- Permitted attribute keys. -/
  attrs : Array String := #[]
  /-- Constraints, drawn from `acyclic` and `unique`. -/
  constraints : Array String := #[]
  /-- May drive views (see `DESIGN.md` §3). -/
  collapse : Bool := false
  /-- Contributes to progress fractions. -/
  countable : Bool := false
  /-- Usable as a front matter key. -/
  sugar : Bool := false
  /-- Optional display hint. -/
  color : Option String := none
  /-- Display hint for binary kinds: `forward` draws the arrow `src → tgt`,
  `reverse` draws it `tgt → src`.  Only the picture changes, never the data. -/
  arrow : String := "forward"
  /-- Display hint for the website's graph: `always` draws objects of this
  kind, `optional` draws them unless the reader hides them (an appendix),
  `never` leaves them to the document alone.  An object the graph leaves out
  takes everything below it in a collapse order, and every relation touching
  it, along.  `through` leaves out the object and the relations touching it
  but not what is below it, which then stands as if it were not there (a
  part of the document).  Only the picture changes, never the data. -/
  graph : String := "always"
  deriving Inhabited, BEq

namespace KindSpec

/-- Is `c` among the kind's constraints? -/
def hasConstraint (k : KindSpec) (c : String) : Bool := k.constraints.contains c

/-- Find a role declaration by name. -/
def role? (k : KindSpec) (r : String) : Option RoleSpec := k.roles.find? (·.name == r)

/-- A binary kind has exactly the two roles `src` and `tgt`. -/
def isBinary (k : KindSpec) : Bool :=
  k.roles.size == 2 && k.roles[0]!.name == "src" && k.roles[1]!.name == "tgt"

/-- A node kind has no roles. -/
def isNode (k : KindSpec) : Bool := k.roles.isEmpty

end KindSpec

/-- The schema: all kinds plus the default collapse kind. -/
structure Schema where
  /-- All declared kinds, sorted by name. -/
  kinds : Array KindSpec := #[]
  /-- The kind used by `view` when none is given. -/
  defaultCollapse : Option String := none
  deriving Inhabited, BEq

namespace Schema

/-- Look up a kind by name. -/
def kind? (s : Schema) (n : String) : Option KindSpec := s.kinds.find? (·.name == n)

/-- Insert or replace a kind, keeping `kinds` sorted by name. -/
def insertKind (s : Schema) (k : KindSpec) : Schema :=
  let kinds := (s.kinds.filter (·.name != k.name)).push k
  { s with kinds := kinds.qsort (fun a b => a.name < b.name) }

/-- Names of all collapsible kinds. -/
def collapseKinds (s : Schema) : Array String :=
  (s.kinds.filter (·.collapse)).map (·.name)

/-- Names of all kinds usable as front matter sugar. -/
def sugarKinds (s : Schema) : Array String :=
  (s.kinds.filter (·.sugar)).map (·.name)

/-- The collapse kind to use by default: `defaultCollapse` if set, else the
first collapsible kind. -/
def mainCollapse? (s : Schema) : Option String :=
  match s.defaultCollapse with
  | some k => some k
  | none => s.collapseKinds[0]?

end Schema

/-! ## Project and blueprint -/

/-- A box of one of the pictures the website's intro zooms through on its way
to the graph, `nodes` of a `[[site.intro.zoom]]`: drawn as the graph draws an
object of `kind`, with `title` in it. -/
structure IntroNode where
  /-- What the picture's `arrows` call it; its title when not given. -/
  id : String
  /-- The text in the box. -/
  title : String
  /-- The kind it is drawn as, which gives its shape and kind mark. -/
  kind : String := "section"
  deriving Inhabited, BEq, Repr

/-- One picture the website's intro zooms through on its way to the graph,
`[[site.intro.zoom]]` in `blueprint.toml`: a few boxes, laid out and drawn as
the graph lays out and draws its nodes. -/
structure IntroLayer where
  /-- Its boxes, in the order the layout keeps where it can. -/
  nodes : Array IntroNode := #[]
  /-- Its arrows, each drawn from the first id to the second. -/
  arrows : Array (String × String) := #[]
  deriving Inhabited, BEq, Repr

/-- One value of the provenance attribute, a `[[site.provenance.values]]`:
what the attribute says (`"published"`), how the website names it, and the
light fill the graph gives the objects that carry it. -/
structure ProvenanceValue where
  /-- The attribute's value, as the front matter writes it. -/
  value : String
  /-- What the graph's legend and the badges call it; the value when not given. -/
  label : String
  /-- The fill of its nodes, a light `#rgb` or `#rrggbb`. -/
  color : String
  /-- The fill under a dark colour scheme; empty for one the website derives
  from `color`. -/
  dark : String := ""
  deriving Inhabited, BEq, Repr

/-- The statement of a Stacks project tag, as the Stacks project's API hands
it out (`https://stacks.math.columbia.edu/data/tag/<tag>/content/statement`):
the `<article>` of a lemma, a definition, a theorem and so on, its heading
("Lemma 10.20.1 (Nakayama's lemma).") included, its maths raw TeX.  The
website takes the words out of it, keeping only harmless markup. -/
structure StacksStatement where
  /-- The tag, four digits and capital letters: `00DV`. -/
  tag : String
  /-- The environment, `lemma` for `<article class="env-lemma">`. -/
  kind : String
  /-- The article, as fetched: for an item, the statement's. -/
  html : String
  /-- For the tag of an item of a statement's list, `00DW`, the tag of the
  statement it is in, `00DV`, whose article `html` is; empty for a statement. -/
  parent : String := ""
  deriving Inhabited, BEq, Repr

/-- Project level configuration from `blueprint.toml`. -/
structure Project where
  /-- Short name. -/
  name : String := "blueprint"
  /-- Human readable title. -/
  title : String := ""
  /-- Directory holding the Markdown sources, relative to the root. -/
  dir : String := "blueprint"
  /-- Modules `blueprint extract` imports when the command line names none;
  `[lean] modules` in `blueprint.toml`. -/
  leanModules : Array String := #[]
  /-- Module prefixes the dependency walk of `blueprint extract` descends
  through; `[lean] descend` in `blueprint.toml`.  Empty means the roots of the
  imported modules. -/
  leanDescend : Array String := #[]
  /-- KaTeX macro definitions, `[katex.macros]` in `blueprint.toml`: the macro
  name with its backslash, and the definition KaTeX is to use for it.  Sorted
  by name; handed to the website as `project.katexMacros`. -/
  katexMacros : Array (String × String) := #[]
  /-- `[site] numbering`: how the website numbers a statement that lies inside
  another statement.  Empty (or `"flat"`) numbers every statement of a chapter
  in one series, whatever its depth; `"nested"` numbers a statement inside a
  statement within it, `n.m.k` under `n.m`.  Handed to the website as
  `project.numbering`. -/
  numbering : String := ""
  /-- `[site] pdfDetails`: whether the PDF export writes out details, the
  entries inside a statement (a statement refining a statement, text inside
  one, and what is below them).  With `false` its PDFs say nothing of them:
  a reference to one reads as one to the statement it lies in.  Handed to the
  website as `project.pdfDetails`, only when `false`. -/
  pdfDetails : Bool := true
  /-- `[site] pdfScopes`: what a PDF may be made of, besides the whole
  blueprint: kinds, every entry of which may be, say `["part", "chapter",
  "appendix"]`, and object ids, that entry alone (an introduction whose kind
  it shares with the references); the export dialog offers no other part,
  `blueprint site --pdf` prepares none, and a request for one is refused.
  Empty for every entry with entries below it.  Handed to the website as
  `project.pdfScopes`, only when not empty. -/
  pdfScopes : Array String := #[]
  /-- `[site] pdfReferences`: `"all"` ends every PDF with the whole
  bibliography, on pages of its own; `"cited"` or empty (the default) with the
  entries it cites and does not write out in place.  Handed to the website as
  `project.pdfReferences`, only when not empty. -/
  pdfReferences : String := ""
  /-- `[site] logo`: a picture the website shows left of the title in its top
  bar, the address of a file the site serves (`assets/…`); empty for the
  website's own mark.  Handed to the website as `project.logo`. -/
  logo : String := ""
  /-- `[site] logoInk`: draw `logo` in the colour of the title, as a mask, so
  that a one-colour logo follows the style and dark mode; otherwise it is
  shown with its own colours.  Handed to the website as `project.logoInk`. -/
  logoInk : Bool := false
  /-- Where the Lean sources of the packages pinned in `lake-manifest.json`,
  next to `blueprint.toml`, are on GitHub: the directory a package's sources
  sit in under the root (`.lake/packages/<name>/`), its repository
  (`https://github.com/owner/repo`) and the revision it is pinned to.  A
  declaration's file in the Lean facts is relative to the root, so one below
  such a directory is that file of the repository at that revision.  Read by
  `load` from the manifest, not from `blueprint.toml`; empty without one.
  Handed to the website as `project.sources`. -/
  sources : Array (String × String × String) := #[]
  /-- The statements of the Stacks project tags the prose links to, as
  `blueprint stacks` fetched them into `stacks.json` next to
  `blueprint.toml`, sorted by tag.  Read by `load` from that file, not from
  `blueprint.toml`; empty without one.  The snapshot carries those of the
  tags still linked to, as `stacks`. -/
  stacks : Array StacksStatement := #[]
  /-- `[site] docgen`: where the doc-gen4 documentation of the Lean code is
  served, the address its module pages hang off
  (`<docgen>/Mathlib/Order/Basic.html`).  The website links a declaration's
  name to `<docgen>/<its module, as a path>.html#<its name>`; empty for no
  links.  Handed to the website as `project.docgen`. -/
  docgen : String := ""
  /-- `[site.provenance] attr`: the front-matter attribute that says where a
  statement comes from, the published literature, a modification of it, or
  the project itself.  Empty when the project declares no `[site.provenance]`.
  Every node kind permits it, and `blueprint check` holds its values to
  `provenanceValues`.  Handed to the website as `project.provenance.attr`. -/
  provenanceAttr : String := ""
  /-- `[[site.provenance.values]]`: the values `provenanceAttr` may take, in
  the order the website's legend lists them.  Handed to the website as
  `project.provenance.values`. -/
  provenanceValues : Array ProvenanceValue := #[]
  /-- What the website shows in the middle of the screen as it opens, before
  the graph: `[site.intro]` in `blueprint.toml`, Markdown with maths, pictures
  and HTML, read from its `file` or given as its `body`.  Empty for none.
  Handed to the website as `project.intro.body`. -/
  intro : String := ""
  /-- `[site.intro] file`: where `intro` is read from, relative to the root.
  `loadConfig` reads it; empty when the body was given inline. -/
  introFile : String := ""
  /-- How long the website shows `intro`, in milliseconds, `[site.intro]
  duration` (given in seconds); `none` for the website's default.  Handed to
  the website as `project.intro.durationMs`. -/
  introMs : Option Nat := none
  /-- `[site.intro] background`: a picture the intro shows faded behind its
  title, the address of a file the site serves (`assets/…`); empty for none.
  Handed to the website as `project.intro.background`. -/
  introBackground : String := ""
  /-- `[site.intro] hold`, in milliseconds (given in seconds): how long a
  zooming intro's title stays before the zoom starts; `none` for the
  website's default.  Handed to the website as `project.intro.holdMs`. -/
  introHoldMs : Option Nat := none
  /-- `[site.intro] step`, in milliseconds (given in seconds): how long each
  step of a zooming intro takes, one length for all or a list of lengths, one
  per step; empty for the website's default.  Handed to the website as
  `project.intro.stepMs`, a number for one length and an array for a list. -/
  introStepMs : Array Nat := #[]
  /-- `[[site.intro.zoom]]`: the pictures the intro zooms through, between its
  title and the graph.  With none, the intro is the single node of `intro`;
  with some, `intro` is the title the zoom starts from.  Handed to the website
  as `project.intro.zoom`. -/
  introZoom : Array IntroLayer := #[]
  /-- `[site] assets`: a directory, relative to the root, of files the website
  serves, such as the pictures of the intro.  `blueprint site` copies it into
  the site as `assets/`.  Empty for none; not part of the snapshot. -/
  assets : String := ""
  /-- `[site] blog`: a directory, relative to the root, of posts the
  website's *Blog* page shows, Markdown and PDFs (`readBlog`).  `blueprint
  site` copies it into the site as `blog/` and lists its posts in
  `blog.json`.  Empty for none; not part of the snapshot. -/
  blog : String := ""
  /-- `[site.comments] zulip`: the address of the Zulip server the comment
  server keeps the website's comments on, rather than in its comment files;
  empty for those.  Not part of the snapshot: `blueprint site` writes it to
  `comments-config.json`, where the comment server reads it, and the comment
  server posts with the bot of `BLUEPRINT_ZULIP_EMAIL` and
  `BLUEPRINT_ZULIP_KEY` in its own environment, which the site never holds. -/
  commentsZulip : String := ""
  /-- `[site.comments] channel`: the Zulip channel the comments are posted to,
  one topic per object. -/
  commentsChannel : String := ""
  /-- `[site.comments] server`: the address of the comment server a site
  served elsewhere (a static host) sends its comments to; empty for the site's
  own, as `blueprint serve` runs it. -/
  commentsServer : String := ""
  /-- `[site] visits`: the Progress page shows how many times the site has
  been visited, each visit (the site opened in a browser tab) counted by the
  comment server. -/
  visits : Bool := false
  deriving Inhabited, BEq

/-- A check produced by `blueprint check`. -/
structure Check where
  /-- `error`, `warning` or `info`. -/
  level : String
  /-- Machine readable code, see `docs/snapshot-format.md`. -/
  code : String
  /-- Human readable explanation, with file paths where useful. -/
  message : String
  /-- Object ids the check is about. -/
  objects : Array String := #[]
  deriving Inhabited, BEq

namespace Check

/-- An error level check. -/
def error (code message : String) (objects : Array String := #[]) : Check :=
  { level := "error", code, message, objects }

/-- A warning level check. -/
def warning (code message : String) (objects : Array String := #[]) : Check :=
  { level := "warning", code, message, objects }

/-- An info level check. -/
def info (code message : String) (objects : Array String := #[]) : Check :=
  { level := "info", code, message, objects }

/-- Rank of a level, for sorting: errors first. -/
def levelRank (l : String) : Nat :=
  if l == "error" then 0 else if l == "warning" then 1 else 2

/-- Deterministic order on checks. -/
def lt (a b : Check) : Bool :=
  let ra := levelRank a.level
  let rb := levelRank b.level
  if ra != rb then ra < rb
  else if a.code != b.code then a.code < b.code
  else if a.objects != b.objects then
    String.intercalate "," a.objects.toList < String.intercalate "," b.objects.toList
  else a.message < b.message

/-- Render as one line. -/
def render (c : Check) : String :=
  let objs := if c.objects.isEmpty then "" else
    " (" ++ String.intercalate ", " c.objects.toList ++ ")"
  s!"{c.level}: [{c.code}] {c.message}{objs}"

end Check

/-- Sort checks deterministically. -/
def sortChecks (cs : Array Check) : Array Check := cs.qsort Check.lt

/-- Are any of these checks errors? -/
def hasErrors (cs : Array Check) : Bool := cs.any (·.level == "error")

end Blueprint

/-- A whole blueprint: configuration, schema and objects. -/
structure Blueprint where
  /-- Project configuration. -/
  project : Blueprint.Project
  /-- The schema. -/
  schema : Blueprint.Schema
  /-- All objects, sorted by id. -/
  objects : Array Blueprint.Object := #[]
  deriving Inhabited

namespace Blueprint

/-- Build a blueprint, sorting the objects by id. -/
def ofObjects (project : Project) (schema : Schema) (objects : Array Object) : Blueprint :=
  { project, schema, objects := objects.qsort (fun a b => a.id < b.id) }

/-- Index of the object with the given id, by binary search over the sorted array. -/
def findIdx? (b : Blueprint) (id : String) : Option Nat :=
  go b.objects.size 0 b.objects.size
where
  /-- Binary search helper, structurally recursive on the fuel. -/
  go : Nat → Nat → Nat → Option Nat
  | 0, _, _ => none
  | fuel + 1, lo, hi =>
    if lo < hi then
      let mid := (lo + hi) / 2
      match b.objects[mid]? with
      | none => none
      | some o =>
        if o.id == id then some mid
        else if o.id < id then go fuel (mid + 1) hi
        else go fuel lo mid
    else none

/-- Look up an object by id. -/
def find? (b : Blueprint) (id : String) : Option Object :=
  match b.findIdx? id with
  | some i => b.objects[i]?
  | none => none

/-- Does an object with this id exist? -/
def contains (b : Blueprint) (id : String) : Bool := (b.findIdx? id).isSome

/-- The kind declaration of an object, if the kind is known. -/
def kindOf? (b : Blueprint) (o : Object) : Option KindSpec := b.schema.kind? o.kind

/-- All objects of a given kind. -/
def ofKind (b : Blueprint) (k : String) : Array Object := b.objects.filter (·.kind == k)

end Blueprint

namespace Blueprint

/-! ## String helpers

The toolchain returns slices from the `trim` family; these wrappers keep
the rest of the code in terms of `String`.
-/

/-- Drop leading and trailing ASCII whitespace. -/
def trim (s : String) : String := s.trimAscii.copy

/-- Drop leading ASCII whitespace. -/
def trimStart (s : String) : String := s.trimAsciiStart.copy

/-- Drop trailing ASCII whitespace. -/
def trimEnd (s : String) : String := s.trimAsciiEnd.copy

/-- Split a string into lines, keeping empty trailing lines out. -/
def splitLines (s : String) : Array String :=
  (s.splitOn "\n").toArray.map fun l =>
    if l.endsWith "\r" then l.dropEnd 1 |>.copy else l

/-! ## Fenced code

A body may hold code as CommonMark fences it: a line of three or more
backticks or tildes, indented at most three spaces and followed by an
optional info string naming the language (```` ```lean ````), then the code,
then a line of at least as many of the same character and nothing else.  An
unclosed fence runs to the end of the body.  What is inside is code, kept as
written: no maths, no `[slug]` links, no headings. -/

/-- The fence a line opens or closes: its character, its length and its info
string.  `none` for a line that is no fence. -/
def fenceOf? (l : String) : Option (Char × Nat × String) :=
  let cs := l.toList
  let ind := (cs.takeWhile (· == ' ')).length
  match cs.drop ind with
  | rest@(c :: _) =>
    let n := (rest.takeWhile (· == c)).length
    let info := String.ofList (rest.drop n)
    -- a backtick fence's info string may not contain a backtick (it would
    -- be a code span)
    if ind ≤ 3 && (c == '`' || c == '~') && n ≥ 3 && !(c == '`' && info.contains '`') then
      some (c, n, trim info)
    else none
  | [] => none

/-- Which lines are fenced code, the fences included. -/
def fencedLines (lines : Array String) : Array Bool := Id.run do
  let mut out : Array Bool := #[]
  let mut open_ : Option (Char × Nat) := none
  for l in lines do
    match open_, fenceOf? l with
    | none, some (c, n, _) =>
      open_ := some (c, n)
      out := out.push true
    | none, none => out := out.push false
    | some (c, n), some (c', n', info) =>
      if c' == c && n' ≥ n && info.isEmpty then open_ := none
      out := out.push true
    | some _, none => out := out.push true
  return out

/-- A body with its fenced code blocks blanked out, line for line: the prose
alone, for what reads links or maths out of it. -/
def proseOf (body : String) : String :=
  let lines := splitLines body
  let fenced := fencedLines lines
  "\n".intercalate (lines.mapIdx fun i l => if fenced[i]! then "" else l).toList

end Blueprint
