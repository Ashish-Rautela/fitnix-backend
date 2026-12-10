import { randomBytes } from 'node:crypto';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import {
  ENTITY_TYPES,
  MEMBER_ADMIN_ROLES,
  MEMBER_READ_ROLES,
} from '../../../_shared/constants/roles.mjs';
import {
  getAttendanceTableName,
  getDocClient,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import {
  authorizeGymAccess,
  getAuthContext,
  withHandler,
} from '../../../_shared/middleware/auth.mjs';
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import { getPathParam, parseJsonBody } from '../../../_shared/validation/common.mjs';

function buildQrResponse(gymId, item) {
  if (!item?.qrSecret) {
    return {
      configured: false,
      enabled: false,
      gymId,
      qrCode: null,
      qrPayload: null,
      checkInPath: null,
      rotatedAt: null,
    };
  }

  return {
    configured: true,
    enabled: Boolean(item.enabled),
    gymId,
    qrCode: item.qrSecret,
    qrPayload: JSON.stringify({
      type: 'DEADLIFT_CHECKIN',
      gymId,
      code: item.qrSecret,
    }),
    checkInPath: `/member/check-in?gymId=${encodeURIComponent(gymId)}&code=${encodeURIComponent(item.qrSecret)}`,
    rotatedAt: item.rotatedAt ?? null,
    updatedAt: item.updatedAt ?? null,
  };
}

export function createHandler({ docClient, generateSecret = () => randomBytes(24).toString('base64url') } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const method = (
      event?.requestContext?.http?.method ||
      event?.httpMethod ||
      'GET'
    ).toUpperCase();

    const db = docClient || getDocClient();
    const attendanceTableName = getAttendanceTableName();

    await authorizeGymAccess({
      docClient: db,
      userId: auth.userId,
      gymId,
      allowedRoles: method === 'GET' ? MEMBER_READ_ROLES : MEMBER_ADMIN_ROLES,
    });

    let existingRes;
    try {
      existingRes = await db.send(
        new GetCommand({
          TableName: attendanceTableName,
          Key: keys.attendanceQr(gymId),
        })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    const existing = existingRes?.Item;
    if (method === 'GET') {
      return ok(buildQrResponse(gymId, existing), 'Attendance QR config retrieved successfully');
    }

    const body = event?.body ? parseJsonBody(event) : {};
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'enabled must be a boolean');
    }
    if (body.rotate !== undefined && typeof body.rotate !== 'boolean') {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'rotate must be a boolean');
    }

    const now = new Date().toISOString();
    const shouldRotate = !existing?.qrSecret || body.rotate === true;
    const qrSecret = shouldRotate ? generateSecret() : existing.qrSecret;
    const enabled = body.enabled !== undefined ? body.enabled : existing?.enabled ?? true;

    const qrItem = {
      ...keys.attendanceQr(gymId),
      entityType: ENTITY_TYPES.ATTENDANCE_QR,
      gymId,
      enabled,
      qrSecret,
      rotatedAt: shouldRotate ? now : existing.rotatedAt || now,
      updatedBy: auth.userId,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };

    try {
      await db.send(
        new PutCommand({
          TableName: attendanceTableName,
          Item: qrItem,
        })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    return ok(buildQrResponse(gymId, qrItem), 'Attendance QR updated successfully');
  });
}

export const handler = createHandler();
