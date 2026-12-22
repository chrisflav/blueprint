import Blueprint.Status
import Blueprint.Stacks

/-!
# Validation

Every check of `docs/snapshot-format.md`, with the codes and levels listed
there.  Also computes `depth`.
-/

namespace Blueprint

/-! ## Depth and well-foundedness -/

/-- Boundary adjacency: `adj[i]` are the objects in the boundary of object `i`. -/
def boundaryAdj (b : Blueprint) : Array (Array Nat) :=
  b.objects.map fun o => o.boundary.filterMap fun e => b.findIdx? e.id

/-- `depth x = 0` for a node, else `1 + max` over the boundary.  Objects on a
boundary cycle keep depth `0`; `boundary-cycle` reports them separately. -/
def computeDepths (b : Blueprint) : Array Nat := Id.run do
  let adj := boundaryAdj b
  let n := adj.size
  let mut depth : Array Nat := Array.replicate n 0
  let mut fuel := n
  let mut changed := true
  while changed && fuel > 0 do
    fuel := fuel - 1
    changed := false
    for i in [0 : n] do
      let d := adj[i]!.foldl (init := 0) fun acc j => Nat.max acc (depth[j]! + 1)
      if d != depth[i]! then
        depth := depth.set! i d
        changed := true
  return depth

/-- The blueprint with `depth` filled in. -/
def withDepths (b : Blueprint) : Blueprint :=
  let ds := computeDepths b
  { b with objects := b.objects.mapIdx fun i o => { o with depth := ds[i]!.min b.objects.size } }

/-- Groups of objects that lie on a common cycle of `adj`, deterministically
ordered.  Empty when `adj` is acyclic. -/
def cycleGroups (adj : Array (Array Nat)) : Array (Array Nat) := Id.run do
  let n := adj.size
  let reach : Array (Array Bool) := (Array.range n).map fun i => closure adj adj[i]!
  let mut groups : Array (Array Nat) := #[]
  let mut placed : Array Bool := Array.replicate n false
  for i in [0 : n] do
    if placed[i]! then continue
    if !reach[i]![i]! then continue
    let mut g : Array Nat := #[]
    for j in [0 : n] do
      if reach[i]![j]! && reach[j]![i]! then
        g := g.push j
        placed := placed.set! j true
    groups := groups.push g
  return groups

/-! ## Links in prose -/

/-- Characters that may appear in a slug. -/
def isSlugChar (c : Char) : Bool :=
  c.isAlphanum || c == '-' || c == '_' || c == '/' || c == '~' || c == '.'

/-- Read a `slug]` starting after an opening bracket. -/
private def takeSlug : Nat → List Char → String → Option (String × List Char)
  | 0, _, _ => none
  | _, [], _ => none
  | fuel + 1, c :: rest, acc =>
    if c == ']' then (if acc.isEmpty then none else some (acc, rest))
    else if isSlugChar c then takeSlug fuel rest (acc.push c)
    else none

/-- Skip to just past the closing maths delimiter.  `dbl` says whether the
opening delimiter was `$$`. -/
private def skipMath : Nat → List Char → Bool → List Char
  | 0, cs, _ => cs
  | _, [], _ => []
  | fuel + 1, c :: rest, dbl =>
    if c == '\\' then (match rest with | _ :: r => skipMath fuel r dbl | [] => [])
    else if c == '$' then
      (if dbl then (match rest with | '$' :: r => r | r => skipMath fuel r dbl) else rest)
    else skipMath fuel rest dbl

/-- Scan a body for `[slug]` references.  Maths is skipped: `\mathbf Z[T]`
is not a link, and the website's renderer, which runs KaTeX before looking for
links, does not treat it as one either. -/
private def scanLinks : Nat → List Char → Char → Array String → Array String
  | 0, _, _, acc => acc
  | _, [], _, acc => acc
  | fuel + 1, c :: rest, prev, acc =>
    if c == '$' && prev != '\\' then
      match rest with
      | '$' :: r => scanLinks fuel (skipMath fuel r true) '$' acc
      | r => scanLinks fuel (skipMath fuel r false) '$' acc
    else if c == '[' && prev != '\\' && prev != '[' && prev != '!' then
      match takeSlug (fuel + 1) rest "" with
      | some (slug, rest') =>
        match rest'.head? with
        | some '(' => scanLinks fuel rest c acc
        | some '[' => scanLinks fuel rest c acc
        | _ => scanLinks fuel rest' ']' (acc.push slug)
      | none => scanLinks fuel rest c acc
    else scanLinks fuel rest c acc

