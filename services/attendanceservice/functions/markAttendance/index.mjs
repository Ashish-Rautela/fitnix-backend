import { randomUUID } from 'node:crypto';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import {
  CHECKIN_METHODS,
  CHECKIN_MODES,
  ENTITY_TYPES,
  MEMBER_ADMIN_ROLES,
  MEMBER_WRITE_ROLES,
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
import {
  authorizeGymAccess,
  getAuthContext,
  withHandler,
} from '../../../_shared/middleware/auth.mjs';
import { AppError, created } from '../../../_shared/utils/response.mjs';
import {
  getPathParam,
  parseJsonBody,
  validateIsoDate,
  validateNonEmptyString,
} from '../../../_shared/validation/common.mjs';

export function createHandler({ docClient, generateId = randomUUID } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const body = parseJsonBody(event);

    const db = docClient || getDocClient();
    const attendanceTableName = getAttendanceTableName();
    const membersTableName = getMembersTableName();
    const gymsTableName = getGymsTableName();

    const membership = await authorizeGymAccess({
      docClient: db,
      userId: auth.userId,
      gymId,
      allowedRoles: MEMBER_WRITE_ROLES,
    });

    const memberId = validateNonEmptyString(body.memberId, 'memberId', { min: 1, max: 128 });
    const now = new Date().toISOString();
    const dateIso =
      body.date !== undefined && body.date !== null && body.date !== ''
        ? validateIsoDate(body.date, 'date')
        : now.slice(0, 10);
    const notes =
      body.notes !== undefined && body.notes !== null && body.notes !== ''
        ? validateNonEmptyString(body.notes, 'notes', { min: 1, max: 300 })
        : undefined;

    if (body.allowMultiple !== undefined && typeof body.allowMultiple !== 'boolean') {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'allowMultiple must be a boolean');
    }

    let memberRes;
    let settingsRes;
    try {
      [memberRes, settingsRes] = await Promise.all([
        db.send(
          new GetCommand({
            TableName: membersTableName,
            Key: keys.member(gymId, memberId),
          })
        ),
        db.send(
          new GetCommand({
            TableName: gymsTableName,
            Key: keys.gymSettings(gymId),
          })
        ),
      ]);
    } catch (err) {
      throw mapDynamoError(err);
    }

    if (settingsRes?.Item?.checkinMode === CHECKIN_MODES.QR_ONLY) {
      throw new AppError(
        403,
        ERROR_CODES.CHECKIN_MODE_DISABLED,
        'Manual check-in is disabled by gym settings (QR-only mode enabled)'
      );
    }

    const member = memberRes?.Item;
    if (!member) {
      throw new AppError(404, ERROR_CODES.MEMBER_NOT_FOUND, 'Member was not found');
    }
    if (member.status === STATUS.ARCHIVED) {
      throw new AppError(409, ERROR_CODES.MEMBER_ARCHIVED, 'Archived members cannot be checked in');
    }
    if (member.status !== STATUS.ACTIVE) {
      throw new AppError(400, ERROR_CODES.FORBIDDEN, 'Inactive members cannot be checked in');
    }

    if (
      body.allowMultiple === true &&
      !member.allowMultipleCheckins &&
      !MEMBER_ADMIN_ROLES.includes(membership.role)
    ) {
      throw new AppError(
        403,
        ERROR_CODES.FORBIDDEN,
        'Only owners, admins, or managers can allow extra check-ins for this member'
      );
    }

    const allowMultiple =
      body.allowMultiple !== undefined ? body.allowMultiple : Boolean(member.allowMultipleCheckins);

    const checkInId = generateId();
    const attendanceItem = {
      ...keys.attendance(gymId, dateIso, memberId, allowMultiple ? checkInId : null),
      GSI1PK: `MEMBER_ATTENDANCE#${gymId}#${memberId}`,
      GSI1SK: `${dateIso}#${now}#${checkInId}`,
      entityType: ENTITY_TYPES.ATTENDANCE,
      checkInId,
      gymId,
      memberId,
      memberName: member.fullName,
      date: dateIso,
      checkedInAt: now,
      method: CHECKIN_METHODS.MANUAL,
      markedBy: auth.userId,
      notes,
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
          'Member has already checked in on this date'
        );
      }
      throw mapDynamoError(err);
    }

    return created({ checkIn: formatAttendance(attendanceItem) }, 'Attendance marked successfully');
  });
}

export const handler = createHandler();
