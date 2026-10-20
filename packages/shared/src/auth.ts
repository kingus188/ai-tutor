export interface AuthRole {
  id: string;
  name: string;
  description: string;
}

export interface AuthUser {
  id: string;
  username: string;
  displayName: string;
  roles: AuthRole[];
  disabled: boolean;
  failureCount: number;
  lastLoginAt: string;
  passwordChangedAt: string;
  passwordExpiresAt: string;
  passwordExpiring: boolean;
  createdAt: string;
}

export interface AuthSession {
  user: AuthUser;
  expiresAt: string;
}

export interface AuthCredentials {
  username: string;
  password: string;
}

export interface RegisterAccount extends AuthCredentials {
  displayName: string;
}

export interface ChangePassword {
  currentPassword: string;
  newPassword: string;
}

export interface AuthUserPage {
  items: AuthUser[];
  total: number;
  page: number;
  pageSize: number;
}

export interface CreateAccount extends RegisterAccount {
  roleIds: string[];
}

export interface UpdateAccount {
  displayName: string;
  disabled: boolean;
  roleIds: string[];
}

export interface SaveRole {
  name: string;
  description: string;
}
