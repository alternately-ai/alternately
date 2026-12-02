'use strict';
// Alternately job specs: load, validate and admit.
//
// A spec may be auctioned at a fixed price only if EVERY conformance criterion can be decided by a
// machine. A criterion that needs a person is a fitness statement, and belongs under fitness.
// Every kind of work is admitted; unproven kinds start supervised and climb on their measured record.
// No dependencies.

const fs = require('fs');
const path = require('path');
const valueLib = require('./value');

const ARCHETYPES = {
  'process-automation':      { estimatedConformanceShare: 0.80 },
  'data-integration':        { estimatedConformanceShare: 0.75 },
  'document-extraction':     { estimatedConformanceShare: 0.70 },
  'pricing-or-scoring':      { estimatedConformanceShare: 0.70 },
  'customer-facing-feature': { estimatedConformanceShare: 0.65 },
  'migration-and-cleanup':   { estimatedConformanceShare: 0.65 },
  'internal-agent':          { estimatedConformanceShare: 0.60 },
  'reporting-and-analytics': { estimatedConformanceShare: 0.50 },
};

const RUNG = { SUPERVISED: 'supervised', AUDITED: 'audited' };

const PROMOTE_AFTER_VERIFIED = 20;
const MAX_UPHELD_DISPUTE_RATE = 0.05;

function rungFor(archetype, record = {}) {
  if (!Object.prototype.hasOwnProperty.call(ARCHETYPES, archetype)) return RUNG.SUPERVISED;
  const verified = Number(record.verifiedDeliveries || 0);
  const upheld = Number(record.disputesUpheld || 0);
  if (verified < PROMOTE_AFTER_VERIFIED) return RUNG.SUPERVISED;
  const rate = verified === 0 ? 1 : upheld / verified;
  return rate <= MAX_UPHELD_DISPUTE_RATE ? RUNG.AUDITED : RUNG.SUPERVISED;
}

const MAX_MANUAL_IN_CONFORMANCE = 0;

const EXECUTABLE_KINDS = new Set([
  'file-exists', 'file-matches', 'json-equals', 'json-count', 'command-exit-zero',
]);

function loadSpec(specPath) {
  const raw = fs.readFileSync(specPath, 'utf8');
  let spec;
  try {
    spec = JSON.parse(raw);
  } catch (e) {
    throw new Error(`spec is not valid JSON (${specPath}): ${e.message}`);
  }
  return spec;
}

function validateSpec(spec) {
  const errors = [];
  const req = (cond, msg) => { if (!cond) errors.push(msg); };

  req(spec && typeof spec === 'object', 'spec must be an object');
  if (errors.length) return { ok: false, errors };

  req(spec.specVersion === 1, 'specVersion must be 1');
  req(typeof spec.id === 'string' && /^job-[0-9a-z-]{4,64}$/.test(spec.id),
    'id must match ^job-[0-9a-z-]{4,64}$');
  req(Object.prototype.hasOwnProperty.call(ARCHETYPES, spec.archetype),
    `archetype must be one of: ${Object.keys(ARCHETYPES).join(', ')}`);
  req(spec.need && typeof spec.need.summary === 'string' && spec.need.summary.length >= 20,
    'need.summary must be at least 20 characters');
  req(spec.price && typeof spec.price.amount === 'number' && spec.price.amount > 0,
    'price.amount must be a positive number');
  req(spec.price && /^[A-Z]{3}$/.test(String(spec.price.currency || '')),
    'price.currency must be a 3-letter code');
  req(Array.isArray(spec.conformance) && spec.conformance.length >= 1,
    'conformance must be a non-empty array');
  req(Array.isArray(spec.fitness), 'fitness must be an array (empty only on a written waiver)');

  const rp = spec.releasePolicy;
  req(rp && Number.isInteger(rp.disputeWindowDays) && rp.disputeWindowDays >= 1,
    'releasePolicy.disputeWindowDays must be an integer >= 1');
  req(rp && Number.isInteger(rp.timeoutReleaseDays) && rp.timeoutReleaseDays >= 1,
    'releasePolicy.timeoutReleaseDays must be an integer >= 1');
  req(rp && Number.isInteger(rp.deliveryDays) && rp.deliveryDays >= 1,
    'releasePolicy.deliveryDays must be an integer >= 1: the days the bidder has to deliver, ' +
    'counted from the award');
  if (rp && Number.isInteger(rp.disputeWindowDays) && Number.isInteger(rp.timeoutReleaseDays)) {
    req(rp.timeoutReleaseDays >= rp.disputeWindowDays,
      'releasePolicy.timeoutReleaseDays must be >= disputeWindowDays, or timeout release would ' +
      'fire while the buyer could still dispute');
  }

  const seen = new Set();
  (Array.isArray(spec.conformance) ? spec.conformance : []).forEach((c, i) => {
    const at = `conformance[${i}]`;
    if (!c || typeof c !== 'object') { errors.push(`${at} must be an object`); return; }
    if (typeof c.id !== 'string' || !/^c-[0-9a-z-]{2,48}$/.test(c.id)) {
      errors.push(`${at}.id must match ^c-[0-9a-z-]{2,48}$`);
    } else if (seen.has(c.id)) {
      errors.push(`${at}.id duplicates an earlier criterion id (${c.id})`);
    } else {
      seen.add(c.id);
    }
    if (typeof c.statement !== 'string' || c.statement.length < 10) {
      errors.push(`${at}.statement must be at least 10 characters`);
    }
    if (!c.check || typeof c.check !== 'object' || typeof c.check.kind !== 'string') {
      errors.push(`${at}.check must be an object with a kind`);
    } else if (!EXECUTABLE_KINDS.has(c.check.kind) && c.check.kind !== 'manual') {
      errors.push(`${at}.check.kind is unknown: ${c.check.kind}`);
    } else if (c.check.kind === 'manual') {
      if (typeof c.check.why !== 'string' || c.check.why.length < 10) {
        errors.push(`${at}.check.why must explain, in 10+ characters, why no machine can decide it`);
      }
      if (c.critical === true) {
        errors.push(`${at} is both critical and manual, so it can never auto-release and can ` +
          `never be waived: this job could only ever end in dispute. Make the criterion ` +
          `decidable, or move it to fitness.`);
      }
    }
  });

  if (spec.valueContract !== undefined) {
    const v = valueLib.validateValueContract(spec.valueContract);
    for (const e of v.errors || []) errors.push(`valueContract: ${e}`);
  }

  return { ok: errors.length === 0, errors };
}

