// Compact JavaScript port of geo-sleuth's candidate board (board.py): the script, not memory, ranks candidates.
// Kept rules: uniform prior (population/fame are not evidence); likelihood ratios clamped by how a clue was obtained;
// exclusion only with a clue that was read or computed; discrete candidates never averaged; first place is the answer.
const CLAMP = { inferred: [1 / 3, 3], observed: [1 / 5, 5], read: [1 / 50, 50], computed: [1 / 50, 50] };

export function newBoard() {
  return { candidates: [], clues: [], evidence: [], excluded: [] };
}

export function boardAction(b, a) {
  const find = (n) => b.candidates.find((c) => c.name.toLowerCase() === String(n || "").toLowerCase());
  switch (a.action) {
    case "add": {
      const added = [];
      for (const c of a.candidates || []) {
        if (find(c.name)) continue;
        b.candidates.push({ name: c.name, level: c.level || "area", parent: c.parent || "", lat: c.lat ?? null, lon: c.lon ?? null });
        added.push(c.name);
      }
      return { ok: true, added, total: b.candidates.length };
    }
    case "clue": {
      const status = ["read", "observed", "inferred", "computed"].includes(a.status) ? a.status : "inferred";
      const id = "K" + (b.clues.length + 1);
      b.clues.push({ id, text: a.text, kind: a.kind || "other", status, source: a.source || "" });
      return { ok: true, id, status, lr_range: CLAMP[status] };
    }
    case "evidence": {
      const clue = b.clues.find((k) => k.id === a.clue);
      if (!clue) return { ok: false, error: `no clue ${a.clue}; log it with action=clue first` };
      const [lo, hi] = CLAMP[clue.status];
      const applied = [];
      for (const [name, lr0] of Object.entries(a.ratios || {})) {
        const c = find(name);
        if (!c) { applied.push({ name, error: "not a candidate; add it first" }); continue; }
        const lr = Math.max(lo, Math.min(hi, Number(lr0) || 1));
        b.evidence.push({ clue: clue.id, name: c.name, lr, why: a.why || "" });
        applied.push({ name: c.name, lr, clamped: lr !== Number(lr0) });
      }
      return { ok: true, applied };
    }
    case "exclude": {
      const clue = b.clues.find((k) => k.id === a.clue);
      const c = find(a.name);
      if (!c) return { ok: false, error: "not a candidate" };
      if (!clue || !["read", "computed"].includes(clue.status))
        return { ok: false, error: "exclusion needs a clue that was read or computed (geo-sleuth rule 9). Observed or inferred clues can only down-weight via evidence." };
      b.candidates = b.candidates.filter((x) => x !== c);
      b.excluded.push({ name: c.name, clue: clue.id, why: a.why || "" });
      return { ok: true, excluded: c.name };
    }
    case "rank":
      return { ok: true, ranking: rank(b), excluded: b.excluded, unused_clues: unused(b) };
    case "check": {
      const r = rank(b);
      const issues = [];
      if (!r.length) issues.push("no candidates on the board");
      const noEv = b.candidates.filter((c) => !b.evidence.some((e) => e.name === c.name)).map((c) => c.name);
      if (noEv.length) issues.push(`candidates nobody looked at (no evidence): ${noEv.slice(0, 15).join(", ")}`);
      if (unused(b).length) issues.push(`clues not used as evidence: ${unused(b).map((k) => k.id + " " + k.text).join("; ")}`);
      if (r[0] && !b.evidence.some((e) => e.name === r[0].name && ["read", "computed"].includes(b.clues.find((k) => k.id === e.clue)?.status)))
        issues.push(`top candidate ${r[0].name} has no read/computed evidence: city level or finer should be rated at most medium`);
      return { ok: true, issues, ranking: r.slice(0, 8) };
    }
    default:
      return { ok: false, error: "action must be add, clue, evidence, exclude, rank or check" };
  }
}

function rank(b) {
  const scores = b.candidates.map((c) => {
    const ev = b.evidence.filter((e) => e.name === c.name);
    const logScore = ev.reduce((s, e) => s + Math.log(e.lr), 0);
    return { ...c, logScore, evidence: ev.map((e) => `${e.clue}×${+e.lr.toFixed(2)}`) };
  });
  const byLevel = {};
  for (const s of scores) (byLevel[s.level] ||= []).push(s);
  const out = [];
  for (const [level, list] of Object.entries(byLevel)) {
    const m = Math.max(...list.map((s) => s.logScore));
    const tot = list.reduce((t, s) => t + Math.exp(s.logScore - m), 0);
    for (const s of list) out.push({ name: s.name, level, parent: s.parent, share: +(Math.exp(s.logScore - m) / tot).toFixed(3), evidence: s.evidence, lat: s.lat, lon: s.lon });
  }
  return out.sort((a, b2) => b2.share - a.share);
}
const unused = (b) => b.clues.filter((k) => !b.evidence.some((e) => e.clue === k.id) && !b.excluded.some((x) => x.clue === k.id));
