import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import {
  getAttendanceTableName,
  getDocClient,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import { withHandler } from '../../../_shared/middleware/auth.mjs';
import {
  assertValidDateRange,
  buildAttendanceProgress,
} from '../../../_shared/utils/attendance.mjs';
import { getMemberAuthContext } from '../../../_shared/utils/memberAuth.mjs';
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import { validateIsoDate } from '../../../_shared/validation/common.mjs';

function defaultStartDate(endDateIso) {
  const d = new Date(`${endDateIso}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() - 364);
  return d.toISOString().slice(0, 10);
}

export function createHandler({ docClient, secretsClient } = {}) {
  return withHandler(async (event) => {
    const memberAuth = await getMemberAuthContext(event, { secretsClient });
    const qs = event?.queryStringParameters || {};

    const todayIso = new Date().toISOString().slice(0, 10);
    const endDate = qs.endDate ? validateIsoDate(qs.endDate, 'endDate') : todayIso;
    const startDate = qs.startDate
      ? validateIsoDate(qs.startDate, 'startDate')
      : defaultStartDate(endDate);

    if (startDate > endDate) {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'startDate cannot be after endDate');
    }
    assertValidDateRange(startDate, endDate);

    const db = docClient || getDocClient();
    const attendanceTableName = getAttendanceTableName();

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
              ':pk': `MEMBER_ATTENDANCE#${memberAuth.gymId}#${memberAuth.memberId}`,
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
        memberId: memberAuth.memberId,
        gymId: memberAuth.gymId,
        startDate,
        endDate,
        ...progress,
      },
      'Member attendance progress retrieved successfully'
    );
  });
}

export const handler = createHandler();
