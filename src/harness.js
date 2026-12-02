'use strict';
// The conformance harness: runs a spec's machine-decidable checks against a delivery folder and
// reports PASS, FAIL or INCONCLUSIVE per criterion, then the release verdict. An undecided criterion
// never counts as a pass.

const fs = require('fs');
const path = require('path');

const PASS = 'pass';
const FAIL = 'fail';
const INCONCLUSIVE = 'inconclusive';

const VERDICT = {
  RELEASE: 'RELEASE',
  REJECT: 'REJECT',
  DISPUTE: 'DISPUTE',
  TIMEOUT_RELEASE: 'TIMEOUT_RELEASE',
  REVIEW: 'REVIEW',
  HOLD: 'HOLD',
};

const DEFAULT_REVIEW_FLOOR = 0.02;

function sampleFraction(key) {
  const h = require('crypto').createHash('sha256').update(String(key)).digest('hex');
  return parseInt(h.slice(0, 8), 16) / 0x100000000;
}

function resolveInside(root, p) {
  const abs = path.resolve(root, p);
  const rel = path.relative(root, abs);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`path escapes the delivery root: ${p}`);
  }
  return abs;
}

function pointerGet(doc, pointer) {
  const parts = String(pointer).split('/').filter(s => s.length > 0);
  let cur = doc;
  for (const part of parts) {
    if (cur === null || typeof cur !== 'object') return { found: false };
    if (Array.isArray(cur)) {
      const i = Number(part);
      if (!Number.isInteger(i) || i < 0 || i >= cur.length) return { found: false };
      cur = cur[i];
    } else {
      if (!Object.prototype.hasOwnProperty.call(cur, part)) return { found: false };
      cur = cur[part];
    }
  }
  return { found: true, value: cur };
}

function readJson(abs) {
  const raw = fs.readFileSync(abs, 'utf8');
  return JSON.parse(raw);
}

function runCheck(check, ctx) {
  const { deliveryRoot, allowCommands } = ctx;
  try {
    switch (check.kind) {
      case 'file-exists': {
        const abs = resolveInside(deliveryRoot, check.path);
        const ok = fs.existsSync(abs);
        return { status: ok ? PASS : FAIL, detail: ok ? `${check.path} exists` : `${check.path} is missing` };
      }
      case 'file-matches': {
        const abs = resolveInside(deliveryRoot, check.path);
        if (!fs.existsSync(abs)) return { status: FAIL, detail: `${check.path} is missing` };
        const body = fs.readFileSync(abs, 'utf8');
        let re;
        try {
          re = new RegExp(check.pattern);
        } catch (e) {
          return { status: INCONCLUSIVE, detail: `spec pattern is not a valid regex: ${e.message}` };
        }
        const matched = re.test(body);
        const want = check.expect === 'no-match' ? false : true;
        const ok = matched === want;
        return {
          status: ok ? PASS : FAIL,
          detail: `${check.path} ${matched ? 'matches' : 'does not match'} /${check.pattern}/, wanted ${want ? 'match' : 'no-match'}`,
        };
      }
      case 'json-equals': {
        const abs = resolveInside(deliveryRoot, check.path);
        if (!fs.existsSync(abs)) return { status: FAIL, detail: `${check.path} is missing` };
        let doc;
        try { doc = readJson(abs); }
        catch (e) { return { status: FAIL, detail: `${check.path} is not valid JSON: ${e.message}` }; }
        const got = pointerGet(doc, check.pointer);
        if (!got.found) return { status: FAIL, detail: `${check.pointer} not present in ${check.path}` };
        const ok = JSON.stringify(got.value) === JSON.stringify(check.equals);
        return {
          status: ok ? PASS : FAIL,
          detail: `${check.pointer} is ${JSON.stringify(got.value)}, expected ${JSON.stringify(check.equals)}`,
        };
      }
      case 'json-count': {
        const abs = resolveInside(deliveryRoot, check.path);
        if (!fs.existsSync(abs)) return { status: FAIL, detail: `${check.path} is missing` };
        let doc;
        try { doc = readJson(abs); }
        catch (e) { return { status: FAIL, detail: `${check.path} is not valid JSON: ${e.message}` }; }
        const got = pointerGet(doc, check.pointer);
        if (!got.found) return { status: FAIL, detail: `${check.pointer} not present in ${check.path}` };
        if (!Array.isArray(got.value)) {
          return { status: FAIL, detail: `${check.pointer} is not an array` };
        }
        const n = got.value.length;
        if (check.min === undefined && check.max === undefined) {
          return { status: INCONCLUSIVE, detail: 'json-count check states neither min nor max' };
        }
        const okMin = check.min === undefined || n >= check.min;
        const okMax = check.max === undefined || n <= check.max;
        const ok = okMin && okMax;
        return {
          status: ok ? PASS : FAIL,
          detail: `${check.pointer} has ${n} items, wanted ${check.min ?? '-'}..${check.max ?? '-'}`,
        };
      }
      case 'command-exit-zero': {
        if (!allowCommands) {
          return {
            status: INCONCLUSIVE,
            detail: 'command checks are disabled: running bidder-authored commands is a ' +
              'high-risk tool and needs an explicit sandboxed opt-in (allowCommands)',
          };
        }
        const { execSync } = require('child_process');
        try {
          execSync(check.command, {
            cwd: check.cwd ? resolveInside(deliveryRoot, check.cwd) : deliveryRoot,
            timeout: check.timeoutMs || 60000,
            stdio: 'pipe',
          });
          return { status: PASS, detail: `command exited 0: ${check.command}` };
        } catch (e) {
          if (e && e.signal === 'SIGTERM') {
            return { status: INCONCLUSIVE, detail: `command timed out: ${check.command}` };
          }
          return { status: FAIL, detail: `command exited ${e && e.status}: ${check.command}` };
        }
      }
      case 'manual': {
        return { status: INCONCLUSIVE, detail: `needs a human: ${check.why}` };
      }
      default:
        return { status: INCONCLUSIVE, detail: `unknown check kind: ${check.kind}` };
    }
  } catch (e) {
    return { status: INCONCLUSIVE, detail: `harness error: ${e.message}` };
  }
}

