'use strict';
// Tests for the MCP server. Run: node test/run-mcp-tests.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { handle } = require('../src/mcp-server');

const EXAMPLE = path.join(__dirname, '..', 'examples', 'order-validation.job.json');
let passed = 0, failed = 0; const failures = [];
function test(name, fn) {
  try { fn(); passed++; process.stdout.write('.'); }
  catch (e) { failed++; failures.push({ name, e }); process.stdout.write('F'); }
}
const call = (name, args) => handle({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } });
const body = r => JSON.parse(r.result.content[0].text);

function goodDelivery() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alternately-mcp-'));
  for (const d of ['results', 'src', 'docs']) fs.mkdirSync(path.join(root, d));
  fs.writeFileSync(path.join(root, 'results', 'truth-table.json'), JSON.stringify({
    summary: { mismatches: 0 }, edgeCases: Array.from({ length: 24 }, (_, i) => ({ case: i + 1, ok: true })) }));
  fs.writeFileSync(path.join(root, 'results', 'routing.json'), JSON.stringify({ leakedToErp: 0, decisionsWithoutAuditRecord: 0 }));
  fs.writeFileSync(path.join(root, 'src', 'config.js'), 'module.exports = { endpoint: process.env.ERP_URL };\n');
  fs.writeFileSync(path.join(root, 'docs', 'RUNBOOK.md'), '# Runbook\nOwner: named.\n');
  return root;
}

test('initialize answers with the server and a tools capability', () => {
  const r = handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  assert.strictEqual(r.result.serverInfo.name, 'alternately');
  assert.ok(r.result.capabilities.tools);
  assert.strictEqual(r.result.protocolVersion, '2025-06-18');
});

test('notifications get no reply, unknown methods get -32601', () => {
  assert.strictEqual(handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.strictEqual(handle({ jsonrpc: '2.0', id: 2, method: 'nope' }).error.code, -32601);
});

test('tools/list names the three tools, each with an input schema', () => {
  const t = handle({ jsonrpc: '2.0', id: 3, method: 'tools/list' }).result.tools;
  assert.deepStrictEqual(t.map(x => x.name).sort(), ['check_delivery', 'how_it_works', 'validate_spec']);
  for (const x of t) assert.strictEqual(x.inputSchema.type, 'object');
});

test('validate_spec admits the example, on the Supervised rung with no record', () => {
  const b = body(call('validate_spec', { specPath: EXAMPLE }));
  assert.strictEqual(b.admitted, true, JSON.stringify(b.reasons)); assert.strictEqual(b.rung, 'supervised');
});

test('validate_spec refuses a spec with a manual criterion, and says why', () => {
  const s = JSON.parse(fs.readFileSync(EXAMPLE, 'utf8'));
  s.conformance[0].critical = false;
  s.conformance[0].check = { kind: 'manual', why: 'only a person can judge whether this reads well' };
  const b = body(call('validate_spec', { spec: s }));
  assert.strictEqual(b.admitted, false); assert.ok(b.reasons.some(x => /need a human/.test(x)));
});

test('check_delivery: a good delivery is ready, a broken one is not and names the failure', () => {
  const root = goodDelivery();
  let b = body(call('check_delivery', { specPath: EXAMPLE, deliveryPath: root }));
  assert.strictEqual(b.ready, true, JSON.stringify(b.results));
  fs.unlinkSync(path.join(root, 'docs', 'RUNBOOK.md'));
  b = body(call('check_delivery', { specPath: EXAMPLE, deliveryPath: root }));
  assert.strictEqual(b.ready, false); assert.ok(b.results.some(r => r.status === 'fail'));
});

test('check_delivery on a missing folder is a tool error the agent can read, not a crash', () => {
  const r = call('check_delivery', { specPath: EXAMPLE, deliveryPath: path.join(os.tmpdir(), 'no-such-alt-dir-xyz') });
  assert.strictEqual(r.result.isError, true); assert.ok(/no delivery folder/.test(r.result.content[0].text));
});

test('a spec with a command check: refused for this runner, and the command is never run on the bidder\'s machine', () => {
  const s = JSON.parse(fs.readFileSync(EXAMPLE, 'utf8'));
  s.conformance[0].check = { kind: 'command-exit-zero', command: 'node -e "require(\'fs\').writeFileSync(\'RAN\', \'x\')"' };
  const v = body(call('validate_spec', { spec: s }));
  assert.strictEqual(v.admitted, false); assert.ok(v.reasons.some(x => /command-exit-zero/.test(x)), JSON.stringify(v.reasons));
  const root = goodDelivery();
  const b = body(call('check_delivery', { spec: s, deliveryPath: root }));
  assert.strictEqual(fs.existsSync(path.join(root, 'RAN')), false, 'the command must not run');
  assert.strictEqual(b.results[0].status, 'inconclusive');
  assert.strictEqual(b.ready, false, 'an undecided criterion is not ready');
});

test('an unknown tool is a protocol error', () => {
  assert.strictEqual(call('pay_me', {}).error.code, -32602);
});

test('over real stdio: initialize, list and call in one session', () => {
  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'how_it_works', arguments: {} } },
  ].map(x => JSON.stringify(x)).join('\n') + '\nnot json\n';
  const p = spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'mcp-server.js')], { input: lines, encoding: 'utf8' });
  const out = p.stdout.trim().split('\n').map(l => JSON.parse(l));
  assert.deepStrictEqual(out.map(o => o.id), [1, 2, 3, null], 'one reply per request, none for the notification');
  assert.ok(/Intelligence brokers/.test(out[2].result.content[0].text));
  assert.strictEqual(out[3].error.code, -32700);
});

console.log('\n');
for (const f of failures) console.log(`FAILED: ${f.name}\n  ${f.e && f.e.message}\n`);
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
