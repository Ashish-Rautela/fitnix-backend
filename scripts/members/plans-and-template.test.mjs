import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROLES, STATUS } from '../../services/_shared/constants/roles.mjs';
import { createHandler as createPlanHandler } from '../../services/memberservice/functions/createPlan/index.mjs';
import { createHandler as listPlansHandler } from '../../services/memberservice/functions/listPlans/index.mjs';
import { createHandler as updatePlanHandler } from '../../services/memberservice/functions/updatePlan/index.mjs';
import { createHandler as deletePlanHandler } from '../../services/memberservice/functions/deletePlan/index.mjs';

process.env.GYM_CORE_TABLE = 'fitnix-test-gym-core';
process.env.COGNITO_CLIENT_ID = 'test-client-id';

const BACKEND_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MEMBERS_DIR = join(BACKEND_ROOT, 'services', 'memberservice');

function makeEvent({ role, gymId = 'gym-1', planId, body, queryStringParameters } = {}) {
  return {
    headers: {},
    pathParameters: {
      gymId,
      ...(planId ? { planId } : {}),
    },
    queryStringParameters,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    requestContext: {
      authorizer: {
        jwt: {
          claims: {
            sub: `user-${role}`,
            aud: 'test-client-id',
            exp: Math.floor(Date.now() / 1000) + 3600,
          },
        },
      },
    },
  };
}

function parseBody(res) {
  return JSON.parse(res.body);
}

test('createPlan, listPlans, updatePlan, and deletePlan enforce roles and DynamoDB checks', async () => {
  const dbWithRole = (role) => ({
    send: async (cmd) => {
      const name = cmd.constructor.name;
      if (name === 'GetCommand') {
        return { Item: { gymId: 'gym-1', role, status: STATUS.ACTIVE } };
      }
      if (name === 'QueryCommand') {
        return {
          Items: [
            { planId: 'p1', gymId: 'gym-1', name: 'Monthly', durationDays: 30, price: 30, status: STATUS.ACTIVE },
            { planId: 'p2', gymId: 'gym-1', name: 'Old Plan', durationDays: 30, price: 20, status: STATUS.INACTIVE },
          ],
        };
      }
      if (name === 'UpdateCommand') {
        if (cmd.input.Key.SK === 'PLAN#missing') {
          const err = new Error('ConditionalCheckFailedException');
          err.name = 'ConditionalCheckFailedException';
          throw err;
        }
        return {
          Attributes: {
            planId: 'p1',
            gymId: 'gym-1',
            name: 'Monthly Plus',
            durationDays: 30,
            price: 45,
            currency: 'USD',
            status: STATUS.ACTIVE,
          },
        };
      }
      return {};
    },
  });

  // STAFF cannot create plan
  const staffCreate = await createPlanHandler({ docClient: dbWithRole(ROLES.STAFF) })(
    makeEvent({ role: ROLES.STAFF, body: { name: 'Monthly', durationDays: 30, price: 40 } })
  );
  assert.equal(staffCreate.statusCode, 403);

  // OWNER creates plan
  const ownerCreate = await createPlanHandler({
    docClient: dbWithRole(ROLES.OWNER),
    generateId: () => 'plan-1',
  })(
    makeEvent({
      role: ROLES.OWNER,
      body: { name: 'Quarterly', durationDays: 90, price: 120, currency: 'inr', features: ['Sauna'] },
    })
  );
  assert.equal(ownerCreate.statusCode, 201);
  assert.equal(parseBody(ownerCreate).data.plan.currency, 'INR');

  // TRAINER lists active plans by default and can include inactive
  const trainerListActive = await listPlansHandler({ docClient: dbWithRole(ROLES.TRAINER) })(
    makeEvent({ role: ROLES.TRAINER })
  );
  assert.equal(parseBody(trainerListActive).data.count, 1);

  const trainerListAll = await listPlansHandler({ docClient: dbWithRole(ROLES.TRAINER) })(
    makeEvent({ role: ROLES.TRAINER, queryStringParameters: { includeInactive: 'true' } })
  );
  assert.equal(parseBody(trainerListAll).data.count, 2);

  // MANAGER updates plan and gets 404 on missing
  const updateOk = await updatePlanHandler({ docClient: dbWithRole(ROLES.MANAGER) })(
    makeEvent({ role: ROLES.MANAGER, planId: 'p1', body: { name: 'Monthly Plus', price: 45 } })
  );
  assert.equal(updateOk.statusCode, 200);
  assert.equal(parseBody(updateOk).data.plan.price, 45);

  const deleteMissing = await deletePlanHandler({ docClient: dbWithRole(ROLES.MANAGER) })(
    makeEvent({ role: ROLES.MANAGER, planId: 'missing' })
  );
  assert.equal(deleteMissing.statusCode, 404);
  assert.equal(parseBody(deleteMissing).code, 'PLAN_NOT_FOUND');

  const deleteOk = await deletePlanHandler({ docClient: dbWithRole(ROLES.MANAGER) })(
    makeEvent({ role: ROLES.MANAGER, planId: 'p1' })
  );
  assert.equal(deleteOk.statusCode, 200);
  assert.equal(parseBody(deleteOk).data.status, STATUS.INACTIVE);
});

