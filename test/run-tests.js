'use strict';
// Tests for the spec format and the harness. Run: node test/run-tests.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const spec = require('../src/spec');
const h = require('../src/harness');

const EXAMPLE = path.join(__dirname, '..', 'examples', 'order-validation.job.json');

let passed = 0, failed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed++; process.stdout.write('.'); }
  catch (e) { failed++; failures.push({ name, e }); process.stdout.write('F'); }
}

function tmpDelivery() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'brokerage-delivery-'));
}

function goodDelivery() {
  const root = tmpDelivery();
  fs.mkdirSync(path.join(root, 'results'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.mkdirSync(path.join(root, 'docs'));
  fs.writeFileSync(path.join(root, 'results', 'truth-table.json'), JSON.stringify({
    summary: { mismatches: 0 },
    edgeCases: Array.from({ length: 24 }, (_, i) => ({ case: i + 1, ok: true })),
  }));
  fs.writeFileSync(path.join(root, 'results', 'routing.json'), JSON.stringify({
    leakedToErp: 0,
    decisionsWithoutAuditRecord: 0,
  }));
  fs.writeFileSync(path.join(root, 'src', 'config.js'),
    'module.exports = { endpoint: process.env.ERP_URL, token: process.env.ERP_TOKEN };\n');
  fs.writeFileSync(path.join(root, 'docs', 'RUNBOOK.md'),
    '# Runbook\nOwner: named. Audit trail: results/. Stop: disable the scheduled task.\n');
  return root;
}

function loadExample() { return spec.loadSpec(EXAMPLE); }

test('example spec parses and validates', () => {
  const s = loadExample();
  const v = spec.validateSpec(s);
  assert.deepStrictEqual(v.errors, [], 'expected no validation errors');
  assert.strictEqual(v.ok, true);
});

test('example spec is admitted, and its decidability is fully machine-decidable', () => {
  const a = spec.admit(loadExample());
  assert.deepStrictEqual(a.reasons, []);
  assert.strictEqual(a.admitted, true);
  assert.strictEqual(a.decidability.total, 6);
  assert.strictEqual(a.decidability.decidable, 6);
  assert.strictEqual(a.decidability.manual, 0);
  assert.strictEqual(a.decidability.share, 1);
});

test('a single manual criterion refuses admission however high the share', () => {
  const s = loadExample();
  s.conformance.push({
    id: 'c-looks-right',
    statement: 'The dashboard looks right to the finance team.',
    check: { kind: 'manual', why: 'aesthetic and organisational judgement, no machine decides it' },
  });
  const a = spec.admit(s);
  assert.strictEqual(a.decidability.manual, 1);
  assert.ok(a.decidability.share > 0.85, `share is ${a.decidability.share}, deliberately above any plausible floor`);
  assert.strictEqual(a.admitted, false, 'one undecidable criterion is enough to refuse');
  assert.ok(a.reasons.some(r => /fully machine-decidable/.test(r)), `reasons were: ${a.reasons}`);
  assert.ok(a.reasons.some(r => /c-looks-right/.test(r)), 'should name the offending criterion');
});

test('the refusal and the harness agree: such a spec would in fact dispute every time', () => {
  const s = loadExample();
  s.conformance.push({
    id: 'c-looks-right',
    statement: 'The dashboard looks right to the finance team.',
    check: { kind: 'manual', why: 'aesthetic and organisational judgement, no machine decides it' },
  });
  assert.strictEqual(spec.admit(s).admitted, false);
  const c = h.runConformance(s, { deliveryRoot: goodDelivery() });
  assert.strictEqual(c.counts.fail, 0, 'the delivery is otherwise perfect');
  const d = h.decideRelease(s, c, { accepted: true, daysSinceDelivery: 99 });
  assert.strictEqual(d.verdict, h.VERDICT.DISPUTE,
    'perfect delivery, buyer accepted, well past timeout, and it STILL cannot release');
});

test('a command check is refused admission on a runner that will not run commands', () => {
  const s = loadExample();
  s.conformance.push({
    id: 'c-suite-green',
    statement: 'The delivered test suite exits zero.',
    check: { kind: 'command-exit-zero', command: 'npm test' },
  });
  const refused = spec.admit(s, { allowCommands: false });
  assert.strictEqual(refused.admitted, false, 'would dispute every time, so refuse up front');
  assert.ok(refused.reasons.some(r => /commands disabled/.test(r)), `reasons were: ${refused.reasons}`);

  const allowed = spec.admit(s, { allowCommands: true });
  assert.deepStrictEqual(allowed.reasons, [], 'admissible on a sandboxed runner');
  assert.strictEqual(allowed.admitted, true);
});

test('every archetype is admitted, and an unproven one starts supervised rather than refused', () => {
  for (const arch of Object.keys(spec.ARCHETYPES)) {
    const s = loadExample();
    s.archetype = arch;
    const a = spec.admit(s);
    assert.strictEqual(a.admitted, true, `${arch} should be admitted: ${a.reasons}`);
    assert.strictEqual(a.rung, spec.RUNG.SUPERVISED, `${arch} has no record, so no evidence`);
  }
});

test('with zero deliveries NOTHING has evidence, including archetypes once guessed to be safe', () => {
  assert.strictEqual(spec.rungFor('process-automation'), spec.RUNG.SUPERVISED);
  assert.strictEqual(spec.rungFor('data-integration', {}), spec.RUNG.SUPERVISED);
});

test('an archetype climbs to audited only on a clean measured record', () => {
  const N = spec.PROMOTE_AFTER_VERIFIED;
  assert.strictEqual(spec.rungFor('reporting-and-analytics', { verifiedDeliveries: N - 1 }),
    spec.RUNG.SUPERVISED, 'one short of the bar stays supervised');
  assert.strictEqual(spec.rungFor('reporting-and-analytics', { verifiedDeliveries: N, disputesUpheld: 0 }),
    spec.RUNG.AUDITED, 'the worst-estimated archetype still climbs on evidence');
});

test('the same evidence that promotes also demotes', () => {
  const N = 100;
  assert.strictEqual(spec.rungFor('process-automation', { verifiedDeliveries: N, disputesUpheld: 5 }),
    spec.RUNG.AUDITED, 'exactly at the 5% ceiling');
  assert.strictEqual(spec.rungFor('process-automation', { verifiedDeliveries: N, disputesUpheld: 6 }),
    spec.RUNG.SUPERVISED, 'just over it, so back down a rung');
});

test('an unknown archetype is never promoted', () => {
  assert.strictEqual(spec.rungFor('vibes', { verifiedDeliveries: 10000 }), spec.RUNG.SUPERVISED);
});

test('empty fitness is refused, because an unstated fitness risk is the dispute buyers bring', () => {
  const s = loadExample();
  s.fitness = [];
  const a = spec.admit(s);
  assert.strictEqual(a.admitted, false);
  assert.ok(a.reasons.some(r => /fitness is empty/.test(r)));
});

test('a criterion that is both critical and manual is refused at validation', () => {
  const s = loadExample();
  s.conformance.push({
    id: 'c-impossible',
    statement: 'A human must sign this off and it cannot be waived.',
    critical: true,
    check: { kind: 'manual', why: 'needs a signature from the finance director' },
  });
  const v = spec.validateSpec(s);
  assert.strictEqual(v.ok, false);
  assert.ok(v.errors.some(e => /could only ever end in dispute/.test(e)), `errors were: ${v.errors}`);
});

test('timeout release earlier than the dispute window is refused', () => {
  const s = loadExample();
  s.releasePolicy.disputeWindowDays = 14;
  s.releasePolicy.timeoutReleaseDays = 7;
  const v = spec.validateSpec(s);
  assert.strictEqual(v.ok, false);
  assert.ok(v.errors.some(e => /while the buyer could still dispute/.test(e)));
});

test('duplicate criterion ids are refused', () => {
  const s = loadExample();
  s.conformance.push(JSON.parse(JSON.stringify(s.conformance[0])));
  const v = spec.validateSpec(s);
  assert.strictEqual(v.ok, false);
  assert.ok(v.errors.some(e => /duplicates an earlier criterion id/.test(e)));
});

const EARNED = { rung: 'audited', reviewFloor: 0 };

test('a conforming delivery the buyer accepts releases with no human, once autonomy is earned', () => {
  const s = loadExample();
  const root = goodDelivery();
  const c = h.runConformance(s, { deliveryRoot: root });
  assert.strictEqual(c.counts.fail, 0, JSON.stringify(c.results, null, 1));
  assert.strictEqual(c.counts.inconclusive, 0, JSON.stringify(c.results, null, 1));
  assert.strictEqual(c.counts.pass, 6);
  const d = h.decideRelease(s, c, { accepted: true, daysSinceDelivery: 1 }, EARNED);
  assert.strictEqual(d.verdict, h.VERDICT.RELEASE);
  assert.strictEqual(d.human, false);
});

test('ESCROW: a passing delivery the buyer has not looked at is HELD on day 1, never paid', () => {
  const s = loadExample();
  const c = h.runConformance(s, { deliveryRoot: goodDelivery() });
  const d = h.decideRelease(s, c, { daysSinceDelivery: 1 }, EARNED);
  assert.notStrictEqual(d.verdict, h.VERDICT.RELEASE,
    'paying the bidder before the buyer dispute window closes is not escrow');
  assert.strictEqual(d.verdict, h.VERDICT.HOLD);
  assert.strictEqual(d.releasesOnDay, s.releasePolicy.timeoutReleaseDays);
});

test('ESCROW: a buyer can still dispute a HELD delivery inside the window, and a human sees it', () => {
  const s = loadExample();
  const c = h.runConformance(s, { deliveryRoot: goodDelivery() });
  assert.strictEqual(h.decideRelease(s, c, { daysSinceDelivery: 3 }, EARNED).verdict, h.VERDICT.HOLD);
  const d = h.decideRelease(s, c, { disputed: true, daysSinceDelivery: 3 }, EARNED);
  assert.strictEqual(d.verdict, h.VERDICT.DISPUTE, 'the money was still held, so the dispute is real');
});

test('REVIEW: an unproven archetype goes to a human even when every check passed', () => {
  const s = loadExample();
  const c = h.runConformance(s, { deliveryRoot: goodDelivery() });
  assert.strictEqual(c.counts.pass, 6);
  const d = h.decideRelease(s, c, { accepted: true, daysSinceDelivery: 1 }, { rung: 'supervised' });
  assert.strictEqual(d.verdict, h.VERDICT.REVIEW);
  assert.strictEqual(d.human, true);
  assert.strictEqual(d.reviewReason, 'rung');
});

test('REVIEW: a caller that forgets the rung gets a review, never an unearned auto-release', () => {
  const s = loadExample();
  const c = h.runConformance(s, { deliveryRoot: goodDelivery() });
  const d = h.decideRelease(s, c, { accepted: true, daysSinceDelivery: 1 });
  assert.strictEqual(d.verdict, h.VERDICT.REVIEW, 'the default must be the safe side');
});

test('REVIEW: neither buyer acceptance nor buyer silence substitutes for the platform review', () => {
  const s = loadExample();
  const c = h.runConformance(s, { deliveryRoot: goodDelivery() });
  const accepted = h.decideRelease(s, c, { accepted: true }, { rung: 'supervised' });
  const silent99 = h.decideRelease(s, c, { daysSinceDelivery: 99 }, { rung: 'supervised' });
  assert.strictEqual(accepted.verdict, h.VERDICT.REVIEW);
  assert.strictEqual(silent99.verdict, h.VERDICT.REVIEW, 'timeout must not bypass the review');
});

test('REVIEW: once reviewed, an unproven job proceeds on the normal path', () => {
  const s = loadExample();
  const c = h.runConformance(s, { deliveryRoot: goodDelivery() });
  const d = h.decideRelease(s, c, { accepted: true }, { rung: 'supervised', reviewed: true });
  assert.strictEqual(d.verdict, h.VERDICT.RELEASE);
});

test('FLOOR: an audited job drawn into the permanent review floor still goes to a human', () => {
  const s = loadExample();
  const c = h.runConformance(s, { deliveryRoot: goodDelivery() });
  const d = h.decideRelease(s, c, { accepted: true }, { rung: 'audited', reviewFloor: 1 });
  assert.strictEqual(d.verdict, h.VERDICT.REVIEW, 'floor 1.0 samples everything');
  assert.strictEqual(d.reviewReason, 'floor');
});

test('FLOOR: the default is in the 1 to 3% range, and sampling is reproducible from the record', () => {
  assert.ok(h.DEFAULT_REVIEW_FLOOR >= 0.01 && h.DEFAULT_REVIEW_FLOOR <= 0.03);
  assert.strictEqual(h.sampleFraction('job-abc'), h.sampleFraction('job-abc'), 'same key, same draw');
  let hit = 0; const n = 5000;
  for (let i = 0; i < n; i++) if (h.sampleFraction(`job-${i}`) < h.DEFAULT_REVIEW_FLOOR) hit++;
  const rate = hit / n;
  assert.ok(rate > 0.01 && rate < 0.03, `observed floor rate ${rate}`);
});

test('file-exists fails when the file is missing', () => {
  const root = goodDelivery();
  fs.unlinkSync(path.join(root, 'docs', 'RUNBOOK.md'));
  const r = h.runCheck({ kind: 'file-exists', path: 'docs/RUNBOOK.md' }, { deliveryRoot: root });
  assert.strictEqual(r.status, h.FAIL);
});

test('file-matches with expect no-match fails when a secret is present', () => {
  const root = goodDelivery();
  fs.writeFileSync(path.join(root, 'src', 'config.js'),
    'module.exports = { password: "hunter2" };\n');
  const s = loadExample();
  const crit = s.conformance.find(c => c.id === 'c-no-secrets');
  const r = h.runCheck(crit.check, { deliveryRoot: root });
  assert.strictEqual(r.status, h.FAIL, r.detail);
});

test('json-equals fails on the wrong value and reports both values', () => {
  const root = goodDelivery();
  fs.writeFileSync(path.join(root, 'results', 'routing.json'), JSON.stringify({
    leakedToErp: 3, decisionsWithoutAuditRecord: 0,
  }));
  const r = h.runCheck(
    { kind: 'json-equals', path: 'results/routing.json', pointer: 'leakedToErp', equals: 0 },
    { deliveryRoot: root });
  assert.strictEqual(r.status, h.FAIL);
  assert.ok(/is 3, expected 0/.test(r.detail), r.detail);
});

test('json-equals fails when the pointer is absent rather than passing vacuously', () => {
  const root = goodDelivery();
  fs.writeFileSync(path.join(root, 'results', 'routing.json'), JSON.stringify({ somethingElse: 0 }));
  const r = h.runCheck(
    { kind: 'json-equals', path: 'results/routing.json', pointer: 'leakedToErp', equals: 0 },
    { deliveryRoot: root });
  assert.strictEqual(r.status, h.FAIL, 'an absent pointer must not read as satisfied');
});

test('json-count fails below the minimum', () => {
  const root = goodDelivery();
  fs.writeFileSync(path.join(root, 'results', 'truth-table.json'), JSON.stringify({
    summary: { mismatches: 0 }, edgeCases: [{ case: 1 }],
  }));
  const r = h.runCheck(
    { kind: 'json-count', path: 'results/truth-table.json', pointer: 'edgeCases', min: 24 },
    { deliveryRoot: root });
  assert.strictEqual(r.status, h.FAIL);
  assert.ok(/has 1 items/.test(r.detail), r.detail);
});

test('malformed JSON in the delivery fails rather than erroring out', () => {
  const root = goodDelivery();
  fs.writeFileSync(path.join(root, 'results', 'routing.json'), '{ not json');
  const r = h.runCheck(
    { kind: 'json-equals', path: 'results/routing.json', pointer: 'leakedToErp', equals: 0 },
    { deliveryRoot: root });
  assert.strictEqual(r.status, h.FAIL);
  assert.ok(/not valid JSON/.test(r.detail), r.detail);
});

test('a manual check is inconclusive, and the job disputes instead of releasing', () => {
  const s = loadExample();
  s.conformance = [{
    id: 'c-judgement',
    statement: 'The finance team agrees the rules are correct.',
    check: { kind: 'manual', why: 'business judgement, no machine decides it' },
  }];
  const root = goodDelivery();
  const c = h.runConformance(s, { deliveryRoot: root });
  assert.strictEqual(c.counts.inconclusive, 1);
  const d = h.decideRelease(s, c, { daysSinceDelivery: 1 });
  assert.strictEqual(d.verdict, h.VERDICT.DISPUTE);
  assert.strictEqual(d.human, true);
});

test('an inconclusive criterion blocks release even when the buyer has accepted', () => {
  const s = loadExample();
  s.conformance.push({
    id: 'c-judgement',
    statement: 'Somebody must eyeball the output.',
    check: { kind: 'manual', why: 'needs a human eye, nothing decides it' },
  });
  const root = goodDelivery();
  const c = h.runConformance(s, { deliveryRoot: root });
  const d = h.decideRelease(s, c, { accepted: true, daysSinceDelivery: 1 });
  assert.strictEqual(d.verdict, h.VERDICT.DISPUTE,
    'buyer acceptance must not paper over a criterion the harness could not decide');
});

test('a command check is refused without an explicit opt-in, and that is inconclusive not pass', () => {
  const root = goodDelivery();
  const r = h.runCheck({ kind: 'command-exit-zero', command: 'echo hello' }, { deliveryRoot: root });
  assert.strictEqual(r.status, h.INCONCLUSIVE);
  assert.ok(/high-risk tool/.test(r.detail), r.detail);
});

test('a timed-out command is inconclusive, not a bidder failure', () => {
  const root = goodDelivery();
  const r = h.runCheck(
    { kind: 'command-exit-zero', command: process.platform === 'win32'
        ? 'ping -n 10 127.0.0.1' : 'sleep 10', timeoutMs: 300 },
    { deliveryRoot: root, allowCommands: true });
  assert.notStrictEqual(r.status, h.PASS, r.detail);
  assert.strictEqual(r.status, h.INCONCLUSIVE, r.detail);
});

test('a malformed regex in the SPEC is inconclusive, so the bidder is not charged for it', () => {
  const root = goodDelivery();
  const r = h.runCheck(
    { kind: 'file-matches', path: 'src/config.js', pattern: '([unclosed' },
    { deliveryRoot: root });
  assert.strictEqual(r.status, h.INCONCLUSIVE);
  assert.ok(/not a valid regex/.test(r.detail), r.detail);
});

test('a json-count check stating neither min nor max is inconclusive, not vacuously passing', () => {
  const root = goodDelivery();
  const r = h.runCheck(
    { kind: 'json-count', path: 'results/truth-table.json', pointer: 'edgeCases' },
    { deliveryRoot: root });
  assert.strictEqual(r.status, h.INCONCLUSIVE);
});

test('an unknown check kind is inconclusive rather than ignored', () => {
  const root = goodDelivery();
  const r = h.runCheck({ kind: 'vibes' }, { deliveryRoot: root });
  assert.strictEqual(r.status, h.INCONCLUSIVE);
});

test('a check cannot read outside the delivery root', () => {
  const root = goodDelivery();
  const r = h.runCheck({ kind: 'file-exists', path: '../../../etc/passwd' }, { deliveryRoot: root });
  assert.strictEqual(r.status, h.INCONCLUSIVE, 'an escape must not silently read or silently pass');
  assert.ok(/escapes the delivery root/.test(r.detail), r.detail);
});

test('an absolute path is also refused', () => {
  const root = goodDelivery();
  const abs = process.platform === 'win32' ? 'C:/Windows/win.ini' : '/etc/hosts';
  const r = h.runCheck({ kind: 'file-exists', path: abs }, { deliveryRoot: root });
  assert.strictEqual(r.status, h.INCONCLUSIVE, r.detail);
});

test('a failing suite rejects with no human and the re-run is at the bidder cost', () => {
  const s = loadExample();
  const root = goodDelivery();
  fs.unlinkSync(path.join(root, 'docs', 'RUNBOOK.md'));
  const c = h.runConformance(s, { deliveryRoot: root });
  assert.strictEqual(c.counts.fail, 1);
  const d = h.decideRelease(s, c, { daysSinceDelivery: 1 });
  assert.strictEqual(d.verdict, h.VERDICT.REJECT);
  assert.strictEqual(d.human, false);
  assert.strictEqual(d.reRunAtBidderCost, true);
});

test('buyer silence past the timeout releases, because silence is not a free option', () => {
  const s = loadExample();
  const root = goodDelivery();
  const c = h.runConformance(s, { deliveryRoot: root });
  const d = h.decideRelease(s, c, { daysSinceDelivery: 14 }, EARNED);
  assert.strictEqual(d.verdict, h.VERDICT.TIMEOUT_RELEASE);
  assert.strictEqual(d.human, false);
});

test('one day before the timeout the money is still HELD, not released', () => {
  const s = loadExample();
  const root = goodDelivery();
  const c = h.runConformance(s, { deliveryRoot: root });
  const d = h.decideRelease(s, c, { daysSinceDelivery: 13 }, EARNED);
  assert.strictEqual(d.verdict, h.VERDICT.HOLD);
});

test('a buyer dispute reaches a human even when every check passed', () => {
  const s = loadExample();
  const root = goodDelivery();
  const c = h.runConformance(s, { deliveryRoot: root });
  assert.strictEqual(c.counts.pass, 6);
  const d = h.decideRelease(s, c, { disputed: true, daysSinceDelivery: 2 });
  assert.strictEqual(d.verdict, h.VERDICT.DISPUTE);
  assert.strictEqual(d.human, true);
  assert.strictEqual(d.lateDispute, false);
});

test('a dispute after the window still reaches a human but is flagged late', () => {
  const s = loadExample();
  const root = goodDelivery();
  const c = h.runConformance(s, { deliveryRoot: root });
  const d = h.decideRelease(s, c, { disputed: true, daysSinceDelivery: 9 });
  assert.strictEqual(d.verdict, h.VERDICT.DISPUTE);
  assert.strictEqual(d.lateDispute, true);
});

test('a dispute beats a failing suite, so the human sees it rather than an auto-reject', () => {
  const s = loadExample();
  const root = goodDelivery();
  fs.unlinkSync(path.join(root, 'docs', 'RUNBOOK.md'));
  const c = h.runConformance(s, { deliveryRoot: root });
  const d = h.decideRelease(s, c, { disputed: true, daysSinceDelivery: 1 });
  assert.strictEqual(d.verdict, h.VERDICT.DISPUTE);
});

console.log('\n');
for (const f of failures) {
  console.log(`FAILED: ${f.name}\n  ${f.e && f.e.message}\n`);
}
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
