import { randomUUID } from 'node:crypto';
import { GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import {
  ENTITY_TYPES,
  MEMBER_ADMIN_ROLES,
  MEMBER_READ_ROLES,
  ROLE_LIST,
  STATUS,
} from '../../../_shared/constants/roles.mjs';
import {
  formatStaffAttendance,
  getAttendanceTableName,
  getDocClient,
  getStaffTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import {
  authorizeGymAccess,
  getAuthContext,
  withHandler,
} from '../../../_shared/middleware/auth.mjs';
import { AppError, created, ok } from '../../../_shared/utils/response.mjs';
import {
  getPathParam,
  parseJsonBody,
  validateIsoDate,
  validateNonEmptyString,
  validateOptionalString,
} from '../../../_shared/validation/common.mjs';

export function createHandler({ docClient, generateId = randomUUID } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const method = event?.requestContext?.http?.method?.toUpperCase() || 'GET';

    const db = docClient || getDocClient();
    const attendanceTableName = getAttendanceTableName();
    const staffTableName = getStaffTableName();

    if (method === 'GET') {
      await authorizeGymAccess({
        docClient: db,
        userId: auth.userId,
        gymId,
        allowedRoles: MEMBER_READ_ROLES,
      });

      const qs = event?.queryStringParameters || {};
      const dateIso = qs.date
        ? validateIsoDate(qs.date, 'date')
        : new Date().toISOString().slice(0, 10);

      let res;
      try {
        res = await db.send(
          new QueryCommand({
            TableName: attendanceTableName,
            KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
            ExpressionAttributeValues: {
              ':pk': `GYM#${gymId}`,
              ':prefix': `STAFF_ATTENDANCE#${dateIso}#`,
            },
          })
        );
      } catch (err) {
        throw mapDynamoError(err);
      }

      const records = (res?.Items || []).map(formatStaffAttendance);
      return ok({ date: dateIso, count: records.length, records });
    }

    const access = await authorizeGymAccess({
      docClient: db,
      userId: auth.userId,
      gymId,
      allowedRoles: ROLE_LIST,
    });

    const body = parseJsonBody(event);
    const staffId = validateNonEmptyString(body.staffId, 'staffId', { min: 1, max: 128 });
    const action = body.action
      ? validateNonEmptyString(body.action, 'action', { min: 3, max: 20 }).toUpperCase()
      : 'CHECK_IN';

    if (action !== 'CHECK_IN' && action !== 'CHECK_OUT') {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'action must be CHECK_IN or CHECK_OUT');
    }

    const now = new Date().toISOString();
    const dateIso =
      body.date !== undefined && body.date !== null && body.date !== ''
        ? validateIsoDate(body.date, 'date')
        : now.slice(0, 10);
    const notes = validateOptionalString(body.notes, 'notes', { min: 1, max: 300 });

    let staffRes;
    try {
      staffRes = await db.send(
        new GetCommand({ TableName: staffTableName, Key: keys.staff(gymId, staffId) })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    const staff = staffRes?.Item;
    if (!staff || staff.status === STATUS.ARCHIVED) {
      throw new AppError(404, ERROR_CODES.STAFF_NOT_FOUND, 'Staff member was not found');
    }

    const isAdminOrManager = MEMBER_ADMIN_ROLES.includes(access.role);
    if (!isAdminOrManager && staff.linkedUserId !== auth.userId) {
      throw new AppError(
        403,
        ERROR_CODES.FORBIDDEN,
        'You may only record attendance for your own staff profile'
      );
    }

    if (action === 'CHECK_OUT') {
      let updatedRes;
      try {
        updatedRes = await db.send(
          new UpdateCommand({
            TableName: attendanceTableName,
            Key: keys.staffAttendance(gymId, dateIso, staffId),
            UpdateExpression: 'SET checkedOutAt = :now',
            ConditionExpression: 'attribute_exists(PK) AND attribute_not_exists(checkedOutAt)',
            ExpressionAttributeValues: { ':now': now },
            ReturnValues: 'ALL_NEW',
          })
        );
      } catch (err) {
        if ((err?.name || err?.__type) === 'ConditionalCheckFailedException') {
          throw new AppError(
            409,
            ERROR_CODES.ALREADY_CHECKED_IN,
            'Staff has not checked in yet or already checked out today'
          );
        }
        throw mapDynamoError(err);
      }
      return ok(
        { checkIn: formatStaffAttendance(updatedRes.Attributes) },
        'Staff checked out successfully'
      );
    }

    const checkInId = generateId();
    const item = {
      ...keys.staffAttendance(gymId, dateIso, staffId),
      entityType: ENTITY_TYPES.STAFF_ATTENDANCE,
      checkInId,
      gymId,
      staffId,
      staffName: staff.fullName,
      role: staff.role,
      date: dateIso,
      checkedInAt: now,
      markedBy: auth.userId,
      notes,
    };

    try {
      await db.send(
        new PutCommand({
          TableName: attendanceTableName,
          Item: item,
          ConditionExpression: 'attribute_not_exists(PK)',
        })
      );
    } catch (err) {
      if ((err?.name || err?.__type) === 'ConditionalCheckFailedException') {
        throw new AppError(
          409,
          ERROR_CODES.ALREADY_CHECKED_IN,
          'Staff member is already checked in on this date'
        );
      }
      throw mapDynamoError(err);
    }

    return created({ checkIn: formatStaffAttendance(item) }, 'Staff attendance recorded');
  });
}

export const handler = createHandler();