function runConformance(spec, { deliveryRoot, allowCommands = false } = {}) {
  if (!deliveryRoot) throw new Error('deliveryRoot is required');
  const ctx = { deliveryRoot, allowCommands };
  const results = spec.conformance.map(c => {
    const r = runCheck(c.check, ctx);
    return {
      id: c.id,
      statement: c.statement,
      critical: c.critical === true,
      kind: c.check.kind,
      status: r.status,
      detail: r.detail,
    };
  });
  const counts = {
    pass: results.filter(r => r.status === PASS).length,
    fail: results.filter(r => r.status === FAIL).length,
    inconclusive: results.filter(r => r.status === INCONCLUSIVE).length,
    total: results.length,
  };
  return { results, counts };
}

function decideRelease(spec, conformance, buyer = {}, opts = {}) {
  const { counts } = conformance;
  const rp = spec.releasePolicy;
  const days = Number(buyer.daysSinceDelivery || 0);
  const {
    rung = 'supervised',
    reviewed = false,
    reviewFloor = DEFAULT_REVIEW_FLOOR,
    sampleKey = spec.id,
  } = opts;

  if (buyer.disputed === true) {
    if (days > rp.disputeWindowDays) {
      return {
        verdict: VERDICT.DISPUTE,
        human: true,
        why: `buyer disputed, and did so after the ${rp.disputeWindowDays}-day window ` +
          `(day ${days}); a late dispute still reaches a human, but its standing is weaker`,
        lateDispute: true,
      };
    }
    return {
      verdict: VERDICT.DISPUTE,
      human: true,
      why: `buyer disputed within the ${rp.disputeWindowDays}-day window`,
      lateDispute: false,
    };
  }

  if (counts.fail > 0) {
    return {
      verdict: VERDICT.REJECT,
      human: false,
      why: `${counts.fail} of ${counts.total} conformance criteria failed`,
      reRunAtBidderCost: rp.reRunAtBidderCost !== false,
    };
  }

  if (counts.inconclusive > 0) {
    return {
      verdict: VERDICT.DISPUTE,
      human: true,
      why: `${counts.inconclusive} of ${counts.total} conformance criteria could not be ` +
        `decided by the harness, so nothing may auto-release`,
    };
  }

  if (!reviewed) {
    if (rung !== 'audited') {
      return {
        verdict: VERDICT.REVIEW,
        human: true,
        why: `all conformance criteria passed, but archetype "${spec.archetype}" is on the ` +
          `${rung} rung: it has not earned autonomy yet, so a human reviews before release`,
        reviewReason: 'rung',
      };
    }
    if (reviewFloor > 0 && sampleFraction(sampleKey) < reviewFloor) {
      return {
        verdict: VERDICT.REVIEW,
        human: true,
        why: `all conformance criteria passed and the archetype is audited, but this job was ` +
          `drawn into the permanent ${Math.round(reviewFloor * 1000) / 10}% review floor`,
        reviewReason: 'floor',
      };
    }
  }

  if (buyer.accepted === true) {
    return { verdict: VERDICT.RELEASE, human: false, why: 'all conformance criteria passed and the buyer accepted' };
  }

  if (days >= rp.timeoutReleaseDays) {
    return {
      verdict: VERDICT.TIMEOUT_RELEASE,
      human: false,
      why: `all conformance criteria passed and the buyer has been silent for ${days} days ` +
        `(timeout ${rp.timeoutReleaseDays}); buyer silence is not a free option`,
    };
  }

  return {
    verdict: VERDICT.HOLD,
    human: false,
    why: `all conformance criteria passed; held until the buyer accepts or day ` +
      `${rp.timeoutReleaseDays}, and the buyer may dispute until day ${rp.disputeWindowDays}`,
    releasesOnDay: rp.timeoutReleaseDays,
  };
}

module.exports = {
  PASS, FAIL, INCONCLUSIVE, VERDICT, DEFAULT_REVIEW_FLOOR,
  runCheck, runConformance, decideRelease, pointerGet, resolveInside, sampleFraction,
};
