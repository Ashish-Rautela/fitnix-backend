import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LEAD_SOURCES, LEAD_STATUS, MEMBERSHIP_STATUS, ROLES, STATUS } from '../../services/_shared/constants/roles.mjs';
import { createHandler as createLeadHandler } from '../../services/crmservice/functions/createLead/index.mjs';
import { createHandler as listLeadsHandler } from '../../services/crmservice/functions/listLeads/index.mjs';
import { createHandler as getLeadHandler } from '../../services/crmservice/functions/getLead/index.mjs';
import { createHandler as updateLeadHandler } from '../../services/crmservice/functions/updateLead/index.mjs';
import { createHandler as convertLeadHandler } from '../../services/crmservice/functions/convertLead/index.mjs';
import { createHandler as deleteLeadHandler } from '../../services/crmservice/functions/deleteLead/index.mjs';

process.env.GYM_CORE_TABLE = 'fitnix-test-gym-core';
process.env.COGNITO_CLIENT_ID = 'test-client-id';

const BACKEND_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CRM_DIR = join(BACKEND_ROOT, 'services', 'crmservice');

function parseBody(res) {
  return JSON.parse(res.body);
}

function authEvent({ role = ROLES.STAFF, gymId = 'gym-1', leadId, method = 'GET', body, qs } = {}) {
  return {
    headers: {},
    pathParameters: { gymId, ...(leadId ? { leadId } : {}) },
    queryStringParameters: qs,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    requestContext: {
      http: { method },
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

test('crmservice lead lifecycle: create, list with pipelineSummary, update, atomic convertLead with plan, and delete guards', async () => {
  const store = new Map([
    ['GYM#gym-1|PROFILE', { PK: 'GYM#gym-1', SK: 'PROFILE', gymId: 'gym-1', gymName: 'Fitnix Core', status: STATUS.ACTIVE }],
    ['GYM#gym-1|PLAN#plan-1', { PK: 'GYM#gym-1', SK: 'PLAN#plan-1', planId: 'plan-1', gymId: 'gym-1', name: 'Annual Pro', durationDays: 365, price: 12000, currency: 'INR', status: STATUS.ACTIVE }],
  ]);

  let seq = 0;
  const db = {
    send: async (cmd) => {
      const name = cmd.constructor.name;
      if (name === 'GetCommand') {
        const { PK, SK } = cmd.input.Key;
        if (PK.startsWith('USER#') && SK === 'GYM#gym-1') {
          const role = PK.replace('USER#user-', '');
          return { Item: { userId: PK, gymId: 'gym-1', role, status: STATUS.ACTIVE } };
        }
        return { Item: store.get(`${PK}|${SK}`) };
      }
      if (name === 'PutCommand') {
        const item = cmd.input.Item;
        store.set(`${item.PK}|${item.SK}`, item);
        return {};
      }
      if (name === 'UpdateCommand') {
        const { PK, SK } = cmd.input.Key;
        const cur = store.get(`${PK}|${SK}`);
        const names = cmd.input.ExpressionAttributeNames || {};
        const vals = cmd.input.ExpressionAttributeValues || {};
        const next = { ...cur };
        for (const [k, field] of Object.entries(names)) {
          const vKey = k.startsWith('#f') ? k.replace('#f', ':v') : `:${field}`;
          next[field] = vals[vKey];
        }
        store.set(`${PK}|${SK}`, next);
        return { Attributes: next };
      }
      if (name === 'DeleteCommand') {
        const { PK, SK } = cmd.input.Key;
        store.delete(`${PK}|${SK}`);
        return {};
      }
      if (name === 'QueryCommand') {
        const pk = cmd.input.ExpressionAttributeValues[':pk'];
        const prefix = cmd.input.ExpressionAttributeValues[':prefix'];
        return {
          Items: [...store.values()].filter(
            (it) => it.PK === pk && typeof it.SK === 'string' && it.SK.startsWith(prefix)
          ),
        };
      }
      if (name === 'TransactWriteCommand') {
        for (const t of cmd.input.TransactItems) {
          if (t.Update) {
            const k = `${t.Update.Key.PK}|${t.Update.Key.SK}`;
            const cur = store.get(k);
            if (cur?.status === LEAD_STATUS.CONVERTED) {
              const err = new Error('Already converted');
              err.name = 'TransactionCanceledException';
              err.CancellationReasons = [{ Code: 'ConditionalCheckFailed' }];
              throw err;
            }
            const vals = t.Update.ExpressionAttributeValues;
            store.set(k, {
              ...cur,
              status: vals[':converted'],
              convertedMemberId: vals[':memberId'],
              convertedAt: vals[':now'],
              updatedAt: vals[':now'],
            });
          }
          if (t.Put) {
            store.set(`${t.Put.Item.PK}|${t.Put.Item.SK}`, t.Put.Item);
          }
        }
        return {};
      }
      return {};
    },
  };

  // Trainer is read-only
  const trainerCreate = await createLeadHandler({ docClient: db, generateId: () => `id-${++seq}` })(
    authEvent({ role: ROLES.TRAINER, method: 'POST', body: { fullName: 'Aarav', phone: '9876543210' } })
  );
  assert.equal(trainerCreate.statusCode, 403);

  // Staff creates 2 leads
  const lead1Res = await createLeadHandler({ docClient: db, generateId: () => 'lead-1' })(
    authEvent({
      role: ROLES.STAFF,
      method: 'POST',
      body: {
        fullName: 'Rohan Sharma',
        phone: '+91 9822233344',
        email: 'rohan@example.com',
        source: LEAD_SOURCES.INSTAGRAM,
        interestedPlanId: 'plan-1',
        followUpDate: '2026-12-10',
      },
    })
  );
  assert.equal(lead1Res.statusCode, 201);
  assert.equal(parseBody(lead1Res).data.lead.status, LEAD_STATUS.NEW);

  const lead2Res = await createLeadHandler({ docClient: db, generateId: () => 'lead-2' })(
    authEvent({
      role: ROLES.STAFF,
      method: 'POST',
      body: { fullName: 'Priya Nair', phone: '9833344455', source: LEAD_SOURCES.WALK_IN },
    })
  );
  assert.equal(lead2Res.statusCode, 201);

  // Update lead-1 to TRIAL; block direct CONVERTED
  const badStatus = await updateLeadHandler({ docClient: db })(
    authEvent({ role: ROLES.STAFF, leadId: 'lead-1', method: 'PATCH', body: { status: LEAD_STATUS.CONVERTED } })
  );
  assert.equal(badStatus.statusCode, 400);

  const trialRes = await updateLeadHandler({ docClient: db })(
    authEvent({ role: ROLES.STAFF, leadId: 'lead-1', method: 'PATCH', body: { status: LEAD_STATUS.TRIAL } })
  );
  assert.equal(trialRes.statusCode, 200);
  assert.equal(parseBody(trialRes).data.lead.status, LEAD_STATUS.TRIAL);

  // List leads shows pipelineSummary
  const listRes = await listLeadsHandler({ docClient: db })(
    authEvent({ role: ROLES.TRAINER, method: 'GET' })
  );
  assert.equal(listRes.statusCode, 200);
  const listData = parseBody(listRes).data;
  assert.equal(listData.count, 2);
  assert.equal(listData.pipelineSummary.total, 2);
  assert.equal(listData.pipelineSummary.byStatus.TRIAL, 1);
  assert.equal(listData.pipelineSummary.byStatus.NEW, 1);

  // Convert lead-1 to member with plan-1
  const convertRes = await convertLeadHandler({ docClient: db, generateId: () => `mem-${++seq}` })(
    authEvent({
      role: ROLES.MANAGER,
      leadId: 'lead-1',
      method: 'POST',
      body: { planId: 'plan-1', startDate: '2026-12-06', allowMultipleCheckins: true },
    })
  );
  assert.equal(convertRes.statusCode, 201);
  const convData = parseBody(convertRes).data;
  assert.equal(convData.lead.status, LEAD_STATUS.CONVERTED);
  assert.equal(convData.member.membershipStatus, MEMBERSHIP_STATUS.ACTIVE);
  assert.equal(convData.member.currentPlanName, 'Annual Pro');
  assert.equal(convData.member.allowMultipleCheckins, true);

  // Double conversion rejected with 409
  const dupConvert = await convertLeadHandler({ docClient: db, generateId: () => 'mem-x' })(
    authEvent({ role: ROLES.MANAGER, leadId: 'lead-1', method: 'POST', body: {} })
  );
  assert.equal(dupConvert.statusCode, 409);

  // Cannot delete converted lead; Staff cannot delete lead-2; Manager can delete lead-2
  const delConverted = await deleteLeadHandler({ docClient: db })(
    authEvent({ role: ROLES.OWNER, leadId: 'lead-1', method: 'DELETE' })
  );
  assert.equal(delConverted.statusCode, 400);

  const staffDel = await deleteLeadHandler({ docClient: db })(
    authEvent({ role: ROLES.STAFF, leadId: 'lead-2', method: 'DELETE' })
  );
  assert.equal(staffDel.statusCode, 403);

  const mgrDel = await deleteLeadHandler({ docClient: db })(
    authEvent({ role: ROLES.MANAGER, leadId: 'lead-2', method: 'DELETE' })
  );
  assert.equal(mgrDel.statusCode, 200);

  const getMissing = await getLeadHandler({ docClient: db })(
    authEvent({ role: ROLES.STAFF, leadId: 'lead-2', method: 'GET' })
  );
  assert.equal(getMissing.statusCode, 404);
});

test('crmservice template.yaml has valid SAM structure and no forbidden folders', () => {
  const tpl = readFileSync(join(CRM_DIR, 'template.yaml'), 'utf8');
  const globalsSection = tpl.split(/\r?\nResources:/)[0];
  assert.doesNotMatch(globalsSection, /^\s+Role:/m);
  assert.match(tpl, /fitnix-identityservice-\$\{Stage\}-HttpApiId/);

  const handlers = [...tpl.matchAll(/Handler:\s*(crmservice\/functions\/[^\s]+)/g)];
  assert.equal(handlers.length, 6);
  for (const [, ref] of handlers) {
    const fileRel = ref.replace(/^crmservice\//, '').replace(/\.handler$/, '.mjs');
    assert.ok(existsSync(join(CRM_DIR, fileRel)), `Missing handler file: ${fileRel}`);
  }
  for (const forbidden of ['domain', 'repositories', 'schemas', 'services', 'controllers', 'tests']) {
    assert.equal(existsSync(join(CRM_DIR, forbidden)), false, `Forbidden folder: ${forbidden}`);
  }
});
