import { randomUUID } from 'node:crypto';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import {
  CHECKIN_METHODS,
  CHECKIN_MODES,
  ENTITY_TYPES,
  STATUS,
} from '../../../_shared/constants/roles.mjs';
import {
  formatAttendance,
  getAttendanceTableName,
  getDocClient,
  getGymsTableName,
  getMembersTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import { withHandler } from '../../../_shared/middleware/auth.mjs';
import { safeCodeMatch } from '../../../_shared/utils/attendance.mjs';
import { getMemberAuthContext } from '../../../_shared/utils/memberAuth.mjs';
import { AppError, created } from '../../../_shared/utils/response.mjs';
import { parseJsonBody, validateNonEmptyString } from '../../../_shared/validation/common.mjs';

export function createHandler({ docClient, secretsClient, generateId = randomUUID } = {}) {
  return withHandler(async (event) => {
    const memberAuth = await getMemberAuthContext(event, { secretsClient });
    const body = parseJsonBody(event);

    if (body.gymId !== undefined && body.gymId !== null && body.gymId !== memberAuth.gymId) {
      throw new AppError(
        403,
        ERROR_CODES.GYM_ACCESS_DENIED,
        'QR code belongs to a different gym than your logged-in session'
      );
    }

    const code = validateNonEmptyString(body.code, 'code', { min: 4, max: 256 });
    const db = docClient || getDocClient();
    const attendanceTableName = getAttendanceTableName();
    const membersTableName = getMembersTableName();
    const gymsTableName = getGymsTableName();

    let memberRes;
    let qrRes;
    let settingsRes;
    try {
      [memberRes, qrRes, settingsRes] = await Promise.all([
        db.send(
          new GetCommand({
            TableName: membersTableName,
            Key: keys.member(memberAuth.gymId, memberAuth.memberId),
          })
        ),
        db.send(
          new GetCommand({
            TableName: attendanceTableName,
            Key: keys.attendanceQr(memberAuth.gymId),
          })
        ),
        db.send(
          new GetCommand({
            TableName: gymsTableName,
            Key: keys.gymSettings(memberAuth.gymId),
          })
        ),
      ]);
    } catch (err) {
      throw mapDynamoError(err);
    }

    if (settingsRes?.Item?.checkinMode === CHECKIN_MODES.MANUAL_ONLY) {
      throw new AppError(
        403,
        ERROR_CODES.CHECKIN_MODE_DISABLED,
        'QR check-in is disabled by gym settings (manual check-in only)'
      );
    }

    const member = memberRes?.Item;
    if (!member) {
      throw new AppError(404, ERROR_CODES.MEMBER_NOT_FOUND, 'Member was not found');
    }
    if (member.status !== STATUS.ACTIVE) {
      throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Member account is not active');
    }

    const qrConfig = qrRes?.Item;
    if (!qrConfig || !qrConfig.enabled) {
      throw new AppError(
        400,
        ERROR_CODES.QR_DISABLED,
        'QR attendance is currently disabled for this gym'
      );
    }

    if (!safeCodeMatch(code, qrConfig.qrSecret)) {
      throw new AppError(400, ERROR_CODES.INVALID_QR_CODE, 'Invalid or rotated gym QR code');
    }

    const now = new Date().toISOString();
    const dateIso = now.slice(0, 10);
    const checkInId = generateId();
    const allowMultiple = Boolean(member.allowMultipleCheckins);

    const attendanceItem = {
      ...keys.attendance(memberAuth.gymId, dateIso, memberAuth.memberId, allowMultiple ? checkInId : null),
      GSI1PK: `MEMBER_ATTENDANCE#${memberAuth.gymId}#${memberAuth.memberId}`,
      GSI1SK: `${dateIso}#${now}#${checkInId}`,
      entityType: ENTITY_TYPES.ATTENDANCE,
      checkInId,
      gymId: memberAuth.gymId,
      memberId: memberAuth.memberId,
      memberName: member.fullName,
      date: dateIso,
      checkedInAt: now,
      method: CHECKIN_METHODS.QR,
      markedBy: memberAuth.memberId,
    };

    try {
      await db.send(
        new PutCommand({
          TableName: attendanceTableName,
          Item: attendanceItem,
          ConditionExpression: 'attribute_not_exists(PK)',
        })
      );
    } catch (err) {
      const name = err?.name || err?.__type;
      if (name === 'ConditionalCheckFailedException') {
        throw new AppError(
          409,
          ERROR_CODES.ALREADY_CHECKED_IN,
          'Attendance is already marked for today'
        );
      }
      throw mapDynamoError(err);
    }

    return created({ checkIn: formatAttendance(attendanceItem) }, 'Attendance marked via QR');
  });
}

export const handler = createHandler();
