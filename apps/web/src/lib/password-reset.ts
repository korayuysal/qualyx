import bcryptjs from 'bcryptjs';
import { createPasswordResetStore, loadAccountSendMail, type PasswordResetDeps } from '@qualyx/core';
import { db } from './db';
import { getAppBaseUrl } from './http';
import { clientIp } from './audit';

export function passwordResetDeps(request?: Request): PasswordResetDeps {
  return {
    store: createPasswordResetStore(db, { ip: request ? clientIp(request) : null }),
    loadSendMail: () => loadAccountSendMail(db),
    hashPassword: (password) => bcryptjs.hash(password, 12),
    appUrl: getAppBaseUrl(),
  };
}
