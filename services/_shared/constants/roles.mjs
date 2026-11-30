export const ROLES = Object.freeze({
  OWNER: 'OWNER',
  ADMIN: 'ADMIN',
  MANAGER: 'MANAGER',
  TRAINER: 'TRAINER',
  STAFF: 'STAFF',
});

export const ROLE_LIST = Object.freeze(Object.values(ROLES));

export const DEFAULT_ONBOARDING_ROLE = ROLES.OWNER;

export const MEMBER_READ_ROLES = Object.freeze([
  ROLES.OWNER,
  ROLES.ADMIN,
  ROLES.MANAGER,
  ROLES.TRAINER,
  ROLES.STAFF,
]);

export const MEMBER_WRITE_ROLES = Object.freeze([
  ROLES.OWNER,
  ROLES.ADMIN,
  ROLES.MANAGER,
  ROLES.STAFF,
]);

export const MEMBER_ADMIN_ROLES = Object.freeze([
  ROLES.OWNER,
  ROLES.ADMIN,
  ROLES.MANAGER,
]);

export const STATUS = Object.freeze({
  ACTIVE: 'ACTIVE',
  INACTIVE: 'INACTIVE',
  SUSPENDED: 'SUSPENDED',
  ARCHIVED: 'ARCHIVED',
});

export const MEMBERSHIP_STATUS = Object.freeze({
  NONE: 'NONE',
  ACTIVE: 'ACTIVE',
  EXPIRED: 'EXPIRED',
});

export const ENTITY_TYPES = Object.freeze({
  USER: 'USER',
  GYM: 'GYM',
  USER_GYM: 'USER_GYM',
  GYM_USER: 'GYM_USER',
  GYM_SETTINGS: 'GYM_SETTINGS',
  MEMBER: 'MEMBER',
  PLAN: 'PLAN',
  MEMBERSHIP: 'MEMBERSHIP',
  ATTENDANCE: 'ATTENDANCE',
  ATTENDANCE_QR: 'ATTENDANCE_QR',
});

export const CHECKIN_METHODS = Object.freeze({
  QR: 'QR',
  MANUAL: 'MANUAL',
});
