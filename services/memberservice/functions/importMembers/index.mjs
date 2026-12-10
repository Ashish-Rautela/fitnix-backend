import { randomUUID } from 'node:crypto';
import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import {
  MEMBER_ADMIN_ROLES,
  MEMBER_WRITE_ROLES,
  STATUS,
} from '../../../_shared/constants/roles.mjs';
import {
  formatMember,
  getDocClient,
  getGymsTableName,
  getMembersTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import {
  authorizeGymAccess,
  getAuthContext,
  withHandler,
} from '../../../_shared/middleware/auth.mjs';
import { logger } from '../../../_shared/utils/logger.mjs';
import {
  normalizePhoneKey,
  resolveGymDefaultPassword,
} from '../../../_shared/utils/memberAuth.mjs';
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import { getPathParam, parseJsonBody } from '../../../_shared/validation/common.mjs';
import {
  buildMemberPersistenceItems,
  persistMemberRecord,
  validateMemberCreateInput,
} from '../_memberRecord.mjs';

const MAX_IMPORT_ROWS = 100;
const WRITE_CONCURRENCY = 10;

async function fetchExistingPhoneKeys({ db, membersTableName, gymId }) {
  const phones = new Set();
  let exclusiveStartKey;
  do {
    const res = await db.send(
      new QueryCommand({
        TableName: membersTableName,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: {
          ':pk': `GYM#${gymId}`,
          ':prefix': 'MEMBER#',
        },
        ProjectionExpression: 'phone, #st',
        ExpressionAttributeNames: { '#st': 'status' },
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      })
    );
    for (const item of res?.Items || []) {
      if (item?.status === STATUS.ARCHIVED) continue;
      const key = normalizePhoneKey(item?.phone);
      if (key) phones.add(key);
    }
    exclusiveStartKey = res?.LastEvaluatedKey;
  } while (exclusiveStartKey);
  return phones;
}

export function createHandler({ docClient, generateId = randomUUID } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const body = parseJsonBody(event);

    if (!Array.isArray(body.members) || body.members.length === 0) {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'members must be a non-empty array');
    }
    if (body.members.length > MAX_IMPORT_ROWS) {
      throw new AppError(
        400,
        ERROR_CODES.INVALID_INPUT,
        `Cannot import more than ${MAX_IMPORT_ROWS} members per request`
      );
    }

    const skipDuplicates = body.skipDuplicates !== undefined ? Boolean(body.skipDuplicates) : true;
    const db = docClient || getDocClient();
    const membersTableName = getMembersTableName();
    const gymsTableName = getGymsTableName();

    const membership = await authorizeGymAccess({
      docClient: db,
      userId: auth.userId,
      gymId,
      allowedRoles: MEMBER_WRITE_ROLES,
    });

    if (
      !MEMBER_ADMIN_ROLES.includes(membership.role) &&
      body.members.some((row) => row && typeof row === 'object' && row.allowMultipleCheckins !== undefined)
    ) {
      throw new AppError(
        403,
        ERROR_CODES.FORBIDDEN,
        'Only gym owners, admins, or managers can enable multiple daily check-ins'
      );
    }

    const distinctPlanIds = [
      ...new Set(
        body.members
          .map((row) => (typeof row?.planId === 'string' ? row.planId.trim() : ''))
          .filter(Boolean)
      ),
    ];

    let defaultCreds;
    let existingPhones;
    let plansById;
    try {
      const [creds, phoneSet, ...planResults] = await Promise.all([
        resolveGymDefaultPassword({ docClient: db, gymsTableName, gymId }),
        skipDuplicates
          ? fetchExistingPhoneKeys({ db, membersTableName, gymId })
          : Promise.resolve(new Set()),
        ...distinctPlanIds.map((pid) =>
          db
            .send(new GetCommand({ TableName: membersTableName, Key: keys.plan(gymId, pid) }))
            .then((res) => [pid, res?.Item || null])
        ),
      ]);
      defaultCreds = creds;
      existingPhones = phoneSet;
      plansById = new Map(planResults);
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw mapDynamoError(err);
    }

    const now = new Date().toISOString();
    const todayIso = now.slice(0, 10);
    const pendingWrites = [];
    const skipped = [];
    const errors = [];

    for (let i = 0; i < body.members.length; i += 1) {
      const rawRow = body.members[i];
      const rowIndex = Number.isInteger(rawRow?.rowIndex) ? rawRow.rowIndex : i + 1;
      try {
        const input = validateMemberCreateInput(rawRow, {
          callerRole: membership.role,
          todayIso,
        });
        const phoneKey = normalizePhoneKey(input.phone);
        if (skipDuplicates && phoneKey && existingPhones.has(phoneKey)) {
          skipped.push({
            rowIndex,
            fullName: input.fullName,
            phone: input.phone,
            reason: 'Phone number already exists in gym or earlier in file',
          });
          continue;
        }

        const plan = input.planId ? plansById.get(input.planId) || null : null;
        const { memberItem, membershipItem } = buildMemberPersistenceItems({
          gymId,
          authUserId: auth.userId,
          input,
          plan,
          defaultCreds,
          now,
          generateId,
        });

        if (phoneKey) existingPhones.add(phoneKey);
        pendingWrites.push({ rowIndex, input, memberItem, membershipItem });
      } catch (err) {
        errors.push({
          rowIndex,
          fullName: typeof rawRow?.fullName === 'string' ? rawRow.fullName.trim() : '',
          phone: typeof rawRow?.phone === 'string' ? rawRow.phone.trim() : '',
          code: err?.code || ERROR_CODES.INVALID_INPUT,
          message: err?.message || 'Invalid member row',
        });
      }
    }

    const createdMembers = [];
    for (let offset = 0; offset < pendingWrites.length; offset += WRITE_CONCURRENCY) {
      const chunk = pendingWrites.slice(offset, offset + WRITE_CONCURRENCY);
      const settled = await Promise.allSettled(
        chunk.map(async (entry) => {
          await persistMemberRecord({
            db,
            membersTableName,
            memberItem: entry.memberItem,
            membershipItem: entry.membershipItem,
          });
          return entry.memberItem;
        })
      );

      for (let j = 0; j < settled.length; j += 1) {
        const outcome = settled[j];
        const entry = chunk[j];
        if (outcome.status === 'fulfilled') {
          createdMembers.push(formatMember(outcome.value));
        } else {
          errors.push({
            rowIndex: entry.rowIndex,
            fullName: entry.input.fullName,
            phone: entry.input.phone,
            code: outcome.reason?.code || ERROR_CODES.TRANSACTION_FAILED,
            message: outcome.reason?.message || 'Unable to store member record',
          });
        }
      }
    }

    logger.info('Bulk members import completed', {
      gymId,
      requested: body.members.length,
      createdCount: createdMembers.length,
      skippedCount: skipped.length,
      failedCount: errors.length,
    });

    return ok(
      {
        createdCount: createdMembers.length,
        skippedCount: skipped.length,
        failedCount: errors.length,
        members: createdMembers,
        skipped,
        errors,
      },
      `Imported ${createdMembers.length} member${createdMembers.length === 1 ? '' : 's'}`
    );
  });
}

export const handler = createHandler();
