import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { CHECKIN_MODES, STATUS } from '../../../_shared/constants/roles.mjs';
import {
  getAttendanceTableName,
  getDocClient,
  getGymsTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import { withHandler } from '../../../_shared/middleware/auth.mjs';
import { safeCodeMatch } from '../../../_shared/utils/attendance.mjs';
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import { validateNonEmptyString } from '../../../_shared/validation/common.mjs';

export function createHandler({ docClient } = {}) {
  return withHandler(async (event) => {
    const qs = event?.queryStringParameters || {};
    const gymId = validateNonEmptyString(qs.gymId, 'gymId', { min: 1, max: 128 });
    const code = validateNonEmptyString(qs.code, 'code', { min: 4, max: 256 });

    const db = docClient || getDocClient();
    const gymsTableName = getGymsTableName();
    const attendanceTableName = getAttendanceTableName();

    let gymRes;
    let qrRes;
    let settingsRes;
    try {
      [gymRes, qrRes, settingsRes] = await Promise.all([
        db.send(new GetCommand({ TableName: gymsTableName, Key: keys.gymProfile(gymId) })),
        db.send(new GetCommand({ TableName: attendanceTableName, Key: keys.attendanceQr(gymId) })),
        db.send(new GetCommand({ TableName: gymsTableName, Key: keys.gymSettings(gymId) })),
      ]);
    } catch (err) {
      throw mapDynamoError(err);
    }

    const gym = gymRes?.Item;
    if (!gym || gym.status !== STATUS.ACTIVE) {
      throw new AppError(404, ERROR_CODES.GYM_NOT_FOUND, 'Gym was not found');
    }

    const checkinMode = settingsRes?.Item?.checkinMode || CHECKIN_MODES.QR_AND_MANUAL;
    const qrEnabled = Boolean(qrRes?.Item?.enabled);
    const codeMatches = safeCodeMatch(code, qrRes?.Item?.qrSecret);
    const valid =
      qrEnabled && checkinMode !== CHECKIN_MODES.MANUAL_ONLY && codeMatches;

    return ok({
      gymId: gym.gymId,
      gymName: gym.gymName,
      location: gym.location || null,
      valid,
      qrEnabled,
      checkinMode,
    });
  });
}

export const handler = createHandler();
