'use strict';
// Value contracts: optional, agreed before delivery. One metric, a frozen baseline, unit economics and
// an attribution share fixed in advance. A measurement against it shows that a deal worked; it changes
// nobody's price.

const CATEGORIES = [
  'realised-cash-savings',
  'avoided-future-cost',
  'capacity-unlocked',
  'incremental-gross-margin',
  'risk-adjusted-avoided-loss',
];

const DIRECTION = { DECREASE: 'decrease', INCREASE: 'increase' };

const STATUS = {
  PROVEN: 'proven',
  NO_VALUE: 'no-value',                 // measured, and the metric did not move the agreed way
  NOT_YET: 'not-yet-provable',          // the measurement window has not closed
  INVALID: 'invalid-contract',          // the contract itself cannot support a claim
};

function validateValueContract(c, { deliveredAt } = {}) {
  const errors = [];
  const req = (cond, msg) => { if (!cond) errors.push(msg); };
  if (!c || typeof c !== 'object') return { ok: false, errors: ['value contract must be an object'] };

  req(typeof c.metric === 'string' && c.metric.length >= 5, 'metric must name the measured thing');
  req(CATEGORIES.includes(c.category),
    `category must be exactly one of the five: ${CATEGORIES.join(', ')}`);
  req(c.direction === DIRECTION.DECREASE || c.direction === DIRECTION.INCREASE,
    'direction must be "decrease" or "increase"');
  req(typeof c.unitValue === 'number' && c.unitValue > 0, 'unitValue must be a positive number');
  req(typeof c.currency === 'string' && /^[A-Z]{3}$/.test(c.currency), 'currency must be a 3-letter code');
  req(typeof c.attributionShare === 'number' && c.attributionShare > 0 && c.attributionShare <= 1,
    'attributionShare must be in (0, 1]');
  req(Number.isInteger(c.measurementWindowDays) && c.measurementWindowDays >= 1,
    'measurementWindowDays must be a positive integer');

  const b = c.baseline;
  req(b && typeof b.value === 'number' && Number.isFinite(b.value), 'baseline.value must be a number');
  req(b && Number.isInteger(b.measuredAt), 'baseline.measuredAt must be an integer timestamp');
  req(Number.isInteger(c.agreedAt), 'agreedAt must be an integer timestamp');

  if (b && Number.isInteger(b.measuredAt) && Number.isInteger(c.agreedAt)) {
    req(b.measuredAt <= c.agreedAt,
      'the baseline must be FROZEN before the contract is agreed: a baseline measured afterwards ' +
      'can be chosen to flatter the result');
  }
  if (Number.isInteger(deliveredAt) && Number.isInteger(c.agreedAt)) {
    req(c.agreedAt < deliveredAt,
      'the attribution share must be agreed BEFORE delivery: agreed afterwards, it is an argument ' +
      'about a number both sides can already see');
  }

  return { ok: errors.length === 0, errors };
}

function provenValue(contract, measurement, { deliveredAt } = {}) {
  const v = validateValueContract(contract, { deliveredAt });
  if (!v.ok) return { status: STATUS.INVALID, value: 0, errors: v.errors };

  if (!measurement || typeof measurement.value !== 'number' || !Number.isFinite(measurement.value)) {
    return { status: STATUS.INVALID, value: 0, errors: ['measurement.value must be a number'] };
  }
  if (!Number.isInteger(measurement.measuredAt) || !Number.isInteger(deliveredAt)) {
    return { status: STATUS.INVALID, value: 0, errors: ['measuredAt and deliveredAt are required'] };
  }

  const windowEnds = deliveredAt + contract.measurementWindowDays * 86400000;
  if (measurement.measuredAt < windowEnds) {
    return {
      status: STATUS.NOT_YET, value: 0,
      why: `the ${contract.measurementWindowDays}-day measurement window has not closed`,
      windowEndsAt: windowEnds,
    };
  }

  const raw = contract.direction === DIRECTION.DECREASE
    ? contract.baseline.value - measurement.value
    : measurement.value - contract.baseline.value;
  const delta = Math.max(0, raw);

  if (delta === 0) {
    return {
      status: STATUS.NO_VALUE, value: 0, delta: 0, rawDelta: raw,
      why: raw < 0
        ? 'the metric moved the wrong way, so no value was proven'
        : 'the metric did not move, so no value was proven',
    };
  }

  const gross = delta * contract.unitValue;
  const value = gross * contract.attributionShare;
  return {
    status: STATUS.PROVEN,
    value,
    currency: contract.currency,
    category: contract.category,
    delta,
    grossValue: gross,
    attributionShare: contract.attributionShare,
    why: `${contract.metric}: ${contract.baseline.value} -> ${measurement.value} ` +
      `(${delta} ${contract.direction === DIRECTION.DECREASE ? 'fewer' : 'more'}), ` +
      `x ${contract.unitValue} ${contract.currency} x ${contract.attributionShare} attribution`,
  };
}

module.exports = {
  CATEGORIES, DIRECTION, STATUS,
  validateValueContract, provenValue,
};
