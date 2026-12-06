import { SSO_REFUSAL_MESSAGES, passwordLoginEnabled, ssoConfig, type SsoRefusal } from '@/lib/sso';
import { LoginForm } from './login-form';

export const dynamic = 'force-dynamic';

function errorMessage(code: string | undefined): string {
  if (!code) return '';
  const reason = code.replace(/^sso_/, '');
  if (code.startsWith('sso_') && reason in SSO_REFUSAL_MESSAGES) return SSO_REFUSAL_MESSAGES[reason as SsoRefusal];
  if (code === 'CredentialsSignin') return 'Invalid email or password';
  return 'Sign-in failed. Try again, or ask an admin.';
}

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ error?: string | string[] }> }) {
  const { error } = await searchParams;
  return (
    <LoginForm
      ssoName={ssoConfig()?.displayName ?? null}
      passwordLogin={passwordLoginEnabled()}
      initialError={errorMessage(typeof error === 'string' ? error : undefined)}
    />
  );
}
