import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHECKIN_MODES, ROLES, STATUS } from '../../services/_shared/constants/roles.mjs';
import { createHandler as createGymHandler } from '../../services/gymservice/functions/createGym/index.mjs';
import { createHandler as getGymHandler } from '../../services/gymservice/functions/getGym/index.mjs';
import { createHandler as updateGymHandler } from '../../services/gymservice/functions/updateGym/index.mjs';
import { createHandler as updateGymSettingsHandler } from '../../services/gymservice/functions/updateGymSettings/index.mjs';

process.env.GYM_CORE_TABLE = 'fitnix-test-gym-core';
process.env.COGNITO_CLIENT_ID = 'test-client-id';

const BACKEND_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const GYM_DIR = join(BACKEND_ROOT, 'services', 'gymservice');

function parseBody(res) {
  return JSON.parse(res.body);
}

function authEvent({ userId = 'owner-1', gymId, method = 'GET', body } = {}) {
  return {
    headers: {},
    pathParameters: gymId ? { gymId } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    requestContext: {
      http: { method },
      authorizer: {
        jwt: {
          claims: {
            sub: userId,
            aud: 'test-client-id',
            exp: Math.floor(Date.now() / 1000) + 3600,
          },
        },
      },
    },
  };
}

test('createGym creates additional branch atomically and requires completed onboarding', async () => {
  let onboardingCompleted = false;
  const store = new Map();

  const db = {
    send: async (cmd) => {
      const name = cmd.constructor.name;
      if (name === 'GetCommand') {
        const { PK, SK } = cmd.input.Key;
        if (PK === 'USER#owner-1' && SK === 'PROFILE') {
          return { Item: { PK, SK, userId: 'owner-1', onboardingCompleted } };
        }
        return { Item: store.get(`${PK}|${SK}`) };
      }
      if (name === 'TransactWriteCommand') {
        for (const t of cmd.input.TransactItems) {
          if (t.Put) store.set(`${t.Put.Item.PK}|${t.Put.Item.SK}`, t.Put.Item);
          if (t.Update) {
            store.set('defaultUpdated', t.Update.ExpressionAttributeValues[':gymId']);
          }
        }
        return {};
      }
      return {};
    },
  };

  const unboardedRes = await createGymHandler({ docClient: db, generateId: () => 'gym-2' })(
    authEvent({
      method: 'POST',
      body: { gymName: 'Fitnix South', gymLocation: { city: 'Pune' } },
    })
  );
  assert.equal(unboardedRes.statusCode, 400);

  onboardingCompleted = true;
  const createdRes = await createGymHandler({ docClient: db, generateId: () => 'gym-2' })(
    authEvent({
      method: 'POST',
      body: {
        gymName: 'Fitnix South',
        gymLocation: { city: 'Pune', state: 'MH' },
        phone: '+91 9876543210',
        operatingHours: { monFri: '06:00 - 22:00', satSun: '07:00 - 20:00' },
        currency: 'INR',
        timezone: 'Asia/Kolkata',
        checkinMode: CHECKIN_MODES.QR_ONLY,
        autoRenewReminderDays: 10,
        setAsDefault: true,
      },
    })
  );

  assert.equal(createdRes.statusCode, 201);
  const data = parseBody(createdRes).data;
  assert.equal(data.gym.gymId, 'gym-2');
  assert.equal(data.gym.gymName, 'Fitnix South');
  assert.equal(data.membership.role, ROLES.OWNER);
  assert.equal(data.settings.currency, 'INR');
  assert.equal(data.settings.checkinMode, CHECKIN_MODES.QR_ONLY);
  assert.equal(data.settings.autoRenewReminderDays, 10);
  assert.equal(store.get('defaultUpdated'), 'gym-2');
});

