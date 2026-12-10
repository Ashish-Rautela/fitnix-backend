import test from 'node:test';
import assert from 'node:assert/strict';
import { handler } from '../services/_shared/health.mjs';

test('GET /health returns 200 and ok payload', async () => {
  const res = await handler({ requestContext: { requestId: 'req-123' } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'application/json');

  const body = JSON.parse(res.body);
  assert.equal(body.status, 'ok');
  assert.equal(body.service, 'deadlift-backend');
  assert.equal(body.requestId, 'req-123');
  assert.ok(!Number.isNaN(Date.parse(body.timestamp)));
});
