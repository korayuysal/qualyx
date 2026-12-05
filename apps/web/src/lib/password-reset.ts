import bcryptjs from 'bcryptjs';
import { createPasswordResetStore, loadAccountSendMail, type PasswordResetDeps } from '@qualyx/core';
import { db } from './db';
import { getAppBaseUrl } from './http';

export function passwordResetDeps(): PasswordResetDeps {
  return {
    store: createPasswordResetStore(db),
    loadSendMail: () => loadAccountSendMail(db),
    hashPassword: (password) => bcryptjs.hash(password, 12),
    appUrl: getAppBaseUrl(),
  };
}
