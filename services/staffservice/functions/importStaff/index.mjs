import { randomUUID } from 'node:crypto';
import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { ENTITY_TYPES, ROLES, STATUS } from '../../../_shared/constants/roles.mjs';
import {
  formatStaff,
  getDocClient,
  getGymsTableName,
  getStaffTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import {
  authorizeGymAccess,
  getAuthContext,
  withHandler,
} from '../../../_shared/middleware/auth.mjs';
import { logger } from '../../../_shared/utils/logger.mjs';
import { normalizePhoneKey } from '../../../_shared/utils/memberAuth.mjs';
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import { getPathParam, parseJsonBody } from '../../../_shared/validation/common.mjs';
import {
  buildStaffPersistenceItems,
  persistStaffRecord,
  validateStaffCreateInput,
} from '../_staffRecord.mjs';

const MAX_IMPORT_ROWS = 100;
const WRITE_CONCURRENCY = 10;

async function fetchExistingStaffRefs({ db, staffTableName, gymId }) {
  const existingPhones = new Set();
  const existingInviteEmails = new Set();
  const pk = `GYM#${gymId}`;

  for (const prefix of ['STAFF#', 'STAFF_INVITE#']) {
    let exclusiveStartKey;
    do {
      const res = await db.send(
        new QueryCommand({
          TableName: staffTableName,
          KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
          ExpressionAttributeValues: { ':pk': pk, ':prefix': prefix },
          ProjectionExpression: 'SK, entityType, phone, email, #st',
          ExpressionAttributeNames: { '#st': 'status' },
          ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
        })
      );
      for (const item of res?.Items || []) {
        const isInvite =
          item?.entityType === ENTITY_TYPES.STAFF_INVITE ||
          (typeof item?.SK === 'string' && item.SK.startsWith('STAFF_INVITE#'));
        if (isInvite) {
          const email =
            typeof item?.email === 'string'
              ? item.email.trim().toLowerCase()
              : String(item?.SK || '').replace(/^STAFF_INVITE#/, '').toLowerCase();
          if (email) existingInviteEmails.add(email);
        } else if (item?.status !== STATUS.ARCHIVED) {
          const key = normalizePhoneKey(item?.phone);
          if (key) existingPhones.add(key);
        }
      }
      exclusiveStartKey = res?.LastEvaluatedKey;
    } while (exclusiveStartKey);
  }

  return { existingPhones, existingInviteEmails };
}

export function createHandler({ docClient, generateId = randomUUID } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const body = parseJsonBody(event);

    if (!Array.isArray(body.staff) || body.staff.length === 0) {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'staff must be a non-empty array');
    }
    if (body.staff.length > MAX_IMPORT_ROWS) {
      throw new AppError(
        400,
        ERROR_CODES.INVALID_INPUT,
        `Cannot import more than ${MAX_IMPORT_ROWS} staff records per request`
      );
    }

    const skipDuplicates = body.skipDuplicates !== undefined ? Boolean(body.skipDuplicates) : true;
    const db = docClient || getDocClient();
    const staffTableName = getStaffTableName();
    const gymsTableName = getGymsTableName();

    const access = await authorizeGymAccess({
      docClient: db,
      userId: auth.userId,
      gymId,
      allowedRoles: [ROLES.OWNER, ROLES.ADMIN],
    });

    let gymRes;
    let existingRefs;
    try {
      [gymRes, existingRefs] = await Promise.all([
        db.send(new GetCommand({ TableName: gymsTableName, Key: keys.gymProfile(gymId) })),
        fetchExistingStaffRefs({ db, staffTableName, gymId }),
      ]);
    } catch (err) {
      throw mapDynamoError(err);
    }

    if (!gymRes?.Item) {
      throw new AppError(404, ERROR_CODES.GYM_NOT_FOUND, 'Gym not found');
    }

    const { existingPhones, existingInviteEmails } = existingRefs;
    const now = new Date().toISOString();
    const todayIso = now.slice(0, 10);
    const pendingWrites = [];
    const skipped = [];
    const errors = [];

    for (let i = 0; i < body.staff.length; i += 1) {
      const rawRow = body.staff[i];
      const rowIndex = Number.isInteger(rawRow?.rowIndex) ? rawRow.rowIndex : i + 1;
      try {
        const input = validateStaffCreateInput(rawRow, {
          callerRole: access.role,
          todayIso,
        });
        const phoneKey = normalizePhoneKey(input.phone);

        if (skipDuplicates && phoneKey && existingPhones.has(phoneKey)) {
          skipped.push({
            rowIndex,
            fullName: input.fullName,
            phone: input.phone,
            reason: 'Phone number already exists in staff directory or earlier in file',
          });
          continue;
        }

        if (input.grantAccess && input.email && existingInviteEmails.has(input.email)) {
          if (skipDuplicates) {
            skipped.push({
              rowIndex,
              fullName: input.fullName,
              phone: input.phone,
              reason: `Pending portal invite already exists for ${input.email}`,
            });
            continue;
          }
          throw new AppError(
            409,
            ERROR_CODES.EMAIL_ALREADY_EXISTS,
            `An active staff invitation already exists for ${input.email}`
          );
        }

        const { staffItem, inviteItem } = buildStaffPersistenceItems({
          gymId,
          gymName: gymRes.Item.gymName,
          authUserId: auth.userId,
          input,
          now,
          generateId,
        });

        if (phoneKey) existingPhones.add(phoneKey);
        if (inviteItem?.email) existingInviteEmails.add(inviteItem.email);
        pendingWrites.push({ rowIndex, input, staffItem, inviteItem });
      } catch (err) {
        errors.push({
          rowIndex,
          fullName: typeof rawRow?.fullName === 'string' ? rawRow.fullName.trim() : '',
          phone: typeof rawRow?.phone === 'string' ? rawRow.phone.trim() : '',
          code: err?.code || ERROR_CODES.INVALID_INPUT,
          message: err?.message || 'Invalid staff row',
        });
      }
    }

    const createdStaff = [];
    for (let offset = 0; offset < pendingWrites.length; offset += WRITE_CONCURRENCY) {
      const chunk = pendingWrites.slice(offset, offset + WRITE_CONCURRENCY);
      const settled = await Promise.allSettled(
        chunk.map(async (entry) => {
          await persistStaffRecord({
            db,
            staffTableName,
            staffItem: entry.staffItem,
            inviteItem: entry.inviteItem,
          });
          return entry;
        })
      );

      for (let j = 0; j < settled.length; j += 1) {
        const outcome = settled[j];
        const entry = chunk[j];
        if (outcome.status === 'fulfilled') {
          createdStaff.push(formatStaff(entry.staffItem));
        } else {
          errors.push({
            rowIndex: entry.rowIndex,
            fullName: entry.input.fullName,
            phone: entry.input.phone,
            code: outcome.reason?.code || ERROR_CODES.TRANSACTION_FAILED,
            message: outcome.reason?.message || 'Unable to store staff record',
          });
        }
      }
    }

    logger.info('Bulk staff import completed', {
      gymId,
      requested: body.staff.length,
      createdCount: createdStaff.length,
      skippedCount: skipped.length,
      failedCount: errors.length,
    });

    return ok(
      {
        createdCount: createdStaff.length,
        skippedCount: skipped.length,
        failedCount: errors.length,
        staff: createdStaff,
        skipped,
        errors,
      },
      `Imported ${createdStaff.length} staff member${createdStaff.length === 1 ? '' : 's'}`
    );
  });
}

export const handler = createHandler();
