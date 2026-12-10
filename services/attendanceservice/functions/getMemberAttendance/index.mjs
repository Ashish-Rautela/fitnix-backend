import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { MEMBER_READ_ROLES } from '../../../_shared/constants/roles.mjs';
import {
  getAttendanceTableName,
  getDocClient,
  getMembersTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import {
  authorizeGymAccess,
  getAuthContext,
  withHandler,
} from '../../../_shared/middleware/auth.mjs';
import {
  assertValidDateRange,
  buildAttendanceProgress,
} from '../../../_shared/utils/attendance.mjs';
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import { getPathParam, validateIsoDate } from '../../../_shared/validation/common.mjs';

function defaultStartDate(endDateIso) {
  const d = new Date(`${endDateIso}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() - 364);
  return d.toISOString().slice(0, 10);
}

export function createHandler({ docClient } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const memberId = getPathParam(event, 'memberId');
    const qs = event?.queryStringParameters || {};

    const db = docClient || getDocClient();
    const attendanceTableName = getAttendanceTableName();
    const membersTableName = getMembersTableName();

    await authorizeGymAccess({
      docClient: db,
      userId: auth.userId,
      gymId,
      allowedRoles: MEMBER_READ_ROLES,
    });

    const todayIso = new Date().toISOString().slice(0, 10);
    const endDate = qs.endDate ? validateIsoDate(qs.endDate, 'endDate') : todayIso;
    const startDate = qs.startDate
      ? validateIsoDate(qs.startDate, 'startDate')
      : defaultStartDate(endDate);

    if (startDate > endDate) {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'startDate cannot be after endDate');
    }
    assertValidDateRange(startDate, endDate);

    let memberRes;
    try {
      memberRes = await db.send(
        new GetCommand({
          TableName: membersTableName,
          Key: keys.member(gymId, memberId),
        })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    if (!memberRes?.Item) {
      throw new AppError(404, ERROR_CODES.MEMBER_NOT_FOUND, 'Member was not found');
    }

    const items = [];
    let cursor;
    do {
      let res;
      try {
        res = await db.send(
          new QueryCommand({
            TableName: attendanceTableName,
            IndexName: 'GSI1',
            KeyConditionExpression: 'GSI1PK = :pk AND GSI1SK BETWEEN :startSk AND :endSk',
            ExpressionAttributeValues: {
              ':pk': `MEMBER_ATTENDANCE#${gymId}#${memberId}`,
              ':startSk': startDate,
              ':endSk': `${endDate}~`,
            },
            ...(cursor ? { ExclusiveStartKey: cursor } : {}),
          })
        );
      } catch (err) {
        throw mapDynamoError(err);
      }
      items.push(...(res?.Items || []));
      cursor = res?.LastEvaluatedKey;
    } while (cursor);

    const progress = buildAttendanceProgress(items, startDate, endDate);

    return ok(
      {
        memberId,
        gymId,
        startDate,
        endDate,
        ...progress,
      },
      'Member attendance retrieved successfully'
    );
  });
}

export const handler = createHandler();