/-- The `[slug]` references in a body, in order of appearance.  Fenced code is
skipped: `[Ring R]` in a ```` ```lean ```` block is no link. -/
def extractLinks (body : String) : Array String :=
  let cs := (proseOf body).toList
  scanLinks cs.length cs ' ' #[]

/-- Scan a body for the addresses of links, `[text](<pre>address)`, that start
with `pre`: `@` for a quiet link, `stacks:` for a Stacks link.  The address
after `pre`, up to the closing parenthesis or a title.  Maths is skipped, as
for `[slug]`. -/
private def scanAddresses (pre : List Char) : Nat → List Char → Char → Array String → Array String
  | 0, _, _, acc => acc
  | _, [], _, acc => acc
  | fuel + 1, c :: rest, prev, acc =>
    if c == '$' && prev != '\\' then
      match rest with
      | '$' :: r => scanAddresses pre fuel (skipMath fuel r true) '$' acc
      | r => scanAddresses pre fuel (skipMath fuel r false) '$' acc
    else if c == ']' && prev != '\\' then
      match rest with
      | '(' :: r =>
        if pre.isPrefixOf r then
          let r := r.drop pre.length
          let a := String.ofList (r.takeWhile fun d => d != ')' && !d.isWhitespace)
          scanAddresses pre fuel r '@' (acc.push a)
        else scanAddresses pre fuel rest c acc
      | _ => scanAddresses pre fuel rest c acc
    else scanAddresses pre fuel rest c acc

/-- The targets of the quiet links in a body: `[text](@slug)` in prose, in
order of appearance, then `\href{@slug}{…}`, which links part of a formula;
fenced code skipped.  The website sets one as the words or the formula around
it, followed only by a click with Ctrl held. -/
def extractQuietLinks (body : String) : Array String :=
  let prose := proseOf body
  let cs := prose.toList
  let inMaths := ((prose.splitOn "\\href{@").drop 1).map fun s =>
    String.ofList (s.toList.takeWhile (· != '}'))
  scanAddresses ['@'] cs.length cs ' ' #[] ++ inMaths.toArray

/-- The addresses of the Stacks links in a body, the part after `stacks:`:
`[text](stacks:00DV)` in prose, in order of appearance, then
`\href{stacks:00DV}{…}`, which links part of a formula; fenced code skipped.
As written, for the checks to judge (`stacksTag?`).  The website sets one as
the words or the formula around it, a click with Ctrl held showing the tag's
statement. -/
def extractStacksLinks (body : String) : Array String :=
  let prose := proseOf body
  let cs := prose.toList
  let inMaths := ((prose.splitOn "\\href{stacks:").drop 1).map fun s =>
    String.ofList (s.toList.takeWhile (· != '}'))
  scanAddresses "stacks:".toList cs.length cs ' ' #[] ++ inMaths.toArray

/-- The Stacks project tags a blueprint links to, in its bodies and its
statements' `source`s, sorted: those whose statements `blueprint stacks`
fetches and the snapshot carries. -/
def linkedStacksTags (b : Blueprint) : Array String :=
  sortDedup <| b.objects.flatMap fun o =>
    let src := match o.attr? "source" with
      | some (.str s) => s
      | _ => ""
    (extractStacksLinks o.body ++ extractStacksLinks src).filterMap stacksTag?

/-- Scan for the first parts of bracketed lists, `[a, …]`, that read as an
id (not a number): what a citation `[id, locator]` or `[a, b]` cites first.
Maths is skipped, and so is a link's text, `[a, b](url)`. -/
private def scanCitations : Nat → List Char → Char → Array String → Array String
  | 0, _, _, acc => acc
  | _, [], _, acc => acc
  | fuel + 1, c :: rest, prev, acc =>
    if c == '$' && prev != '\\' then
      match rest with
      | '$' :: r => scanCitations fuel (skipMath fuel r true) '$' acc
      | r => scanCitations fuel (skipMath fuel r false) '$' acc
    else if c == '[' && prev != '\\' && prev != '[' && prev != '!' then
      let inner := rest.takeWhile fun d => d != ']' && d != '[' && d != '\n'
      match rest.drop inner.length with
      | ']' :: after =>
        let first := trim (String.ofList (inner.takeWhile (· != ',')))
        if after.head? != some '(' && inner.contains ',' && !first.isEmpty
            && (first.toList.head?.any Char.isAlphanum) && first.toList.all isSlugChar
            && !first.toList.all Char.isDigit then
          scanCitations fuel after ']' (acc.push first)
        else scanCitations fuel rest c acc
      | _ => scanCitations fuel rest c acc
    else scanCitations fuel rest c acc

/-- The ids that citations with more than one part, `[id, locator]` and `[a, b,
…]`, cite first, in order of appearance.  Ordinary bracketed text reads the
same (`[m, n]`, `[0, 1]`), so only a statement's `source`, which is an
attribution, is checked with it. -/
def extractCitations (text : String) : Array String :=
  let cs := text.toList
  scanCitations cs.length cs ' ' #[]

/-- One bracket's text with `old` renamed `new`: `[old]` itself, and in a
citation, `[a, old, locator]`, every leading id that names a reference
(`isRef`) and is `old`, as the website reads the citation.  The rest, the
locator included, is left alone. -/
def renameInBracket (isRef : String → Bool) (old new inner : String) : String :=
  if inner == old then new else
    let rec go : List String → List String
      | [] => []
      | p :: ps =>
        let t := trim p
        if t.isEmpty || !t.toList.all isSlugChar || !isRef t then p :: ps
        else (if t == old then replaceAll p old new else p) :: go ps
    match inner.splitOn "," with
    | parts@(_ :: _ :: _) => String.intercalate "," (go parts)
    | _ => inner

/-- Rewrite the text of every bracket of a line with `f`. -/
private def renameBrackets (f : String → String) : Nat → List Char → String → String
  | 0, cs, acc => acc ++ String.ofList cs
  | _, [], acc => acc
  | fuel + 1, c :: rest, acc =>
    if c == '[' then
      let inner := rest.takeWhile fun d => d != ']' && d != '[' && d != '\n'
      match rest.drop inner.length with
      | ']' :: after =>
        -- `[text](url)` is a link, and its text no reference
        let text := String.ofList inner
        let text := if after.head? == some '(' then text else f text
        renameBrackets f fuel after (acc ++ "[" ++ text ++ "]")
      | _ => renameBrackets f fuel rest (acc.push c)
    else renameBrackets f fuel rest (acc.push c)

/-- A line of Markdown, a body's or a `source`'s, with every reference to
`old` renamed `new`: `[old]`, the ids of a citation (`renameInBracket`) and
the target of a quiet link, `[text](@old)` and `[text](@old "title")`, and
`\href{@old}{…}` in a formula.  `blueprint rename` rewrites bodies and
sources alike with it. -/
def renameInMarkdown (isRef : String → Bool) (old new line : String) : String :=
  let line := replaceAll line ("](@" ++ old ++ ")") ("](@" ++ new ++ ")")
  let line := replaceAll line ("](@" ++ old ++ " ") ("](@" ++ new ++ " ")
  let line := replaceAll line ("\\href{@" ++ old ++ "}") ("\\href{@" ++ new ++ "}")
  let cs := line.toList
  renameBrackets (renameInBracket isRef old new) cs.length cs ""

/-! ## Structural checks -/

/-- A canonical rendering of a boundary, used for the `unique` constraint. -/
def boundaryKey (o : Object) : String :=
  String.intercalate ";" (o.boundary.toList.map fun e => e.role ++ "=" ++ e.id)

/-- Checks that do not need Lean facts. -/
def structuralChecks (b : Blueprint) : Array Check := Id.run do
  let mut cs : Array Check := #[]
  -- unknown kinds, unknown attributes are partly found while parsing
  for o in b.objects do
    if o.kind.isEmpty then continue
    if (b.schema.kind? o.kind).isNone then
      cs := cs.push <| Check.error "unknown-kind"
        s!"{o.source.file}: object '{o.id}' has unknown kind '{o.kind}'" #[o.id]
  -- `[site] pdfScopes` names kinds and object ids
  for n in b.project.pdfScopes do
    unless (b.schema.kind? n).isSome || b.contains n do
      cs := cs.push <| Check.error "dangling-ref"
        s!"'[site] pdfScopes' names '{n}', which is neither a kind nor an object" #[]
  -- dangling references and boundary shape
  for o in b.objects do
    for e in o.boundary do
      if !b.contains e.id then
        cs := cs.push <| Check.error "dangling-ref"
          s!"{o.source.file}: object '{o.id}' refers to unknown object '{e.id}' in role '{e.role}'"
          #[o.id]
    match b.kindOf? o with
    | none => pure ()
    | some k =>
      -- roles the kind does not declare
      for e in o.boundary do
        if (k.role? e.role).isNone then
          cs := cs.push <| Check.error "bad-boundary"
            s!"{o.source.file}: kind '{k.name}' has no role '{e.role}' (object '{o.id}')" #[o.id]
      -- cardinalities and allowed kinds
      for r in k.roles do
        let ids := o.role r.name
        if !r.card.admits ids.size then
          cs := cs.push <| Check.error "bad-boundary"
            s!"{o.source.file}: object '{o.id}' has {ids.size} object(s) in role '{r.name}' of kind '{k.name}', which requires {r.card}"
            #[o.id]
        if !r.kinds.isEmpty then
          for i in ids do
            match b.find? i with
            | none => pure ()
            | some t =>
              if !r.kinds.contains t.kind then
                cs := cs.push <| Check.error "bad-boundary"
                  s!"{o.source.file}: role '{r.name}' of '{o.id}' may not hold a '{t.kind}' (allowed: {String.intercalate ", " r.kinds.toList})"
                  #[o.id, i]
  -- well-foundedness of the boundary relation
  for g in cycleGroups (boundaryAdj b) do
    let ids := g.map fun i => b.objects[i]!.id
    cs := cs.push <| Check.error "boundary-cycle"
      s!"the boundary relation is cyclic: {String.intercalate " -> " ids.toList}" ids
  -- per kind constraints
  for k in b.schema.kinds do
    if k.hasConstraint "acyclic" then
      let n := b.objects.size
      let mut adj : Array (Array Nat) := Array.replicate n #[]
      if k.collapse then
        -- the order the views use, where a detail of a proof is a detail of
        -- its statement: that can close a cycle the raw edges do not have
        -- (a statement refining a detail of its own proof), and it keeps
        -- every cycle they do have
        adj := (Collapse.of b k.name).parents
      else
        for o in b.objects do
          if o.kind != k.name then continue
          match o.src?, o.tgt? with
          | some s, some t =>
            match b.findIdx? s, b.findIdx? t with
            | some si, some ti => adj := adj.modify si (·.push ti)
            | _, _ => pure ()
          | _, _ => pure ()
      for g in cycleGroups adj do
        let ids := g.map fun i => b.objects[i]!.id
        cs := cs.push <| Check.error "constraint-acyclic"
          s!"kind '{k.name}' is declared acyclic but relates a cycle: {String.intercalate " -> " ids.toList}"
          ids
    if k.hasConstraint "unique" then
      let os := b.ofKind k.name
      let keys := sortDedup (os.map boundaryKey)
      for key in keys do
        let here := os.filter fun o => boundaryKey o == key
        if here.size > 1 then
          let ids := here.map (·.id)
          cs := cs.push <| Check.error "constraint-unique"
            s!"kind '{k.name}' is declared unique but {here.size} objects share the boundary {key}"
            ids
  -- more than one parent under a collapse kind
  for k in b.schema.collapseKinds do
    let c := Collapse.of b k
    for i in [0 : b.objects.size] do
      let ps := sortDedup (c.parents[i]!.map fun j => b.objects[j]!.id)
      if ps.size > 1 then
        let o := b.objects[i]!
        cs := cs.push <| Check.warning "multi-parent"
          s!"{o.source.file}: '{o.id}' has {ps.size} '{k}' parents ({String.intercalate ", " ps.toList}); it is counted under each"
          (#[o.id] ++ ps)
  -- `hide_content`: a yes or a no, and only on what has a page of its own,
  -- which is what has children under some collapse kind
  let hiders := b.objects.filter fun o => (o.attr? "hide_content").isSome
  if !hiders.isEmpty then
    let collapses := b.schema.collapseKinds.map (Collapse.of b ·)
    for o in hiders do
      let says : Option Bool := match o.attr? "hide_content" with
        | some (.bool v) => some v
        | some (.str s) => match (trim s).toLower with
          | "yes" => some true
          | "no" => some false
          | _ => none
        | _ => none
      match says with
      | none =>
        cs := cs.push <| Check.error "bad-attr"
          s!"{o.source.file}: '{o.id}' has hide_content = {(o.attr? "hide_content").get!}; it takes true, false, \"yes\" or \"no\"" #[o.id]
      | some false => pure ()
      | some true =>
        let hasPage := match b.findIdx? o.id with
          | some i => collapses.any fun c => !c.children[i]!.isEmpty
          | none => false
        if !hasPage then
          cs := cs.push <| Check.error "hide-content-without-page"
            s!"{o.source.file}: '{o.id}' hides its content, but nothing is under it, so it has no page of its own to be read on"
            #[o.id]
  -- `serial`: a number of its own (a string or a whole number), or `false`
  -- for none
  for o in b.objects do
    match o.attr? "serial" with
    | none | some (.str _) | some (.int _) | some (.bool false) => pure ()
    | some v =>
      cs := cs.push <| Check.error "bad-attr"
        s!"{o.source.file}: '{o.id}' has serial = {v}; it takes a string or a whole number (its number), or false (no number)" #[o.id]
  -- the provenance attribute of `[site.provenance]`: one of its declared
  -- values, each of which has its colour in the graph
  unless b.project.provenanceAttr.isEmpty do
    let attr := b.project.provenanceAttr
    let values := b.project.provenanceValues.map (·.value)
    let allowed := String.intercalate ", " (values.toList.map fun v => s!"\"{v}\"")
    for o in b.objects do
      match o.attr? attr with
      | none => pure ()
      | some (.str v) =>
        unless values.contains v do
          cs := cs.push <| Check.error "bad-attr"
            s!"{o.source.file}: '{o.id}' has {attr} = \"{v}\", which '[site.provenance]' does not declare; it takes {allowed}" #[o.id]
      | some v =>
        cs := cs.push <| Check.error "bad-attr"
          s!"{o.source.file}: '{o.id}' has {attr} = {v}; it takes a string, one of {allowed}" #[o.id]
  -- links in prose
  for o in b.objects do
    for l in sortDedup (extractLinks o.body) do
      if !b.contains l then
        cs := cs.push <| Check.warning "bad-link"
          s!"{o.source.file}: '{o.id}' links to [{l}], which is not an object" #[o.id]
  -- a statement's `source`: Markdown, a string, with citations as in a body;
  -- its links are checked as a body's, and, an attribution being no place
  -- for an interval or a pair, so is what a citation `[id, …]` cites first
  for o in b.objects do
    match o.attr? "source" with
    | none => pure ()
    | some (.str src) =>
      for l in sortDedup (extractLinks src) do
        if !b.contains l then
          cs := cs.push <| Check.warning "bad-link"
            s!"{o.source.file}: '{o.id}' has a source linking to [{l}], which is not an object" #[o.id]
      for l in sortDedup (extractCitations src) do
        if !b.contains l then
          cs := cs.push <| Check.warning "bad-link"
            s!"{o.source.file}: '{o.id}' has a source citing [{l}, …], which is not an object" #[o.id]
      for l in sortDedup (extractQuietLinks src) do
        if !b.contains l then
          cs := cs.push <| Check.warning "bad-link"
            s!"{o.source.file}: '{o.id}' has a source linking to (@{l}), which is not an object" #[o.id]
    | some v =>
      cs := cs.push <| Check.error "bad-attr"
        s!"{o.source.file}: '{o.id}' has source = {v}; it takes a string, Markdown as in a body" #[o.id]
  -- quiet links in prose, `[text](@slug)`
  for o in b.objects do
    for l in sortDedup (extractQuietLinks o.body) do
      if !b.contains l then
        cs := cs.push <| Check.warning "bad-link"
          s!"{o.source.file}: '{o.id}' links to (@{l}), which is not an object" #[o.id]
  -- Stacks links, `[text](stacks:00DV)`, in prose and in a `source`: a tag,
  -- whose statement `blueprint stacks` has fetched into `stacks.json`
  for o in b.objects do
    let src := match o.attr? "source" with
      | some (.str s) => s
      | _ => ""
    for (text, what) in #[(o.body, "links"), (src, "has a source linking")] do
      for l in sortDedup (extractStacksLinks text) do
        match stacksTag? l with
        | none =>
          cs := cs.push <| Check.warning "bad-link"
            s!"{o.source.file}: '{o.id}' {what} to (stacks:{l}), which is not a Stacks project tag (four digits and capital letters, such as 00DV)" #[o.id]
        | some t =>
          unless b.project.stacks.any (·.tag == t) do
            cs := cs.push <| Check.warning "stacks-unfetched"
              s!"{o.source.file}: '{o.id}' {what} to Stacks project tag {t}, whose statement stacks.json does not have; 'blueprint stacks' fetches it" #[o.id]
  return cs

/-! ## View consistency lints -/

/-- The blueprint as the website's graph has it for its stories: without the
objects of a kind with `graph = "through"` (a part of the document) and the
relations touching them, so what is in a part stands as if it were not
there. -/
def withoutThrough (b : Blueprint) : Blueprint := Id.run do
  let through (o : Object) : Bool := (b.schema.kind? o.kind).any (·.graph == "through")
  let mut gone : Std.HashSet String := {}
  for o in b.objects do
    if through o then gone := gone.insert o.id
  if gone.isEmpty then return b
  -- A relation touching one is gone too, and so is one touching that.
  let mut changed := true
  while changed do
    changed := false
    for o in b.objects do
      if !gone.contains o.id && o.boundary.any (fun e => gone.contains e.id) then
        gone := gone.insert o.id
        changed := true
  return Blueprint.ofObjects b.project b.schema (b.objects.filter fun o => !gone.contains o.id)

/-- `undeclared-edge` and `unwitnessed-edge` for a collapse kind, computed at
the fully collapsed view and at each view expanding a single root. -/
def consistencyChecks (b : Blueprint) (collapseKind : String) : Array Check := Id.run do
  let c := Collapse.of b collapseKind
  let roots := (c.roots).filter fun i => !c.children[i]!.isEmpty
  let views : Array (String × View) :=
    #[("fully collapsed", View.collapsed c)] ++
      roots.map fun r => (s!"expanding '{b.objects[r]!.id}'", View.of c #[r])
  let mut cs : Array Check := #[]
  let mut seen : Array String := #[]
  for (desc, v) in views do
    let q := quotient b v
    for e in q.consistency do
      if e.declared && e.derived then continue
      -- Nothing below either end could have witnessed the edge, so declaring
      -- it is not "planned but not yet elaborated": it is all there is.
      if e.declared then
        let hasDetail (i : String) : Bool :=
          match b.findIdx? i with
          | some j => !c.children[j]!.isEmpty
          | none => false
        if !hasDetail e.src && !hasDetail e.tgt then continue
      let code := if e.declared then "unwitnessed-edge" else "undeclared-edge"
      let key := code ++ "|" ++ e.kind ++ "|" ++ e.src ++ "|" ++ e.tgt
      if seen.contains key then continue
      seen := seen.push key
      let msg :=
        if e.declared then
          s!"under '{collapseKind}' ({desc}): '{e.kind}' edge {e.src} -> {e.tgt} is declared but no detail below witnesses it"
        else
          s!"under '{collapseKind}' ({desc}): a hidden '{e.kind}' edge gives {e.src} -> {e.tgt}, which the coarse story does not declare"
      cs := cs.push <| Check.info code msg #[e.src, e.tgt]
  return cs

/-! ## Checks against the Lean facts -/

/-- The proofs attached to an object (`DESIGN.md` §2.5). -/
def proofsOf (b : Blueprint) (id : String) : Array Object :=
  b.objects.filter fun p => p.kind == "proof" && p.attachedTo? == some id

/-- Do the facts split every Lean name of `o` into what its type and what its
value depend on? -/
def Facts.splitsDeps (f : Facts) (o : Object) : Bool :=
  (f.namesOf o).all fun n =>
    (f.find? n).any fun d => d.typeDeps.isSome && d.valueDeps.isSome

/-- For every Lean name some object claims, the objects claiming it. -/
def leanOwners (b : Blueprint) (f : Facts) : Std.HashMap String (Array String) :=
  b.objects.foldl (init := {}) fun m o =>
    (f.namesOf o).foldl (init := m) fun m n => m.insert n ((m.getD n #[]).push o.id)

/-- The objects that some Lean name of `o` depends on, through `part` of its
facts (`deps`, `typeDeps` or `valueDeps`): the objects owning those
constants, `o` itself left out.  `owners` is `leanOwners b f`. -/
def dependedOn (owners : Std.HashMap String (Array String)) (f : Facts) (o : Object)
    (part : DeclFact → Array String) : Array String :=
  sortDedup <| (f.namesOf o).foldl (init := #[]) fun acc n =>
    match f.find? n with
    | some d => (part d).foldl (init := acc) fun a dep =>
        a ++ (owners.getD dep #[]).filter (· != o.id)
    | none => acc

/-- `missing-lean`, `declared-not-actual`, `actual-not-declared`,
`use-belongs-to-proof` and `use-belongs-to-statement`.

An object's Lean names are those of its `lean` attribute *and* those of the
`attrMap`, the constants tagged `@[blueprint "<its id>"]` (`DESIGN.md` §5).
The `uses` edge `s -> t` is *actual* when some Lean name of `s` depends on
some Lean name of `t`, where `deps` in the facts is already the dependency
graph cut off at mapped constants.

When an object has a proof (`DESIGN.md` §2.5) and the facts split each
declaration's dependencies, the statement's `uses` are compared against
those of the type and the proof's against those of the value; a use
declared on the wrong one of the two is reported as such rather than as
missing on one side and not actual on the other.  Without a proof, or with
facts from before the split, everything declared on the object and its
proofs is compared against all of `deps`. -/
def factChecks (b : Blueprint) (f : Facts) : Array Check := Id.run do
  let mut cs : Array Check := #[]
  -- a `@[blueprint]` tag naming an object that does not exist
  for (n, id) in f.attrMap do
    unless b.contains id do
      cs := cs.push <| Check.error "dangling-ref"
        s!"'{n}' is tagged '@[blueprint \"{id}\"]', but there is no object '{id}'" #[id]
  -- every referenced Lean name must exist
  for o in b.objects do
    for n in o.leanNames do
      match f.find? n with
      | none =>
        cs := cs.push <| Check.error "missing-lean"
          s!"{o.source.file}: '{o.id}' names '{n}', which the extractor did not find" #[o.id]
      | some d =>
        if !d.present then
          cs := cs.push <| Check.error "missing-lean"
            s!"{o.source.file}: '{o.id}' names '{n}', which does not exist in the Lean environment"
            #[o.id]
  -- declared versus actual `uses`
  if (b.schema.kind? "uses").isSome then
    let actualVia := dependedOn (leanOwners b f) f
    let declared : Array (String × String) :=
      (b.ofKind "uses").filterMap fun o =>
        match o.src?, o.tgt? with
        | some s, some t => some (s, t)
        | _, _ => none
    let usesOf (id : String) : Array String :=
      sortDedup ((declared.filter (·.1 == id)).map (·.2))
    let isMapped (id : String) : Bool := (b.find? id).any (fun o => !(f.namesOf o).isEmpty)
    let split := f.splitsDeps
    for o in b.objects do
      if (f.namesOf o).isEmpty then continue
      let proofs := (b.proofsOf o.id).map (·.id)
      let stmtU := usesOf o.id
      let proofU := sortDedup (proofs.foldl (init := #[]) fun acc p => acc ++ usesOf p)
      -- where a proof's edge is reported: the proof that declares it, else the
      -- first proof
      let proofId := proofs[0]?.getD o.id
      let declarer (t : String) : String :=
        (proofs.find? fun p => (usesOf p).contains t).getD proofId
      if proofs.isEmpty || !split o then
        -- one dependency set, against everything declared on the object and
        -- its proofs together
        let actual := actualVia o (·.deps)
        let declaredHere := sortDedup (stmtU ++ proofU)
        for t in actual do
          if !declaredHere.contains t then
            cs := cs.push <| Check.warning "actual-not-declared"
              s!"Lean shows '{o.id}' depends on '{t}', but no 'uses' edge declares it" #[o.id, t]
        for t in declaredHere do
          if isMapped t && !actual.contains t then
            let src := if stmtU.contains t then o.id else declarer t
            cs := cs.push <| Check.info "declared-not-actual"
              s!"'uses' edge {src} -> {t} is declared, but the Lean dependency graph does not show it"
              #[src, t]
      else
        -- the statement against the type, the proof against the value
        let typeD := actualVia o (·.typeDeps.getD #[])
        let valueD := actualVia o (·.valueDeps.getD #[])
        for t in typeD do
          if stmtU.contains t then continue
          if proofU.contains t then
            cs := cs.push <| Check.info "use-belongs-to-statement"
              s!"'uses' edge {declarer t} -> {t} is declared on the proof, but Lean needs '{t}' to state '{o.id}'"
              #[declarer t, t]
          else
            cs := cs.push <| Check.warning "actual-not-declared"
              s!"Lean shows the statement of '{o.id}' depends on '{t}', but no 'uses' edge declares it"
              #[o.id, t]
        for t in valueD do
          if typeD.contains t || proofU.contains t then continue
          if stmtU.contains t then
            cs := cs.push <| Check.info "use-belongs-to-proof"
              s!"'uses' edge {o.id} -> {t} is declared on the statement, but Lean needs '{t}' only in the proof"
              #[o.id, t]
          else
            cs := cs.push <| Check.warning "actual-not-declared"
              s!"Lean shows the proof of '{o.id}' depends on '{t}', but no 'uses' edge declares it"
              #[proofId, t]
        for t in stmtU do
          if isMapped t && !typeD.contains t && !valueD.contains t then
            cs := cs.push <| Check.info "declared-not-actual"
              s!"'uses' edge {o.id} -> {t} is declared, but the Lean dependency graph does not show it"
              #[o.id, t]
        for t in proofU do
          if isMapped t && !typeD.contains t && !valueD.contains t then
            cs := cs.push <| Check.info "declared-not-actual"
              s!"'uses' edge {declarer t} -> {t} is declared, but the Lean dependency graph does not show it"
              #[declarer t, t]
  return cs

/-! ## Everything together -/

/-- The result of analysing a parsed blueprint. -/
structure Analysis where
  /-- The blueprint with `depth` filled in. -/
  blueprint : Blueprint
  /-- Every check, sorted deterministically. -/
  checks : Array Check
  /-- Derived status per object whose kind permits `lean`. -/
  statuses : Array (String × DerivedStatus)
  /-- Progress per collapse kind per object. -/
  progress : Array (String × Array (String × Progress))
  deriving Inhabited

/-- Run every check.  `viewKind` selects the collapse kind for the view
consistency lints; it defaults to the schema's default collapse kind. -/
def analyse (b : Blueprint) (parseChecks : Array Check) (facts : Option Facts := none)
    (viewKind : Option String := none) : Analysis :=
  let b := withDepths b
  let statuses := allStatuses b facts
  let progress := allProgress b statuses
  let collapseKind := match viewKind with
    | some k => some k
    | none => b.schema.mainCollapse?
  let viewChecks := match collapseKind with
    | some k => if (b.schema.kind? k).any KindSpec.collapse then consistencyChecks (withoutThrough b) k else
        #[Check.error "unknown-kind" s!"'{k}' is not a collapsible kind"]
    | none => #[]
  let factChecks := match facts with
    | some f => factChecks b f
    | none => #[]
  { blueprint := b
    checks := sortChecks (parseChecks ++ structuralChecks b ++ viewChecks ++ factChecks)
    statuses, progress }

end Blueprint