test('memberservice template.yaml attaches cleanly to IdentityHttpApi and defines valid handlers', () => {
  const membersTpl = readFileSync(join(MEMBERS_DIR, 'template.yaml'), 'utf8');
  const identityTpl = readFileSync(
    join(BACKEND_ROOT, 'services', 'identityservice', 'template.yaml'),
    'utf8'
  );

  // identityservice exports HttpApiId and allows PATCH/DELETE CORS methods
  assert.match(identityTpl, /HttpApiId:/);
  assert.match(identityTpl, /-\s*PATCH\b/);
  assert.match(identityTpl, /-\s*DELETE\b/);

  // SAM Globals.Function must never define Role
  const globalsSection = membersTpl.split(/\r?\nResources:/)[0];
  assert.doesNotMatch(globalsSection, /^\s+Role:/m);

  // Cross-stack imports + JWT Authorizer
  assert.match(membersTpl, /fitnix-identityservice-\$\{Stage\}-HttpApiId/);
  assert.match(membersTpl, /fitnix-identityservice-\$\{Stage\}-UserPoolId/);
  assert.match(membersTpl, /fitnix-identityservice-\$\{Stage\}-UserPoolClientId/);
  assert.match(membersTpl, /Type:\s*AWS::ApiGatewayV2::Authorizer\b/);

  const fnCount = [...membersTpl.matchAll(/Type:\s*AWS::Serverless::Function\b/g)].length;
  const roleCount = [...membersTpl.matchAll(/Role:\s*!GetAtt MembersLambdaRole\.Arn\b/g)].length;
  const routeCount = [...membersTpl.matchAll(/Type:\s*AWS::ApiGatewayV2::Route\b/g)].length;
  assert.equal(fnCount, 10);
  assert.equal(roleCount, 10);
  assert.equal(routeCount, 10);

  const handlers = [...membersTpl.matchAll(/Handler:\s*(memberservice\/functions\/[^\s]+)/g)];
  assert.equal(handlers.length, 10);
  for (const [, handlerRef] of handlers) {
    const fileRel = handlerRef.replace(/^memberservice\//, '').replace(/\.handler$/, '.mjs');
    assert.ok(existsSync(join(MEMBERS_DIR, fileRel)), `Missing handler file: ${fileRel}`);
  }
});

test('memberservice does not include forbidden root layer directories', () => {
  const forbidden = ['domain', 'repositories', 'schemas', 'services', 'controllers', 'tests'];
  for (const dir of forbidden) {
    assert.equal(
      existsSync(join(MEMBERS_DIR, dir)),
      false,
      `Forbidden directory exists at memberservice root: ${dir}`
    );
  }
});