function decidability(spec) {
  const list = Array.isArray(spec.conformance) ? spec.conformance : [];
  const total = list.length;
  const decidable = list.filter(c => c.check && EXECUTABLE_KINDS.has(c.check.kind)).length;
  const manual = list.filter(c => c.check && c.check.kind === 'manual');
  return {
    total,
    decidable,
    manual: manual.length,
    manualIds: manual.map(c => c.id),
    share: total === 0 ? 0 : decidable / total,
  };
}

function admit(spec, { allowCommands = false, record = {} } = {}) {
  const structural = validateSpec(spec);
  if (!structural.ok) {
    return { admitted: false, reasons: structural.errors, decidability: null, rung: null };
  }

  const d = decidability(spec);
  const reasons = [];

  const rung = rungFor(spec.archetype, record);

  if (d.manual > MAX_MANUAL_IN_CONFORMANCE) {
    reasons.push(
      `${d.manual} of ${d.total} conformance criteria need a human (${d.manualIds.join(', ')}). ` +
      `Conformance must be fully machine-decidable: an undecidable criterion blocks release ` +
      `unconditionally, so this job could never auto-release. Move them to fitness, or make ` +
      `them decidable.`
    );
  }

  if (!allowCommands) {
    const cmd = (spec.conformance || [])
      .filter(c => c.check && c.check.kind === 'command-exit-zero')
      .map(c => c.id);
    if (cmd.length > 0) {
      reasons.push(
        `${cmd.length} conformance criteria use command-exit-zero (${cmd.join(', ')}) but this ` +
        `runner has commands disabled, so they would come back inconclusive and the job would ` +
        `dispute every time. Admit it only on a sandboxed runner with allowCommands.`
      );
    }
  }

  if (Array.isArray(spec.fitness) && spec.fitness.length === 0) {
    reasons.push(
      'fitness is empty. Almost every real job carries some judgement the platform cannot ' +
      'verify; an empty list usually means it was not thought about, and an unstated ' +
      'fitness risk is the dispute every unhappy buyer brings.'
    );
  }

  return { admitted: reasons.length === 0, reasons, decidability: d, rung };
}

module.exports = {
  ARCHETYPES, RUNG, PROMOTE_AFTER_VERIFIED, MAX_UPHELD_DISPUTE_RATE,
  MAX_MANUAL_IN_CONFORMANCE, EXECUTABLE_KINDS,
  loadSpec, validateSpec, decidability, admit, rungFor,
};
