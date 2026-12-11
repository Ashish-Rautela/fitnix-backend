import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROLES, STATUS, MEMBERSHIP_STATUS } from '../../services/_shared/constants/roles.mjs';
import { createHandler } from '../../services/analyticsservice/functions/getDashboardAnalytics/index.mjs';

process.env.GYM_CORE_TABLE = 'fitnix-test-gym-core';
process.env.COGNITO_CLIENT_ID = 'test-client-id';

const BACKEND_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ANALYTICS_DIR = join(BACKEND_ROOT, 'services', 'analyticsservice');

function parseBody(res) {
  return JSON.parse(res.body);
}

test('getDashboardAnalytics computes growth, plan revenue, retention, expiring soon, and attendance trend', async () => {
  const fixedNow = new Date('2026-12-01T10:00:00.000Z');
  const members = [
    {
      memberId: 'm1',
      gymId: 'gym-1',
      fullName: 'Aarav',
      phone: '9000000001',
      status: STATUS.ACTIVE,
      currentPlanId: 'p1',
      currentPlanName: 'Monthly Gold',
      planPrice: 100,
      currency: 'INR',
      membershipStatus: MEMBERSHIP_STATUS.ACTIVE,
      membershipEndDate: '2026-12-05', // expiring in 4 days
      createdAt: '2026-12-01T08:00:00.000Z',
    },
    {
      memberId: 'm2',
      gymId: 'gym-1',
      fullName: 'Priya',
      phone: '9000000002',
      status: STATUS.ACTIVE,
      currentPlanId: 'p1',
      currentPlanName: 'Monthly Gold',
      planPrice: 100,
      currency: 'INR',
      membershipStatus: MEMBERSHIP_STATUS.ACTIVE,
      membershipEndDate: '2026-12-20', // expiring in 19 days (within 30d)
      createdAt: '2026-11-10T08:00:00.000Z',
    },
    {
      memberId: 'm3',
      gymId: 'gym-1',
      fullName: 'Kiran',
      phone: '9000000003',
      status: STATUS.ACTIVE,
      membershipStatus: MEMBERSHIP_STATUS.EXPIRED,
      membershipEndDate: '2026-10-01',
      createdAt: '2026-12-01T09:00:00.000Z',
    },
    {
      memberId: 'm4',
      gymId: 'gym-1',
      fullName: 'Archived',
      phone: '9000000004',
      status: STATUS.ARCHIVED,
      membershipStatus: MEMBERSHIP_STATUS.NONE,
      createdAt: '2026-12-01T09:00:00.000Z',
    },
  ];

  const plans = [
    { planId: 'p1', name: 'Monthly Gold', price: 100, currency: 'INR', status: STATUS.ACTIVE },
  ];

  const memberships = [
    { planId: 'p1', price: 100, startDate: '2026-12-01' },
    { planId: 'p1', price: 100, startDate: '2026-11-10' },
  ];

  const attendance = [
    { memberId: 'm1', date: '2026-12-01' },
    { memberId: 'm2', date: '2026-12-01' },
    { memberId: 'm1', date: '2026-11-30' },
  ];

  const staff = [
    { staffId: 's1', role: ROLES.TRAINER, status: STATUS.ACTIVE, linkedUserId: 'u1' },
    { staffId: 's2', role: ROLES.STAFF, status: STATUS.ACTIVE },
    { staffId: 's3', role: ROLES.TRAINER, status: STATUS.ARCHIVED },
  ];

  const leads = [
    { leadId: 'l1', status: 'NEW' },
    { leadId: 'l2', status: 'TRIAL' },
    { leadId: 'l3', status: 'CONVERTED' },
    { leadId: 'l4', status: 'LOST' },
  ];

  const db = {
    send: async (cmd) => {
      if (cmd.constructor.name === 'GetCommand') {
        return { Item: { gymId: 'gym-1', role: ROLES.OWNER, status: STATUS.ACTIVE } };
      }
      const vals = cmd.input.ExpressionAttributeValues;
      if (vals[':prefix'] === 'MEMBER#') return { Items: members };
      if (vals[':prefix'] === 'PLAN#') return { Items: plans };
      if (vals[':prefix'] === 'MEMBERSHIP#') return { Items: memberships };
      if (vals[':prefix'] === 'STAFF#') return { Items: staff };
      if (vals[':prefix'] === 'LEAD#') return { Items: leads };
      if (vals[':startSk'] && vals[':endSk']) {
        assert.equal(vals[':startSk'], 'ATTENDANCE#2026-11-02');
        assert.equal(vals[':endSk'], 'ATTENDANCE#2026-12-01~');
        return { Items: attendance };
      }
      throw new Error(`Unexpected QueryCommand: ${cmd.input.KeyConditionExpression}`);
    },
  };

  const handler = createHandler({ docClient: db, getNow: () => fixedNow });
  const res = await handler({
    pathParameters: { gymId: 'gym-1' },
    queryStringParameters: { days: '7' },
    requestContext: {
      authorizer: {
        jwt: {
          claims: {
            sub: 'owner-1',
            aud: 'test-client-id',
            exp: Math.floor(Date.now() / 1000) + 3600,
          },
        },
      },
    },
  });

  assert.equal(res.statusCode, 200);
  const data = parseBody(res).data;

  assert.equal(data.summary.totalMembers, 3);
  assert.equal(data.summary.archivedMembers, 1);
  assert.equal(data.summary.activeMemberships, 2);
  assert.equal(data.summary.expiredMemberships, 1);
  assert.equal(data.summary.newMembersThisMonth, 2);
  assert.equal(data.summary.newMembersLastMonth, 1);
  assert.equal(data.summary.memberGrowthPercent, 100);
  assert.equal(data.summary.todayCheckIns, 2);
  assert.equal(data.summary.periodCheckIns, 3);
  assert.equal(data.summary.retentionRate, 66.7);
  assert.equal(data.summary.activeAttendanceRate30d, 66.7);

  assert.equal(data.revenue.currency, 'INR');
  assert.equal(data.revenue.totalAssignedRevenue, 200);
  assert.equal(data.revenue.revenueThisMonth, 100);
  assert.equal(data.revenue.revenueLastMonth, 100);
  assert.equal(data.revenue.estimatedActivePlanValue, 200);

  assert.equal(data.planBreakdown.length, 1);
  assert.equal(data.planBreakdown[0].activeMembers, 2);
  assert.equal(data.planBreakdown[0].revenue, 200);

  assert.equal(data.expiringSoon.expiringIn7Days.length, 1);
  assert.equal(data.expiringSoon.expiringIn7Days[0].memberId, 'm1');
  assert.equal(data.expiringSoon.expiringIn7Days[0].daysRemaining, 4);
  assert.equal(data.expiringSoon.expiringIn30Days.length, 2);
  assert.equal(data.expiringSoon.expiringIn30DaysCount, 2);

  assert.equal(data.crm.totalLeads, 4);
  assert.equal(data.crm.openLeads, 2);
  assert.equal(data.crm.convertedLeads, 1);
  assert.equal(data.crm.lostLeads, 1);
  assert.equal(data.crm.conversionRate, 25);

  assert.equal(data.staff.totalStaff, 2);
  assert.equal(data.staff.activeTrainers, 1);
  assert.equal(data.staff.linkedAccounts, 1);

  assert.equal(data.attendanceTrend.length, 7);
  assert.equal(data.attendanceTrend[6].date, '2026-12-01');
  assert.equal(data.attendanceTrend[6].checkIns, 2);
  assert.equal(data.memberGrowthTrend.length, 6);
});

