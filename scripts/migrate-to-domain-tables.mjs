import { pathToFileURL } from 'node:url';
import { GetCommand, PutCommand, ScanCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ENTITY_TYPES, SAAS_SUBSCRIPTION_STATUS } from '../services/_shared/constants/roles.mjs';
import {
  formatSaasSubscription,
  getAttendanceTableName,
  getDocClient,
  getGymsTableName,
  getLeadsTableName,
  getMembersTableName,
  getSaaSBillingTableName,
  getStaffTableName,
  getUsersTableName,
  keys,
} from '../services/_shared/database/dynamo.mjs';
import { buildUserSubscriptionSyncItem } from '../services/_shared/utils/billing.mjs';

export function resolveDomainKeyForItem(item) {
  if (!item || typeof item.PK !== 'string' || typeof item.SK !== 'string') {
    return null;
  }

  const { PK, SK, entityType } = item;

  if (
    entityType === ENTITY_TYPES.USER ||
    entityType === ENTITY_TYPES.USER_GYM ||
    (PK.startsWith('USER#') && (SK === 'PROFILE' || SK.startsWith('GYM#')))
  ) {
    return 'users';
  }

  if (
    entityType === ENTITY_TYPES.GYM ||
    entityType === ENTITY_TYPES.GYM_SETTINGS ||
    entityType === ENTITY_TYPES.GYM_USER ||
    (PK.startsWith('GYM#') && (SK === 'PROFILE' || SK === 'SETTINGS' || SK.startsWith('USER#')))
  ) {
    return 'gyms';
  }

  if (
    entityType === ENTITY_TYPES.MEMBER ||
    entityType === ENTITY_TYPES.PLAN ||
    entityType === ENTITY_TYPES.MEMBERSHIP ||
    (PK.startsWith('GYM#') &&
      (SK.startsWith('MEMBER#') || SK.startsWith('PLAN#') || SK.startsWith('MEMBERSHIP#')))
  ) {
    return 'members';
  }

  if (
    entityType === ENTITY_TYPES.ATTENDANCE ||
    entityType === ENTITY_TYPES.ATTENDANCE_QR ||
    entityType === ENTITY_TYPES.STAFF_ATTENDANCE ||
    (PK.startsWith('GYM#') &&
      (SK.startsWith('ATTENDANCE#') ||
        SK === 'ATTENDANCE_QR' ||
        SK.startsWith('STAFF_ATTENDANCE#')))
  ) {
    return 'attendance';
  }

  if (
    entityType === ENTITY_TYPES.STAFF ||
    entityType === ENTITY_TYPES.STAFF_INVITE ||
    (PK.startsWith('GYM#') && (SK.startsWith('STAFF#') || SK.startsWith('STAFF_INVITE#')))
  ) {
    return 'staff';
  }

  if (entityType === ENTITY_TYPES.LEAD || (PK.startsWith('GYM#') && SK.startsWith('LEAD#'))) {
    return 'leads';
  }

  return null;
}

function normalizeLegacyItemForDomain(item, domainKey) {
  if (
    (domainKey === 'users' && (item.entityType === ENTITY_TYPES.USER || item.SK === 'PROFILE')) ||
    (domainKey === 'gyms' && (item.entityType === ENTITY_TYPES.GYM || item.SK === 'PROFILE'))
  ) {
    return {
      ...item,
      hasSubscription: Boolean(item.hasSubscription),
      subscriptionStatus: item.subscriptionStatus || SAAS_SUBSCRIPTION_STATUS.NONE,
      subscriptionPlanCode: item.subscriptionPlanCode ?? null,
      subscriptionExpiresAt: item.subscriptionExpiresAt ?? null,
    };
  }
  return item;
}

async function scanAllItems(docClient, tableName) {
  if (!tableName) return { items: [], missing: true };
  const items = [];
  let exclusiveStartKey;

  try {
    do {
      const res = await docClient.send(
        new ScanCommand({
          TableName: tableName,
          ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
        })
      );
      items.push(...(res?.Items || []));
      exclusiveStartKey = res?.LastEvaluatedKey;
    } while (exclusiveStartKey);
    return { items, missing: false };
  } catch (err) {
    if ((err?.name || err?.__type) === 'ResourceNotFoundException') {
      return { items: [], missing: true };
    }
    throw err;
  }
}

