export const ROLES = Object.freeze({
  OWNER: 'OWNER',
  ADMIN: 'ADMIN',
  MANAGER: 'MANAGER',
  TRAINER: 'TRAINER',
  STAFF: 'STAFF',
});

export const ROLE_LIST = Object.freeze(Object.values(ROLES));

export const DEFAULT_ONBOARDING_ROLE = ROLES.OWNER;

export const STATUS = Object.freeze({
  ACTIVE: 'ACTIVE',
  INACTIVE: 'INACTIVE',
  SUSPENDED: 'SUSPENDED',
});

export const ENTITY_TYPES = Object.freeze({
  USER: 'USER',
  GYM: 'GYM',
  USER_GYM: 'USER_GYM',
  GYM_USER: 'GYM_USER',
  GYM_SETTINGS: 'GYM_SETTINGS',
});