test('analyticsservice template.yaml is valid SAM structure with read-only IAM', () => {
  const tpl = readFileSync(join(ANALYTICS_DIR, 'template.yaml'), 'utf8');
  const globalsSection = tpl.split(/\r?\nResources:/)[0];
  assert.doesNotMatch(globalsSection, /^\s+Role:/m);

  assert.match(tpl, /fitnix-identityservice-\$\{Stage\}-HttpApiId/);
  assert.match(tpl, /Role:\s*!GetAtt AnalyticsLambdaRole\.Arn\b/);
  assert.doesNotMatch(tpl, /dynamodb:PutItem|dynamodb:UpdateItem|dynamodb:DeleteItem/);

  const handlers = [...tpl.matchAll(/Handler:\s*(analyticsservice\/functions\/[^\s]+)/g)];
  assert.equal(handlers.length, 1);
  const fileRel = handlers[0][1].replace(/^analyticsservice\//, '').replace(/\.handler$/, '.mjs');
  assert.ok(existsSync(join(ANALYTICS_DIR, fileRel)));
});

test('getDashboardAnalytics uses gym settings currency when no plans exist yet', async () => {
  const fixedNow = new Date('2026-12-01T10:00:00.000Z');
  const db = {
    send: async (cmd) => {
      if (cmd.constructor.name === 'GetCommand') {
        if (cmd.input.Key?.SK === 'SETTINGS') {
          return { Item: { gymId: 'gym-1', currency: 'INR' } };
        }
        return { Item: { gymId: 'gym-1', role: ROLES.OWNER, status: STATUS.ACTIVE } };
      }
      return { Items: [] };
    },
  };

  const handler = createHandler({ docClient: db, getNow: () => fixedNow });
  const res = await handler({
    pathParameters: { gymId: 'gym-1' },
    queryStringParameters: { days: '7' },
    requestContext: {
      authorizer: {
        jwt: {
          claims: {
            sub: 'owner-1',
            aud: 'test-client-id',
            exp: Math.floor(Date.now() / 1000) + 3600,
          },
        },
      },
    },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(parseBody(res).data.revenue.currency, 'INR');
});
