const title = '# Perch MCP specification';
const version = '<!-- perch-spec-grammar: 1 -->';
const authority = '> Sole normative product specification; `packages/contracts/src/` defines schemas/caps. Tags declare verification tiers.';
const schemaIndex = 'Contracts (`packages/contracts/src/`): envelopes, target, operations-v2, filesystem-v2, development-v2, paths, compute, capture-image, public-fetch, effect-policy, errors.';
const frontMatter = [title, version, authority, schemaIndex];
const tierNames = ['Unit', 'Integration', 'Browser', 'Owner'];
const domainHeader = /^## [A-Za-z0-9 ,/&-]+ \(([A-Z]+(?:, [A-Z]+)*)\)$/;
const groupHeader = /^\*\*([A-Z]+-\d+) —[^\n]+?\*\* \[([^\]]+)\]([^\n]*)$/;
const obligation = /^- \*\*([A-Z]+-\d+\.\d+)\*\* \[(Unit|Integration|Browser|Owner)\] (.+) Cases: (.+)\.$/;
const caseId = /^\x60([A-Z]+-\d+:[a-z0-9-]+)\x60$/;
const clauseCode = (id) => id.split('-')[0];

/** Grammar 1 classifies every nonblank line. Only fixed metadata may precede
 * the first domain. Headers classify structure, and obligations carry prose. */
export function parseSpecification(specification) {
  const clauses = new Map(), obligations = new Map(), caseGroups = new Map();
  const unstructured = new Set();
  const lines = specification.split(/\r?\n/);
  let front = 0, domain = null, activeClause = null;
  const domains = new Set();
  const fail = (index, message) => { throw new Error(`SPEC line ${index + 1}: ${message}`); };

  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    if (front < frontMatter.length) {
      if (line !== frontMatter[front]) fail(index, 'Unclassified or missing specification front matter');
      front++;
      continue;
    }
    const heading = domainHeader.exec(line);
    if (heading) {
      domain = heading[1].split(', ');
      if (new Set(domain).size !== domain.length || domain.some(code => domains.has(code)))
        fail(index, 'Duplicate specification domain');
      for (const code of domain) domains.add(code);
      activeClause = null;
      continue;
    }
    const group = groupHeader.exec(line);
    if (group) {
      const [, id, rawTiers, trailing] = group;
      if (!domain?.includes(clauseCode(id))) fail(index, 'Clause outside its domain ' + id);
      const tiers = rawTiers.split(', ');
      if (tiers.some(tier => !tierNames.includes(tier)) || new Set(tiers).size !== tiers.length)
        fail(index, 'Invalid clause tiers ' + id);
      if (clauses.has(id)) fail(index, 'Duplicate clause ' + id);
      if (trailing.trim()) unstructured.add(id);
      clauses.set(id, tiers);
      activeClause = id;
      continue;
    }
    if (/^\s*\*\*[A-Z]+-\d+\b/.test(line)) fail(index, 'Malformed clause header');
    if (/^\s*-\s*\*\*[A-Z]+-\d+\./.test(line)) {
      const match = obligation.exec(line);
      if (!match || obligations.has(match[1])) fail(index, 'Invalid/duplicate atomic requirement');
      const [, id, tier, , refs] = match;
      const clause = id.split('.')[0];
      if (activeClause !== clause) fail(index, 'Atomic requirement outside its clause ' + id);
      if (!clauses.get(clause).includes(tier)) fail(index, 'Atomic requirement has invalid clause/tier ' + id);
      const cases = refs.split(', ').map(ref => caseId.exec(ref)?.[1]);
      if (new Set(cases).size !== cases.length || cases.some(ref => !ref))
        fail(index, 'Invalid mandatory case list ' + id);
      for (const cid of cases) {
        let groups = caseGroups.get(cid);
        if (!groups) caseGroups.set(cid, groups = new Set());
        groups.add(clause);
      }
      obligations.set(id, {id, clause, tier, cases});
      continue;
    }
    if (!activeClause || line.startsWith('#')) fail(index, 'Ungrouped normative text');
    unstructured.add(activeClause);
  }
  if (front !== frontMatter.length || !clauses.size) throw Error('Missing specification front matter or clauses');
  for (const code of domains) {
    if (![...clauses.keys()].some(id => clauseCode(id) === code)) throw Error('Empty specification domain ' + code);
  }
  return {clauses, obligations, caseGroups, unstructured, grammarVersion: 1};
}