export async function migrateToDomainTables({
  docClient = getDocClient(),
  tables = {
    gymCore: process.env.GYM_CORE_TABLE || 'fitnix-dev-gym-core',
    users: getUsersTableName(),
    gyms: getGymsTableName(),
    members: getMembersTableName(),
    attendance: getAttendanceTableName(),
    staff: getStaffTableName(),
    leads: getLeadsTableName(),
    saasBilling: process.env.SAAS_BILLING_TABLE || getSaaSBillingTableName(),
  },
  now = new Date(),
  logger = console,
} = {}) {
  const stats = {
    scannedCore: 0,
    sourceMissing: false,
    alreadyExists: 0,
    skippedUnknown: 0,
    subscriptionsSynced: 0,
    copied: {
      users: 0,
      gyms: 0,
      members: 0,
      attendance: 0,
      staff: 0,
      leads: 0,
    },
  };

  const coreScan = await scanAllItems(docClient, tables.gymCore);
  stats.sourceMissing = coreScan.missing;
  stats.scannedCore = coreScan.items.length;

  for (const rawItem of coreScan.items) {
    const domainKey = resolveDomainKeyForItem(rawItem);
    const targetTable = domainKey ? tables[domainKey] : null;
    if (!domainKey || !targetTable) {
      stats.skippedUnknown += 1;
      continue;
    }

    const itemToPut = normalizeLegacyItemForDomain(rawItem, domainKey);
    try {
      await docClient.send(
        new PutCommand({
          TableName: targetTable,
          Item: itemToPut,
          ConditionExpression: 'attribute_not_exists(PK)',
        })
      );
      stats.copied[domainKey] += 1;
    } catch (err) {
      if ((err?.name || err?.__type) === 'ConditionalCheckFailedException') {
        stats.alreadyExists += 1;
        continue;
      }
      throw err;
    }
  }

  const billingScan = await scanAllItems(docClient, tables.saasBilling);
  const nowIso = now.toISOString();
  const subscriptionItems = billingScan.items.filter(
    (item) => item.entityType === ENTITY_TYPES.SAAS_SUBSCRIPTION || item.SK === 'SUBSCRIPTION'
  );

  for (const subItem of subscriptionItems) {
    const gymId = subItem.gymId || String(subItem.PK || '').replace(/^GYM#/, '');
    if (!gymId) continue;

    let gymProfile = null;
    try {
      const gymRes = await docClient.send(
        new GetCommand({ TableName: tables.gyms, Key: keys.gymProfile(gymId) })
      );
      gymProfile = gymRes?.Item || null;
    } catch {
      gymProfile = null;
    }
    if (!gymProfile) continue;

    const subscription = formatSaasSubscription(subItem, now);
    const transactItems = [
      {
        Update: {
          TableName: tables.gyms,
          Key: keys.gymProfile(gymId),
          UpdateExpression:
            'SET hasSubscription = :hasSub, subscriptionStatus = :subStatus, subscriptionPlanCode = :subPlan, subscriptionPlanName = :subPlanName, subscriptionStartedAt = :pStart, subscriptionExpiresAt = :subExp, subscriptionBillingMode = :bMode, subscriptionAutoRenew = :autoRenew, subscriptionCancelAtPeriodEnd = :cancelAtEnd, razorpaySubscriptionId = :rzpSubId, lastPaymentId = :lastPayId, subscriptionActivatedByUserId = :actBy, updatedAt = :now',
          ConditionExpression: 'attribute_exists(PK)',
          ExpressionAttributeValues: {
            ':hasSub': Boolean(subscription.hasActiveAccess),
            ':subStatus': subscription.status,
            ':subPlan': subscription.planCode,
            ':subPlanName': subscription.planName,
            ':pStart': subscription.currentPeriodStart,
            ':subExp': subscription.currentPeriodEnd,
            ':bMode': subscription.billingMode,
            ':autoRenew': subscription.autoRenew,
            ':cancelAtEnd': subscription.cancelAtPeriodEnd,
            ':rzpSubId': subscription.razorpaySubscriptionId,
            ':lastPayId': subscription.lastPaymentId,
            ':actBy': subItem.activatedByUserId || gymProfile.ownerId || null,
            ':now': nowIso,
          },
        },
      },
    ];

    const userSyncItem = await buildUserSubscriptionSyncItem({
      docClient,
      usersTableName: tables.users,
      userId: gymProfile.ownerId || subItem.activatedByUserId || null,
      subscription,
      nowIso,
    });
    if (userSyncItem) {
      transactItems.push(userSyncItem);
    }

    await docClient.send(new TransactWriteCommand({ TransactItems: transactItems }));
    stats.subscriptionsSynced += 1;
  }

  logger.log(
    `Domain table migration complete: scanned=${stats.scannedCore}, copied=${JSON.stringify(stats.copied)}, alreadyExists=${stats.alreadyExists}, subscriptionsSynced=${stats.subscriptionsSynced}`
  );
  return stats;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  await migrateToDomainTables();
}