test('getGym, updateGym (with gymName sync), and updateGymSettings enforce RBAC and persist updates', async () => {
  const userGyms = new Map([
    ['USER#owner-1|GYM#gym-1', { userId: 'owner-1', gymId: 'gym-1', gymName: 'Old Gym', role: ROLES.OWNER, status: STATUS.ACTIVE }],
    ['USER#admin-1|GYM#gym-1', { userId: 'admin-1', gymId: 'gym-1', gymName: 'Old Gym', role: ROLES.ADMIN, status: STATUS.ACTIVE }],
    ['USER#staff-1|GYM#gym-1', { userId: 'staff-1', gymId: 'gym-1', gymName: 'Old Gym', role: ROLES.STAFF, status: STATUS.ACTIVE }],
  ]);

  let gymProfile = {
    PK: 'GYM#gym-1',
    SK: 'PROFILE',
    gymId: 'gym-1',
    gymName: 'Old Gym',
    ownerId: 'owner-1',
    location: { city: 'Mumbai' },
    status: STATUS.ACTIVE,
  };
  let gymSettings = {
    PK: 'GYM#gym-1',
    SK: 'SETTINGS',
    gymId: 'gym-1',
    timezone: 'Asia/Kolkata',
    currency: 'INR',
    checkinMode: CHECKIN_MODES.QR_AND_MANUAL,
  };

  const db = {
    send: async (cmd) => {
      const name = cmd.constructor.name;
      if (name === 'GetCommand') {
        const { PK, SK } = cmd.input.Key;
        if (PK.startsWith('USER#') && SK === 'GYM#gym-1') {
          return { Item: userGyms.get(`${PK}|${SK}`) };
        }
        if (PK === 'GYM#gym-1' && SK === 'PROFILE') return { Item: gymProfile };
        if (PK === 'GYM#gym-1' && SK === 'SETTINGS') return { Item: gymSettings };
        return { Item: undefined };
      }
      if (name === 'QueryCommand') {
        return {
          Items: [
            { userId: 'owner-1', gymId: 'gym-1' },
            { userId: 'staff-1', gymId: 'gym-1' },
          ],
        };
      }
      if (name === 'UpdateCommand') {
        const { PK, SK } = cmd.input.Key;
        const vals = cmd.input.ExpressionAttributeValues;
        if (PK === 'GYM#gym-1' && SK === 'PROFILE') {
          const names = cmd.input.ExpressionAttributeNames;
          for (const [nKey, field] of Object.entries(names)) {
            const vKey = nKey.replace('#f', ':v');
            gymProfile = { ...gymProfile, [field]: vals[vKey] };
          }
          return { Attributes: gymProfile };
        }
        if (PK.startsWith('USER#') && SK === 'GYM#gym-1') {
          const cur = userGyms.get(`${PK}|${SK}`);
          userGyms.set(`${PK}|${SK}`, { ...cur, gymName: vals[':gymName'] });
          return {};
        }
        if (PK === 'GYM#gym-1' && SK === 'SETTINGS') {
          const names = cmd.input.ExpressionAttributeNames;
          for (const [nKey, field] of Object.entries(names)) {
            const vKey = nKey.replace('#f', ':v');
            gymSettings = { ...gymSettings, [field]: vals[vKey] };
          }
          return { Attributes: gymSettings };
        }
      }
      return {};
    },
  };

  // Staff can read gym, cannot update gym or settings, and never sees defaultMemberPassword
  const staffGet = await getGymHandler({ docClient: db })(authEvent({ userId: 'staff-1', gymId: 'gym-1' }));
  assert.equal(staffGet.statusCode, 200);
  assert.equal(parseBody(staffGet).data.gym.gymName, 'Old Gym');
  assert.equal(parseBody(staffGet).data.settings.defaultMemberPassword, undefined);

  const adminGet = await getGymHandler({ docClient: db })(authEvent({ userId: 'admin-1', gymId: 'gym-1' }));
  assert.equal(adminGet.statusCode, 200);
  assert.equal(parseBody(adminGet).data.settings.defaultMemberPassword, undefined);

  const staffUpdate = await updateGymHandler({ docClient: db })(
    authEvent({ userId: 'staff-1', gymId: 'gym-1', method: 'PATCH', body: { gymName: 'Hacked' } })
  );
  assert.equal(staffUpdate.statusCode, 403);

  // Owner updates gymName -> synced to userGyms
  const ownerUpdate = await updateGymHandler({ docClient: db })(
    authEvent({
      userId: 'owner-1',
      gymId: 'gym-1',
      method: 'PATCH',
      body: { gymName: 'Fitnix HQ', description: 'Premier strength club' },
    })
  );
  assert.equal(ownerUpdate.statusCode, 200);
  assert.equal(parseBody(ownerUpdate).data.gym.gymName, 'Fitnix HQ');
  assert.equal(userGyms.get('USER#owner-1|GYM#gym-1').gymName, 'Fitnix HQ');
  assert.equal(userGyms.get('USER#staff-1|GYM#gym-1').gymName, 'Fitnix HQ');

  // Owner updates settings + custom default member password -> owner sees it, admin does not
  const settingsRes = await updateGymSettingsHandler({ docClient: db })(
    authEvent({
      userId: 'owner-1',
      gymId: 'gym-1',
      method: 'PATCH',
      body: {
        checkinMode: CHECKIN_MODES.QR_ONLY,
        autoRenewReminderDays: 14,
        defaultMemberPassword: 'welcome-fitnix',
      },
    })
  );
  assert.equal(settingsRes.statusCode, 200);
  const settingsData = parseBody(settingsRes).data.settings;
  assert.equal(settingsData.checkinMode, CHECKIN_MODES.QR_ONLY);
  assert.equal(settingsData.autoRenewReminderDays, 14);
  assert.equal(settingsData.usingCustomDefaultMemberPassword, true);
  assert.equal(settingsData.defaultMemberPassword, 'welcome-fitnix');
  assert.equal(settingsData.defaultMemberPasswordHash, undefined);

  const ownerGetAfter = await getGymHandler({ docClient: db })(authEvent({ userId: 'owner-1', gymId: 'gym-1' }));
  assert.equal(parseBody(ownerGetAfter).data.settings.defaultMemberPassword, 'welcome-fitnix');

  const adminSettingsRes = await updateGymSettingsHandler({ docClient: db })(
    authEvent({
      userId: 'admin-1',
      gymId: 'gym-1',
      method: 'PATCH',
      body: { checkinMode: CHECKIN_MODES.QR_AND_MANUAL },
    })
  );
  assert.equal(adminSettingsRes.statusCode, 200);
  assert.equal(parseBody(adminSettingsRes).data.settings.defaultMemberPassword, undefined);

  const clearedRes = await updateGymSettingsHandler({ docClient: db })(
    authEvent({
      userId: 'owner-1',
      gymId: 'gym-1',
      method: 'PATCH',
      body: { defaultMemberPassword: null },
    })
  );
  assert.equal(clearedRes.statusCode, 200);
  assert.equal(parseBody(clearedRes).data.settings.usingCustomDefaultMemberPassword, false);
  assert.equal(parseBody(clearedRes).data.settings.defaultMemberPassword, 'Fitnix HQ');
});

test('gymservice template.yaml has valid SAM structure and no forbidden folders', () => {
  const tpl = readFileSync(join(GYM_DIR, 'template.yaml'), 'utf8');
  const globalsSection = tpl.split(/\r?\nResources:/)[0];
  assert.doesNotMatch(globalsSection, /^\s+Role:/m);
  assert.match(tpl, /fitnix-identityservice-\$\{Stage\}-HttpApiId/);

  const handlers = [...tpl.matchAll(/Handler:\s*(gymservice\/functions\/[^\s]+)/g)];
  assert.equal(handlers.length, 4);
  for (const [, ref] of handlers) {
    const fileRel = ref.replace(/^gymservice\//, '').replace(/\.handler$/, '.mjs');
    assert.ok(existsSync(join(GYM_DIR, fileRel)), `Missing handler file: ${fileRel}`);
  }
  for (const forbidden of ['domain', 'repositories', 'schemas', 'services', 'controllers', 'tests']) {
    assert.equal(existsSync(join(GYM_DIR, forbidden)), false, `Forbidden folder: ${forbidden}`);
  }
});
