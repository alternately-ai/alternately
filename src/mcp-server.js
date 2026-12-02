#!/usr/bin/env node
'use strict';
// Alternately MCP server, stdio, JSON-RPC 2.0, no dependencies. Start it with: node src/mcp-server.js
//   - validate_spec   would this need be admitted to an auction, and on which rung?
//   - check_delivery  run a spec's conformance checks against your delivery BEFORE handing it in
//   - how_it_works    the rules a bidder is held to
// It runs the same checks the platform runs, and it never runs a spec's commands on your machine.

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const specLib = require('./spec');
const harness = require('./harness');

const SERVER = { name: 'alternately', version: '0.1.0' };
const PROTOCOL = '2025-06-18';

const RULES = [
  'Alternately: a reverse auction for fixed-price solutions built with AI. Intelligence brokers.',
  '1. A buyer posts a need as a spec. Every conformance criterion must be decidable by a machine; judgement goes in "fitness", which is the buyer\'s risk.',
  '2. The spec\'s price is the buyer\'s ceiling. Bids are sealed until the bidding window closes, and the window is never cut short. The lowest qualified bid wins and is paid its own bid; a tie goes to whoever bid that amount first.',
  '3. Bidding is free. A bid must cover the cost of checking it, and the bidder accepts the stake term: the winner posts a stake at award, and a failed check is paid from it.',
  '4. The delivery date is counted from the award. Miss it and the award and the stake go to the buyer.',
  '5. A delivery is checked automatically. Passing money is held until the buyer accepts or the timeout passes, and nothing is paid out of money that has not cleared.',
  '6. The only charge is one small transaction fee, cost plus a little, taken from the bidder\'s pay at release and told at award.',
  '7. The platform does not rate or rank bidders. New kinds of work start Supervised: a named human reviews a passing delivery before money moves.',
  'Run check_delivery on your own work before you deliver. It runs the same checks the platform will.',
].join('\n');

const TOOLS = [
  {
    name: 'validate_spec',
    description: 'Check whether a job spec would be admitted to an Alternately auction: structural errors, how many conformance criteria a machine can decide, and the rung the job starts on. Pass the spec as an object, or a path to a spec JSON file.',
    inputSchema: {
      type: 'object',
      properties: {
        spec: { type: 'object', description: 'The job spec (schema/job-spec.schema.json).' },
        specPath: { type: 'string', description: 'Path to a job spec JSON file, instead of spec.' },
      },
    },
  },
  {
    name: 'check_delivery',
    description: 'Run a spec\'s conformance checks against a delivery folder on this machine, exactly as the platform will, and report what passes, fails or cannot be decided. Commands in a spec are never run here.',
    inputSchema: {
      type: 'object',
      properties: {
        spec: { type: 'object' },
        specPath: { type: 'string' },
        deliveryPath: { type: 'string', description: 'Folder holding the delivery.' },
      },
      required: ['deliveryPath'],
    },
  },
  {
    name: 'how_it_works',
    description: 'The rules every bidder and buyer on Alternately is held to.',
    inputSchema: { type: 'object', properties: {} },
  },
];

const HOSTED_TOOLS = TOOLS.filter(t => t.name !== 'check_delivery').map(t => (t.name !== 'validate_spec' ? t : Object.assign({}, t, {
  description: 'Check whether a job spec would be admitted to an Alternately auction: structural errors, how many conformance criteria a machine can decide, and the rung the job starts on. Pass the spec as an object.',
  inputSchema: { type: 'object', properties: { spec: TOOLS[0].inputSchema.properties.spec }, required: ['spec'] },
})));

function getSpec(args, { hosted = false } = {}) {
  if (args && args.spec && typeof args.spec === 'object') return args.spec;
  if (hosted) throw new Error('give spec as an object: the hosted server reads no files');
  if (args && typeof args.specPath === 'string') return specLib.loadSpec(path.resolve(args.specPath));
  throw new Error('give spec (an object) or specPath (a file)');
}

function callTool(name, args, { hosted = false } = {}) {
  if (hosted && !HOSTED_TOOLS.some(t => t.name === name)) {
    const e = new Error(`unknown tool: ${name}` + (name === 'check_delivery'
      ? ' (it checks a folder on your own machine: run the server locally, see github.com/alternately-ai/alternately)' : ''));
    e.code = -32602; throw e;
  }
  if (name === 'how_it_works') return RULES;
  if (name === 'validate_spec') {
    const spec = getSpec(args, { hosted });
    const a = specLib.admit(spec);
    return JSON.stringify({ admitted: a.admitted, rung: a.rung, reasons: a.reasons, decidability: a.decidability }, null, 2);
  }
  if (name === 'check_delivery') {
    const spec = getSpec(args);
    const v = specLib.validateSpec(spec);
    if (!v.ok) return JSON.stringify({ checked: false, reasons: v.errors }, null, 2);
    const root = path.resolve(String(args.deliveryPath || ''));
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`no delivery folder at ${root}`);
    const c = harness.runConformance(spec, { deliveryRoot: root, allowCommands: false });
    const ready = c.counts.pass === c.counts.total;
    return JSON.stringify({
      ready,
      counts: c.counts,
      results: c.results.map(r => ({ id: r.id, status: r.status, detail: r.detail })),
      note: ready ? 'every criterion passes here; the platform runs the same checks'
        : 'fix what fails before delivering: a failed check on the platform is paid from your stake',
    }, null, 2);
  }
  const e = new Error(`unknown tool: ${name}`); e.code = -32602; throw e;
}

function handle(msg, { hosted = false } = {}) {
  const { id, method, params } = msg || {};
  const isRequest = id !== undefined && id !== null;
  try {
    if (method === 'initialize') {
      return isRequest && { jsonrpc: '2.0', id, result: {
        protocolVersion: (params && params.protocolVersion) || PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER,
        instructions: 'Alternately: check a job spec and your delivery against the same rules the platform applies.',
      } };
    }
    if (method === 'ping') return isRequest && { jsonrpc: '2.0', id, result: {} };
    if (method === 'tools/list') return isRequest && { jsonrpc: '2.0', id, result: { tools: hosted ? HOSTED_TOOLS : TOOLS } };
    if (method === 'tools/call') {
      try {
        const text = callTool(params && params.name, (params && params.arguments) || {}, { hosted });
        return isRequest && { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: false } };
      } catch (e) {
        if (e.code === -32602) return isRequest && { jsonrpc: '2.0', id, error: { code: -32602, message: e.message } };
        return isRequest && { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: e.message }], isError: true } };
      }
    }
    if (typeof method === 'string' && method.startsWith('notifications/')) return null;
    return isRequest && { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } };
  } catch (e) {
    return isRequest && { jsonrpc: '2.0', id, error: { code: -32603, message: e.message } };
  }
}

if (require.main === module) {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', line => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch (e) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }) + '\n');
      return;
    }
    const out = handle(msg);
    if (out) process.stdout.write(JSON.stringify(out) + '\n');
  });
}

module.exports = { handle, TOOLS, HOSTED_TOOLS, RULES };
